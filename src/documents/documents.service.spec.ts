import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PutObjectCommand, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import type { ConfigService } from '@nestjs/config';
import type { S3Client } from '@aws-sdk/client-s3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DocumentsRepository,
  type DocumentRow,
} from './documents.repository.js';
import { DocumentsService } from './documents.service.js';
import { RagClient } from './rag-client.service.js';

const pdf = Buffer.from('%PDF-1.4\nSynthetic test file\n%%EOF');
const fingerprint = 'worker-v1';
const documentId = '12345678-1234-4234-8234-123456789abc';

function row(overrides: Partial<DocumentRow> = {}): DocumentRow {
  return {
    id: documentId,
    userId: 'owner-1',
    name: 'report.pdf',
    contentSha256: 'a'.repeat(64),
    fingerprint,
    objectPrefix: `rag/owner-1/${'a'.repeat(64)}/${fingerprint}/${documentId}/`,
    status: 'ready',
    stage: 'ready',
    page: 1,
    totalPages: 1,
    error: null,
    attempts: 1,
    expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function setup() {
  const settings: Record<string, unknown> = {
    RAG_ENABLED: true,
    RAG_MAX_UPLOAD_BYTES: 5 * 1024 * 1024,
    RAG_MAX_PAGES: 10,
    RAG_MAX_CONCURRENT_JOBS: 1,
    RAG_INDEX_TIMEOUT_MS: 4 * 60 * 1000,
    RAG_DOCUMENT_TTL_HOURS: 24,
    RAG_S3_BUCKET: 'kanggraph-rag-test',
    RAG_S3_ENDPOINT_URL: 'https://rag-storage.test',
    RAG_S3_REGION: 'local-1',
    RAG_S3_ACCESS_KEY_ID: 'rag-local-access-key',
    RAG_S3_SECRET_ACCESS_KEY: 'rag-local-secret-key',
    AWS_ENDPOINT_URL_S3: 'http://127.0.0.1:9000',
    AWS_ACCESS_KEY_ID: 'files-local-access-key',
    AWS_SECRET_ACCESS_KEY: 'files-local-secret-key',
    AWS_REGION: 'local-1',
  };
  const config = { get: vi.fn((key: string) => settings[key]) };
  const storage = { send: vi.fn().mockResolvedValue({}) };
  const repository = {
    retireExpiredDuplicates: vi.fn(),
    findActiveByIdempotency: vi.fn(),
    findActiveByContent: vi.fn(),
    reserve: vi.fn(),
    queueUploaded: vi.fn(),
    failUpload: vi.fn().mockResolvedValue(undefined),
    findOwnedStatus: vi.fn(),
    claimNext: vi.fn(),
    extendLease: vi.fn(),
    updateProgress: vi.fn(),
    completeReady: vi.fn(),
    completeFailed: vi.fn(),
    retryOrFail: vi.fn(),
    markExpired: vi.fn(),
    claimDeletion: vi.fn(),
    deleteAfterCleanup: vi.fn(),
    retryCleanup: vi.fn().mockResolvedValue(undefined),
  };
  const rag = {
    isConfigured: vi.fn().mockReturnValue(true),
    fingerprint: vi.fn().mockResolvedValue(fingerprint),
    index: vi.fn(),
    ask: vi.fn().mockResolvedValue({ answer: 'Answer', citations: [] }),
    crop: vi.fn().mockResolvedValue(Buffer.from('png')),
  };
  const service = new DocumentsService(
    storage as unknown as S3Client,
    config as unknown as ConfigService,
    repository as unknown as DocumentsRepository,
    rag as unknown as RagClient,
  );
  return { config, settings, storage, repository, rag, service };
}

const uploadedPdf = {
  mimetype: 'application/pdf',
  size: pdf.length,
  buffer: pdf,
  originalname: 'report.pdf',
};

beforeEach(() => vi.clearAllMocks());

describe('DocumentsService', () => {
  it('reports only effective limits without exposing storage or worker settings', () => {
    const { service } = setup();

    expect(service.publicConfig()).toEqual({
      enabled: true,
      maxUploadBytes: 5 * 1024 * 1024,
      maxPages: 10,
      ttlHours: 24,
    });
  });

  it('requires explicit enablement, worker credentials, and dedicated storage', async () => {
    const { settings, rag, storage, service } = setup();
    settings.RAG_ENABLED = false;

    await expect(service.upload('owner-1', uploadedPdf)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(service.publicConfig().enabled).toBe(false);
    expect(rag.fingerprint).not.toHaveBeenCalled();
    expect(storage.send).not.toHaveBeenCalled();

    settings.RAG_ENABLED = true;
    delete settings.RAG_S3_ACCESS_KEY_ID;
    await expect(service.upload('owner-1', uploadedPdf)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(service.publicConfig().enabled).toBe(false);
    expect(rag.fingerprint).not.toHaveBeenCalled();
    expect(storage.send).not.toHaveBeenCalled();
  });

  it('rejects non-PDF input and configured size overflow before storing anything', async () => {
    const { config, settings, repository, storage, service } = setup();
    await expect(
      service.upload('owner-1', {
        ...uploadedPdf,
        buffer: Buffer.from('not a pdf'),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    settings.RAG_MAX_UPLOAD_BYTES = 8;
    await expect(service.upload('owner-1', uploadedPdf)).rejects.toBeInstanceOf(
      PayloadTooLargeException,
    );
    expect(config.get).toHaveBeenCalled();
    expect(repository.reserve).not.toHaveBeenCalled();
    expect(storage.send).not.toHaveBeenCalled();
  });

  it('reserves the exact private prefix before uploading and enqueues the stored PDF', async () => {
    const { repository, storage, service } = setup();
    repository.reserve.mockResolvedValue(
      row({ status: 'uploading', stage: 'uploading' }),
    );
    repository.queueUploaded.mockResolvedValue(
      row({ status: 'queued', stage: 'queued' }),
    );

    const result = await service.upload('owner-1', uploadedPdf, 'upload-1');
    const put = storage.send.mock.calls[0][0] as PutObjectCommand;

    expect(repository.reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'owner-1',
        name: 'report.pdf',
        contentSha256: expect.any(String),
        fingerprint,
        idempotencyKey: 'upload-1',
        objectPrefix: expect.stringMatching(
          /^rag\/owner-1\/[a-f0-9]{64}\/worker-v1\/[0-9a-f-]{36}\/$/,
        ),
      }),
    );
    expect(put).toBeInstanceOf(PutObjectCommand);
    expect(put.input).toMatchObject({
      Bucket: 'kanggraph-rag-test',
      Key: expect.stringMatching(/\/source\.pdf$/),
      Body: pdf,
      ContentType: 'application/pdf',
    });
    const reservedId = repository.reserve.mock.calls[0][0].id;
    expect(repository.queueUploaded).toHaveBeenCalledWith(
      reservedId,
      expect.any(String),
    );
    expect(result).toMatchObject({
      id: documentId,
      name: 'report.pdf',
      status: 'queued',
    });
  });

  it('hides storage failures and delays orphan cleanup beyond the upload lease', async () => {
    const { repository, storage, service } = setup();
    repository.reserve.mockResolvedValue(
      row({ status: 'uploading', stage: 'uploading' }),
    );
    storage.send.mockRejectedValueOnce(new Error('private storage error'));

    await expect(service.upload('owner-1', uploadedPdf)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    const reservation = repository.reserve.mock.calls[0][0];
    expect(repository.failUpload).toHaveBeenCalledWith(
      reservation.id,
      reservation.leaseToken,
      4 * 60_000,
    );
  });

  it('returns an active owner-scoped content duplicate without uploading again', async () => {
    const { repository, storage, service } = setup();
    repository.findActiveByContent.mockResolvedValue(
      row({ status: 'indexing', stage: 'page' }),
    );

    const result = await service.upload('owner-1', uploadedPdf);

    expect(result).toMatchObject({
      id: documentId,
      status: 'indexing',
      stage: 'page',
    });
    expect(repository.reserve).not.toHaveBeenCalled();
    expect(storage.send).not.toHaveBeenCalled();
  });

  it('rejects idempotency-key reuse for different content', async () => {
    const { repository, storage, service } = setup();
    repository.findActiveByIdempotency.mockResolvedValue(
      row({ contentSha256: 'b'.repeat(64) }),
    );

    await expect(
      service.upload('owner-1', uploadedPdf, 'upload-1'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(repository.reserve).not.toHaveBeenCalled();
    expect(storage.send).not.toHaveBeenCalled();
  });

  it('does not call the RAG worker for missing, expired, or unowned documents', async () => {
    const { repository, rag, service } = setup();
    repository.findOwnedStatus.mockResolvedValue(undefined);

    await expect(
      service.ask('other-user', documentId, 'Question'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.crop('other-user', documentId, 'chunk-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(rag.ask).not.toHaveBeenCalled();
    expect(rag.crop).not.toHaveBeenCalled();
  });

  it('refuses document queries when the live gate is off', async () => {
    const { settings, repository, rag, service } = setup();
    settings.RAG_ENABLED = false;
    repository.findOwnedStatus.mockResolvedValue(row());

    await expect(
      service.ask('owner-1', documentId, 'Question'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(rag.ask).not.toHaveBeenCalled();
  });

  it('does not ask a worker for a document that is not ready', async () => {
    const { repository, rag, service } = setup();
    repository.findOwnedStatus.mockResolvedValue(row({ status: 'indexing' }));

    await expect(
      service.ask('owner-1', documentId, 'Question'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(rag.ask).not.toHaveBeenCalled();
  });

  it('uses only the ready owned document and maps citations to the public API shape', async () => {
    const { repository, rag, service } = setup();
    repository.findOwnedStatus.mockResolvedValue(row());
    rag.ask.mockResolvedValue({
      answer: 'Answer',
      citations: [{ chunkId: 'chunk-1', page: 2 }],
    });

    await expect(
      service.ask('owner-1', documentId, ' Question '),
    ).resolves.toEqual({
      answer: 'Answer',
      citations: [{ chunkId: 'chunk-1', page: 2 }],
    });
    expect(rag.ask).toHaveBeenCalledWith(row().objectPrefix, 'Question');
  });

  it('does not claim queued jobs while the live gate is off', async () => {
    const { settings, repository, service } = setup();
    settings.RAG_ENABLED = false;

    await expect(service.claimJob()).resolves.toBeUndefined();
    expect(repository.claimNext).not.toHaveBeenCalled();
  });

  it('refuses stale parser-version jobs without calling the index endpoint', async () => {
    const { repository, rag, service } = setup();
    rag.fingerprint.mockResolvedValue('worker-v2');
    const job = {
      id: documentId,
      userId: 'owner-1',
      name: 'report.pdf',
      contentSha256: 'a'.repeat(64),
      fingerprint,
      objectPrefix: row().objectPrefix,
      attempts: 1,
      leaseToken: 'lease-1',
    };

    await service.processJob(job);

    expect(rag.index).not.toHaveBeenCalled();
    expect(repository.completeFailed).toHaveBeenCalledWith(
      documentId,
      'lease-1',
      'Document indexing settings changed. Upload the PDF again.',
    );
  });

  it('fails over-limit PDFs with a safe terminal page-limit message', async () => {
    const { repository, rag, service } = setup();
    const job = {
      id: documentId,
      userId: 'owner-1',
      name: 'report.pdf',
      contentSha256: 'a'.repeat(64),
      fingerprint,
      objectPrefix: row().objectPrefix,
      attempts: 1,
      leaseToken: 'lease-1',
    };
    rag.index.mockImplementation(
      async (_prefix, _maxPages, _signal, onEvent) => {
        await onEvent({
          status: 'indexing',
          stage: 'page',
          page: 11,
          total_pages: 11,
          error: null,
        });
        return {
          status: 'ready',
          stage: 'ready',
          page: 11,
          total_pages: 11,
          error: null,
        };
      },
    );

    await service.processJob(job);

    expect(repository.completeFailed).toHaveBeenCalledWith(
      documentId,
      'lease-1',
      'This PDF exceeds the configured page limit.',
    );
  });

  it('deletes exact stored prefixes before deleting metadata', async () => {
    const { repository, storage, service } = setup();
    const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const objectPrefix = `rag/${userId}/${'a'.repeat(64)}/${fingerprint}/${documentId}/`;
    repository.claimDeletion
      .mockResolvedValueOnce({
        id: documentId,
        userId,
        objectPrefix,
        leaseToken: 'delete-1',
      })
      .mockResolvedValueOnce(undefined);
    storage.send
      .mockResolvedValueOnce({
        Contents: [
          { Key: `${objectPrefix}source.pdf` },
          { Key: 'outside/source.pdf' },
        ],
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Contents: [] });

    await service.maintainExpired();

    const deleteCommand = storage.send.mock.calls[1][0] as DeleteObjectsCommand;
    expect(deleteCommand.input.Delete?.Objects).toEqual([
      { Key: `${objectPrefix}source.pdf` },
    ]);
    expect(repository.deleteAfterCleanup).toHaveBeenCalledWith(
      documentId,
      'delete-1',
    );
  });

  it('keeps expiry cleanup active after intake is disabled', async () => {
    const { settings, repository, storage, service } = setup();
    settings.RAG_ENABLED = false;
    const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const objectPrefix = `rag/${userId}/${'a'.repeat(64)}/${fingerprint}/${documentId}/`;
    repository.claimDeletion
      .mockResolvedValueOnce({
        id: documentId,
        userId,
        objectPrefix,
        leaseToken: 'delete-1',
      })
      .mockResolvedValueOnce(undefined);
    storage.send.mockResolvedValue({ Contents: [] });

    await service.maintainExpired();

    expect(repository.markExpired).toHaveBeenCalledOnce();
    expect(repository.claimDeletion).toHaveBeenCalledTimes(2);
    expect(repository.deleteAfterCleanup).toHaveBeenCalledWith(
      documentId,
      'delete-1',
    );
  });

  it('keeps metadata and schedules retry when object cleanup fails', async () => {
    const { repository, storage, service } = setup();
    const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const objectPrefix = `rag/${userId}/${'a'.repeat(64)}/${fingerprint}/${documentId}/`;
    repository.claimDeletion.mockResolvedValueOnce({
      id: documentId,
      userId,
      objectPrefix,
      leaseToken: 'delete-1',
    });
    storage.send.mockRejectedValueOnce(new Error('storage unavailable'));

    await service.maintainExpired();

    expect(repository.deleteAfterCleanup).not.toHaveBeenCalled();
    expect(repository.retryCleanup).toHaveBeenCalledWith(
      documentId,
      'delete-1',
      60_000,
    );
  });
});
