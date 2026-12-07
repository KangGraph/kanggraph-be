import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { DocumentsService } from './documents.service.js';
import type { DocumentJob } from './documents.repository.js';

@Injectable()
export class DocumentsWorker
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(DocumentsWorker.name);
  private readonly inFlight = new Map<Promise<void>, AbortController>();
  private interval: ReturnType<typeof setInterval> | undefined;
  private cleanupInterval: ReturnType<typeof setInterval> | undefined;
  private cleanupTask: Promise<void> | undefined;
  private polling = false;

  constructor(private readonly documents: DocumentsService) {}

  onApplicationBootstrap() {
    this.interval = setInterval(() => {
      this.poll().catch(() => undefined);
    }, 1000);
    this.interval.unref();
    this.cleanupInterval = setInterval(() => this.cleanup(), 15 * 60_000);
    this.cleanupInterval.unref();
    this.poll().catch(() => undefined);
    this.cleanup();
  }

  async onApplicationShutdown() {
    if (this.interval) clearInterval(this.interval);
    if (this.cleanupInterval) clearInterval(this.cleanupInterval);
    for (const controller of this.inFlight.values()) controller.abort();
    await Promise.allSettled([
      ...this.inFlight.keys(),
      ...(this.cleanupTask ? [this.cleanupTask] : []),
    ]);
  }

  private async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      while (this.inFlight.size < this.documents.concurrencyLimit) {
        const job = await this.documents.claimJob();
        if (!job) break;
        this.start(job);
      }
    } catch {
      this.logger.warn('Document queue poll failed');
    } finally {
      this.polling = false;
    }
  }

  private cleanup() {
    if (this.cleanupTask) return;
    this.cleanupTask = this.documents
      .maintainExpired()
      .catch(() => this.logger.warn('Document expiry cleanup failed'))
      .finally(() => {
        this.cleanupTask = undefined;
      });
  }

  private start(job: DocumentJob) {
    const controller = new AbortController();
    let task: Promise<void>;
    task = this.documents
      .processJob(job, controller.signal)
      .catch(() => this.logger.warn('Document job processing failed'))
      .finally(() => this.inFlight.delete(task));
    this.inFlight.set(task, controller);
  }
}
