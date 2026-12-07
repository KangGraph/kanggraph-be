import {
  BadRequestException,
  HttpException,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilesService } from '../files/files.service.js';
import {
  RagBusyError,
  RagClient,
  RagPageLimitError,
  RagStaleIndexError,
} from './rag-client.service.js';
import { DocumentsService } from './documents.service.js';

const pdf = Buffer.from('%PDF-1.4\nSynthetic test file\n%%EOF');
const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const fileId = '12345678-1234-4234-8234-123456789abc';
const fingerprint = 'worker-v1';
const uploadedPdf = {
  mimetype: 'application/pdf',
  size: pdf.byteLength,
  buffer: pdf,
  originalname: 'report.pdf',
};
const ownedPdf = {
  body: pdf,
  name: 'report.pdf',
  type: 'application/pdf',
  size: pdf.byteLength,
};

function setup() {
  const settings: Record<string, unknown> = {
    RAG_ENABLED: true,
    RAG_MAX_UPLOAD_BYTES: 5 * 1024 * 1024,
    RAG_MAX_PAGES: 10,
  };
  const config = { get: vi.fn((key: string) => settings[key]) };
  const files = {
    upload: vi.fn().mockResolvedValue({
      attachment: { id: fileId, name: 'report.pdf' },
    }),
    getOwned: vi.fn().mockResolvedValue(ownedPdf),
    getRagIndex: vi.fn().mockResolvedValue(undefined),
    putRagIndex: vi.fn().mockResolvedValue(undefined),
  };
  const rag = {
    isConfigured: vi.fn().mockReturnValue(true),
    fingerprint: vi.fn().mockResolvedValue(fingerprint),
    answer: vi.fn().mockResolvedValue({
      answer: 'Answer',
      citations: [{ page: 2 }],
      index: '{"version":1}',
    }),
  };
  const service = new DocumentsService(
    config as unknown as ConfigService,
    files as unknown as FilesService,
    rag as unknown as RagClient,
  );
  return { config, settings, files, rag, service };
}

beforeEach(() => vi.clearAllMocks());

describe('DocumentsService', () => {
  it('reports public limits without exposing worker settings or retention', () => {
    const { service } = setup();

    expect(service.publicConfig()).toEqual({
      enabled: true,
      maxUploadBytes: 5 * 1024 * 1024,
      maxPages: 10,
    });
  });

  it('requires consent, a valid bounded PDF, and an enabled worker before storing', async () => {
    const { settings, files, service } = setup();

    await expect(service.upload(ownerId, uploadedPdf)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      service.upload(ownerId, uploadedPdf, 'false'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.upload(ownerId, {
        ...uploadedPdf,
        buffer: Buffer.from('not a PDF'),
      }, 'true'),
    ).rejects.toBeInstanceOf(BadRequestException);

    settings.RAG_MAX_UPLOAD_BYTES = 8;
    await expect(
      service.upload(ownerId, uploadedPdf, 'true'),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(files.upload).not.toHaveBeenCalled();

    settings.RAG_MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
    settings.RAG_ENABLED = false;
    await expect(
      service.upload(ownerId, uploadedPdf, 'true'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(files.upload).not.toHaveBeenCalled();
  });

  it('synchronously stores an accepted PDF through Files and returns its file id', async () => {
    const { files, service } = setup();

    await expect(service.upload(ownerId, uploadedPdf, 'true')).resolves.toEqual({
      id: fileId,
      name: 'report.pdf',
    });
    expect(files.upload).toHaveBeenCalledWith(ownerId, uploadedPdf);
  });

  it('checks consent before ownership and never calls the worker without it', async () => {
    const { files, rag, service } = setup();

    await expect(service.ask(ownerId, fileId, 'Question', false)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(files.getOwned).not.toHaveBeenCalled();
    expect(rag.fingerprint).not.toHaveBeenCalled();
    expect(rag.answer).not.toHaveBeenCalled();
  });

  it('does not invoke RAG for missing or foreign-owner PDFs', async () => {
    const { files, rag, service } = setup();
    files.getOwned.mockRejectedValue(new NotFoundException('File not found'));

    await expect(
      service.ask('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', fileId, 'Question', true),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(rag.fingerprint).not.toHaveBeenCalled();
    expect(rag.answer).not.toHaveBeenCalled();
  });

  it('rejects non-PDF and oversized owned files before contacting the worker', async () => {
    const { settings, files, rag, service } = setup();
    files.getOwned.mockResolvedValueOnce({ ...ownedPdf, type: 'text/plain' });
    await expect(
      service.ask(ownerId, fileId, 'Question', true),
    ).rejects.toBeInstanceOf(BadRequestException);

    files.getOwned.mockResolvedValueOnce({
      ...ownedPdf,
      size: 5 * 1024 * 1024 + 1,
    });
    await expect(
      service.ask(ownerId, fileId, 'Question', true),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);

    settings.RAG_MAX_UPLOAD_BYTES = 8;
    files.getOwned.mockResolvedValueOnce(ownedPdf);
    await expect(
      service.ask(ownerId, fileId, 'Question', true),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(rag.fingerprint).not.toHaveBeenCalled();
    expect(rag.answer).not.toHaveBeenCalled();
  });

  it('builds and stores an opaque index on the first owner-checked question', async () => {
    const { files, rag, service } = setup();

    await expect(
      service.ask(ownerId, fileId, ' Question ', true),
    ).resolves.toEqual({ answer: 'Answer', citations: [{ page: 2 }] });
    expect(files.getOwned).toHaveBeenCalledWith(ownerId, fileId);
    expect(files.getRagIndex).toHaveBeenCalledWith(ownerId, fileId, fingerprint);
    expect(rag.answer).toHaveBeenCalledWith({ question: 'Question', pdf });
    expect(files.putRagIndex).toHaveBeenCalledWith(
      ownerId,
      fileId,
      fingerprint,
      '{"version":1}',
    );
  });

  it('reuses a saved index instead of sending the PDF to the worker again', async () => {
    const { files, rag, service } = setup();
    files.getRagIndex.mockResolvedValue('opaque-index');
    rag.answer.mockResolvedValue({ answer: 'Follow-up', citations: [{ page: 4 }] });

    await expect(
      service.ask(ownerId, fileId, 'Follow-up question', true),
    ).resolves.toEqual({ answer: 'Follow-up', citations: [{ page: 4 }] });
    expect(rag.answer).toHaveBeenCalledWith({
      question: 'Follow-up question',
      index: 'opaque-index',
    });
    expect(files.putRagIndex).not.toHaveBeenCalled();
  });

  it('rebuilds once from the owned PDF when the worker rejects a cached index as stale', async () => {
    const { files, rag, service } = setup();
    files.getRagIndex.mockResolvedValue('stale-index');
    rag.answer
      .mockRejectedValueOnce(new RagStaleIndexError())
      .mockResolvedValueOnce({
        answer: 'Rebuilt',
        citations: [{ page: 1 }],
        index: '{"version":2}',
      });

    await expect(
      service.ask(ownerId, fileId, 'Question', true),
    ).resolves.toEqual({ answer: 'Rebuilt', citations: [{ page: 1 }] });
    expect(rag.answer).toHaveBeenNthCalledWith(1, {
      question: 'Question',
      index: 'stale-index',
    });
    expect(rag.answer).toHaveBeenNthCalledWith(2, { question: 'Question', pdf });
    expect(files.putRagIndex).toHaveBeenCalledWith(
      ownerId,
      fileId,
      fingerprint,
      '{"version":2}',
    );
  });

  it('maps worker busy, page-limit, and provider failures to safe HTTP errors', async () => {
    const { rag, service } = setup();
    rag.answer.mockRejectedValueOnce(new RagBusyError());
    const busyError = await service.ask(ownerId, fileId, 'Question', true).catch(error => error);
    expect(busyError).toBeInstanceOf(HttpException);
    expect((busyError as HttpException).getStatus()).toBe(429);
    expect((busyError as Error).message).toBe('Document RAG is busy');

    rag.answer.mockRejectedValueOnce(new RagPageLimitError());
    await expect(service.ask(ownerId, fileId, 'Question', true)).rejects.toBeInstanceOf(
      PayloadTooLargeException,
    );

    rag.answer.mockRejectedValueOnce(new Error('provider secret detail'));
    const providerError = await service.ask(ownerId, fileId, 'Question', true).catch(error => error);
    expect(providerError).toBeInstanceOf(HttpException);
    expect((providerError as HttpException).getStatus()).toBe(503);
    expect((providerError as Error).message).toBe('Document RAG is unavailable');
  });

  it('does not contact the worker for a question outside the size limit', async () => {
    const { rag, service } = setup();

    await expect(
      service.ask(ownerId, fileId, 'x'.repeat(4001), true),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(rag.fingerprint).not.toHaveBeenCalled();
    expect(rag.answer).not.toHaveBeenCalled();
  });
});
