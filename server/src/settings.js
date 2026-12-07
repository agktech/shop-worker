// Shop Worker — server settings (key/value in the settings table).
// The forwarding check mode lives here so the owner can change it from
// the admin page and it survives a restart. The env var
// FORWARDING_CHECK_MODE is only the fallback when no row exists yet
// (or the settings table is not there yet on an old database).
const config = require('./config');

const FORWARDING_CHECK_MODE_KEY = 'forwarding_check_mode';

function normalizeMode(value) {
  return value === 'enforce' ? 'enforce' : 'log';
}

async function getForwardingCheckMode(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key=$1`, [FORWARDING_CHECK_MODE_KEY]);
    if (rows.length && rows[0].value) return normalizeMode(rows[0].value);
  } catch (e) {
    // The settings table may not exist yet (schema runs on boot, but a
    // mail could arrive before migrate finishes) — fall back to the env
    // value and never fail the mail over a settings read.
  }
  return normalizeMode(config.forwardingCheckMode);
}

async function setForwardingCheckMode(db, mode) {
  if (mode !== 'log' && mode !== 'enforce') throw new Error('mode must be log or enforce');
  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1,$2,now())
     ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
    [FORWARDING_CHECK_MODE_KEY, mode],
  );
  return mode;
}

module.exports = { getForwardingCheckMode, setForwardingCheckMode, normalizeMode };
