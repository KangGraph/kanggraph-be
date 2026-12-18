import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { StandardSchemaValidationPipe } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import request from 'supertest';
import type { Agent } from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ModelsService } from '../src/models/models.service.js';
import { RagArtifactExpiryService } from '../src/documents/rag-artifact-expiry.service.js';
import { RagWorkerArtifactsService } from '../src/documents/rag-worker-artifacts.service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const artifactEndpoint = process.env.TEST_ARTIFACT_S3_ENDPOINT_URL;
const artifactAccessKey = process.env.TEST_ARTIFACT_S3_ACCESS_KEY_ID;
const artifactSecretKey = process.env.TEST_ARTIFACT_S3_SECRET_ACCESS_KEY;
const artifactRegion = process.env.TEST_ARTIFACT_S3_REGION;
const integrationConfigured = Boolean(
  databaseUrl && artifactEndpoint && artifactAccessKey && artifactSecretKey && artifactRegion,
);
const suite = integrationConfigured ? describe : describe.skip;
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const syntheticPdf = Buffer.from('%PDF-1.4\nSynthetic evidence says the answer is 42.\n%%EOF');
const digest = createHash('sha256').update(syntheticPdf).digest('hex');

function pageCount(pdf: Buffer) {
  const match = /PAGES:(\d+)/.exec(pdf.toString('latin1'));
  return match ? Number(match[1]) : 1;
}

async function bodyText(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function applyMigrations(pool: Pool) {
  await migrate(drizzle(pool), {
    migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  });
}

async function waitForDocument(
  agent: Agent,
  id: string,
  status: 'queued' | 'indexing' | 'ready' | 'failed',
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await agent.get('/api/v1/documents').expect(200);
    const document = (response.body as Array<{
      id: string;
      status: string;
      readyStrategies: string[];
      processedPages: number | null;
      totalPages: number | null;
      errorCode: string | null;
    }>).find((item) => item.id === id);
    if (document?.status === status) return document;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Document ${id} did not reach ${status}`);
}

async function uploadPdf(agent: Agent, pdf = syntheticPdf, filename = 'synthetic.pdf') {
  const response = await agent.post('/api/v1/documents')
    .attach('file', pdf, { filename, contentType: 'application/pdf' })
    .field('acceptProcessing', 'true')
    .expect(201);
  return response.body as {
    id: string;
    name: string;
    status: string;
    readyStrategies: string[];
    expiresAt: string;
    stage: string | null;
    processedPages: number | null;
    totalPages: number | null;
    errorCode: string | null;
  };
}

function uiStreamChunks(body: string): Array<Record<string, any>> {
  return body
    .split('\n')
    .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)) as Record<string, any>);
}

suite('Private worker backend integration', () => {
  let app: INestApplication;
  let worker: Server;
  let database: Pool;
  let artifactClient: S3Client;
  let artifactBucket: string;
  let owner: Agent;
  let otherOwner: Agent;
  let ownerUserId: string;
  let otherUserId: string;
  let ownerChatId: string;
  let otherChatId: string;
  let workerRequests: Array<{ path: string; body: Record<string, unknown>; authorization?: string }>;
  let originalEnvironment: Record<string, string | undefined>;
  let vectorAvailable = true;
  let legacyAskResponse = false;
  const storedFiles = new Map<string, Buffer>();

  beforeAll(async () => {
    const parsedDatabase = new URL(databaseUrl!);
    const parsedStorage = new URL(artifactEndpoint!);
    if (
      !localHosts.has(parsedDatabase.hostname) ||
      !localHosts.has(parsedStorage.hostname) ||
      parsedStorage.protocol !== 'http:'
    ) {
      throw new Error('Integration tests require loopback-only disposable PostgreSQL and S3 endpoints');
    }

    artifactBucket = `kg-worker-test-${randomUUID().slice(0, 8)}`;
    artifactClient = new S3Client({
      endpoint: artifactEndpoint,
      region: artifactRegion,
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: { accessKeyId: artifactAccessKey!, secretAccessKey: artifactSecretKey! },
    });
    await artifactClient.send(new CreateBucketCommand({ Bucket: artifactBucket }));

    database = new Pool({ connectionString: databaseUrl });
    await applyMigrations(database);

    originalEnvironment = {
      DATABASE_URL: process.env.DATABASE_URL,
      AUTH_SECRET: process.env.AUTH_SECRET,
      AI_API_KEY: process.env.AI_API_KEY,
      NODE_ENV: process.env.NODE_ENV,
      CHAT_RATE_LIMIT_MAX_REQUESTS: process.env.CHAT_RATE_LIMIT_MAX_REQUESTS,
      CHAT_RATE_LIMIT_WINDOW_SECONDS: process.env.CHAT_RATE_LIMIT_WINDOW_SECONDS,
      RAG_ENABLED: process.env.RAG_ENABLED,
      RAG_PROVIDER_CAPS_ACKNOWLEDGED: process.env.RAG_PROVIDER_CAPS_ACKNOWLEDGED,
      RAG_API_URL: process.env.RAG_API_URL,
      RAG_SERVICE_TOKEN: process.env.RAG_SERVICE_TOKEN,
      RAG_MAX_UPLOAD_BYTES: process.env.RAG_MAX_UPLOAD_BYTES,
      RAG_MAX_PAGES: process.env.RAG_MAX_PAGES,
      RAG_MAX_PAGES_PER_DAY: process.env.RAG_MAX_PAGES_PER_DAY,
      RAG_MAX_ACTIVE_DOCUMENTS: process.env.RAG_MAX_ACTIVE_DOCUMENTS,
      RAG_MAX_UPLOADS_PER_DAY: process.env.RAG_MAX_UPLOADS_PER_DAY,
      RAG_RETENTION_HOURS: process.env.RAG_RETENTION_HOURS,
      RAG_INDEX_TIMEOUT_MS: process.env.RAG_INDEX_TIMEOUT_MS,
      RAG_ARTIFACT_SWEEP_ENABLED: process.env.RAG_ARTIFACT_SWEEP_ENABLED,
      RAG_ARTIFACT_S3_ENDPOINT_URL: process.env.RAG_ARTIFACT_S3_ENDPOINT_URL,
      RAG_ARTIFACT_S3_BUCKET: process.env.RAG_ARTIFACT_S3_BUCKET,
      RAG_ARTIFACT_S3_ACCESS_KEY_ID: process.env.RAG_ARTIFACT_S3_ACCESS_KEY_ID,
      RAG_ARTIFACT_S3_SECRET_ACCESS_KEY: process.env.RAG_ARTIFACT_S3_SECRET_ACCESS_KEY,
      RAG_ARTIFACT_S3_REGION: process.env.RAG_ARTIFACT_S3_REGION,
    };

    workerRequests = [];
    worker = createServer(async (incoming, response) => {
      const body = await bodyText(incoming);
      const authorization = incoming.headers.authorization;
      const requestBody = body ? (JSON.parse(body) as Record<string, unknown>) : {};
      const path = incoming.url ?? '';
      workerRequests.push({ path, body: requestBody, authorization });
      if (authorization !== 'Bearer synthetic-private-worker-token') {
        response.writeHead(401, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 'unauthorized', message: 'Not authenticated' } }));
        return;
      }
      if (path === '/v1/pages') {
        const pdf = Buffer.from(String(requestBody.pdf_base64), 'base64');
        const documentId = createHash('sha256').update(pdf).digest('hex');
        if (documentId !== requestBody.document_id) {
          response.writeHead(422, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'document_id_mismatch', message: 'Document ID did not match' } }));
          return;
        }
        if (!pdf.subarray(0, 1024).includes(Buffer.from('%PDF-'))) {
          response.writeHead(422, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'invalid_pdf', message: 'Invalid PDF' } }));
          return;
        }
        const pages = pageCount(pdf);
        const maxPages = typeof requestBody.max_pages === 'number' ? requestBody.max_pages : 50;
        if (pages > maxPages) {
          response.writeHead(413, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'too_many_pages', message: 'PDF exceeds the configured page limit' } }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ pages }));
        return;
      }
      if (path === '/v1/index') {
        const pdf = Buffer.from(String(requestBody.pdf_base64), 'base64');
        const documentId = createHash('sha256').update(pdf).digest('hex');
        if (documentId !== requestBody.document_id) {
          response.writeHead(422, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'document_id_mismatch', message: 'Document ID did not match' } }));
          return;
        }
        const strategy = requestBody.strategy;
        if (strategy !== 'kg' && strategy !== 'vector') {
          response.writeHead(422, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'unsupported_strategy', message: 'Unsupported strategy' } }));
          return;
        }
        if (strategy === 'vector' && !vectorAvailable) {
          response.writeHead(501, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'strategy_unavailable', message: 'Vector retrieval is unavailable' } }));
          return;
        }
        const pages = pageCount(pdf);
        const maxPages = typeof requestBody.max_pages === 'number' ? requestBody.max_pages : 50;
        if (pages > maxPages) {
          response.writeHead(413, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'too_many_pages', message: 'PDF exceeds the configured page limit' } }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({
          strategy,
          owner_id: requestBody.owner_id,
          document_id: documentId,
          pages,
          indexed: true,
          cached: false,
        }));
        return;
      }
      if (path === '/v1/index/progress') {
        response.writeHead(404, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 'job_not_found', message: 'No active job' } }));
        return;
      }
      if (path === '/v1/ask') {
        const documentIds = requestBody.document_ids as string[];
        const strategy = requestBody.strategy === 'hybrid' ? 'hybrid' : requestBody.strategy === 'vector' ? 'vector' : 'kg';
        const answer = 'Synthetic evidence says the answer is 42.';
        const citations = documentIds.map((documentId) => ({
          document_id: documentId,
          page: 1,
          chunk_id: `${documentId.slice(0, 12)}-p1-0`,
        }));
        response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        if (requestBody.stream === true && !legacyAskResponse) {
          response.write(`${JSON.stringify({ type: 'retrieval', data: { sources: citations } })}\n`);
          response.write(`${JSON.stringify({ type: 'delta', data: { text: 'Synthetic evidence ' } })}\n`);
          response.write(`${JSON.stringify({ type: 'delta', data: { text: 'says the answer is 42.' } })}\n`);
        }
        response.end(`${JSON.stringify({
          type: 'answer',
          data: {
            strategy,
            document_ids: documentIds,
            answer,
            citations,
          },
        })}\n`);
        return;
      }
      if (path === '/v1/crop') {
        const documentId = requestBody.document_id;
        const page = requestBody.page;
        const chunkId = requestBody.chunk_id;
        if (
          page !== 1 ||
          typeof documentId !== 'string' ||
          typeof chunkId !== 'string' ||
          !chunkId.startsWith(`${documentId.slice(0, 12)}-p1-`)
        ) {
          response.writeHead(404, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'document_not_found', message: 'Crop not found' } }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'image/png' });
        response.end(Buffer.from('synthetic-crop-png'));
        return;
      }
      response.writeHead(404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { code: 'not_found', message: 'Not found' } }));
    });
    await new Promise<void>((resolve) => worker.listen(0, '127.0.0.1', resolve));
    const workerAddress = worker.address() as { port: number };

    process.env.DATABASE_URL = databaseUrl;
    process.env.AUTH_SECRET = randomUUID() + randomUUID();
    process.env.AI_API_KEY = 'synthetic-test-key';
    process.env.NODE_ENV = 'test';
    process.env.CHAT_RATE_LIMIT_MAX_REQUESTS = '100';
    process.env.CHAT_RATE_LIMIT_WINDOW_SECONDS = '60';
    process.env.RAG_ENABLED = 'true';
    process.env.RAG_PROVIDER_CAPS_ACKNOWLEDGED = 'false';
    process.env.RAG_API_URL = `http://127.0.0.1:${workerAddress.port}`;
    process.env.RAG_SERVICE_TOKEN = 'synthetic-private-worker-token';
    process.env.RAG_MAX_UPLOAD_BYTES = '5242880';
    process.env.RAG_MAX_PAGES = '50';
    process.env.RAG_MAX_PAGES_PER_DAY = '100';
    process.env.RAG_MAX_ACTIVE_DOCUMENTS = '5';
    process.env.RAG_MAX_UPLOADS_PER_DAY = '10';
    process.env.RAG_RETENTION_HOURS = '24';
    process.env.RAG_INDEX_TIMEOUT_MS = '10000';
    process.env.RAG_ARTIFACT_SWEEP_ENABLED = 'true';
    process.env.RAG_ARTIFACT_S3_ENDPOINT_URL = artifactEndpoint;
    process.env.RAG_ARTIFACT_S3_BUCKET = artifactBucket;
    process.env.RAG_ARTIFACT_S3_ACCESS_KEY_ID = artifactAccessKey!;
    process.env.RAG_ARTIFACT_S3_SECRET_ACCESS_KEY = artifactSecretKey!;
    process.env.RAG_ARTIFACT_S3_REGION = artifactRegion!;

    const filesStorage = {
      send: vi.fn(async (command: unknown) => {
        if (command instanceof PutObjectCommand) {
          storedFiles.set(command.input.Key!, Buffer.from(command.input.Body as Uint8Array));
          return {};
        }
        if (command instanceof GetObjectCommand) {
          const value = storedFiles.get(command.input.Key!);
          if (!value) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
          return { Body: { transformToByteArray: async () => value }, ContentLength: value.byteLength };
        }
        if (command instanceof DeleteObjectCommand) {
          storedFiles.delete(command.input.Key!);
          return {};
        }
        return {};
      }),
    };
    const { AppModule } = await import('../src/app.module.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(S3Client)
      .useValue(filesStorage)
      .overrideProvider(ModelsService)
      .useValue({
        list: vi.fn().mockResolvedValue({ models: [{ id: 'synthetic-model' }], defaultModelId: 'synthetic-model' }),
        provider: vi.fn(),
      })
      .compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    app.setGlobalPrefix('api/v1');
    await app.init();

    owner = request.agent(app.getHttpServer());
    otherOwner = request.agent(app.getHttpServer());
    const firstRegistration = await owner.post('/api/v1/auth/register').send({
      email: `worker-${randomUUID()}@example.test`,
      password: 'synthetic-password-123',
    }).expect(201);
    ownerUserId = firstRegistration.body.user.id as string;
    const secondRegistration = await otherOwner.post('/api/v1/auth/register').send({
      email: `worker-${randomUUID()}@example.test`,
      password: 'synthetic-password-123',
    }).expect(201);
    otherUserId = secondRegistration.body.user.id as string;
    ownerChatId = (await owner.post('/api/v1/chats').expect(201)).body.chat.id as string;
    otherChatId = (await otherOwner.post('/api/v1/chats').expect(201)).body.chat.id as string;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    if (worker?.listening) await new Promise<void>((resolve) => worker.close(() => resolve()));
    if (database) {
      if (ownerUserId || otherUserId) {
        const ids = [ownerUserId, otherUserId].filter(Boolean);
        await database.query('DELETE FROM rag_documents WHERE user_id = ANY($1::uuid[])', [ids]).catch(() => undefined);
        await database.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [ids]).catch(() => undefined);
      }
      await database.end();
    }
    if (artifactClient && artifactBucket) {
      let continuationToken: string | undefined;
      do {
        const page = await artifactClient.send(new ListObjectsV2Command({
          Bucket: artifactBucket,
          MaxKeys: 1000,
          ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
        })).catch(() => undefined);
        const keys = (page?.Contents ?? []).flatMap(({ Key }) => Key ? [{ Key }] : []);
        if (keys.length) await artifactClient.send(new DeleteObjectsCommand({ Bucket: artifactBucket, Delete: { Objects: keys } })).catch(() => undefined);
        continuationToken = page?.NextContinuationToken;
      } while (continuationToken);
      await artifactClient.send(new DeleteBucketCommand({ Bucket: artifactBucket })).catch(() => undefined);
      artifactClient.destroy();
    }
    for (const [key, value] of Object.entries(originalEnvironment ?? {})) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }, 60_000);

  it('authenticates document lifecycle, indexes KG and vector, streams asks with crops, deduplicates, and cleans sources and prefixes', async () => {
    const uploadRagPdf = (agent: Agent) => uploadPdf(agent);
    const stream = (
      agent: Agent,
      chatId: string,
      documentIds: string[],
      consent = true,
      ragStrategy?: 'kg' | 'vector' | 'hybrid',
    ) => agent.post(`/api/v1/chats/${chatId}/stream`).send({
      messages: [{ id: randomUUID(), role: 'user', parts: [{ type: 'text', text: 'What does the synthetic source say?' }] }],
      modelId: 'synthetic-model',
      ragDocumentIds: documentIds,
      ...(ragStrategy ? { ragStrategy } : {}),
      ...(consent ? { acceptProcessing: true } : {}),
    });

    const health = await request(app.getHttpServer()).get('/api/v1/healthz').expect(200);
    expect(health.body).toEqual({ status: 'ok' });
    expect(health.headers['cache-control']).toBe('no-store');

    await expect(owner.get('/api/v1/documents/config').expect(200)).resolves.toMatchObject({
      body: {
        enabled: true,
        maxUploadBytes: 5 * 1024 * 1024,
        maxPages: 50,
        maxPagesPerDay: 100,
        maxActiveDocuments: 5,
        maxUploadsPerDay: 10,
        remainingPagesToday: 100,
        remainingUploadsToday: 10,
        retentionHours: 24,
      },
    });
    const unconsented = await owner.post('/api/v1/documents')
      .attach('file', syntheticPdf, { filename: 'synthetic.pdf', contentType: 'application/pdf' });
    expect(unconsented.status).toBe(400);

    const uploaded = await uploadRagPdf(owner);
    expect(uploaded).toMatchObject({
      name: 'synthetic.pdf',
      status: expect.stringMatching(/^(queued|indexing|ready)$/),
      readyStrategies: expect.any(Array),
      expiresAt: expect.any(String),
      errorCode: null,
    });
    expect(Object.keys(uploaded).sort()).toEqual([
      'errorCode',
      'expiresAt',
      'id',
      'name',
      'processedPages',
      'readyStrategies',
      'stage',
      'status',
      'totalPages',
    ]);
    const ready = await waitForDocument(owner, uploaded.id, 'ready');
    expect(ready).toMatchObject({
      totalPages: 1,
      processedPages: 1,
      errorCode: null,
      readyStrategies: ['kg', 'vector', 'hybrid'],
    });

    const indexRequests = workerRequests.filter(
      ({ path, body }) => path === '/v1/index' && body.document_id === digest,
    );
    expect(indexRequests.map(({ body }) => body.strategy)).toEqual(['kg', 'vector']);
    for (const request of indexRequests) {
      expect(request.body).toMatchObject({
        owner_id: ownerUserId,
        document_id: digest,
        max_pages: 50,
      });
    }

    const beforeDeniedReads = workerRequests.filter(({ path }) => path === '/v1/ask').length;
    await stream(owner, ownerChatId, [uploaded.id], false).expect(400);
    await stream(otherOwner, otherChatId, [uploaded.id]).expect(404);
    const ordinary = await owner.post('/api/v1/files/upload')
      .attach('file', syntheticPdf, { filename: 'ordinary.pdf', contentType: 'application/pdf' })
      .expect(201);
    await stream(owner, ownerChatId, [ordinary.body.attachment.id]).expect(404);
    expect(workerRequests.filter(({ path }) => path === '/v1/ask')).toHaveLength(beforeDeniedReads);

    const chunkId = `${digest.slice(0, 12)}-p1-0`;
    const cropPath = `/api/v1/documents/${uploaded.id}/crop?page=1&chunkId=${encodeURIComponent(chunkId)}`;
    const answer = await stream(owner, ownerChatId, [uploaded.id]).expect(200);
    const answerChunks = uiStreamChunks(answer.text);
    expect(answerChunks.filter((chunk) => chunk.type === 'error')).toHaveLength(0);
    const retrievalIndex = answerChunks.findIndex((chunk) => chunk.type === 'data-retrieval');
    const textIndex = answerChunks.findIndex((chunk) => chunk.type === 'text-delta');
    expect(retrievalIndex).toBeGreaterThanOrEqual(0);
    expect(textIndex).toBeGreaterThan(retrievalIndex);
    expect(answerChunks[retrievalIndex]).toMatchObject({
      transient: true,
      data: { sources: [{ documentId: uploaded.id, page: 1, chunkId, fileName: 'synthetic.pdf' }] },
    });
    expect(
      answerChunks
        .filter((chunk) => chunk.type === 'text-delta')
        .map((chunk) => chunk.delta)
        .join(''),
    ).toBe('Synthetic evidence says the answer is 42.');
    expect(answer.text).not.toContain(digest);
    expect(answer.text).toContain(cropPath);
    expect(answer.text).toContain('"title":"synthetic.pdf · Page 1"');
    expect(workerRequests.filter(({ path }) => path === '/v1/ask').at(-1)?.body).toMatchObject({
      owner_id: ownerUserId,
      document_ids: [digest],
      strategy: 'kg',
      question: 'What does the synthetic source say?',
      stream: true,
    });
    const chat = await owner.get(`/api/v1/chats/${ownerChatId}`).expect(200);
    const assistant = [...(chat.body.messages as Array<{ role: string; parts: unknown[] }>)]
      .reverse()
      .find((message) => message.role === 'assistant');
    expect(assistant?.parts).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'source-url', title: 'synthetic.pdf · Page 1', url: cropPath }),
      expect.objectContaining({ type: 'text', text: 'Synthetic evidence says the answer is 42.' }),
    ]));

    const sharedChatId = (await owner.post('/api/v1/chats').expect(201)).body.chat.id as string;
    const sharedShare = await owner.post(`/api/v1/chats/${sharedChatId}/share`).expect(201);
    const sharedToken = sharedShare.body.shareId as string;
    await request(app.getHttpServer()).get(`/api/v1/shared/${sharedToken}`).expect(200);
    await stream(owner, sharedChatId, [uploaded.id]).expect(200);
    await request(app.getHttpServer()).get(`/api/v1/shared/${sharedToken}`).expect(404);

    const deniedShare = await owner.post(`/api/v1/chats/${ownerChatId}/share`).expect(403);
    expect(deniedShare.body).toEqual({
      code: 'private_document_chat',
      message: 'Document chats cannot be shared',
    });
    const deniedVisibility = await owner
      .patch(`/api/v1/chats/${ownerChatId}`)
      .send({ visibility: 'public' })
      .expect(403);
    expect(deniedVisibility.body).toMatchObject({ code: 'private_document_chat' });

    const historicalChatId = (await owner.post('/api/v1/chats').expect(201)).body.chat.id as string;
    const historicalShare = await owner.post(`/api/v1/chats/${historicalChatId}/share`).expect(201);
    await database.query(
      `INSERT INTO messages(chat_id,role,parts) VALUES($1,'assistant',$2::jsonb)`,
      [
        historicalChatId,
        JSON.stringify([
          {
            type: 'source-url',
            sourceId: 'historical-citation',
            url: '/api/v1/documents/00000000-0000-4000-8000-000000000000/crop?page=1&chunkId=000000000000-p1-0',
            title: 'Page 1',
          },
        ]),
      ],
    );
    await request(app.getHttpServer())
      .get(`/api/v1/shared/${historicalShare.body.shareId as string}`)
      .expect(404);

    const vectorAnswer = await stream(owner, ownerChatId, [uploaded.id], true, 'vector').expect(200);
    expect(
      uiStreamChunks(vectorAnswer.text)
        .filter((chunk) => chunk.type === 'text-delta')
        .map((chunk) => chunk.delta)
        .join(''),
    ).toBe('Synthetic evidence says the answer is 42.');
    expect(workerRequests.filter(({ path }) => path === '/v1/ask').at(-1)?.body).toMatchObject({
      owner_id: ownerUserId,
      document_ids: [digest],
      strategy: 'vector',
      stream: true,
    });

    const hybridAnswer = await stream(owner, ownerChatId, [uploaded.id], true, 'hybrid').expect(200);
    expect(uiStreamChunks(hybridAnswer.text).filter((chunk) => chunk.type === 'error')).toHaveLength(0);
    expect(workerRequests.filter(({ path }) => path === '/v1/ask').at(-1)?.body).toMatchObject({
      owner_id: ownerUserId,
      document_ids: [digest],
      strategy: 'hybrid',
      stream: true,
    });

    const cropResponse = await owner.get(cropPath).expect(200);
    expect(cropResponse.headers['content-type']).toContain('image/png');
    expect(cropResponse.headers['cache-control']).toBe('private, no-store');
    expect(Buffer.from(cropResponse.body)).toEqual(Buffer.from('synthetic-crop-png'));
    const cropRequest = workerRequests.filter(({ path }) => path === '/v1/crop').at(-1);
    expect(cropRequest?.body).toEqual({
      owner_id: ownerUserId,
      document_id: digest,
      page: 1,
      chunk_id: chunkId,
    });
    expect(Object.keys(cropRequest!.body).sort()).toEqual(['chunk_id', 'document_id', 'owner_id', 'page']);
    await request(app.getHttpServer()).get(cropPath).expect(401);
    await otherOwner.get(cropPath).expect(404);
    await owner.get(`/api/v1/documents/${uploaded.id}/crop?page=0&chunkId=${encodeURIComponent(chunkId)}`).expect(400);
    await owner.get(`/api/v1/documents/${uploaded.id}/crop?page=1&chunkId=bad`).expect(400);
    expect(workerRequests.filter(({ path }) => path === '/v1/crop')).toHaveLength(1);

    const duplicate = await uploadRagPdf(owner);
    expect(duplicate.id).toBe(uploaded.id);
    const listed = await owner.get('/api/v1/documents').expect(200);
    expect(listed.body.filter(({ id }: { id: string }) => id === uploaded.id)).toHaveLength(1);

    const otherUploaded = await uploadRagPdf(otherOwner);
    expect(otherUploaded.id).not.toBe(uploaded.id);
    await waitForDocument(otherOwner, otherUploaded.id, 'ready');

    const basePrefix = `docs/${ownerUserId}/${digest}/`;
    const neighborPrefix = `docs/${ownerUserId}/${digest}-neighbor/`;
    const otherPrefix = `docs/${otherUserId}/${digest}/`;
    const artifactKeys = [
      `${basePrefix}source.pdf`,
      `${basePrefix}graph.ttl`,
      `${basePrefix}parsers/parser-tag/assets/crop-1.png`,
      `${neighborPrefix}keep.txt`,
      `${otherPrefix}source.pdf`,
    ];
    for (const key of artifactKeys) {
      await artifactClient.send(new PutObjectCommand({ Bucket: artifactBucket, Key: key, Body: Buffer.from('synthetic artifact') }));
    }

    await owner.delete(`/api/v1/documents/${uploaded.id}`).expect(204);
    await expect(owner.get('/api/v1/documents/config').expect(200)).resolves.toMatchObject({
      body: { remainingPagesToday: 99, remainingUploadsToday: 9 },
    });
    const afterDelete = await owner.get('/api/v1/documents').expect(200);
    expect(afterDelete.body.some(({ id }: { id: string }) => id === uploaded.id)).toBe(false);
    await owner.get(`/api/v1/files/${uploaded.id}`).expect(404);
    expect(storedFiles.has(uploaded.id)).toBe(false);
    const remainingFiles = await database.query('SELECT id FROM files WHERE id = $1', [uploaded.id]);
    expect(remainingFiles.rows).toHaveLength(0);
    const remainingArtifacts = await artifactClient.send(new ListObjectsV2Command({ Bucket: artifactBucket, Prefix: `docs/${ownerUserId}/` }));
    const remainingKeys = new Set((remainingArtifacts.Contents ?? []).map(({ Key }) => Key));
    expect(remainingKeys.has(`${basePrefix}source.pdf`)).toBe(false);
    expect(remainingKeys.has(`${basePrefix}graph.ttl`)).toBe(false);
    expect(remainingKeys.has(`${basePrefix}parsers/parser-tag/assets/crop-1.png`)).toBe(false);
    expect(remainingKeys.has(`${neighborPrefix}keep.txt`)).toBe(true);
    await expect(artifactClient.send(new HeadObjectCommand({ Bucket: artifactBucket, Key: `${otherPrefix}source.pdf` }))).resolves.toBeDefined();
    await stream(owner, ownerChatId, [uploaded.id]).expect(410);
    await owner.get(cropPath).expect(410);

    const beforeExpiryAsk = workerRequests.filter(({ path }) => path === '/v1/ask').length;
    const beforeExpiryCrop = workerRequests.filter(({ path }) => path === '/v1/crop').length;
    await database.query('UPDATE rag_documents SET expires_at = now() - interval \'1 minute\' WHERE id = $1', [otherUploaded.id]);
    await otherOwner.get(`/api/v1/files/${otherUploaded.id}`).expect(404);
    await stream(otherOwner, otherChatId, [otherUploaded.id]).expect(410);
    await otherOwner
      .get(`/api/v1/documents/${otherUploaded.id}/crop?page=1&chunkId=${encodeURIComponent(chunkId)}`)
      .expect(410);
    expect(workerRequests.filter(({ path }) => path === '/v1/ask')).toHaveLength(beforeExpiryAsk);
    expect(workerRequests.filter(({ path }) => path === '/v1/crop')).toHaveLength(beforeExpiryCrop);
    const sweeper = app.get(RagArtifactExpiryService);
    await expect(sweeper.sweepExpired()).resolves.toMatchObject({ completed: 1 });
    expect(storedFiles.has(otherUploaded.id)).toBe(false);
    const expiredOtherFiles = await database.query('SELECT id FROM files WHERE id = $1', [otherUploaded.id]);
    expect(expiredOtherFiles.rows).toHaveLength(0);
    const expiredRows = await database.query('SELECT status FROM rag_documents WHERE id = ANY($1::uuid[])', [[uploaded.id, otherUploaded.id]]);
    expect(expiredRows.rows.map(({ status }) => status)).toEqual(['expired', 'expired']);
    const artifactService = app.get(RagWorkerArtifactsService);
    expect(artifactService.isEnabled()).toBe(true);
  }, 60_000);

  it('answers across two PDFs cited on the same page with trusted file names and per-document crops', async () => {
    const firstPdf = Buffer.from('%PDF-1.4\nSynthetic multi-document first evidence.\n%%EOF');
    const secondPdf = Buffer.from('%PDF-1.4\nSynthetic multi-document second evidence.\n%%EOF');
    const firstDigest = createHash('sha256').update(firstPdf).digest('hex');
    const secondDigest = createHash('sha256').update(secondPdf).digest('hex');
    const first = await uploadPdf(owner, firstPdf, 'multi-a.pdf');
    const second = await uploadPdf(owner, secondPdf, 'multi-b.pdf');
    try {
      await waitForDocument(owner, first.id, 'ready');
      await waitForDocument(owner, second.id, 'ready');
      const chatId = (await owner.post('/api/v1/chats').expect(201)).body.chat.id as string;
      const response = await owner.post(`/api/v1/chats/${chatId}/stream`).send({
        messages: [{
          id: randomUUID(),
          role: 'user',
          parts: [{ type: 'text', text: 'Compare both documents on page one.' }],
        }],
        modelId: 'synthetic-model',
        ragDocumentIds: [first.id, second.id],
        acceptProcessing: true,
      }).expect(200);
      const chunks = uiStreamChunks(response.text);
      expect(chunks.filter((chunk) => chunk.type === 'error')).toHaveLength(0);
      const firstChunk = `${firstDigest.slice(0, 12)}-p1-0`;
      const secondChunk = `${secondDigest.slice(0, 12)}-p1-0`;
      const firstCrop = `/api/v1/documents/${first.id}/crop?page=1&chunkId=${encodeURIComponent(firstChunk)}`;
      const secondCrop = `/api/v1/documents/${second.id}/crop?page=1&chunkId=${encodeURIComponent(secondChunk)}`;
      expect(chunks.find((chunk) => chunk.type === 'data-retrieval')).toMatchObject({
        transient: true,
        data: {
          sources: [
            { documentId: first.id, page: 1, chunkId: firstChunk, fileName: 'multi-a.pdf' },
            { documentId: second.id, page: 1, chunkId: secondChunk, fileName: 'multi-b.pdf' },
          ],
        },
      });
      expect(response.text).toContain('"title":"multi-a.pdf · Page 1"');
      expect(response.text).toContain('"title":"multi-b.pdf · Page 1"');
      expect(response.text).toContain(firstCrop);
      expect(response.text).toContain(secondCrop);
      const lastAsk = workerRequests.filter(({ path }) => path === '/v1/ask').at(-1)?.body;
      expect(lastAsk).toMatchObject({
        owner_id: ownerUserId,
        document_ids: [firstDigest, secondDigest],
        strategy: 'kg',
        stream: true,
      });
      expect(JSON.stringify(lastAsk)).not.toContain('multi-a.pdf');
      expect(JSON.stringify(lastAsk)).not.toContain('multi-b.pdf');
    } finally {
      await owner.delete(`/api/v1/documents/${first.id}`).catch(() => undefined);
      await owner.delete(`/api/v1/documents/${second.id}`).catch(() => undefined);
    }
  }, 60_000);

  it('enforces a per-user chat rate limit with a safe 429 and Retry-After before paid work', async () => {
    await database.query(
      `INSERT INTO chat_rate_limits (user_id, window_started_at, request_count)
       VALUES ($1, now(), 1000)
       ON CONFLICT (user_id) DO UPDATE
       SET window_started_at = now(), request_count = 1000`,
      [ownerUserId],
    );
    const beforeAsk = workerRequests.filter(({ path }) => path === '/v1/ask').length;
    const limited = await owner.post(`/api/v1/chats/${ownerChatId}/stream`).send({
      messages: [{ id: randomUUID(), role: 'user', parts: [{ type: 'text', text: 'Rate limited question' }] }],
      modelId: 'synthetic-model',
    }).expect(429);
    expect(limited.headers['retry-after']).toMatch(/^[1-9][0-9]*$/);
    expect(limited.body).toEqual({
      statusCode: 429,
      message: 'Too many chat requests. Please try again later.',
    });
    expect(workerRequests.filter(({ path }) => path === '/v1/ask')).toHaveLength(beforeAsk);
    await database.query('DELETE FROM chat_rate_limits WHERE user_id = $1', [ownerUserId]);
  }, 60_000);

  it('preserves KG when vector indexing is unavailable and supports legacy terminal-only asks', async () => {
    const alternatePdf = Buffer.from('%PDF-1.4\nSynthetic alternate evidence says the answer is 7.\n%%EOF');
    const alternateDigest = createHash('sha256').update(alternatePdf).digest('hex');
    const ask = (documentIds: string[], ragStrategy?: 'kg' | 'vector') =>
      owner.post(`/api/v1/chats/${ownerChatId}/stream`).send({
        messages: [{ id: randomUUID(), role: 'user', parts: [{ type: 'text', text: 'What does the alternate source say?' }] }],
        modelId: 'synthetic-model',
        ragDocumentIds: documentIds,
        ...(ragStrategy ? { ragStrategy } : {}),
        acceptProcessing: true,
      });
    vectorAvailable = false;
    let uploadedId: string | undefined;
    try {
      const uploaded = await uploadPdf(owner, alternatePdf, 'alternate.pdf');
      uploadedId = uploaded.id;
      const ready = await waitForDocument(owner, uploaded.id, 'ready');
      expect(ready).toMatchObject({
        status: 'ready',
        totalPages: 1,
        processedPages: 1,
        errorCode: null,
        readyStrategies: ['kg'],
      });
      expect(
        workerRequests
          .filter(({ path, body }) => path === '/v1/index' && body.document_id === alternateDigest)
          .map(({ body }) => body.strategy),
      ).toEqual(['kg', 'vector']);

      const beforeDeniedAsk = workerRequests.filter(({ path }) => path === '/v1/ask').length;
      await ask([uploaded.id], 'vector').expect(409);
      expect(workerRequests.filter(({ path }) => path === '/v1/ask')).toHaveLength(beforeDeniedAsk);

      const kgAnswer = await ask([uploaded.id], 'kg').expect(200);
      expect(
        uiStreamChunks(kgAnswer.text)
          .filter((chunk) => chunk.type === 'text-delta')
          .map((chunk) => chunk.delta)
          .join(''),
      ).toBe('Synthetic evidence says the answer is 42.');

      legacyAskResponse = true;
      const legacyAnswer = await ask([uploaded.id], 'kg').expect(200);
      legacyAskResponse = false;
      const legacyChunks = uiStreamChunks(legacyAnswer.text);
      expect(legacyChunks.filter((chunk) => chunk.type === 'error')).toHaveLength(0);
      expect(legacyChunks.filter((chunk) => chunk.type === 'data-retrieval')).toHaveLength(1);
      expect(
        legacyChunks
          .filter((chunk) => chunk.type === 'text-delta')
          .map((chunk) => chunk.delta)
          .join(''),
      ).toBe('Synthetic evidence says the answer is 42.');
      expect(legacyAnswer.text).toContain(
        `/api/v1/documents/${uploaded.id}/crop?page=1&chunkId=${encodeURIComponent(`${alternateDigest.slice(0, 12)}-p1-0`)}`,
      );
      expect(legacyAnswer.text).not.toContain(alternateDigest);
    } finally {
      vectorAvailable = true;
      legacyAskResponse = false;
      if (uploadedId) await owner.delete(`/api/v1/documents/${uploadedId}`).expect(204);
    }
  }, 60_000);
});
