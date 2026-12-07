import { z } from 'zod';

const optionalEnvironmentString = z.preprocess(
  (value) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  z.string().trim().min(1).optional(),
);
const maximumUploadBytes = 5 * 1024 * 1024;

export function validateEnvironment(env: Record<string, unknown>) {
  return z
    .object({
      DATABASE_URL: z.string().min(1),
      PORT: z.coerce.number().int().positive().default(3001),
      AUTH_SECRET: z.string().min(32),
      AI_API_KEY: z.string().min(1),
      RAG_ENABLED: z
        .enum(['true', 'false'])
        .default('false')
        .transform((value) => value === 'true'),
      RAG_API_URL: optionalEnvironmentString,
      RAG_SERVICE_TOKEN: optionalEnvironmentString,
      RAG_S3_BUCKET: optionalEnvironmentString,
      RAG_S3_ENDPOINT_URL: optionalEnvironmentString,
      RAG_S3_REGION: optionalEnvironmentString,
      RAG_S3_ACCESS_KEY_ID: optionalEnvironmentString,
      RAG_S3_SECRET_ACCESS_KEY: optionalEnvironmentString,
      RAG_MAX_UPLOAD_BYTES: z.coerce
        .number()
        .int()
        .positive()
        .max(maximumUploadBytes)
        .default(5 * 1024 * 1024),
      RAG_MAX_PAGES: z.coerce.number().int().positive().max(5000).default(10),
      RAG_MAX_CONCURRENT_JOBS: z.coerce
        .number()
        .int()
        .positive()
        .max(64)
        .default(1),
      RAG_INDEX_TIMEOUT_MS: z.coerce
        .number()
        .int()
        .min(1000)
        .max(2 * 60 * 60 * 1000)
        .default(4 * 60 * 1000),
      RAG_DOCUMENT_TTL_HOURS: z.coerce
        .number()
        .positive()
        .max(8760)
        .default(24),
      AWS_ENDPOINT_URL_S3: optionalEnvironmentString,
      AWS_ACCESS_KEY_ID: optionalEnvironmentString,
      AWS_SECRET_ACCESS_KEY: optionalEnvironmentString,
      AWS_REGION: optionalEnvironmentString,
    })
    .parse(env);
}
