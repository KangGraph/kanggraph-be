import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { z } from 'zod';
import { MAX_RAG_INDEX_BYTES } from '../files/files.service.js';
import {
  RAG_MAX_PAGES_CEILING,
  RAG_MAX_UPLOAD_BYTES_CEILING,
} from './rag-limits.js';
import type { RagStrategy } from './rag-documents.repository.js';

export type { RagStrategy };
export type RagAskStrategy = RagStrategy | 'hybrid';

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
const maximumPdfBytes = RAG_MAX_UPLOAD_BYTES_CEILING;
const maximumPages = RAG_MAX_PAGES_CEILING;
const maximumPrivateRequestBytes = maximumPdfBytes * 2 + 64 * 1024;
const maximumPrivateAnswerBytes = 2 * 1024 * 1024;
const documentIdSchema = z.string().regex(/^[0-9a-f]{64}$/);
const privateProgressResponseSchema = z.strictObject({
  stage: z.string().min(1).max(128),
  processed_pages: z.number().int().min(0).max(100_000).nullable(),
  total_pages: z.number().int().min(1).max(100_000).nullable(),
});
const privateIndexResponseSchema = z.strictObject({
  strategy: z.enum(['kg', 'vector']),
  owner_id: z.string().uuid(),
  document_id: documentIdSchema,
  pages: z.number().int().min(1).max(maximumPages),
  indexed: z.literal(true),
  cached: z.boolean(),
});
const privatePagesResponseSchema = z.strictObject({
  pages: z.number().int().min(1).max(100_000),
});
const privateCitationSchema = z.strictObject({
  document_id: documentIdSchema,
  page: z.number().int().min(1).max(maximumPages),
  chunk_id: z.string().regex(/^[0-9a-f]{12}-p[1-9][0-9]*-(0|[1-9][0-9]*)$/),
  asset_id: z.string().min(1).max(128).nullable().optional(),
});
const retrievalEventSchema = z.strictObject({
  type: z.literal('retrieval'),
  data: z.strictObject({
    sources: z.array(privateCitationSchema).max(5000),
  }),
});
const deltaEventSchema = z.strictObject({
  type: z.literal('delta'),
  data: z.strictObject({
    text: z.string().max(32_000),
  }),
});
const answerEventSchema = z.strictObject({
  type: z.literal('answer'),
  data: z.strictObject({
    strategy: z.enum(['kg', 'vector', 'hybrid']),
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
const maximumCropBytes = 4 * 1024 * 1024;
const chunkIdPattern = /^[0-9a-f]{12}-p([1-9][0-9]*)-(0|[1-9][0-9]*)$/;
const ragEndpoints = new Set(['v1/config', 'v1/answer', 'v1/index', 'v1/pages', 'v1/index/progress', 'v1/ask', 'v1/crop']);
const localServiceHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

type RagEndpoint = 'v1/config' | 'v1/answer' | 'v1/index' | 'v1/pages' | 'v1/index/progress' | 'v1/ask' | 'v1/crop';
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
export type RagPrivateAskEvent =
  | { type: 'retrieval'; sources: RagPrivateCitation[] }
  | { type: 'delta'; text: string }
  | { type: 'answer'; answer: RagPrivateAnswer };
export type RagPrivateAskStream = {
  events: AsyncIterable<RagPrivateAskEvent>;
  cancel(): void;
};
export type RagAskHandlers = {
  onRetrieval?: (sources: RagPrivateCitation[]) => void;
  onDelta?: (delta: string) => void;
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
export class RagPageLimitError extends Error {
  constructor(readonly code: 'pdf_too_large' | 'too_many_pages' = 'too_many_pages') {
    super(code);
  }
}
export class RagInvalidPdfError extends Error {}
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

  private parseIndexStrategy(value: RagStrategy | undefined): RagStrategy {
    const strategy = value ?? 'kg';
    if (strategy !== 'kg' && strategy !== 'vector') throw new RagUnavailableError();
    return strategy;
  }

  private parseAskStrategy(value: RagAskStrategy | undefined): RagAskStrategy {
    const strategy = value ?? 'kg';
    if (strategy !== 'kg' && strategy !== 'vector' && strategy !== 'hybrid') {
      throw new RagUnavailableError();
    }
    return strategy;
  }

  async indexPrivateDocument(
    input: {
      ownerId: string;
      documentId: string;
      pdf: Buffer;
      strategy?: RagStrategy;
      maxPages?: number;
    },
    signal?: AbortSignal,
  ) {
    const strategy = this.parseIndexStrategy(input.strategy);
    if (
      !z.string().uuid().safeParse(input.ownerId).success ||
      !documentIdSchema.safeParse(input.documentId).success ||
      !Buffer.isBuffer(input.pdf) ||
      input.pdf.byteLength === 0 ||
      input.pdf.byteLength > maximumPdfBytes ||
      !input.pdf.subarray(0, 1024).includes(Buffer.from('%PDF-')) ||
      (input.maxPages !== undefined &&
        (!Number.isInteger(input.maxPages) || input.maxPages < 1 || input.maxPages > maximumPages))
    ) {
      throw new RagUnavailableError();
    }
    const body = JSON.stringify({
      owner_id: input.ownerId,
      document_id: input.documentId,
      strategy,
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
      parsed.data.strategy !== strategy ||
      parsed.data.owner_id !== input.ownerId ||
      parsed.data.document_id !== input.documentId
    ) {
      throw new RagUnavailableError();
    }
    return { pages: parsed.data.pages, cached: parsed.data.cached };
  }

  async countPrivatePdfPages(
    input: {
      ownerId: string;
      documentId: string;
      pdf: Buffer;
      maxPages?: number;
    },
    signal?: AbortSignal,
  ): Promise<number> {
    if (
      !z.string().uuid().safeParse(input.ownerId).success ||
      !documentIdSchema.safeParse(input.documentId).success ||
      !Buffer.isBuffer(input.pdf) ||
      input.pdf.byteLength === 0 ||
      input.pdf.byteLength > maximumPdfBytes ||
      !input.pdf.subarray(0, 1024).includes(Buffer.from('%PDF-')) ||
      (input.maxPages !== undefined &&
        (!Number.isInteger(input.maxPages) || input.maxPages < 1 || input.maxPages > maximumPages))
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
      'v1/pages',
      'POST',
      this.headers(true),
      body,
      this.signal(signal, Math.min(this.answerTimeoutMs, 30_000)),
    ).catch(() => {
      throw new RagUnavailableError();
    });
    if (response.statusCode !== 200) {
      await this.readPrivateError(response);
      throw new RagUnavailableError();
    }
    const parsed = privatePagesResponseSchema.safeParse(
      await this.readJson(response, 64 * 1024),
    );
    if (!parsed.success) throw new RagUnavailableError();
    if (parsed.data.pages > (input.maxPages ?? maximumPages)) {
      throw new RagPageLimitError('too_many_pages');
    }
    return parsed.data.pages;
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

  private validateCitations(
    citations: z.infer<typeof privateCitationSchema>[],
    documentIds: string[],
  ): RagPrivateCitation[] {
    const allowed = new Set(documentIds);
    const seen = new Set<string>();
    return citations.flatMap((citation) => {
      const chunkPage = /-p([1-9][0-9]*)-/.exec(citation.chunk_id)?.[1];
      if (
        citation.document_id.slice(0, 12) !== citation.chunk_id.slice(0, 12) ||
        Number(chunkPage) !== citation.page ||
        !allowed.has(citation.document_id)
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
    });
  }

  private validateAnswer(
    data: z.infer<typeof answerEventSchema>['data'],
    documentIds: string[],
    strategy: RagAskStrategy,
  ): RagPrivateAnswer {
    if (
      data.strategy !== strategy ||
      data.document_ids.length !== documentIds.length ||
      data.document_ids.some((id, index) => id !== documentIds[index])
    ) {
      throw new RagUnavailableError();
    }
    if ((data.answer === 'Not answerable') !== (data.citations.length === 0)) {
      throw new RagUnavailableError();
    }
    return {
      answer: data.answer,
      citations: this.validateCitations(data.citations, documentIds),
    };
  }

  async openPrivateAsk(
    input: {
      ownerId: string;
      documentIds: string[];
      question: string;
      strategy?: RagAskStrategy;
    },
    signal?: AbortSignal,
  ): Promise<RagPrivateAskStream> {
    const strategy = this.parseAskStrategy(input.strategy);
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
      strategy,
      question: input.question,
      stream: true,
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
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      response.destroy();
    };
    const events = this.readPrivateAskEvents(
      response,
      input.documentIds,
      strategy,
      () => cancelled,
    );
    return { events, cancel };
  }

  private async *readPrivateAskEvents(
    response: IncomingMessage,
    documentIds: string[],
    strategy: RagAskStrategy,
    isCancelled: () => boolean,
  ): AsyncGenerator<RagPrivateAskEvent> {
    let totalBytes = 0;
    let pending = '';
    let retrievalSeen = false;
    let deltaSeen = false;
    let accumulated = '';
    let terminal: RagPrivateAnswer | undefined;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const handleLine = (line: string): RagPrivateAskEvent | undefined => {
      if (!line) throw new RagUnavailableError();
      let event: unknown;
      try {
        event = JSON.parse(line) as unknown;
      } catch {
        throw new RagUnavailableError();
      }
      if (errorEventSchema.safeParse(event).success) {
        throw new RagUnavailableError();
      }
      const retrieval = retrievalEventSchema.safeParse(event);
      if (retrieval.success) {
        if (retrievalSeen || deltaSeen) throw new RagUnavailableError();
        retrievalSeen = true;
        return {
          type: 'retrieval',
          sources: this.validateCitations(retrieval.data.data.sources, documentIds),
        };
      }
      const delta = deltaEventSchema.safeParse(event);
      if (delta.success) {
        if (!retrievalSeen) throw new RagUnavailableError();
        deltaSeen = true;
        accumulated += delta.data.data.text;
        if (accumulated.length > 32_000) throw new RagUnavailableError();
        return delta.data.data.text.length > 0
          ? { type: 'delta', text: delta.data.data.text }
          : undefined;
      }
      const answer = answerEventSchema.safeParse(event);
      if (answer.success) {
        if (terminal) throw new RagUnavailableError();
        terminal = this.validateAnswer(answer.data.data, documentIds, strategy);
        return undefined;
      }
      throw new RagUnavailableError();
    };
    try {
      for await (const chunk of response) {
        const bytes = Buffer.from(chunk);
        totalBytes += bytes.byteLength;
        if (totalBytes > maximumPrivateAnswerBytes) throw new RagUnavailableError();
        pending += decoder.decode(bytes, { stream: true });
        let newlineIndex: number;
        while ((newlineIndex = pending.indexOf('\n')) >= 0) {
          if (terminal) throw new RagUnavailableError();
          const line = pending.slice(0, newlineIndex);
          pending = pending.slice(newlineIndex + 1);
          const event = handleLine(line);
          if (event) yield event;
        }
      }
      pending += decoder.decode();
      if (pending.length > 0) {
        if (terminal) throw new RagUnavailableError();
        const event = handleLine(pending);
        if (event) yield event;
      }
      if (!terminal) throw new RagUnavailableError();
      yield { type: 'answer', answer: terminal };
    } catch (error) {
      if (isCancelled()) return;
      if (error instanceof RagUnavailableError) throw error;
      throw new RagUnavailableError();
    } finally {
      response.destroy();
    }
  }

  async askPrivateDocuments(
    input: {
      ownerId: string;
      documentIds: string[];
      question: string;
      strategy?: RagAskStrategy;
    },
    signal?: AbortSignal,
    handlers?: RagAskHandlers,
  ): Promise<RagPrivateAnswer> {
    const stream = await this.openPrivateAsk(input, signal);
    let answer: RagPrivateAnswer | undefined;
    try {
      for await (const event of stream.events) {
        if (event.type === 'retrieval') handlers?.onRetrieval?.(event.sources);
        else if (event.type === 'delta') handlers?.onDelta?.(event.text);
        else answer = event.answer;
      }
    } finally {
      stream.cancel();
    }
    if (!answer) throw new RagUnavailableError();
    return answer;
  }

  async cropPrivateDocument(
    input: { ownerId: string; documentId: string; page: number; chunkId: string },
    signal?: AbortSignal,
  ): Promise<Buffer> {
    if (
      !z.string().uuid().safeParse(input.ownerId).success ||
      !documentIdSchema.safeParse(input.documentId).success ||
      !Number.isInteger(input.page) ||
      input.page < 1 ||
      input.page > maximumPages ||
      typeof input.chunkId !== 'string' ||
      input.chunkId.length > 128 ||
      !chunkIdPattern.test(input.chunkId)
    ) {
      throw new RagUnavailableError();
    }
    const chunkPage = /-p([1-9][0-9]*)-/.exec(input.chunkId)?.[1];
    if (
      input.chunkId.slice(0, 12) !== input.documentId.slice(0, 12) ||
      Number(chunkPage) !== input.page
    ) {
      throw new RagUnavailableError();
    }
    const body = JSON.stringify({
      owner_id: input.ownerId,
      document_id: input.documentId,
      page: input.page,
      chunk_id: input.chunkId,
    });
    const response = await this.request(
      'v1/crop',
      'POST',
      this.headers(true),
      body,
      this.signal(signal, 15_000),
    ).catch(() => {
      throw new RagUnavailableError();
    });
    if (response.statusCode !== 200) {
      await this.readPrivateError(response);
      throw new RagUnavailableError();
    }
    const contentType = response.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    if (contentType !== 'image/png') {
      response.destroy();
      throw new RagUnavailableError();
    }
    const declaredLength = Number(response.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > maximumCropBytes) {
      response.destroy();
      throw new RagUnavailableError();
    }
    const bodyBytes = await this.readBuffer(response, maximumCropBytes);
    if (bodyBytes.byteLength === 0) throw new RagUnavailableError();
    return bodyBytes;
  }

  private async readPrivateError(response: IncomingMessage): Promise<never> {
    const parsed = privateErrorSchema.safeParse(await this.readJson(response, 64 * 1024));
    if (!parsed.success) throw new RagUnavailableError();
    const code = parsed.data.error.code;
    if (response.statusCode === 429 && code === 'worker_busy') throw new RagBusyError();
    if (response.statusCode === 429 && code === 'provider_quota_exceeded') {
      throw new RagProviderQuotaError();
    }
    if (response.statusCode === 413 && code === 'pdf_too_large') {
      throw new RagPageLimitError('pdf_too_large');
    }
    if (response.statusCode === 413 && code === 'too_many_pages') {
      throw new RagPageLimitError('too_many_pages');
    }
    if (
      response.statusCode === 422 &&
      (code === 'invalid_pdf' || code === 'invalid_pdf_base64')
    ) {
      throw new RagInvalidPdfError();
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
