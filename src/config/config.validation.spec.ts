import { describe, expect, it } from 'vitest';
import { validateEnvironment } from './config.validation.js';

describe('validateEnvironment', () => {
  const required = {
    DATABASE_URL: 'postgres://localhost/kanggraph',
    AUTH_SECRET: 'a'.repeat(32),
    AI_API_KEY: 'test-key',
  };

  it('requires the existing credentials and defaults document RAG to disabled', () => {
    expect(() => validateEnvironment({ ...required, AI_API_KEY: undefined })).toThrow();
    expect(validateEnvironment(required)).toMatchObject({
      DATABASE_URL: required.DATABASE_URL,
      AUTH_SECRET: required.AUTH_SECRET,
      AI_API_KEY: required.AI_API_KEY,
      PORT: 3001,
      RAG_MAX_UPLOAD_BYTES: 25 * 1024 * 1024,
      RAG_MAX_PAGES: 200,
      RAG_MAX_CONCURRENT_JOBS: 2,
      RAG_INDEX_TIMEOUT_MS: 30 * 60 * 1000,
      RAG_DOCUMENT_TTL_HOURS: 24,
    });
    expect(validateEnvironment(required).RAG_API_URL).toBeUndefined();
    expect(validateEnvironment(required).RAG_SERVICE_TOKEN).toBeUndefined();
  });

  it('accepts explicit private worker and queue limits', () => {
    expect(
      validateEnvironment({
        ...required,
        RAG_API_URL: 'http://rag.internal',
        RAG_SERVICE_TOKEN: 'local-test-token',
        RAG_MAX_CONCURRENT_JOBS: '4',
        RAG_MAX_PAGES: '80',
      }),
    ).toMatchObject({
      RAG_API_URL: 'http://rag.internal',
      RAG_SERVICE_TOKEN: 'local-test-token',
      RAG_MAX_CONCURRENT_JOBS: 4,
      RAG_MAX_PAGES: 80,
    });
  });

  it('treats empty RAG settings as unconfigured and rejects unsafe limits', () => {
    expect(
      validateEnvironment({ ...required, RAG_API_URL: '', RAG_SERVICE_TOKEN: '' }),
    ).toMatchObject({ RAG_API_URL: undefined, RAG_SERVICE_TOKEN: undefined });
    expect(() =>
      validateEnvironment({ ...required, RAG_MAX_UPLOAD_BYTES: 30 * 1024 * 1024 }),
    ).toThrow();
    expect(() => validateEnvironment({ ...required, RAG_MAX_CONCURRENT_JOBS: 0 })).toThrow();
  });
});
