import { z } from 'zod';

export const documentIdSchema = z.uuid();

export const documentQuestionSchema = z.strictObject({
  question: z.string().trim().min(1).max(4000),
});

export type DocumentQuestion = z.infer<typeof documentQuestionSchema>;
export type DocumentStatus = {
  id: string;
  name: string;
  status: 'queued' | 'indexing' | 'ready' | 'failed';
  stage: string;
  page: number | null;
  totalPages: number | null;
  error: string | null;
  expiresAt: string;
};
