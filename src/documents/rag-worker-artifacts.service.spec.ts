import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RagArtifactStorageError, RagWorkerArtifactsService } from './rag-worker-artifacts.service.js';

const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const sha256 = 'a'.repeat(64);
const prefix = `docs/${ownerId}/${sha256}/`;
const baseConfig = {
  RAG_ARTIFACT_SWEEP_ENABLED: true,
  RAG_ARTIFACT_S3_ENDPOINT_URL: 'http://127.0.0.1:9000',
  RAG_ARTIFACT_S3_BUCKET: 'worker-artifacts-test',
  RAG_ARTIFACT_S3_ACCESS_KEY_ID: 'synthetic-key',
  RAG_ARTIFACT_S3_SECRET_ACCESS_KEY: 'synthetic-secret',
  RAG_ARTIFACT_S3_REGION: 'local-1',
};
const config = (values: Record<string, unknown> = baseConfig) => ({
  get: (key: string) => values[key],
});

beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubEnv('NODE_ENV', 'test');
});

describe('RagWorkerArtifactsService', () => {
  it('does not construct or call storage when cleanup is disabled', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send');
    const service = new RagWorkerArtifactsService(config({ RAG_ARTIFACT_SWEEP_ENABLED: false }) as never);
    expect(service.isEnabled()).toBe(false);
    await expect(service.deleteExpiredPrefix(ownerId, sha256)).rejects.toBeInstanceOf(RagArtifactStorageError);
    expect(send).not.toHaveBeenCalled();
  });

  it('requires a bucket separate from normal attachment storage', () => {
    expect(() => new RagWorkerArtifactsService(config({
      ...baseConfig,
      RAG_ARTIFACT_S3_BUCKET: 'kanggraph-files',
    }) as never)).toThrow(RagArtifactStorageError);
  });

  it('lists and deletes only exact owner/hash prefixes, including graph and nested crop objects', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send');
    send
      .mockResolvedValueOnce({
        Contents: [
          { Key: `${prefix}source.pdf` },
          { Key: `${prefix}graph.ttl` },
          { Key: `${prefix}parsers/parser-tag/assets/crop-1.png` },
        ],
        IsTruncated: true,
        NextContinuationToken: 'next-page',
      } as never)
      .mockResolvedValueOnce({ Errors: [] } as never)
      .mockResolvedValueOnce({
        Contents: [{ Key: `${prefix}parsers/parser-tag/inventory.json` }],
        IsTruncated: false,
      } as never)
      .mockResolvedValueOnce({ Errors: [] } as never);
    const service = new RagWorkerArtifactsService(config() as never);

    await expect(service.deleteExpiredPrefix(ownerId, sha256)).resolves.toBe(true);
    const listCommands = send.mock.calls.filter(([command]) => command instanceof ListObjectsV2Command);
    const deleteCommands = send.mock.calls.filter(([command]) => command instanceof DeleteObjectsCommand);
    expect(listCommands).toHaveLength(2);
    expect(deleteCommands).toHaveLength(2);
    expect((listCommands[0]![0] as ListObjectsV2Command).input).toMatchObject({ Bucket: 'worker-artifacts-test', Prefix: prefix, MaxKeys: 1000 });
    expect((listCommands[1]![0] as ListObjectsV2Command).input.ContinuationToken).toBe('next-page');
    expect((deleteCommands[0]![0] as DeleteObjectsCommand).input.Delete?.Objects?.map(({ Key }) => Key)).toEqual([
      `${prefix}source.pdf`, `${prefix}graph.ttl`, `${prefix}parsers/parser-tag/assets/crop-1.png`,
    ]);
    expect((deleteCommands[1]![0] as DeleteObjectsCommand).input.Delete?.Objects?.[0]?.Key).toBe(`${prefix}parsers/parser-tag/inventory.json`);
    service.onModuleDestroy();
  });

  it('refuses malformed returned keys before issuing a delete', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValueOnce({
      Contents: [{ Key: `${prefix}../neighbor/object` }],
      IsTruncated: false,
    } as never);
    const service = new RagWorkerArtifactsService(config() as never);

    await expect(service.deleteExpiredPrefix(ownerId, sha256)).rejects.toBeInstanceOf(RagArtifactStorageError);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toBeInstanceOf(ListObjectsV2Command);
    service.onModuleDestroy();
  });

  it('rejects listed keys containing control characters', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValueOnce({
      Contents: [{ Key: `${prefix}bad\u0000key` }],
      IsTruncated: false,
    } as never);
    const service = new RagWorkerArtifactsService(config() as never);

    await expect(service.deleteExpiredPrefix(ownerId, sha256)).rejects.toBeInstanceOf(RagArtifactStorageError);
    expect(send).toHaveBeenCalledOnce();
    service.onModuleDestroy();
  });

  it('surfaces partial batch failures for the sweeper to retry', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send')
      .mockResolvedValueOnce({ Contents: [{ Key: `${prefix}source.pdf` }], IsTruncated: false } as never)
      .mockResolvedValueOnce({ Errors: [{ Key: `${prefix}source.pdf`, Code: 'InternalError' }] } as never);
    const service = new RagWorkerArtifactsService(config() as never);

    await expect(service.deleteExpiredPrefix(ownerId, sha256)).rejects.toBeInstanceOf(RagArtifactStorageError);
    expect(send).toHaveBeenCalledTimes(2);
    service.onModuleDestroy();
  });
});
