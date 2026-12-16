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
    const document = (response.body as Array<{ id: string; status: string }>).find(
      (item) => item.id === id,
    );
    if (document?.status === status) return document;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Document ${id} did not reach ${status}`);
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
      RAG_ENABLED: process.env.RAG_ENABLED,
      RAG_API_URL: process.env.RAG_API_URL,
      RAG_SERVICE_TOKEN: process.env.RAG_SERVICE_TOKEN,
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
      if (path === '/v1/index') {
        const pdf = Buffer.from(String(requestBody.pdf_base64), 'base64');
        const documentId = createHash('sha256').update(pdf).digest('hex');
        if (documentId !== requestBody.document_id) {
          response.writeHead(422, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'document_id_mismatch', message: 'Document ID did not match' } }));
          return;
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({
          strategy: 'kg',
          owner_id: requestBody.owner_id,
          document_id: documentId,
          pages: 1,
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
        response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        response.end(`${JSON.stringify({
          type: 'answer',
          data: {
            strategy: 'kg',
            document_ids: documentIds,
            answer: 'Synthetic evidence says the answer is 42.',
            citations: documentIds.map((documentId) => ({
              document_id: documentId,
              page: 1,
              chunk_id: `${documentId.slice(0, 12)}-p1-0`,
            })),
          },
        })}\n`);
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
    process.env.RAG_ENABLED = 'true';
    process.env.RAG_API_URL = `http://127.0.0.1:${workerAddress.port}`;
    process.env.RAG_SERVICE_TOKEN = 'synthetic-private-worker-token';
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

  it('authenticates document lifecycle, indexes on upload, asks only ready data, deduplicates, and cleans sources and prefixes', async () => {
    const uploadRagPdf = async (agent: Agent) => {
      const response = await agent.post('/api/v1/documents')
        .attach('file', syntheticPdf, { filename: 'synthetic.pdf', contentType: 'application/pdf' })
        .field('acceptProcessing', 'true')
        .expect(201);
      return response.body as {
        id: string;
        name: string;
        status: string;
        expiresAt: string;
        stage: string | null;
        processedPages: number | null;
        totalPages: number | null;
        errorCode: string | null;
      };
    };
    const stream = (agent: Agent, chatId: string, documentIds: string[], consent = true) =>
      agent.post(`/api/v1/chats/${chatId}/stream`).send({
        messages: [{ id: randomUUID(), role: 'user', parts: [{ type: 'text', text: 'What does the synthetic source say?' }] }],
        modelId: 'synthetic-model',
        ragDocumentIds: documentIds,
        ...(consent ? { acceptProcessing: true } : {}),
      });

    await expect(owner.get('/api/v1/documents/config').expect(200)).resolves.toMatchObject({
      body: {
        enabled: true,
        maxUploadBytes: 5 * 1024 * 1024,
        maxPages: 10,
        maxActiveDocuments: 5,
        maxUploadsPerDay: 10,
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
      expiresAt: expect.any(String),
      errorCode: null,
    });
    expect(Object.keys(uploaded).sort()).toEqual([
      'errorCode',
      'expiresAt',
      'id',
      'name',
      'processedPages',
      'stage',
      'status',
      'totalPages',
    ]);
    const ready = await waitForDocument(owner, uploaded.id, 'ready');
    expect(ready).toMatchObject({ totalPages: 1, processedPages: 1, errorCode: null });

    const indexRequests = workerRequests.filter(({ path }) => path === '/v1/index');
    expect(indexRequests.at(-1)?.body).toMatchObject({
      owner_id: ownerUserId,
      document_id: digest,
      strategy: 'kg',
      max_pages: 10,
    });

    const beforeDeniedReads = workerRequests.filter(({ path }) => path === '/v1/ask').length;
    await stream(owner, ownerChatId, [uploaded.id], false).expect(400);
    await stream(otherOwner, otherChatId, [uploaded.id]).expect(404);
    const ordinary = await owner.post('/api/v1/files/upload')
      .attach('file', syntheticPdf, { filename: 'ordinary.pdf', contentType: 'application/pdf' })
      .expect(201);
    await stream(owner, ownerChatId, [ordinary.body.attachment.id]).expect(404);
    expect(workerRequests.filter(({ path }) => path === '/v1/ask')).toHaveLength(beforeDeniedReads);

    const answer = await stream(owner, ownerChatId, [uploaded.id]).expect(200);
    expect(answer.text).toContain('Synthetic evidence says the answer is 42.');
    expect(answer.text).toContain(`/api/v1/files/${uploaded.id}#page=1`);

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
    const afterDelete = await owner.get('/api/v1/documents').expect(200);
    expect(afterDelete.body.some(({ id }: { id: string }) => id === uploaded.id)).toBe(false);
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

    const beforeExpiryAsk = workerRequests.filter(({ path }) => path === '/v1/ask').length;
    await database.query('UPDATE rag_documents SET expires_at = now() - interval \'1 minute\' WHERE id = $1', [otherUploaded.id]);
    await stream(otherOwner, otherChatId, [otherUploaded.id]).expect(410);
    expect(workerRequests.filter(({ path }) => path === '/v1/ask')).toHaveLength(beforeExpiryAsk);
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
});
