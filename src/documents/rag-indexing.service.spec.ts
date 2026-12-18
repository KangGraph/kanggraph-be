import type { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilesService } from '../files/files.service.js';
import {
  RagBusyError,
  RagPageLimitError,
  RagProviderQuotaError,
  RagUnavailableError,
  type RagClient,
} from './rag-client.service.js';
import { RagIndexingService } from './rag-indexing.service.js';
import type { RagDocument } from './rag-documents.repository.js';

const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const documentId = '12345678-1234-4234-8234-123456789abc';
const pdf = Buffer.from('%PDF-1.4\nSynthetic page\n%%EOF');
const digest = createHash('sha256').update(pdf).digest('hex');

function claimedRecord(options: Partial<RagDocument> = {}): RagDocument {
  return {
    id: documentId,
    userId: ownerId,
    name: 'synthetic.pdf',
    contentSha256: digest,
    objectPrefix: `docs/${ownerId}/${digest}/`,
    status: 'indexing',
    stage: 'indexing',
    managedBy: 'private_worker',
    expiresAt: new Date(Date.now() + 60_000),
    totalPages: null,
    processedPages: null,
    reservedPages: 3,
    error: null,
    leaseExpiresAt: new Date(Date.now() + 60_000),
    attempts: 1,
    ...options,
  };
}

function setup(settingsOverride: Record<string, unknown> = {}, document: RagDocument = claimedRecord()) {
  const settings: Record<string, unknown> = {
    RAG_ENABLED: true,
    RAG_MAX_UPLOAD_BYTES: 5 * 1024 * 1024,
    RAG_MAX_PAGES: 50,
    RAG_INDEX_TIMEOUT_MS: 240_000,
    ...settingsOverride,
  };
  const config = { get: vi.fn((key: string) => settings[key]) };
  const documents = {
    claimNextIndexing: vi.fn().mockResolvedValue(document),
    updateIndexProgress: vi.fn().mockResolvedValue(true),
    markIndexed: vi.fn().mockResolvedValue(true),
    markIndexFailed: vi.fn().mockResolvedValue(true),
    requeueIndexAfterBusy: vi.fn().mockResolvedValue(true),
  };
  const files = {
    getOwned: vi.fn().mockResolvedValue({
      body: pdf,
      name: 'synthetic.pdf',
      type: 'application/pdf',
      size: pdf.byteLength,
    }),
  };
  const rag = {
    isConfigured: vi.fn().mockReturnValue(true),
    indexPrivateDocument: vi.fn(async (_input: { strategy?: string }) => ({
      pages: 3,
      cached: false,
    })),
    indexProgress: vi.fn().mockResolvedValue(undefined),
  };
  const service = new RagIndexingService(
    config as unknown as ConfigService,
    documents as never,
    files as unknown as FilesService,
    rag as unknown as RagClient,
  );
  return { config, settings, documents, files, rag, service };
}

beforeEach(() => vi.clearAllMocks());

describe('RagIndexingService', () => {
  it('indexes KG first, reuses the source for vector, records progress, and marks both strategies ready', async () => {
    let resolveKg!: (value: { pages: number; cached: boolean }) => void;
    const kgPromise = new Promise<{ pages: number; cached: boolean }>((resolve) => {
      resolveKg = resolve;
    });
    const { documents, rag, service } = setup();
    rag.indexPrivateDocument.mockImplementationOnce((_input: unknown) => kgPromise);
    rag.indexProgress
      .mockResolvedValueOnce({ stage: 'graph', processedPages: 1, totalPages: 3 })
      .mockResolvedValue(undefined);

    const processed = service.processNext();
    await vi.waitFor(() => {
      expect(documents.updateIndexProgress).toHaveBeenCalledWith(
        documentId,
        expect.any(String),
        'graph',
        1,
        3,
      );
    });
    const leaseToken = documents.claimNextIndexing.mock.calls[0]![0] as string;
    expect(documents.claimNextIndexing).toHaveBeenCalledWith(leaseToken, expect.any(Date));
    expect(rag.indexPrivateDocument).toHaveBeenNthCalledWith(
      1,
      { ownerId, documentId: digest, pdf, strategy: 'kg', maxPages: 50 },
      expect.any(AbortSignal),
    );
    expect(rag.indexPrivateDocument).toHaveBeenCalledTimes(1);

    resolveKg({ pages: 3, cached: false });
    await expect(processed).resolves.toBe(true);
    expect(rag.indexPrivateDocument).toHaveBeenCalledTimes(2);
    expect(rag.indexPrivateDocument).toHaveBeenNthCalledWith(
      2,
      { ownerId, documentId: digest, pdf, strategy: 'vector', maxPages: 50 },
      expect.any(AbortSignal),
    );
    expect(documents.markIndexed).toHaveBeenCalledWith(documentId, leaseToken, 3, ['kg', 'vector']);
    expect(documents.markIndexFailed).not.toHaveBeenCalled();
  });

  it('fails durably on KG provider quota, page-limit or invalid page results without indexing vector', async () => {
    const provider = setup();
    provider.rag.indexPrivateDocument.mockRejectedValueOnce(new RagProviderQuotaError());
    await expect(provider.service.processNext()).resolves.toBe(true);
    expect(provider.documents.markIndexFailed).toHaveBeenCalledWith(
      documentId,
      expect.any(String),
      'provider_quota_exceeded',
    );
    expect(provider.documents.requeueIndexAfterBusy).not.toHaveBeenCalled();
    expect(provider.rag.indexPrivateDocument).toHaveBeenCalledOnce();

    const pages = setup();
    pages.rag.indexPrivateDocument.mockRejectedValueOnce(new RagPageLimitError('too_many_pages'));
    await expect(pages.service.processNext()).resolves.toBe(true);
    expect(pages.documents.markIndexFailed).toHaveBeenCalledWith(
      documentId,
      expect.any(String),
      'too_many_pages',
    );
    expect(pages.rag.indexPrivateDocument).toHaveBeenCalledOnce();

    const overCap = setup({ RAG_MAX_PAGES: 2 }, claimedRecord({ reservedPages: 2 }));
    overCap.rag.indexPrivateDocument.mockResolvedValueOnce({ pages: 3, cached: false });
    await expect(overCap.service.processNext()).resolves.toBe(true);
    expect(overCap.documents.markIndexFailed).toHaveBeenCalledWith(
      documentId,
      expect.any(String),
      'too_many_pages',
    );
    expect(overCap.documents.markIndexed).not.toHaveBeenCalled();
    expect(overCap.rag.indexPrivateDocument).toHaveBeenCalledOnce();
  });

  it('fails closed before worker calls for legacy uncharged reservations and accepts the 50-page ceiling', async () => {
    const legacy = setup({}, claimedRecord({ reservedPages: 0 }));
    await expect(legacy.service.processNext()).resolves.toBe(true);
    expect(legacy.rag.indexPrivateDocument).not.toHaveBeenCalled();
    expect(legacy.documents.markIndexFailed).toHaveBeenCalledWith(
      documentId,
      expect.any(String),
      'quota_exceeded',
    );

    const over = setup({}, claimedRecord({ reservedPages: 51 }));
    await expect(over.service.processNext()).resolves.toBe(true);
    expect(over.rag.indexPrivateDocument).not.toHaveBeenCalled();
    expect(over.documents.markIndexFailed).toHaveBeenCalledWith(
      documentId,
      expect.any(String),
      'too_many_pages',
    );

    const fifty = setup({}, claimedRecord({ reservedPages: 50 }));
    fifty.rag.indexPrivateDocument.mockResolvedValue({ pages: 50, cached: false });
    await expect(fifty.service.processNext()).resolves.toBe(true);
    expect(fifty.rag.indexPrivateDocument).toHaveBeenCalledWith(
      expect.objectContaining({ strategy: 'kg', maxPages: 50 }),
      expect.any(AbortSignal),
    );
    expect(fifty.documents.markIndexed).toHaveBeenCalledWith(
      documentId,
      expect.any(String),
      50,
      ['kg', 'vector'],
    );
  });

  it('requeues KG worker_busy with bounded backoff instead of failing the document', async () => {
    const { documents, rag, service } = setup({}, claimedRecord({ attempts: 2 }));
    rag.indexPrivateDocument.mockRejectedValueOnce(new RagBusyError());

    await expect(service.processNext()).resolves.toBe(true);

    expect(documents.requeueIndexAfterBusy).toHaveBeenCalledWith(
      documentId,
      expect.any(String),
      expect.any(Date),
    );
    const availableAt = documents.requeueIndexAfterBusy.mock.calls[0]![2] as Date;
    expect(availableAt.getTime()).toBeGreaterThan(Date.now());
    expect(availableAt.getTime()).toBeLessThanOrEqual(Date.now() + 10_000);
    expect(documents.markIndexFailed).not.toHaveBeenCalled();
    expect(rag.indexPrivateDocument).toHaveBeenCalledOnce();
  });

  it('marks invalid KG sources and unexpected KG worker errors as safe failures', async () => {
    const stale = setup();
    stale.files.getOwned.mockResolvedValueOnce({
      body: Buffer.from('%PDF-1.4\nChanged\n%%EOF'),
      name: 'synthetic.pdf',
      type: 'application/pdf',
      size: 24,
    });
    await expect(stale.service.processNext()).resolves.toBe(true);
    expect(stale.rag.indexPrivateDocument).not.toHaveBeenCalled();
    expect(stale.documents.markIndexFailed).toHaveBeenCalledWith(
      documentId,
      expect.any(String),
      'worker_unavailable',
    );

    const failed = setup();
    failed.rag.indexPrivateDocument.mockRejectedValueOnce(new Error('secret detail'));
    await expect(failed.service.processNext()).resolves.toBe(true);
    expect(failed.documents.markIndexFailed).toHaveBeenCalledWith(
      documentId,
      expect.any(String),
      'worker_unavailable',
    );
    expect(failed.rag.indexPrivateDocument).toHaveBeenCalledOnce();
  });

  it('preserves the KG strategy when vector indexing is unavailable or returns an invalid result', async () => {
    const unavailable = setup();
    unavailable.rag.indexPrivateDocument
      .mockResolvedValueOnce({ pages: 3, cached: false })
      .mockRejectedValueOnce(new RagUnavailableError());
    await expect(unavailable.service.processNext()).resolves.toBe(true);
    expect(unavailable.rag.indexPrivateDocument.mock.calls.map(([input]) => input.strategy)).toEqual(['kg', 'vector']);
    expect(unavailable.documents.markIndexed).toHaveBeenCalledWith(
      documentId,
      expect.any(String),
      3,
      ['kg'],
    );
    expect(unavailable.documents.markIndexFailed).not.toHaveBeenCalled();

    const quota = setup();
    quota.rag.indexPrivateDocument
      .mockResolvedValueOnce({ pages: 3, cached: false })
      .mockRejectedValueOnce(new RagProviderQuotaError());
    await expect(quota.service.processNext()).resolves.toBe(true);
    expect(quota.documents.markIndexed).toHaveBeenCalledWith(documentId, expect.any(String), 3, ['kg']);
    expect(quota.documents.markIndexFailed).not.toHaveBeenCalled();

    const mismatched = setup();
    mismatched.rag.indexPrivateDocument
      .mockResolvedValueOnce({ pages: 3, cached: false })
      .mockResolvedValueOnce({ pages: 2, cached: false });
    await expect(mismatched.service.processNext()).resolves.toBe(true);
    expect(mismatched.documents.markIndexed).toHaveBeenCalledWith(documentId, expect.any(String), 3, ['kg']);
    expect(mismatched.documents.markIndexFailed).not.toHaveBeenCalled();

    const empty = setup();
    empty.rag.indexPrivateDocument
      .mockResolvedValueOnce({ pages: 3, cached: false })
      .mockResolvedValueOnce({ pages: 0, cached: false });
    await expect(empty.service.processNext()).resolves.toBe(true);
    expect(empty.documents.markIndexed).toHaveBeenCalledWith(documentId, expect.any(String), 3, ['kg']);
  });

  it('requeues vector worker_busy while keeping the document pending ready', async () => {
    const { documents, rag, service } = setup();
    rag.indexPrivateDocument
      .mockResolvedValueOnce({ pages: 3, cached: false })
      .mockRejectedValueOnce(new RagBusyError());
    await expect(service.processNext()).resolves.toBe(true);
    expect(rag.indexPrivateDocument.mock.calls.map(([input]) => input.strategy)).toEqual(['kg', 'vector']);
    expect(documents.requeueIndexAfterBusy).toHaveBeenCalledWith(
      documentId,
      expect.any(String),
      expect.any(Date),
    );
    expect(documents.markIndexed).not.toHaveBeenCalled();
    expect(documents.markIndexFailed).not.toHaveBeenCalled();
  });

  it('does not claim work while RAG is disabled or configured off, or when the queue is empty', async () => {
    const disabled = setup({ RAG_ENABLED: false });
    await expect(disabled.service.processNext()).resolves.toBe(false);
    expect(disabled.documents.claimNextIndexing).not.toHaveBeenCalled();

    const unconfigured = setup();
    unconfigured.rag.isConfigured.mockReturnValue(false);
    await expect(unconfigured.service.processNext()).resolves.toBe(false);
    expect(unconfigured.documents.claimNextIndexing).not.toHaveBeenCalled();

    const empty = setup();
    empty.documents.claimNextIndexing.mockResolvedValueOnce(undefined);
    await expect(empty.service.processNext()).resolves.toBe(false);
    expect(empty.rag.indexPrivateDocument).not.toHaveBeenCalled();
  });

  it('cancels an in-flight KG worker request', async () => {
    let capturedSignal: AbortSignal | undefined;
    const { documents, rag, service } = setup();
    rag.indexPrivateDocument.mockImplementationOnce((_input: unknown, signal?: AbortSignal) => {
      capturedSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    const processed = service.processNext();
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    service.cancel(documentId);
    await expect(processed).resolves.toBe(true);
    expect(capturedSignal?.aborted).toBe(true);
    expect(documents.markIndexFailed).toHaveBeenCalledWith(
      documentId,
      expect.any(String),
      'worker_unavailable',
    );
    expect(rag.indexPrivateDocument).toHaveBeenCalledOnce();
  });
});
