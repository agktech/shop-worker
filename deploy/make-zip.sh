#!/bin/sh
# Shop Worker — build the deploy zip for the Oracle server.
# Run from the repo root: sh deploy/make-zip.sh
# Output: deploy/shop-worker-api.zip (no node_modules — installed on the server).
set -e
cd "$(dirname "$0")/.."
rm -f deploy/shop-worker-api.zip
mkdir -p /tmp/sw-stage
rm -rf /tmp/sw-stage/shop-worker-api
mkdir -p /tmp/sw-stage/shop-worker-api
cp -r server db deploy/start.sh /tmp/sw-stage/shop-worker-api/
cp deploy/docker-compose.yml /tmp/sw-stage/shop-worker-api/
rm -rf /tmp/sw-stage/shop-worker-api/server/node_modules
cd /tmp/sw-stage
zip -qr /home/hatch/workspace/shop-worker/deploy/shop-worker-api.zip shop-worker-api
echo "built: deploy/shop-worker-api.zip"
unzip -l /home/hatch/workspace/shop-worker/deploy/shop-worker-api.zip | head -30
