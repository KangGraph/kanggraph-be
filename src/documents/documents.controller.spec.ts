import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { DocumentsController } from './documents.controller.js';

const documentView = {
  id: 'file-1',
  name: 'synthetic.pdf',
  status: 'queued' as const,
  readyStrategies: [],
  expiresAt: '2025-01-02T00:00:00.000Z',
  stage: null,
  processedPages: null,
  totalPages: null,
  errorCode: null,
};

function setup() {
  const documents = {
    publicConfig: vi.fn().mockReturnValue({
      enabled: false,
      maxUploadBytes: 5 * 1024 * 1024,
      maxPages: 10,
      maxActiveDocuments: 5,
      maxUploadsPerDay: 10,
      retentionHours: 24,
    }),
    upload: vi.fn().mockResolvedValue(documentView),
    list: vi.fn().mockResolvedValue([documentView]),
    deleteDocument: vi.fn().mockResolvedValue(undefined),
    crop: vi.fn().mockResolvedValue({
      contentType: 'image/png',
      body: Buffer.from('synthetic-png'),
    }),
  };
  const auth = { user: vi.fn().mockResolvedValue({ id: 'owner-1' }) };
  const controller = new DocumentsController(documents as never, auth as never);
  const req = { cookies: { kg_session: 'session' } } as unknown as Request;
  const setHeader = vi.fn();
  const status = vi.fn();
  const send = vi.fn();
  const res = { setHeader, status, send } as unknown as Response;
  status.mockReturnValue(res);
  return { auth, controller, documents, req, res, setHeader, status, send };
}

const pdf = {
  mimetype: 'application/pdf',
  size: 8,
  buffer: Buffer.from('%PDF-1.4\n%%EOF'),
  originalname: 'synthetic.pdf',
};

describe('DocumentsController', () => {
  it('authenticates and returns only the public effective configuration', async () => {
    const { auth, controller, documents, req, res, setHeader } = setup();

    await expect(controller.config(req, res)).resolves.toEqual({
      enabled: false,
      maxUploadBytes: 5 * 1024 * 1024,
      maxPages: 10,
      maxActiveDocuments: 5,
      maxUploadsPerDay: 10,
      retentionHours: 24,
    });

    expect(auth.user).toHaveBeenCalledWith('session');
    expect(documents.publicConfig).toHaveBeenCalledOnce();
    expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  });

  it('lists owned documents behind authentication with private caching', async () => {
    const { auth, controller, documents, req, res, setHeader } = setup();

    await expect(controller.list(req, res)).resolves.toEqual([documentView]);
    expect(auth.user).toHaveBeenCalledWith('session');
    expect(documents.list).toHaveBeenCalledWith('owner-1');
    expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  });

  it('requires explicit string consent after authentication', async () => {
    const { auth, controller, documents, req, res } = setup();

    await expect(controller.upload(req, res, pdf, undefined)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(controller.upload(req, res, pdf, 'false')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(controller.upload(req, res, pdf, true as never)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(auth.user).toHaveBeenCalledTimes(3);
    expect(documents.upload).not.toHaveBeenCalled();

    await expect(controller.upload(req, res, pdf, 'true')).resolves.toEqual(documentView);
    expect(documents.upload).toHaveBeenCalledWith('owner-1', pdf, 'true');
  });

  it('keeps unauthenticated upload requests unauthorized before consent validation', async () => {
    const { auth, controller, documents, req, res } = setup();
    auth.user.mockRejectedValue(new UnauthorizedException());

    await expect(controller.upload(req, res, pdf, undefined)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(documents.upload).not.toHaveBeenCalled();
  });

  it('authenticates and serves owned private PNG crops with no-store caching', async () => {
    const { auth, controller, documents, req, res, setHeader, status, send } = setup();

    await expect(controller.crop('doc-id', req, '2', 'chunk-id', res)).resolves.toBeUndefined();
    expect(auth.user).toHaveBeenCalledWith('session');
    expect(documents.crop).toHaveBeenCalledWith('owner-1', 'doc-id', '2', 'chunk-id');
    expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(setHeader).toHaveBeenCalledWith('Content-Type', 'image/png');
    expect(status).toHaveBeenCalledWith(200);
    expect(send).toHaveBeenCalledWith(Buffer.from('synthetic-png'));
  });

  it('does not serve a crop before authentication', async () => {
    const { auth, controller, documents, req, res } = setup();
    auth.user.mockRejectedValueOnce(new UnauthorizedException());

    await expect(controller.crop('doc-id', req, '1', 'chunk', res)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(documents.crop).not.toHaveBeenCalled();
  });

  it('deletes an owned document behind authentication', async () => {
    const { auth, controller, documents, req, res, setHeader } = setup();

    await expect(controller.remove(req, res, 'file-1')).resolves.toBeUndefined();
    expect(auth.user).toHaveBeenCalledWith('session');
    expect(documents.deleteDocument).toHaveBeenCalledWith('owner-1', 'file-1');
    expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  });
});
