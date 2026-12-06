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

Schema changes are managed by Drizzle migrations in `drizzle/`; do not enable automatic schema synchronization in production. API listens on `PORT` (default 3001). Authenticated uploads are stored in the private Neon Object Storage bucket declared in `neon.ts`; the database stores each object's key. Required settings are `DATABASE_URL`, `PORT`, `AUTH_SECRET` (at least 32 characters), `AI_API_KEY`, and the four `AWS_*` variables. The Kiyara Router API key is only used by the backend. Neon Free includes 5 GB of Object Storage per project. To provision the bucket, link the Neon project and run `neon deploy --no-env-pull`; pull local storage credentials with `neon env pull --service object-storage --file .env`.

## Fly.io deployment

Every push to `main` first applies Drizzle migrations to Neon, then deploys `kanggraph-be` in Singapore (`sin`) using `.github/workflows/deploy.yml`. The production Neon project is in `aws-ap-southeast-1` (Singapore). Add GitHub Actions secrets `FLY_API_TOKEN` and `NEON_MIGRATION_URL` before enabling deployment; `NEON_MIGRATION_URL` is Neon's direct (unpooled) connection string for migrations. Provision the Fly app in `sin` before deployment. Set Fly runtime secrets for `DATABASE_URL` (Neon's pooled connection string), `AUTH_SECRET`, `AI_API_KEY`, and the `AWS_*` storage variables from the linked Neon branch. The app uses Drizzle with Neon through `DATABASE_URL` and stores authenticated uploads in Neon Object Storage. Production CORS allows `https://kanggraph-fe.fly.dev`; local development defaults to `http://localhost:3000`.
