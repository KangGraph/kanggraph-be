import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FILES_BUCKET } from '../files/files.service.js';

const ownerPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;
const maximumPagesPerSweep = 10;
const maximumKeysPerPage = 1000;
const storageRequestTimeoutMs = 10_000;

export class RagArtifactStorageError extends Error {}

@Injectable()
export class RagWorkerArtifactsService implements OnModuleDestroy {
  private readonly enabled: boolean;
  private readonly bucket: string;
  private readonly client?: S3Client;

  constructor(config: ConfigService) {
    this.enabled = config.get<boolean>('RAG_ARTIFACT_SWEEP_ENABLED') === true;
    this.bucket = config.get<string>('RAG_ARTIFACT_S3_BUCKET') ?? '';
    if (!this.enabled) return;

    const endpoint = config.get<string>('RAG_ARTIFACT_S3_ENDPOINT_URL') ?? '';
    const accessKeyId = config.get<string>('RAG_ARTIFACT_S3_ACCESS_KEY_ID') ?? '';
    const secretAccessKey = config.get<string>('RAG_ARTIFACT_S3_SECRET_ACCESS_KEY') ?? '';
    const region = config.get<string>('RAG_ARTIFACT_S3_REGION') ?? '';
    let parsed: URL;
    try {
      parsed = new URL(endpoint);
    } catch {
      throw new RagArtifactStorageError('Worker artifact storage is not configured');
    }
    const localEndpoint = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    if (
      !this.bucket ||
      this.bucket === FILES_BUCKET ||
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(this.bucket) ||
      !['http:', 'https:'].includes(parsed.protocol) ||
      (parsed.protocol === 'http:' && (!localEndpoint || process.env.NODE_ENV === 'production')) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      !accessKeyId ||
      !secretAccessKey ||
      !region
    ) {
      throw new RagArtifactStorageError('Worker artifact storage is not configured');
    }
    try {
      this.client = new S3Client({
        endpoint,
        region,
        forcePathStyle: true,
        maxAttempts: 1,
        credentials: { accessKeyId, secretAccessKey },
      });
    } catch {
      throw new RagArtifactStorageError('Worker artifact storage is not configured');
    }
  }

  onModuleDestroy() {
    this.client?.destroy();
  }

  isEnabled() {
    return this.enabled;
  }

  async deleteExpiredPrefix(ownerId: string, sha256: string): Promise<boolean> {
    if (!this.enabled || !this.client || !ownerPattern.test(ownerId) || !sha256Pattern.test(sha256)) {
      throw new RagArtifactStorageError('Worker artifact prefix is invalid');
    }
    const prefix = `docs/${ownerId}/${sha256}/`;
    let continuationToken: string | undefined;
    for (let page = 0; page < maximumPagesPerSweep; page += 1) {
      let response;
      try {
        response = await this.client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            MaxKeys: maximumKeysPerPage,
            ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
          }),
          { abortSignal: AbortSignal.timeout(storageRequestTimeoutMs) },
        );
      } catch {
        throw new RagArtifactStorageError('Worker artifacts could not be listed');
      }
      const keys = (response.Contents ?? []).map(({ Key }) => Key);
      if (keys.some((key) => !key || !isSafeListedKey(prefix, key))) {
        throw new RagArtifactStorageError('Worker artifact listing was invalid');
      }
      if (keys.length > 0) {
        try {
          const deleted = await this.client.send(
            new DeleteObjectsCommand({
              Bucket: this.bucket,
              Delete: { Objects: keys.map((Key) => ({ Key: Key! })), Quiet: true },
            }),
            { abortSignal: AbortSignal.timeout(storageRequestTimeoutMs) },
          );
          if (deleted.Errors?.length) {
            throw new RagArtifactStorageError('Worker artifacts could not be deleted');
          }
        } catch {
          throw new RagArtifactStorageError('Worker artifacts could not be deleted');
        }
      }
      if (!response.IsTruncated) return true;
      if (!response.NextContinuationToken) {
        throw new RagArtifactStorageError('Worker artifact listing was invalid');
      }
      continuationToken = response.NextContinuationToken;
    }
    return false;
  }
}

function isSafeListedKey(prefix: string, key: string) {
  const hasControlCharacter = key.split('').some((character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
  if (!key.startsWith(prefix) || key.includes('\\') || hasControlCharacter) {
    return false;
  }
  const suffix = key.slice(prefix.length);
  return suffix.length > 0 && suffix.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}
