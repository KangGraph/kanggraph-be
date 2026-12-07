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

Document RAG is off unless `RAG_ENABLED=true`, a private `RAG_API_URL` and `RAG_SERVICE_TOKEN` are configured, and all five dedicated `RAG_S3_*` settings are present. RAG uses its own bucket, endpoint, region, and credentials; it never falls back to the normal attachment `AWS_*` settings or `kanggraph-files`. The worker URL must use a private `.internal` host, and the dedicated storage endpoint must use HTTPS in production; loopback HTTP endpoints are accepted only outside production. `GET /api/v1/documents/config` is authenticated and reports only the effective enabled state and upload/page/retention limits.

`POST /api/v1/documents` accepts a PDF only with multipart string field `acceptProcessing=true` and returns an owner-scoped queued status. Poll `GET /api/v1/documents/:id` until it is ready, then ask with `POST /api/v1/documents/:id/questions`; crop citations use the owner-checked `GET /api/v1/documents/:id/citations/:chunkId/crop` endpoint. When the worker has no reliable bounding box, it may return a full-page image; the BE never fabricates crop coordinates. An optional `Idempotency-Key` makes repeated uploads return the active document for that key; identical owner/PDF/parser versions also deduplicate. Queue leases, concurrency, progress, retries, and expiry are stored in Postgres so multiple API instances share one global concurrency limit. The app TTL starts at upload; a separate expiry sweep runs every 15 minutes and removes objects by exact private prefix, retrying failures while retaining rows until deletion succeeds. Backlog or retries can delay deletion, so 24 hours is not an exact deletion-time guarantee.

Defaults are 5 MiB per upload, 10 pages, 1 global indexing job, a 4-minute BE indexing timeout, and 24-hour document retention. The upload limit can be lowered with `RAG_MAX_UPLOAD_BYTES`; page, concurrency, timeout, and retention settings are adjusted with `RAG_MAX_PAGES`, `RAG_MAX_CONCURRENT_JOBS`, `RAG_INDEX_TIMEOUT_MS`, and `RAG_DOCUMENT_TTL_HOURS`. Uploads have a 5 MiB hard cap. Run `pnpm exec drizzle-kit migrate` only against a disposable/local database before smoke testing. For an integrated local smoke, point `DATABASE_URL` at a disposable Postgres database, use a private disposable S3-compatible bucket dedicated to RAG, and run a fake RAG server implementing `/v1/config`, `/v1/index`, `/v1/ask`, and `/v1/crop`; then start the BE with `pnpm start:dev`. Set `RAG_ENABLED=true`, point `RAG_API_URL` at the fake server's loopback URL, set a local-only worker token, and populate all `RAG_S3_*` variables with only the disposable RAG bucket's values; do not reuse `AWS_*` or `kanggraph-files`. Upload a synthetic PDF with `acceptProcessing=true`, poll through ready, ask a question, fetch a cited crop, then retry the same upload with the same idempotency key. Do not point the smoke test at production services or data.

Schema changes are managed by Drizzle migrations in `drizzle/`; do not enable automatic schema synchronization in production. API listens on `PORT` (default 3001). Normal authenticated attachments remain stored in the private Neon Object Storage bucket declared in `neon.ts`, using only the normal Files `AWS_*` settings. The RAG bucket must be separately provisioned and its scoped credentials supplied only through `RAG_S3_*`; never clone production data or share the Files bucket for RAG. Required application settings include `DATABASE_URL`, `AUTH_SECRET` (at least 32 characters), and `AI_API_KEY`. The Kiyara Router API key is only used by the backend.

## Fly.io deployment

Every push to `main` first applies Drizzle migrations to Neon, then deploys `kanggraph-be` in Singapore (`sin`) using `.github/workflows/deploy.yml`. The production Neon project is in `aws-ap-southeast-1` (Singapore). Add GitHub Actions secrets `FLY_API_TOKEN` and `NEON_MIGRATION_URL` before enabling deployment; `NEON_MIGRATION_URL` is Neon's direct (unpooled) connection string for migrations. Provision the Fly app in `sin` before deployment. Set Fly runtime secrets for `DATABASE_URL` (Neon's pooled connection string), `AUTH_SECRET`, `AI_API_KEY`, and normal attachment `AWS_*` settings from the linked Neon branch. RAG remains off unless separately provisioned and explicitly enabled with its own `RAG_S3_*` credentials and worker settings. Production CORS allows `https://kanggraph-fe.fly.dev`; local development defaults to `http://localhost:3000`.
