import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_RAG_INDEX_BYTES } from '../files/files.service.js';
import {
  isAllowedRagServiceUrl,
  RagBusyError,
  RagClient,
  RagInvalidPdfError,
  RagPageLimitError,
  RagProviderQuotaError,
  RagStaleIndexError,
  RagUnavailableError,
  RagWorkerDocumentExpiredError,
  RagWorkerDocumentMissingError,
} from './rag-client.service.js';

async function bodyText(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function startServer(handler: (request: IncomingMessage, response: import('node:http').ServerResponse) => void | Promise<void>) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const config = {
    get: (key: string) =>
      ({
        RAG_API_URL: `http://127.0.0.1:${address.port}`,
        RAG_SERVICE_TOKEN: 'local-test-token',
        RAG_INDEX_TIMEOUT_MS: 2000,
      })[key],
  };
  return { client: new RagClient(config as never), server };
}

async function stopServer(server: Server) {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

afterEach(() => vi.unstubAllEnvs());

describe('RagClient', () => {
  it('allows only a private worker host or local development endpoint', () => {
    expect(isAllowedRagServiceUrl('http://rag.internal')).toBe(true);
    expect(isAllowedRagServiceUrl('https://rag.internal')).toBe(true);
    expect(isAllowedRagServiceUrl('https://public.example')).toBe(false);
    expect(isAllowedRagServiceUrl('http://rag.internal/v1')).toBe(false);
  });

  it('allows Flycast in production without relaxing private URL checks', () => {
    vi.stubEnv('NODE_ENV', 'production');

    expect(
      isAllowedRagServiceUrl('http://kanggraph-rag-worker-private.flycast'),
    ).toBe(true);
    expect(isAllowedRagServiceUrl('http://rag.internal')).toBe(true);
    expect(isAllowedRagServiceUrl('https://rag.internal')).toBe(true);

    for (const url of [
      'https://public.example',
      'http://localhost:3001',
      'http://127.0.0.1:3001',
      'http://user:password@rag-worker.flycast',
      'http://rag-worker.flycast/v1',
      'http://rag-worker.flycast/?token=value',
      'http://rag-worker.flycast/#fragment',
      'https://rag-worker.flycast.attacker.example',
      'ftp://rag-worker.flycast',
    ]) {
      expect(isAllowedRagServiceUrl(url), url).toBe(false);
    }
  });

  it('authenticates config and sends only PDF or opaque-index answer payloads', async () => {
    const requests: Array<{
      path: string;
      body: Record<string, unknown>;
      authorization?: string;
      contentLength?: string;
    }> = [];
    const { client, server } = await startServer(async (request, response) => {
      const body = await bodyText(request);
      requests.push({
        path: request.url ?? '',
        body: body ? (JSON.parse(body) as Record<string, unknown>) : {},
        authorization: request.headers.authorization,
        contentLength: request.headers['content-length'],
      });
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/v1/config') {
        response.end(JSON.stringify({ fingerprint: 'worker-v1' }));
      } else if ('pdf_base64' in requests.at(-1)!.body) {
        response.end(
          JSON.stringify({
            answer: 'First answer',
            citations: [{ page: 2 }],
            index: '{"version":1}',
          }),
        );
      } else {
        response.end(
          JSON.stringify({ answer: 'Follow-up', citations: [{ page: 3 }] }),
        );
      }
    });

    try {
      await expect(client.fingerprint()).resolves.toBe('worker-v1');
      await expect(
        client.answer({ question: 'First question', pdf: Buffer.from('%PDF-') }),
      ).resolves.toMatchObject({ index: '{"version":1}', citations: [{ page: 2 }] });
      await expect(
        client.answer({ question: 'Follow-up', index: 'opaque-index' }),
      ).resolves.toMatchObject({ answer: 'Follow-up', citations: [{ page: 3 }] });

      expect(requests.map(({ path }) => path)).toEqual([
        '/v1/config',
        '/v1/answer',
        '/v1/answer',
      ]);
      expect(requests.map(({ authorization }) => authorization)).toEqual(
        Array(3).fill('Bearer local-test-token'),
      );
      expect(requests[1]?.body).toEqual({
        question: 'First question',
        pdf_base64: Buffer.from('%PDF-').toString('base64'),
      });
      expect(requests[2]?.body).toEqual({ question: 'Follow-up', index: 'opaque-index' });
      expect(requests[1]?.contentLength).toBeDefined();
      expect(requests.every(({ body }) => !('object_prefix' in body))).toBe(true);
    } finally {
      await stopServer(server);
    }
  });

  it('maps only safe worker status signals and rejects malformed citations', async () => {
    const { client, server } = await startServer(async (request, response) => {
      const body = JSON.parse(await bodyText(request)) as { question: string };
      response.setHeader('Content-Type', 'application/json');
      if (body.question === 'busy') response.statusCode = 429;
      else if (body.question === 'too-many-pages') response.statusCode = 413;
      else if (body.question === 'stale-index') response.statusCode = 409;
      else {
        response.end(JSON.stringify({ answer: 'Answer', citations: [{ page: 1 }, { page: 1 }] }));
        return;
      }
      response.end('private provider error detail');
    });

    try {
      await expect(client.answer({ question: 'busy', index: 'index' })).rejects.toBeInstanceOf(
        RagBusyError,
      );
      await expect(
        client.answer({ question: 'too-many-pages', pdf: Buffer.from('%PDF-') }),
      ).rejects.toBeInstanceOf(RagPageLimitError);
      await expect(
        client.answer({ question: 'stale-index', index: 'index' }),
      ).rejects.toBeInstanceOf(RagStaleIndexError);
      await expect(
        client.answer({ question: 'invalid', index: 'index' }),
      ).rejects.toBeInstanceOf(RagUnavailableError);
    } finally {
      await stopServer(server);
    }
  });

  it('uses the pinned authenticated index and NDJSON ask contract with grounded citations', async () => {
    const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const pdf = Buffer.from('%PDF-1.4\\nSynthetic page\\n%%EOF');
    const documentId = createHash('sha256').update(pdf).digest('hex');
    const calls: Array<{ path: string; body: Record<string, unknown>; authorization?: string }> = [];
    const { client, server } = await startServer(async (request, response) => {
      const body = JSON.parse(await bodyText(request)) as Record<string, unknown>;
      calls.push({ path: request.url ?? '', body, authorization: request.headers.authorization });
      if (request.url === '/v1/index') {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ strategy: 'kg', owner_id: ownerId, document_id: documentId, pages: 1, indexed: true, cached: false }));
        return;
      }
      response.setHeader('Content-Type', 'application/x-ndjson');
      response.end(`${JSON.stringify({ type: 'answer', data: { strategy: 'kg', document_ids: [documentId], answer: 'Grounded synthetic answer.', citations: [{ document_id: documentId, page: 1, chunk_id: `${documentId.slice(0, 12)}-p1-0`, asset_id: null }] } })}\n`);
    });

    try {
      await expect(client.indexPrivateDocument({ ownerId, documentId, pdf })).resolves.toEqual({ pages: 1, cached: false });
      await expect(client.askPrivateDocuments({ ownerId, documentIds: [documentId], question: 'What is stated?' })).resolves.toEqual({
        answer: 'Grounded synthetic answer.',
        citations: [{ documentId, page: 1, chunkId: `${documentId.slice(0, 12)}-p1-0` }],
      });
      expect(calls.map(({ path }) => path)).toEqual(['/v1/index', '/v1/ask']);
      expect(calls.every(({ authorization }) => authorization === 'Bearer local-test-token')).toBe(true);
      expect(calls[0]?.body).toEqual({ owner_id: ownerId, document_id: documentId, strategy: 'kg', pdf_base64: pdf.toString('base64') });
      expect(calls[1]?.body).toEqual({ owner_id: ownerId, document_ids: [documentId], strategy: 'kg', question: 'What is stated?', stream: true });
    } finally {
      await stopServer(server);
    }
  });

  it('sends optional max_pages, maps provider quota separately from busy, and reads worker progress', async () => {
    const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const pdf = Buffer.from('%PDF-1.4\\nSynthetic page\\n%%EOF');
    const documentId = createHash('sha256').update(pdf).digest('hex');
    const calls: Array<{ path: string; body: Record<string, unknown>; authorization?: string }> = [];
    let mode = 'index';
    const { client, server } = await startServer(async (request, response) => {
      const text = await bodyText(request);
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      calls.push({ path: request.url ?? '', body, authorization: request.headers.authorization });
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/v1/index/progress') {
        if (mode === 'no-job') {
          response.statusCode = 404;
          response.end(JSON.stringify({ error: { code: 'job_not_found', message: 'No active job' } }));
        } else if (mode === 'bad-progress') {
          response.end(JSON.stringify({ stage: '', processed_pages: 'one', total_pages: null }));
        } else {
          response.end(JSON.stringify({ stage: 'embed', processed_pages: 1, total_pages: 2 }));
        }
        return;
      }
      if (mode === 'provider') {
        response.statusCode = 429;
        response.end(JSON.stringify({ error: { code: 'provider_quota_exceeded', message: 'Provider quota exceeded' } }));
        return;
      }
      if (mode === 'busy') {
        response.statusCode = 429;
        response.end(JSON.stringify({ error: { code: 'worker_busy', message: 'Worker is busy' } }));
        return;
      }
      response.end(JSON.stringify({
        strategy: 'kg',
        owner_id: ownerId,
        document_id: documentId,
        pages: 2,
        indexed: true,
        cached: false,
      }));
    });

    try {
      await expect(
        client.indexPrivateDocument({ ownerId, documentId, pdf, maxPages: 7 }),
      ).resolves.toEqual({ pages: 2, cached: false });
      expect(calls[0]?.path).toBe('/v1/index');
      expect(calls[0]?.authorization).toBe('Bearer local-test-token');
      expect(calls[0]?.body).toEqual({
        owner_id: ownerId,
        document_id: documentId,
        strategy: 'kg',
        max_pages: 7,
        pdf_base64: pdf.toString('base64'),
      });

      await expect(client.indexProgress({ ownerId, documentId })).resolves.toEqual({
        stage: 'embed',
        processedPages: 1,
        totalPages: 2,
      });
      expect(calls[1]?.path).toBe('/v1/index/progress');
      expect(calls[1]?.authorization).toBe('Bearer local-test-token');
      expect(calls[1]?.body).toEqual({ owner_id: ownerId, document_id: documentId });

      mode = 'no-job';
      await expect(client.indexProgress({ ownerId, documentId })).resolves.toBeUndefined();
      mode = 'bad-progress';
      await expect(client.indexProgress({ ownerId, documentId })).rejects.toBeInstanceOf(RagUnavailableError);
      mode = 'provider';
      await expect(
        client.indexPrivateDocument({ ownerId, documentId, pdf, maxPages: 7 }),
      ).rejects.toBeInstanceOf(RagProviderQuotaError);
      mode = 'busy';
      await expect(
        client.indexPrivateDocument({ ownerId, documentId, pdf, maxPages: 7 }),
      ).rejects.toBeInstanceOf(RagBusyError);
    } finally {
      await stopServer(server);
    }
  });

  it('rejects invalid max_pages before making an index request', async () => {
    let ceilingRequests = 0;
    const ceilingOwner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const ceilingPdf = Buffer.from('%PDF-');
    const ceilingDigest = createHash('sha256').update(ceilingPdf).digest('hex');
    const ceilingServer = await startServer(async (_request, response) => {
      ceilingRequests += 1;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({
        strategy: 'kg',
        owner_id: ceilingOwner,
        document_id: ceilingDigest,
        pages: 50,
        indexed: true,
        cached: false,
      }));
    });
    try {
      await expect(
        ceilingServer.client.indexPrivateDocument({ ownerId: ceilingOwner, documentId: ceilingDigest, pdf: ceilingPdf, maxPages: 50 }),
      ).resolves.toEqual({ pages: 50, cached: false });
      expect(ceilingRequests).toBe(1);
    } finally {
      await stopServer(ceilingServer.server);
    }
    let requests = 0;
    const { client, server } = await startServer(async (_request, response) => {
      requests += 1;
      response.end('{}');
    });
    const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const pdf = Buffer.from('%PDF-1.4\\n%%EOF');
    const documentId = createHash('sha256').update(pdf).digest('hex');
    try {
      for (const maxPages of [0, 51, 1.5]) {
        await expect(
          client.indexPrivateDocument({ ownerId, documentId, pdf, maxPages }),
        ).rejects.toBeInstanceOf(RagUnavailableError);
      }
      expect(requests).toBe(0);
    } finally {
      await stopServer(server);
    }
  });

  it('counts pages with the authenticated /v1/pages contract and rejects extra fields, oversize counts and mapped errors', async () => {
    const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const pdf = Buffer.from('%PDF-1.4\nSynthetic marker\n%%EOF');
    const documentId = createHash('sha256').update(pdf).digest('hex');
    const calls: Array<{ path: string; body: Record<string, unknown>; authorization?: string }> = [];
    let mode = '50';
    const { client, server } = await startServer(async (request, response) => {
      const body = JSON.parse(await bodyText(request)) as Record<string, unknown>;
      calls.push({ path: request.url ?? '', body, authorization: request.headers.authorization });
      response.setHeader('Content-Type', 'application/json');
      if (mode === '50') {
        response.end(JSON.stringify({ pages: 50 }));
      } else if (mode === 'extra') {
        response.end(JSON.stringify({ pages: 50, indexed: true }));
      } else if (mode === 'too-many') {
        response.statusCode = 413;
        response.end(JSON.stringify({ error: { code: 'too_many_pages', message: 'Too many pages' } }));
      } else if (mode === 'too-large') {
        response.statusCode = 413;
        response.end(JSON.stringify({ error: { code: 'pdf_too_large', message: 'Too large' } }));
      } else if (mode === 'invalid') {
        response.statusCode = 422;
        response.end(JSON.stringify({ error: { code: 'invalid_pdf', message: 'Invalid PDF' } }));
      } else if (mode === 'busy') {
        response.statusCode = 429;
        response.end(JSON.stringify({ error: { code: 'worker_busy', message: 'Worker busy' } }));
      } else if (mode === 'wrong-shape') {
        response.end(JSON.stringify({ pages: 51 }));
      } else {
        response.end(JSON.stringify({ pages: 1, extra: true }));
      }
    });

    try {
      await expect(
        client.countPrivatePdfPages({ ownerId, documentId, pdf, maxPages: 50 }),
      ).resolves.toBe(50);
      expect(calls[0]).toEqual({
        path: '/v1/pages',
        authorization: 'Bearer local-test-token',
        body: {
          owner_id: ownerId,
          document_id: documentId,
          strategy: 'kg',
          max_pages: 50,
          pdf_base64: pdf.toString('base64'),
        },
      });

      mode = 'extra';
      await expect(
        client.countPrivatePdfPages({ ownerId, documentId, pdf, maxPages: 50 }),
      ).rejects.toBeInstanceOf(RagUnavailableError);
      mode = 'wrong-shape';
      const oversize = await client.countPrivatePdfPages({ ownerId, documentId, pdf, maxPages: 50 }).catch((error) => error);
      expect(oversize).toBeInstanceOf(RagPageLimitError);
      expect((oversize as RagPageLimitError).code).toBe('too_many_pages');
      mode = 'too-many';
      const tooMany = await client.countPrivatePdfPages({ ownerId, documentId, pdf, maxPages: 50 }).catch((error) => error);
      expect(tooMany).toBeInstanceOf(RagPageLimitError);
      expect((tooMany as RagPageLimitError).code).toBe('too_many_pages');
      mode = 'too-large';
      const tooLarge = await client.countPrivatePdfPages({ ownerId, documentId, pdf, maxPages: 50 }).catch((error) => error);
      expect(tooLarge).toBeInstanceOf(RagPageLimitError);
      expect((tooLarge as RagPageLimitError).code).toBe('pdf_too_large');
      mode = 'invalid';
      await expect(
        client.countPrivatePdfPages({ ownerId, documentId, pdf, maxPages: 50 }),
      ).rejects.toBeInstanceOf(RagInvalidPdfError);
      mode = 'busy';
      await expect(
        client.countPrivatePdfPages({ ownerId, documentId, pdf, maxPages: 50 }),
      ).rejects.toBeInstanceOf(RagBusyError);

      const before = calls.length;
      for (const input of [
        { ownerId: 'bad', documentId, pdf, maxPages: 50 },
        { ownerId, documentId: 'bad', pdf, maxPages: 50 },
        { ownerId, documentId, pdf, maxPages: 0 },
        { ownerId, documentId, pdf, maxPages: 51 },
        { ownerId, documentId, pdf: Buffer.alloc(5 * 1024 * 1024 + 1), maxPages: 50 },
      ]) {
        await expect(client.countPrivatePdfPages(input)).rejects.toBeInstanceOf(RagUnavailableError);
      }
      expect(calls.length).toBe(before);
    } finally {
      await stopServer(server);
    }
  });

  it('accepts 50-page private citations and crops while rejecting page 51', async () => {
    const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const documentId = createHash('sha256').update('%PDF-1.4\n50 pages\n%%EOF').digest('hex');
    const chunkId = `${documentId.slice(0, 12)}-p50-0`;
    const answer = {
      strategy: 'kg',
      document_ids: [documentId],
      answer: 'Answer.',
      citations: [{ document_id: documentId, page: 50, chunk_id: chunkId }],
    };
    const { client, server } = await startServer(async (request, response) => {
      if (request.url === '/v1/crop') {
        response.setHeader('Content-Type', 'image/png');
        response.end(Buffer.from('png'));
        return;
      }
      response.setHeader('Content-Type', 'application/x-ndjson');
      response.end(`${JSON.stringify({ type: 'answer', data: answer })}\n`);
    });

    try {
      const result = await client.askPrivateDocuments({ ownerId, documentIds: [documentId], question: 'Question' });
      expect(result.citations[0]).toMatchObject({ page: 50, chunkId });
      await expect(
        client.cropPrivateDocument({ ownerId, documentId, page: 50, chunkId }),
      ).resolves.toEqual(Buffer.from('png'));
      await expect(
        client.cropPrivateDocument({
          ownerId,
          documentId,
          page: 51,
          chunkId: `${documentId.slice(0, 12)}-p51-0`,
        }),
      ).rejects.toBeInstanceOf(RagUnavailableError);
    } finally {
      await stopServer(server);
    }
  });

  it('validates private worker error JSON and typed midstream NDJSON errors', async () => {
    const documentId = 'a'.repeat(64);
    let mode = 'missing';
    const { client, server } = await startServer(async (_request, response) => {
      if (mode === 'missing') {
        response.statusCode = 404;
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ error: { code: 'document_not_found', message: 'Document artifacts were not found' } }));
      } else if (mode === 'expired') {
        response.statusCode = 410;
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ error: { code: 'document_expired', message: 'Expired' } }));
      } else if (mode === 'invalid-error') {
        response.statusCode = 404;
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ error: { code: 'document_not_found', message: 'Expired', extra: 'unexpected' } }));
      } else {
        response.setHeader('Content-Type', 'application/x-ndjson');
        response.end(`${JSON.stringify({ type: 'answer', data: { strategy: 'kg', document_ids: [documentId], answer: 'Grounded answer.', citations: [{ document_id: documentId, page: 1, chunk_id: `${documentId.slice(0, 12)}-p1-0` }] } })}\n${JSON.stringify({ type: 'error', error: { code: 'stream_failed', message: 'Stream failed' } })}\n`);
      }
    });
    const input = { ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', documentIds: [documentId], question: 'Question' };

    try {
      await expect(client.askPrivateDocuments(input)).rejects.toBeInstanceOf(RagWorkerDocumentMissingError);
      mode = 'expired';
      await expect(client.askPrivateDocuments(input)).rejects.toBeInstanceOf(RagWorkerDocumentExpiredError);
      mode = 'invalid-error';
      await expect(client.askPrivateDocuments(input)).rejects.toBeInstanceOf(RagUnavailableError);
      mode = 'midstream';
      await expect(client.askPrivateDocuments(input)).rejects.toBeInstanceOf(RagUnavailableError);
    } finally {
      await stopServer(server);
    }
  });

  it('rejects mismatched worker identity, malformed citations, and oversized asks', async () => {
    let requests = 0;
    const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const documentId = 'a'.repeat(64);
    const { client, server } = await startServer(async (request, response) => {
      requests += 1;
      await bodyText(request);
      if (request.url === '/v1/index') {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ strategy: 'kg', owner_id: ownerId, document_id: 'b'.repeat(64), pages: 1, indexed: true, cached: false }));
      } else {
        response.setHeader('Content-Type', 'application/x-ndjson');
        response.end(`${JSON.stringify({ type: 'answer', data: { strategy: 'kg', document_ids: [documentId], answer: 'Answer.', citations: [{ document_id: documentId, page: 2, chunk_id: `${documentId.slice(0, 12)}-p1-0` }] } })}\n`);
      }
    });

    try {
      await expect(client.indexPrivateDocument({ ownerId, documentId, pdf: Buffer.from('%PDF-') })).rejects.toBeInstanceOf(RagUnavailableError);
      await expect(client.askPrivateDocuments({ ownerId, documentIds: [documentId], question: 'Question' })).rejects.toBeInstanceOf(RagUnavailableError);
      await expect(client.askPrivateDocuments({ ownerId, documentIds: [documentId], question: 'x'.repeat(4001) })).rejects.toBeInstanceOf(RagUnavailableError);
      expect(requests).toBe(2);
    } finally {
      await stopServer(server);
    }
  });

  it('accepts an explicit vector strategy and rejects mismatched strategy responses', async () => {
    const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const pdf = Buffer.from('%PDF-1.4\nSynthetic page\n%%EOF');
    const documentId = createHash('sha256').update(pdf).digest('hex');
    const bodies: Array<Record<string, unknown>> = [];
    let responseStrategy: 'kg' | 'vector' = 'vector';
    const { client, server } = await startServer(async (request, response) => {
      const body = JSON.parse(await bodyText(request)) as Record<string, unknown>;
      bodies.push(body);
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ strategy: responseStrategy, owner_id: ownerId, document_id: documentId, pages: 1, indexed: true, cached: false }));
    });

    try {
      await expect(client.indexPrivateDocument({ ownerId, documentId, pdf, strategy: 'vector' })).resolves.toEqual({ pages: 1, cached: false });
      expect(bodies[0]).toEqual({ owner_id: ownerId, document_id: documentId, strategy: 'vector', pdf_base64: pdf.toString('base64') });
      responseStrategy = 'kg';
      await expect(client.indexPrivateDocument({ ownerId, documentId, pdf, strategy: 'vector' })).rejects.toBeInstanceOf(RagUnavailableError);
      await expect(client.indexPrivateDocument({ ownerId, documentId, pdf, strategy: 'hybrid' as never })).rejects.toBeInstanceOf(RagUnavailableError);
      expect(bodies).toHaveLength(2);
    } finally {
      await stopServer(server);
    }
  });

  it('streams retrieval, deltas and terminal answers and keeps legacy terminal-only support', async () => {
    const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const documentId = createHash('sha256').update('%PDF-1.4\nstream\n%%EOF').digest('hex');
    const chunkId = `${documentId.slice(0, 12)}-p1-0`;
    const citation = { document_id: documentId, page: 1, chunk_id: chunkId, asset_id: null };
    const answer = { strategy: 'vector', document_ids: [documentId], answer: 'Grounded synthetic answer.', citations: [citation] };
    let legacy = false;
    const bodies: Array<Record<string, unknown>> = [];
    const { client, server } = await startServer(async (request, response) => {
      bodies.push(JSON.parse(await bodyText(request)) as Record<string, unknown>);
      response.setHeader('Content-Type', 'application/x-ndjson');
      if (legacy) {
        response.end(`${JSON.stringify({ type: 'answer', data: answer })}\n`);
        return;
      }
      response.write(`${JSON.stringify({ type: 'retrieval', data: { sources: [citation] } })}\n`);
      const deltaLine = `${JSON.stringify({ type: 'delta', data: { text: 'Grounded ' } })}\n${JSON.stringify({ type: 'delta', data: { text: 'synthetic answer.' } })}\n`;
      const bytes = Buffer.from(deltaLine, 'utf8');
      response.write(bytes.subarray(0, 5));
      response.write(bytes.subarray(5, 17));
      response.write(bytes.subarray(17));
      response.end(`${JSON.stringify({ type: 'answer', data: answer })}\n`);
    });
    const input = { ownerId, documentIds: [documentId], question: 'What is stated?', strategy: 'vector' as const };

    try {
      const events: string[] = [];
      const result = await client.askPrivateDocuments(input, undefined, {
        onRetrieval: (sources) => events.push(`retrieval:${sources[0]?.chunkId}`),
        onDelta: (delta) => events.push(`delta:${delta}`),
      });
      expect(result).toEqual({
        answer: 'Grounded synthetic answer.',
        citations: [{ documentId, page: 1, chunkId }],
      });
      expect(events).toEqual(['retrieval:' + chunkId, 'delta:Grounded ', 'delta:synthetic answer.']);
      expect(bodies[0]).toEqual({ owner_id: ownerId, document_ids: [documentId], strategy: 'vector', question: 'What is stated?', stream: true });

      legacy = true;
      const legacyEvents: string[] = [];
      const legacyResult = await client.askPrivateDocuments(input, undefined, {
        onRetrieval: () => legacyEvents.push('retrieval'),
        onDelta: () => legacyEvents.push('delta'),
      });
      expect(legacyResult.answer).toBe('Grounded synthetic answer.');
      expect(legacyEvents).toEqual([]);
    } finally {
      await stopServer(server);
    }
  });

  it('forwards hybrid for buffered and streaming asks while accepting legacy terminal-only NDJSON', async () => {
    const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const documentId = createHash('sha256').update('%PDF-1.4\nhybrid\n%%EOF').digest('hex');
    const chunkId = `${documentId.slice(0, 12)}-p1-0`;
    const citation = { document_id: documentId, page: 1, chunk_id: chunkId };
    const answer = { strategy: 'hybrid', document_ids: [documentId], answer: 'Hybrid answer.', citations: [citation] };
    const bodies: Array<Record<string, unknown>> = [];
    let legacy = false;
    const { client, server } = await startServer(async (request, response) => {
      bodies.push(JSON.parse(await bodyText(request)) as Record<string, unknown>);
      response.setHeader('Content-Type', 'application/x-ndjson');
      if (!legacy) response.write(`${JSON.stringify({ type: 'retrieval', data: { sources: [citation] } })}\n`);
      response.end(`${JSON.stringify({ type: 'answer', data: answer })}\n`);
    });
    const input = { ownerId, documentIds: [documentId], question: 'Question', strategy: 'hybrid' as const };

    try {
      await expect(client.askPrivateDocuments(input)).resolves.toEqual({
        answer: 'Hybrid answer.',
        citations: [{ documentId, page: 1, chunkId }],
      });
      expect(bodies[0]).toMatchObject({ strategy: 'hybrid', stream: true });

      legacy = true;
      const stream = await client.openPrivateAsk(input);
      const events: string[] = [];
      for await (const event of stream.events) events.push(event.type);
      expect(events).toEqual(['answer']);
      expect(bodies[1]).toMatchObject({ strategy: 'hybrid', stream: true });
    } finally {
      await stopServer(server);
    }
  });

  it('lights up events before the terminal answer and rejects malformed stream order', async () => {
    const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const documentId = createHash('sha256').update('%PDF-1.4\norder\n%%EOF').digest('hex');
    const chunkId = `${documentId.slice(0, 12)}-p1-0`;
    const citation = { document_id: documentId, page: 1, chunk_id: chunkId };
    const answer = { strategy: 'kg', document_ids: [documentId], answer: 'Hello world', citations: [citation] };
    let mode = 'stream';
    let releaseSecondDelta!: () => void;
    const secondDeltaGate = new Promise<void>((resolve) => { releaseSecondDelta = resolve; });
    const { client, server } = await startServer(async (_request, response) => {
      response.setHeader('Content-Type', 'application/x-ndjson');
      if (mode === 'stream') {
        response.write(`${JSON.stringify({ type: 'retrieval', data: { sources: [citation] } })}\n`);
        response.write(`${JSON.stringify({ type: 'delta', data: { text: 'Hello ' } })}\n`);
        await secondDeltaGate;
        response.write(`${JSON.stringify({ type: 'delta', data: { text: 'world' } })}\n`);
        response.end(`${JSON.stringify({ type: 'answer', data: answer })}\n`);
      } else if (mode === 'delta-first') {
        response.end(`${JSON.stringify({ type: 'delta', data: { text: 'Hello' } })}\n${JSON.stringify({ type: 'answer', data: answer })}\n`);
      } else if (mode === 'after-terminal') {
        response.end(`${JSON.stringify({ type: 'answer', data: answer })}\n${JSON.stringify({ type: 'error', error: { code: 'late', message: 'Late' } })}\n`);
      } else if (mode === 'bad-strategy') {
        response.end(`${JSON.stringify({ type: 'answer', data: { ...answer, strategy: 'vector' } })}\n`);
      }
    });
    const input = { ownerId, documentIds: [documentId], question: 'Question' };

    try {
      const seen: string[] = [];
      const resultPromise = client.askPrivateDocuments(input, undefined, {
        onRetrieval: () => seen.push('retrieval'),
        onDelta: (delta) => seen.push(`delta:${delta}`),
      });
      await vi.waitFor(() => expect(seen).toEqual(['retrieval', 'delta:Hello ']));
      expect(seen).not.toContain('delta:world');
      releaseSecondDelta();
      await expect(resultPromise).resolves.toEqual({
        answer: 'Hello world',
        citations: [{ documentId, page: 1, chunkId }],
      });
      expect(seen).toEqual(['retrieval', 'delta:Hello ', 'delta:world']);

      mode = 'delta-first';
      await expect(client.askPrivateDocuments(input)).rejects.toBeInstanceOf(RagUnavailableError);
      mode = 'after-terminal';
      await expect(client.askPrivateDocuments(input)).rejects.toBeInstanceOf(RagUnavailableError);
      mode = 'bad-strategy';
      await expect(client.askPrivateDocuments(input)).rejects.toBeInstanceOf(RagUnavailableError);
    } finally {
      releaseSecondDelta();
      await stopServer(server);
    }
  });

  it('requests bounded PNG crops with auth and rejects invalid inputs or oversized responses', async () => {
    const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const pdf = Buffer.from('%PDF-1.4\ncrop\n%%EOF');
    const documentId = createHash('sha256').update(pdf).digest('hex');
    const chunkId = `${documentId.slice(0, 12)}-p2-0`;
    const png = Buffer.from('synthetic-png-bytes');
    let calls = 0;
    let mode = 'ok';
    const bodies: Array<Record<string, unknown>> = [];
    const { client, server } = await startServer(async (request, response) => {
      calls += 1;
      const body = JSON.parse(await bodyText(request)) as Record<string, unknown>;
      bodies.push(body);
      expect(request.headers.authorization).toBe('Bearer local-test-token');
      if (mode === 'missing') {
        response.statusCode = 404;
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ error: { code: 'document_not_found', message: 'Missing' } }));
        return;
      }
      if (mode === 'wrong-type') {
        response.setHeader('Content-Type', 'application/json');
        response.end('{}');
        return;
      }
      if (mode === 'declared-large') {
        response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(4 * 1024 * 1024 + 1) });
        response.end();
        return;
      }
      response.setHeader('Content-Type', 'image/png');
      response.end(png);
    });

    try {
      await expect(client.cropPrivateDocument({ ownerId, documentId, page: 2, chunkId })).resolves.toEqual(png);
      expect(bodies[0]).toEqual({ owner_id: ownerId, document_id: documentId, page: 2, chunk_id: chunkId });
      for (const invalid of [
        { ownerId: 'bad', documentId, page: 2, chunkId },
        { ownerId, documentId, page: 0, chunkId },
        { ownerId, documentId, page: 1, chunkId },
        { ownerId, documentId, page: 51, chunkId: `${documentId.slice(0, 12)}-p51-0` },
        { ownerId, documentId, page: 2, chunkId: `${documentId.slice(0, 12)}-p2-01` },
        { ownerId, documentId, page: 2, chunkId: `${'b'.repeat(12)}-p2-0` },
      ]) {
        await expect(client.cropPrivateDocument(invalid)).rejects.toBeInstanceOf(RagUnavailableError);
      }
      expect(calls).toBe(1);
      mode = 'missing';
      await expect(client.cropPrivateDocument({ ownerId, documentId, page: 2, chunkId })).rejects.toBeInstanceOf(RagWorkerDocumentMissingError);
      mode = 'wrong-type';
      await expect(client.cropPrivateDocument({ ownerId, documentId, page: 2, chunkId })).rejects.toBeInstanceOf(RagUnavailableError);
      mode = 'declared-large';
      await expect(client.cropPrivateDocument({ ownerId, documentId, page: 2, chunkId })).rejects.toBeInstanceOf(RagUnavailableError);
    } finally {
      await stopServer(server);
    }
  });

  it('allows bounded indexes despite JSON escaping and rejects oversized inputs', async () => {
    let requests = 0;
    const { client, server } = await startServer(async (_request, response) => {
      requests += 1;
      response.end('{}');
    });

    try {
      await expect(
        client.answer({ question: 'too-large', pdf: Buffer.alloc(5 * 1024 * 1024 + 1) }),
      ).rejects.toBeInstanceOf(RagUnavailableError);
      await expect(
        client.answer({ question: 'too-large', index: 'x'.repeat(MAX_RAG_INDEX_BYTES + 1) }),
      ).rejects.toBeInstanceOf(RagUnavailableError);
      expect(requests).toBe(0);
    } finally {
      await stopServer(server);
    }
  });

  it('bounds serialized request transport for a full-size opaque index', async () => {
    let contentLength = 0;
    const { client, server } = await startServer(async (request, response) => {
      contentLength = Number(request.headers['content-length']);
      await bodyText(request);
      response.statusCode = 409;
      response.end();
    });

    try {
      await expect(
        client.answer({ question: 'question', index: '\\\\'.repeat(MAX_RAG_INDEX_BYTES / 2) }),
      ).rejects.toBeInstanceOf(RagStaleIndexError);
      expect(contentLength).toBeGreaterThan(9 * 1024 * 1024);
      expect(contentLength).toBeLessThanOrEqual(MAX_RAG_INDEX_BYTES * 2 + 128 * 1024);
    } finally {
      await stopServer(server);
    }
  });
});
