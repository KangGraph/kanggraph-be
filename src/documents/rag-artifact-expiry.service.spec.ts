import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RagDocumentBusyError,
  type RagDocumentPrefix,
  type RagPrefixRecord,
} from './rag-documents.repository.js';
import { RagArtifactExpiryService } from './rag-artifact-expiry.service.js';

const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const contentSha256 = 'a'.repeat(64);
const firstId = '12345678-1234-4234-8234-123456789abc';
const secondId = '22345678-1234-4234-8234-123456789abc';
const prefix: RagDocumentPrefix = { userId, contentSha256 };
const expectedPrefix = `docs/${userId}/${contentSha256}/`;
const row: RagPrefixRecord = {
  id: firstId,
  objectPrefix: expectedPrefix,
  status: 'deleting',
  expiresAt: new Date(0),
  leaseExpiresAt: null,
};

function setup(options: {
  sweepEnabled?: boolean;
  artifactsEnabled?: boolean;
  live?: boolean;
  beginCleanup?: number;
  completePrefix?: boolean;
  prefixes?: RagDocumentPrefix[];
  records?: RagPrefixRecord[];
  cleanupError?: Error;
  sourceError?: Error;
} = {}) {
  const config = {
    get: vi.fn((key: string) =>
      key === 'RAG_ARTIFACT_SWEEP_ENABLED' ? options.sweepEnabled ?? true : undefined,
    ),
  };
  const documents = {
    expiredPrefixes: vi.fn().mockResolvedValue(options.prefixes ?? [prefix]),
    withPrefixLocks: vi.fn(async (_prefixes: unknown, work: () => Promise<unknown>) => work()),
    prefixRecords: vi.fn().mockResolvedValue(options.records ?? [row]),
    beginCleanup: vi.fn().mockResolvedValue(options.beginCleanup ?? 1),
    hasLiveReference: vi.fn().mockResolvedValue(options.live ?? false),
    deferCleanup: vi.fn().mockResolvedValue(undefined),
    completeCleanup: vi.fn().mockResolvedValue(undefined),
  };
  const artifacts = {
    isEnabled: vi.fn().mockReturnValue(options.artifactsEnabled ?? true),
    deleteExpiredPrefix: vi.fn(async () => {
      if (options.cleanupError) throw options.cleanupError;
      return options.completePrefix ?? true;
    }),
  };
  const files = {
    deleteRagDocumentSource: vi.fn(async () => {
      if (options.sourceError) throw options.sourceError;
    }),
  };
  const service = new RagArtifactExpiryService(
    config as never,
    documents as never,
    artifacts as never,
    files as never,
  );
  return { config, documents, artifacts, files, service };
}

beforeEach(() => vi.clearAllMocks());

describe('RagArtifactExpiryService', () => {
  it('defaults to no deletion unless the server-side sweep and artifact storage are enabled', async () => {
    const disabled = setup({ sweepEnabled: false });
    await expect(disabled.service.sweepExpired()).resolves.toEqual({
      scanned: 0,
      completed: 0,
      deferred: 0,
      failed: 0,
    });
    expect(disabled.documents.expiredPrefixes).not.toHaveBeenCalled();
    expect(disabled.artifacts.deleteExpiredPrefix).not.toHaveBeenCalled();

    const noArtifacts = setup({ artifactsEnabled: false });
    await expect(noArtifacts.service.sweepExpired()).resolves.toMatchObject({ scanned: 0 });
    expect(noArtifacts.documents.expiredPrefixes).not.toHaveBeenCalled();
  });

  it('locks each expired prefix, deletes source files and worker artifacts, then marks rows expired', async () => {
    const { documents, artifacts, files, service } = setup();
    await expect(service.sweepExpired()).resolves.toMatchObject({
      scanned: 1,
      completed: 1,
      deferred: 0,
      failed: 0,
    });
    expect(documents.withPrefixLocks).toHaveBeenCalledWith([prefix], expect.any(Function));
    expect(documents.beginCleanup).toHaveBeenCalledWith(userId, contentSha256, expect.any(Date));
    expect(documents.hasLiveReference).toHaveBeenCalledWith(userId, contentSha256);
    expect(files.deleteRagDocumentSource).toHaveBeenCalledWith(userId, firstId);
    expect(artifacts.deleteExpiredPrefix).toHaveBeenCalledWith(userId, contentSha256);
    expect(documents.completeCleanup).toHaveBeenCalledWith(userId, contentSha256);
    expect(documents.deferCleanup).not.toHaveBeenCalled();
  });

  it('preserves the cleanup retry state when another eligible or in-flight row references the prefix', async () => {
    const { documents, artifacts, files, service } = setup({ live: true });
    await expect(service.sweepExpired()).resolves.toMatchObject({ deferred: 1, completed: 0 });
    expect(artifacts.deleteExpiredPrefix).not.toHaveBeenCalled();
    expect(files.deleteRagDocumentSource).not.toHaveBeenCalled();
    expect(documents.deferCleanup).toHaveBeenCalledWith(userId, contentSha256, expect.any(Date));
    expect(documents.completeCleanup).not.toHaveBeenCalled();
  });

  it('keeps deleting status for paginated leftovers, source failures, and partial S3 failures', async () => {
    const partial = setup({ completePrefix: false });
    await expect(partial.service.sweepExpired()).resolves.toMatchObject({ deferred: 1, completed: 0 });
    expect(partial.documents.deferCleanup).toHaveBeenCalledOnce();
    expect(partial.documents.completeCleanup).not.toHaveBeenCalled();

    const source = setup({ sourceError: new Error('source delete failed') });
    await expect(source.service.sweepExpired()).resolves.toMatchObject({ failed: 1, completed: 0 });
    expect(source.documents.deferCleanup).toHaveBeenCalledOnce();
    expect(source.artifacts.deleteExpiredPrefix).not.toHaveBeenCalled();
    expect(source.documents.completeCleanup).not.toHaveBeenCalled();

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
    expect(busy.documents.deferCleanup).not.toHaveBeenCalled();
  });

  it('refuses missing or ineligible prefixes before deleting anything', async () => {
    const missing = setup({ records: [] });
    await expect(missing.service.cleanupLockedPrefix(userId, contentSha256, new Date())).resolves.toBe(false);
    expect(missing.documents.beginCleanup).not.toHaveBeenCalled();

    const ineligible = setup({ beginCleanup: 0 });
    await expect(ineligible.service.cleanupLockedPrefix(userId, contentSha256, new Date())).resolves.toBe(false);
    expect(ineligible.files.deleteRagDocumentSource).not.toHaveBeenCalled();

    const invalid = setup();
    await expect(invalid.service.cleanupLockedPrefix('../owner', contentSha256, new Date())).resolves.toBe(false);
    expect(invalid.documents.prefixRecords).not.toHaveBeenCalled();
  });

  it('deletes multiple deleting sources and can complete when artifact cleanup is disabled', async () => {
    const { documents, artifacts, files, service } = setup({
      artifactsEnabled: false,
      records: [
        row,
        { ...row, id: secondId },
      ],
    });
    await expect(service.cleanupLockedPrefix(userId, contentSha256, new Date())).resolves.toBe(true);
    expect(files.deleteRagDocumentSource).toHaveBeenCalledTimes(2);
    expect(files.deleteRagDocumentSource).toHaveBeenNthCalledWith(1, userId, firstId);
    expect(files.deleteRagDocumentSource).toHaveBeenNthCalledWith(2, userId, secondId);
    expect(artifacts.deleteExpiredPrefix).not.toHaveBeenCalled();
    expect(documents.completeCleanup).toHaveBeenCalledOnce();
  });

  it('works without a Files service for legacy direct callers', async () => {
    const config = { get: vi.fn((key: string) => key === 'RAG_ARTIFACT_SWEEP_ENABLED') };
    const documents = {
      prefixRecords: vi.fn().mockResolvedValue([row]),
      beginCleanup: vi.fn().mockResolvedValue(1),
      hasLiveReference: vi.fn().mockResolvedValue(false),
      deferCleanup: vi.fn().mockResolvedValue(undefined),
      completeCleanup: vi.fn().mockResolvedValue(undefined),
    };
    const artifacts = {
      isEnabled: vi.fn().mockReturnValue(true),
      deleteExpiredPrefix: vi.fn().mockResolvedValue(true),
    };
    const service = new RagArtifactExpiryService(
      config as never,
      documents as never,
      artifacts as never,
    );
    await expect(service.cleanupLockedPrefix(userId, contentSha256, new Date())).resolves.toBe(true);
    expect(artifacts.deleteExpiredPrefix).toHaveBeenCalledWith(userId, contentSha256);
    expect(documents.completeCleanup).toHaveBeenCalledWith(userId, contentSha256);
  });
});
