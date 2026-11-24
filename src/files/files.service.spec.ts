import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { NotFoundException } from '@nestjs/common';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { FilesService, type UploadedFile } from './files.service.js';

const file: UploadedFile = {
  mimetype: 'image/png',
  size: 4,
  buffer: Buffer.from('data'),
  originalname: 'image.png',
};

function setup() {
  const db = { query: vi.fn() };
  const storage = { send: vi.fn() };
  return {
    db,
    storage,
    service: new FilesService(
      db as unknown as Pool,
      storage as unknown as S3Client,
    ),
  };
}

describe('FilesService', () => {
  it('uploads a private object and stores its key in the owner-scoped row', async () => {
    const { db, storage, service } = setup();
    db.query.mockResolvedValue({ rows: [] });
    storage.send.mockResolvedValue({});

    const result = await service.upload('owner', file);
    const id = result.attachment.id;
    const command = storage.send.mock.calls[0][0] as PutObjectCommand;

    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command.input).toMatchObject({
      Bucket: 'kanggraph-files',
      Key: id,
      Body: file.buffer,
      ContentType: file.mimetype,
    });
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO files'),
      [id, 'owner', file.originalname, file.mimetype, file.size, id],
    );
    expect(result.attachment.url).toBe(`/api/v1/files/${id}`);
  });

  it('removes the uploaded object if the database insert fails', async () => {
    const { db, storage, service } = setup();
    const dbError = new Error('database unavailable');
    db.query.mockRejectedValue(dbError);
    storage.send
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('cleanup failed'));

    await expect(service.upload('owner', file)).rejects.toBe(dbError);
    expect(storage.send).toHaveBeenCalledTimes(2);
    expect(storage.send.mock.calls[1][0]).toBeInstanceOf(DeleteObjectCommand);
  });

  it('rejects unsupported uploads before writing to storage', async () => {
    const { db, storage, service } = setup();

    await expect(
      service.upload('owner', {
        ...file,
        mimetype: 'application/octet-stream',
      }),
    ).rejects.toThrow('Unsupported file or size');
    expect(storage.send).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });

  it('returns object bytes only after the owner-scoped row is found', async () => {
    const { db, storage, service } = setup();
    const id = 'd9428888-122b-4d42-8b2a-10e9b8a0a001';
    db.query.mockResolvedValue({
      rows: [{ filename: 'image.png', mimeType: 'image/png', path: id }],
    });
    storage.send.mockResolvedValue({
      Body: {
        transformToByteArray: vi
          .fn()
          .mockResolvedValue(new Uint8Array([1, 2, 3])),
      },
    });

    await expect(service.getOwned('owner', id)).resolves.toEqual({
      body: Buffer.from([1, 2, 3]),
      name: 'image.png',
      type: 'image/png',
    });
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('user_id=$2'),
      [id, 'owner'],
    );
    expect(storage.send.mock.calls[0][0]).toBeInstanceOf(GetObjectCommand);
  });

  it('returns not found when the user has no matching file row', async () => {
    const { db, storage, service } = setup();
    db.query.mockResolvedValue({ rows: [] });

    await expect(
      service.getOwned('other-owner', 'missing'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(storage.send).not.toHaveBeenCalled();
  });

  it('maps a missing storage object to not found', async () => {
    const { db, storage, service } = setup();
    const id = 'd9428888-122b-4d42-8b2a-10e9b8a0a001';
    db.query.mockResolvedValue({
      rows: [{ filename: 'image.png', mimeType: 'image/png', path: id }],
    });
    storage.send.mockRejectedValue(
      Object.assign(new Error('missing'), { name: 'NoSuchKey' }),
    );

    await expect(service.getOwned('owner', id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
