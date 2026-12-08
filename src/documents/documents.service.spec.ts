import {
  BadRequestException,
  GoneException,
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
  RagPageLimitError,
  RagWorkerDocumentMissingError,
} from './rag-client.service.js';
import { DocumentsService } from './documents.service.js';
import type { RagDocument } from './rag-documents.repository.js';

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
const now = () => new Date(Date.now() + 60 * 60 * 1000);

function record(id: string, pdf: Buffer, options: Partial<RagDocument> = {}): RagDocument {
  const contentSha256 = sha(pdf);
  return {
    id,
    userId: ownerId,
    contentSha256,
    objectPrefix: `docs/${ownerId}/${contentSha256}/`,
    managedBy: 'private_worker',
    status: 'queued',
    expiresAt: now(),
    totalPages: null,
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

function setup(records: RagDocument[] = [record(firstId, firstPdf)]) {
  const settings: Record<string, unknown> = {
    RAG_ENABLED: true,
    RAG_MAX_UPLOAD_BYTES: 5 * 1024 * 1024,
    RAG_MAX_PAGES: 10,
    RAG_INDEX_TIMEOUT_MS: 240_000,
  };
  const config = { get: vi.fn((key: string) => settings[key]) };
  const fileBodies = new Map<string, Buffer>([
    [firstId, firstPdf],
    [secondId, secondPdf],
  ]);
  const files = {
    uploadRagDocument: vi.fn().mockResolvedValue({ attachment: { id: firstId, name: 'report.pdf' } }),
    getOwned: vi.fn(async (_owner: string, id: string) => {
      const body = fileBodies.get(id);
      if (!body) throw new NotFoundException();
      return { body, name: 'report.pdf', type: 'application/pdf', size: body.byteLength };
    }),
  };
  const rag = {
    isConfigured: vi.fn().mockReturnValue(true),
    indexPrivateDocument: vi.fn().mockResolvedValue({ pages: 1, cached: false }),
    askPrivateDocuments: vi.fn(async ({ documentIds }: { documentIds: string[] }) => groundedAnswer(documentIds)),
  };
  const repository = {
    findManyOwned: vi.fn(async (_owner: string, ids: string[]) => records.filter(({ id }) => ids.includes(id))),
    withPrefixLocks: vi.fn(async (_prefixes: unknown, work: () => Promise<unknown>) => work()),
    claimForRequest: vi.fn().mockResolvedValue(true),
    markReady: vi.fn(async (_owner: string, docs: RagDocument[], _token: string, pages: number) => {
      for (const doc of docs) {
        const current = records.find(({ id }) => id === doc.id);
        if (current) Object.assign(current, { status: 'ready', totalPages: pages, leaseExpiresAt: null });
      }
      return true;
    }),
    markFailed: vi.fn().mockResolvedValue(undefined),
  };
  const service = new DocumentsService(
    config as unknown as ConfigService,
    files as unknown as FilesService,
    rag as never,
    repository as never,
  );
  return { config, settings, files, fileBodies, rag, repository, records, service };
}

beforeEach(() => vi.clearAllMocks());

describe('DocumentsService', () => {
  it('preserves the public config contract and registers consented uploads with a fixed 24-hour expiry', async () => {
    const { config, files, service } = setup();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T00:00:00.000Z'));
    try {
      expect(service.publicConfig()).toEqual({ enabled: true, maxUploadBytes: 5 * 1024 * 1024, maxPages: 10 });
      await expect(service.upload(ownerId, uploadedPdf, 'true')).resolves.toEqual({ id: firstId, name: 'report.pdf' });
      expect(files.uploadRagDocument).toHaveBeenCalledWith(ownerId, uploadedPdf, {
        contentSha256: sha(firstPdf),
        expiresAt: new Date('2025-01-02T00:00:00.000Z'),
      });
      expect(config.get).toHaveBeenCalledWith('RAG_ENABLED');
    } finally {
      vi.useRealTimers();
    }
  });

  it('requires consent and validates source bytes before registering an upload', async () => {
    const { files, service } = setup();
    await expect(service.upload(ownerId, uploadedPdf)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.upload(ownerId, uploadedPdf, 'false')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.upload(ownerId, { ...uploadedPdf, size: 1 }, 'true')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.upload(ownerId, { ...uploadedPdf, buffer: Buffer.from('not pdf') }, 'true')).rejects.toBeInstanceOf(BadRequestException);
    expect(files.uploadRagDocument).not.toHaveBeenCalled();
  });

  it('does not register uploads while the private worker is disabled', async () => {
    const { settings, files, service } = setup();
    settings.RAG_ENABLED = false;
    await expect(service.upload(ownerId, uploadedPdf, 'true')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(files.uploadRagDocument).not.toHaveBeenCalled();
  });

  it('does not ask for unregistered, foreign, or expired documents', async () => {
    const { records, repository, rag, service } = setup();
    repository.findManyOwned.mockResolvedValueOnce([]);
    await expect(service.ask(ownerId, firstId, 'Question', true)).rejects.toBeInstanceOf(NotFoundException);
    records[0]!.expiresAt = new Date(Date.now() - 1);
    await expect(service.ask(ownerId, firstId, 'Question', true)).rejects.toBeInstanceOf(GoneException);
    expect(rag.indexPrivateDocument).not.toHaveBeenCalled();
    expect(rag.askPrivateDocuments).not.toHaveBeenCalled();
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
    expect(rag.askPrivateDocuments).not.toHaveBeenCalled();
  });

  it('indexes from verified owned bytes and maps grounded worker citations to the backend document ID', async () => {
    const { rag, repository, service } = setup();
    await expect(service.ask(ownerId, firstId, ' What does it say? ', true)).resolves.toEqual({
      answer: 'The synthetic source states this clearly.',
      citations: [{ documentId: firstId, page: 1 }],
    });
    expect(rag.indexPrivateDocument).toHaveBeenCalledWith({ ownerId, documentId: sha(firstPdf), pdf: firstPdf });
    expect(rag.askPrivateDocuments).toHaveBeenCalledWith({ ownerId, documentIds: [sha(firstPdf)], question: 'What does it say?' });
    expect(repository.markReady).toHaveBeenCalledOnce();
  });

  it('reuses a ready worker index and does not refresh backend expiry', async () => {
    const ready = record(firstId, firstPdf, { status: 'ready', totalPages: 1 });
    const expiresAt = ready.expiresAt;
    const { rag, repository, records, service } = setup([ready]);
    await service.ask(ownerId, firstId, 'Another question', true);
    expect(rag.indexPrivateDocument).not.toHaveBeenCalled();
    expect(records[0]!.expiresAt).toBe(expiresAt);
    expect(repository.markReady).toHaveBeenCalledOnce();
  });

  it('deduplicates identical hashes for private worker calls and maps citations to the first selected backend ID', async () => {
    const duplicateId = '32345678-1234-4234-8234-123456789abc';
    const records = [record(firstId, firstPdf), record(duplicateId, firstPdf)];
    const { rag, repository, fileBodies, service } = setup(records);
    fileBodies.set(duplicateId, firstPdf);
    await expect(service.askMany(ownerId, [firstId, duplicateId], 'Question', true)).resolves.toEqual({
      answer: 'The synthetic source states this clearly.',
      citations: [{ documentId: firstId, page: 1 }],
    });
    expect(repository.withPrefixLocks).toHaveBeenCalledWith(
      [{ userId: ownerId, contentSha256: sha(firstPdf) }, { userId: ownerId, contentSha256: sha(firstPdf) }],
      expect.any(Function),
    );
    expect(rag.indexPrivateDocument).toHaveBeenCalledOnce();
    expect(rag.askPrivateDocuments).toHaveBeenCalledWith({ ownerId, documentIds: [sha(firstPdf)], question: 'Question' });
  });

  it('supports multiple distinct documents and maps each cited hash to its authorized file ID', async () => {
    const records = [record(firstId, firstPdf), record(secondId, secondPdf)];
    const { rag, service } = setup(records);
    await expect(service.askMany(ownerId, [firstId, secondId], 'Question', true)).resolves.toEqual({
      answer: 'The synthetic source states this clearly.',
      citations: [
        { documentId: firstId, page: 1 },
        { documentId: secondId, page: 1 },
      ],
    });
    expect(rag.indexPrivateDocument).toHaveBeenCalledTimes(2);
    expect(rag.askPrivateDocuments).toHaveBeenCalledWith({ ownerId, documentIds: [sha(firstPdf), sha(secondPdf)], question: 'Question' });
  });

  it('reindexes once when worker artifacts are absent but keeps the original expiry', async () => {
    const ready = record(firstId, firstPdf, { status: 'ready', totalPages: 1 });
    const expiry = ready.expiresAt;
    const { rag, repository, records, service } = setup([ready]);
    rag.askPrivateDocuments.mockRejectedValueOnce(new RagWorkerDocumentMissingError());
    await service.ask(ownerId, firstId, 'Question', true);
    expect(rag.indexPrivateDocument).toHaveBeenCalledOnce();
    expect(repository.claimForRequest).toHaveBeenCalledTimes(2);
    expect(records[0]!.expiresAt).toBe(expiry);
  });

  it('does not contact the worker without consent, when RAG is disabled, or for invalid questions', async () => {
    const { settings, rag, service } = setup();
    await expect(service.ask(ownerId, firstId, 'Question', false)).rejects.toBeInstanceOf(BadRequestException);
    settings.RAG_ENABLED = false;
    await expect(service.ask(ownerId, firstId, 'Question', true)).rejects.toBeInstanceOf(ServiceUnavailableException);
    settings.RAG_ENABLED = true;
    await expect(service.ask(ownerId, firstId, 'x'.repeat(4001), true)).rejects.toBeInstanceOf(BadRequestException);
    expect(rag.indexPrivateDocument).not.toHaveBeenCalled();
    expect(rag.askPrivateDocuments).not.toHaveBeenCalled();
  });

  it('maps busy, page-limit, and worker failures to safe errors', async () => {
    const { rag, service } = setup();
    rag.indexPrivateDocument.mockRejectedValueOnce(new RagBusyError());
    const busy = await service.ask(ownerId, firstId, 'Question', true).catch((error) => error);
    expect(busy).toBeInstanceOf(HttpException);
    expect((busy as HttpException).getStatus()).toBe(429);
    rag.indexPrivateDocument.mockRejectedValueOnce(new RagPageLimitError());
    await expect(service.ask(ownerId, firstId, 'Question', true)).rejects.toBeInstanceOf(PayloadTooLargeException);
    rag.askPrivateDocuments.mockRejectedValueOnce(new Error('secret detail'));
    const unavailable = await service.ask(ownerId, firstId, 'Question', true).catch((error) => error);
    expect(unavailable).toBeInstanceOf(ServiceUnavailableException);
    expect((unavailable as Error).message).toBe('Document RAG is unavailable');
  });

  it('does not let historical or ordinary file records become managed on read', async () => {
    const { repository, rag, service } = setup();
    repository.findManyOwned.mockResolvedValueOnce([]);
    await expect(service.ask(ownerId, firstId, 'Question', true)).rejects.toBeInstanceOf(NotFoundException);
    expect(rag.indexPrivateDocument).not.toHaveBeenCalled();
    expect(rag.askPrivateDocuments).not.toHaveBeenCalled();
  });
});
