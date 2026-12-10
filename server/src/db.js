// Shop Worker server — database layer (pg Pool).
// Runs schema.sql on boot (idempotent) and seeds the 3 plans.
// Prices live here only as the seed; changing a price is Asif's call.
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const config = require('./config');

let pool = null;

function getPool() {
  if (!pool) {
    if (!config.databaseUrl) throw new Error('DATABASE_URL is not set');
    pool = new Pool({ connectionString: config.databaseUrl, max: 10 });
    pool.on('error', (err) => console.error('[db] pool error', err.message));
  }
  return pool;
}

const PLANS = [
  // id, name, price_cents, summaries_per_month, trial_cap, check_minutes, whatsapp
  ['trial', 'Trial', 0, null, 20, 30, false],
  ['regular', 'Regular', 1800, 100, null, 30, false],
  ['plus', 'Plus', 3600, 200, null, 15, true],
];

async function migrate() {
  const p = getPool();
  const schemaPath = path.join(__dirname, '..', '..', 'db', 'schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf8');
  await p.query(sql);
  // Default timer for new signups is 6 hours (360 min): at 30 min a busy
  // shop could burn all 20 trial summaries in under a day. The schema
  // DEFAULT above only applies to fresh tables, so set it here too.
  await p.query(`ALTER TABLE customers ALTER COLUMN check_interval_minutes SET DEFAULT 360`).catch(() => {});
  // Google Sheets order book columns (added 30 Nov 2026): the live table
  // was created before schema.sql had them, so add them here too.
  await p.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS sheets_spreadsheet_id TEXT`).catch(() => {});
  await p.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS sheets_last_sync_at TIMESTAMPTZ`).catch(() => {});
  await p.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS sheets_last_error TEXT`).catch(() => {});
  // Forwarding way columns (added 1 Dec 2026): same pattern — the live
  // table predates them. Existing shops that already connected Gmail stay
  // on the Google way; only they get intake_mode='google'. New signups
  // are 'forwarding' (the column default + the signup INSERT).
  await p.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS intake_mode TEXT NOT NULL DEFAULT 'forwarding'`).catch(() => {});
  await p.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS forwarding_address TEXT UNIQUE`).catch(() => {});
  await p.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS forwarding_code TEXT`).catch(() => {});
  await p.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS forwarding_verify_link TEXT`).catch(() => {});
  await p.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS forwarding_verified_at TIMESTAMPTZ`).catch(() => {});
  await p.query(`UPDATE customers SET intake_mode='google' WHERE gmail_connected AND forwarding_address IS NULL`).catch(() => {});
  // Gumroad automatic payments (added 10 Dec 2026): the live table
  // predates them, so add them here too (same pattern as above).
  // paid_until marks the end of the paid period; grace_until is the
  // grace after it (monthly 3 days, yearly 1 month).
  await p.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS paid_until TIMESTAMPTZ`).catch(() => {});
  // Payment email (added 10 Dec 2026): the email the shop pays with on
  // Gumroad, which may differ from the sign-in email. The Ping matches
  // either email; NULL means "use the sign-in email".
  await p.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS payment_email TEXT`).catch(() => {});
  // Gmail forwarding-check columns (added 5 Dec 2026): the live table
  // predates them, so add them here too (same pattern as above).
  await p.query(`ALTER TABLE incoming_messages ADD COLUMN IF NOT EXISTS envelope_from TEXT`).catch(() => {});
  await p.query(`ALTER TABLE incoming_messages ADD COLUMN IF NOT EXISTS return_path TEXT`).catch(() => {});
  await p.query(`ALTER TABLE incoming_messages ADD COLUMN IF NOT EXISTS x_forwarded_for TEXT`).catch(() => {});
  await p.query(`ALTER TABLE incoming_messages ADD COLUMN IF NOT EXISTS received_first TEXT`).catch(() => {});
  await p.query(`ALTER TABLE incoming_messages ADD COLUMN IF NOT EXISTS auth_results TEXT`).catch(() => {});
  await p.query(`ALTER TABLE incoming_messages ADD COLUMN IF NOT EXISTS fwd_verdict TEXT`).catch(() => {});
  for (const [id, name, price, perMonth, trialCap, minutes, wa] of PLANS) {
    await p.query(
      `INSERT INTO plans (id, name, price_cents, summaries_per_month, trial_cap, check_minutes, whatsapp)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, price_cents=EXCLUDED.price_cents,
         summaries_per_month=EXCLUDED.summaries_per_month, trial_cap=EXCLUDED.trial_cap,
         check_minutes=EXCLUDED.check_minutes, whatsapp=EXCLUDED.whatsapp`,
      [id, name, price, perMonth, trialCap, minutes, wa],
    );
  }
  console.log('[db] schema ready, plans seeded');
}

async function query(text, params) {
  return getPool().query(text, params);
}

async function close() {
  if (pool) { await pool.end(); pool = null; }
}

module.exports = { getPool, migrate, query, close, PLANS };
