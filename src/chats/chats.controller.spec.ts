import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { ChatRateLimitError } from './chat-rate-limit.service.js';
import { ChatsController } from './chats.controller.js';
import { ChatsService } from './chats.service.js';

describe('ChatsService', () => {
  it('exposes service methods for sharing and votes', () => {
    expect(typeof ChatsService.prototype.share).toBe('function');
    expect(typeof ChatsService.prototype.vote).toBe('function');
  });
});

describe('ChatsController', () => {
  it('sets Retry-After for rate-limited chat streams and rethrows the safe 429', async () => {
    const service = {
      stream: vi.fn().mockRejectedValue(new ChatRateLimitError(42)),
    };
    const auth = { user: vi.fn().mockResolvedValue({ id: 'owner-1' }) };
    const controller = new ChatsController(service as never, auth as never);
    const req = { cookies: { kg_session: 'session' } } as unknown as Request;
    const setHeader = vi.fn();
    const res = { setHeader } as unknown as Response;

    const error = await controller
      .stream(
        'chat-1',
        req,
        {
          messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'Question' }] }],
          modelId: 'm1',
        },
        res,
      )
      .catch((failure) => failure);

    expect(error).toBeInstanceOf(ChatRateLimitError);
    expect((error as ChatRateLimitError).getStatus()).toBe(429);
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '42');
    expect(auth.user).toHaveBeenCalledWith('session');
  });
});
