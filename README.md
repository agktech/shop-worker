# Shop Worker — Phase 1 (MVP)

Gmail in, summary out, by email. No payment, no WhatsApp, no n8n in Phase 1.

## What it is

A shop signs up with Google, connects Gmail (read-only) and pastes a free
Gemini key. Our server reads new order emails, asks Gemini to write a short
summary, saves it, adds the orders to the order book, and emails the summary
to the shop. The owner watches everything on `/admin` and can block any
customer at once. The code stays on our server — the customer never gets it.

## Layout

- `server/` — Node.js API (no framework; one dependency: `pg`).
  - `src/index.js` — entrypoint, worker sweep every minute.
  - `src/db.js` — Postgres pool + migrations + plan seeds.
  - `src/routes.js` — all API routes (auth, dashboard, orders, admin).
  - `src/google.js` — Google OAuth sign-in + Gmail token refresh.
  - `src/gmail.js` — Gmail API: list, read, send as the customer.
  - `src/gemini.js` — Gemini `gemini-3-flash-preview` (thinking off; retries once if cut off).
  - `src/extract.js` — bulk-mail filter + summary prompt + JSON parse.
  - `src/limits.js` — Trial 20/7 days, Regular 100/month, Plus 200/month.
  - `src/worker.js` — one summary run + due sweep + Gmail reminders.
  - `test/` — `npm test` (12 tests: limits + extraction).
- `db/schema.sql` — the 6 tables: plans, customers, summaries, tokens, orders, blocked.
- `web/` — static frontend for Cloudflare Pages: `index.html` (customer
  dashboard), `admin.html` (owner dashboard), `pricing.html`, `config.js`
  (API base URL), `app.js` (shared fetch helpers).
- `deploy/` — CasaOS `docker-compose.yml` (api + postgres:17), `start.sh`,
  `ORACLE_DEPLOY.md`, `make-zip.sh`.

## Run locally (needs a Postgres to do anything real)

```bash
cd server && npm install && npm test
# then set env (see below) and: npm start   # listens on :8788
```

Env vars (never commit a real value): `DATABASE_URL`, `GOOGLE_CLIENT_ID`,
`GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, `SESSION_SECRET`,
`ENCRYPTION_KEY`, `OWNER_EMAILS`, `CORS_ORIGIN`, `API_PUBLIC_URL`,
optional `GEMINI_FALLBACK_KEY`, `PORT` (default 8788).

## Deploy

1. **Google OAuth web client** — needs Asif's Google sign-in (see
   `deploy/ORACLE_DEPLOY.md`). Testing, 100 users, `gmail.readonly` scope.
2. **Oracle server** — CasaOS Custom Install from `deploy/` (see
   `deploy/ORACLE_DEPLOY.md`). Zip: `sh deploy/make-zip.sh`.
3. **Frontend** — Cloudflare Pages: `cf-pages-deploy web --project shop-worker`.

## What is tested

- 12 unit tests pass (limits + extraction).
- Schema runs clean against pg-mem: plans seed, order dedup (same order
  twice = one row), block flow.
- Gemini prompt tested live with real order emails: `gemini-3-flash-preview`
  returns complete JSON (thinking off, 548 tokens). Note: with thinking on
  and a 2048-token cap the answer is cut off (MAX_TOKENS) — that is why
  `gemini.js` switches thinking off and retries once.
- API boots and answers `/api/health` with `db:false` when the database is
  down; `/api/auth/google` redirects to Google with the right scopes.

## Not done in Phase 1 (blocked, needs Asif)

- **Google OAuth web client** — needs his Google sign-in in Cloud Console.
- **Postgres on Oracle + API install** — no SSH from this VM (key-only, keys
  on his PC); install goes through CasaOS via a browser task with him.
- **Live test with his Gmail** — needs the two items above first.
- Payment, WhatsApp, n8n — Phase 4, not Phase 1.
