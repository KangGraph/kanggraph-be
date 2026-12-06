import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { z } from 'zod';

const fingerprintSchema = z.object({
  fingerprint: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
});
const indexEventSchema = z.object({
  status: z.enum(['indexing', 'ready', 'failed']),
  stage: z.string().min(1).max(128),
  page: z.number().int().positive().nullable(),
  total_pages: z.number().int().positive().nullable(),
  error: z.string().max(512).nullable(),
});
const answerSchema = z.object({
  answer: z.string().min(1).max(100_000),
  citations: z.array(z.object({
    chunk_id: z.string().min(1).max(256).regex(/^[A-Za-z0-9._:-]+$/),
    page: z.number().int().positive(),
  })).max(100),
});
const maximumEventBytes = 64 * 1024;
const maximumJsonBytes = 2 * 1024 * 1024;
const maximumCropBytes = 10 * 1024 * 1024;
const ragEndpoints = new Set(['v1/config', 'v1/index', 'v1/ask', 'v1/crop']);
const localServiceHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

type RagEndpoint = 'v1/config' | 'v1/index' | 'v1/ask' | 'v1/crop';

export type RagIndexEvent = z.infer<typeof indexEventSchema>;

export class RagUnavailableError extends Error {}
export class RagCitationNotFoundError extends Error {}

export function isAllowedRagServiceUrl(value: string) {
  try {
    const url = new URL(value);
    const internalHost = url.hostname.endsWith('.internal');
    const localHost = localServiceHosts.has(url.hostname);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      (internalHost || (localHost && process.env.NODE_ENV !== 'production')) &&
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
      const base = new URL(configuredUrl);
      return new URL(path, `${base.origin}/`);
    } catch {
      throw new RagUnavailableError();
    }
  }

  private workerPrefix(objectPrefix: string) {
    return objectPrefix.endsWith('/') ? objectPrefix.slice(0, -1) : objectPrefix;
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
    return new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = request(url, { method, headers, signal }, resolve);
      outgoing.once('error', () => reject(new RagUnavailableError()));
      outgoing.end(body);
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
    if (response.statusCode !== 200) throw new RagUnavailableError();
    const parsed = fingerprintSchema.safeParse(await this.readJson(response));
    if (!parsed.success) throw new RagUnavailableError();
    return parsed.data.fingerprint;
  }

  async index(
    objectPrefix: string,
    maxPages: number,
    signal: AbortSignal,
    onEvent: (event: RagIndexEvent) => Promise<void>,
  ) {
    const response = await this.request(
      'v1/index',
      'POST',
      { ...this.headers(true), Accept: 'application/x-ndjson' },
      JSON.stringify({ object_prefix: this.workerPrefix(objectPrefix), max_pages: maxPages }),
      signal,
    ).catch(() => {
      throw new RagUnavailableError();
    });
    if (response.statusCode !== 200) throw new RagUnavailableError();

    const decoder = new TextDecoder();
    let buffer = '';
    let terminal: RagIndexEvent | undefined;
    let callbackError: unknown;
    const consume = async (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (terminal) throw new RagUnavailableError();
      const parsed = indexEventSchema.safeParse(this.parseJson(trimmed));
      if (!parsed.success) throw new RagUnavailableError();
      try {
        await onEvent(parsed.data);
      } catch (error) {
        callbackError = error;
        throw error;
      }
      if (parsed.data.status !== 'indexing') terminal = parsed.data;
    };

    try {
      for await (const chunk of response) {
        buffer += decoder.decode(chunk, { stream: true });
        if (buffer.length > maximumEventBytes && !buffer.includes('\n')) {
          throw new RagUnavailableError();
        }
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.length > maximumEventBytes) throw new RagUnavailableError();
          await consume(line);
          newline = buffer.indexOf('\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.length > maximumEventBytes) throw new RagUnavailableError();
      await consume(buffer);
    } catch (error) {
      response.destroy();
      if (callbackError !== undefined) throw callbackError;
      if (error instanceof RagUnavailableError) throw error;
      throw new RagUnavailableError();
    }
    if (!terminal) throw new RagUnavailableError();
    return terminal;
  }

  async ask(objectPrefix: string, question: string) {
    const response = await this.request(
      'v1/ask',
      'POST',
      this.headers(true),
      JSON.stringify({ object_prefix: this.workerPrefix(objectPrefix), question }),
      this.signal(undefined, 60_000),
    ).catch(() => {
      throw new RagUnavailableError();
    });
    if (response.statusCode !== 200) throw new RagUnavailableError();
    const parsed = answerSchema.safeParse(await this.readJson(response));
    if (!parsed.success) throw new RagUnavailableError();
    return {
      answer: parsed.data.answer,
      citations: parsed.data.citations.map(({ chunk_id, page }) => ({
        chunkId: chunk_id,
        page,
      })),
    };
  }

  async crop(objectPrefix: string, chunkId: string) {
    const response = await this.request(
      'v1/crop',
      'POST',
      this.headers(true),
      JSON.stringify({ object_prefix: this.workerPrefix(objectPrefix), chunk_id: chunkId }),
      this.signal(undefined, 30_000),
    ).catch(() => {
      throw new RagUnavailableError();
    });
    if (response.statusCode === 404) throw new RagCitationNotFoundError();
    if (
      response.statusCode !== 200 ||
      !String(response.headers['content-type'] ?? '')
        .toLowerCase()
        .startsWith('image/png')
    ) {
      throw new RagUnavailableError();
    }
    const declaredLength = Number(response.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > maximumCropBytes) {
      throw new RagUnavailableError();
    }
    return this.readBuffer(response, maximumCropBytes);
  }

  private async readJson(response: IncomingMessage) {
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

  private parseJson(value: string) {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      throw new RagUnavailableError();
    }
  }
}
