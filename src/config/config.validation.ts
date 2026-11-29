import { z } from 'zod';

export function validateEnvironment(env: Record<string, unknown>) {
  return z
    .object({
      DATABASE_URL: z.string().min(1),
      PORT: z.coerce.number().int().positive().default(3001),
      AUTH_SECRET: z.string().min(32),
      AI_API_KEY: z.string().min(1),
    })
    .parse(env);
}
