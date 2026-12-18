import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const sessions = pgTable('sessions', {
  tokenHash: text('token_hash').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const chats = pgTable('chats', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  title: text('title').notNull().default('New chat'),
  modelId: text('model_id').notNull(),
  visibility: text('visibility').notNull().default('private'),
  shareToken: text('share_token').unique(),
  documentChat: boolean('document_chat').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const messages = pgTable('messages', {
  id: uuid('id').defaultRandom().primaryKey(),
  chatId: uuid('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  role: text('role').notNull(),
  parts: jsonb('parts').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const votes = pgTable('votes', {
  id: uuid('id').defaultRandom().primaryKey(),
  chatId: uuid('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  messageId: uuid('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  value: integer('value').notNull(),
}, (table) => [uniqueIndex('votes_chat_message_user_unique').on(table.chatId, table.messageId, table.userId)]);

export const artifacts = pgTable('artifacts', {
  id: uuid('id').defaultRandom().primaryKey(),
  chatId: uuid('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  title: text('title').notNull(),
  content: text('content').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const artifactVersions = pgTable('artifact_versions', {
  id: uuid('id').defaultRandom().primaryKey(),
  artifactId: uuid('artifact_id').notNull().references(() => artifacts.id, { onDelete: 'cascade' }),
  content: text('content').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const chatRateLimits = pgTable('chat_rate_limits', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  windowStartedAt: timestamp('window_started_at', { withTimezone: true }).defaultNow().notNull(),
  requestCount: integer('request_count').notNull().default(0),
}, (table) => [
  check('chat_rate_limits_request_count_check', sql`${table.requestCount} >= 0`),
]);

export const files = pgTable('files', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  filename: text('filename').notNull(),
  mimeType: text('mime_type').notNull(),
  size: integer('size').notNull(),
  path: text('path').notNull(),
});

// Keep managed worker rows distinct from legacy RAG records and attachments.
const activeDocumentStatuses = "'uploading','queued','indexing','ready'";
export const ragDocuments = pgTable('rag_documents', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  name: text('name').notNull(),
  contentSha256: text('content_sha256').notNull(),
  fingerprint: text('fingerprint').notNull(),
  objectPrefix: text('object_prefix').notNull(),
  status: text('status').notNull(),
  stage: text('stage').notNull(),
  managedBy: text('managed_by').notNull().default('legacy'),
  page: integer('page'),
  totalPages: integer('total_pages'),
  processedPages: integer('processed_pages'),
  reservedPages: integer('reserved_pages').notNull().default(0),
  readyStrategies: jsonb('ready_strategies').$type<('kg' | 'vector')[]>().notNull().default(sql`'[]'::jsonb`),
  error: text('error'),
  attempts: integer('attempts').notNull().default(0),
  availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
  idempotencyKey: text('idempotency_key'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  leaseToken: uuid('lease_token'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  cleanupAfter: timestamp('cleanup_after', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check('rag_documents_status_check', sql`${table.status} IN ('uploading','queued','indexing','ready','failed','deleting','expired')`),
  check('rag_documents_managed_by_check', sql`${table.managedBy} IN ('legacy','private_worker')`),
  check('rag_documents_page_check', sql`(${table.page} IS NULL OR ${table.page} > 0) AND (${table.totalPages} IS NULL OR ${table.totalPages} > 0)`),
  check('rag_documents_processed_pages_check', sql`${table.processedPages} IS NULL OR ${table.processedPages} >= 0`),
  check('rag_documents_reserved_pages_check', sql`${table.reservedPages} >= 0`),
  check('rag_documents_attempts_check', sql`${table.attempts} >= 0`),
  index('rag_documents_managed_content_idx').on(table.managedBy, table.userId, table.contentSha256),
  index('rag_documents_owner_active_idx').on(table.managedBy, table.userId, table.status, table.expiresAt),
  index('rag_documents_owner_created_idx').on(table.managedBy, table.userId, table.createdAt),
  uniqueIndex('rag_documents_object_prefix_unique')
    .on(table.objectPrefix)
    .where(sql`${table.managedBy} = 'legacy'`),
  uniqueIndex('rag_documents_active_content_unique')
    .on(table.userId, table.contentSha256, table.fingerprint)
    .where(sql`${table.managedBy} = 'legacy' AND ${table.status} IN (${sql.raw(activeDocumentStatuses)})`),
  uniqueIndex('rag_documents_active_idempotency_unique')
    .on(table.userId, table.idempotencyKey)
    .where(sql`${table.idempotencyKey} IS NOT NULL AND ${table.status} IN (${sql.raw(activeDocumentStatuses)})`),
  index('rag_documents_queue_idx').on(table.status, table.availableAt, table.createdAt),
  index('rag_documents_expiry_idx').on(table.expiresAt, table.status),
  index('rag_documents_lease_idx').on(table.status, table.leaseExpiresAt),
]);
