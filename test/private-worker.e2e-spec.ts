import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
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
  let holdNextIndex = false;
  let indexGate: Promise<void> | undefined;
  let signalIndex: (() => void) | undefined;
  let originalEnvironment: Record<string, string | undefined>;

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
      const requestBody = body ? JSON.parse(body) as Record<string, unknown> : {};
      const path = incoming.url ?? '';
      workerRequests.push({ path, body: requestBody, authorization });
      if (authorization !== 'Bearer synthetic-private-worker-token') {
        response.writeHead(401, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 'unauthorized', message: 'Not authenticated' } }));
        return;
      }
      if (path === '/v1/index') {
        if (holdNextIndex) {
          holdNextIndex = false;
          signalIndex?.();
          await indexGate;
        }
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
    process.env.RAG_INDEX_TIMEOUT_MS = '10000';
    process.env.RAG_ARTIFACT_SWEEP_ENABLED = 'true';
    process.env.RAG_ARTIFACT_S3_ENDPOINT_URL = artifactEndpoint;
    process.env.RAG_ARTIFACT_S3_BUCKET = artifactBucket;
    process.env.RAG_ARTIFACT_S3_ACCESS_KEY_ID = artifactAccessKey!;
    process.env.RAG_ARTIFACT_S3_SECRET_ACCESS_KEY = artifactSecretKey!;
    process.env.RAG_ARTIFACT_S3_REGION = artifactRegion!;

    const storedFiles = new Map<string, Buffer>();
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

  it('authorizes the unchanged chat flow, deduplicates hashes, serializes indexing, and safely expires worker prefixes', async () => {
    const uploadRagPdf = async (agent: Agent) => {
      const response = await agent.post('/api/v1/documents')
        .attach('file', syntheticPdf, { filename: 'synthetic.pdf', contentType: 'application/pdf' })
        .field('acceptProcessing', 'true')
        .expect(201);
      return response.body.id as string;
    };
    const stream = (agent: Agent, chatId: string, documentIds: string[], consent = true) =>
      agent.post(`/api/v1/chats/${chatId}/stream`).send({
        messages: [{ id: randomUUID(), role: 'user', parts: [{ type: 'text', text: 'What does the synthetic source say?' }] }],
        modelId: 'synthetic-model',
        ragDocumentIds: documentIds,
        ...(consent ? { acceptProcessing: true } : {}),
      });

    const firstId = await uploadRagPdf(owner);
    const beforeDeniedReads = workerRequests.length;
    await stream(owner, ownerChatId, [firstId], false).expect(400);
    await stream(otherOwner, otherChatId, [firstId]).expect(404);
    expect(workerRequests).toHaveLength(beforeDeniedReads);

    const ordinary = await owner.post('/api/v1/files/upload')
      .attach('file', syntheticPdf, { filename: 'ordinary.pdf', contentType: 'application/pdf' })
      .expect(201);
    const ordinaryId = ordinary.body.attachment.id as string;
    await stream(owner, ownerChatId, [ordinaryId]).expect(404);
    expect(workerRequests).toHaveLength(beforeDeniedReads);

    let signalReceived!: () => void;
    let releaseIndex!: () => void;
    const receivedIndex = new Promise<void>((resolve) => { signalReceived = resolve; });
    indexGate = new Promise<void>((resolve) => { releaseIndex = resolve; });
    signalIndex = signalReceived;
    holdNextIndex = true;
    const firstAsk = stream(owner, ownerChatId, [firstId]).then((response) => response);
    await Promise.race([
      receivedIndex,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('Worker index was not called')), 10_000)),
    ]);
    const concurrent = await stream(owner, ownerChatId, [firstId]).expect(429);
    expect(concurrent.status).toBe(429);
    releaseIndex();
    const firstAnswer = await firstAsk;
    expect(firstAnswer.status).toBe(200);
    expect(firstAnswer.text).toContain('Synthetic evidence says the answer is 42.');
    expect(firstAnswer.text).toContain(`/api/v1/files/${firstId}#page=1`);
    signalIndex = undefined;
    indexGate = undefined;

    const duplicateId = await uploadRagPdf(owner);
    const otherOwnerId = await uploadRagPdf(otherOwner);
    const beforeMulti = workerRequests.length;
    const multiAnswer = await stream(owner, ownerChatId, [firstId, duplicateId]).expect(200);
    expect(multiAnswer.text).toContain(`/api/v1/files/${firstId}#page=1`);
    const asks = workerRequests.slice(beforeMulti).filter(({ path }) => path === '/v1/ask');
    const indexes = workerRequests.slice(beforeMulti).filter(({ path }) => path === '/v1/index');
    const digest = createHash('sha256').update(syntheticPdf).digest('hex');
    expect(asks).toHaveLength(1);
    expect(asks[0]?.body.document_ids).toEqual([digest]);
    expect(indexes).toHaveLength(1);
    expect(indexes[0]?.body.document_id).toBe(digest);

    const basePrefix = `docs/${ownerUserId}/${digest}/`;
    const ownerTwoPrefix = `docs/${otherUserId}/${digest}/`;
    const neighborPrefix = `docs/${ownerUserId}/${digest}-neighbor/`;
    const otherHashPrefix = `docs/${ownerUserId}/${'b'.repeat(64)}/`;
    const keys = [
      `${basePrefix}source.pdf`,
      `${basePrefix}graph.ttl`,
      `${basePrefix}parsers/parser-tag/assets/crop-1.png`,
      `${basePrefix}parsers/parser-tag/inventory.json`,
      `${ownerTwoPrefix}source.pdf`,
      `${neighborPrefix}keep.txt`,
      `${otherHashPrefix}keep.txt`,
    ];
    for (const key of keys) {
      await artifactClient.send(new PutObjectCommand({ Bucket: artifactBucket, Key: key, Body: Buffer.from('synthetic artifact') }));
    }

    await database.query('UPDATE rag_documents SET expires_at = now() - interval \'1 minute\' WHERE id = $1', [firstId]);
    const sweeper = app.get(RagArtifactExpiryService);
    await expect(sweeper.sweepExpired()).resolves.toMatchObject({ deferred: 1, completed: 0 });
    await expect(artifactClient.send(new HeadObjectCommand({ Bucket: artifactBucket, Key: `${basePrefix}graph.ttl` }))).resolves.toBeDefined();

    await database.query('UPDATE rag_documents SET expires_at = now() - interval \'1 minute\' WHERE id = $1', [duplicateId]);
    const beforeExpiredRead = workerRequests.length;
    await stream(owner, ownerChatId, [firstId]).expect(410);
    expect(workerRequests).toHaveLength(beforeExpiredRead);
    const artifactService = app.get(RagWorkerArtifactsService);
    const cleanupClient = (artifactService as unknown as { client: S3Client }).client;
    const originalSend = cleanupClient.send.bind(cleanupClient);
    let injectPartialFailure = true;
    const partialFailure = vi.spyOn(cleanupClient, 'send').mockImplementation((command, options) => {
      if (injectPartialFailure && command instanceof DeleteObjectsCommand) {
        injectPartialFailure = false;
        const objects = command.input.Delete?.Objects ?? [];
        const [first, ...remainingObjects] = objects;
        return originalSend(new DeleteObjectsCommand({
          Bucket: command.input.Bucket,
          Delete: { Objects: first ? [first] : [] },
        }), options).then((result) => ({
          ...result,
          Errors: remainingObjects.map(({ Key }) => ({ Key, Code: 'InternalError' })),
        }));
      }
      return originalSend(command, options);
    });
    await expect(sweeper.sweepExpired()).resolves.toMatchObject({ completed: 0, failed: 1 });
    partialFailure.mockRestore();
    const partialRows = await database.query('SELECT status FROM rag_documents WHERE id = ANY($1::uuid[])', [[firstId, duplicateId]]);
    expect(partialRows.rows.map(({ status }) => status)).toEqual(['deleting', 'deleting']);
    await database.query('UPDATE rag_documents SET cleanup_after = now() WHERE id = ANY($1::uuid[])', [[firstId, duplicateId]]);
    await expect(sweeper.sweepExpired()).resolves.toMatchObject({ completed: 1, failed: 0 });

    const remaining = await artifactClient.send(new ListObjectsV2Command({ Bucket: artifactBucket, Prefix: `docs/${ownerUserId}/` }));
    const remainingKeys = new Set((remaining.Contents ?? []).map(({ Key }) => Key));
    expect(remainingKeys.has(`${basePrefix}source.pdf`)).toBe(false);
    expect(remainingKeys.has(`${basePrefix}graph.ttl`)).toBe(false);
    expect(remainingKeys.has(`${basePrefix}parsers/parser-tag/assets/crop-1.png`)).toBe(false);
    expect(remainingKeys.has(`${basePrefix}parsers/parser-tag/inventory.json`)).toBe(false);
    expect(remainingKeys.has(`${neighborPrefix}keep.txt`)).toBe(true);
    expect(remainingKeys.has(`${otherHashPrefix}keep.txt`)).toBe(true);
    await expect(artifactClient.send(new HeadObjectCommand({ Bucket: artifactBucket, Key: `${ownerTwoPrefix}source.pdf` }))).resolves.toBeDefined();
    const retainedFiles = await database.query('SELECT id FROM files WHERE id = ANY($1::uuid[]) ORDER BY id', [[firstId, duplicateId, otherOwnerId, ordinaryId]]);
    expect(retainedFiles.rows).toHaveLength(4);
    const expiredRows = await database.query('SELECT status FROM rag_documents WHERE id = ANY($1::uuid[])', [[firstId, duplicateId]]);
    expect(expiredRows.rows.map(({ status }) => status)).toEqual(['expired', 'expired']);
  }, 60_000);
});
