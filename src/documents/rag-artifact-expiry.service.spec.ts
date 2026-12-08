import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RagDocumentBusyError,
  type RagDocumentPrefix,
} from './rag-documents.repository.js';
import { RagArtifactExpiryService } from './rag-artifact-expiry.service.js';
import { RagWorkerArtifactsService } from './rag-worker-artifacts.service.js';

const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const contentSha256 = 'a'.repeat(64);
const prefix: RagDocumentPrefix = { userId, contentSha256 };
const row = { objectPrefix: `docs/${userId}/${contentSha256}/`, status: 'deleting', expiresAt: new Date(0), leaseExpiresAt: null };

function setup(options: { enabled?: boolean; live?: boolean; complete?: boolean; records?: unknown[] } = {}) {
  const config = { get: (key: string) => key === 'RAG_ARTIFACT_SWEEP_ENABLED' && options.enabled !== false };
  const documents = {
    expiredPrefixes: vi.fn().mockResolvedValue([prefix]),
    withPrefixLocks: vi.fn(async (_prefixes: unknown, work: () => Promise<unknown>) => work()),
    prefixRecords: vi.fn().mockResolvedValue(options.records ?? [row]),
    beginCleanup: vi.fn().mockResolvedValue(1),
    hasLiveReference: vi.fn().mockResolvedValue(options.live ?? false),
    deferCleanup: vi.fn().mockResolvedValue(undefined),
    completeCleanup: vi.fn().mockResolvedValue(undefined),
  };
  const artifacts = {
    isEnabled: vi.fn().mockReturnValue(options.enabled !== false),
    deleteExpiredPrefix: vi.fn().mockResolvedValue(options.complete ?? true),
  };
  const service = new RagArtifactExpiryService(
    config as never,
    documents as never,
    artifacts as unknown as RagWorkerArtifactsService,
  );
  return { documents, artifacts, service };
}

beforeEach(() => vi.clearAllMocks());

describe('RagArtifactExpiryService', () => {
  it('defaults to no deletion unless the server-side feature gate is enabled', async () => {
    const { documents, artifacts, service } = setup({ enabled: false });
    await expect(service.sweepExpired()).resolves.toEqual({ scanned: 0, completed: 0, deferred: 0, failed: 0 });
    expect(documents.expiredPrefixes).not.toHaveBeenCalled();
    expect(artifacts.deleteExpiredPrefix).not.toHaveBeenCalled();
  });

  it('deletes only after serialized reference checks and marks rows expired after full cleanup', async () => {
    const { documents, artifacts, service } = setup();
    await expect(service.sweepExpired()).resolves.toMatchObject({ scanned: 1, completed: 1, deferred: 0, failed: 0 });
    expect(documents.withPrefixLocks).toHaveBeenCalledWith([prefix], expect.any(Function));
    expect(documents.beginCleanup).toHaveBeenCalledWith(userId, contentSha256, expect.any(Date));
    expect(documents.hasLiveReference).toHaveBeenCalledWith(userId, contentSha256);
    expect(artifacts.deleteExpiredPrefix).toHaveBeenCalledWith(userId, contentSha256);
    expect(documents.completeCleanup).toHaveBeenCalledWith(userId, contentSha256);
    expect(documents.deferCleanup).not.toHaveBeenCalled();
  });

  it('preserves the cleanup retry state when another eligible or in-flight row references the prefix', async () => {
    const { documents, artifacts, service } = setup({ live: true });
    await expect(service.sweepExpired()).resolves.toMatchObject({ deferred: 1, completed: 0 });
    expect(artifacts.deleteExpiredPrefix).not.toHaveBeenCalled();
    expect(documents.deferCleanup).toHaveBeenCalledWith(userId, contentSha256, expect.any(Date));
    expect(documents.completeCleanup).not.toHaveBeenCalled();
  });

  it('keeps deleting status for paginated leftovers and partial S3 failures', async () => {
    const partial = setup({ complete: false });
    await expect(partial.service.sweepExpired()).resolves.toMatchObject({ deferred: 1, completed: 0 });
    expect(partial.documents.deferCleanup).toHaveBeenCalledOnce();
    expect(partial.documents.completeCleanup).not.toHaveBeenCalled();

    const failed = setup();
    failed.artifacts.deleteExpiredPrefix.mockRejectedValueOnce(new Error('S3 partial failure'));
    await expect(failed.service.sweepExpired()).resolves.toMatchObject({ failed: 1, completed: 0 });
    expect(failed.documents.deferCleanup).toHaveBeenCalledOnce();
    expect(failed.documents.completeCleanup).not.toHaveBeenCalled();
  });

  it('refuses corrupt database prefixes and tolerates a concurrent sweep lock', async () => {
    const corrupt = setup({ records: [{ ...row, objectPrefix: `docs/${userId}/neighbor/` }] });
    await expect(corrupt.service.sweepExpired()).resolves.toMatchObject({ deferred: 1, completed: 0 });
    expect(corrupt.documents.beginCleanup).not.toHaveBeenCalled();
    expect(corrupt.artifacts.deleteExpiredPrefix).not.toHaveBeenCalled();

    const busy = setup();
    busy.documents.withPrefixLocks.mockRejectedValueOnce(new RagDocumentBusyError());
    await expect(busy.service.sweepExpired()).resolves.toMatchObject({ failed: 1, completed: 0 });
    expect(busy.artifacts.deleteExpiredPrefix).not.toHaveBeenCalled();
  });
});
