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

export const FILES_BUCKET = 'kanggraph-files';
const bucket = FILES_BUCKET;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ragFingerprintPattern = /^[A-Za-z0-9_-]{1,128}$/;
export const MAX_RAG_INDEX_BYTES = 8 * 1024 * 1024;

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
    metadata: { contentSha256: string; expiresAt: Date },
  ) {
    return this.persistUpload(owner, file, metadata);
  }

  private async persistUpload(
    owner: string,
    file: UploadedFile,
    metadata?: { contentSha256: string; expiresAt: Date },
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
        metadata.expiresAt <= new Date())
    ) {
      throw new BadRequestException('Document registration is invalid');
    }

    const id = randomUUID();
    await this.storage.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: id,
        Body: file.buffer,
        ContentType: file.mimetype,
      }),
    );

    try {
      if (metadata) {
        const client = await this.db.connect();
        try {
          await client.query('BEGIN');
          const prefixKey = `private-worker:${owner}:${metadata.contentSha256}`;
          await client.query(
            'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            [prefixKey],
          );
          await client.query(
            'INSERT INTO files(id,user_id,filename,mime_type,size,path) VALUES($1,$2,$3,$4,$5,$6)',
            [id, owner, file.originalname, file.mimetype, file.size, id],
          );
          await client.query(
            `INSERT INTO rag_documents(
               id, user_id, name, content_sha256, fingerprint, object_prefix,
               status, stage, expires_at, managed_by
             ) VALUES($1,$2,$3,$4,'private-worker-kg-v1',$5,'queued','awaiting_first_question',$6,'private_worker')`,
            [id, owner, file.originalname, metadata.contentSha256, `docs/${owner}/${metadata.contentSha256}/`, metadata.expiresAt],
          );
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          client.release();
        }
      } else {
        await this.db.query(
          'INSERT INTO files(id,user_id,filename,mime_type,size,path) VALUES($1,$2,$3,$4,$5,$6)',
          [id, owner, file.originalname, file.mimetype, file.size, id],
        );
      }
    } catch (error) {
      await this.storage
        .send(new DeleteObjectCommand({ Bucket: bucket, Key: id }))
        .catch(() => undefined);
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

  async getOwned(owner: string, id: string) {
    const { rows } = await this.db.query(
      'SELECT filename,mime_type AS "mimeType",size,path FROM files WHERE id=$1 AND user_id=$2',
      [id, owner],
    );
    if (!rows[0] || rows[0].path !== id || !uuidPattern.test(id)) {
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
