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
const ragEndpoints = new Set(['v1/config', 'v1/answer']);
const localServiceHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

type RagEndpoint = 'v1/config' | 'v1/answer';
export type RagAnswer = z.infer<typeof answerSchema>;
export type RagInput =
  | { question: string; pdf: Buffer }
  | { question: string; index: string };

export class RagUnavailableError extends Error {}
export class RagBusyError extends Error {}
export class RagPageLimitError extends Error {}
export class RagStaleIndexError extends Error {}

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

  private async readJson(response: IncomingMessage) {
    const declaredLength = Number(response.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > maximumJsonBytes) {
      response.destroy();
      throw new RagUnavailableError();
    }
    const body = await this.readBuffer(response, maximumJsonBytes);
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
