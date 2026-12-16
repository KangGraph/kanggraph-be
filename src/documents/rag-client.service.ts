import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { z } from 'zod';
import { MAX_RAG_INDEX_BYTES } from '../files/files.service.js';

const fingerprintSchema = z.strictObject({
  fingerprint: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
});
const answerSchema = z.strictObject({
  answer: z.string().min(1).max(100_000),
  citations: z
    .array(z.strictObject({ page: z.number().int().positive() }))
    .max(100)
    .superRefine((citations, context) => {
      if (new Set(citations.map(({ page }) => page)).size !== citations.length) {
        context.addIssue({ code: 'custom', message: 'Duplicate citation pages' });
      }
    }),
  index: z.string().optional(),
});
const maximumJsonBytes = MAX_RAG_INDEX_BYTES * 2 + 128 * 1024;
const maximumPdfBytes = 5 * 1024 * 1024;
const maximumPrivateRequestBytes = maximumPdfBytes * 2 + 64 * 1024;
const maximumPrivateAnswerBytes = 2 * 1024 * 1024;
const documentIdSchema = z.string().regex(/^[0-9a-f]{64}$/);
const privateProgressResponseSchema = z.strictObject({
  stage: z.string().min(1).max(128),
  processed_pages: z.number().int().min(0).max(100_000).nullable(),
  total_pages: z.number().int().min(1).max(100_000).nullable(),
});
const privateIndexResponseSchema = z.strictObject({
  strategy: z.literal('kg'),
  owner_id: z.string().uuid(),
  document_id: documentIdSchema,
  pages: z.number().int().min(1).max(10),
  indexed: z.literal(true),
  cached: z.boolean(),
});
const privateCitationSchema = z.strictObject({
  document_id: documentIdSchema,
  page: z.number().int().min(1).max(10),
  chunk_id: z.string().regex(/^[0-9a-f]{12}-p[1-9][0-9]*-(0|[1-9][0-9]*)$/),
  asset_id: z.string().min(1).max(128).nullable().optional(),
});
const answerEventSchema = z.strictObject({
  type: z.literal('answer'),
  data: z.strictObject({
    strategy: z.literal('kg'),
    document_ids: z.array(documentIdSchema).min(1).max(32),
    answer: z.string().min(1).max(32_000),
    citations: z.array(privateCitationSchema).max(5000),
  }),
});
const errorEventSchema = z.strictObject({
  type: z.literal('error'),
  error: z.strictObject({
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(4096),
  }),
});
const privateErrorSchema = z.strictObject({
  error: z.strictObject({
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(4096),
  }),
});
const ragEndpoints = new Set(['v1/config', 'v1/answer', 'v1/index', 'v1/index/progress', 'v1/ask']);
const localServiceHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

type RagEndpoint = 'v1/config' | 'v1/answer' | 'v1/index' | 'v1/index/progress' | 'v1/ask';
export type RagAnswer = z.infer<typeof answerSchema>;
export type RagPrivateCitation = {
  documentId: string;
  page: number;
  chunkId: string;
  assetId?: string;
};
export type RagPrivateAnswer = {
  answer: string;
  citations: RagPrivateCitation[];
};
export type RagIndexProgress = {
  stage: string;
  processedPages: number | null;
  totalPages: number | null;
};
export type RagInput =
  | { question: string; pdf: Buffer }
  | { question: string; index: string };

export class RagUnavailableError extends Error {}
export class RagBusyError extends Error {}
export class RagProviderQuotaError extends Error {}
export class RagPageLimitError extends Error {}
export class RagStaleIndexError extends Error {}
export class RagWorkerDocumentMissingError extends Error {}
export class RagWorkerDocumentExpiredError extends Error {}

export function isAllowedRagServiceUrl(value: string) {
  try {
    const url = new URL(value);
    const privateHost =
      url.hostname.endsWith('.internal') || url.hostname.endsWith('.flycast');
    const localHost = localServiceHosts.has(url.hostname);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      (privateHost || (localHost && process.env.NODE_ENV !== 'production')) &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

@Injectable()
export class RagClient {
  constructor(private readonly config: ConfigService) {}

  isConfigured() {
    const base = this.config.get<string>('RAG_API_URL');
    return Boolean(
      base &&
        isAllowedRagServiceUrl(base) &&
        this.config.get<string>('RAG_SERVICE_TOKEN'),
    );
  }

  private url(path: RagEndpoint) {
    const configuredUrl = this.config.get<string>('RAG_API_URL');
    if (
      !configuredUrl ||
      !ragEndpoints.has(path) ||
      !isAllowedRagServiceUrl(configuredUrl)
    ) {
      throw new RagUnavailableError();
    }
    try {
      return new URL(path, `${new URL(configuredUrl).origin}/`);
    } catch {
      throw new RagUnavailableError();
    }
  }

  private headers(json = false) {
    const token = this.config.get<string>('RAG_SERVICE_TOKEN');
    if (!token) throw new RagUnavailableError();
    return {
      Authorization: `Bearer ${token}`,
      ...(json ? { 'Content-Type': 'application/json' } : {}),
    };
  }

  private async request(
    path: RagEndpoint,
    method: 'GET' | 'POST',
    headers: Record<string, string>,
    body?: string,
    signal?: AbortSignal,
  ) {
    const url = this.url(path);
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const bytes = body === undefined ? undefined : Buffer.from(body, 'utf8');
    const requestHeaders = bytes
      ? { ...headers, 'Content-Length': String(bytes.byteLength) }
      : headers;
    return new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = request(url, { method, headers: requestHeaders, signal }, resolve);
      outgoing.once('error', () => reject(new RagUnavailableError()));
      outgoing.end(bytes);
    });
  }

  private signal(signal: AbortSignal | undefined, timeoutMs: number) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  async indexPrivateDocument(
    input: { ownerId: string; documentId: string; pdf: Buffer; maxPages?: number },
    signal?: AbortSignal,
  ) {
    if (
      !z.string().uuid().safeParse(input.ownerId).success ||
      !documentIdSchema.safeParse(input.documentId).success ||
      !Buffer.isBuffer(input.pdf) ||
      input.pdf.byteLength === 0 ||
      input.pdf.byteLength > maximumPdfBytes ||
      !input.pdf.subarray(0, 1024).includes(Buffer.from('%PDF-')) ||
      (input.maxPages !== undefined &&
        (!Number.isInteger(input.maxPages) || input.maxPages < 1 || input.maxPages > 10))
    ) {
      throw new RagUnavailableError();
    }
    const body = JSON.stringify({
      owner_id: input.ownerId,
      document_id: input.documentId,
      strategy: 'kg',
      ...(input.maxPages === undefined ? {} : { max_pages: input.maxPages }),
      pdf_base64: input.pdf.toString('base64'),
    });
    if (Buffer.byteLength(body, 'utf8') > maximumPrivateRequestBytes) {
      throw new RagUnavailableError();
    }
    const response = await this.request(
      'v1/index',
      'POST',
      this.headers(true),
      body,
      this.signal(signal, this.answerTimeoutMs),
    ).catch(() => {
      throw new RagUnavailableError();
    });
    if (response.statusCode !== 200) {
      await this.readPrivateError(response);
      throw new RagUnavailableError();
    }
    const parsed = privateIndexResponseSchema.safeParse(
      await this.readJson(response, 64 * 1024),
    );
    if (
      !parsed.success ||
      parsed.data.owner_id !== input.ownerId ||
      parsed.data.document_id !== input.documentId
    ) {
      throw new RagUnavailableError();
    }
    return { pages: parsed.data.pages, cached: parsed.data.cached };
  }

  async indexProgress(
    input: { ownerId: string; documentId: string },
    signal?: AbortSignal,
  ): Promise<RagIndexProgress | undefined> {
    if (
      !z.string().uuid().safeParse(input.ownerId).success ||
      !documentIdSchema.safeParse(input.documentId).success
    ) {
      throw new RagUnavailableError();
    }
    const body = JSON.stringify({
      owner_id: input.ownerId,
      document_id: input.documentId,
    });
    const response = await this.request(
      'v1/index/progress',
      'POST',
      this.headers(true),
      body,
      this.signal(signal, 5_000),
    ).catch(() => {
      throw new RagUnavailableError();
    });
    if (response.statusCode === 404) {
      response.destroy();
      return undefined;
    }
    if (response.statusCode !== 200) {
      await this.readPrivateError(response);
      throw new RagUnavailableError();
    }
    const parsed = privateProgressResponseSchema.safeParse(
      await this.readJson(response, 64 * 1024),
    );
    if (!parsed.success) throw new RagUnavailableError();
    return {
      stage: parsed.data.stage,
      processedPages: parsed.data.processed_pages,
      totalPages: parsed.data.total_pages,
    };
  }

  async askPrivateDocuments(
    input: { ownerId: string; documentIds: string[]; question: string },
    signal?: AbortSignal,
  ): Promise<RagPrivateAnswer> {
    if (
      !z.string().uuid().safeParse(input.ownerId).success ||
      input.documentIds.length < 1 ||
      input.documentIds.length > 32 ||
      input.documentIds.some((id) => !documentIdSchema.safeParse(id).success) ||
      new Set(input.documentIds).size !== input.documentIds.length ||
      !input.question.trim() ||
      input.question.length > 4000
    ) {
      throw new RagUnavailableError();
    }
    const body = JSON.stringify({
      owner_id: input.ownerId,
      document_ids: input.documentIds,
      strategy: 'kg',
      question: input.question,
    });
    if (Buffer.byteLength(body, 'utf8') > 64 * 1024) {
      throw new RagUnavailableError();
    }
    const response = await this.request(
      'v1/ask',
      'POST',
      this.headers(true),
      body,
      this.signal(signal, this.answerTimeoutMs),
    ).catch(() => {
      throw new RagUnavailableError();
    });
    if (response.statusCode !== 200) {
      await this.readPrivateError(response);
      throw new RagUnavailableError();
    }
    if (
      !response.headers['content-type']?.toLowerCase().startsWith('application/x-ndjson')
    ) {
      response.destroy();
      throw new RagUnavailableError();
    }
    const encoded = await this.readBuffer(response, maximumPrivateAnswerBytes);
    let bodyText: string;
    try {
      bodyText = new TextDecoder('utf-8', { fatal: true }).decode(encoded);
    } catch {
      throw new RagUnavailableError();
    }
    if (!bodyText.endsWith('\n')) throw new RagUnavailableError();
    const lines = bodyText.slice(0, -1).split('\n');
    if (lines.length !== 1 || !lines[0]) throw new RagUnavailableError();
    let event: unknown;
    try {
      event = JSON.parse(lines[0]) as unknown;
    } catch {
      throw new RagUnavailableError();
    }
    const errorEvent = errorEventSchema.safeParse(event);
    if (errorEvent.success) throw new RagUnavailableError();
    const parsed = answerEventSchema.safeParse(event);
    if (
      !parsed.success ||
      parsed.data.data.document_ids.length !== input.documentIds.length ||
      parsed.data.data.document_ids.some((id, index) => id !== input.documentIds[index])
    ) {
      throw new RagUnavailableError();
    }
    const { answer, citations } = parsed.data.data;
    if ((answer === 'Not answerable') !== (citations.length === 0)) {
      throw new RagUnavailableError();
    }
    const seen = new Set<string>();
    return {
      answer,
      citations: citations.flatMap((citation) => {
        const chunkPage = /-p([1-9][0-9]*)-/.exec(citation.chunk_id)?.[1];
        if (
          citation.document_id.slice(0, 12) !== citation.chunk_id.slice(0, 12) ||
          Number(chunkPage) !== citation.page ||
          !input.documentIds.includes(citation.document_id)
        ) {
          throw new RagUnavailableError();
        }
        const key = `${citation.document_id}:${citation.chunk_id}`;
        if (seen.has(key)) return [];
        seen.add(key);
        return [
          {
            documentId: citation.document_id,
            page: citation.page,
            chunkId: citation.chunk_id,
            ...(citation.asset_id ? { assetId: citation.asset_id } : {}),
          },
        ];
      }),
    };
  }

  private async readPrivateError(response: IncomingMessage): Promise<never> {
    const parsed = privateErrorSchema.safeParse(await this.readJson(response, 64 * 1024));
    if (!parsed.success) throw new RagUnavailableError();
    const code = parsed.data.error.code;
    if (response.statusCode === 429 && code === 'worker_busy') throw new RagBusyError();
    if (response.statusCode === 429 && code === 'provider_quota_exceeded') {
      throw new RagProviderQuotaError();
    }
    if (
      response.statusCode === 413 &&
      (code === 'pdf_too_large' || code === 'too_many_pages')
    ) {
      throw new RagPageLimitError();
    }
    if (response.statusCode === 404 && code === 'document_not_found') {
      throw new RagWorkerDocumentMissingError();
    }
    if (response.statusCode === 410 && code === 'document_expired') {
      throw new RagWorkerDocumentExpiredError();
    }
    throw new RagUnavailableError();
  }

  async fingerprint(signal?: AbortSignal) {
    const response = await this.request(
      'v1/config',
      'GET',
      this.headers(),
      undefined,
      this.signal(signal, 5_000),
    ).catch(() => {
      throw new RagUnavailableError();
    });
    if (response.statusCode !== 200) {
      response.destroy();
      throw new RagUnavailableError();
    }
    const parsed = fingerprintSchema.safeParse(await this.readJson(response));
    if (!parsed.success) throw new RagUnavailableError();
    return parsed.data.fingerprint;
  }

  async answer(input: RagInput, signal?: AbortSignal): Promise<RagAnswer> {
    const hasPdf = 'pdf' in input;
    if (
      !input.question.trim() ||
      input.question.length > 4000 ||
      (hasPdf && (!Buffer.isBuffer(input.pdf) || input.pdf.byteLength > maximumPdfBytes)) ||
      (!hasPdf && Buffer.byteLength(input.index, 'utf8') > MAX_RAG_INDEX_BYTES)
    ) {
      throw new RagUnavailableError();
    }
    const body = JSON.stringify(
      hasPdf
        ? { question: input.question, pdf_base64: input.pdf.toString('base64') }
        : { question: input.question, index: input.index },
    );
    if (Buffer.byteLength(body, 'utf8') > maximumJsonBytes) {
      throw new RagUnavailableError();
    }

    const response = await this.request(
      'v1/answer',
      'POST',
      this.headers(true),
      body,
      this.signal(signal, this.answerTimeoutMs),
    ).catch(() => {
      throw new RagUnavailableError();
    });
    if (response.statusCode === 429) {
      response.destroy();
      throw new RagBusyError();
    }
    if (response.statusCode === 413 && hasPdf) {
      response.destroy();
      throw new RagPageLimitError();
    }
    if (response.statusCode === 409 && !hasPdf) {
      response.destroy();
      throw new RagStaleIndexError();
    }
    if (response.statusCode !== 200) {
      response.destroy();
      throw new RagUnavailableError();
    }

    const parsed = answerSchema.safeParse(await this.readJson(response));
    if (
      !parsed.success ||
      (hasPdf && !parsed.data.index) ||
      (!hasPdf && parsed.data.index !== undefined) ||
      (parsed.success &&
        parsed.data.index !== undefined &&
        Buffer.byteLength(parsed.data.index, 'utf8') > MAX_RAG_INDEX_BYTES)
    ) {
      throw new RagUnavailableError();
    }
    return parsed.data;
  }

  private async readJson(response: IncomingMessage, limit = maximumJsonBytes) {
    const declaredLength = Number(response.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > limit) {
      response.destroy();
      throw new RagUnavailableError();
    }
    const body = await this.readBuffer(response, limit);
    try {
      return JSON.parse(body.toString('utf8')) as unknown;
    } catch {
      throw new RagUnavailableError();
    }
  }

  private async readBuffer(response: IncomingMessage, limit: number) {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for await (const chunk of response) {
        const bytes = Buffer.from(chunk);
        totalBytes += bytes.byteLength;
        if (totalBytes > limit) throw new RagUnavailableError();
        chunks.push(bytes);
      }
    } catch (error) {
      response.destroy();
      if (error instanceof RagUnavailableError) throw error;
      throw new RagUnavailableError();
    }
    return Buffer.concat(chunks, totalBytes);
  }

  private get answerTimeoutMs() {
    return this.config.get<number>('RAG_INDEX_TIMEOUT_MS') ?? 4 * 60_000;
  }
}
