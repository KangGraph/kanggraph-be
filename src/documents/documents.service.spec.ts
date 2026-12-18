import {
  BadRequestException,
  HttpException,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilesService } from '../files/files.service.js';
import {
  RagBusyError,
  RagInvalidPdfError,
  RagPageLimitError,
  RagProviderQuotaError,
  RagUnavailableError,
  RagWorkerDocumentMissingError,
} from './rag-client.service.js';
import { DocumentsService } from './documents.service.js';
import {
  RagUploadQuotaError,
  type RagDocument,
} from './rag-documents.repository.js';

const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const firstId = '12345678-1234-4234-8234-123456789abc';
const secondId = '22345678-1234-4234-8234-123456789abc';
const firstPdf = Buffer.from('%PDF-1.4\nSynthetic first page\n%%EOF');
const secondPdf = Buffer.from('%PDF-1.4\nSynthetic second page\n%%EOF');
const uploadedPdf = {
  mimetype: 'application/pdf',
  size: firstPdf.byteLength,
  buffer: firstPdf,
  originalname: 'report.pdf',
};
const sha = (pdf: Buffer) => createHash('sha256').update(pdf).digest('hex');
const future = () => new Date(Date.now() + 60 * 60 * 1000);

function record(id: string, pdf: Buffer, options: Partial<RagDocument> = {}): RagDocument & {
  name: string;
  stage: string;
  processedPages: number | null;
  error: string | null;
} {
  const contentSha256 = sha(pdf);
  return {
    id,
    userId: ownerId,
    name: 'report.pdf',
    contentSha256,
    objectPrefix: `docs/${ownerId}/${contentSha256}/`,
    managedBy: 'private_worker',
    status: 'ready',
    stage: 'ready',
    expiresAt: future(),
    totalPages: 1,
    processedPages: 1,
    error: null,
    leaseExpiresAt: null,
    ...options,
  };
}

function groundedAnswer(documentIds: string[]) {
  return {
    answer: 'The synthetic source states this clearly.',
    citations: documentIds.map((documentId) => ({
      documentId,
      page: 1,
      chunkId: `${documentId.slice(0, 12)}-p1-0`,
    })),
  };
}

function setup(initialRecords: RagDocument[] = [record(firstId, firstPdf)]) {
  const records = initialRecords;
  const settings: Record<string, unknown> = {
    RAG_ENABLED: true,
    RAG_MAX_UPLOAD_BYTES: 5 * 1024 * 1024,
    RAG_MAX_PAGES: 50,
    RAG_MAX_PAGES_PER_DAY: 100,
    RAG_MAX_ACTIVE_DOCUMENTS: 5,
    RAG_MAX_UPLOADS_PER_DAY: 10,
    RAG_RETENTION_HOURS: 24,
    RAG_INDEX_TIMEOUT_MS: 240_000,
  };
  const config = { get: vi.fn((key: string) => settings[key]) };
  const fileBodies = new Map<string, Buffer>([
    [firstId, firstPdf],
    [secondId, secondPdf],
  ]);
  const files = {
    uploadRagDocument: vi.fn().mockResolvedValue({
      attachment: { id: firstId, name: 'report.pdf' },
    }),
    getOwned: vi.fn(async (owner: string, id: string) => {
      const body = fileBodies.get(id);
      const doc = records.find((item) => item.id === id && item.userId === owner);
      if (!body || !doc) throw new NotFoundException();
      return { body, name: doc.name ?? 'report.pdf', type: 'application/pdf', size: body.byteLength };
    }),
    deleteRagDocumentSource: vi.fn().mockResolvedValue(undefined),
  };
  const rag = {
    isConfigured: vi.fn().mockReturnValue(true),
    countPrivatePdfPages: vi.fn().mockResolvedValue(1),
    indexPrivateDocument: vi.fn(),
    askPrivateDocuments: vi.fn(async ({ documentIds }: { documentIds: string[] }) => groundedAnswer(documentIds)),
    openPrivateAsk: vi.fn(),
    cropPrivateDocument: vi.fn().mockResolvedValue(Buffer.from('synthetic-png')),
    indexProgress: vi.fn().mockResolvedValue(undefined),
  };
  const lockReleases: Array<ReturnType<typeof vi.fn>> = [];
  const repository = {
    dailyUsageOwned: vi.fn().mockResolvedValue({ uploads: 0, pages: 0 }),
    findOwned: vi.fn(async (owner: string, id: string) =>
      records.find((item) => item.id === id && item.userId === owner),
    ),
    findManyOwned: vi.fn(async (owner: string, ids: string[]) =>
      records.filter((item) => ids.includes(item.id) && item.userId === owner),
    ),
    listActiveOwned: vi.fn(async (owner: string) =>
      records.filter((item) => item.userId === owner),
    ),
    withPrefixLocks: vi.fn(async (_prefixes: unknown, work: () => Promise<unknown>) => work()),
    acquirePrefixLocks: vi.fn(async () => {
      const release = vi.fn().mockResolvedValue(undefined);
      lockReleases.push(release);
      return { release };
    }),
    beginDocumentDelete: vi.fn(async (owner: string, id: string) => {
      const current = records.find((item) => item.id === id && item.userId === owner);
      if (!current || !['queued', 'indexing', 'ready', 'failed'].includes(current.status)) {
        return false;
      }
      Object.assign(current, { status: 'deleting', stage: 'deleting', error: null });
      return true;
    }),
    deferCleanup: vi.fn().mockResolvedValue(undefined),
    completeCleanup: vi.fn(async (owner: string, contentSha256: string) => {
      for (const item of records) {
        if (item.userId === owner && item.contentSha256 === contentSha256 && item.status === 'deleting') {
          item.status = 'expired';
          item.stage = 'expired';
        }
      }
    }),
  };
  const indexer = { wake: vi.fn(), cancel: vi.fn() };
  const cleanup = {
    cleanupLockedPrefix: vi.fn(async () => true),
  };
  const service = new DocumentsService(
    config as unknown as ConfigService,
    files as unknown as FilesService,
    rag as never,
    repository as never,
    indexer as never,
    cleanup as never,
  );
  return {
    config,
    settings,
    files,
    fileBodies,
    rag,
    repository,
    indexer,
    cleanup,
    records,
    lockReleases,
    service,
  };
}

beforeEach(() => vi.clearAllMocks());

describe('DocumentsService', () => {
  it('preserves the public config contract and registers consented uploads as queued documents with configurable retention and actual pages', async () => {
    const queued = record(firstId, firstPdf, {
      status: 'queued',
      stage: 'queued',
      totalPages: null,
      processedPages: null,
      expiresAt: new Date('2025-01-02T00:00:00.000Z'),
    });
    const { config, files, indexer, rag, repository, service } = setup([queued]);
    repository.dailyUsageOwned.mockResolvedValueOnce({ uploads: 2, pages: 40 });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T00:00:00.000Z'));
    try {
      await expect(service.publicConfig(ownerId)).resolves.toEqual({
        enabled: true,
        maxUploadBytes: 5 * 1024 * 1024,
        maxPages: 50,
        maxPagesPerDay: 100,
        maxActiveDocuments: 5,
        maxUploadsPerDay: 10,
        remainingPagesToday: 60,
        remainingUploadsToday: 8,
        retentionHours: 24,
      });
      expect(repository.dailyUsageOwned).toHaveBeenCalledWith(ownerId);
      await expect(service.upload(ownerId, uploadedPdf, 'true')).resolves.toEqual({
        id: firstId,
        name: 'report.pdf',
        status: 'queued',
        readyStrategies: [],
        expiresAt: '2025-01-02T00:00:00.000Z',
        stage: null,
        processedPages: null,
        totalPages: null,
        errorCode: null,
      });
      expect(rag.countPrivatePdfPages).toHaveBeenCalledWith({
        ownerId,
        documentId: sha(firstPdf),
        pdf: firstPdf,
        maxPages: 50,
      });
      expect(files.uploadRagDocument).toHaveBeenCalledWith(ownerId, uploadedPdf, {
        contentSha256: sha(firstPdf),
        expiresAt: new Date('2025-01-02T00:00:00.000Z'),
        pages: 1,
        maxActiveDocuments: 5,
        maxUploadsPerDay: 10,
        maxPagesPerDay: 100,
      });
      expect(config.get).toHaveBeenCalledWith('RAG_ENABLED');
      expect(indexer.wake).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('clamps exhausted daily quotas to zero in config and fails closed if usage cannot be read', async () => {
    const { repository, service } = setup();
    repository.dailyUsageOwned.mockResolvedValueOnce({ uploads: 12, pages: 150 });
    await expect(service.publicConfig(ownerId)).resolves.toMatchObject({
      remainingPagesToday: 0,
      remainingUploadsToday: 0,
    });
    repository.dailyUsageOwned.mockRejectedValueOnce(new Error('database detail'));
    await expect(service.publicConfig(ownerId)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('requires consent and validates source bytes before registering an upload with invalid_pdf contract errors', async () => {
    const { files, rag, service } = setup();
    await expect(service.upload(ownerId, uploadedPdf)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.upload(ownerId, uploadedPdf, 'false')).rejects.toBeInstanceOf(BadRequestException);
    const sizeMismatch = await service.upload(ownerId, { ...uploadedPdf, size: 1 }, 'true').catch((error) => error);
    expect(sizeMismatch).toBeInstanceOf(BadRequestException);
    expect((sizeMismatch as HttpException).getResponse()).toEqual({
      code: 'invalid_pdf',
      message: expect.any(String),
    });
    const invalid = await service.upload(ownerId, { ...uploadedPdf, buffer: Buffer.from('not pdf') }, 'true').catch((error) => error);
    expect(invalid).toBeInstanceOf(BadRequestException);
    expect((invalid as HttpException).getResponse()).toEqual({
      code: 'invalid_pdf',
      message: expect.any(String),
    });
    await expect(service.upload(ownerId, { ...uploadedPdf, mimetype: 'text/plain' }, 'true')).rejects.toBeInstanceOf(BadRequestException);
    expect(rag.countPrivatePdfPages).not.toHaveBeenCalled();
    expect(files.uploadRagDocument).not.toHaveBeenCalled();
  });

  it('accepts exactly 5 MiB and rejects one byte over with pdf_too_large before worker or storage calls', async () => {
    const { files, rag, service } = setup();
    const maxBytes = 5 * 1024 * 1024;
    const exact = Buffer.alloc(maxBytes, 0);
    Buffer.from('%PDF-1.4\n').copy(exact, 0);
    Buffer.from('\n%%EOF').copy(exact, maxBytes - 6);
    await expect(service.upload(ownerId, {
      mimetype: 'application/pdf',
      size: maxBytes,
      buffer: exact,
      originalname: 'exact.pdf',
    }, 'true')).resolves.toMatchObject({ id: firstId });
    expect(rag.countPrivatePdfPages).toHaveBeenCalledOnce();
    expect(files.uploadRagDocument).toHaveBeenCalledOnce();

    rag.countPrivatePdfPages.mockClear();
    files.uploadRagDocument.mockClear();
    const over = Buffer.alloc(maxBytes + 1, 0);
    Buffer.from('%PDF-1.4\n').copy(over, 0);
    Buffer.from('\n%%EOF').copy(over, maxBytes - 5);
    const error = await service.upload(ownerId, {
      mimetype: 'application/pdf',
      size: maxBytes + 1,
      buffer: over,
      originalname: 'over.pdf',
    }, 'true').catch((failure) => failure);
    expect(error).toBeInstanceOf(PayloadTooLargeException);
    expect((error as HttpException).getStatus()).toBe(413);
    expect((error as HttpException).getResponse()).toEqual({
      code: 'pdf_too_large',
      message: expect.any(String),
    });
    expect(rag.countPrivatePdfPages).not.toHaveBeenCalled();
    expect(files.uploadRagDocument).not.toHaveBeenCalled();
  });

  it('counts pages before upload and maps 10/11/50/51 boundaries, worker errors, and fail-closed failures', async () => {
    const { files, rag, service } = setup();
    for (const pages of [10, 11, 50]) {
      rag.countPrivatePdfPages.mockResolvedValueOnce(pages);
      await expect(service.upload(ownerId, uploadedPdf, 'true')).resolves.toMatchObject({ id: firstId });
      expect(files.uploadRagDocument).toHaveBeenLastCalledWith(
        ownerId,
        uploadedPdf,
        expect.objectContaining({ pages }),
      );
    }

    rag.countPrivatePdfPages.mockResolvedValueOnce(51);
    const tooMany = await service.upload(ownerId, uploadedPdf, 'true').catch((error) => error);
    expect(tooMany).toBeInstanceOf(PayloadTooLargeException);
    expect((tooMany as HttpException).getStatus()).toBe(413);
    expect((tooMany as HttpException).getResponse()).toEqual({
      code: 'too_many_pages',
      message: expect.any(String),
    });

    rag.countPrivatePdfPages.mockRejectedValueOnce(new RagPageLimitError('too_many_pages'));
    const workerPages = await service.upload(ownerId, uploadedPdf, 'true').catch((error) => error);
    expect((workerPages as HttpException).getResponse()).toEqual({
      code: 'too_many_pages',
      message: expect.any(String),
    });

    rag.countPrivatePdfPages.mockRejectedValueOnce(new RagPageLimitError('pdf_too_large'));
    const workerSize = await service.upload(ownerId, uploadedPdf, 'true').catch((error) => error);
    expect((workerSize as HttpException).getStatus()).toBe(413);
    expect((workerSize as HttpException).getResponse()).toEqual({
      code: 'pdf_too_large',
      message: expect.any(String),
    });

    rag.countPrivatePdfPages.mockRejectedValueOnce(new RagInvalidPdfError());
    const workerInvalid = await service.upload(ownerId, uploadedPdf, 'true').catch((error) => error);
    expect(workerInvalid).toBeInstanceOf(BadRequestException);
    expect((workerInvalid as HttpException).getResponse()).toEqual({
      code: 'invalid_pdf',
      message: expect.any(String),
    });

    files.uploadRagDocument.mockClear();
    rag.countPrivatePdfPages.mockRejectedValueOnce(new RagUnavailableError());
    await expect(service.upload(ownerId, uploadedPdf, 'true')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(files.uploadRagDocument).not.toHaveBeenCalled();

    rag.countPrivatePdfPages.mockResolvedValueOnce(0);
    await expect(service.upload(ownerId, uploadedPdf, 'true')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(files.uploadRagDocument).not.toHaveBeenCalled();
  });

  it('honors a lowered RAG_MAX_PAGES ceiling during upload', async () => {
    const { files, rag, settings, service } = setup();
    settings.RAG_MAX_PAGES = 10;
    rag.countPrivatePdfPages.mockRejectedValueOnce(new RagPageLimitError('too_many_pages'));
    const limited = await service.upload(ownerId, uploadedPdf, 'true').catch((error) => error);
    expect((limited as HttpException).getStatus()).toBe(413);
    expect((limited as HttpException).getResponse()).toEqual({
      code: 'too_many_pages',
      message: expect.any(String),
    });
    expect(rag.countPrivatePdfPages).toHaveBeenCalledWith(expect.objectContaining({ maxPages: 10 }));
    expect(files.uploadRagDocument).not.toHaveBeenCalled();
  });

  it('does not register uploads while the private worker is disabled', async () => {
    const { settings, files, rag, service } = setup();
    settings.RAG_ENABLED = false;
    await expect(service.upload(ownerId, uploadedPdf, 'true')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(rag.countPrivatePdfPages).not.toHaveBeenCalled();
    expect(files.uploadRagDocument).not.toHaveBeenCalled();
  });

  it('maps active, daily upload and daily page quota failures to safe contract 429 responses and storage failures to 503', async () => {
    const { files, indexer, service } = setup();
    const cases = [
      ['active', 'active_document_limit'],
      ['daily', 'daily_upload_limit'],
      ['pages', 'daily_page_limit'],
    ] as const;
    for (const [reason, code] of cases) {
      files.uploadRagDocument.mockRejectedValueOnce(new RagUploadQuotaError(reason));
      const failure = await service.upload(ownerId, uploadedPdf, 'true').catch((error) => error);
      expect(failure).toBeInstanceOf(HttpException);
      expect((failure as HttpException).getStatus()).toBe(429);
      expect((failure as HttpException).getResponse()).toEqual({
        code,
        message: expect.any(String),
      });
    }

    files.uploadRagDocument.mockRejectedValueOnce(new Error('secret storage detail'));
    const unavailable = await service.upload(ownerId, uploadedPdf, 'true').catch((error) => error);
    expect(unavailable).toBeInstanceOf(ServiceUnavailableException);
    expect((unavailable as Error).message).toBe('Document storage is unavailable');
    expect(indexer.wake).not.toHaveBeenCalled();
  });

  it('lists owned documents with the public status, progress, and error fields', async () => {
    const records = [
      record(firstId, firstPdf, {
        status: 'queued',
        stage: 'queued',
        totalPages: null,
        processedPages: null,
      }),
      record(secondId, secondPdf, {
        status: 'indexing',
        stage: 'embed',
        totalPages: 3,
        processedPages: 1,
      }),
      record(firstId, secondPdf, {
        status: 'ready',
        stage: 'ready',
        totalPages: 2,
        processedPages: 2,
      }),
      record(secondId, firstPdf, {
        status: 'failed',
        stage: 'failed',
        totalPages: 3,
        processedPages: 1,
        error: 'provider_quota_exceeded',
      }),
    ];
    const { service, repository } = setup(records);
    repository.listActiveOwned.mockResolvedValueOnce(records);

    await expect(service.list(ownerId)).resolves.toEqual([
      {
        id: firstId,
        name: 'report.pdf',
        status: 'queued',
        readyStrategies: [],
        expiresAt: records[0]!.expiresAt.toISOString(),
        stage: null,
        processedPages: null,
        totalPages: null,
        errorCode: null,
      },
      {
        id: secondId,
        name: 'report.pdf',
        status: 'indexing',
        readyStrategies: [],
        expiresAt: records[1]!.expiresAt.toISOString(),
        stage: 'embed',
        processedPages: 1,
        totalPages: 3,
        errorCode: null,
      },
      {
        id: firstId,
        name: 'report.pdf',
        status: 'ready',
        readyStrategies: ['kg'],
        expiresAt: records[2]!.expiresAt.toISOString(),
        stage: null,
        processedPages: 2,
        totalPages: 2,
        errorCode: null,
      },
      {
        id: secondId,
        name: 'report.pdf',
        status: 'failed',
        readyStrategies: [],
        expiresAt: records[3]!.expiresAt.toISOString(),
        stage: null,
        processedPages: 1,
        totalPages: 3,
        errorCode: 'provider_quota_exceeded',
      },
    ]);
    expect(repository.listActiveOwned).toHaveBeenCalledWith(ownerId);
  });

  it('cancels indexing and removes an owned document source and prefix', async () => {
    const ready = record(firstId, firstPdf);
    const { service, indexer, repository, cleanup } = setup([ready]);

    await expect(service.deleteDocument(ownerId, firstId)).resolves.toBeUndefined();

    expect(indexer.cancel).toHaveBeenCalledWith(firstId);
    expect(repository.withPrefixLocks).toHaveBeenCalledWith(
      [{ userId: ownerId, contentSha256: sha(firstPdf) }],
      expect.any(Function),
    );
    expect(repository.beginDocumentDelete).toHaveBeenCalledWith(ownerId, firstId);
    expect(cleanup.cleanupLockedPrefix).toHaveBeenCalledWith(
      ownerId,
      sha(firstPdf),
      expect.any(Date),
    );
  });

  it('rejects foreign, missing, expired, or invalid document deletions', async () => {
    const expired = record(firstId, firstPdf, { expiresAt: new Date(Date.now() - 1000) });
    const { service, repository, cleanup } = setup([expired]);

    await expect(service.deleteDocument(ownerId, 'not-a-uuid')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.deleteDocument('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', firstId)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.deleteDocument(ownerId, firstId)).rejects.toBeInstanceOf(NotFoundException);
    expect(repository.beginDocumentDelete).not.toHaveBeenCalled();
    expect(cleanup.cleanupLockedPrefix).not.toHaveBeenCalled();
  });

  it('defers cleanup safely when early deletion cleanup fails', async () => {
    const ready = record(firstId, firstPdf);
    const { service, repository, cleanup } = setup([ready]);
    cleanup.cleanupLockedPrefix.mockRejectedValueOnce(new Error('storage detail'));

    await expect(service.deleteDocument(ownerId, firstId)).resolves.toBeUndefined();
    expect(repository.deferCleanup).toHaveBeenCalledWith(
      ownerId,
      sha(firstPdf),
      expect.any(Date),
    );
  });

  it('uses ready documents for ask without indexing or mutating expiry', async () => {
    const ready = record(firstId, firstPdf);
    const expiresAt = ready.expiresAt;
    const { rag, records, service } = setup([ready]);

    await expect(service.ask(ownerId, firstId, ' What does it say? ', true)).resolves.toEqual({
      answer: 'The synthetic source states this clearly.',
      citations: [{ documentId: firstId, page: 1, chunkId: `${sha(firstPdf).slice(0, 12)}-p1-0`, fileName: 'report.pdf' }],
    });

    expect(rag.indexPrivateDocument).not.toHaveBeenCalled();
    expect(rag.askPrivateDocuments).toHaveBeenCalledWith({
      ownerId,
      documentIds: [sha(firstPdf)],
      question: 'What does it say?',
      strategy: 'kg',
    });
    expect(records[0]!.status).toBe('ready');
    expect(records[0]!.expiresAt).toBe(expiresAt);
  });

  it('refuses to ask queued, indexing, failed, or expired documents without worker calls', async () => {
    const cases: Array<[string, Partial<RagDocument>, number]> = [
      ['queued', { status: 'queued', stage: 'queued' }, 429],
      ['indexing', { status: 'indexing', stage: 'parse' }, 429],
      ['failed', { status: 'failed', stage: 'failed', error: 'too_many_pages' }, 409],
      ['expired', { expiresAt: new Date(Date.now() - 1000) }, 410],
    ];
    for (const [label, options, status] of cases) {
      const { rag, records, service } = setup([record(firstId, firstPdf, options)]);
      const error = await service.ask(ownerId, firstId, 'Question', true).catch((failure) => failure);
      expect(error, label).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus(), label).toBe(status);
      expect(rag.indexPrivateDocument, label).not.toHaveBeenCalled();
      expect(rag.askPrivateDocuments, label).not.toHaveBeenCalled();
      expect(records[0]!.status, label).toBe(options.status ?? 'ready');
    }
  });

  it('deduplicates identical hashes for private worker asks and maps citations to the first selected backend ID', async () => {
    const duplicateId = '32345678-1234-4234-8234-123456789abc';
    const records = [record(firstId, firstPdf), record(duplicateId, firstPdf)];
    const { rag, repository, fileBodies, service } = setup(records);
    fileBodies.set(duplicateId, firstPdf);

    await expect(service.askMany(ownerId, [firstId, duplicateId], 'Question', true)).resolves.toEqual({
      answer: 'The synthetic source states this clearly.',
      citations: [{ documentId: firstId, page: 1, chunkId: `${sha(firstPdf).slice(0, 12)}-p1-0`, fileName: 'report.pdf' }],
    });

    expect(repository.withPrefixLocks).toHaveBeenCalledWith(
      [
        { userId: ownerId, contentSha256: sha(firstPdf) },
        { userId: ownerId, contentSha256: sha(firstPdf) },
      ],
      expect.any(Function),
    );
    expect(rag.indexPrivateDocument).not.toHaveBeenCalled();
    expect(rag.askPrivateDocuments).toHaveBeenCalledOnce();
    expect(rag.askPrivateDocuments).toHaveBeenCalledWith({
      ownerId,
      documentIds: [sha(firstPdf)],
      question: 'Question',
      strategy: 'kg',
    });
  });

  it('supports multiple distinct ready documents and maps each cited hash to its authorized file ID', async () => {
    const records = [record(firstId, firstPdf), record(secondId, secondPdf)];
    const { rag, service } = setup(records);

    await expect(service.askMany(ownerId, [firstId, secondId], 'Question', true)).resolves.toEqual({
      answer: 'The synthetic source states this clearly.',
      citations: [
        { documentId: firstId, page: 1, chunkId: `${sha(firstPdf).slice(0, 12)}-p1-0`, fileName: 'report.pdf' },
        { documentId: secondId, page: 1, chunkId: `${sha(secondPdf).slice(0, 12)}-p1-0`, fileName: 'report.pdf' },
      ],
    });
    expect(rag.indexPrivateDocument).not.toHaveBeenCalled();
    expect(rag.askPrivateDocuments).toHaveBeenCalledWith({
      ownerId,
      documentIds: [sha(firstPdf), sha(secondPdf)],
      question: 'Question',
      strategy: 'kg',
    });
  });

  it('supports five full 5 MiB PDFs in one cross-document ask with same-page file names and no worker file names', async () => {
    const maxBytes = 5 * 1024 * 1024;
    const ids = Array.from(
      { length: 5 },
      (_, index) => `${index + 1}2345678-1234-4234-8234-123456789abc`,
    );
    const pdfs = ids.map((_, index) => {
      const pdf = Buffer.alloc(maxBytes, 0);
      Buffer.from(`%PDF-1.4\nSynthetic full ${index}\n`).copy(pdf, 0);
      Buffer.from('\n%%EOF').copy(pdf, maxBytes - 6);
      return pdf;
    });
    const hashes = pdfs.map((pdf) => sha(pdf));
    const records = ids.map((id, index) =>
      record(id, pdfs[index]!, {
        name: `doc-${index + 1}.pdf`,
        readyStrategies: ['kg', 'vector'],
      }),
    );
    const { rag, fileBodies, service } = setup(records);
    ids.forEach((id, index) => fileBodies.set(id, pdfs[index]!));
    rag.askPrivateDocuments.mockImplementationOnce(
      async ({ documentIds }: { documentIds: string[] }) => ({
        answer: 'All five agree.',
        citations: documentIds.map((documentId) => ({
          documentId,
          page: 1,
          chunkId: `${documentId.slice(0, 12)}-p1-0`,
        })),
      }),
    );

    const answer = await service.askMany(ownerId, ids, 'Compare all five', true, 'hybrid');

    expect(answer.answer).toBe('All five agree.');
    expect(answer.citations).toHaveLength(5);
    answer.citations.forEach((citation, index) => {
      expect(citation).toEqual({
        documentId: ids[index],
        page: 1,
        chunkId: `${hashes[index]!.slice(0, 12)}-p1-0`,
        fileName: `doc-${index + 1}.pdf`,
      });
    });
    expect(rag.askPrivateDocuments).toHaveBeenCalledWith({
      ownerId,
      documentIds: hashes,
      question: 'Compare all five',
      strategy: 'hybrid',
    });
    const workerRequest = JSON.stringify(rag.askPrivateDocuments.mock.calls.at(-1));
    expect(workerRequest).not.toContain('doc-');
    expect(workerRequest).not.toContain('.pdf');
  });

  it('rejects more than five selected documents before worker calls', async () => {
    const ids = Array.from(
      { length: 6 },
      (_, index) => `${index + 1}2345678-1234-4234-8234-123456789abc`,
    );
    const { rag, service } = setup();

    await expect(service.askMany(ownerId, ids, 'Question', true)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(rag.askPrivateDocuments).not.toHaveBeenCalled();
  });

  it('does not reindex missing worker artifacts on ask', async () => {
    const ready = record(firstId, firstPdf);
    const expiresAt = ready.expiresAt;
    const { rag, records, service } = setup([ready]);
    rag.askPrivateDocuments.mockRejectedValueOnce(new RagWorkerDocumentMissingError());

    await expect(service.ask(ownerId, firstId, 'Question', true)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(rag.indexPrivateDocument).not.toHaveBeenCalled();
    expect(records[0]!.expiresAt).toBe(expiresAt);
  });

  it('rejects malformed managed metadata and stale files before worker requests', async () => {
    const { records, fileBodies, files, rag, service } = setup();
    records[0]!.objectPrefix = 'docs/someone-elses-prefix/';
    await expect(service.ask(ownerId, firstId, 'Question', true)).rejects.toBeInstanceOf(NotFoundException);
    records[0]!.objectPrefix = `docs/${ownerId}/${records[0]!.contentSha256}/`;
    fileBodies.set(firstId, Buffer.from('%PDF-1.4\nChanged bytes\n%%EOF'));
    await expect(service.ask(ownerId, firstId, 'Question', true)).rejects.toBeInstanceOf(NotFoundException);
    expect(files.getOwned).toHaveBeenCalledTimes(1);
    expect(rag.indexPrivateDocument).not.toHaveBeenCalled();
  });

  it('does not contact the worker without consent, when RAG is disabled, or for invalid questions', async () => {
    const { settings, rag, service } = setup();
    await expect(service.ask(ownerId, firstId, 'Question', false)).rejects.toBeInstanceOf(BadRequestException);
    settings.RAG_ENABLED = false;
    await expect(service.ask(ownerId, firstId, 'Question', true)).rejects.toBeInstanceOf(ServiceUnavailableException);
    settings.RAG_ENABLED = true;
    await expect(service.ask(ownerId, firstId, 'x'.repeat(4001), true)).rejects.toBeInstanceOf(BadRequestException);
    expect(rag.askPrivateDocuments).not.toHaveBeenCalled();
  });

  it('maps busy, provider quota, page-limit, and worker failures to safe errors', async () => {
    const { rag, service } = setup();

    rag.askPrivateDocuments.mockRejectedValueOnce(new RagBusyError());
    const busy = await service.ask(ownerId, firstId, 'Question', true).catch((error) => error);
    expect(busy).toBeInstanceOf(HttpException);
    expect((busy as HttpException).getStatus()).toBe(429);

    rag.askPrivateDocuments.mockRejectedValueOnce(new RagProviderQuotaError());
    const quota = await service.ask(ownerId, firstId, 'Question', true).catch((error) => error);
    expect(quota).toBeInstanceOf(HttpException);
    expect((quota as HttpException).getStatus()).toBe(429);

    rag.askPrivateDocuments.mockRejectedValueOnce(new RagPageLimitError());
    await expect(service.ask(ownerId, firstId, 'Question', true)).rejects.toBeInstanceOf(PayloadTooLargeException);

    rag.askPrivateDocuments.mockRejectedValueOnce(new Error('secret detail'));
    const unavailable = await service.ask(ownerId, firstId, 'Question', true).catch((error) => error);
    expect(unavailable).toBeInstanceOf(ServiceUnavailableException);
    expect((unavailable as Error).message).toBe('Document RAG is unavailable');
  });

  it('does not ask for unregistered or foreign documents', async () => {
    const { repository, rag, service } = setup();
    repository.findManyOwned.mockResolvedValueOnce([]);
    await expect(service.ask(ownerId, firstId, 'Question', true)).rejects.toBeInstanceOf(NotFoundException);
    expect(rag.askPrivateDocuments).not.toHaveBeenCalled();
  });

  it('rejects mixed ownership and expiry across selected documents before worker calls', async () => {
    const foreignId = '92345678-1234-4234-8234-123456789abc';
    const foreign = record(foreignId, secondPdf, {
      userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
    const owned = setup([record(firstId, firstPdf), foreign]);

    await expect(
      owned.service.askMany(ownerId, [firstId, foreignId], 'Question', true),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(owned.rag.askPrivateDocuments).not.toHaveBeenCalled();

    const expired = record(secondId, secondPdf, {
      expiresAt: new Date(Date.now() - 1000),
    });
    const mixedExpiry = setup([record(firstId, firstPdf), expired]);
    const error = await mixedExpiry.service
      .askMany(ownerId, [firstId, secondId], 'Question', true)
      .catch((failure) => failure);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(410);
    expect(mixedExpiry.rag.askPrivateDocuments).not.toHaveBeenCalled();
  });

  it('accepts KG across mixed readiness and rejects vector or hybrid unless every document is ready', async () => {
    const kgOnly = record(firstId, firstPdf, {
      name: 'kg.pdf',
      readyStrategies: ['kg'],
    });
    const dual = record(secondId, secondPdf, {
      name: 'dual.pdf',
      readyStrategies: ['kg', 'vector'],
    });
    const { rag, service } = setup([kgOnly, dual]);

    const answer = await service.askMany(ownerId, [firstId, secondId], 'Question', true, 'kg');
    expect(answer.citations.map((citation) => citation.fileName)).toEqual(['kg.pdf', 'dual.pdf']);
    expect(rag.askPrivateDocuments).toHaveBeenLastCalledWith({
      ownerId,
      documentIds: [sha(firstPdf), sha(secondPdf)],
      question: 'Question',
      strategy: 'kg',
    });

    for (const strategy of ['vector', 'hybrid'] as const) {
      const error = await service
        .askMany(ownerId, [firstId, secondId], 'Question', true, strategy)
        .catch((failure) => failure);
      expect(error, strategy).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus(), strategy).toBe(409);
    }
    expect(rag.askPrivateDocuments).toHaveBeenCalledTimes(1);
  });

  it('authorizes ready retrieval strategies and keeps legacy ready records KG-only', async () => {
    const legacy = record(firstId, firstPdf);
    const vectorReady = record(secondId, secondPdf, { readyStrategies: ['vector', 'kg'] });
    const { rag, service } = setup([legacy, vectorReady]);

    const listed = await service.list(ownerId);
    expect(listed.find((item) => item.id === firstId)?.readyStrategies).toEqual(['kg']);
    expect(listed.find((item) => item.id === secondId)?.readyStrategies).toEqual(['kg', 'vector', 'hybrid']);

    const denied = await service.ask(ownerId, firstId, 'Question', true, 'vector').catch((error) => error);
    expect(denied).toBeInstanceOf(HttpException);
    expect((denied as HttpException).getStatus()).toBe(409);
    expect(rag.askPrivateDocuments).not.toHaveBeenCalled();

    rag.askPrivateDocuments.mockImplementationOnce(async ({ documentIds }: { documentIds: string[] }) =>
      groundedAnswer(documentIds),
    );
    await expect(service.ask(ownerId, secondId, 'Question', true, 'vector')).resolves.toEqual({
      answer: 'The synthetic source states this clearly.',
      citations: [{ documentId: secondId, page: 1, chunkId: `${sha(secondPdf).slice(0, 12)}-p1-0`, fileName: 'report.pdf' }],
    });
    expect(rag.askPrivateDocuments).toHaveBeenLastCalledWith({
      ownerId,
      documentIds: [sha(secondPdf)],
      question: 'Question',
      strategy: 'vector',
    });
    const hybridDenied = await service.ask(ownerId, firstId, 'Question', true, 'hybrid').catch((error) => error);
    expect(hybridDenied).toBeInstanceOf(HttpException);
    expect((hybridDenied as HttpException).getStatus()).toBe(409);

    rag.askPrivateDocuments.mockImplementationOnce(async ({ documentIds }: { documentIds: string[] }) =>
      groundedAnswer(documentIds),
    );
    await expect(service.ask(ownerId, secondId, 'Question', true, 'hybrid')).resolves.toMatchObject({
      answer: 'The synthetic source states this clearly.',
    });
    expect(rag.askPrivateDocuments).toHaveBeenLastCalledWith({
      ownerId,
      documentIds: [sha(secondPdf)],
      question: 'Question',
      strategy: 'hybrid',
    });
  });

  it('allows a vector-only ready document to be asked with vector and rejects unsupported strategies', async () => {
    const vectorOnly = record(firstId, firstPdf, {
      name: 'vector.pdf',
      readyStrategies: ['vector'],
    });
    const { rag, service } = setup([vectorOnly]);

    await expect(service.ask(ownerId, firstId, 'Question', true, 'vector')).resolves.toMatchObject({
      citations: [expect.objectContaining({ fileName: 'vector.pdf' })],
    });
    expect(rag.askPrivateDocuments).toHaveBeenLastCalledWith({
      ownerId,
      documentIds: [sha(firstPdf)],
      question: 'Question',
      strategy: 'vector',
    });
    for (const strategy of ['kg', 'hybrid'] as const) {
      const error = await service.ask(ownerId, firstId, 'Question', true, strategy).catch((failure) => failure);
      expect(error, strategy).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus(), strategy).toBe(409);
    }
    expect(rag.askPrivateDocuments).toHaveBeenCalledTimes(1);
  });

  it('requires both index strategies on every document for hybrid and ignores stored hybrid values', async () => {
    const bothReady = record(firstId, firstPdf, { readyStrategies: ['kg', 'vector'] });
    const kgOnly = record(secondId, secondPdf, { readyStrategies: ['kg'] });
    const { rag, service } = setup([bothReady, kgOnly]);

    const mixedError = await service.askMany(ownerId, [firstId, secondId], 'Question', true, 'hybrid').catch((error) => error);
    expect(mixedError).toBeInstanceOf(HttpException);
    expect((mixedError as HttpException).getStatus()).toBe(409);
    expect(rag.askPrivateDocuments).not.toHaveBeenCalled();

    const hybridOnly = record(firstId, firstPdf, { readyStrategies: ['hybrid'] as never });
    const hybridOnlySetup = setup([hybridOnly]);
    expect((await hybridOnlySetup.service.list(ownerId))[0]?.readyStrategies).toEqual([]);
    const storedHybridError = await hybridOnlySetup.service.ask(ownerId, firstId, 'Question', true, 'hybrid').catch((error) => error);
    expect(storedHybridError).toBeInstanceOf(HttpException);
    expect((storedHybridError as HttpException).getStatus()).toBe(409);
    expect(hybridOnlySetup.rag.askPrivateDocuments).not.toHaveBeenCalled();
  });

  it('streams mapped retrieval, delta, and terminal events while holding and releasing prefix locks', async () => {
    const ready = record(firstId, firstPdf, { readyStrategies: ['kg', 'vector'] });
    const { rag, repository, lockReleases, service } = setup([ready]);
    const hash = sha(firstPdf);
    const chunkId = `${hash.slice(0, 12)}-p1-0`;
    const cancel = vi.fn();
    rag.openPrivateAsk.mockResolvedValueOnce({
      cancel,
      events: (async function* () {
        yield { type: 'retrieval', sources: [{ documentId: hash, page: 1, chunkId }] };
        yield { type: 'delta', text: 'Hel' };
        yield { type: 'delta', text: 'lo' };
        yield { type: 'answer', answer: { answer: 'Hello', citations: [{ documentId: hash, page: 1, chunkId }] } };
      })(),
    });

    const session = await service.openAskMany(ownerId, [firstId], 'Question', true, 'hybrid');
    expect(repository.acquirePrefixLocks).toHaveBeenCalledWith([{ userId: ownerId, contentSha256: hash }]);
    expect(lockReleases[0]).not.toHaveBeenCalled();
    expect(rag.openPrivateAsk).toHaveBeenCalledWith(
      { ownerId, documentIds: [hash], question: 'Question', strategy: 'hybrid' },
      expect.any(AbortSignal),
    );

    const events: unknown[] = [];
    for await (const event of session.events) events.push(event);
    expect(events).toEqual([
      { type: 'retrieval', sources: [{ documentId: firstId, page: 1, chunkId, fileName: 'report.pdf' }] },
      { type: 'delta', text: 'Hel' },
      { type: 'delta', text: 'lo' },
      { type: 'answer', answer: { answer: 'Hello', citations: [{ documentId: firstId, page: 1, chunkId, fileName: 'report.pdf' }] } },
    ]);
    expect(cancel).toHaveBeenCalledOnce();
    expect(lockReleases[0]).toHaveBeenCalledOnce();
    await session.close();
    expect(lockReleases[0]).toHaveBeenCalledOnce();
  });

  it('releases locks and rejects streamed citations outside the document page bound', async () => {
    const ready = record(firstId, firstPdf);
    const { rag, lockReleases, service } = setup([ready]);
    const hash = sha(firstPdf);
    rag.openPrivateAsk.mockResolvedValueOnce({
      cancel: vi.fn(),
      events: (async function* () {
        yield {
          type: 'retrieval',
          sources: [{ documentId: hash, page: 2, chunkId: `${hash.slice(0, 12)}-p2-0` }],
        };
      })(),
    });
    const session = await service.openAskMany(ownerId, [firstId], 'Question', true);

    await expect(
      (async () => {
        for await (const _event of session.events) {
          // consume the invalid stream
        }
      })(),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(lockReleases[0]).toHaveBeenCalledOnce();
  });

  it('serves owned ready crops and validates page and chunk references before contacting the worker', async () => {
    const { rag, service } = setup([record(firstId, firstPdf)]);
    const hash = sha(firstPdf);
    const chunkId = `${hash.slice(0, 12)}-p1-0`;

    await expect(service.crop(ownerId, firstId, '1', chunkId)).resolves.toEqual({
      contentType: 'image/png',
      body: Buffer.from('synthetic-png'),
    });
    expect(rag.cropPrivateDocument).toHaveBeenCalledWith({
      ownerId,
      documentId: hash,
      page: 1,
      chunkId,
    });

    for (const [page, chunk] of [
      ['0', chunkId],
      ['01', chunkId],
      ['1.5', chunkId],
      ['x', chunkId],
      ['2', `${hash.slice(0, 12)}-p2-0`],
      ['1', 'bad'],
      ['1', `${hash.slice(0, 12)}-p1-01`],
      ['1', `${'b'.repeat(12)}-p1-0`],
      ['1', `${hash.slice(0, 12)}-p2-0`],
    ] as const) {
      await expect(service.crop(ownerId, firstId, page, chunk)).rejects.toBeInstanceOf(BadRequestException);
    }
    await expect(service.crop(ownerId, 'bad-id', '1', chunkId)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.crop('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', firstId, '1', chunkId)).rejects.toBeInstanceOf(NotFoundException);
    expect(rag.cropPrivateDocument).toHaveBeenCalledOnce();

    rag.cropPrivateDocument.mockRejectedValueOnce(new RagBusyError());
    const busy = await service.crop(ownerId, firstId, '1', chunkId).catch((error) => error);
    expect(busy).toBeInstanceOf(HttpException);
    expect((busy as HttpException).getStatus()).toBe(429);
    rag.cropPrivateDocument.mockRejectedValueOnce(new RagUnavailableError());
    await expect(service.crop(ownerId, firstId, '1', chunkId)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('denies crops for non-ready, expired, failed, and queued documents without worker calls', async () => {
    const chunkId = `${sha(firstPdf).slice(0, 12)}-p1-0`;
    const cases: Array<[string, Partial<RagDocument>, number]> = [
      ['queued', { status: 'queued', stage: 'queued' }, 429],
      ['indexing', { status: 'indexing', stage: 'parse' }, 429],
      ['failed', { status: 'failed', stage: 'failed' }, 409],
      ['expired', { expiresAt: new Date(Date.now() - 1000) }, 410],
      ['deleting', { status: 'deleting', stage: 'deleting' }, 410],
    ];
    for (const [label, options, status] of cases) {
      const { rag, service } = setup([record(firstId, firstPdf, options)]);
      const error = await service.crop(ownerId, firstId, '1', chunkId).catch((failure) => failure);
      expect(error, label).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus(), label).toBe(status);
      expect(rag.cropPrivateDocument, label).not.toHaveBeenCalled();
    }
  });
});
