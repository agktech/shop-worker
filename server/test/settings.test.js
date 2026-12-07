// Tests for the server settings module (server/src/settings.js):
// the forwarding check mode lives in the settings table so the owner
// can change it from the admin page and it survives a restart.
const test = require('node:test');
const assert = require('node:assert');
const config = require('../src/config');
const settings = require('../src/settings');

// Fake db with a tiny in-memory settings map.
function makeDb(initial = {}) {
  const map = { ...initial };
  const calls = [];
  return {
    calls, map,
    async query(sql, params) {
      calls.push({ sql, params });
      if (/SELECT value FROM settings/.test(sql)) {
        return map[params[0]] !== undefined ? { rows: [{ value: map[params[0]] }] } : { rows: [] };
      }
      if (/INSERT INTO settings/.test(sql)) {
        map[params[0]] = params[1];
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
}

test('get: no row returns the env fallback (log by default)', async () => {
  const db = makeDb();
  assert.equal(await settings.getForwardingCheckMode(db), 'log');
});

test('get: a stored enforce row is returned', async () => {
  const db = makeDb({ forwarding_check_mode: 'enforce' });
  assert.equal(await settings.getForwardingCheckMode(db), 'enforce');
});

test('get: a junk stored value normalizes to log', async () => {
  const db = makeDb({ forwarding_check_mode: 'bogus' });
  assert.equal(await settings.getForwardingCheckMode(db), 'log');
});

test('get: a failing query falls back to the env value, never throws', async () => {
  const db = { async query() { throw new Error('relation "settings" does not exist'); } };
  config.forwardingCheckMode = 'enforce';
  try {
    assert.equal(await settings.getForwardingCheckMode(db), 'enforce');
  } finally {
    config.forwardingCheckMode = 'log';
  }
});

test('set: stores enforce, then get returns it', async () => {
  const db = makeDb();
  assert.equal(await settings.setForwardingCheckMode(db, 'enforce'), 'enforce');
  assert.equal(await settings.getForwardingCheckMode(db), 'enforce');
  assert.equal(db.map.forwarding_check_mode, 'enforce');
});

test('set: stores log, then get returns it', async () => {
  const db = makeDb({ forwarding_check_mode: 'enforce' });
  assert.equal(await settings.setForwardingCheckMode(db, 'log'), 'log');
  assert.equal(await settings.getForwardingCheckMode(db), 'log');
});

test('set: an invalid mode is rejected, nothing is written', async () => {
  const db = makeDb();
  await assert.rejects(settings.setForwardingCheckMode(db, 'bogus'), /mode must be log or enforce/);
  assert.equal(db.calls.length, 0, 'no query ran');
});
