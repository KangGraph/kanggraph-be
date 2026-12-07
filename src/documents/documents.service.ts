import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { randomUUID, createHash } from 'node:crypto';
import type { UploadedFile } from '../files/files.service.js';
import {
  DocumentsRepository,
  type DocumentJob,
  type DocumentRow,
} from './documents.repository.js';
import type { DocumentStatus } from './documents.schemas.js';
import {
  RagCitationNotFoundError,
  RagClient,
  type RagIndexEvent,
} from './rag-client.service.js';
import { RAG_S3_CLIENT, readRagStorageConfig } from './rag-storage.js';

const defaultMaximumBytes = 5 * 1024 * 1024;
const uploadTimeoutMs = 120_000;
const uploadLeaseMs = uploadTimeoutMs + 60_000;
const cleanupLeaseMs = 10 * 60_000;
const cleanupRetryMs = 60_000;
const maximumAttempts = 3;
const userSafeFailure = 'Could not index this PDF. Please try again.';
const pageLimitFailure = 'This PDF exceeds the configured page limit.';

class LeaseLostError extends Error {}
class PageLimitError extends Error {}

@Injectable()
export class DocumentsService {
  constructor(
    @Inject(RAG_S3_CLIENT) private readonly storage: S3Client | undefined,
    private readonly config: ConfigService,
    private readonly repository: DocumentsRepository,
    private readonly rag: RagClient,
  ) {}

  async upload(
    userId: string,
    file: UploadedFile | undefined,
    idempotencyKey?: string,
  ) {
    this.assertAvailable();
    if (!file || !Buffer.isBuffer(file.buffer)) {
      throw new BadRequestException('A PDF file is required');
    }
    const maxBytes = this.maxUploadBytes;
    if (file.size > maxBytes || file.buffer.byteLength > maxBytes) {
      throw new PayloadTooLargeException(
        'PDF exceeds the configured size limit',
      );
    }
    if (file.mimetype !== 'application/pdf' || !this.isPdf(file.buffer)) {
      throw new BadRequestException('File must be a valid PDF');
    }
    if (idempotencyKey && !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)) {
      throw new BadRequestException('Invalid Idempotency-Key');
    }

    const contentSha256 = createHash('sha256')
      .update(file.buffer)
      .digest('hex');
    let fingerprint: string;
    try {
      fingerprint = await this.rag.fingerprint();
    } catch {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }

    await this.repository.retireExpiredDuplicates(
      userId,
      contentSha256,
      fingerprint,
      idempotencyKey,
      this.indexTimeoutMs,
    );
    const byIdempotency = idempotencyKey
      ? await this.repository.findActiveByIdempotency(userId, idempotencyKey)
      : undefined;
    if (byIdempotency) {
      if (
        byIdempotency.contentSha256 !== contentSha256 ||
        byIdempotency.fingerprint !== fingerprint
      ) {
        throw new ConflictException(
          'Idempotency-Key was already used for another document',
        );
      }
      return this.toStatus(byIdempotency);
    }
    const duplicate = await this.repository.findActiveByContent(
      userId,
      contentSha256,
      fingerprint,
    );
    if (duplicate) return this.toStatus(duplicate);

    const id = randomUUID();
    const objectPrefix = `rag/${userId}/${contentSha256}/${fingerprint}/${id}/`;
    const leaseToken = randomUUID();
    try {
      await this.repository.reserve({
        id,
        userId,
        name: this.safeFilename(file.originalname),
        contentSha256,
        fingerprint,
        objectPrefix,
        idempotencyKey,
        ttlMs: this.documentTtlMs,
        leaseToken,
        uploadLeaseMs,
      });
    } catch (error) {
      if (!this.isUniqueViolation(error)) throw error;
      const existingByKey = idempotencyKey
        ? await this.repository.findActiveByIdempotency(userId, idempotencyKey)
        : undefined;
      if (existingByKey) {
        if (
          existingByKey.contentSha256 !== contentSha256 ||
          existingByKey.fingerprint !== fingerprint
        ) {
          throw new ConflictException(
            'Idempotency-Key was already used for another document',
          );
        }
        return this.toStatus(existingByKey);
      }
      const existingByContent = await this.repository.findActiveByContent(
        userId,
        contentSha256,
        fingerprint,
      );
      if (existingByContent) return this.toStatus(existingByContent);
      throw new ConflictException('An active document upload already exists');
    }

    try {
      const { client, bucket } = this.requireRagStorage();
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: `${objectPrefix}source.pdf`,
          Body: file.buffer,
          ContentType: 'application/pdf',
        }),
        { abortSignal: AbortSignal.timeout(uploadTimeoutMs) },
      );
      const queued = await this.repository.queueUploaded(id, leaseToken);
      if (!queued) throw new Error('Upload lease was lost');
      return this.toStatus(queued);
    } catch {
      await this.repository
        .failUpload(id, leaseToken, this.indexTimeoutMs)
        .catch(() => undefined);
      throw new ServiceUnavailableException('Document upload failed');
    }
  }

  async status(userId: string, id: string) {
    const row = await this.repository.findOwnedStatus(userId, id);
    if (!row) throw new NotFoundException('Document not found');
    return this.toStatus(row);
  }

  async ask(userId: string, id: string, question: string) {
    const row = await this.repository.findOwnedStatus(userId, id);
    if (!row) throw new NotFoundException('Document not found');
    if (row.status !== 'ready')
      throw new ConflictException('Document is not ready');
    if (!question.trim() || question.length > 4000) {
      throw new BadRequestException(
        'Question must contain 1 to 4000 characters',
      );
    }
    this.assertAvailable();
    try {
      return await this.rag.ask(row.objectPrefix, question.trim());
    } catch {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
  }

  async crop(userId: string, id: string, chunkId: string) {
    const row = await this.repository.findOwnedStatus(userId, id);
    if (!row) throw new NotFoundException('Document not found');
    if (row.status !== 'ready')
      throw new ConflictException('Document is not ready');
    if (!/^[A-Za-z0-9._:-]{1,256}$/.test(chunkId)) {
      throw new NotFoundException('Citation not found');
    }
    this.assertAvailable();
    try {
      return await this.rag.crop(row.objectPrefix, chunkId);
    } catch (error) {
      if (error instanceof RagCitationNotFoundError) {
        throw new NotFoundException('Citation not found');
      }
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
  }

  async claimJob() {
    if (!this.isAvailable()) return undefined;
    return this.repository.claimNext(
      this.maxConcurrency,
      this.leaseMs,
      this.leaseMs + this.indexTimeoutMs,
    );
  }

  async processJob(job: DocumentJob, shutdownSignal?: AbortSignal) {
    const leaseController = new AbortController();
    const signal = shutdownSignal
      ? AbortSignal.any([
          leaseController.signal,
          shutdownSignal,
          AbortSignal.timeout(this.indexTimeoutMs),
        ])
      : AbortSignal.any([
          leaseController.signal,
          AbortSignal.timeout(this.indexTimeoutMs),
        ]);
    let renewing = false;
    const heartbeat = setInterval(() => {
      if (renewing) return;
      renewing = true;
      void this.repository
        .extendLease(job.id, job.leaseToken, this.leaseMs)
        .then((renewed) => {
          if (!renewed) leaseController.abort();
        })
        .catch(() => leaseController.abort())
        .finally(() => {
          renewing = false;
        });
    }, 30_000);
    heartbeat.unref();

    try {
      const fingerprint = await this.rag.fingerprint(signal);
      if (fingerprint !== job.fingerprint) {
        await this.repository.completeFailed(
          job.id,
          job.leaseToken,
          'Document indexing settings changed. Upload the PDF again.',
        );
        return;
      }
      const terminal = await this.rag.index(
        job.objectPrefix,
        this.maxPages,
        signal,
        async (event) => {
          if (this.exceedsPageLimit(event)) throw new PageLimitError();
          if (event.status === 'indexing') {
            const updated = await this.repository.updateProgress(
              job.id,
              job.leaseToken,
              this.toProgress(event),
            );
            if (!updated) throw new LeaseLostError();
          }
        },
      );
      if (this.exceedsPageLimit(terminal)) {
        await this.repository.completeFailed(
          job.id,
          job.leaseToken,
          pageLimitFailure,
          this.toProgress(terminal),
        );
      } else if (terminal.status === 'ready') {
        await this.repository.completeReady(
          job.id,
          job.leaseToken,
          this.toProgress(terminal),
        );
      } else {
        await this.repository.completeFailed(
          job.id,
          job.leaseToken,
          this.safeFailure(terminal.error),
          this.toProgress(terminal),
        );
      }
    } catch (error) {
      if (error instanceof PageLimitError) {
        leaseController.abort();
        await this.repository.completeFailed(
          job.id,
          job.leaseToken,
          pageLimitFailure,
        );
        return;
      }
      if (error instanceof LeaseLostError || leaseController.signal.aborted)
        return;
      const delayMs = Math.min(
        30_000 * 2 ** Math.max(job.attempts - 1, 0),
        300_000,
      );
      await this.repository.retryOrFail(
        job.id,
        job.leaseToken,
        maximumAttempts,
        delayMs,
      );
    } finally {
      clearInterval(heartbeat);
    }
  }

  async maintainExpired() {
    await this.repository.markExpired(this.indexTimeoutMs);
    if (!this.storageConfigured()) return;

    for (let count = 0; count < 2; count += 1) {
      const document = await this.repository.claimDeletion(cleanupLeaseMs);
      if (!document) return;
      try {
        if (!this.safeObjectPrefix(document.objectPrefix, document.userId)) {
          throw new Error('Invalid stored object prefix');
        }
        await this.deletePrefix(document.objectPrefix);
        await this.repository.deleteAfterCleanup(
          document.id,
          document.leaseToken,
        );
      } catch {
        await this.repository
          .retryCleanup(document.id, document.leaseToken, cleanupRetryMs)
          .catch(() => undefined);
      }
    }
  }

  private async deletePrefix(prefix: string) {
    let continuationToken: string | undefined;
    do {
      const { client, bucket } = this.requireRagStorage();
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
        { abortSignal: AbortSignal.timeout(30_000) },
      );
      const keys = (page.Contents ?? [])
        .map(({ Key }) => Key)
        .filter((key): key is string => Boolean(key && key.startsWith(prefix)));
      if (keys.length) {
        const result = await client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
          }),
          { abortSignal: AbortSignal.timeout(30_000) },
        );
        if (result.Errors?.length) throw new Error('Object cleanup failed');
      }
      if (page.IsTruncated && !page.NextContinuationToken) {
        throw new Error('Object listing did not advance');
      }
      continuationToken = page.IsTruncated
        ? page.NextContinuationToken
        : undefined;
    } while (continuationToken);
  }

  private toStatus(row: DocumentRow): DocumentStatus {
    const status = row.status === 'uploading' ? 'queued' : row.status;
    if (status === 'deleting')
      throw new NotFoundException('Document not found');
    return {
      id: row.id,
      name: row.name,
      status,
      stage: row.stage,
      page: row.page,
      totalPages: row.totalPages,
      error: row.error,
      expiresAt: new Date(row.expiresAt).toISOString(),
    };
  }

  private isPdf(buffer: Buffer) {
    const header = buffer.subarray(0, 1024).includes(Buffer.from('%PDF-'));
    const trailer = buffer.subarray(-1024).toString('latin1');
    return header && trailer.includes('%%EOF');
  }

  private safeFilename(originalname: string) {
    const filename =
      (originalname ?? '').replace(/\\/g, '/').split('/').at(-1) ?? '';
    return (
      filename
        .replace(/\p{Cc}/gu, '')
        .trim()
        .slice(0, 255) || 'document.pdf'
    );
  }

  private safeFailure(error: string | null) {
    const message = error?.toLowerCase() ?? '';
    return /(?:page|pages).{0,40}(?:limit|maximum|exceed)|(?:limit|maximum|exceed).{0,40}(?:page|pages)/.test(
      message,
    )
      ? pageLimitFailure
      : userSafeFailure;
  }

  private toProgress(event: RagIndexEvent) {
    return {
      stage: event.stage.replace(/\p{Cc}/gu, ' ').slice(0, 128) || 'indexing',
      page: event.page,
      totalPages: event.total_pages,
    };
  }

  private exceedsPageLimit(event: RagIndexEvent) {
    return (
      (event.page ?? 0) > this.maxPages ||
      (event.total_pages ?? 0) > this.maxPages
    );
  }

  private safeObjectPrefix(prefix: string, userId: string) {
    return (
      /^rag\/[0-9a-f-]{36}\/[0-9a-f]{64}\/[A-Za-z0-9_-]{1,128}\/[0-9a-f-]{36}\/$/.test(
        prefix,
      ) && prefix.startsWith(`rag/${userId}/`)
    );
  }

  private isUniqueViolation(error: unknown) {
    let cause = error;
    while (cause instanceof Error) {
      if ('code' in cause && cause.code === '23505') return true;
      cause = cause.cause;
    }
    return false;
  }

  private assertAvailable() {
    if (!this.isAvailable()) {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
  }

  private isAvailable() {
    return (
      this.config.get<boolean>('RAG_ENABLED') === true &&
      this.rag.isConfigured() &&
      this.storageConfigured()
    );
  }

  private storageConfigured() {
    return Boolean(this.storage && readRagStorageConfig(this.config));
  }

  private requireRagStorage() {
    const config = readRagStorageConfig(this.config);
    if (!this.storage || !config) {
      throw new ServiceUnavailableException('Document RAG is unavailable');
    }
    return { client: this.storage, bucket: config.bucket };
  }

  publicConfig() {
    return {
      enabled: this.isAvailable(),
      maxUploadBytes: this.maxUploadBytes,
      maxPages: this.maxPages,
      ttlHours: this.documentTtlHours,
    };
  }

  get concurrencyLimit() {
    return this.maxConcurrency;
  }

  private get maxUploadBytes() {
    return (
      this.config.get<number>('RAG_MAX_UPLOAD_BYTES') ?? defaultMaximumBytes
    );
  }

  private get maxConcurrency() {
    return this.config.get<number>('RAG_MAX_CONCURRENT_JOBS') ?? 1;
  }

  private get maxPages() {
    return this.config.get<number>('RAG_MAX_PAGES') ?? 10;
  }

  private get indexTimeoutMs() {
    return this.config.get<number>('RAG_INDEX_TIMEOUT_MS') ?? 4 * 60_000;
  }

  private get leaseMs() {
    return this.indexTimeoutMs + 60_000;
  }

  private get documentTtlHours() {
    return this.config.get<number>('RAG_DOCUMENT_TTL_HOURS') ?? 24;
  }

  private get documentTtlMs() {
    return this.documentTtlHours * 60 * 60_000;
  }
}
