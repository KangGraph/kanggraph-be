import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  convertToModelMessages,
  generateText,
  streamText,
  type UIMessage,
} from 'ai';
import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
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
  const documents = {
    ask: vi
      .fn()
      .mockResolvedValue({ answer: 'From the document.', citations: [] }),
    askMany: vi
      .fn()
      .mockResolvedValue({ answer: 'From both documents.', citations: [] }),
  };
  const service = new ChatsService(
    repository as never,
    models as never,
    {} as never,
    documents as never,
  );
  return { repository, documents, service };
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

  it('leaves the original chat stream path untouched when ragDocumentId is omitted', async () => {
    const { documents, service } = setup();

    await service.stream('c1', 'u1', [userMessage('Normal chat')], 'm1');

    expect(documents.ask).not.toHaveBeenCalled();
    expect(streamText).toHaveBeenCalledTimes(1);
  });

  it('rejects a RAG stream without explicit consent', async () => {
    const { documents, service } = setup();

    await expect(
      service.stream('c1', 'u1', [userMessage('Question')], 'm1', 'd1'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(documents.ask).not.toHaveBeenCalled();
  });

  it('streams document answers and exact PDF page links through AI SDK SSE', async () => {
    const { documents, repository, service } = setup();
    documents.ask.mockResolvedValue({
      answer: 'The contract says 30 days.',
      citations: [{ page: 3 }],
    });

    const response = await service.stream(
      'c1',
      'u1',
      [userMessage('What is the contract term?')],
      'm1',
      'd1',
      true,
    );
    const contentType = response.headers.get('content-type');
    const stream = await response.text();

    expect(documents.ask).toHaveBeenCalledWith(
      'u1',
      'd1',
      'What is the contract term?',
      true,
    );
    expect(streamText).not.toHaveBeenCalled();
    expect(contentType).toContain('text/event-stream');
    expect(stream).toContain('source-url');
    expect(stream).toContain('/api/v1/files/d1#page=3');
    expect(stream).toContain('Page 3');
    expect(repository.saveMessage).toHaveBeenNthCalledWith(1, 'c1', 'user', [
      { type: 'text', text: 'What is the contract term?' },
    ]);
    expect(repository.saveMessage).toHaveBeenNthCalledWith(
      2,
      'c1',
      'assistant',
      expect.arrayContaining([
        expect.objectContaining({ type: 'source-url', title: 'Page 3' }),
        expect.objectContaining({
          type: 'text',
          text: 'The contract says 30 days.',
        }),
      ]),
    );
  });

  it('streams citations from multiple authorized backend document IDs', async () => {
    const { documents, service } = setup();
    documents.askMany.mockResolvedValue({
      answer: 'Grounded in both sources.',
      citations: [{ documentId: 'd2', page: 4 }],
    });
    const response = await service.stream(
      'c1', 'u1', [userMessage('Compare them')], 'm1', undefined, true, ['d1', 'd2'],
    );
    const stream = await response.text();
    expect(documents.askMany).toHaveBeenCalledWith('u1', ['d1', 'd2'], 'Compare them', true);
    expect(stream).toContain('/api/v1/files/d2#page=4');
  });

  it('does not invoke the RAG worker or save a message when document access fails', async () => {
    const { documents, repository, service } = setup();
    documents.ask.mockRejectedValue(
      new NotFoundException('Document not found'),
    );

    await expect(
      service.stream(
        'c1',
        'u1',
        [userMessage('Question')],
        'm1',
        'other-owner-doc',
        true,
      ),
    ).rejects.toThrow('Document not found');

    expect(streamText).not.toHaveBeenCalled();
    expect(repository.saveMessage).not.toHaveBeenCalled();
  });

  it('does not fall back to generic chat when an explicit RAG query is disabled', async () => {
    const { documents, repository, service } = setup();
    documents.ask.mockRejectedValue(
      new ServiceUnavailableException('Document RAG is unavailable'),
    );

    await expect(
      service.stream('c1', 'u1', [userMessage('Question')], 'm1', 'd1', true),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(streamText).not.toHaveBeenCalled();
    expect(repository.saveMessage).not.toHaveBeenCalled();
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
      {} as never,
    );
    await expect(service.vote('u1', 'c1', 'missing', 'up')).rejects.toThrow(
      'Message not found',
    );
  });
});
