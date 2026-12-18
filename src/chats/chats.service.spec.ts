import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  convertToModelMessages,
  generateText,
  streamText,
  type UIMessage,
} from 'ai';
import {
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ChatRateLimitError } from './chat-rate-limit.service.js';
import { ChatsService } from './chats.service.js';
import type { DocumentAskEvent, DocumentAskStream } from '../documents/documents.service.js';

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

const firstDocumentId = '12345678-1234-4234-8234-123456789abc';
const secondDocumentId = '22345678-1234-4234-8234-123456789abc';
const firstChunkId = '123456789abc-p3-0';
const secondChunkId = '223456789abc-p4-0';

function sessionFor(events: AsyncIterable<DocumentAskEvent> | DocumentAskEvent[]): {
  session: DocumentAskStream;
  close: ReturnType<typeof vi.fn>;
} {
  const iterable =
    Symbol.asyncIterator in events
      ? events
      : (async function* () {
          for (const event of events) yield event;
        })();
  const close = vi.fn().mockResolvedValue(undefined);
  return { session: { events: iterable, close }, close };
}

function setup(existingMessages: unknown[] = [], events?: DocumentAskEvent[]) {
  const repository = {
    findOwned: vi.fn().mockResolvedValue({ id: 'c1', title: 'New chat' }),
    messages: vi.fn().mockResolvedValue(existingMessages),
    setModel: vi.fn(),
    setGeneratedTitle: vi.fn(),
    saveMessage: vi.fn(),
    markDocumentChat: vi.fn().mockResolvedValue(true),
    createShare: vi.fn().mockResolvedValue('shared'),
    findShared: vi.fn(),
    patch: vi.fn(),
  };
  const models = {
    list: vi.fn().mockResolvedValue({ models: [{ id: 'm1' }] }),
    provider: vi.fn().mockReturnValue({}),
  };
  const defaultEvents: DocumentAskEvent[] = events ?? [
    { type: 'retrieval', sources: [{ documentId: firstDocumentId, page: 3, chunkId: firstChunkId, fileName: 'report.pdf' }] },
    { type: 'delta', text: 'The contract says 30 days.' },
    {
      type: 'answer',
      answer: {
        answer: 'The contract says 30 days.',
        citations: [{ documentId: firstDocumentId, page: 3, chunkId: firstChunkId, fileName: 'report.pdf' }],
      },
    },
  ];
  const defaultSession = sessionFor(defaultEvents).session;
  const documents = {
    openAskMany: vi.fn(async () => defaultSession),
  };
  const rateLimit = { consume: vi.fn().mockResolvedValue(undefined) };
  const service = new ChatsService(
    repository as never,
    models as never,
    {} as never,
    documents as never,
    rateLimit as never,
  );
  return { repository, models, documents, rateLimit, service };
}

const userMessage = (text: string) =>
  ({ id: 'm1', role: 'user', parts: [{ type: 'text', text }] }) as UIMessage;

function sseChunks(body: string): Array<Record<string, unknown>> {
  return body
    .split('\n')
    .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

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
    const { documents, repository, service } = setup();

    await service.stream('c1', 'u1', [userMessage('Normal chat')], 'm1');

    expect(documents.openAskMany).not.toHaveBeenCalled();
    expect(repository.markDocumentChat).not.toHaveBeenCalled();
    expect(streamText).toHaveBeenCalledTimes(1);
  });

  it('rejects a RAG stream without explicit consent', async () => {
    const { documents, service } = setup();

    await expect(
      service.stream('c1', 'u1', [userMessage('Question')], 'm1', 'd1'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(documents.openAskMany).not.toHaveBeenCalled();
  });

  it('streams retrieval, deltas and persisted crop citations without duplicating the terminal answer', async () => {
    const { documents, repository, service } = setup();

    const response = await service.stream(
      'c1',
      'u1',
      [userMessage('What is the contract term?')],
      'm1',
      firstDocumentId,
      true,
    );
    const contentType = response.headers.get('content-type');
    const stream = await response.text();
    const chunks = sseChunks(stream);

    expect(documents.openAskMany).toHaveBeenCalledWith(
      'u1',
      [firstDocumentId],
      'What is the contract term?',
      true,
      'kg',
    );
    expect(streamText).not.toHaveBeenCalled();
    expect(contentType).toContain('text/event-stream');
    const retrievalIndex = chunks.findIndex((chunk) => chunk.type === 'data-retrieval');
    const firstTextIndex = chunks.findIndex((chunk) => chunk.type === 'text-delta');
    expect(retrievalIndex).toBeGreaterThanOrEqual(0);
    expect(firstTextIndex).toBeGreaterThan(retrievalIndex);
    expect(chunks[retrievalIndex]).toMatchObject({
      type: 'data-retrieval',
      transient: true,
      data: { sources: [{ documentId: firstDocumentId, page: 3, chunkId: firstChunkId, fileName: 'report.pdf' }] },
    });
    const deltas = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.delta);
    expect(deltas.join('')).toBe('The contract says 30 days.');
    expect(chunks.filter((chunk) => chunk.type === 'error')).toHaveLength(0);
    expect(JSON.stringify(chunks)).not.toMatch(/[0-9a-f]{64}/);
    expect(chunks[retrievalIndex]).toMatchObject({
      data: { sources: [{ documentId: firstDocumentId }] },
    });

    expect(repository.saveMessage).toHaveBeenNthCalledWith(1, 'c1', 'user', [
      { type: 'text', text: 'What is the contract term?' },
    ]);
    expect(repository.saveMessage).toHaveBeenNthCalledWith(
      2,
      'c1',
      'assistant',
      expect.arrayContaining([
        expect.objectContaining({
          type: 'source-url',
          title: 'report.pdf · Page 3',
          url: `/api/v1/documents/${firstDocumentId}/crop?page=3&chunkId=${encodeURIComponent(firstChunkId)}`,
        }),
        expect.objectContaining({
          type: 'text',
          text: 'The contract says 30 days.',
        }),
      ]),
    );
  });

  it('streams citations from multiple authorized backend document IDs with the requested strategy', async () => {
    const { documents, repository, service } = setup([], [
      {
        type: 'retrieval',
        sources: [{ documentId: secondDocumentId, page: 4, chunkId: secondChunkId, fileName: 'second.pdf' }],
      },
      { type: 'delta', text: 'Grounded in both sources.' },
      {
        type: 'answer',
        answer: {
          answer: 'Grounded in both sources.',
          citations: [{ documentId: secondDocumentId, page: 4, chunkId: secondChunkId, fileName: 'second.pdf' }],
        },
      },
    ]);
    const response = await service.stream(
      'c1',
      'u1',
      [userMessage('Compare them')],
      'm1',
      undefined,
      true,
      [firstDocumentId, secondDocumentId],
      'hybrid',
    );
    const stream = await response.text();

    expect(documents.openAskMany).toHaveBeenCalledWith(
      'u1',
      [firstDocumentId, secondDocumentId],
      'Compare them',
      true,
      'hybrid',
    );
    expect(stream).toContain(
      `/api/v1/documents/${secondDocumentId}/crop?page=4&chunkId=${encodeURIComponent(secondChunkId)}`,
    );
    expect(stream).toContain('second.pdf · Page 4');
    expect(repository.markDocumentChat).toHaveBeenCalledWith('u1', 'c1');
    expect(repository.markDocumentChat.mock.invocationCallOrder[0]).toBeLessThan(
      repository.saveMessage.mock.invocationCallOrder[0]!,
    );
  });

  it('persists distinct crop citations with file names and pages for two documents on the same page', async () => {
    const firstPageChunk = '123456789abc-p1-0';
    const secondPageChunk = '223456789abc-p1-0';
    const citations = [
      { documentId: firstDocumentId, page: 1, chunkId: firstPageChunk, fileName: 'first.pdf' },
      { documentId: secondDocumentId, page: 1, chunkId: secondPageChunk, fileName: 'second.pdf' },
    ];
    const { repository, service } = setup([], [
      { type: 'retrieval', sources: citations },
      { type: 'delta', text: 'Both say it.' },
      { type: 'answer', answer: { answer: 'Both say it.', citations } },
    ]);

    const response = await service.stream(
      'c1',
      'u1',
      [userMessage('Compare page one')],
      'm1',
      undefined,
      true,
      [firstDocumentId, secondDocumentId],
    );
    const chunks = sseChunks(await response.text());

    expect(chunks.find((chunk) => chunk.type === 'data-retrieval')).toMatchObject({
      data: { sources: citations },
    });
    const saved = repository.saveMessage.mock.calls.find(
      ([, role]) => role === 'assistant',
    )?.[2] as Array<Record<string, unknown>>;
    const sources = saved.filter((part) => part.type === 'source-url');
    expect(sources).toEqual([
      expect.objectContaining({
        title: 'first.pdf · Page 1',
        url: `/api/v1/documents/${firstDocumentId}/crop?page=1&chunkId=${encodeURIComponent(firstPageChunk)}`,
      }),
      expect.objectContaining({
        title: 'second.pdf · Page 1',
        url: `/api/v1/documents/${secondDocumentId}/crop?page=1&chunkId=${encodeURIComponent(secondPageChunk)}`,
      }),
    ]);
    expect(new Set(sources.map((part) => part.sourceId)).size).toBe(2);
  });

  it('closes the ask session without saving when the document chat marker cannot be recorded', async () => {
    const { repository } = setup();
    const { session, close } = sessionFor([
      { type: 'delta', text: 'Never persisted' },
      {
        type: 'answer',
        answer: {
          answer: 'Never persisted',
          citations: [
            { documentId: firstDocumentId, page: 1, chunkId: firstChunkId, fileName: 'report.pdf' },
          ],
        },
      },
    ]);
    const documents = { openAskMany: vi.fn().mockResolvedValue(session) };
    const controlled = new ChatsService(
      repository as never,
      { list: vi.fn().mockResolvedValue({ models: [{ id: 'm1' }] }), provider: vi.fn() } as never,
      {} as never,
      documents as never,
      { consume: vi.fn().mockResolvedValue(undefined) } as never,
    );
    repository.markDocumentChat.mockResolvedValueOnce(false);

    await expect(
      controlled.stream('c1', 'u1', [userMessage('Question')], 'm1', firstDocumentId, true),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(close).toHaveBeenCalledOnce();
    expect(repository.saveMessage).not.toHaveBeenCalled();
  });

  it('supports legacy terminal-only responses and emits retrieval sources before text', async () => {
    const { documents, repository, service } = setup([], [
      {
        type: 'answer',
        answer: {
          answer: 'Legacy answer.',
          citations: [{ documentId: firstDocumentId, page: 3, chunkId: firstChunkId, fileName: 'report.pdf' }],
        },
      },
    ]);
    const response = await service.stream(
      'c1',
      'u1',
      [userMessage('Question')],
      'm1',
      firstDocumentId,
      true,
    );
    expect(response.headers.get('cache-control')).toContain('no-transform');
    const chunks = sseChunks(await response.text());

    expect(documents.openAskMany).toHaveBeenCalledWith('u1', [firstDocumentId], 'Question', true, 'kg');
    const retrievalIndex = chunks.findIndex((chunk) => chunk.type === 'data-retrieval');
    const textIndex = chunks.findIndex((chunk) => chunk.type === 'text-delta');
    expect(retrievalIndex).toBeGreaterThanOrEqual(0);
    expect(textIndex).toBeGreaterThan(retrievalIndex);
    expect(chunks[retrievalIndex]).toMatchObject({
      transient: true,
      data: { sources: [{ documentId: firstDocumentId, page: 3, chunkId: firstChunkId, fileName: 'report.pdf' }] },
    });
    expect(
      chunks
        .filter((chunk) => chunk.type === 'text-delta')
        .map((chunk) => chunk.delta)
        .join(''),
    ).toBe('Legacy answer.');
    expect(repository.saveMessage).toHaveBeenLastCalledWith(
      'c1',
      'assistant',
      expect.arrayContaining([expect.objectContaining({ text: 'Legacy answer.' })]),
    );
  });

  it('forwards retrieval and deltas before the worker terminal event arrives', async () => {
    let releaseDelta!: () => void;
    let releaseTerminal!: () => void;
    const deltaGate = new Promise<void>((resolve) => {
      releaseDelta = resolve;
    });
    const terminalGate = new Promise<void>((resolve) => {
      releaseTerminal = resolve;
    });
    const events: AsyncIterable<DocumentAskEvent> = (async function* () {
      yield {
        type: 'retrieval',
        sources: [{ documentId: firstDocumentId, page: 3, chunkId: firstChunkId, fileName: 'report.pdf' }],
      };
      await deltaGate;
      yield { type: 'delta', text: 'Hello ' };
      await terminalGate;
      yield { type: 'delta', text: 'world' };
      yield {
        type: 'answer',
        answer: {
          answer: 'Hello world',
          citations: [{ documentId: firstDocumentId, page: 3, chunkId: firstChunkId, fileName: 'report.pdf' }],
        },
      };
    })();
    const { repository } = setup([], []);
    const { session, close } = sessionFor(events);
    const documents = { openAskMany: vi.fn().mockResolvedValue(session) };
    const controlled = new ChatsService(
      repository as never,
      { list: vi.fn().mockResolvedValue({ models: [{ id: 'm1' }] }), provider: vi.fn() } as never,
      {} as never,
      documents as never,
      { consume: vi.fn().mockResolvedValue(undefined) } as never,
    );
    const response = await controlled.stream(
      'c1',
      'u1',
      [userMessage('Stream it')],
      'm1',
      firstDocumentId,
      true,
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (needle: string) => {
      for (let attempt = 0; attempt < 20 && !text.includes(needle); attempt += 1) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) text += decoder.decode(value, { stream: true });
      }
      expect(text).toContain(needle);
    };

    await readUntil('data-retrieval');
    expect(text).not.toContain('text-delta');
    releaseDelta();
    await readUntil('Hello ');
    expect(text).not.toContain('Page 3');
    releaseTerminal();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const chunks = sseChunks(text);
    expect(chunks.filter((chunk) => chunk.type === 'data-retrieval')).toHaveLength(1);
    const deltas = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.delta);
    expect(deltas.join('')).toBe('Hello world');
    expect(deltas).not.toContain('Hello world');
    expect(close).toHaveBeenCalled();
    expect(repository.saveMessage).toHaveBeenLastCalledWith(
      'c1',
      'assistant',
      expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'Hello world' })]),
    );
  });

  it('emits a safe error chunk and skips assistant persistence when the worker stream fails mid-answer', async () => {
    const events: AsyncIterable<DocumentAskEvent> = (async function* () {
      yield {
        type: 'retrieval',
        sources: [{ documentId: firstDocumentId, page: 3, chunkId: firstChunkId, fileName: 'report.pdf' }],
      };
      yield { type: 'delta', text: 'Partial answer' };
      throw new Error('secret worker detail');
    })();
    const { repository } = setup([], []);
    const { session, close } = sessionFor(events);
    const documents = { openAskMany: vi.fn().mockResolvedValue(session) };
    const controlled = new ChatsService(
      repository as never,
      { list: vi.fn().mockResolvedValue({ models: [{ id: 'm1' }] }), provider: vi.fn() } as never,
      {} as never,
      documents as never,
      { consume: vi.fn().mockResolvedValue(undefined) } as never,
    );
    const response = await controlled.stream(
      'c1',
      'u1',
      [userMessage('Fail')],
      'm1',
      firstDocumentId,
      true,
    );
    const stream = await response.text();
    const chunks = sseChunks(stream);

    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(true);
    expect(stream).toContain('Could not answer this document question.');
    expect(stream).not.toContain('secret worker detail');
    expect(close).toHaveBeenCalled();
    expect(repository.saveMessage).toHaveBeenCalledTimes(1);
    expect(repository.saveMessage).toHaveBeenCalledWith('c1', 'user', [
      { type: 'text', text: 'Fail' },
    ]);
  });

  it('errors without duplicating a mismatched terminal answer', async () => {
    const { repository, service } = setup([], [
      {
        type: 'retrieval',
        sources: [{ documentId: firstDocumentId, page: 3, chunkId: firstChunkId, fileName: 'report.pdf' }],
      },
      { type: 'delta', text: 'Streamed text' },
      {
        type: 'answer',
        answer: {
          answer: 'Different authoritative text',
          citations: [{ documentId: firstDocumentId, page: 3, chunkId: firstChunkId, fileName: 'report.pdf' }],
        },
      },
    ]);
    const response = await service.stream(
      'c1',
      'u1',
      [userMessage('Question')],
      'm1',
      firstDocumentId,
      true,
    );
    const stream = await response.text();
    expect(stream).toContain('Could not answer this document question.');
    expect(stream).not.toContain('Different authoritative text');
    expect(repository.saveMessage).toHaveBeenCalledTimes(1);
  });

  it('does not invoke the RAG worker or save a message when document access fails', async () => {
    const { documents, repository, service } = setup();
    documents.openAskMany.mockRejectedValueOnce(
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
    expect(repository.markDocumentChat).not.toHaveBeenCalled();
    expect(repository.saveMessage).not.toHaveBeenCalled();
  });

  it('does not fall back to generic chat when an explicit RAG query is disabled', async () => {
    const { documents, repository, service } = setup();
    documents.openAskMany.mockRejectedValueOnce(
      new ServiceUnavailableException('Document RAG is unavailable'),
    );

    await expect(
      service.stream('c1', 'u1', [userMessage('Question')], 'm1', 'd1', true),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(streamText).not.toHaveBeenCalled();
    expect(repository.saveMessage).not.toHaveBeenCalled();
  });

  it('rejects an unsupported strategy before opening a document ask', async () => {
    const { documents, service } = setup();

    await expect(
      service.stream('c1', 'u1', [userMessage('Question')], 'm1', firstDocumentId, true, undefined, 'unsupported' as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(documents.openAskMany).not.toHaveBeenCalled();
  });

  it('blocks sharing and public visibility for document chats with 403 private_document_chat', async () => {
    const { repository, service } = setup();
    repository.createShare.mockResolvedValueOnce('document_chat');

    const shareError = await service.share('u1', 'c1').catch((error) => error);
    expect(shareError).toBeInstanceOf(ForbiddenException);
    expect((shareError as ForbiddenException).getStatus()).toBe(403);
    expect((shareError as ForbiddenException).getResponse()).toEqual({
      code: 'private_document_chat',
      message: 'Document chats cannot be shared',
    });
    expect(repository.createShare).toHaveBeenCalledWith('u1', 'c1', expect.any(String));

    repository.patch.mockResolvedValueOnce({ status: 'document_chat' });
    const patchError = await service
      .patchChat('u1', 'c1', { visibility: 'public' })
      .catch((error) => error);
    expect(patchError).toBeInstanceOf(ForbiddenException);
    expect((patchError as ForbiddenException).getResponse()).toMatchObject({
      code: 'private_document_chat',
    });
  });

  it('keeps ordinary chat sharing, edits, and public reads working', async () => {
    const { repository, service } = setup();
    const chat = { id: 'c1', title: 'Shared', visibility: 'public' };

    repository.createShare.mockResolvedValueOnce('shared');
    const token = await service.share('u1', 'c1');
    expect(typeof token).toBe('string');
    expect(repository.createShare).toHaveBeenCalledWith('u1', 'c1', token);

    repository.patch.mockResolvedValueOnce({ status: 'ok', chat });
    await expect(service.patchChat('u1', 'c1', { visibility: 'public' })).resolves.toEqual({ chat });
    repository.patch.mockResolvedValueOnce({ status: 'missing' });
    await expect(service.patchChat('u1', 'c1', { title: 'Missing' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
    repository.createShare.mockResolvedValueOnce('missing');
    await expect(service.share('u1', 'c1')).rejects.toBeInstanceOf(NotFoundException);

    repository.findShared.mockResolvedValueOnce(undefined);
    await expect(service.shared('token')).rejects.toBeInstanceOf(NotFoundException);
    const snapshot = { chat: { id: 'c1' }, messages: [{ id: 'm1' }] };
    repository.findShared.mockResolvedValueOnce(snapshot);
    await expect(service.shared('token')).resolves.toEqual(snapshot);
    expect(repository.messages).not.toHaveBeenCalled();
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
      {} as never,
    );
    await expect(service.vote('u1', 'c1', 'missing', 'up')).rejects.toThrow(
      'Message not found',
    );
  });

  it('enforces the per-user chat rate limit before paid ordinary and document chat work', async () => {
    for (const documentChat of [false, true]) {
      const { documents, models, rateLimit, repository, service } = setup();
      rateLimit.consume.mockRejectedValueOnce(new ChatRateLimitError(17));

      const error = await (documentChat
        ? service.stream('c1', 'u1', [userMessage('Question')], 'm1', firstDocumentId, true)
        : service.stream('c1', 'u1', [userMessage('Question')], 'm1')
      ).catch((failure) => failure);

      expect(error).toBeInstanceOf(ChatRateLimitError);
      expect((error as ChatRateLimitError).getStatus()).toBe(429);
      expect((error as ChatRateLimitError).retryAfterSeconds).toBe(17);
      expect(rateLimit.consume).toHaveBeenCalledWith('u1');
      expect(models.list).not.toHaveBeenCalled();
      expect(generateText).not.toHaveBeenCalled();
      expect(streamText).not.toHaveBeenCalled();
      expect(documents.openAskMany).not.toHaveBeenCalled();
      expect(repository.saveMessage).not.toHaveBeenCalled();
    }
  });

  it('logs safe stream latency with null cost when no cost is reported', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    try {
      const { service } = setup();
      const response = await service.stream(
        'c1',
        'u1',
        [userMessage('What is the contract term?')],
        'm1',
        firstDocumentId,
        true,
      );
      await response.text();

      const entry = log.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes('chat_stream'))
        .map((message) => JSON.parse(message) as Record<string, unknown>)
        .at(-1);
      expect(entry).toMatchObject({
        event: 'chat_stream',
        mode: 'document',
        outcome: 'completed',
        strategy: 'kg',
        costUsd: null,
      });
      expect(entry?.latencyMs).toEqual(expect.any(Number));
      expect(JSON.stringify(entry)).not.toContain('What is the contract term?');
      expect(JSON.stringify(entry)).not.toContain(firstDocumentId);
    } finally {
      log.mockRestore();
    }
  });
});
