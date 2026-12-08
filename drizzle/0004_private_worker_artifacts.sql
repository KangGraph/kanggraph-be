ALTER TABLE "rag_documents" DROP CONSTRAINT "rag_documents_status_check";--> statement-breakpoint
DROP INDEX "rag_documents_object_prefix_unique";--> statement-breakpoint
DROP INDEX "rag_documents_active_content_unique";--> statement-breakpoint
ALTER TABLE "rag_documents" ADD COLUMN "managed_by" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
CREATE INDEX "rag_documents_managed_content_idx" ON "rag_documents" USING btree ("managed_by","user_id","content_sha256");--> statement-breakpoint
CREATE UNIQUE INDEX "rag_documents_object_prefix_unique" ON "rag_documents" USING btree ("object_prefix") WHERE "rag_documents"."managed_by" = 'legacy';--> statement-breakpoint
CREATE UNIQUE INDEX "rag_documents_active_content_unique" ON "rag_documents" USING btree ("user_id","content_sha256","fingerprint") WHERE "rag_documents"."managed_by" = 'legacy' AND "rag_documents"."status" IN ('uploading','queued','indexing','ready');--> statement-breakpoint
ALTER TABLE "rag_documents" ADD CONSTRAINT "rag_documents_managed_by_check" CHECK ("rag_documents"."managed_by" IN ('legacy','private_worker'));--> statement-breakpoint
ALTER TABLE "rag_documents" ADD CONSTRAINT "rag_documents_status_check" CHECK ("rag_documents"."status" IN ('uploading','queued','indexing','ready','failed','deleting','expired'));