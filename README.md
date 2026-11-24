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

Every push to `main` first applies Drizzle migrations to Neon, then deploys `kanggraph-be` to `iad` using `.github/workflows/deploy.yml`. Add GitHub Actions secrets `FLY_API_TOKEN` and `NEON_MIGRATION_URL` before enabling deployment; `NEON_MIGRATION_URL` is Neon’s direct (unpooled) connection string for migrations. Provision the Fly app and create a 1GB volume named `data` in `iad`, mounted at `/app/uploads`, before deployment. Fly volumes are local to an individual machine, so each machine that needs persistent uploads requires its own volume; provisioning is not performed by the workflow. Set Fly runtime secrets for `DATABASE_URL` (Neon’s pooled connection string), `AUTH_SECRET`, and `GEMINI`, e.g. `fly secrets set DATABASE_URL='...' AUTH_SECRET='...' GEMINI='...' -a kanggraph-be`. The app uses Drizzle with Neon through `DATABASE_URL`; authenticated upload routes store file bytes under `/app/uploads` on the mounted volume. Production CORS allows `https://kanggraph-fe.fly.dev`; local development defaults to `http://localhost:3000`.
