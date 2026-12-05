const test = require('node:test');
const assert = require('node:assert');
const config = require('../src/config');
const inbound = require('../src/inbound');

// Fake db: the customer lookup returns one row for the known address only;
// every other query is recorded and returns an empty result.
function makeDb(knownAddress, knownEmail = 'shopowner@gmail.com') {
  const calls = [];
  const db = {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (/FROM customers WHERE forwarding_address/.test(sql)) {
        return knownAddress && params[0] === knownAddress
          ? { rows: [{ id: 'cust-1', email: knownEmail, forwarding_code: null }] }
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
  // Log mode (default): a stranger's envelope sender is a mismatch, but
  // the mail is still accepted and the verdict is recorded.
  assert.deepEqual(out, { ok: true, confirmation: false, codeSaved: false, forwardingVerdict: 'mismatch' });
  const ins = db.calls.find((c) => /INSERT INTO incoming_messages/.test(c.sql));
  assert.ok(ins, 'insert ran');
  assert.equal(ins.params[0], 'cust-1');
  assert.equal(ins.params[2], 'Order: 2x Perfume');
  assert.equal(ins.params[3].length, 20000, 'body capped at 20000 chars');
  assert.equal(ins.params[5], false, 'normal mail is unprocessed');
  assert.equal(ins.params[6], false, 'normal mail is not a confirmation');
  assert.equal(ins.params[7], 'buyer@gmail.com', 'envelope sender stored');
  assert.equal(ins.params[12], 'mismatch', 'verdict stored');
});

test('confirmation mail: code is saved on the customer and the row is processed at once', async () => {
  const db = makeDb('shop-aaa111bbb2@orders.agktechhub.com');
  const out = await inbound.processInbound(db, {
    to: 'shop-aaa111bbb2@orders.agktechhub.com',
    from: 'forwarding-noreply@google.com', subject: 'Gmail Forwarding Confirmation',
    date: '', text: 'Enter this confirmation code in Gmail: 12345678',
  });
  assert.deepEqual(out, { ok: true, confirmation: true, codeSaved: true, forwardingVerdict: 'exempt' });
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

// --- Gmail forwarding check: log vs enforce modes, exemptions ---

const SHOP_ADDR = 'shop-aaa111bbb2@orders.agktechhub.com';

test('log mode: genuine Gmail-forwarded mail is accepted with verdict match', async () => {
  config.forwardingCheckMode = 'log';
  try {
    const db = makeDb(SHOP_ADDR);
    const out = await inbound.processInbound(db, {
      to: SHOP_ADDR,
      from: 'shopowner@gmail.com', // envelope sender = the shop's Gmail
      headerFrom: 'buyer@yahoo.com', // From: header = the customer
      subject: 'Order: 2x Perfume', date: '', text: '2x perfume, AED 120',
      envelopeFrom: 'shopowner@gmail.com',
      returnPath: '<shopowner@gmail.com>',
      xForwardedFor: 'buyer@yahoo.com',
      xForwardedTo: SHOP_ADDR,
      receivedFirst: 'from mail-yb1-f182.google.com by mx.cloudflare.net',
      authResults: 'mx.cloudflare.net; spf=pass; dkim=pass',
    });
    assert.deepEqual(out, { ok: true, confirmation: false, codeSaved: false, forwardingVerdict: 'match' });
    const ins = db.calls.find((c) => /INSERT INTO incoming_messages/.test(c.sql));
    assert.ok(ins, 'insert ran');
    assert.equal(ins.params[7], 'shopowner@gmail.com');
    assert.equal(ins.params[8], '<shopowner@gmail.com>');
    assert.equal(ins.params[9], 'buyer@yahoo.com');
    assert.equal(ins.params[12], 'match');
  } finally {
    config.forwardingCheckMode = 'log';
  }
});

test('log mode: mismatch is accepted but the verdict is recorded', async () => {
  config.forwardingCheckMode = 'log';
  try {
    const db = makeDb(SHOP_ADDR);
    const out = await inbound.processInbound(db, {
      to: SHOP_ADDR,
      from: 'stranger@evil.com', subject: 'Fake order', date: '', text: '100x gold',
    });
    assert.deepEqual(out, { ok: true, confirmation: false, codeSaved: false, forwardingVerdict: 'mismatch' });
    assert.equal(db.calls.some((c) => /INSERT INTO incoming_messages/.test(c.sql)), true);
  } finally {
    config.forwardingCheckMode = 'log';
  }
});

test('enforce mode: mismatch is dropped, nothing stored, still 200-style', async () => {
  config.forwardingCheckMode = 'enforce';
  try {
    const db = makeDb(SHOP_ADDR);
    const out = await inbound.processInbound(db, {
      to: SHOP_ADDR,
      from: 'stranger@evil.com', subject: 'Fake order', date: '', text: '100x gold',
    });
    assert.deepEqual(out, { ok: true, dropped: true, reason: 'forwarding check failed', forwardingVerdict: 'mismatch' });
    // Nothing stored: no order book row, no summary input, and lastMailAt
    // (MAX(received_at) of stored rows) does not move.
    assert.equal(db.calls.some((c) => /INSERT INTO incoming_messages/.test(c.sql)), false);
  } finally {
    config.forwardingCheckMode = 'log';
  }
});

test('enforce mode: missing evidence is dropped', async () => {
  config.forwardingCheckMode = 'enforce';
  try {
    const db = makeDb(SHOP_ADDR);
    const out = await inbound.processInbound(db, {
      to: SHOP_ADDR,
      from: '', subject: 'Order', date: '', text: '2x perfume',
    });
    assert.deepEqual(out, { ok: true, dropped: true, reason: 'forwarding check failed', forwardingVerdict: 'missing' });
    assert.equal(db.calls.some((c) => /INSERT INTO incoming_messages/.test(c.sql)), false);
  } finally {
    config.forwardingCheckMode = 'log';
  }
});

test('enforce mode: genuine Gmail envelope match is accepted', async () => {
  config.forwardingCheckMode = 'enforce';
  try {
    const db = makeDb(SHOP_ADDR);
    const out = await inbound.processInbound(db, {
      to: SHOP_ADDR,
      from: 'shopowner@gmail.com', headerFrom: 'buyer@yahoo.com',
      subject: 'Order', date: '', text: '2x perfume',
    });
    assert.deepEqual(out, { ok: true, confirmation: false, codeSaved: false, forwardingVerdict: 'match' });
    assert.equal(db.calls.some((c) => /INSERT INTO incoming_messages/.test(c.sql)), true);
  } finally {
    config.forwardingCheckMode = 'log';
  }
});

test('enforce mode: SRS-rewritten envelope sender of the shop is accepted', async () => {
  config.forwardingCheckMode = 'enforce';
  try {
    const db = makeDb(SHOP_ADDR);
    const out = await inbound.processInbound(db, {
      to: SHOP_ADDR,
      from: 'SRS0=AbC123=TT=gmail.com=shopowner@gmail.com',
      subject: 'Order', date: '', text: '2x perfume',
    });
    assert.deepEqual(out, { ok: true, confirmation: false, codeSaved: false, forwardingVerdict: 'match' });
  } finally {
    config.forwardingCheckMode = 'log';
  }
});

test('enforce mode: confirmation mail is exempt and the code is still saved', async () => {
  config.forwardingCheckMode = 'enforce';
  try {
    const db = makeDb(SHOP_ADDR);
    const out = await inbound.processInbound(db, {
      to: SHOP_ADDR,
      from: 'forwarding-noreply@google.com', subject: 'Gmail Forwarding Confirmation',
      date: '', text: 'Enter this confirmation code in Gmail: 87654321',
    });
    assert.deepEqual(out, { ok: true, confirmation: true, codeSaved: true, forwardingVerdict: 'exempt' });
    const upd = db.calls.find((c) => /UPDATE customers SET forwarding_code/.test(c.sql));
    assert.ok(upd, 'code saved on the customer row');
    assert.equal(upd.params[0], '87654321');
  } finally {
    config.forwardingCheckMode = 'log';
  }
});

test('enforce mode: own test-connection mail is exempt', async () => {
  config.forwardingCheckMode = 'enforce';
  try {
    const db = makeDb(SHOP_ADDR);
    // Envelope sender is our address (normal case).
    const out = await inbound.processInbound(db, {
      to: SHOP_ADDR,
      from: 'no-reply.orders@agktechhub.com', subject: 'Shop Worker test mail — please ignore',
      date: '', text: 'This is a test from Shop Worker.',
    });
    assert.deepEqual(out, { ok: true, confirmation: false, codeSaved: false, forwardingVerdict: 'exempt' });
    assert.equal(db.calls.some((c) => /INSERT INTO incoming_messages/.test(c.sql)), true);
    // Envelope rewritten by the relay, From: header still ours.
    const db2 = makeDb(SHOP_ADDR);
    const out2 = await inbound.processInbound(db2, {
      to: SHOP_ADDR,
      from: 'bounces@oracleemaildelivery.com',
      headerFrom: 'Shop Worker <no-reply.orders@agktechhub.com>',
      subject: 'Shop Worker test mail — please ignore', date: '', text: 'This is a test.',
    });
    assert.deepEqual(out2, { ok: true, confirmation: false, codeSaved: false, forwardingVerdict: 'exempt' });
  } finally {
    config.forwardingCheckMode = 'log';
  }
});

test('enforce mode: old Worker mail (no evidence fields) still checks via from', async () => {
  // Until the new Worker is deployed, the POST has no evidence fields —
  // `from` already is the envelope sender, so the check still works.
  config.forwardingCheckMode = 'enforce';
  try {
    const db = makeDb(SHOP_ADDR);
    const out = await inbound.processInbound(db, {
      to: SHOP_ADDR,
      from: 'shopowner@gmail.com', subject: 'Order', date: '', text: '2x perfume',
    });
    assert.equal(out.forwardingVerdict, 'match');
  } finally {
    config.forwardingCheckMode = 'log';
  }
});
