import { S3Client } from '@aws-sdk/client-s3';
import type { ConfigService } from '@nestjs/config';

export const RAG_S3_CLIENT = Symbol('RAG_S3_CLIENT');

export type RagStorageConfig = {
  bucket: string;
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
};

export function readRagStorageConfig(
  config: ConfigService,
): RagStorageConfig | undefined {
  const bucket = config.get<string>('RAG_S3_BUCKET');
  const endpoint = config.get<string>('RAG_S3_ENDPOINT_URL');
  const region = config.get<string>('RAG_S3_REGION');
  const accessKeyId = config.get<string>('RAG_S3_ACCESS_KEY_ID');
  const secretAccessKey = config.get<string>('RAG_S3_SECRET_ACCESS_KEY');

  if (
    !bucket ||
    bucket === 'kanggraph-files' ||
    !endpoint ||
    !region ||
    !accessKeyId ||
    !secretAccessKey
  ) {
    return undefined;
  }

  try {
    const url = new URL(endpoint);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (process.env.NODE_ENV === 'production' && url.protocol !== 'https:')
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  return { bucket, endpoint, region, accessKeyId, secretAccessKey };
}

export function createRagS3Client(config: ConfigService) {
  const storage = readRagStorageConfig(config);
  if (!storage) return undefined;

  return new S3Client({
    endpoint: storage.endpoint,
    region: storage.region,
    credentials: {
      accessKeyId: storage.accessKeyId,
      secretAccessKey: storage.secretAccessKey,
    },
    forcePathStyle: true,
  });
}
