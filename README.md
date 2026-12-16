# KangGraph API

Backend for the KangGraph chat application. Requires Node.js and pnpm as pinned in `package.json`.

## Local PostgreSQL

The compose project is isolated and publishes only host port 5433. It uses the dedicated `kanggraph_vercel_chatbot_pg` volume; it does not use the unrelated PostgreSQL service on port 5432.

```sh
[ -f .env ] || cp .env.example .env
pnpm install --frozen-lockfile
docker compose -p kanggraph-vercel-chatbot up -d postgres
pnpm exec drizzle-kit migrate
pnpm start:dev
```

Set `AI_API_KEY` to your Kiyara Router API key and `AUTH_SECRET` to a random secret of at least 32 bytes in `.env`. The backend uses Kiyara Router's OpenAI-compatible API at `https://kiyararouter.web.id/v1`, with `z-ai/glm-5.3-flash` (GLM 5.3 Flash) as the default model; never expose the API key to the browser.

## Document RAG

Document RAG is off unless `RAG_ENABLED=true`, a private `RAG_API_URL` and `RAG_SERVICE_TOKEN` are configured. The worker URL must use a private `.internal` host; loopback HTTP endpoints are accepted only outside production. `GET /api/v1/documents/config` is authenticated and reports the enabled state plus upload/page limits, active-document and daily-upload quotas, and retention hours.

`POST /api/v1/documents` accepts one PDF only with multipart string field `acceptProcessing=true`. It stores the PDF through the existing owner-scoped Files service, deduplicates active documents by owner and content hash, enforces race-safe active and daily upload quotas even after deletion, and returns the public document record while queuing durable bounded KG indexing in the background. `GET /api/v1/documents` lists the owner's active records with status, stage, processed/total pages, expiry, and safe error code; `DELETE /api/v1/documents/:id` returns 204 and removes the source PDF and worker artifact prefix. Chat RAG uses the existing `/api/v1/chats/:id/stream` route with `ragDocumentId` or `ragDocumentIds` and `acceptProcessing: true`; citations link to the owned PDF at its exact page. Asking never starts indexing and requires ready documents. The backend stores opaque, versioned worker indexes in the existing private `kanggraph-files` bucket under a backend-only key. Index objects are not accessible through the ordinary file route. Normal chat attachments and PDF handling are unchanged when RAG is not selected.

Defaults are 5 MiB per upload, 10 pages, 5 active documents, 10 uploads per day, 24-hour retention, and a 4-minute worker request timeout. The upload limit can be lowered with `RAG_MAX_UPLOAD_BYTES`; `RAG_MAX_PAGES` is capped at 10, quotas with `RAG_MAX_ACTIVE_DOCUMENTS` and `RAG_MAX_UPLOADS_PER_DAY`, retention with `RAG_RETENTION_HOURS`, and `RAG_INDEX_TIMEOUT_MS` controls the worker request deadline. The worker returns 429 with `worker_busy` when its single heavy request is busy and `provider_quota_exceeded` when its provider quota is exhausted; failed documents expose `provider_quota_exceeded` or `too_many_pages`. Indexing polls the authenticated worker progress endpoint while the request runs. Keep `RAG_ENABLED=false` until the authenticated private worker and existing private file storage have been verified with disposable data. For an integrated local smoke, point `DATABASE_URL` at a disposable Postgres database, use disposable normal Files storage, and run a fake RAG server implementing authenticated `/v1/config`, `/v1/index`, `/v1/index/progress`, and `/v1/answer` or `/v1/ask` as needed; then start the BE with `pnpm start:dev`. Use a synthetic PDF and a local-only worker token; do not point the smoke test at production services or data.

Schema changes are managed by Drizzle migrations in `drizzle/`; do not enable automatic schema synchronization in production. API listens on `PORT` (default 3001). Normal authenticated attachments remain stored in the private Neon Object Storage bucket declared in `neon.ts`, using only the normal Files `AWS_*` settings. RAG remains off unless explicitly enabled after verifying the authenticated private worker; it reuses the normal private Files bucket and `AWS_*` settings. Required application settings include `DATABASE_URL`, `AUTH_SECRET` (at least 32 characters), and `AI_API_KEY`. The Kiyara Router API key is only used by the backend.

## Fly.io deployment

Every push to `main` first applies Drizzle migrations to Neon, then deploys `kanggraph-be` in Singapore (`sin`) using `.github/workflows/deploy.yml`. The production Neon project is in `aws-ap-southeast-1` (Singapore). Add GitHub Actions secrets `FLY_API_TOKEN` and `NEON_MIGRATION_URL` before enabling deployment; `NEON_MIGRATION_URL` is Neon's direct (unpooled) connection string for migrations. Provision the Fly app in `sin` before deployment. Set Fly runtime secrets for `DATABASE_URL` (Neon's pooled connection string), `AUTH_SECRET`, `AI_API_KEY`, and normal attachment `AWS_*` settings from the linked Neon branch. RAG remains off unless explicitly enabled with the private worker URL/token; it reuses the normal `AWS_*` Files storage. Production CORS allows `https://kanggraph-fe.fly.dev`; local development defaults to `http://localhost:3000`.
