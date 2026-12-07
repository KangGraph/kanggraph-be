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
import { randomUUID } from 'node:crypto';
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

  async upload(owner: string, file: UploadedFile) {
    if (!file || !allowed.has(file.mimetype) || file.size > 5 * 1024 * 1024) {
      throw new BadRequestException('Unsupported file or size');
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
      await this.db.query(
        'INSERT INTO files(id,user_id,filename,mime_type,size,path) VALUES($1,$2,$3,$4,$5,$6)',
        [id, owner, file.originalname, file.mimetype, file.size, id],
      );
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
