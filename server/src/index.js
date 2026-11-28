// Shop Worker API — entrypoint. Node http, no framework.
// Boot: migrate the database, then serve. The worker sweep runs every minute.
const http = require('node:http');
const config = require('./config');
const db = require('./db');
const routes = require('./routes');
const worker = require('./worker');

async function main() {
  const missing = config.missing();
  if (missing.length) {
    console.error(`[boot] missing env: ${missing.join(', ')} — refusing to start`);
    process.exit(1);
  }
  try {
    await db.migrate();
  } catch (e) {
    console.error('[boot] database migrate failed:', e.message);
    console.error('[boot] the API will answer /api/health with db:false; fix DATABASE_URL and restart');
  }

  const server = http.createServer((req, res) => {
    routes.handle(req, res).catch((e) => {
      console.error('[http]', e.message);
      try { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":"server error"}'); } catch { /* closed */ }
    });
  });
  server.listen(config.port, () => {
    console.log(`[boot] Shop Worker API listening on ${config.port}`);
  });

  // Worker sweep every minute + Gmail reminders every 6 hours.
  setInterval(async () => {
    try { await worker.sweepDue(); } catch (e) { console.error('[worker] sweep error', e.message); }
  }, 60000);
  setInterval(async () => {
    try { await worker.sendGmailReminders(); } catch (e) { console.error('[worker] reminder error', e.message); }
  }, 6 * 3600 * 1000);
}

main().catch((e) => { console.error('[boot] fatal', e); process.exit(1); });
