ALTER TABLE "rag_documents" ADD COLUMN "ready_strategies" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
UPDATE "rag_documents" SET "ready_strategies" = '["kg"]'::jsonb WHERE "status" = 'ready';
