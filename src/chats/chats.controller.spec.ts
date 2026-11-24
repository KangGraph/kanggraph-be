import { describe, expect, it } from 'vitest';
import { ChatsService } from './chats.service.js';

describe('ChatsService', () => {
  it('exposes service methods for sharing and votes', () => {
    expect(typeof ChatsService.prototype.share).toBe('function');
    expect(typeof ChatsService.prototype.vote).toBe('function');
  });
});
