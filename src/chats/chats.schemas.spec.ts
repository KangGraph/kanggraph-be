import { describe, expect, it } from 'vitest';
import { streamSchema } from './chats.schemas.js';

const base = {
  modelId: 'model',
  messages: [
    {
      id: 'm1',
      role: 'user',
      parts: [{ type: 'text', text: 'hi' }],
    },
  ],
};

describe('streamSchema', () => {
  it('rejects system messages and arbitrary file URLs', () => {
    expect(
      streamSchema.safeParse({
        ...base,
        messages: [{ ...base.messages[0], role: 'system' }],
      }).success,
    ).toBe(false);
    expect(
      streamSchema.safeParse({
        ...base,
        messages: [
          {
            ...base.messages[0],
            parts: [
              {
                type: 'file',
                url: 'https://evil.test/api/v1/files/12345678-1234-1234-1234-123456789abc',
              },
            ],
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('accepts local upload file references', () => {
    expect(
      streamSchema.safeParse({
        ...base,
        messages: [
          {
            ...base.messages[0],
            parts: [
              {
                type: 'file',
                url: '/api/v1/files/12345678-1234-1234-1234-123456789abc',
              },
            ],
          },
        ],
      }).success,
    ).toBe(true);
  });

  it('requires an explicit processing consent for a valid document id', () => {
    const rag = {
      ...base,
      ragDocumentId: '12345678-1234-4234-8234-123456789abc',
    };
    expect(streamSchema.safeParse(rag).success).toBe(false);
    expect(
      streamSchema.safeParse({ ...rag, acceptProcessing: true }).success,
    ).toBe(true);
    expect(
      streamSchema.safeParse({ ...rag, acceptProcessing: false }).success,
    ).toBe(false);
    expect(streamSchema.safeParse({ ...base, ragDocumentId: 'not-a-uuid' }).success).toBe(false);
    expect(streamSchema.safeParse(base).success).toBe(true);
  });

  it('defaults the document strategy to kg and accepts kg, vector, or hybrid', () => {
    const parsed = streamSchema.parse({ ...base, ragDocumentId: '12345678-1234-4234-8234-123456789abc', acceptProcessing: true });
    expect(parsed.ragStrategy).toBe('kg');
    expect(
      streamSchema.safeParse({
        ...base,
        ragDocumentId: '12345678-1234-4234-8234-123456789abc',
        acceptProcessing: true,
        ragStrategy: 'vector',
      }).success,
    ).toBe(true);
    expect(
      streamSchema.safeParse({
        ...base,
        ragDocumentId: '12345678-1234-4234-8234-123456789abc',
        acceptProcessing: true,
        ragStrategy: 'hybrid',
      }).success,
    ).toBe(true);
    expect(
      streamSchema.safeParse({
        ...base,
        ragDocumentId: '12345678-1234-4234-8234-123456789abc',
        acceptProcessing: true,
        ragStrategy: 'unsupported',
      }).success,
    ).toBe(false);
  });

  it('accepts bounded multiple document IDs and rejects duplicates or ambiguous selections', () => {
    const first = '12345678-1234-4234-8234-123456789abc';
    const second = '22345678-1234-4234-8234-123456789abc';
    expect(streamSchema.safeParse({ ...base, ragDocumentIds: [first, second], acceptProcessing: true }).success).toBe(true);
    expect(streamSchema.safeParse({ ...base, ragDocumentIds: [first, first], acceptProcessing: true }).success).toBe(false);
    expect(streamSchema.safeParse({ ...base, ragDocumentId: first, ragDocumentIds: [second], acceptProcessing: true }).success).toBe(false);
    expect(streamSchema.safeParse({ ...base, ragDocumentIds: [first] }).success).toBe(false);
    expect(streamSchema.safeParse({ ...base, ragDocumentIds: [first], acceptProcessing: true }).success).toBe(true);
    expect(streamSchema.safeParse({ ...base, ragDocumentIds: Array.from({ length: 5 }, (_, index) => `${index + 1}2345678-1234-4234-8234-123456789abc`), acceptProcessing: true }).success).toBe(true);
    expect(streamSchema.safeParse({ ...base, ragDocumentIds: Array.from({ length: 6 }, (_, index) => `${index + 1}2345678-1234-4234-8234-123456789abc`), acceptProcessing: true }).success).toBe(false);
    expect(streamSchema.safeParse({ ...base, ragDocumentIds: Array.from({ length: 9 }, (_, index) => `${index}2345678-1234-4234-8234-123456789abc`), acceptProcessing: true }).success).toBe(false);
  });
});
