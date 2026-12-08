// Tests for the admin diagnostics module (server/src/diagnostics.js):
// the in-memory inbound log buffer, the drop counters, and the
// payload the admin panel copies and pastes to Muse.
const test = require('node:test');
const assert = require('node:assert');
const diag = require('../src/diagnostics');

function fakeDb() {
  return {
    async query(sql) {
      if (/messages_today/.test(sql)) {
        return { rows: [{ customers: 3, messages_today: 2, orders_today: 1, summaries_today: 1 }] };
      }
      if (/last_mail_at/.test(sql)) {
        return { rows: [{
          email: 'shopowner@gmail.com',
          shop_name: 'Test Shop',
          name: 'Shop Owner',
          forwarding_address: 'shop-aaa111bbb2@orders.agktechhub.com',
          forwarding_verified_at: '2026-12-05T18:00:00.000Z',
          last_mail_at: '2026-12-07T07:37:23.000Z',
          last_verdict: 'exempt',
        }] };
      }
      if (/FROM incoming_messages ORDER BY received_at DESC LIMIT 10/.test(sql)) {
        return { rows: [{
          from_addr: 'buyer@gmail.com', subject: 'New order#1004',
          received_at: '2026-12-07T09:07:51.000Z', fwd_verdict: 'match',
        }] };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
    },
  };
}

test('record + snapshot: lines come back in order with timestamps', () => {
  diag.clear();
  diag.record('[inbound] forwarding check match for shop-aaa111bbb2@orders.agktechhub.com mode=log (envelope sender is the shop)');
  diag.record('[inbound] dropped mail for unknown address shop-zzz999yyy8@orders.agktechhub.com');
  const snap = diag.snapshot();
  assert.equal(snap.lines.length, 2);
  assert.match(snap.lines[0].text, /forwarding check match/);
  assert.match(snap.lines[1].text, /unknown address/);
  assert.ok(snap.lines[0].t, 'each line carries a timestamp');
  assert.deepEqual(snap.drops, {}, 'record alone does not count a drop');
});

test('bumpDrop: drops are counted by reason', () => {
  diag.clear();
  diag.bumpDrop('no shop address');
  diag.bumpDrop('no shop address');
  diag.bumpDrop('unknown address');
  assert.deepEqual(diag.snapshot().drops, { 'no shop address': 2, 'unknown address': 1 });
});

test('buffer caps at MAX_LINES: the oldest lines fall off', () => {
  diag.clear();
  for (let i = 0; i < diag.MAX_LINES + 10; i++) diag.record(`line-${i}`);
  const snap = diag.snapshot();
  assert.equal(snap.lines.length, diag.MAX_LINES);
  assert.equal(snap.lines[0].text, 'line-10', 'the first 10 lines fell off');
  assert.equal(snap.lines[snap.lines.length - 1].text, `line-${diag.MAX_LINES + 9}`);
});

test('getDiagnostics: counts, buffer, drops, shops and recent mail in one payload', async () => {
  diag.clear();
  diag.record('[inbound] forwarding check exempt for shop-aaa111bbb2@orders.agktechhub.com mode=log (own test mail)');
  diag.bumpDrop('no shop address');
  const out = await diag.getDiagnostics(fakeDb());
  assert.equal(out.customers, 3);
  assert.equal(out.messages_today, 2);
  assert.equal(out.orders_today, 1);
  assert.equal(out.summaries_today, 1);
  assert.equal(typeof out.uptimeSec, 'number');
  assert.ok(out.time, 'server time is present');
  assert.equal(out.lines.length, 1);
  assert.match(out.lines[0].text, /own test mail/);
  assert.deepEqual(out.drops, { 'no shop address': 1 });
  assert.equal(out.shops.length, 1);
  assert.equal(out.shops[0].email, 'shopowner@gmail.com');
  assert.equal(out.shops[0].shop_name, 'Test Shop', 'shop name flows through for the admin page');
  assert.equal(out.shops[0].name, 'Shop Owner', 'Google profile name flows through as the fallback');
  assert.equal(out.shops[0].last_verdict, 'exempt');
  assert.equal(out.recentMail.length, 1);
  assert.equal(out.recentMail[0].subject, 'New order#1004');
  // Never mail bodies, secrets or keys in the payload.
  assert.equal(JSON.stringify(out).includes('secret'), false);
  assert.equal(JSON.stringify(out).includes('GEMINI'), false);
});

test('clear: buffer and counters empty again', () => {
  diag.record('x');
  diag.bumpDrop('no shop address');
  diag.clear();
  assert.deepEqual(diag.snapshot(), { lines: [], drops: {} });
});
