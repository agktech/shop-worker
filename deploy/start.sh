#!/bin/sh
# Shop Worker API — entrypoint for the Oracle / CasaOS container.
# Runs inside the node:20-slim container, working directory /app.
# First boot installs the production dependencies (npm ci --omit=dev)
# from /app/server, where package.json lives; later boots skip the
# install and start straight away.
set -e
# Work from this script's own folder (/app in the container).
cd "$(dirname "$0")"

if [ ! -d server/node_modules/pg ]; then
  echo "[shop-worker] Installing production dependencies (first boot only)..."
  (cd server && npm ci --omit=dev)
  echo "[shop-worker] Dependencies installed."
fi

if [ -z "$DATABASE_URL" ]; then
  echo "[shop-worker] ERROR: DATABASE_URL is not set. Set it in the CasaOS app settings and restart this app." >&2
  exit 1
fi

# Wait for Postgres to accept connections (it boots slower than the API).
# The check runs from /app/server so require('pg') finds the installed package.
echo "[shop-worker] Waiting for Postgres..."
for i in $(seq 1 30); do
  if (cd server && node -e "const {Client}=require('pg'); const c=new Client({connectionString:process.env.DATABASE_URL, connectionTimeoutMillis:2000}); c.connect().then(()=>c.end().then(()=>process.exit(0))).catch(()=>process.exit(1))"); then
    echo "[shop-worker] Postgres is up."
    break
  fi
  sleep 2
done

echo "[shop-worker] Starting API on port ${PORT:-8788}..."
exec node server/src/index.js
