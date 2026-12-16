import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';

const defaultMaxRequests = 10;
const defaultWindowSeconds = 60;
const safeMessage = 'Too many chat requests. Please try again later.';

export class ChatRateLimitError extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      { statusCode: HttpStatus.TOO_MANY_REQUESTS, message: safeMessage },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

@Injectable()
export class ChatRateLimitService {
  constructor(
    @Inject(Pool) private readonly db: Pool,
    private readonly config: ConfigService,
  ) {}

  async consume(userId: string): Promise<void> {
    const maxRequests = Math.max(
      1,
      Number(this.config.get<number>('CHAT_RATE_LIMIT_MAX_REQUESTS') ?? defaultMaxRequests),
    );
    const windowSeconds = Math.max(
      1,
      Number(this.config.get<number>('CHAT_RATE_LIMIT_WINDOW_SECONDS') ?? defaultWindowSeconds),
    );
    let row: { requestCount: unknown; retryAfter: unknown } | undefined;
    try {
      const result = await this.db.query(
        `INSERT INTO chat_rate_limits (user_id, window_started_at, request_count)
         VALUES ($1, now(), 1)
         ON CONFLICT (user_id) DO UPDATE
         SET request_count = CASE
               WHEN chat_rate_limits.window_started_at <= now() - ($2::int * interval '1 second') THEN 1
               ELSE chat_rate_limits.request_count + 1
             END,
             window_started_at = CASE
               WHEN chat_rate_limits.window_started_at <= now() - ($2::int * interval '1 second') THEN now()
               ELSE chat_rate_limits.window_started_at
             END
         RETURNING request_count AS "requestCount",
           GREATEST(1, CEIL(EXTRACT(EPOCH FROM (window_started_at + ($2::int * interval '1 second') - now()))))::int AS "retryAfter"`,
        [userId, Math.floor(windowSeconds)],
      );
      row = result.rows?.[0] as { requestCount: unknown; retryAfter: unknown } | undefined;
    } catch {
      throw new ServiceUnavailableException('Chat rate limit is unavailable');
    }
    if (
      !row ||
      !Number.isInteger(row.requestCount) ||
      !Number.isInteger(row.retryAfter) ||
      (row.retryAfter as number) < 1
    ) {
      throw new ServiceUnavailableException('Chat rate limit is unavailable');
    }
    if ((row.requestCount as number) > Math.floor(maxRequests)) {
      throw new ChatRateLimitError(row.retryAfter as number);
    }
  }
}
