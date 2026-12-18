import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import { FilesService } from '../files/files.service.js';
import {
  RagBusyError,
  RagClient,
  RagPageLimitError,
  RagProviderQuotaError,
  type RagStrategy,
} from './rag-client.service.js';
import {
  RagDocumentsRepository,
  type RagDocument,
} from './rag-documents.repository.js';
import {
  RAG_DEFAULT_MAX_PAGES,
  RAG_MAX_UPLOAD_BYTES_CEILING,
} from './rag-limits.js';

const queuePollIntervalMs = 1_000;
const progressPollIntervalMs = 500;
const leaseGraceMs = 60_000;
const retryBaseDelayMs = 500;
const retryMaxDelayMs = 10_000;
const defaultMaximumBytes = RAG_MAX_UPLOAD_BYTES_CEILING;
const defaultMaximumPages = RAG_DEFAULT_MAX_PAGES;

@Injectable()
export class RagIndexingService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(RagIndexingService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;
  private readonly activeJobs = new Map<
    string,
    { controller: AbortController; leaseToken: string }
  >();

  constructor(
    private readonly config: ConfigService,
    private readonly documents: RagDocumentsRepository,
    private readonly files: FilesService,
    private readonly rag: RagClient,
  ) {}

  onApplicationBootstrap() {
    this.stopped = false;
    this.timer = setInterval(() => void this.runLoop(), queuePollIntervalMs);
    this.timer.unref();
    void this.runLoop();
  }

  async onApplicationShutdown() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    const active = [...this.activeJobs.entries()];
    this.activeJobs.clear();
    for (const [, job] of active) job.controller.abort();
    await Promise.all(
      active.map(([documentId, job]) =>
        this.documents
          .requeueIndexAfterBusy(documentId, job.leaseToken, new Date())
          .catch(() => undefined),
      ),
    );
  }

  wake() {
    void this.runLoop();
  }

  cancel(documentId: string) {
    this.activeJobs.get(documentId)?.controller.abort();
  }

  async processNext(): Promise<boolean> {
    if (!this.isAvailable()) return false;
    const leaseToken = randomUUID();
    const leaseExpiresAt = new Date(Date.now() + this.indexTimeoutMs + leaseGraceMs);
    const document = await this.documents.claimNextIndexing(leaseToken, leaseExpiresAt);
    if (!document) return false;
    await this.processClaimed(document, leaseToken);
    return true;
  }

  // Legacy rows created before daily page reservations must not reach a paid provider uncharged.
  private hasValidReservation(document: RagDocument) {
    return (
      Number.isInteger(document.reservedPages) &&
      (document.reservedPages ?? 0) >= 1 &&
      (document.reservedPages ?? 0) <= this.maxPages
    );
  }

  private async runLoop() {
    if (this.stopped || this.running || !this.isAvailable()) return;
    this.running = true;
    try {
      while (!this.stopped && this.isAvailable() && await this.processNext()) {
        // Keep claiming durable queued work until the queue is drained.
      }
    } catch {
      this.logger.warn('Document indexing failed');
    } finally {
      this.running = false;
    }
  }

  private async processClaimed(document: RagDocument, leaseToken: string) {
    const controller = new AbortController();
    this.activeJobs.set(document.id, { controller, leaseToken });
    try {
      if (!this.hasValidReservation(document)) {
        const errorCode =
          (document.reservedPages ?? 0) > this.maxPages ? 'too_many_pages' : 'quota_exceeded';
        await this.failIndexing(document, leaseToken, errorCode);
        return;
      }
      let file: Awaited<ReturnType<FilesService['getOwned']>>;
      try {
        file = await this.files.getOwned(document.userId, document.id);
      } catch {
        await this.failIndexing(document, leaseToken, 'worker_unavailable');
        return;
      }
      if (!this.isValidSource(file, document)) {
        await this.failIndexing(document, leaseToken, 'worker_unavailable');
        return;
      }

      let kgPages: number;
      try {
        const kg = await this.runIndexPhase(document, leaseToken, file.body, 'kg', controller.signal);
        if (!kg || !Number.isInteger(kg.pages) || kg.pages < 1) {
          await this.failIndexing(document, leaseToken, 'worker_unavailable');
          return;
        }
        if (kg.pages > this.maxPages) {
          await this.failIndexing(document, leaseToken, 'too_many_pages');
          return;
        }
        kgPages = kg.pages;
      } catch (error) {
        if (controller.signal.aborted && this.stopped) return;
        if (error instanceof RagBusyError) {
          await this.requeueAfterBusy(document, leaseToken);
        } else if (error instanceof RagProviderQuotaError) {
          await this.failIndexing(document, leaseToken, 'provider_quota_exceeded');
        } else if (error instanceof RagPageLimitError) {
          await this.failIndexing(document, leaseToken, 'too_many_pages');
        } else {
          await this.failIndexing(document, leaseToken, 'worker_unavailable');
        }
        return;
      }

      try {
        const vector = await this.runIndexPhase(document, leaseToken, file.body, 'vector', controller.signal);
        if (
          vector &&
          Number.isInteger(vector.pages) &&
          vector.pages === kgPages &&
          vector.pages <= this.maxPages
        ) {
          await this.documents
            .markIndexed(document.id, leaseToken, kgPages, ['kg', 'vector'])
            .catch(() => undefined);
        } else {
          await this.documents
            .markIndexed(document.id, leaseToken, kgPages, ['kg'])
            .catch(() => undefined);
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof RagBusyError) {
          await this.requeueAfterBusy(document, leaseToken);
          return;
        }
        await this.documents
          .markIndexed(document.id, leaseToken, kgPages, ['kg'])
          .catch(() => undefined);
      }
    } finally {
      controller.abort();
      if (this.activeJobs.get(document.id)?.controller === controller) {
        this.activeJobs.delete(document.id);
      }
    }
  }

  private async runIndexPhase(
    document: RagDocument,
    leaseToken: string,
    pdf: Buffer,
    strategy: RagStrategy,
    signal: AbortSignal,
  ): Promise<{ pages: number; cached: boolean }> {
    const phase = new AbortController();
    const abortPhase = () => phase.abort();
    if (signal.aborted) phase.abort();
    else signal.addEventListener('abort', abortPhase, { once: true });
    let polling: Promise<void> | undefined;
    try {
      const indexing = Promise.resolve(
        this.rag.indexPrivateDocument(
          {
            ownerId: document.userId,
            documentId: document.contentSha256,
            pdf,
            strategy,
            maxPages: this.maxPages,
          },
          phase.signal,
        ),
      );
      polling = this.pollProgress(document, leaseToken, phase.signal);
      return await indexing;
    } finally {
      phase.abort();
      signal.removeEventListener('abort', abortPhase);
      if (polling) await polling.catch(() => undefined);
    }
  }

  private async requeueAfterBusy(document: RagDocument, leaseToken: string) {
    const attempts = Math.max(document.attempts ?? 1, 1);
    const delayMs = Math.min(
      retryMaxDelayMs,
      retryBaseDelayMs * 2 ** Math.min(attempts, 5),
    );
    await this.documents
      .requeueIndexAfterBusy(document.id, leaseToken, new Date(Date.now() + delayMs))
      .catch(() => undefined);
  }

  private async pollProgress(
    document: RagDocument,
    leaseToken: string,
    signal: AbortSignal,
  ) {
    while (!signal.aborted) {
      let progress;
      try {
        progress = await this.rag.indexProgress(
          { ownerId: document.userId, documentId: document.contentSha256 },
          signal,
        );
      } catch {
        if (signal.aborted) return;
        progress = undefined;
      }
      if (signal.aborted) return;
      if (progress) {
        await this.documents
          .updateIndexProgress(
            document.id,
            leaseToken,
            progress.stage,
            progress.processedPages,
            progress.totalPages,
          )
          .catch(() => undefined);
      }
      await this.sleep(progressPollIntervalMs, signal);
    }
  }

  private async failIndexing(
    document: RagDocument,
    leaseToken: string,
    errorCode: string,
  ) {
    try {
      await this.documents.markIndexFailed(document.id, leaseToken, errorCode);
    } catch {
      this.logger.warn('Document indexing status could not be recorded');
    }
  }

  private isValidSource(
    file: { type: string; size: number; body: Buffer },
    document: RagDocument,
  ) {
    return (
      file.type === 'application/pdf' &&
      Buffer.isBuffer(file.body) &&
      file.size === file.body.byteLength &&
      file.size <= this.maxUploadBytes &&
      createHash('sha256').update(file.body).digest('hex') === document.contentSha256 &&
      file.body.subarray(0, 1024).includes(Buffer.from('%PDF-')) &&
      file.body.subarray(-1024).toString('latin1').includes('%%EOF')
    );
  }

  private sleep(ms: number, signal: AbortSignal) {
    return new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      timer.unref();
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private isAvailable() {
    return this.config.get<boolean>('RAG_ENABLED') === true && this.rag.isConfigured();
  }

  private get maxUploadBytes() {
    return Number(this.config.get<number>('RAG_MAX_UPLOAD_BYTES') ?? defaultMaximumBytes);
  }

  private get maxPages() {
    return Number(this.config.get<number>('RAG_MAX_PAGES') ?? defaultMaximumPages);
  }

  private get indexTimeoutMs() {
    return Number(this.config.get<number>('RAG_INDEX_TIMEOUT_MS') ?? 4 * 60_000);
  }
}
