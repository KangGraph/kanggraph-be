import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { isAllowedRagServiceUrl, RagClient } from './rag-client.service.js';

async function bodyText(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

describe('RagClient', () => {
  it('allows only the private worker host or a local development endpoint', () => {
    expect(isAllowedRagServiceUrl('http://rag.internal')).toBe(true);
    expect(isAllowedRagServiceUrl('https://rag.internal')).toBe(true);
    expect(isAllowedRagServiceUrl('https://public.example')).toBe(false);
    expect(isAllowedRagServiceUrl('http://rag.internal/v1')).toBe(false);
  });

  it('strips the storage slash from index, ask, and crop wire prefixes', async () => {
    const requests: Array<{ path: string; body: Record<string, unknown>; authorization?: string }> = [];
    const server = createServer(async (request, response) => {
      const body = await bodyText(request);
      requests.push({
        path: request.url ?? '',
        body: body ? (JSON.parse(body) as Record<string, unknown>) : {},
        authorization: request.headers.authorization as string | undefined,
      });
      if (request.url === '/v1/index') {
        response.setHeader('Content-Type', 'application/x-ndjson');
        response.end(
          `${JSON.stringify({ status: 'ready', stage: 'ready', page: 1, total_pages: 1, error: null })}\n`,
        );
      } else if (request.url === '/v1/ask') {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ answer: 'Answer', citations: [] }));
      } else {
        response.setHeader('Content-Type', 'image/png');
        response.end(Buffer.from([137, 80, 78, 71]));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    const config = {
      get: (key: string) =>
        ({
          RAG_API_URL: `http://127.0.0.1:${address.port}`,
          RAG_SERVICE_TOKEN: 'local-test-token',
        })[key],
    };
    const client = new RagClient(config as never);
    const storedPrefix = 'rag/owner/hash/fingerprint/document-id/';

    try {
      await client.index(storedPrefix, 10, AbortSignal.timeout(2000), async () => {});
      await client.ask(storedPrefix, 'Question');
      await client.crop(storedPrefix, 'chunk-1');

      expect(requests.map(({ path }) => path)).toEqual(['/v1/index', '/v1/ask', '/v1/crop']);
      expect(requests.map(({ authorization }) => authorization)).toEqual([
        'Bearer local-test-token',
        'Bearer local-test-token',
        'Bearer local-test-token',
      ]);
      expect(requests.map(({ body }) => body.object_prefix)).toEqual([
        storedPrefix.slice(0, -1),
        storedPrefix.slice(0, -1),
        storedPrefix.slice(0, -1),
      ]);
      expect(requests.every(({ body }) => !String(body.object_prefix).endsWith('/'))).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
