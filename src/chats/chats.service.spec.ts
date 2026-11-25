import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  convertToModelMessages,
  generateText,
  streamText,
  type UIMessage,
} from 'ai';
import { ChatsService } from './chats.service.js';

vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ai')>();
  return {
    ...actual,
    convertToModelMessages: vi.fn().mockResolvedValue([]),
    generateText: vi.fn(),
    streamText: vi.fn().mockReturnValue({
      toUIMessageStreamResponse: vi.fn(() => new Response()),
    }),
  };
});

function setup(existingMessages: unknown[] = []) {
  const repository = {
    findOwned: vi.fn().mockResolvedValue({ id: 'c1', title: 'New chat' }),
    messages: vi.fn().mockResolvedValue(existingMessages),
    setModel: vi.fn(),
    setGeneratedTitle: vi.fn(),
    saveMessage: vi.fn(),
  };
  const models = {
    list: vi.fn().mockResolvedValue({ models: [{ id: 'm1' }] }),
    provider: vi.fn().mockReturnValue({}),
  };
  const service = new ChatsService(
    repository as never,
    models as never,
    {} as never,
  );
  return { repository, service };
}

const userMessage = (text: string) =>
  ({ id: 'm1', role: 'user', parts: [{ type: 'text', text }] }) as UIMessage;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(convertToModelMessages).mockResolvedValue([]);
  vi.mocked(streamText).mockReturnValue({
    toUIMessageStreamResponse: vi.fn(() => new Response()),
  } as never);
});

describe('ChatsService', () => {
  it('stores a concise generated title from the first user prompt', async () => {
    const { repository, service } = setup();
    vi.mocked(generateText).mockResolvedValue({
      text: '  Debugging API errors  ',
    } as never);

    await service.stream(
      'c1',
      'u1',
      [userMessage('Why is my API returning 500?')],
      'm1',
    );

    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({ model: {}, maxOutputTokens: 40 }),
    );
    expect(repository.setGeneratedTitle).toHaveBeenCalledWith(
      'u1',
      'c1',
      'Debugging API errors',
    );
  });

  it('falls back to the first prompt when title generation fails', async () => {
    const { repository, service } = setup();
    vi.mocked(generateText).mockRejectedValue(
      new Error('provider unavailable'),
    );
    const prompt = 'x'.repeat(100);

    await service.stream('c1', 'u1', [userMessage(prompt)], 'm1');

    expect(repository.setGeneratedTitle).toHaveBeenCalledWith(
      'u1',
      'c1',
      prompt.slice(0, 80),
    );
  });

  it('does not generate a title after the first user message', async () => {
    const { repository, service } = setup([{ id: 'earlier-message' }]);

    await service.stream('c1', 'u1', [userMessage('Another question')], 'm1');

    expect(generateText).not.toHaveBeenCalled();
    expect(repository.setGeneratedTitle).not.toHaveBeenCalled();
  });

  it('returns not found when a vote references no message', async () => {
    const repository = {
      findOwned: vi.fn().mockResolvedValue({ id: 'c1' }),
      upsertVote: vi.fn().mockResolvedValue(false),
    };
    const service = new ChatsService(
      repository as never,
      {} as never,
      {} as never,
    );
    await expect(service.vote('u1', 'c1', 'missing', 'up')).rejects.toThrow(
      'Message not found',
    );
  });
});
