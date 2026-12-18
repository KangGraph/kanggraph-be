import { z } from 'zod';
import { FILES_BUCKET } from '../files/files.service.js';
import {
  RAG_DEFAULT_MAX_PAGES,
  RAG_DEFAULT_MAX_PAGES_PER_DAY,
  RAG_MAX_PAGES_CEILING,
  RAG_MAX_PAGES_PER_DAY_CEILING,
  RAG_MAX_UPLOAD_BYTES_CEILING,
} from '../documents/rag-limits.js';

const optionalEnvironmentString = z.preprocess(
  (value) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  z.string().trim().min(1).optional(),
);

export function validateEnvironment(env: Record<string, unknown>) {
  return z
    .object({
      DATABASE_URL: z.string().min(1),
      PORT: z.coerce.number().int().positive().default(3001),
      AUTH_SECRET: z.string().min(32),
      AI_API_KEY: z.string().min(1),
      CHAT_RATE_LIMIT_MAX_REQUESTS: z.coerce
        .number()
        .int()
        .positive()
        .max(1000)
        .default(10),
      CHAT_RATE_LIMIT_WINDOW_SECONDS: z.coerce
        .number()
        .int()
        .min(1)
        .max(3600)
        .default(60),
      RAG_ENABLED: z
        .enum(['true', 'false'])
        .default('false')
        .transform((value) => value === 'true'),
      RAG_PROVIDER_CAPS_ACKNOWLEDGED: z
        .enum(['true', 'false'])
        .default('false')
        .transform((value) => value === 'true'),
      RAG_API_URL: optionalEnvironmentString,
      RAG_SERVICE_TOKEN: optionalEnvironmentString,
      RAG_MAX_UPLOAD_BYTES: z.coerce
        .number()
        .int()
        .positive()
        .max(RAG_MAX_UPLOAD_BYTES_CEILING)
        .default(RAG_MAX_UPLOAD_BYTES_CEILING),
      RAG_MAX_PAGES: z.coerce
        .number()
        .int()
        .positive()
        .max(RAG_MAX_PAGES_CEILING)
        .default(RAG_DEFAULT_MAX_PAGES),
      RAG_MAX_PAGES_PER_DAY: z.coerce
        .number()
        .int()
        .positive()
        .max(RAG_MAX_PAGES_PER_DAY_CEILING)
        .default(RAG_DEFAULT_MAX_PAGES_PER_DAY),
      RAG_MAX_ACTIVE_DOCUMENTS: z.coerce.number().int().positive().max(20).default(5),
      RAG_MAX_UPLOADS_PER_DAY: z.coerce.number().int().positive().max(100).default(10),
      RAG_RETENTION_HOURS: z.coerce.number().int().positive().max(168).default(24),
      RAG_INDEX_TIMEOUT_MS: z.coerce
        .number()
        .int()
        .min(1000)
        .max(2 * 60 * 60 * 1000)
        .default(4 * 60 * 1000),
      AWS_ENDPOINT_URL_S3: optionalEnvironmentString,
      AWS_ACCESS_KEY_ID: optionalEnvironmentString,
      AWS_SECRET_ACCESS_KEY: optionalEnvironmentString,
      AWS_REGION: optionalEnvironmentString,
      RAG_ARTIFACT_SWEEP_ENABLED: z
        .enum(['true', 'false'])
        .default('false')
        .transform((value) => value === 'true'),
      RAG_ARTIFACT_S3_ENDPOINT_URL: optionalEnvironmentString,
      RAG_ARTIFACT_S3_BUCKET: optionalEnvironmentString,
      RAG_ARTIFACT_S3_ACCESS_KEY_ID: optionalEnvironmentString,
      RAG_ARTIFACT_S3_SECRET_ACCESS_KEY: optionalEnvironmentString,
      RAG_ARTIFACT_S3_REGION: optionalEnvironmentString,
    })
    .superRefine((settings, context) => {
      if (env.NODE_ENV === 'production' && settings.RAG_ENABLED) {
        if (!settings.RAG_PROVIDER_CAPS_ACKNOWLEDGED) {
          context.addIssue({
            code: 'custom',
            path: ['RAG_PROVIDER_CAPS_ACKNOWLEDGED'],
            message: 'Production document RAG requires explicit acknowledgement of provider caps',
          });
        }
        if (!settings.RAG_ARTIFACT_SWEEP_ENABLED) {
          context.addIssue({
            code: 'custom',
            path: ['RAG_ARTIFACT_SWEEP_ENABLED'],
            message: 'Production document RAG requires dedicated worker artifact cleanup',
          });
        }
        if (settings.RAG_RETENTION_HOURS > 24) {
          context.addIssue({
            code: 'custom',
            path: ['RAG_RETENTION_HOURS'],
            message: 'Production document RAG requires expiry within 24 hours',
          });
        }
      }
      if (!settings.RAG_ARTIFACT_SWEEP_ENABLED) return;
      const required = [
        'RAG_ARTIFACT_S3_ENDPOINT_URL',
        'RAG_ARTIFACT_S3_BUCKET',
        'RAG_ARTIFACT_S3_ACCESS_KEY_ID',
        'RAG_ARTIFACT_S3_SECRET_ACCESS_KEY',
        'RAG_ARTIFACT_S3_REGION',
      ] as const;
      for (const key of required) {
        if (!settings[key]) {
          context.addIssue({ code: 'custom', path: [key], message: 'Required when artifact cleanup is enabled' });
        }
      }
      const bucket = settings.RAG_ARTIFACT_S3_BUCKET;
      if (bucket && (bucket === FILES_BUCKET || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket))) {
        context.addIssue({ code: 'custom', path: ['RAG_ARTIFACT_S3_BUCKET'], message: 'A dedicated artifact bucket is required' });
      }
      const endpoint = settings.RAG_ARTIFACT_S3_ENDPOINT_URL;
      if (endpoint) {
        try {
          const parsed = new URL(endpoint);
          const localEndpoint = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
          if (
            !['http:', 'https:'].includes(parsed.protocol) ||
            (parsed.protocol === 'http:' && (!localEndpoint || env.NODE_ENV === 'production')) ||
            parsed.username || parsed.password || parsed.search || parsed.hash
          ) {
            throw new Error('invalid endpoint');
          }
        } catch {
          context.addIssue({ code: 'custom', path: ['RAG_ARTIFACT_S3_ENDPOINT_URL'], message: 'Worker artifact endpoint is invalid' });
        }
      }
    })
    .parse(env);
}
