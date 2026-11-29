import { describe, expect, it } from 'vitest';
import { validateEnvironment } from './config.validation.js';

describe('validateEnvironment', () => {
  const required = {
    DATABASE_URL: 'postgres://localhost/kanggraph',
    AUTH_SECRET: 'a'.repeat(32),
  };

  it('requires AI_API_KEY and accepts it alongside the existing required settings', () => {
    expect(() => validateEnvironment(required)).toThrow();
    expect(
      validateEnvironment({ ...required, AI_API_KEY: 'test-key' }),
    ).toMatchObject({
      DATABASE_URL: required.DATABASE_URL,
      AUTH_SECRET: required.AUTH_SECRET,
      AI_API_KEY: 'test-key',
      PORT: 3001,
    });
  });
});
