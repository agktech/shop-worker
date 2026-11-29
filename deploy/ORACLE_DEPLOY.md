# Shop Worker API on the Oracle server (CasaOS)

Runs the API on Asif's own Oracle Always Free server (89.168.66.145) instead
of a paid host. Free forever, no monthly bill. Two containers, one CasaOS
Custom Install (`deploy/docker-compose.yml`):

| Service | Image | Job |
|---|---|---|
| `postgres` | `postgres:17` | The database. Data in `/DATA/shop-worker/postgres`. No ports published — only the API container can reach it. |
| `api` | `node:20-slim` | The Shop Worker API (`node server/src/index.js`). Listens on 8788, only on `127.0.0.1` for checks. Installs its own production dependencies on first boot (`npm ci --omit=dev`), waits for Postgres, runs the migrations, then starts. Refuses to start without `DATABASE_URL`. |

The API **must** be HTTPS: the session cookie is `Secure` and the live
frontend is HTTPS on Cloudflare Pages, which blocks plain-HTTP API calls as
mixed content. The public route goes through Nginx Proxy Manager (NPM),
which already serves `api.agktech.online` on this server — do NOT put a
second Caddy on ports 80/443.

## Before installing

1. **Google OAuth web client** (BLOCKER — needs Asif's Google sign-in):
   - Google Cloud Console → the project used for the service → APIs & Services → Credentials → Create Credentials → OAuth client ID → **Web application**.
   - Authorized redirect URI (exactly): `https://shopworker-api.agktech.online/api/auth/callback`
   - OAuth consent screen: app name "Shop Worker", user type **External**, publishing status **Testing** (100 users, grants last 7 days).
   - Scopes: `openid`, `email`, `profile`, `https://www.googleapis.com/auth/gmail.readonly`, `https://www.googleapis.com/auth/gmail.send` (send is needed — the worker sends the summary email from the customer's Gmail; readonly alone cannot send).
   - Copy the Client ID + Client Secret — they go into the compose file as `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`. They are typed only inside the browser and live only in the compose file on the server. Never in chat, files, or logs.
   - The Gmail API must be enabled for the project (APIs & Services → Library → Gmail API → Enable).
2. **DNS A record:** `shopworker-api.agktech.online` → `89.168.66.145`.
3. **Secrets to generate** (on the server or Asif's PC, never in chat):
   - Postgres password: a long random password, e.g. `openssl rand -base64 24`.
   - `SESSION_SECRET`: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.
   - `ENCRYPTION_KEY`: same command, a different value. Keep a copy in the password manager — without it, stored Gmail tokens and Gemini keys cannot be read back.
4. **Pages URL:** the frontend URL from the Cloudflare Pages deploy (e.g. `https://shop-worker.pages.dev`) goes in as `CORS_ORIGIN`.

## Deploy (browser task, with Asif)

1. In CasaOS Files, extract `shop-worker-api.zip` to `/DATA/shop-worker-api` (so `/DATA/shop-worker-api/server/src/index.js`, `db/schema.sql`, `start.sh` and `docker-compose.yml` all exist).
2. Paste `deploy/docker-compose.yml` into CasaOS Apps → Custom Install, replacing every `PASTE_...` placeholder. Do NOT put quotes around the values — in this list form the quotes become part of the value, so the password will not match. If a password has a character YAML dislikes, change the password instead.
3. Install. First boot installs dependencies, then the API migrates the database and starts.
4. In NPM (http://89.168.66.145:81, Asif's PC only): add a Proxy Host — domain `shopworker-api.agktech.online`, forward to the `shopworker-api` container's IP, port `8788`, SSL → Request a new certificate, Force SSL on. Get the container IP first: `docker inspect shopworker-api --format '{{ .NetworkSettings.IPAddress }}'`. (The container name does not resolve from inside NPM — same as BusinessOS.)
5. Check `https://shopworker-api.agktech.online/api/health` returns `{"ok":true,"db":true}`.
6. Check the frontend: open the Pages URL, sign in with Google, connect Gmail, paste a Gemini key, click "Get the summary now".

## Backups (weekly)

The database lives in `/DATA/shop-worker/postgres`. Back it up weekly:

```bash
docker exec shopworker-db pg_dump -U shopworker -d shopworker > /DATA/backups/shop-worker-$(date +%Y%m%d).sql
```

Keep the last 4 backups. To restore on a new server: create an empty Postgres 17 database, then `psql -U shopworker -d shopworker < backup.sql`. The API re-runs migrations on boot, so a restore never needs a code change.

## If Oracle stops the free server

The app is a normal Node.js app + Postgres. Move = copy the code from GitHub + restore the database backup on a Hetzner CX22 ($4.60/month). A few hours, no rebuild. The frontend on Cloudflare Pages does not move.
