import { afterEach, describe, expect, it, vi } from 'vitest';
import { DocumentsWorker } from './documents.worker.js';

afterEach(() => vi.useRealTimers());

describe('DocumentsWorker', () => {
  it('keeps claims independent from a non-overlapping 15-minute expiry sweep', async () => {
    vi.useFakeTimers();
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const documents = {
      maintainExpired: vi.fn(() => cleanup),
      claimJob: vi.fn().mockResolvedValue(undefined),
      concurrencyLimit: 1,
    };
    const worker = new DocumentsWorker(documents as never);

    worker.onApplicationBootstrap();
    expect(documents.maintainExpired).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1000);
    expect(documents.claimJob).toHaveBeenCalled();
    expect(documents.maintainExpired).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(documents.maintainExpired).toHaveBeenCalledOnce();

    finishCleanup();
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(documents.maintainExpired).toHaveBeenCalledTimes(2);

    await worker.onApplicationShutdown();
    expect(vi.getTimerCount()).toBe(0);
  });
});
