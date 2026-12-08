import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';

export const PRIVATE_WORKER_MANAGED_BY = 'private_worker';
const lockKey = (ownerId: string, sha256: string) => `private-worker:${ownerId}:${sha256}`;

export type RagDocument = {
  id: string;
  userId: string;
  contentSha256: string;
  objectPrefix: string;
  status: string;
  managedBy: string;
  expiresAt: Date;
  totalPages: number | null;
  leaseExpiresAt: Date | null;
};

export type RagDocumentPrefix = { userId: string; contentSha256: string };

export class RagDocumentBusyError extends Error {}

@Injectable()
export class RagDocumentsRepository {
  constructor(@Inject(Pool) private readonly db: Pool) {}

  async findOwned(userId: string, id: string): Promise<RagDocument | undefined> {
    const { rows } = await this.db.query(
      `SELECT id, user_id AS "userId", content_sha256 AS "contentSha256",
              object_prefix AS "objectPrefix", status, managed_by AS "managedBy",
              expires_at AS "expiresAt", total_pages AS "totalPages",
              lease_expires_at AS "leaseExpiresAt"
       FROM rag_documents WHERE id = $1 AND user_id = $2`,
      [id, userId],
    );
    return rows[0] as RagDocument | undefined;
  }

  async findManyOwned(userId: string, ids: string[]): Promise<RagDocument[]> {
    const { rows } = await this.db.query(
      `SELECT id, user_id AS "userId", content_sha256 AS "contentSha256",
              object_prefix AS "objectPrefix", status, managed_by AS "managedBy",
              expires_at AS "expiresAt", total_pages AS "totalPages",
              lease_expires_at AS "leaseExpiresAt"
       FROM rag_documents WHERE id = ANY($1::uuid[]) AND user_id = $2`,
      [ids, userId],
    );
    return rows as RagDocument[];
  }

  async withPrefixLocks<T>(prefixes: RagDocumentPrefix[], work: () => Promise<T>): Promise<T> {
    const keys = [...new Set(prefixes.map(({ userId, contentSha256 }) => lockKey(userId, contentSha256)))].sort((a, b) => a.localeCompare(b));
    const client = await this.db.connect();
    const acquired: string[] = [];
    let broken = false;
    try {
      for (const key of keys) {
        const { rows } = await client.query(
          'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
          [key],
        );
        if (rows[0]?.locked !== true) throw new RagDocumentBusyError();
        acquired.push(key);
      }
      return await work();
    } finally {
      for (let index = acquired.length - 1; index >= 0; index -= 1) {
        try {
          await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [acquired[index]]);
        } catch {
          broken = true;
        }
      }
      client.release(broken);
    }
  }

  async claimForRequest(
    userId: string,
    documents: RagDocument[],
    leaseToken: string,
    leaseExpiresAt: Date,
  ): Promise<boolean> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      for (const document of documents) {
        const result = await client.query(
          `UPDATE rag_documents
           SET status = 'indexing', stage = 'private_worker_request',
               attempts = attempts + 1, lease_token = $4, lease_expires_at = $5,
               updated_at = now()
           WHERE id = $1 AND user_id = $2 AND managed_by = $6
             AND content_sha256 = $3 AND expires_at > now()
             AND (status IN ('queued', 'ready', 'failed')
                  OR (status = 'indexing' AND (lease_expires_at IS NULL OR lease_expires_at <= now())))`,
          [document.id, userId, document.contentSha256, leaseToken, leaseExpiresAt, PRIVATE_WORKER_MANAGED_BY],
        );
        if (result.rowCount !== 1) {
          await client.query('ROLLBACK');
          return false;
        }
      }
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async markReady(
    userId: string,
    documents: RagDocument[],
    leaseToken: string,
    pages: number,
  ): Promise<boolean> {
    const ids = documents.map(({ id }) => id);
    const { rowCount } = await this.db.query(
      `UPDATE rag_documents
       SET status = 'ready', stage = 'ready', total_pages = $4,
           lease_token = NULL, lease_expires_at = NULL, error = NULL, updated_at = now()
       WHERE id = ANY($1::uuid[]) AND user_id = $2 AND managed_by = $5
         AND content_sha256 = $3 AND status = 'indexing'
         AND lease_token = $6 AND expires_at > now()`,
      [ids, userId, documents[0]?.contentSha256, pages, PRIVATE_WORKER_MANAGED_BY, leaseToken],
    );
    return rowCount === ids.length;
  }

  async markFailed(
    userId: string,
    documents: RagDocument[],
    leaseToken: string,
  ): Promise<void> {
    const ids = documents.map(({ id }) => id);
    await this.db.query(
      `UPDATE rag_documents
       SET status = 'failed', stage = 'private_worker_failed', error = 'worker_unavailable',
           lease_token = NULL, lease_expires_at = NULL, updated_at = now()
       WHERE id = ANY($1::uuid[]) AND user_id = $2 AND managed_by = $3
         AND status = 'indexing' AND lease_token = $4`,
      [ids, userId, PRIVATE_WORKER_MANAGED_BY, leaseToken],
    );
  }

  async expiredPrefixes(limit: number): Promise<RagDocumentPrefix[]> {
    const { rows } = await this.db.query(
      `SELECT DISTINCT user_id AS "userId", content_sha256 AS "contentSha256"
       FROM rag_documents
       WHERE managed_by = $1 AND expires_at <= now()
         AND status IN ('uploading', 'queued', 'indexing', 'ready', 'failed', 'deleting')
         AND (status <> 'indexing' OR lease_expires_at IS NULL OR lease_expires_at <= now())
         AND (status <> 'deleting' OR cleanup_after IS NULL OR cleanup_after <= now())
       ORDER BY user_id, content_sha256 LIMIT $2`,
      [PRIVATE_WORKER_MANAGED_BY, limit],
    );
    return rows as RagDocumentPrefix[];
  }

  async prefixRecords(userId: string, sha256: string) {
    const { rows } = await this.db.query(
      `SELECT object_prefix AS "objectPrefix", status, expires_at AS "expiresAt",
              lease_expires_at AS "leaseExpiresAt"
       FROM rag_documents
       WHERE managed_by = $1 AND user_id = $2 AND content_sha256 = $3`,
      [PRIVATE_WORKER_MANAGED_BY, userId, sha256],
    );
    return rows as Array<Pick<RagDocument, 'objectPrefix' | 'status' | 'expiresAt' | 'leaseExpiresAt'>>;
  }

  async hasLiveReference(userId: string, sha256: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `SELECT EXISTS (
         SELECT 1 FROM rag_documents
         WHERE managed_by = $1 AND user_id = $2 AND content_sha256 = $3
           AND status <> 'expired'
           AND (expires_at > now() OR (status = 'indexing' AND lease_expires_at > now()))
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
         AND expires_at <= now()
         AND status IN ('uploading', 'queued', 'indexing', 'ready', 'failed', 'deleting')
         AND (status <> 'indexing' OR lease_expires_at IS NULL OR lease_expires_at <= now())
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
         AND status = 'deleting' AND expires_at <= now()`,
      [PRIVATE_WORKER_MANAGED_BY, userId, sha256],
    );
  }
}
