ALTER TABLE "chats" ADD COLUMN "document_chat" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
UPDATE "chats"
SET "document_chat" = true,
    "visibility" = 'private',
    "share_token" = NULL
WHERE EXISTS (
  SELECT 1 FROM "messages" m
  WHERE m."chat_id" = "chats"."id"
    AND CASE WHEN jsonb_typeof(m."parts") = 'array' THEN EXISTS (
      SELECT 1 FROM jsonb_array_elements(m."parts") AS part
      WHERE part->>'type' = 'source-url'
        AND (part->>'url' LIKE '/api/v1/documents/%/crop?%'
          OR part->>'url' LIKE '/api/v1/files/%#page=%')
    ) ELSE false END
);
