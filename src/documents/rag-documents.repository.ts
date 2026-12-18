import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';

export const PRIVATE_WORKER_MANAGED_BY = 'private_worker';
const lockKey = (ownerId: string, sha256: string) => `private-worker:${ownerId}:${sha256}`;
const documentColumns = `id, user_id AS "userId", name, content_sha256 AS "contentSha256",
  object_prefix AS "objectPrefix", status, stage, managed_by AS "managedBy",
  expires_at AS "expiresAt", total_pages AS "totalPages",
  processed_pages AS "processedPages", reserved_pages AS "reservedPages",
  ready_strategies AS "readyStrategies", error,
  lease_expires_at AS "leaseExpiresAt", attempts, created_at AS "createdAt"`;

export type RagStrategy = 'kg' | 'vector';

export type RagDocument = {
  id: string;
  userId: string;
  name?: string;
  contentSha256: string;
  objectPrefix: string;
  status: string;
  stage?: string;
  managedBy: string;
  expiresAt: Date;
  totalPages: number | null;
  processedPages?: number | null;
  reservedPages?: number;
  readyStrategies?: RagStrategy[] | null;
  error?: string | null;
  leaseExpiresAt: Date | null;
  attempts?: number;
  createdAt?: Date;
};

export type RagDocumentPrefix = { userId: string; contentSha256: string };

export type RagPrefixRecord = {
  id: string;
  objectPrefix: string;
  status: string;
  expiresAt: Date;
  leaseExpiresAt: Date | null;
};

export class RagDocumentBusyError extends Error {}
export class RagUploadQuotaError extends Error {
  constructor(readonly reason: 'active' | 'daily' | 'pages') {
    super('Document upload quota exceeded');
  }
}

@Injectable()
export class RagDocumentsRepository {
  constructor(@Inject(Pool) private readonly db: Pool) {}

  async findOwned(userId: string, id: string): Promise<RagDocument | undefined> {
    const { rows } = await this.db.query(
      `SELECT ${documentColumns}
       FROM rag_documents WHERE id = $1 AND user_id = $2`,
      [id, userId],
    );
    return rows[0] as RagDocument | undefined;
  }

  async findManyOwned(userId: string, ids: string[]): Promise<RagDocument[]> {
    const { rows } = await this.db.query(
      `SELECT ${documentColumns}
       FROM rag_documents WHERE id = ANY($1::uuid[]) AND user_id = $2`,
      [ids, userId],
    );
    return rows as RagDocument[];
  }

  async listActiveOwned(userId: string): Promise<RagDocument[]> {
    const { rows } = await this.db.query(
      `SELECT ${documentColumns}
       FROM rag_documents
       WHERE managed_by = $1 AND user_id = $2
         AND status IN ('queued', 'indexing', 'ready', 'failed')
         AND expires_at > now()
       ORDER BY created_at DESC, id ASC`,
      [PRIVATE_WORKER_MANAGED_BY, userId],
    );
    return rows as RagDocument[];
  }

  async dailyUsageOwned(userId: string): Promise<{ uploads: number; pages: number }> {
    const { rows } = await this.db.query(
      `SELECT
         (SELECT count(*)::int
          FROM rag_documents
          WHERE managed_by = $1 AND user_id = $2
            AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS uploads,
         (SELECT COALESCE(sum(reserved_pages), 0)::int
          FROM rag_documents
          WHERE managed_by = $1 AND user_id = $2
            AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS pages`,
      [PRIVATE_WORKER_MANAGED_BY, userId],
    );
    return {
      uploads: Number(rows[0]?.uploads ?? 0),
      pages: Number(rows[0]?.pages ?? 0),
    };
  }

  async acquirePrefixLocks(
    prefixes: RagDocumentPrefix[],
  ): Promise<{ release: () => Promise<void> }> {
    const keys = [...new Set(prefixes.map(({ userId, contentSha256 }) => lockKey(userId, contentSha256)))].sort((a, b) => a.localeCompare(b));
    const client = await this.db.connect();
    const acquired: string[] = [];
    let released = false;
    let broken = false;
    const release = async () => {
      if (released) return;
      released = true;
      for (let index = acquired.length - 1; index >= 0; index -= 1) {
        try {
          await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [acquired[index]]);
        } catch {
          broken = true;
        }
      }
      client.release(broken);
    };
    try {
      for (const key of keys) {
        const { rows } = await client.query(
          'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
          [key],
        );
        if (rows[0]?.locked !== true) throw new RagDocumentBusyError();
        acquired.push(key);
      }
      return { release };
    } catch (error) {
      await release();
      throw error;
    }
  }

  async withPrefixLocks<T>(prefixes: RagDocumentPrefix[], work: () => Promise<T>): Promise<T> {
    const locks = await this.acquirePrefixLocks(prefixes);
    try {
      return await work();
    } finally {
      await locks.release();
    }
  }

  async claimNextIndexing(leaseToken: string, leaseExpiresAt: Date): Promise<RagDocument | undefined> {
    const { rows } = await this.db.query(
      `WITH next AS (
         SELECT id FROM rag_documents
         WHERE managed_by = $3
           AND expires_at > now()
           AND (
             (status = 'queued' AND available_at <= now())
             OR (status = 'indexing' AND (lease_expires_at IS NULL OR lease_expires_at <= now()))
           )
         ORDER BY created_at ASC, id ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE rag_documents AS d
       SET status = 'indexing', stage = 'indexing', attempts = d.attempts + 1,
           lease_token = $1, lease_expires_at = $2, updated_at = now()
       FROM next WHERE d.id = next.id
       RETURNING d.id, d.user_id AS "userId", d.name, d.content_sha256 AS "contentSha256",
         d.object_prefix AS "objectPrefix", d.status, d.stage, d.managed_by AS "managedBy",
         d.expires_at AS "expiresAt", d.total_pages AS "totalPages",
         d.processed_pages AS "processedPages", d.reserved_pages AS "reservedPages",
         d.ready_strategies AS "readyStrategies", d.error,
         d.lease_expires_at AS "leaseExpiresAt", d.attempts, d.created_at AS "createdAt"`,
      [leaseToken, leaseExpiresAt, PRIVATE_WORKER_MANAGED_BY],
    );
    return rows[0] as RagDocument | undefined;
  }

  async updateIndexProgress(
    id: string,
    leaseToken: string,
    stage: string,
    processedPages: number | null,
    totalPages: number | null,
  ): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE rag_documents
       SET stage = $3, processed_pages = COALESCE($4, processed_pages),
           total_pages = COALESCE($5, total_pages), updated_at = now()
       WHERE id = $1 AND managed_by = $2 AND status = 'indexing'
         AND lease_token = $6 AND expires_at > now()`,
      [id, PRIVATE_WORKER_MANAGED_BY, stage, processedPages, totalPages, leaseToken],
    );
    return rowCount === 1;
  }

  async markIndexed(
    id: string,
    leaseToken: string,
    pages: number,
    readyStrategies: RagStrategy[],
  ): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE rag_documents
       SET status = 'ready', stage = 'ready', total_pages = $3, processed_pages = $3,
           ready_strategies = $5::jsonb, error = NULL, lease_token = NULL,
           lease_expires_at = NULL, updated_at = now()
       WHERE id = $1 AND managed_by = $2 AND status = 'indexing'
         AND lease_token = $4 AND expires_at > now()`,
      [id, PRIVATE_WORKER_MANAGED_BY, pages, leaseToken, JSON.stringify(readyStrategies)],
    );
    return rowCount === 1;
  }

  async markIndexFailed(id: string, leaseToken: string, errorCode: string): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE rag_documents
       SET status = 'failed', stage = 'failed', error = $3,
           lease_token = NULL, lease_expires_at = NULL, updated_at = now()
       WHERE id = $1 AND managed_by = $2 AND status = 'indexing' AND lease_token = $4`,
      [id, PRIVATE_WORKER_MANAGED_BY, errorCode, leaseToken],
    );
    return rowCount === 1;
  }

  async requeueIndexAfterBusy(id: string, leaseToken: string, availableAt: Date): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE rag_documents
       SET status = 'queued', stage = 'queued', processed_pages = NULL, total_pages = NULL,
           lease_token = NULL, lease_expires_at = NULL, available_at = $3, updated_at = now()
       WHERE id = $1 AND managed_by = $2 AND status = 'indexing'
         AND lease_token = $4 AND expires_at > now()`,
      [id, PRIVATE_WORKER_MANAGED_BY, availableAt, leaseToken],
    );
    return rowCount === 1;
  }

  async beginDocumentDelete(userId: string, id: string): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE rag_documents
       SET status = 'deleting', stage = 'deleting', error = NULL,
           lease_token = NULL,
           cleanup_after = CASE
             WHEN status = 'indexing' AND lease_expires_at > now() THEN lease_expires_at
             ELSE NULL
           END,
           lease_expires_at = CASE
             WHEN status = 'indexing' AND lease_expires_at > now() THEN lease_expires_at
             ELSE NULL
           END,
           updated_at = now()
       WHERE id = $1 AND user_id = $2 AND managed_by = $3
         AND status IN ('queued', 'indexing', 'ready', 'failed') AND expires_at > now()`,
      [id, userId, PRIVATE_WORKER_MANAGED_BY],
    );
    return rowCount === 1;
  }

  async expiredPrefixes(limit: number): Promise<RagDocumentPrefix[]> {
    const { rows } = await this.db.query(
      `SELECT DISTINCT user_id AS "userId", content_sha256 AS "contentSha256"
       FROM rag_documents
       WHERE managed_by = $1
         AND (
           (expires_at <= now()
             AND status IN ('uploading', 'queued', 'indexing', 'ready', 'failed', 'deleting')
             AND (status NOT IN ('indexing', 'deleting') OR lease_expires_at IS NULL OR lease_expires_at <= now())
             AND (status <> 'deleting' OR cleanup_after IS NULL OR cleanup_after <= now()))
           OR (status = 'deleting'
             AND (cleanup_after IS NULL OR cleanup_after <= now())
             AND (lease_expires_at IS NULL OR lease_expires_at <= now()))
         )
       ORDER BY user_id, content_sha256 LIMIT $2`,
      [PRIVATE_WORKER_MANAGED_BY, limit],
    );
    return rows as RagDocumentPrefix[];
  }

  async prefixRecords(userId: string, sha256: string): Promise<RagPrefixRecord[]> {
    const { rows } = await this.db.query(
      `SELECT id, object_prefix AS "objectPrefix", status, expires_at AS "expiresAt",
              lease_expires_at AS "leaseExpiresAt"
       FROM rag_documents
       WHERE managed_by = $1 AND user_id = $2 AND content_sha256 = $3`,
      [PRIVATE_WORKER_MANAGED_BY, userId, sha256],
    );
    return rows as RagPrefixRecord[];
  }

  async hasLiveReference(userId: string, sha256: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `SELECT EXISTS (
         SELECT 1 FROM rag_documents
         WHERE managed_by = $1 AND user_id = $2 AND content_sha256 = $3
           AND (
             (status IN ('uploading', 'queued', 'indexing', 'ready', 'failed') AND expires_at > now())
             OR (status IN ('indexing', 'deleting') AND lease_expires_at > now())
           )
       ) AS present`,
      [PRIVATE_WORKER_MANAGED_BY, userId, sha256],
    );
    return rows[0]?.present === true;
  }

  async beginCleanup(userId: string, sha256: string, retryAt: Date): Promise<number> {
    const { rowCount } = await this.db.query(
      `UPDATE rag_documents
       SET status = 'deleting', stage = 'artifact_cleanup', error = NULL,
           cleanup_after = $4, lease_token = NULL, lease_expires_at = NULL, updated_at = now()
       WHERE managed_by = $1 AND user_id = $2 AND content_sha256 = $3
         AND (
           (expires_at <= now() AND status IN ('uploading', 'queued', 'indexing', 'ready', 'failed', 'deleting'))
           OR status = 'deleting'
         )
         AND (status NOT IN ('indexing', 'deleting') OR lease_expires_at IS NULL OR lease_expires_at <= now())
         AND (status <> 'deleting' OR cleanup_after IS NULL OR cleanup_after <= now())`,
      [PRIVATE_WORKER_MANAGED_BY, userId, sha256, retryAt],
    );
    return rowCount ?? 0;
  }

  async deferCleanup(userId: string, sha256: string, retryAt: Date): Promise<void> {
    await this.db.query(
      `UPDATE rag_documents
       SET cleanup_after = $4, updated_at = now()
       WHERE managed_by = $1 AND user_id = $2 AND content_sha256 = $3 AND status = 'deleting'`,
      [PRIVATE_WORKER_MANAGED_BY, userId, sha256, retryAt],
    );
  }

  async completeCleanup(userId: string, sha256: string): Promise<void> {
    await this.db.query(
      `UPDATE rag_documents
       SET status = 'expired', stage = 'expired', cleanup_after = NULL,
           lease_token = NULL, lease_expires_at = NULL, error = NULL, updated_at = now()
       WHERE managed_by = $1 AND user_id = $2 AND content_sha256 = $3
         AND status = 'deleting'`,
      [PRIVATE_WORKER_MANAGED_BY, userId, sha256],
    );
  }
}
