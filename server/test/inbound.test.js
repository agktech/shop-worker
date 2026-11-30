const test = require('node:test');
const assert = require('node:assert');
const config = require('../src/config');
const inbound = require('../src/inbound');

// Fake db: the customer lookup returns one row for the known address only;
// every other query is recorded and returns an empty result.
function makeDb(knownAddress) {
  const calls = [];
  const db = {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (/FROM customers WHERE forwarding_address/.test(sql)) {
        return knownAddress && params[0] === knownAddress
          ? { rows: [{ id: 'cust-1', forwarding_code: null }] }
          : { rows: [] };
      }
      if (/INSERT INTO incoming_messages/.test(sql)) return { rows: [{ id: 'msg-1' }] };
      return { rows: [] };
    },
  };
  return db;
}

test('checkSecret: wrong secret is refused, empty server secret refuses everything', () => {
  config.inboundSecret = 'test-secret';
  assert.equal(inbound.checkSecret('test-secret'), true);
  assert.equal(inbound.checkSecret('wrong'), false);
  assert.equal(inbound.checkSecret(undefined), false);
  config.inboundSecret = '';
  assert.equal(inbound.checkSecret('test-secret'), false);
});

test('unknown forwarding address: mail is dropped, returns 200-style result, nothing stored', async () => {
  const db = makeDb('shop-aaa111bbb2@orders.agktechhub.com');
  const out = await inbound.processInbound(db, {
    to: 'shop-zzz999yyy8@orders.agktechhub.com',
    from: 'buyer@gmail.com', subject: 'Order', date: '', text: '2x perfume',
  });
  assert.deepEqual(out, { ok: true, dropped: true, reason: 'unknown address' });
  assert.equal(db.calls.some((c) => /INSERT INTO incoming_messages/.test(c.sql)), false);
});

test('known address: mail is stored unprocessed with a capped body', async () => {
  const db = makeDb('shop-aaa111bbb2@orders.agktechhub.com');
  const out = await inbound.processInbound(db, {
    to: 'shop-aaa111bbb2@orders.agktechhub.com',
    from: 'buyer@gmail.com', subject: 'Order: 2x Perfume', date: 'Mon, 1 Dec 2026', text: 'x'.repeat(30000),
  });
  assert.deepEqual(out, { ok: true, confirmation: false, codeSaved: false });
  const ins = db.calls.find((c) => /INSERT INTO incoming_messages/.test(c.sql));
  assert.ok(ins, 'insert ran');
  assert.equal(ins.params[0], 'cust-1');
  assert.equal(ins.params[2], 'Order: 2x Perfume');
  assert.equal(ins.params[3].length, 20000, 'body capped at 20000 chars');
  assert.equal(ins.params[5], false, 'normal mail is unprocessed');
  assert.equal(ins.params[6], false, 'normal mail is not a confirmation');
});

test('confirmation mail: code is saved on the customer and the row is processed at once', async () => {
  const db = makeDb('shop-aaa111bbb2@orders.agktechhub.com');
  const out = await inbound.processInbound(db, {
    to: 'shop-aaa111bbb2@orders.agktechhub.com',
    from: 'forwarding-noreply@google.com', subject: 'Gmail Forwarding Confirmation',
    date: '', text: 'Enter this confirmation code in Gmail: 12345678',
  });
  assert.deepEqual(out, { ok: true, confirmation: true, codeSaved: true });
  const upd = db.calls.find((c) => /UPDATE customers SET forwarding_code/.test(c.sql));
  assert.ok(upd, 'code saved on the customer row');
  assert.equal(upd.params[0], '12345678');
  const ins = db.calls.find((c) => /INSERT INTO incoming_messages/.test(c.sql));
  assert.equal(ins.params[5], true, 'confirmation mail is processed at once, never fed to Gemini');
  assert.equal(ins.params[6], true);
});

test('bad input never throws: null, empty object, no to field', async () => {
  const db = makeDb('shop-aaa111bbb2@orders.agktechhub.com');
  const dropped = { ok: true, dropped: true, reason: 'no shop address' };
  assert.deepEqual(await inbound.processInbound(db, null), dropped);
  assert.deepEqual(await inbound.processInbound(db, {}), dropped);
  assert.deepEqual(await inbound.processInbound(db, { from: 'a@b.com', text: 'hi' }), dropped);
  assert.deepEqual(await inbound.processInbound(db, 'not an object'), dropped);
});
