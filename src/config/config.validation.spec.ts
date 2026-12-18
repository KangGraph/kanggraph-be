import { describe, expect, it } from 'vitest';
import { validateEnvironment } from './config.validation.js';

describe('validateEnvironment', () => {
  const required = {
    DATABASE_URL: 'postgres://localhost/kanggraph',
    AUTH_SECRET: 'a'.repeat(32),
    AI_API_KEY: 'test-key',
  };

  it('requires the existing credentials and defaults document RAG to disabled', () => {
    expect(() =>
      validateEnvironment({ ...required, AI_API_KEY: undefined }),
    ).toThrow();
    expect(validateEnvironment(required)).toMatchObject({
      DATABASE_URL: required.DATABASE_URL,
      AUTH_SECRET: required.AUTH_SECRET,
      AI_API_KEY: required.AI_API_KEY,
      PORT: 3001,
      CHAT_RATE_LIMIT_MAX_REQUESTS: 10,
      CHAT_RATE_LIMIT_WINDOW_SECONDS: 60,
      RAG_ENABLED: false,
      RAG_PROVIDER_CAPS_ACKNOWLEDGED: false,
      RAG_MAX_UPLOAD_BYTES: 5 * 1024 * 1024,
      RAG_MAX_PAGES: 50,
      RAG_MAX_PAGES_PER_DAY: 100,
      RAG_MAX_ACTIVE_DOCUMENTS: 5,
      RAG_MAX_UPLOADS_PER_DAY: 10,
      RAG_RETENTION_HOURS: 24,
      RAG_INDEX_TIMEOUT_MS: 4 * 60 * 1000,
      RAG_ARTIFACT_SWEEP_ENABLED: false,
    });
    expect(validateEnvironment(required).RAG_API_URL).toBeUndefined();
    expect(validateEnvironment(required).RAG_SERVICE_TOKEN).toBeUndefined();
    expect(
      validateEnvironment({
        ...required,
        AWS_ENDPOINT_URL_S3: 'http://files:9000',
        AWS_ACCESS_KEY_ID: 'files-key',
        AWS_SECRET_ACCESS_KEY: 'files-secret',
        AWS_REGION: 'local-1',
      }).RAG_ENABLED,
    ).toBe(false);
  });

  it('accepts bounded document quotas and retention hours', () => {
    expect(
      validateEnvironment({
        ...required,
        RAG_MAX_ACTIVE_DOCUMENTS: '2',
        RAG_MAX_UPLOADS_PER_DAY: '3',
        RAG_MAX_PAGES_PER_DAY: '250',
        RAG_RETENTION_HOURS: '12',
      }),
    ).toMatchObject({
      RAG_MAX_ACTIVE_DOCUMENTS: 2,
      RAG_MAX_UPLOADS_PER_DAY: 3,
      RAG_MAX_PAGES_PER_DAY: 250,
      RAG_RETENTION_HOURS: 12,
    });
    expect(() =>
      validateEnvironment({ ...required, RAG_MAX_ACTIVE_DOCUMENTS: '21' }),
    ).toThrow();
    expect(() =>
      validateEnvironment({ ...required, RAG_MAX_UPLOADS_PER_DAY: '101' }),
    ).toThrow();
    expect(() =>
      validateEnvironment({ ...required, RAG_MAX_PAGES_PER_DAY: '0' }),
    ).toThrow();
    expect(() =>
      validateEnvironment({ ...required, RAG_MAX_PAGES_PER_DAY: '5001' }),
    ).toThrow();
    expect(() =>
      validateEnvironment({ ...required, RAG_RETENTION_HOURS: '169' }),
    ).toThrow();
  });

  it('accepts a private worker and bounded RAG limits', () => {
    expect(
      validateEnvironment({
        ...required,
        RAG_ENABLED: 'true',
        RAG_API_URL: 'http://rag.internal',
        RAG_SERVICE_TOKEN: 'local-test-token',
        RAG_MAX_PAGES: '50',
      }),
    ).toMatchObject({
      RAG_ENABLED: true,
      RAG_API_URL: 'http://rag.internal',
      RAG_SERVICE_TOKEN: 'local-test-token',
      RAG_MAX_PAGES: 50,
    });
    expect(
      validateEnvironment({
        ...required,
        RAG_MAX_PAGES: '10',
        RAG_MAX_PAGES_PER_DAY: '100',
      }),
    ).toMatchObject({ RAG_MAX_PAGES: 10, RAG_MAX_PAGES_PER_DAY: 100 });
  });

  it('accepts bounded configurable chat rate limits and rejects invalid values', () => {
    expect(
      validateEnvironment({
        ...required,
        CHAT_RATE_LIMIT_MAX_REQUESTS: '3',
        CHAT_RATE_LIMIT_WINDOW_SECONDS: '15',
      }),
    ).toMatchObject({
      CHAT_RATE_LIMIT_MAX_REQUESTS: 3,
      CHAT_RATE_LIMIT_WINDOW_SECONDS: 15,
    });
    for (const invalid of [
      { CHAT_RATE_LIMIT_MAX_REQUESTS: '0' },
      { CHAT_RATE_LIMIT_MAX_REQUESTS: '1001' },
      { CHAT_RATE_LIMIT_WINDOW_SECONDS: '0' },
      { CHAT_RATE_LIMIT_WINDOW_SECONDS: '3601' },
    ]) {
      expect(() => validateEnvironment({ ...required, ...invalid })).toThrow();
    }
  });

  it('fails closed when production RAG is enabled without provider-cap acknowledgement, dedicated cleanup/storage and 24h expiry', () => {
    const production = { ...required, NODE_ENV: 'production' };
    expect(validateEnvironment(production)).toMatchObject({
      RAG_ENABLED: false,
      RAG_PROVIDER_CAPS_ACKNOWLEDGED: false,
    });

    const dedicatedStorage = {
      RAG_ARTIFACT_SWEEP_ENABLED: 'true',
      RAG_ARTIFACT_S3_ENDPOINT_URL: 'https://artifacts.example.test',
      RAG_ARTIFACT_S3_BUCKET: 'private-worker-artifacts',
      RAG_ARTIFACT_S3_ACCESS_KEY_ID: 'synthetic-key',
      RAG_ARTIFACT_S3_SECRET_ACCESS_KEY: 'synthetic-secret',
      RAG_ARTIFACT_S3_REGION: 'sgp1',
    };
    const enabled = {
      ...production,
      RAG_ENABLED: 'true',
      RAG_API_URL: 'http://rag.internal',
      RAG_SERVICE_TOKEN: 'synthetic-token',
      RAG_PROVIDER_CAPS_ACKNOWLEDGED: 'true',
      RAG_RETENTION_HOURS: '24',
      ...dedicatedStorage,
    };
    expect(validateEnvironment(enabled)).toMatchObject({
      RAG_ENABLED: true,
      RAG_PROVIDER_CAPS_ACKNOWLEDGED: true,
      RAG_ARTIFACT_SWEEP_ENABLED: true,
      RAG_RETENTION_HOURS: 24,
    });

    expect(() => validateEnvironment({ ...enabled, RAG_PROVIDER_CAPS_ACKNOWLEDGED: 'false' })).toThrow();
    expect(() => validateEnvironment({ ...enabled, RAG_ARTIFACT_SWEEP_ENABLED: 'false' })).toThrow();
    expect(() => validateEnvironment({ ...enabled, RAG_RETENTION_HOURS: '25' })).toThrow();
    expect(() => validateEnvironment({ ...enabled, RAG_ARTIFACT_S3_BUCKET: 'kanggraph-files' })).toThrow();
    expect(() => validateEnvironment({ ...enabled, RAG_ARTIFACT_S3_BUCKET: undefined })).toThrow();
  });

  it('requires isolated explicit artifact storage before enabling cleanup', () => {
    expect(() => validateEnvironment({ ...required, RAG_ARTIFACT_SWEEP_ENABLED: 'true' })).toThrow();
    const isolated = {
      ...required,
      RAG_ARTIFACT_SWEEP_ENABLED: 'true',
      RAG_ARTIFACT_S3_ENDPOINT_URL: 'http://127.0.0.1:9000',
      RAG_ARTIFACT_S3_BUCKET: 'private-worker-artifacts',
      RAG_ARTIFACT_S3_ACCESS_KEY_ID: 'synthetic-key',
      RAG_ARTIFACT_S3_SECRET_ACCESS_KEY: 'synthetic-secret',
      RAG_ARTIFACT_S3_REGION: 'local-1',
    };
    expect(validateEnvironment(isolated)).toMatchObject({ RAG_ARTIFACT_SWEEP_ENABLED: true });
    expect(() => validateEnvironment({ ...isolated, RAG_ARTIFACT_S3_BUCKET: 'kanggraph-files' })).toThrow();
    expect(() => validateEnvironment({ ...isolated, NODE_ENV: 'production' })).toThrow();
  });

  it('treats empty RAG settings as unconfigured and rejects unsafe limits', () => {
    expect(
      validateEnvironment({
        ...required,
        RAG_API_URL: '',
        RAG_SERVICE_TOKEN: '',
      }),
    ).toMatchObject({ RAG_API_URL: undefined, RAG_SERVICE_TOKEN: undefined });
    expect(() =>
      validateEnvironment({
        ...required,
        RAG_MAX_UPLOAD_BYTES: 30 * 1024 * 1024,
      }),
    ).toThrow();
    expect(() =>
      validateEnvironment({ ...required, RAG_MAX_PAGES: 51 }),
    ).toThrow();
    expect(() =>
      validateEnvironment({ ...required, RAG_ENABLED: 'yes' }),
    ).toThrow();
  });
});
