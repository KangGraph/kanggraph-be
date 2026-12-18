import { describe, expect, it, vi } from 'vitest';
import { RagDocumentsRepository } from './rag-documents.repository.js';

const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const documentId = '12345678-1234-4234-8234-123456789abc';
const sha256 = 'a'.repeat(64);

function setup(rows: unknown[] = []) {
  const db = {
    query: vi.fn().mockResolvedValue({ rows, rowCount: 1 }),
  };
  return { db, repository: new RagDocumentsRepository(db as never) };
}

describe('RagDocumentsRepository deletion and lease races', () => {
  it('defers manual deletion cleanup until an active indexing lease can no longer write artifacts', async () => {
    const { db, repository } = setup();

    await expect(repository.beginDocumentDelete(ownerId, documentId)).resolves.toBe(true);
    const sql = String(db.query.mock.calls[0]![0]);
    expect(sql).toContain("WHEN status = 'indexing' AND lease_expires_at > now() THEN lease_expires_at");
    expect(sql).toContain('cleanup_after = CASE');
    expect(sql).toContain('lease_token = NULL');
    expect(db.query).toHaveBeenCalledWith(sql, [documentId, ownerId, 'private_worker']);
  });

  it('reports owner-scoped UTC-day upload and reserved-page usage as numbers', async () => {
    const db = {
      query: vi.fn().mockResolvedValue({ rows: [{ uploads: 4, pages: 75 }], rowCount: 1 }),
    };
    const repository = new RagDocumentsRepository(db as never);

    await expect(repository.dailyUsageOwned(ownerId)).resolves.toEqual({ uploads: 4, pages: 75 });
    const sql = String(db.query.mock.calls[0]![0]);
    expect(sql).toContain("date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'");
    expect(sql).toContain('COALESCE(sum(reserved_pages), 0)::int');
    expect(sql).not.toContain("status IN ('queued'");
    expect(db.query).toHaveBeenCalledWith(sql, ['private_worker', ownerId]);
  });

  it('keeps deleting leases live for cleanup and excludes them until their lease expires', async () => {
    const { db, repository } = setup([{ present: true }]);

    await expect(repository.hasLiveReference(ownerId, sha256)).resolves.toBe(true);
    const liveSql = String(db.query.mock.calls[0]![0]);
    expect(liveSql).toContain("status IN ('indexing', 'deleting') AND lease_expires_at > now()");

    const prefixes = setup([]);
    await prefixes.repository.expiredPrefixes(20);
    const prefixesSql = String(prefixes.db.query.mock.calls[0]![0]);
    expect(prefixesSql).toContain("status NOT IN ('indexing', 'deleting') OR lease_expires_at IS NULL OR lease_expires_at <= now()");
    expect(prefixesSql).toContain('lease_expires_at IS NULL OR lease_expires_at <= now()');

    await repository.beginCleanup(ownerId, sha256, new Date());
    const cleanupSql = String(db.query.mock.calls[1]![0]);
    expect(cleanupSql).toContain("status NOT IN ('indexing', 'deleting') OR lease_expires_at IS NULL OR lease_expires_at <= now()");
    expect(prefixes).toBeDefined();
  });
});
