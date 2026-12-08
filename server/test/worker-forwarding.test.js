const test = require('node:test');
const assert = require('node:assert');
const config = require('../src/config');
const worker = require('../src/worker');
const extract = require('../src/extract');
const limits = require('../src/limits');
const { encrypt } = require('../src/crypto');

config.encryptionKey = 'test-key-32-chars-long-enough!!';
config.geminiFallbackKey = 'fallback-key';

const GEMINI_REPLY = JSON.stringify({
  orders: [
    { customer: 'Ahmed', item: '2x Perfume', amount: 240, currency: 'AED', date: '2026-12-01', question: false },
    { customer: 'Sara', item: 'Gift box', amount: null, currency: 'AED', date: '2026-12-01', question: false, unconfirmed: true },
  ],
  questions: [],
  headline: '2 new orders.',
  body: 'Ahmed — 2x Perfume — AED 240\nSara — Gift box — UNCONFIRMED',
});

// Fake db: matches SQL by substring, records every call.
function makeDb(inboundRows) {
  const calls = [];
  const db = {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (/COUNT\(\*\)::int AS n FROM summaries/.test(sql)) return { rows: [{ n: 0 }] };
      if (/FROM tokens WHERE customer_id/.test(sql)) return { rows: [] };
      if (/FROM incoming_messages/.test(sql) && /NOT processed/.test(sql)) return { rows: inboundRows };
      if (/INSERT INTO summaries/.test(sql)) return { rows: [{ id: 'sum-1', created_at: new Date() }] };
      if (/INSERT INTO orders/.test(sql)) return { rows: [{ id: 'ord-1' }] };
      if (/INSERT INTO tokens/.test(sql)) return { rows: [] };
      if (/DELETE FROM incoming_messages/.test(sql)) return { rows: [{ id: 'old-1' }] };
      return { rows: [] };
    },
  };
  return db;
}

function baseCustomer(overrides = {}) {
  return {
    id: 'cust-1', email: 'shop@gmail.com', shop_name: 'Test Shop', business_type: 'shop',
    status: 'trial', plan_id: 'trial', trial_ends_at: new Date(Date.now() + 5 * 86400000),
    intake_mode: 'forwarding', forwarding_address: 'shop-aaa111bbb2@orders.agktechhub.com',
    gmail_connected: false, last_checked_at: null, gemini_key: null,
    ...overrides,
  };
}

function inboundRow(id) {
  return {
    id, from_addr: 'buyer@gmail.com', subject: 'Order',
    body_text: 'I want 2x perfume, AED 240', received_at: new Date(),
  };
}

const neverGmail = {
  async listNewMessageIds() { throw new Error('gmail must not be called for a forwarding customer'); },
  async getMessage() { throw new Error('gmail must not be called for a forwarding customer'); },
  async sendAsCustomer() { throw new Error('gmail send must not be called for a forwarding customer'); },
};
const neverSheets = {
  async syncOrders() { throw new Error('sheets must not be called for a forwarding customer'); },
};

test('forwarding without own key: no_gemini_key, rows stay unprocessed, nothing sent', async () => {
  const db = makeDb([inboundRow('row-1')]);
  const sent = [];
  const deps = {
    db, gmail: neverGmail, gemini: { async generate() { throw new Error('gemini must not run without a key'); } },
    extract, limits, sheets: neverSheets,
    send: { async sendSummary() { sent.push(1); } },
  };
  const out = await worker.runSummaryForCustomer(baseCustomer(), { deps });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'no_gemini_key');
  assert.equal(sent.length, 0);
  assert.equal(db.calls.some((c) => /UPDATE incoming_messages SET processed=TRUE/.test(c.sql)), false);
  assert.equal(db.calls.some((c) => /INSERT INTO summaries/.test(c.sql)), false);
});

test('forwarding with own key: summary saved, rows marked processed, sent via sendSummary, no sheets', async () => {
  const db = makeDb([inboundRow('row-1'), inboundRow('row-2')]);
  const sent = [];
  const keysUsed = [];
  const deps = {
    db, gmail: neverGmail,
    gemini: { async generate(key) { keysUsed.push(key); return { text: GEMINI_REPLY, tokens: 123 }; } },
    extract, limits, sheets: neverSheets,
    send: { async sendSummary(customer, msg) { sent.push({ customer, msg }); } },
  };
  const customer = baseCustomer({ gemini_key: encrypt(config.encryptionKey, 'shop-own-key') });
  const out = await worker.runSummaryForCustomer(customer, { deps });
  assert.equal(out.ok, true);
  assert.equal(out.newOrders, 2);
  assert.deepEqual(keysUsed, ['shop-own-key'], 'uses the shop key, not the fallback');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].customer.email, 'shop@gmail.com');
  assert.match(sent[0].msg.subject, /2 new orders/);
  const marked = db.calls.find((c) => /UPDATE incoming_messages SET processed=TRUE/.test(c.sql));
  assert.ok(marked, 'rows marked processed after success');
  assert.deepEqual(marked.params[1], ['row-1', 'row-2']);
  // The unconfirmed order is stored with amount NULL + unconfirmed flag.
  const orderInserts = db.calls.filter((c) => /INSERT INTO orders/.test(c.sql));
  assert.equal(orderInserts.length, 2);
  const unconfirmed = orderInserts.find((c) => c.params[4] === 'Gift box');
  assert.equal(unconfirmed.params[5], null, 'no price guessed');
  assert.deepEqual(JSON.parse(unconfirmed.params[9]), { unconfirmed: true });
  const confirmed = orderInserts.find((c) => c.params[4] === '2x Perfume');
  assert.equal(confirmed.params[5], 240);
});

test('forwarding: own summary email is skipped, its orders are not re-saved', async () => {
  // The summary email comes back through Gmail forwarding. Its body lists
  // the orders, so without this skip Gemini would read it and save the
  // same orders again with today's date (8 Dec 2026 duplicates).
  const summaryRow = {
    id: 'row-summary', from_addr: 'asifgkazi+caf_=shop-aaa111bbb2=orders.agktechhub.com@gmail.com',
    subject: 'Your shop summary — 2 new orders. 0 questions with no reply.',
    body_text: '2 new orders. 0 questions with no reply.\n\nTest Buyer, 2 x Blue Notebook with design, 120.\n\n— Shop Worker',
    received_at: new Date(),
  };
  const db = makeDb([inboundRow('row-1'), summaryRow]);
  const prompts = [];
  const sent = [];
  const deps = {
    db, gmail: neverGmail,
    gemini: { async generate(key, prompt) { prompts.push(prompt); return { text: GEMINI_REPLY, tokens: 123 }; } },
    extract, limits, sheets: neverSheets,
    send: { async sendSummary(customer, msg) { sent.push({ customer, msg }); } },
  };
  const customer = baseCustomer({ gemini_key: encrypt(config.encryptionKey, 'shop-own-key') });
  const out = await worker.runSummaryForCustomer(customer, { deps });
  assert.equal(out.ok, true);
  // The prompt Gemini saw must not contain the summary email's body.
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].includes('2 x Blue Notebook with design'), false, 'summary email body must not reach Gemini');
  // The summary email row is still marked processed (so it is never re-read),
  // together with the real order row.
  const marked = db.calls.find((c) => /UPDATE incoming_messages SET processed=TRUE/.test(c.sql));
  assert.ok(marked, 'rows marked processed after success');
  assert.deepEqual(marked.params[1], ['row-1', 'row-summary']);
});

test('forwarding with no new mail: empty result, no summary saved', async () => {
  const db = makeDb([]);
  const deps = {
    db, gmail: neverGmail,
    gemini: { async generate() { throw new Error('gemini must not run with no mail'); } },
    extract, limits, sheets: neverSheets, send: { async sendSummary() { throw new Error('must not send'); } },
  };
  const out = await worker.runSummaryForCustomer(baseCustomer({ gemini_key: encrypt(config.encryptionKey, 'k') }), { deps });
  assert.equal(out.ok, true);
  assert.equal(out.empty, true);
  assert.equal(db.calls.some((c) => /INSERT INTO summaries/.test(c.sql)), false);
});

test('google customer still uses Gmail + fallback key + sheets, exactly as before', async () => {
  const db = makeDb([]);
  const gmailCalls = [];
  const sheetsCalls = [];
  const keysUsed = [];
  const deps = {
    db,
    gmail: {
      async listNewMessageIds() { gmailCalls.push('list'); return [{ id: 'm1' }]; },
      async getMessage() {
        gmailCalls.push('get');
        return { id: 'm1', from: 'buyer@gmail.com', subject: 'Order', date: 'Mon, 1 Dec 2026', body: 'I want 2x perfume, AED 240', listUnsubscribe: false };
      },
      async sendAsCustomer(customer, to, subject) { gmailCalls.push('send:' + to); },
    },
    gemini: { async generate(key) { keysUsed.push(key); return { text: GEMINI_REPLY, tokens: 50 }; } },
    extract, limits,
    sheets: { async syncOrders() { sheetsCalls.push(1); return {}; } },
    send: { async sendSummary() { throw new Error('send module must not be used for google customers'); } },
  };
  const customer = baseCustomer({ intake_mode: 'google', gmail_connected: true, gemini_key: null });
  const out = await worker.runSummaryForCustomer(customer, { deps });
  assert.equal(out.ok, true);
  assert.deepEqual(gmailCalls, ['list', 'get', 'send:shop@gmail.com']);
  assert.deepEqual(keysUsed, ['fallback-key'], 'google mode still falls back to our key');
  assert.equal(sheetsCalls.length, 1, 'sheets sync still runs for google customers');
  assert.equal(db.calls.some((c) => /UPDATE incoming_messages/.test(c.sql)), false);
});

test('cleanupOldInbound deletes mail older than 30 days and reports the count', async () => {
  const db = makeDb([]);
  const n = await worker.cleanupOldInbound(db.query);
  assert.equal(n, 1);
  assert.match(db.calls[0].sql, /30 days/);
});
