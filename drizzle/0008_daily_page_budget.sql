ALTER TABLE "rag_documents" ADD COLUMN "reserved_pages" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "rag_documents" ADD CONSTRAINT "rag_documents_reserved_pages_check" CHECK ("rag_documents"."reserved_pages" >= 0);
