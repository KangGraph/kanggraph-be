import { describe, expect, it, vi } from 'vitest';
import { ChatsService } from './chats.service.js';

describe('ChatsService', () => {
  it('returns not found when a vote references no message', async () => {
    const repository = { findOwned: vi.fn().mockResolvedValue({ id: 'c1' }), upsertVote: vi.fn().mockResolvedValue(false) };
    const service = new ChatsService(repository as never, {} as never, {} as never);
    await expect(service.vote('u1', 'c1', 'missing', 'up')).rejects.toThrow('Message not found');
  });
});
