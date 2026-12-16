import { z } from 'zod';
export const patchChatSchema = z.object({ title: z.string().trim().min(1).max(200).optional(), modelId: z.string().min(1).optional(), visibility: z.enum(['private','public']).optional() });
export const voteSchema = z.object({ messageId: z.uuid(), vote: z.enum(['up','down']) });
const messagePartSchema = z.object({ type: z.string().min(1).max(64) }).passthrough().superRefine((part, ctx) => {
  if (part.type !== 'file') return;
  if (typeof part.url !== 'string' || part.url.length > 512) { ctx.addIssue({ code: 'custom', message: 'Invalid file URL' }); return; }
  let pathname: string;
  try {
    const url = new URL(part.url, 'http://localhost');
    pathname = url.pathname;
    if (!['http://localhost', 'http://localhost:3001', 'http://127.0.0.1:3001'].includes(url.origin)) throw new Error('External URL');
  } catch { ctx.addIssue({ code: 'custom', message: 'File URL must reference a local upload' }); return; }
  if (!/^\/api\/v1\/files\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(pathname)) ctx.addIssue({ code: 'custom', message: 'File URL must reference a local upload' });
});
export const streamSchema = z.object({
  messages: z.array(z.object({ id: z.string().min(1).max(128), role: z.enum(['user','assistant']), parts: z.array(messagePartSchema).max(100) }).passthrough()).min(1).max(100),
  modelId: z.string().min(1).max(128),
  ragDocumentId: z.uuid().optional(),
  ragDocumentIds: z.array(z.uuid()).min(1).max(8).optional().superRefine((ids, context) => {
    if (ids && new Set(ids).size !== ids.length) {
      context.addIssue({ code: 'custom', message: 'Duplicate document identifiers' });
    }
  }),
  ragStrategy: z.enum(['kg', 'vector', 'hybrid']).optional().default('kg'),
  acceptProcessing: z.boolean().optional(),
}).refine(({ messages }) => messages.at(-1)?.role === 'user', 'Latest message must be from the user').refine(
  ({ ragDocumentId, ragDocumentIds }) => !(ragDocumentId && ragDocumentIds),
  'Choose one document selection field',
).refine(
  ({ ragDocumentId, ragDocumentIds, acceptProcessing }) =>
    (!ragDocumentId && !ragDocumentIds) || acceptProcessing === true,
  'Explicit consent is required to process this PDF',
);
