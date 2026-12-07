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
});
