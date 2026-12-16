import { ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import {
  ChatRateLimitError,
  ChatRateLimitService,
} from './chat-rate-limit.service.js';

function setup(
  queryResult: { rows?: unknown[] } | Error = { rows: [{ requestCount: 1, retryAfter: 60 }] },
  settings: Record<string, unknown> = {},
) {
  const db = {
    query:
      queryResult instanceof Error
        ? vi.fn().mockRejectedValue(queryResult)
        : vi.fn().mockResolvedValue(queryResult),
  };
  const config = { get: vi.fn((key: string) => settings[key]) };
  const service = new ChatRateLimitService(db as never, config as never);
  return { config, db, service };
}

describe('ChatRateLimitService', () => {
  it('atomically increments a per-user fixed window before paid work', async () => {
    const { db, service } = setup(
      { rows: [{ requestCount: 3, retryAfter: 42 }] },
      { CHAT_RATE_LIMIT_MAX_REQUESTS: 10, CHAT_RATE_LIMIT_WINDOW_SECONDS: 60 },
    );

    await expect(service.consume('owner-1')).resolves.toBeUndefined();
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO chat_rate_limits'),
      ['owner-1', 60],
    );
    expect(db.query.mock.calls[0]![0]).toContain('ON CONFLICT (user_id) DO UPDATE');
  });

  it('throws a safe 429 with Retry-After seconds when the user exceeds the limit', async () => {
    const { service } = setup(
      { rows: [{ requestCount: 11, retryAfter: 37 }] },
      { CHAT_RATE_LIMIT_MAX_REQUESTS: 10, CHAT_RATE_LIMIT_WINDOW_SECONDS: 60 },
    );

    const error = await service.consume('owner-1').catch((failure) => failure);
    expect(error).toBeInstanceOf(ChatRateLimitError);
    expect((error as ChatRateLimitError).getStatus()).toBe(429);
    expect((error as ChatRateLimitError).retryAfterSeconds).toBe(37);
    expect((error as ChatRateLimitError).getResponse()).toEqual({
      statusCode: 429,
      message: 'Too many chat requests. Please try again later.',
    });
  });

  it('fails closed with a safe 503 when the rate limiter database is unavailable or returns corrupt data', async () => {
    const database = setup(new Error('secret database detail'));
    await expect(database.service.consume('owner-1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expect(database.service.consume('owner-1')).rejects.toThrow(
      'Chat rate limit is unavailable',
    );

    for (const rows of [[], [{ requestCount: 'one', retryAfter: 60 }], [{ requestCount: 1, retryAfter: 0 }]]) {
      const corrupt = setup({ rows });
      await expect(corrupt.service.consume('owner-1')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    }
  });
});
