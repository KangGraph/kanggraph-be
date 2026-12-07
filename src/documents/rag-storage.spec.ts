import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRagS3Client, readRagStorageConfig } from './rag-storage.js';

const dedicated = {
  RAG_S3_BUCKET: 'kanggraph-rag-local',
  RAG_S3_ENDPOINT_URL: 'https://rag-storage.test',
  RAG_S3_REGION: 'rag-region-1',
  RAG_S3_ACCESS_KEY_ID: 'rag-access-key',
  RAG_S3_SECRET_ACCESS_KEY: 'rag-secret-key',
  AWS_ENDPOINT_URL_S3: 'https://files-storage.test',
  AWS_REGION: 'files-region-1',
  AWS_ACCESS_KEY_ID: 'files-access-key',
  AWS_SECRET_ACCESS_KEY: 'files-secret-key',
};

function config(values: Record<string, string | undefined>) {
  return { get: (key: string) => values[key] } as unknown as ConfigService;
}

afterEach(() => vi.unstubAllEnvs());

describe('RAG storage configuration', () => {
  it('uses only dedicated settings and refuses the normal Files bucket', async () => {
    const dedicatedConfig = config(dedicated);
    expect(readRagStorageConfig(dedicatedConfig)).toMatchObject({
      bucket: 'kanggraph-rag-local',
      endpoint: 'https://rag-storage.test',
      region: 'rag-region-1',
      accessKeyId: 'rag-access-key',
      secretAccessKey: 'rag-secret-key',
    });

    const client = createRagS3Client(dedicatedConfig);
    expect(client).toBeDefined();
    expect(await client?.config.region()).toBe('rag-region-1');
    expect(await client?.config.credentials()).toMatchObject({
      accessKeyId: 'rag-access-key',
      secretAccessKey: 'rag-secret-key',
    });
    client?.destroy();

    expect(
      readRagStorageConfig(
        config({ ...dedicated, RAG_S3_BUCKET: 'kanggraph-files' }),
      ),
    ).toBeUndefined();
  });

  it('allows local HTTP storage but requires HTTPS in production', () => {
    vi.stubEnv('NODE_ENV', 'test');
    expect(
      readRagStorageConfig(
        config({ ...dedicated, RAG_S3_ENDPOINT_URL: 'http://127.0.0.1:9000' }),
      ),
    ).toBeDefined();

    vi.stubEnv('NODE_ENV', 'production');
    expect(
      readRagStorageConfig(
        config({ ...dedicated, RAG_S3_ENDPOINT_URL: 'http://127.0.0.1:9000' }),
      ),
    ).toBeUndefined();
  });

  it('does not fall back to normal AWS credentials when dedicated settings are missing', () => {
    const values = {
      AWS_ENDPOINT_URL_S3: 'https://files-storage.test',
      AWS_REGION: 'files-region-1',
      AWS_ACCESS_KEY_ID: 'files-access-key',
      AWS_SECRET_ACCESS_KEY: 'files-secret-key',
    };

    expect(readRagStorageConfig(config(values))).toBeUndefined();
    expect(createRagS3Client(config(values))).toBeUndefined();
  });
});
