import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { Pool } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FilesService,
  MAX_RAG_INDEX_BYTES,
  ragIndexObjectKey,
} from './files.service.js';
import { RagUploadQuotaError } from '../documents/rag-documents.repository.js';

const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const fileId = '12345678-1234-4234-8234-123456789abc';
const existingId = '22345678-1234-4234-8234-123456789abc';

type QueryResult = { rowCount?: number; rows?: unknown[] };

function setup(options: { existing?: unknown; activeCount?: number; dailyCount?: number } = {}) {
  const client = {
    query: vi.fn(async (query: string, _values?: unknown[]): Promise<QueryResult> => {
      if (query.includes('SELECT d.id')) {
        return { rows: options.existing ? [options.existing] : [] };
      }
      if (query.includes('SELECT count(*)::int AS count') && query.includes('date_trunc')) {
        return { rows: [{ count: options.dailyCount ?? 0 }] };
      }
      if (query.includes('SELECT count(*)::int AS count')) {
        return { rows: [{ count: options.activeCount ?? 0 }] };
      }
      return { rowCount: 1 };
    }),
    release: vi.fn(),
  };
  const db = {
    query: vi.fn().mockResolvedValue({ rowCount: 1, rows: [] }),
    connect: vi.fn().mockResolvedValue(client),
  };
  const storage = { send: vi.fn().mockResolvedValue(undefined) };
  const files = new FilesService(db as unknown as Pool, storage as unknown as S3Client);
  return { client, db, storage, files };
}

beforeEach(() => vi.clearAllMocks());

describe('FilesService RAG storage', () => {
  it('atomically registers a queued managed document beside its Files UUID with owner quota locks', async () => {
    const { client, files, storage } = setup();
    const body = Buffer.from('%PDF-1.4\\nSynthetic\\n%%EOF');
    const contentSha256 = createHash('sha256').update(body).digest('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const result = await files.uploadRagDocument(ownerId, {
      mimetype: 'application/pdf',
      size: body.byteLength,
      buffer: body,
      originalname: 'synthetic.pdf',
    }, {
      contentSha256,
      expiresAt,
      maxActiveDocuments: 5,
      maxUploadsPerDay: 10,
    });

    expect(result.attachment.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.attachment.name).toBe('synthetic.pdf');
    const calls = client.query.mock.calls;
    expect(calls[0]![0]).toBe('BEGIN');
    expect(calls[1]![0]).toContain('pg_advisory_xact_lock');
    expect(calls[1]![1]).toEqual([`private-worker-quota:${ownerId}`]);
    expect(calls[2]![1]).toEqual([`private-worker:${ownerId}:${contentSha256}`]);
    expect(calls[3]![0]).toContain('FROM rag_documents d');
    expect(calls[4]![0]).toContain('count(*)');
    expect(calls[5]![0]).toContain('date_trunc');
    expect(calls[6]![0]).toContain('INSERT INTO files');
    expect(calls[7]![0]).toContain('INSERT INTO rag_documents');
    expect(calls[8]![0]).toBe('COMMIT');
    const ragInsert = calls[7]![1];
    expect(ragInsert).toEqual([
      result.attachment.id,
      ownerId,
      'synthetic.pdf',
      contentSha256,
      `docs/${ownerId}/${contentSha256}/`,
      expiresAt,
    ]);
    expect(calls[7]![0]).toContain("'queued','queued'");
    expect(calls[7]![0]).toContain("'private_worker'");
    expect(storage.send).toHaveBeenCalledOnce();
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('returns the existing active owner document for duplicate content and removes the unused upload', async () => {
    const body = Buffer.from('%PDF-1.4\\nSynthetic\\n%%EOF');
    const contentSha256 = createHash('sha256').update(body).digest('hex');
    const { client, files, storage } = setup({
      existing: { id: existingId, name: 'existing.pdf', mimeType: 'application/pdf', size: body.byteLength },
    });

    const result = await files.uploadRagDocument(ownerId, {
      mimetype: 'application/pdf',
      size: body.byteLength,
      buffer: body,
      originalname: 'synthetic.pdf',
    }, { contentSha256, expiresAt: new Date(Date.now() + 60_000) });

    expect(result.attachment).toMatchObject({
      id: existingId,
      name: 'existing.pdf',
      contentType: 'application/pdf',
      size: body.byteLength,
      url: `/api/v1/files/${existingId}`,
    });
    expect(client.query.mock.calls.some(([query]) => String(query).includes('INSERT INTO files'))).toBe(false);
    expect(client.query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
    expect(storage.send).toHaveBeenCalledTimes(2);
    expect(storage.send.mock.calls[1]![0]).toBeInstanceOf(DeleteObjectCommand);
    expect((storage.send.mock.calls[1]![0] as DeleteObjectCommand).input.Key).not.toBe(existingId);
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('enforces active and daily upload quotas inside the owner-serialized transaction', async () => {
    const body = Buffer.from('%PDF-1.4\\nSynthetic\\n%%EOF');
    const contentSha256 = createHash('sha256').update(body).digest('hex');
    const active = setup({ activeCount: 2 });
    await expect(active.files.uploadRagDocument(ownerId, {
      mimetype: 'application/pdf', size: body.byteLength, buffer: body, originalname: 'synthetic.pdf',
    }, {
      contentSha256,
      expiresAt: new Date(Date.now() + 60_000),
      maxActiveDocuments: 2,
      maxUploadsPerDay: 10,
    })).rejects.toBeInstanceOf(RagUploadQuotaError);
    expect(active.client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(active.storage.send).toHaveBeenCalledTimes(2);

    const daily = setup({ activeCount: 1, dailyCount: 3 });
    await expect(daily.files.uploadRagDocument(ownerId, {
      mimetype: 'application/pdf', size: body.byteLength, buffer: body, originalname: 'synthetic.pdf',
    }, {
      contentSha256,
      expiresAt: new Date(Date.now() + 60_000),
      maxActiveDocuments: 5,
      maxUploadsPerDay: 3,
    })).rejects.toBeInstanceOf(RagUploadQuotaError);
    expect(daily.client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(daily.storage.send).toHaveBeenCalledTimes(2);
  });

  it('removes the uploaded file object and rolls back registration on a database failure', async () => {
    const { client, files, storage } = setup();
    const body = Buffer.from('%PDF-1.4\\nSynthetic\\n%%EOF');
    const contentSha256 = createHash('sha256').update(body).digest('hex');
    client.query.mockImplementation(async (query: string): Promise<QueryResult> => {
      if (query.includes('INSERT INTO rag_documents')) throw new Error('database failure');
      if (query.includes('SELECT d.id')) return { rows: [] };
      if (query.includes('SELECT count(*)::int AS count')) return { rows: [{ count: 0 }] };
      return { rowCount: 1 };
    });

    await expect(files.uploadRagDocument(ownerId, {
      mimetype: 'application/pdf', size: body.byteLength, buffer: body, originalname: 'synthetic.pdf',
    }, { contentSha256, expiresAt: new Date(Date.now() + 60_000) })).rejects.toThrow('database failure');
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(storage.send).toHaveBeenCalledTimes(2);
    expect((storage.send.mock.calls[1]![0] as DeleteObjectCommand).input).toMatchObject({ Bucket: 'kanggraph-files' });
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('deletes an owned document source object and its Files row', async () => {
    const { db, files, storage } = setup();

    await files.deleteRagDocumentSource(ownerId, fileId);

    expect(storage.send).toHaveBeenCalledOnce();
    expect(storage.send.mock.calls[0]![0]).toBeInstanceOf(DeleteObjectCommand);
    expect((storage.send.mock.calls[0]![0] as DeleteObjectCommand).input).toMatchObject({
      Bucket: 'kanggraph-files',
      Key: fileId,
    });
    expect(db.query).toHaveBeenCalledWith(
      'DELETE FROM files WHERE id=$1 AND user_id=$2 AND path=$1::text',
      [fileId, ownerId],
    );
    await expect(files.deleteRagDocumentSource('not-owner', fileId)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('builds an owner-scoped immutable key and rejects unsafe path segments', () => {
    expect(ragIndexObjectKey(ownerId, fileId, 'worker-v1')).toBe(
      `rag-index/v1/${ownerId}/${fileId}/worker-v1.json`,
    );
    expect(() => ragIndexObjectKey('../owner', fileId, 'worker-v1')).toThrow();
    expect(() => ragIndexObjectKey(ownerId, '../file', 'worker-v1')).toThrow();
    expect(() => ragIndexObjectKey(ownerId, fileId, '../worker')).toThrow();
  });

  it('stores bounded index JSON in the existing private Files bucket', async () => {
    const { files, storage } = setup();

    await files.putRagIndex(ownerId, fileId, 'worker-v1', '{"version":1}');
    const command = storage.send.mock.calls[0]![0] as PutObjectCommand;
    expect(command.input).toMatchObject({
      Bucket: 'kanggraph-files',
      Key: `rag-index/v1/${ownerId}/${fileId}/worker-v1.json`,
      Body: Buffer.from('{"version":1}'),
      ContentType: 'application/json',
    });

    await expect(
      files.putRagIndex(ownerId, fileId, 'worker-v1', 'x'.repeat(MAX_RAG_INDEX_BYTES + 1)),
    ).rejects.toThrow();
    expect(storage.send).toHaveBeenCalledOnce();
  });

  it('bounds index reads and treats only a missing private object as a cache miss', async () => {
    const { files, storage } = setup();
    storage.send.mockResolvedValueOnce({
      Body: Readable.from([Buffer.from('{"version":1}')]),
      ContentLength: 13,
    });
    await expect(
      files.getRagIndex(ownerId, fileId, 'worker-v1'),
    ).resolves.toBe('{"version":1}');

    storage.send.mockRejectedValueOnce(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
    await expect(
      files.getRagIndex(ownerId, fileId, 'worker-v1'),
    ).resolves.toBeUndefined();

    storage.send.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(files.getRagIndex(ownerId, fileId, 'worker-v1')).rejects.toThrow(
      'storage unavailable',
    );

    storage.send.mockResolvedValueOnce({
      Body: Readable.from([Buffer.alloc(MAX_RAG_INDEX_BYTES + 1)]),
      ContentLength: MAX_RAG_INDEX_BYTES + 1,
    });
    await expect(files.getRagIndex(ownerId, fileId, 'worker-v1')).rejects.toThrow(
      'Invalid RAG index object',
    );

    storage.send.mockResolvedValueOnce({
      Body: Readable.from([Buffer.alloc(MAX_RAG_INDEX_BYTES + 1)]),
    });
    await expect(files.getRagIndex(ownerId, fileId, 'worker-v1')).rejects.toThrow(
      'Invalid RAG index object',
    );
  });

  it('scopes ordinary PDF reads to the owner before touching storage', async () => {
    const { db, files, storage } = setup();
    db.query.mockResolvedValueOnce({ rows: [] });

    await expect(files.getOwned('other-owner', fileId)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('WHERE f.id=$1 AND f.user_id=$2'),
      [fileId, 'other-owner'],
    );
    expect(db.query.mock.calls[0]![0]).toContain('LEFT JOIN rag_documents d');
    expect(storage.send).not.toHaveBeenCalled();
  });

  it('denies expired or deleted document sources through the ordinary file route without reading storage', async () => {
    for (const row of [
      {
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        size: 21,
        path: fileId,
        ragDocumentId: fileId,
        ragAccessible: false,
      },
      {
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        size: 21,
        path: fileId,
        ragDocumentId: fileId,
        ragAccessible: null,
      },
    ]) {
      const { db, files, storage } = setup();
      db.query.mockResolvedValueOnce({ rows: [row] });

      await expect(files.getOwned(ownerId, fileId)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(storage.send).not.toHaveBeenCalled();
    }
  });

  it('serves active document sources and ordinary files when no document row exists', async () => {
    for (const extra of [
      { ragDocumentId: null, ragAccessible: null },
      { ragDocumentId: fileId, ragAccessible: true },
    ]) {
      const { db, files, storage } = setup();
      db.query.mockResolvedValueOnce({
        rows: [
          {
            filename: 'report.pdf',
            mimeType: 'application/pdf',
            size: 21,
            path: fileId,
            ...extra,
          },
        ],
      });
      storage.send.mockResolvedValueOnce({
        Body: { transformToByteArray: async () => Buffer.from('%PDF-1.4\n%%EOF') },
      });

      await expect(files.getOwned(ownerId, fileId)).resolves.toMatchObject({
        name: 'report.pdf',
        type: 'application/pdf',
        size: 21,
      });
    }
  });

  it('returns the file size needed for RAG limits after owner-scoped lookup', async () => {
    const { db, files, storage } = setup();
    db.query.mockResolvedValueOnce({
      rows: [{ filename: 'report.pdf', mimeType: 'application/pdf', size: 21, path: fileId }],
    });
    storage.send.mockResolvedValueOnce({
      Body: {
        transformToByteArray: async () => Buffer.from('%PDF-1.4\n%%EOF'),
      },
    });

    await expect(files.getOwned(ownerId, fileId)).resolves.toMatchObject({
      name: 'report.pdf',
      type: 'application/pdf',
      size: 21,
    });
    expect((storage.send.mock.calls[0]![0] as GetObjectCommand).input).toMatchObject({
      Bucket: 'kanggraph-files',
      Key: fileId,
    });
  });
});
