import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  RagDocumentBusyError,
  RagDocumentsRepository,
  type RagDocumentPrefix,
} from './rag-documents.repository.js';
import { RagWorkerArtifactsService } from './rag-worker-artifacts.service.js';

// shortcut: 20 prefixes × 10,000 keys per run; raise only if measured cleanup lag demands it.
const maximumPrefixesPerSweep = 20;
const sweepIntervalMs = 5 * 60 * 1000;
const retryDelayMs = 5 * 60 * 1000;
const ownerPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;

export type RagArtifactSweepResult = {
  scanned: number;
  completed: number;
  deferred: number;
  failed: number;
};

@Injectable()
export class RagArtifactExpiryService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(RagArtifactExpiryService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly config: ConfigService,
    private readonly documents: RagDocumentsRepository,
    private readonly artifacts: RagWorkerArtifactsService,
  ) {}

  onApplicationBootstrap() {
    if (!this.isEnabled()) return;
    this.timer = setInterval(() => {
      void this.sweepExpired().catch(() => this.logger.warn('Worker artifact cleanup failed'));
    }, sweepIntervalMs);
    this.timer.unref();
    void this.sweepExpired().catch(() => this.logger.warn('Worker artifact cleanup failed'));
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  async sweepExpired(): Promise<RagArtifactSweepResult> {
    const result: RagArtifactSweepResult = { scanned: 0, completed: 0, deferred: 0, failed: 0 };
    if (!this.isEnabled() || this.running) return result;
    this.running = true;
    try {
      const prefixes = await this.documents.expiredPrefixes(maximumPrefixesPerSweep);
      result.scanned = prefixes.length;
      for (const prefix of prefixes) await this.sweepPrefix(prefix, result);
      return result;
    } finally {
      this.running = false;
    }
  }

  private async sweepPrefix(prefix: RagDocumentPrefix, result: RagArtifactSweepResult) {
    const { userId, contentSha256 } = prefix;
    if (!ownerPattern.test(userId) || !sha256Pattern.test(contentSha256)) {
      result.failed += 1;
      return;
    }
    const retryAt = new Date(Date.now() + retryDelayMs);
    try {
      const outcome = await this.documents.withPrefixLocks([prefix], async () => {
        const rows = await this.documents.prefixRecords(userId, contentSha256);
        const expectedPrefix = `docs/${userId}/${contentSha256}/`;
        if (rows.length === 0 || rows.some((row) => row.objectPrefix !== expectedPrefix)) {
          return 'deferred' as const;
        }
        if (await this.documents.beginCleanup(userId, contentSha256, retryAt) === 0) {
          return 'deferred' as const;
        }
        if (await this.documents.hasLiveReference(userId, contentSha256)) {
          await this.documents.deferCleanup(userId, contentSha256, retryAt);
          return 'deferred' as const;
        }
        const complete = await this.artifacts.deleteExpiredPrefix(userId, contentSha256);
        if (!complete) {
          await this.documents.deferCleanup(userId, contentSha256, retryAt);
          return 'deferred' as const;
        }
        await this.documents.completeCleanup(userId, contentSha256);
        return 'completed' as const;
      });
      if (outcome === 'completed') result.completed += 1;
      else result.deferred += 1;
    } catch (error) {
      result.failed += 1;
      if (!(error instanceof RagDocumentBusyError)) {
        await this.documents.deferCleanup(userId, contentSha256, retryAt).catch(() => undefined);
        this.logger.warn('Worker artifact cleanup failed');
      }
    }
  }

  private isEnabled() {
    return (
      this.config.get<boolean>('RAG_ARTIFACT_SWEEP_ENABLED') === true &&
      this.artifacts.isEnabled()
    );
  }
}
