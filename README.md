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

Set `GEMINI` to a Google Gemini API key and `AUTH_SECRET` to a random secret of at least 32 bytes in `.env`. Never expose the Gemini key to the browser.

Schema changes are managed by Drizzle migrations in `drizzle/`; do not enable automatic schema synchronization in production. API listens on `PORT` (default 3001). Upload bytes are stored locally under `uploads/` (keep this directory persistent and private in production). Required settings are `DATABASE_URL`, `PORT`, `AUTH_SECRET` (at least 32 characters), and `GEMINI`; the Gemini key is only used by the backend.

## Fly.io deployment

Every push to `main` deploys `kanggraph-be` to `iad` using `.github/workflows/deploy.yml`. One-time setup: create the Fly app `kanggraph-be` in `iad`, create and attach a 1GB volume named `data` mounted at `/data`, and add a GitHub Actions secret named `FLY_API_TOKEN`. Set Fly secrets for `DATABASE_URL` (the Neon pooled Postgres connection string), `AUTH_SECRET`, and `GEMINI`, for example with `fly secrets set DATABASE_URL='...' AUTH_SECRET='...' GEMINI='...' -a kanggraph-be`. Neon is Postgres, not file storage; the current starter code does not yet query a database. Uploads are deferred; the configured volume is not yet used by an upload API. Fly app-name availability is unverified.
