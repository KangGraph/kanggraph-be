import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';

const queueLockKey = '724031982142';

export type DocumentJob = {
  id: string;
  userId: string;
  name: string;
  contentSha256: string;
  fingerprint: string;
  objectPrefix: string;
  attempts: number;
  leaseToken: string;
};

export type DocumentRow = {
  id: string;
  userId: string;
  name: string;
  contentSha256: string;
  fingerprint: string;
  objectPrefix: string;
  status: 'uploading' | 'queued' | 'indexing' | 'ready' | 'failed' | 'deleting';
  stage: string;
  page: number | null;
  totalPages: number | null;
  error: string | null;
  attempts: number;
  expiresAt: Date | string;
};

@Injectable()
export class DocumentsRepository {
  constructor(@Inject(Pool) private readonly db: Pool) {}

  async retireExpiredDuplicates(
    userId: string,
    contentSha256: string,
    fingerprint: string,
    idempotencyKey: string | undefined,
    cleanupGraceMs: number,
  ) {
    await this.db.query(
      `UPDATE rag_documents
       SET status='deleting', stage='expired', error=NULL,
           cleanup_after=CASE WHEN lease_expires_at IS NULL THEN now()
             ELSE lease_expires_at + ($5 * interval '1 millisecond') END,
           lease_token=NULL, lease_expires_at=NULL, updated_at=now()
       WHERE user_id=$1 AND expires_at<=now()
         AND status IN ('uploading','queued','indexing','ready')
         AND ((content_sha256=$2 AND fingerprint=$3)
           OR ($4::text IS NOT NULL AND idempotency_key=$4))`,
      [userId, contentSha256, fingerprint, idempotencyKey ?? null, cleanupGraceMs],
    );
  }

  async findActiveByIdempotency(userId: string, idempotencyKey: string) {
    const { rows } = await this.db.query<DocumentRow>(
      `SELECT id,user_id AS "userId",name,content_sha256 AS "contentSha256",
              fingerprint,object_prefix AS "objectPrefix",status,stage,page,
              total_pages AS "totalPages",error,attempts,expires_at AS "expiresAt"
       FROM rag_documents
       WHERE user_id=$1 AND idempotency_key=$2 AND expires_at>now()
         AND status IN ('uploading','queued','indexing','ready')
       LIMIT 1`,
      [userId, idempotencyKey],
    );
    return rows[0];
  }

  async findActiveByContent(userId: string, contentSha256: string, fingerprint: string) {
    const { rows } = await this.db.query<DocumentRow>(
      `SELECT id,user_id AS "userId",name,content_sha256 AS "contentSha256",
              fingerprint,object_prefix AS "objectPrefix",status,stage,page,
              total_pages AS "totalPages",error,attempts,expires_at AS "expiresAt"
       FROM rag_documents
       WHERE user_id=$1 AND content_sha256=$2 AND fingerprint=$3
         AND expires_at>now()
         AND status IN ('uploading','queued','indexing','ready')
       LIMIT 1`,
      [userId, contentSha256, fingerprint],
    );
    return rows[0];
  }

  async reserve(input: {
    id: string;
    userId: string;
    name: string;
    contentSha256: string;
    fingerprint: string;
    objectPrefix: string;
    idempotencyKey: string | undefined;
    ttlMs: number;
    leaseToken: string;
    uploadLeaseMs: number;
  }) {
    const { rows } = await this.db.query<DocumentRow>(
      `INSERT INTO rag_documents
         (id,user_id,name,content_sha256,fingerprint,object_prefix,status,stage,
          idempotency_key,expires_at,lease_token,lease_expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,'uploading','uploading',$7,
               now()+($8 * interval '1 millisecond'),$9,
               now()+($10 * interval '1 millisecond'))
       RETURNING id,user_id AS "userId",name,content_sha256 AS "contentSha256",
                 fingerprint,object_prefix AS "objectPrefix",status,stage,page,
                 total_pages AS "totalPages",error,attempts,expires_at AS "expiresAt"`,
      [
        input.id,
        input.userId,
        input.name,
        input.contentSha256,
        input.fingerprint,
        input.objectPrefix,
        input.idempotencyKey ?? null,
        input.ttlMs,
        input.leaseToken,
        input.uploadLeaseMs,
      ],
    );
    return rows[0];
  }

  async queueUploaded(id: string, leaseToken: string) {
    const { rows } = await this.db.query<DocumentRow>(
      `UPDATE rag_documents
       SET status='queued',stage='queued',lease_token=NULL,lease_expires_at=NULL,updated_at=now()
       WHERE id=$1 AND status='uploading' AND lease_token=$2
       RETURNING id,user_id AS "userId",name,content_sha256 AS "contentSha256",
                 fingerprint,object_prefix AS "objectPrefix",status,stage,page,
                 total_pages AS "totalPages",error,attempts,expires_at AS "expiresAt"`,
      [id, leaseToken],
    );
    return rows[0];
  }

  async failUpload(id: string, leaseToken: string, cleanupGraceMs: number) {
    await this.db.query(
      `UPDATE rag_documents
       SET status='deleting',stage='expired',
           cleanup_after=COALESCE(lease_expires_at,now()) + ($3 * interval '1 millisecond'),
           lease_token=NULL,lease_expires_at=NULL,updated_at=now()
       WHERE id=$1 AND status='uploading' AND lease_token=$2`,
      [id, leaseToken, cleanupGraceMs],
    );
  }

  async findOwnedStatus(userId: string, id: string) {
    const { rows } = await this.db.query<DocumentRow>(
      `SELECT id,user_id AS "userId",name,content_sha256 AS "contentSha256",
              fingerprint,object_prefix AS "objectPrefix",status,stage,page,
              total_pages AS "totalPages",error,attempts,expires_at AS "expiresAt"
       FROM rag_documents
       WHERE id=$1 AND user_id=$2 AND expires_at>now() AND status<>'deleting'`,
      [id, userId],
    );
    return rows[0];
  }

  async claimNext(maxConcurrency: number, leaseMs: number, recoveryDelayMs: number) {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [queueLockKey]);
      const { rows: activeRows } = await client.query<{ count: string }>(
        `SELECT count(*) AS count FROM rag_documents
         WHERE status='indexing' AND lease_expires_at>now()`,
      );
      if (Number(activeRows[0]?.count ?? 0) >= maxConcurrency) {
        await client.query('COMMIT');
        return undefined;
      }

      const { rows } = await client.query<DocumentRow>(
        `SELECT id,user_id AS "userId",name,content_sha256 AS "contentSha256",
                fingerprint,object_prefix AS "objectPrefix",status,stage,page,
                total_pages AS "totalPages",error,attempts,expires_at AS "expiresAt"
         FROM rag_documents
         WHERE expires_at>now() AND available_at<=now()
           AND (status='queued' OR
             (status='indexing' AND (lease_expires_at IS NULL OR lease_expires_at<=now())))
         ORDER BY created_at,id
         FOR UPDATE SKIP LOCKED
         LIMIT 1`,
      );
      const job = rows[0];
      if (!job) {
        await client.query('COMMIT');
        return undefined;
      }

      const leaseToken = randomUUID();
      const { rows: claimed } = await client.query<DocumentRow>(
        `UPDATE rag_documents
         SET status='indexing',stage='starting',attempts=attempts+1,
             lease_token=$2,lease_expires_at=now()+($3 * interval '1 millisecond'),
             available_at=now()+($4 * interval '1 millisecond'),updated_at=now()
         WHERE id=$1
         RETURNING id,user_id AS "userId",name,content_sha256 AS "contentSha256",
                   fingerprint,object_prefix AS "objectPrefix",status,stage,page,
                   total_pages AS "totalPages",error,attempts,expires_at AS "expiresAt"`,
        [job.id, leaseToken, leaseMs, recoveryDelayMs],
      );
      await client.query('COMMIT');
      const row = claimed[0];
      return {
        id: row.id,
        userId: row.userId,
        name: row.name,
        contentSha256: row.contentSha256,
        fingerprint: row.fingerprint,
        objectPrefix: row.objectPrefix,
        attempts: row.attempts,
        leaseToken,
      } satisfies DocumentJob;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async extendLease(id: string, leaseToken: string, leaseMs: number) {
    const result = await this.db.query(
      `UPDATE rag_documents
       SET lease_expires_at=now()+($3 * interval '1 millisecond'),updated_at=now()
       WHERE id=$1 AND status='indexing' AND lease_token=$2`,
      [id, leaseToken, leaseMs],
    );
    return result.rowCount === 1;
  }

  async updateProgress(
    id: string,
    leaseToken: string,
    progress: { stage: string; page: number | null; totalPages: number | null },
  ) {
    const result = await this.db.query(
      `UPDATE rag_documents
       SET stage=$3,page=$4,total_pages=$5,updated_at=now()
       WHERE id=$1 AND status='indexing' AND lease_token=$2`,
      [id, leaseToken, progress.stage, progress.page, progress.totalPages],
    );
    return result.rowCount === 1;
  }

  async completeReady(
    id: string,
    leaseToken: string,
    progress: { stage: string; page: number | null; totalPages: number | null },
  ) {
    const result = await this.db.query(
      `UPDATE rag_documents
       SET status='ready',stage=$3,page=$4,total_pages=$5,error=NULL,
           lease_token=NULL,lease_expires_at=NULL,updated_at=now()
       WHERE id=$1 AND status='indexing' AND lease_token=$2`,
      [id, leaseToken, progress.stage, progress.page, progress.totalPages],
    );
    return result.rowCount === 1;
  }

  async completeFailed(
    id: string,
    leaseToken: string,
    error: string,
    progress?: { stage: string; page: number | null; totalPages: number | null },
  ) {
    const result = await this.db.query(
      `UPDATE rag_documents
       SET status='failed',stage='failed',error=$3,
           page=COALESCE($4,page),total_pages=COALESCE($5,total_pages),
           lease_token=NULL,lease_expires_at=NULL,updated_at=now()
       WHERE id=$1 AND status='indexing' AND lease_token=$2`,
      [id, leaseToken, error, progress?.page ?? null, progress?.totalPages ?? null],
    );
    return result.rowCount === 1;
  }

  async retryOrFail(id: string, leaseToken: string, maxAttempts: number, delayMs: number) {
    await this.db.query(
      `UPDATE rag_documents
       SET status=CASE WHEN attempts >= $3 THEN 'failed' ELSE 'queued' END,
           stage=CASE WHEN attempts >= $3 THEN 'failed' ELSE 'retrying' END,
           error=CASE WHEN attempts >= $3 THEN $4 ELSE NULL END,
           available_at=CASE WHEN attempts >= $3 THEN available_at
             ELSE now()+($5 * interval '1 millisecond') END,
           lease_token=NULL,lease_expires_at=NULL,updated_at=now()
       WHERE id=$1 AND status='indexing' AND lease_token=$2`,
      [id, leaseToken, maxAttempts, 'Could not index this PDF. Please try again.', delayMs],
    );
  }

  async markExpired(cleanupGraceMs: number) {
    await this.db.query(
      `UPDATE rag_documents
       SET status='deleting',stage='expired',error=NULL,
           cleanup_after=CASE WHEN lease_expires_at IS NULL THEN now()
             ELSE lease_expires_at + ($1 * interval '1 millisecond') END,
           lease_token=NULL,lease_expires_at=NULL,updated_at=now()
       WHERE status<>'deleting'
         AND (expires_at<=now() OR (status='uploading' AND lease_expires_at<=now()))`,
      [cleanupGraceMs],
    );
  }

  async claimDeletion(leaseMs: number) {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{
        id: string;
        userId: string;
        objectPrefix: string;
        leaseToken: string;
      }>(
        `SELECT id,user_id AS "userId",object_prefix AS "objectPrefix"
         FROM rag_documents
         WHERE status='deleting' AND cleanup_after<=now()
           AND (lease_expires_at IS NULL OR lease_expires_at<=now())
         ORDER BY cleanup_after,id
         FOR UPDATE SKIP LOCKED
         LIMIT 1`,
      );
      const row = rows[0];
      if (!row) {
        await client.query('COMMIT');
        return undefined;
      }
      const leaseToken = randomUUID();
      await client.query(
        `UPDATE rag_documents
         SET lease_token=$2,lease_expires_at=now()+($3 * interval '1 millisecond'),updated_at=now()
         WHERE id=$1 AND status='deleting'`,
        [row.id, leaseToken, leaseMs],
      );
      await client.query('COMMIT');
      return { ...row, leaseToken };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async deleteAfterCleanup(id: string, leaseToken: string) {
    const result = await this.db.query(
      `DELETE FROM rag_documents
       WHERE id=$1 AND status='deleting' AND lease_token=$2`,
      [id, leaseToken],
    );
    return result.rowCount === 1;
  }

  async retryCleanup(id: string, leaseToken: string, delayMs: number) {
    await this.db.query(
      `UPDATE rag_documents
       SET cleanup_after=now()+($3 * interval '1 millisecond'),
           lease_token=NULL,lease_expires_at=NULL,updated_at=now()
       WHERE id=$1 AND status='deleting' AND lease_token=$2`,
      [id, leaseToken, delayMs],
    );
  }
}
