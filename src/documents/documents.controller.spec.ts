import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { DocumentsController } from './documents.controller.js';

function setup() {
  const documents = {
    publicConfig: vi.fn().mockReturnValue({
      enabled: false,
      maxUploadBytes: 5 * 1024 * 1024,
      maxPages: 10,
      ttlHours: 24,
    }),
    upload: vi.fn().mockResolvedValue({ id: 'document-1' }),
  };
  const auth = { user: vi.fn().mockResolvedValue({ id: 'owner-1' }) };
  const controller = new DocumentsController(documents as never, auth as never);
  const req = { cookies: { kg_session: 'session' } } as unknown as Request;
  const setHeader = vi.fn();
  const res = { setHeader } as unknown as Response;
  return { auth, controller, documents, req, res, setHeader };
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
      ttlHours: 24,
    });

    expect(auth.user).toHaveBeenCalledWith('session');
    expect(documents.publicConfig).toHaveBeenCalledOnce();
    expect(setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'private, no-store',
    );
  });

  it('requires explicit string consent after authentication', async () => {
    const { auth, controller, documents, req, res } = setup();

    await expect(
      controller.upload(req, res, pdf, undefined),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.upload(req, res, pdf, 'false'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.upload(req, res, pdf, true as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(auth.user).toHaveBeenCalledTimes(3);
    expect(documents.upload).not.toHaveBeenCalled();

    await expect(
      controller.upload(req, res, pdf, 'true', 'upload-1'),
    ).resolves.toEqual({
      id: 'document-1',
    });
    expect(documents.upload).toHaveBeenCalledWith('owner-1', pdf, 'upload-1');
  });

  it('keeps unauthenticated upload requests unauthorized before consent validation', async () => {
    const { auth, controller, documents, req, res } = setup();
    auth.user.mockRejectedValue(new UnauthorizedException());

    await expect(
      controller.upload(req, res, pdf, undefined),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(documents.upload).not.toHaveBeenCalled();
  });
});
