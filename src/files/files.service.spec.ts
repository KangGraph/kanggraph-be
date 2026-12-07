import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { NotFoundException } from '@nestjs/common';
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
  const db = { query: vi.fn() };
  const storage = { send: vi.fn() };
  const files = new FilesService(db as unknown as Pool, storage as unknown as S3Client);
  return { db, storage, files };
}

beforeEach(() => vi.clearAllMocks());

describe('FilesService RAG storage', () => {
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
