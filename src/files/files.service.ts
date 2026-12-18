import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { RagUploadQuotaError } from '../documents/rag-documents.repository.js';
import {
  RAG_MAX_PAGES_CEILING,
  RAG_MAX_PAGES_PER_DAY_CEILING,
} from '../documents/rag-limits.js';

export const FILES_BUCKET = 'kanggraph-files';
const bucket = FILES_BUCKET;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ragFingerprintPattern = /^[A-Za-z0-9_-]{1,128}$/;
export const MAX_RAG_INDEX_BYTES = 8 * 1024 * 1024;

type RagUploadMetadata = {
  contentSha256: string;
  expiresAt: Date;
  pages: number;
  maxActiveDocuments?: number;
  maxUploadsPerDay?: number;
  maxPagesPerDay?: number;
};

export function ragIndexObjectKey(owner: string, id: string, fingerprint: string) {
  if (
    !uuidPattern.test(owner) ||
    !uuidPattern.test(id) ||
    !ragFingerprintPattern.test(fingerprint)
  ) {
    throw new Error('Invalid RAG index key');
  }
  return `rag-index/v1/${owner}/${id}/${fingerprint}.json`;
}
const allowed = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'text/plain',
  'application/pdf',
]);

export type UploadedFile = {
  mimetype: string;
  size: number;
  buffer: Buffer;
  originalname: string;
};

@Injectable()
export class FilesService {
  constructor(
    @Inject(Pool) private readonly db: Pool,
    @Inject(S3Client) private readonly storage: S3Client,
  ) {}

  upload(owner: string, file: UploadedFile) {
    return this.persistUpload(owner, file);
  }

  uploadRagDocument(
    owner: string,
    file: UploadedFile,
    metadata: RagUploadMetadata,
  ) {
    return this.persistUpload(owner, file, metadata);
  }

  private async persistUpload(
    owner: string,
    file: UploadedFile,
    metadata?: RagUploadMetadata,
  ) {
    if (
      !file ||
      !allowed.has(file.mimetype) ||
      !Buffer.isBuffer(file.buffer) ||
      file.size > 5 * 1024 * 1024 ||
      file.buffer.byteLength > 5 * 1024 * 1024
    ) {
      throw new BadRequestException('Unsupported file or size');
    }
    if (
      metadata &&
      (!/^[0-9a-f]{64}$/.test(metadata.contentSha256) ||
        createHash('sha256').update(file.buffer).digest('hex') !== metadata.contentSha256 ||
        !Number.isFinite(metadata.expiresAt.getTime()) ||
        metadata.expiresAt <= new Date() ||
        !Number.isInteger(metadata.pages) ||
        metadata.pages < 1 ||
        metadata.pages > RAG_MAX_PAGES_CEILING ||
        (metadata.maxActiveDocuments !== undefined &&
          (!Number.isInteger(metadata.maxActiveDocuments) || metadata.maxActiveDocuments < 1)) ||
        (metadata.maxUploadsPerDay !== undefined &&
          (!Number.isInteger(metadata.maxUploadsPerDay) || metadata.maxUploadsPerDay < 1)) ||
        (metadata.maxPagesPerDay !== undefined &&
          (!Number.isInteger(metadata.maxPagesPerDay) ||
            metadata.maxPagesPerDay < 1 ||
            metadata.maxPagesPerDay > RAG_MAX_PAGES_PER_DAY_CEILING)))
    ) {
      throw new BadRequestException('Document registration is invalid');
    }

    const id = randomUUID();
    let stored = false;
    try {
      await this.storage.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: id,
          Body: file.buffer,
          ContentType: file.mimetype,
        }),
      );
      stored = true;

      if (metadata) {
        const client = await this.db.connect();
        let reused: { id: string; name: string; mimeType: string; size: number } | undefined;
        try {
          await client.query('BEGIN');
          await client.query(
            'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            [`private-worker-quota:${owner}`],
          );
          const prefix = `docs/${owner}/${metadata.contentSha256}/`;
          const prefixKey = `private-worker:${owner}:${metadata.contentSha256}`;
          await client.query(
            'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            [prefixKey],
          );
          const existing = await client.query(
            `SELECT d.id, d.name, f.mime_type AS "mimeType", f.size
             FROM rag_documents d
             JOIN files f ON f.id = d.id AND f.user_id = d.user_id
             WHERE d.user_id = $1 AND d.content_sha256 = $2
               AND d.managed_by = 'private_worker'
               AND d.status IN ('queued', 'indexing', 'ready', 'failed')
               AND d.expires_at > now()
             ORDER BY d.created_at ASC, d.id ASC
             LIMIT 1`,
            [owner, metadata.contentSha256],
          );
          if (existing.rows?.[0]) {
            reused = existing.rows[0] as { id: string; name: string; mimeType: string; size: number };
            await client.query('COMMIT');
          } else {
            if (metadata.maxActiveDocuments !== undefined) {
              const active = await client.query(
                `SELECT count(*)::int AS count
                 FROM rag_documents
                 WHERE managed_by = 'private_worker' AND user_id = $1
                   AND status IN ('queued', 'indexing', 'ready', 'failed')
                   AND expires_at > now()`,
                [owner],
              );
              if ((active.rows?.[0]?.count ?? 0) >= metadata.maxActiveDocuments) {
                throw new RagUploadQuotaError('active');
              }
            }
            if (metadata.maxUploadsPerDay !== undefined) {
              const daily = await client.query(
                `SELECT count(*)::int AS count
                 FROM rag_documents
                 WHERE managed_by = 'private_worker' AND user_id = $1
                   AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
                [owner],
              );
              if ((daily.rows?.[0]?.count ?? 0) >= metadata.maxUploadsPerDay) {
                throw new RagUploadQuotaError('daily');
              }
            }
            if (metadata.maxPagesPerDay !== undefined) {
              const dailyPages = await client.query(
                `SELECT COALESCE(sum(reserved_pages), 0)::int AS pages
                 FROM rag_documents
                 WHERE managed_by = 'private_worker' AND user_id = $1
                   AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
                [owner],
              );
              const usedPages = Number(dailyPages.rows?.[0]?.pages ?? 0);
              if (usedPages + metadata.pages > metadata.maxPagesPerDay) {
                throw new RagUploadQuotaError('pages');
              }
            }
            await client.query(
              'INSERT INTO files(id,user_id,filename,mime_type,size,path) VALUES($1,$2,$3,$4,$5,$6)',
              [id, owner, file.originalname, file.mimetype, file.size, id],
            );
            await client.query(
              `INSERT INTO rag_documents(
                 id, user_id, name, content_sha256, fingerprint, object_prefix,
                 status, stage, expires_at, managed_by, reserved_pages
               ) VALUES($1,$2,$3,$4,'private-worker-kg-v1',$5,'queued','queued',$6,'private_worker',$7)`,
              [
                id,
                owner,
                file.originalname,
                metadata.contentSha256,
                prefix,
                metadata.expiresAt,
                metadata.pages,
              ],
            );
            await client.query('COMMIT');
          }
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          client.release();
        }
        if (reused) {
          await this.storage
            .send(new DeleteObjectCommand({ Bucket: bucket, Key: id }))
            .catch(() => undefined);
          return {
            attachment: {
              id: reused.id,
              name: reused.name,
              contentType: reused.mimeType,
              size: reused.size,
              url: `/api/v1/files/${reused.id}`,
            },
          };
        }
      } else {
        await this.db.query(
          'INSERT INTO files(id,user_id,filename,mime_type,size,path) VALUES($1,$2,$3,$4,$5,$6)',
          [id, owner, file.originalname, file.mimetype, file.size, id],
        );
      }
    } catch (error) {
      if (stored) {
        await this.storage
          .send(new DeleteObjectCommand({ Bucket: bucket, Key: id }))
          .catch(() => undefined);
      }
      throw error;
    }

    return {
      attachment: {
        id,
        name: file.originalname,
        contentType: file.mimetype,
        size: file.size,
        url: `/api/v1/files/${id}`,
      },
    };
  }

  async deleteRagDocumentSource(owner: string, id: string) {
    if (!uuidPattern.test(owner) || !uuidPattern.test(id)) {
      throw new BadRequestException('Document is invalid');
    }
    await this.storage.send(
      new DeleteObjectCommand({ Bucket: bucket, Key: id }),
    );
    await this.db.query(
      'DELETE FROM files WHERE id=$1 AND user_id=$2 AND path=$1::text',
      [id, owner],
    );
  }

  async getOwned(owner: string, id: string) {
    const { rows } = await this.db.query(
      `SELECT f.filename, f.mime_type AS "mimeType", f.size, f.path,
              d.id AS "ragDocumentId",
              (d.status IN ('queued', 'indexing', 'ready', 'failed') AND d.expires_at > now()) AS "ragAccessible"
       FROM files f
       LEFT JOIN rag_documents d ON d.id = f.id AND d.user_id = f.user_id
       WHERE f.id=$1 AND f.user_id=$2`,
      [id, owner],
    );
    if (
      !rows[0] ||
      rows[0].path !== id ||
      !uuidPattern.test(id) ||
      (rows[0].ragDocumentId && rows[0].ragAccessible !== true)
    ) {
      throw new NotFoundException('File not found');
    }

    try {
      const object = await this.storage.send(
        new GetObjectCommand({ Bucket: bucket, Key: id }),
      );
      if (!object.Body) throw new NotFoundException('File not found');
      return {
        body: Buffer.from(await object.Body.transformToByteArray()),
        name: rows[0].filename as string,
        type: rows[0].mimeType as string,
        size: rows[0].size as number,
      };
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        (error as { name?: string })?.name === 'NoSuchKey'
      ) {
        throw new NotFoundException('File not found');
      }
      throw error;
    }
  }

  async getRagIndex(owner: string, id: string, fingerprint: string) {
    const Key = ragIndexObjectKey(owner, id, fingerprint);
    let object;
    try {
      object = await this.storage.send(new GetObjectCommand({ Bucket: bucket, Key }));
    } catch (error) {
      const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (failure.name === 'NoSuchKey' || failure.$metadata?.httpStatusCode === 404) {
        return undefined;
      }
      throw error;
    }
    if (!object.Body || (object.ContentLength ?? 0) > MAX_RAG_INDEX_BYTES) {
      throw new Error('Invalid RAG index object');
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of object.Body as AsyncIterable<Uint8Array>) {
      const bytes = Buffer.from(chunk);
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_RAG_INDEX_BYTES) throw new Error('Invalid RAG index object');
      chunks.push(bytes);
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  }

  async putRagIndex(owner: string, id: string, fingerprint: string, index: string) {
    const Body = Buffer.from(index, 'utf8');
    if (Body.byteLength > MAX_RAG_INDEX_BYTES) throw new Error('Invalid RAG index object');
    await this.storage.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: ragIndexObjectKey(owner, id, fingerprint),
        Body,
        ContentType: 'application/json',
      }),
    );
  }

  async dataUrl(owner: string, id: string) {
    const file = await this.getOwned(owner, id);
    return `data:${file.type};base64,${file.body.toString('base64')}`;
  }
}
