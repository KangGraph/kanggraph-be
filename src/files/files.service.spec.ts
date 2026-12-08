import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { Pool } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FilesService,
  MAX_RAG_INDEX_BYTES,
  ragIndexObjectKey,
} from './files.service.js';

const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const fileId = '12345678-1234-4234-8234-123456789abc';

function setup() {
  const client = { query: vi.fn().mockResolvedValue({ rowCount: 1 }), release: vi.fn() };
  const db = { query: vi.fn(), connect: vi.fn().mockResolvedValue(client) };
  const storage = { send: vi.fn().mockResolvedValue(undefined) };
  const files = new FilesService(db as unknown as Pool, storage as unknown as S3Client);
  return { client, db, storage, files };
}

beforeEach(() => vi.clearAllMocks());

describe('FilesService RAG storage', () => {
  it('atomically registers a managed document beside its Files UUID', async () => {
    const { client, files, storage } = setup();
    const body = Buffer.from('%PDF-1.4\\nSynthetic\\n%%EOF');
    const contentSha256 = createHash('sha256').update(body).digest('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const result = await files.uploadRagDocument(ownerId, {
      mimetype: 'application/pdf',
      size: body.byteLength,
      buffer: body,
      originalname: 'synthetic.pdf',
    }, { contentSha256, expiresAt });

    expect(result.attachment.id).toMatch(/^[0-9a-f-]{36}$/);
    const operations = client.query.mock.calls.map(([query]) => String(query));
    expect(operations[0]).toBe('BEGIN');
    expect(operations[1]).toContain('pg_advisory_xact_lock');
    expect(operations[2]).toContain('INSERT INTO files');
    expect(operations[3]).toContain('INSERT INTO rag_documents');
    expect(operations[4]).toBe('COMMIT');
    const ragInsert = client.query.mock.calls[3]![1] as unknown[];
    expect(ragInsert).toEqual([
      result.attachment.id,
      ownerId,
      'synthetic.pdf',
      contentSha256,
      `docs/${ownerId}/${contentSha256}/`,
      expiresAt,
    ]);
    expect(operations[3]).toContain("'private_worker'");
    expect(storage.send).toHaveBeenCalledOnce();
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('removes the uploaded file object and rolls back registration on a database failure', async () => {
    const { client, files, storage } = setup();
    const body = Buffer.from('%PDF-1.4\\nSynthetic\\n%%EOF');
    const contentSha256 = createHash('sha256').update(body).digest('hex');
    client.query.mockImplementation(async (query: string) => {
      if (query.includes('INSERT INTO rag_documents')) throw new Error('database failure');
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
    const command = storage.send.mock.calls[0][0] as PutObjectCommand;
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
      expect.stringContaining('WHERE id=$1 AND user_id=$2'),
      [fileId, 'other-owner'],
    );
    expect(storage.send).not.toHaveBeenCalled();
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
    expect((storage.send.mock.calls[0][0] as GetObjectCommand).input).toMatchObject({
      Bucket: 'kanggraph-files',
      Key: fileId,
    });
  });
});
