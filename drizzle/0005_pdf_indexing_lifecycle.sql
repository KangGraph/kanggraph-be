ALTER TABLE "rag_documents" ADD COLUMN "processed_pages" integer;--> statement-breakpoint
CREATE INDEX "rag_documents_owner_active_idx" ON "rag_documents" USING btree ("managed_by","user_id","status","expires_at");--> statement-breakpoint
CREATE INDEX "rag_documents_owner_created_idx" ON "rag_documents" USING btree ("managed_by","user_id","created_at");--> statement-breakpoint
ALTER TABLE "rag_documents" ADD CONSTRAINT "rag_documents_processed_pages_check" CHECK ("rag_documents"."processed_pages" IS NULL OR "rag_documents"."processed_pages" >= 0);