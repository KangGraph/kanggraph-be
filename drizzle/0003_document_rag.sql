CREATE TABLE "rag_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"content_sha256" text NOT NULL,
	"fingerprint" text NOT NULL,
	"object_prefix" text NOT NULL,
	"status" text NOT NULL,
	"stage" text NOT NULL,
	"page" integer,
	"total_pages" integer,
	"error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"idempotency_key" text,
	"expires_at" timestamp with time zone NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"cleanup_after" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rag_documents_status_check" CHECK ("rag_documents"."status" IN ('uploading','queued','indexing','ready','failed','deleting')),
	CONSTRAINT "rag_documents_page_check" CHECK (("rag_documents"."page" IS NULL OR "rag_documents"."page" > 0) AND ("rag_documents"."total_pages" IS NULL OR "rag_documents"."total_pages" > 0)),
	CONSTRAINT "rag_documents_attempts_check" CHECK ("rag_documents"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "rag_documents" ADD CONSTRAINT "rag_documents_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "rag_documents_object_prefix_unique" ON "rag_documents" USING btree ("object_prefix");
--> statement-breakpoint
CREATE UNIQUE INDEX "rag_documents_active_content_unique" ON "rag_documents" USING btree ("user_id","content_sha256","fingerprint") WHERE "rag_documents"."status" IN ('uploading','queued','indexing','ready');
--> statement-breakpoint
CREATE UNIQUE INDEX "rag_documents_active_idempotency_unique" ON "rag_documents" USING btree ("user_id","idempotency_key") WHERE "rag_documents"."idempotency_key" IS NOT NULL AND "rag_documents"."status" IN ('uploading','queued','indexing','ready');
--> statement-breakpoint
CREATE INDEX "rag_documents_queue_idx" ON "rag_documents" USING btree ("status","available_at","created_at");
--> statement-breakpoint
CREATE INDEX "rag_documents_expiry_idx" ON "rag_documents" USING btree ("expires_at","status");
--> statement-breakpoint
CREATE INDEX "rag_documents_lease_idx" ON "rag_documents" USING btree ("status","lease_expires_at");
