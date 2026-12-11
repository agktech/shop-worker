const test = require('node:test');
const assert = require('node:assert');
const config = require('../src/config');
const inbound = require('../src/inbound');

// Fake db: the customer lookup returns one row for the known address only;
// every other query is recorded and returns an empty result.
// mode: when given, the settings query returns this forwarding-check mode
// row (the owner toggle); when omitted, no row exists and the mode falls
// back to config (env), which the older tests set directly.
function makeDb(knownAddress, knownEmail = 'shopowner@gmail.com', mode) {
  const calls = [];
  const db = {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (/FROM settings WHERE key/.test(sql)) {
        return mode ? { rows: [{ value: mode }] } : { rows: [] };
      }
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

test('receipt mail: Easypaisa receipt is stored processed at once, never fed to Gemini', async () => {
  // 10 Dec 2026 false order: Asif's own Easypaisa receipt ("Easyload
  // of Ufone", Rs 600) reached Gemini and came back as an order with
  // amount null. The receipt arrives through Gmail forwarding, so the
  // envelope sender is the shop owner's own Gmail — the match is on
  // the ORIGINAL sender (the From: header) and the subject.
  const db = makeDb('shop-aaa111bbb2@orders.agktechhub.com', 'asifgkazi@gmail.com');
  const out = await inbound.processInbound(db, {
    to: 'shop-aaa111bbb2@orders.agktechhub.com',
    from: 'asifgkazi@gmail.com', // envelope sender = the shop's Gmail
    headerFrom: 'Easypaisa <alerts@easypaisa.com.pk>', // original sender
    subject: 'Easypaisa Transaction Alert',
    date: 'Thu, 10 Dec 2026 10:40:00 +0500',
    text: 'Easypaisa transaction: Easyload of Ufone, Rs 600, to 03332702669. From ASIF GUL QAZI.',
  });
  assert.equal(out.ok, true);
  assert.equal(out.confirmation, false);
  assert.equal(out.receiptSkipped, true);
  assert.equal(out.forwardingVerdict, 'match');
  const ins = db.calls.find((c) => /INSERT INTO incoming_messages/.test(c.sql));
  assert.ok(ins, 'insert ran');
  assert.equal(ins.params[5], true, 'receipt mail is processed at once, never fed to Gemini');
  assert.equal(ins.params[6], false, 'it is not a confirmation mail');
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

test('own summary email: stored processed at once, never fed to Gemini', async () => {
  // The summary email comes back through Gmail forwarding (the shop
  // forwards ALL mail, including the summary we sent). Its body lists the
  // orders, so Gemini would read it and save the same orders again with
  // today's date — a self-feeding duplicate loop (8 Dec 2026: the Blue
  // Notebook and Elementor orders each appeared twice). The from address
  // is the Gmail forwarding envelope, not our sender, so the match is on
  // the subject we set in worker.js.
  const db = makeDb('shop-aaa111bbb2@orders.agktechhub.com');
  const out = await inbound.processInbound(db, {
    to: 'shop-aaa111bbb2@orders.agktechhub.com',
    from: 'asifgkazi+caf_=shop-aaa111bbb2=orders.agktechhub.com@gmail.com',
    subject: 'Your shop summary — 2 new orders. 0 questions with no reply.',
    date: '', text: '2 new orders. 0 questions with no reply.\n\nTest Buyer, 2 x Blue Notebook with design, 120.\n\n— Shop Worker',
  });
  assert.equal(out.ok, true);
  assert.equal(out.confirmation, false);
  const ins = db.calls.find((c) => /INSERT INTO incoming_messages/.test(c.sql));
  assert.ok(ins, 'insert ran');
  assert.equal(ins.params[5], true, 'own summary mail is processed at once, never fed to Gemini');
  assert.equal(ins.params[6], false, 'it is not a confirmation mail');
});

// A realistic Gmail forwarding-confirmation body (plain text, as posted
// by the Cloudflare Worker). Same body as forwarding.test.js — the test
// files run independently.
const GMAIL_CONFIRM_BODY = [
  'asifgkazi@gmail.com has requested to automatically forward mail to your email address shop-2b5kn0uzj7@orders.agktechhub.com.',
  '',
  'To confirm this request, please click the link below:',
  'https://mail.google.com/mail/vf-%5BAbC123dEf456GhI789jKl012MnO345PqR678StU901VwX234YzA567BcD890EfG123%5D-eiEb0E-otQJdS8B9sPqI_RxP-vw',
  '',
  'If you do not want to forward mail, click the link below to cancel this request:',
  'https://mail.google.com/mail/uf-AbC123dEf456CancelToken789',
  '',
  'To learn more about mail forwarding, go to http://support.google.com/mail/bin/answer.py?answer=184973',
].join('\n');

const GMAIL_CONFIRM_LINK = 'https://mail.google.com/mail/vf-%5BAbC123dEf456GhI789jKl012MnO345PqR678StU901VwX234YzA567BcD890EfG123%5D-eiEb0E-otQJdS8B9sPqI_RxP-vw';

test('confirmation mail (Gmail): verification link is saved, no bogus code', async () => {
  // Gmail's confirmation mail has a vf- link and NO code. The old code
  // saved '184973' here — the support-article number in the "learn more"
  // link. The dashboard must show the link, never that number.
  const db = makeDb('shop-aaa111bbb2@orders.agktechhub.com');
  const out = await inbound.processInbound(db, {
    to: 'shop-aaa111bbb2@orders.agktechhub.com',
    from: 'forwarding-noreply@google.com', subject: 'Gmail Forwarding Confirmation',
    date: '', text: GMAIL_CONFIRM_BODY,
  });
  assert.deepEqual(out, { ok: true, confirmation: true, codeSaved: false, forwardingVerdict: 'exempt' });
  const upd = db.calls.find((c) => /UPDATE customers SET forwarding_code/.test(c.sql));
  assert.ok(upd, 'customer row updated from the confirmation mail');
  assert.equal(upd.params[0], null, 'no code saved — the mail has no code, and any older bogus code is cleared');
  assert.equal(upd.params[1], GMAIL_CONFIRM_LINK, 'verification link saved on the customer row');
  const ins = db.calls.find((c) => /INSERT INTO incoming_messages/.test(c.sql));
  assert.equal(ins.params[5], true, 'confirmation mail is processed at once, never fed to Gemini');
  assert.equal(ins.params[6], true);
});

test('confirmation mail with a real code and a link saves both', async () => {
  const db = makeDb('shop-aaa111bbb2@orders.agktechhub.com');
  const out = await inbound.processInbound(db, {
    to: 'shop-aaa111bbb2@orders.agktechhub.com',
    from: 'forwarding-noreply@google.com', subject: 'Gmail Forwarding Confirmation',
    date: '', text: 'Your confirmation code is 483920. Or click here: https://mail.google.com/mail/vf-TestLinkToken456',
  });
  assert.deepEqual(out, { ok: true, confirmation: true, codeSaved: true, forwardingVerdict: 'exempt' });
  const upd = db.calls.find((c) => /UPDATE customers SET forwarding_code/.test(c.sql));
  assert.ok(upd, 'code and link saved in one update');
  assert.equal(upd.params[0], '483920');
  assert.equal(upd.params[1], 'https://mail.google.com/mail/vf-TestLinkToken456');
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

test('no shop address: mail is dropped AND the drop is logged, nothing stored', async () => {
  // Regression test for 7 Dec 2026: Gmail forwarding leaves the shop
  // owner's own address in Delivered-To, so the Worker used to POST
  // to=asifgkazi@gmail.com — and this drop was silent (no log line),
  // which is why #1004 vanished with no trace.
  const db = makeDb('shop-aaa111bbb2@orders.agktechhub.com');
  const lines = [];
  const origLog = console.log;
  console.log = (...a) => { lines.push(a.join(' ')); };
  try {
    const out = await inbound.processInbound(db, {
      to: 'asifgkazi@gmail.com',
      from: 'buyer@gmail.com', subject: 'New order#1004', date: '', text: '3x mug',
      envelopeFrom: 'asifgkazi+caf_=shop-aaa111bbb2=orders.agktechhub.com@gmail.com',
      headerFrom: 'buyer@gmail.com',
      xForwardedTo: 'shop-aaa111bbb2@orders.agktechhub.com',
    });
    assert.deepEqual(out, { ok: true, dropped: true, reason: 'no shop address' });
    assert.equal(db.calls.some((c) => /INSERT INTO incoming_messages/.test(c.sql)), false);
  } finally {
    console.log = origLog;
  }
  assert.ok(lines.some((l) => /no shop address/.test(l)), 'drop is logged, never silent');
});

test('boolean columns get real booleans, never "" (empty headerFrom + normal mail)', async () => {
  // Regression test for 5 Dec 2026: isConf was "" (not false) when the
  // first check was false and headerFrom was empty, and Postgres
  // rejected "" for the boolean columns. assert.equal (loose) hid it
  // because "" == false — so this test uses strictEqual.
  const db = makeDb('shop-aaa111bbb2@orders.agktechhub.com');
  await inbound.processInbound(db, {
    to: 'shop-aaa111bbb2@orders.agktechhub.com',
    from: 'buyer@gmail.com', subject: 'Order', date: '', text: '2x perfume',
    headerFrom: '',
  });
  const ins = db.calls.find((c) => /INSERT INTO incoming_messages/.test(c.sql));
  assert.ok(ins, 'insert ran');
  assert.strictEqual(ins.params[5], false, 'processed is boolean false, not ""');
  assert.strictEqual(ins.params[6], false, 'is_confirmation is boolean false, not ""');
});

test('DB mode wins over config: settings row enforce + config log drops a mismatch', async () => {
  // The owner toggle (settings table) decides the mode; the env/config
  // value is only the fallback when no row exists.
  config.forwardingCheckMode = 'log';
  const db = makeDb(SHOP_ADDR, 'shopowner@gmail.com', 'enforce');
  const out = await inbound.processInbound(db, {
    to: SHOP_ADDR,
    from: 'stranger@evil.com', subject: 'Fake order', date: '', text: '100x gold',
  });
  assert.deepEqual(out, { ok: true, dropped: true, reason: 'forwarding check failed', forwardingVerdict: 'mismatch' });
  assert.equal(db.calls.some((c) => /INSERT INTO incoming_messages/.test(c.sql)), false);
});

test('DB mode wins over config: settings row log + config enforce accepts a mismatch', async () => {
  config.forwardingCheckMode = 'enforce';
  try {
    const db = makeDb(SHOP_ADDR, 'shopowner@gmail.com', 'log');
    const out = await inbound.processInbound(db, {
      to: SHOP_ADDR,
      from: 'stranger@evil.com', subject: 'Fake order', date: '', text: '100x gold',
    });
    assert.equal(out.dropped, undefined, 'log mode accepts the mail');
    assert.equal(out.forwardingVerdict, 'mismatch');
    assert.equal(db.calls.some((c) => /INSERT INTO incoming_messages/.test(c.sql)), true);
  } finally {
    config.forwardingCheckMode = 'log';
  }
});
