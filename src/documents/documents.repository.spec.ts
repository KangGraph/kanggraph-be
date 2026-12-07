import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  DocumentsRepository,
  type DocumentRow,
} from './documents.repository.js';

const jobRow: DocumentRow = {
  id: '12345678-1234-4234-8234-123456789abc',
  userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  name: 'report.pdf',
  contentSha256: 'a'.repeat(64),
  fingerprint: 'worker-v1',
  objectPrefix: 'rag/owner/hash/fingerprint/id/',
  status: 'indexing',
  stage: 'starting',
  page: null,
  totalPages: null,
  error: null,
  attempts: 1,
  expiresAt: new Date('2030-01-01T00:00:00.000Z'),
};

function setup(query: ReturnType<typeof vi.fn>) {
  const client = { query, release: vi.fn() };
  const pool = { connect: vi.fn().mockResolvedValue(client) };
  return {
    client,
    repository: new DocumentsRepository(pool as unknown as Pool),
  };
}

describe('DocumentsRepository', () => {
  it('retires uploads whose upload lease expired so their objects can be cleaned up', async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: 1 });
    const repository = new DocumentsRepository({ query } as unknown as Pool);

    await repository.markExpired(30 * 60_000);

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("status='uploading' AND lease_expires_at<=now()"),
      [30 * 60_000],
    );
    expect(query.mock.calls[0][0]).toContain(
      "lease_expires_at + ($1 * interval '1 millisecond')",
    );
  });
});

describe('DocumentsRepository.claimNext', () => {
  it('uses a database advisory lock and refuses claims at the global concurrency limit', async () => {
    const query = vi.fn(async (text: string) => {
      if (text.includes('count(*)')) return { rows: [{ count: '2' }] };
      return { rows: [], rowCount: 0 };
    });
    const { client, repository } = setup(query);

    await expect(
      repository.claimNext(2, 31 * 60_000, 61 * 60_000),
    ).resolves.toBeUndefined();

    expect(query).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock($1::bigint)',
      ['724031982142'],
    );
    expect(
      query.mock.calls.some(([text]) =>
        text.includes('FOR UPDATE SKIP LOCKED'),
      ),
    ).toBe(false);
    expect(query).toHaveBeenCalledWith('COMMIT');
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('claims one queued job with a fenced lease and bounded stale recovery', async () => {
    const query = vi.fn(async (text: string) => {
      if (text.includes('count(*)')) return { rows: [{ count: '0' }] };
      if (text.includes('FOR UPDATE SKIP LOCKED')) return { rows: [jobRow] };
      if (text.includes("SET status='indexing'")) {
        return { rows: [{ ...jobRow, attempts: 2 }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const { repository } = setup(query);

    const job = await repository.claimNext(2, 31 * 60_000, 61 * 60_000);

    expect(job).toMatchObject({
      id: jobRow.id,
      userId: jobRow.userId,
      objectPrefix: jobRow.objectPrefix,
      attempts: 2,
    });
    expect(job?.leaseToken).toMatch(/^[0-9a-f-]{36}$/);
    expect(
      query.mock.calls.find(([text]) =>
        text.includes('FOR UPDATE SKIP LOCKED'),
      )?.[0],
    ).toContain("status='queued'");
    expect(
      query.mock.calls.find(([text]) =>
        text.includes('FOR UPDATE SKIP LOCKED'),
      )?.[0],
    ).toContain('expires_at>now()');
    expect(
      query.mock.calls.find(([text]) =>
        text.includes("SET status='indexing'"),
      )?.[0],
    ).toContain('available_at=now()+($4 * interval');
    expect(query).toHaveBeenCalledWith('COMMIT');
  });
});
