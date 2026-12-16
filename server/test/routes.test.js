// Tests for the /api/inbound route in server/src/routes.js:
// a body the server cannot read as JSON is logged (never silent),
// and a genuine processing failure answers 500 so the Worker throws
// and Cloudflare retries the mail instead of silently losing it.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const config = require('../src/config');
const inbound = require('../src/inbound');
const payments = require('../src/payments');
const routes = require('../src/routes');

config.inboundSecret = 'test-secret';
config.gumroadPingSecret = 'test-ping-secret';

// Minimal mock req: an EventEmitter that emits the body then 'end'.
// Minimal mock res: captures status + parsed JSON body.
function mockReq({ method = 'POST', url = '/api/inbound', body = '{}', secret = 'test-secret', origin } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { 'x-inbound-secret': secret };
  if (origin) req.headers.origin = origin;
  process.nextTick(() => {
    if (body !== null) req.emit('data', body);
    req.emit('end');
  });
  return req;
}

function mockRes() {
  const res = {
    status: null,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    writeHead(status) { this.status = status; },
    end(body) {
      try { this.body = JSON.parse(body); } catch { this.body = body; }
    },
  };
  return res;
}

async function callInbound(body, secret) {
  const req = mockReq({ body, secret });
  const res = mockRes();
  await routes.handle(req, res);
  return res;
}

test('wrong secret: 401, nothing else happens', async () => {
  const res = await callInbound('{}', 'wrong-secret');
  assert.equal(res.status, 401);
  assert.deepEqual(res.body, { error: 'unauthorized' });
});

test('bad JSON body: 200 dropped AND the drop is logged, never silent', async () => {
  const lines = [];
  const origLog = console.log;
  console.log = (...a) => { lines.push(a.join(' ')); };
  try {
    const res = await callInbound('{not json');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, dropped: true });
  } finally {
    console.log = origLog;
  }
  assert.ok(lines.some((l) => /not a JSON object/.test(l)), 'bad-JSON drop is logged');
});

test('genuine processing failure: 500 so the Worker retries', async () => {
  const orig = inbound.processInbound;
  inbound.processInbound = async () => ({ ok: false, dropped: true });
  try {
    const res = await callInbound(JSON.stringify({ to: 'shop-aaa111bbb2@orders.agktechhub.com', from: 'buyer@gmail.com', subject: 'Order', text: 'x' }));
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'inbound failed' });
  } finally {
    inbound.processInbound = orig;
  }
});

test('intentional drops stay 200: unknown address is not a failure', async () => {
  // The route's job is only the status decision: ok:false -> 500,
  // anything else -> 200. The real unknown-address drop itself is
  // covered in inbound.test.js; here it is stubbed because this test
  // has no database.
  const orig = inbound.processInbound;
  inbound.processInbound = async () => ({ ok: true, dropped: true, reason: 'unknown address' });
  try {
    const res = await callInbound(JSON.stringify({ to: 'shop-zzz999yyy8@orders.agktechhub.com', from: 'buyer@gmail.com', subject: 'Order', text: 'x' }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, dropped: true, reason: 'unknown address' });
  } finally {
    inbound.processInbound = orig;
  }
});

// --- CORS: both frontends allowed, strangers are not ---
// The CORS block runs before the route logic, so a 401 (wrong secret)
// still carries the CORS headers — that lets these tests check the
// header without a database. The custom domain + Pages are the two
// allowed origins; anything else gets no CORS header at all.

config.corsOrigins = ['https://shopworker.agktechhub.com', 'https://shop-worker.pages.dev'];

async function callWithOrigin(origin, method = 'POST') {
  const req = mockReq({ method, origin });
  const res = mockRes();
  await routes.handle(req, res);
  return res;
}

test('CORS: the custom domain Origin is echoed with credentials', async () => {
  const res = await callWithOrigin('https://shopworker.agktechhub.com');
  assert.equal(res.headers['Access-Control-Allow-Origin'], 'https://shopworker.agktechhub.com');
  assert.equal(res.headers['Access-Control-Allow-Credentials'], 'true');
  assert.equal(res.headers.Vary, 'Origin');
});

test('CORS: the Pages Origin is echoed too', async () => {
  const res = await callWithOrigin('https://shop-worker.pages.dev');
  assert.equal(res.headers['Access-Control-Allow-Origin'], 'https://shop-worker.pages.dev');
  assert.equal(res.headers['Access-Control-Allow-Credentials'], 'true');
});

test('CORS: a stranger Origin gets no CORS header', async () => {
  const res = await callWithOrigin('https://evil.example');
  assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
  assert.equal(res.headers['Access-Control-Allow-Credentials'], undefined);
});

test('CORS: no Origin header gets no CORS header', async () => {
  const res = await callWithOrigin(undefined);
  assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
});

test('CORS: an OPTIONS preflight from an allowed Origin answers 204', async () => {
  const res = await callWithOrigin('https://shopworker.agktechhub.com', 'OPTIONS');
  assert.equal(res.status, 204);
  assert.equal(res.headers['Access-Control-Allow-Origin'], 'https://shopworker.agktechhub.com');
});

// --- Gumroad webhook (POST /api/webhooks/gumroad) ---
// No session needed — the Ping signature is the auth. These tests need
// no database: the test ping returns before processPing, and the other
// paths stub processPing the way the inbound tests stub processInbound.

function signPing(secret, body, tSeconds) {
  const t = tSeconds ?? Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.`).update(Buffer.from(body)).digest('hex');
  return `t=${t},v1=${v1}`;
}

function mockWebhookReq({ body = '', signature } = {}) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.url = '/api/webhooks/gumroad';
  req.headers = {};
  if (signature !== undefined) req.headers['x-gumroad-signature'] = signature;
  process.nextTick(() => {
    if (body !== null) req.emit('data', body);
    req.emit('end');
  });
  return req;
}

async function callWebhook(body, signature) {
  const req = mockWebhookReq({ body, signature });
  const res = mockRes();
  await routes.handle(req, res);
  return res;
}

test('webhook: bad signature is 401 and nothing else happens', async () => {
  const body = 'sale_id=sale-1&email=shop%40gmail.com&price=1800';
  const res = await callWebhook(body, signPing('wrong-secret', body));
  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'bad signature');
});

test('webhook: no signature header at all is 401 when a secret is set', async () => {
  const body = 'sale_id=sale-1&email=shop%40gmail.com&price=1800';
  const res = await callWebhook(body, undefined);
  assert.equal(res.status, 401);
});

test('webhook: a stale ping (older than 5 minutes) is 400', async () => {
  const body = 'sale_id=sale-1&email=shop%40gmail.com&price=1800';
  const stale = signPing('test-ping-secret', body, Math.floor(Date.now() / 1000) - 400);
  const res = await callWebhook(body, stale);
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'stale ping');
});

test('webhook: Gumroad test ping is logged, answered 200, and turns nothing on', async () => {
  const body = 'sale_id=test&email=shop%40gmail.com&price=1800&test=true';
  const orig = payments.processPing;
  let called = false;
  payments.processPing = async () => { called = true; return { ok: true }; };
  try {
    const res = await callWebhook(body, signPing('test-ping-secret', body));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, test: true });
    assert.equal(called, false, 'processPing was never called for a test ping');
  } finally {
    payments.processPing = orig;
  }
});

test('webhook: a valid ping reaches processPing and its result is returned', async () => {
  const body = 'sale_id=sale-1&email=shop%40gmail.com&price=1800';
  const orig = payments.processPing;
  payments.processPing = async () => ({ ok: true, action: 'activated', planId: 'regular' });
  try {
    const res = await callWebhook(body, signPing('test-ping-secret', body));
    assert.equal(res.status, 200);
    assert.equal(res.body.action, 'activated');
    assert.equal(res.body.planId, 'regular');
  } finally {
    payments.processPing = orig;
  }
});

test('webhook: a malformed ping (no sale_id/email) is 400, never a crash', async () => {
  const body = 'sale_id=&email=';
  const res = await callWebhook(body, signPing('test-ping-secret', body));
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'missing sale_id or email');
});

test('webhook: no secret set accepts the ping unsigned (testing mode)', async () => {
  const body = 'sale_id=sale-1&email=shop%40gmail.com&price=1800';
  const orig = payments.processPing;
  const savedSecret = config.gumroadPingSecret;
  payments.processPing = async () => ({ ok: true, action: 'activated' });
  config.gumroadPingSecret = '';
  try {
    const res = await callWebhook(body, undefined);
    assert.equal(res.status, 200);
    assert.equal(res.body.action, 'activated');
  } finally {
    payments.processPing = orig;
    config.gumroadPingSecret = savedSecret;
  }
});

// --- Payment email (POST /api/settings/payment-email) ---
// Signed-in shop only: the row updated is always the session shop's
// own — a shop can never set another shop's payment email. The deep
// linking logic is tested in payments.test.js; here the route's own
// decisions are checked: 401 without a session, 400 for a bad email,
// the update targets the session shop, and the link result passes through.

const db = require('../src/db');
const { signSession } = require('../src/crypto');
config.sessionSecret = 'test-session-secret';

function sessionCookie(sub) {
  return `sw_session=${signSession('test-session-secret', { sub, email: 'shop@gmail.com', exp: Math.floor(Date.now() / 1000) + 3600 })}`;
}

function mockPaymentEmailReq({ cookie, body = '{}' } = {}) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.url = '/api/settings/payment-email';
  req.headers = {};
  if (cookie) req.headers.cookie = cookie;
  process.nextTick(() => {
    if (body !== null) req.emit('data', body);
    req.emit('end');
  });
  return req;
}

async function callPaymentEmail(opts) {
  const req = mockPaymentEmailReq(opts);
  const res = mockRes();
  await routes.handle(req, res);
  return res;
}

// Fake db.query for the session lookup + the payment-email update.
// Anything else answers empty — the link step is stubbed at the
// payments module, like the webhook tests stub processPing.
function stubDb(queries) {
  const orig = db.query;
  db.query = async (sql, params = []) => {
    queries.push({ sql, params });
    if (sql.includes('FROM customers WHERE id=$1')) {
      return { rows: [{ id: 'c1', email: 'shop@gmail.com', status: 'trial' }] };
    }
    return { rows: [] };
  };
  return orig;
}

test('payment-email: no session is 401', async () => {
  const res = await callPaymentEmail({ body: JSON.stringify({ payment_email: 'other@yahoo.com' }) });
  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'sign in first');
});

test('payment-email: a bad email is 400 and nothing is saved or linked', async () => {
  const queries = [];
  const origQuery = stubDb(queries);
  const origLink = payments.linkUnmatchedByEmail;
  let linkCalled = false;
  payments.linkUnmatchedByEmail = async () => { linkCalled = true; return { linked: false }; };
  try {
    const res = await callPaymentEmail({ cookie: sessionCookie('c1'), body: JSON.stringify({ payment_email: 'not-an-email' }) });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'enter a real email address');
    assert.equal(linkCalled, false, 'no linking attempted for a bad email');
    assert.equal(queries.some((q) => q.sql.includes('UPDATE customers SET payment_email')), false, 'no update for a bad email');
  } finally {
    db.query = origQuery;
    payments.linkUnmatchedByEmail = origLink;
  }
});

test('payment-email: a good email saves to the session shop only and links when a sale is waiting', async () => {
  const queries = [];
  const origQuery = stubDb(queries);
  const origLink = payments.linkUnmatchedByEmail;
  payments.linkUnmatchedByEmail = async (dbArg, customer, email) => {
    assert.equal(customer.id, 'c1', 'linking uses the session shop');
    assert.equal(email, 'other@yahoo.com');
    return { linked: true, action: 'activated', planId: 'regular', billingCycle: 'monthly' };
  };
  try {
    const res = await callPaymentEmail({ cookie: sessionCookie('c1'), body: JSON.stringify({ payment_email: 'Other@Yahoo.com' }) });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.paymentEmail, 'other@yahoo.com', 'saved lowercased');
    assert.equal(res.body.linked, true);
    assert.equal(res.body.planId, 'regular');
    assert.equal(res.body.billingCycle, 'monthly');
    const update = queries.find((q) => q.sql.includes('UPDATE customers SET payment_email'));
    assert.ok(update, 'the payment email was saved');
    assert.deepEqual(update.params, ['other@yahoo.com', 'c1'], 'saved on the session shop row only — never another shop');
  } finally {
    db.query = origQuery;
    payments.linkUnmatchedByEmail = origLink;
  }
});

test('payment-email: no waiting sale still saves the email and says linked false', async () => {
  const queries = [];
  const origQuery = stubDb(queries);
  const origLink = payments.linkUnmatchedByEmail;
  payments.linkUnmatchedByEmail = async () => ({ linked: false });
  try {
    const res = await callPaymentEmail({ cookie: sessionCookie('c1'), body: JSON.stringify({ payment_email: 'other@yahoo.com' }) });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.paymentEmail, 'other@yahoo.com');
    assert.equal(res.body.linked, false);
    assert.equal(res.body.planId, null);
    assert.ok(queries.find((q) => q.sql.includes('UPDATE customers SET payment_email')), 'the email was still saved');
  } finally {
    db.query = origQuery;
    payments.linkUnmatchedByEmail = origLink;
  }
});

test('payment-email: an empty value clears the email and never links', async () => {
  const queries = [];
  const origQuery = stubDb(queries);
  const origLink = payments.linkUnmatchedByEmail;
  let linkCalled = false;
  payments.linkUnmatchedByEmail = async () => { linkCalled = true; return { linked: false }; };
  try {
    const res = await callPaymentEmail({ cookie: sessionCookie('c1'), body: JSON.stringify({ payment_email: '' }) });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.paymentEmail, null, 'cleared — back to the sign-in email');
    assert.equal(res.body.linked, false);
    assert.equal(linkCalled, false, 'nothing to link when the email is cleared');
    const update = queries.find((q) => q.sql.includes('UPDATE customers SET payment_email'));
    assert.deepEqual(update.params, [null, 'c1']);
  } finally {
    db.query = origQuery;
    payments.linkUnmatchedByEmail = origLink;
  }
});

// --- Whop webhook (POST /api/webhooks/whop) ---
test('whop webhook: no secret set refuses everything (fail closed)', async () => {
  config.whopWebhookSecret = '';
  const req = mockReq({ url: '/api/webhooks/whop', body: '{}' });
  const res = mockRes();
  await routes.handle(req, res);
  assert.equal(res.status, 503);
});

test('whop webhook: bad signature is refused before the body is trusted', async () => {
  config.whopWebhookSecret = 'ws_testsecret';
  const req = mockReq({ url: '/api/webhooks/whop', body: '{"id":"msg_1","type":"payment.succeeded","data":{}}' });
  req.headers['webhook-id'] = 'msg_1';
  req.headers['webhook-timestamp'] = String(Math.floor(Date.now() / 1000));
  req.headers['webhook-signature'] = 'v1,AAAA';
  const res = mockRes();
  await routes.handle(req, res);
  assert.equal(res.status, 401);
});

test('whop webhook: sandbox secret verifies against the sandbox profile', async () => {
  config.whopWebhookSecret = 'ws_prodsecret';
  config.whopSandboxWebhookSecret = 'ws_sandboxsecret';
  const body = '{"id":"msg_sb","type":"payment.succeeded"}'; // no data -> 400 after signature passes
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac('sha256', 'ws_sandboxsecret').update(`msg_sb.${ts}.`).update(Buffer.from(body)).digest('base64');
  const req = mockReq({ url: '/api/webhooks/whop', body });
  req.headers['webhook-id'] = 'msg_sb';
  req.headers['webhook-timestamp'] = ts;
  req.headers['webhook-signature'] = `v1,${sig}`;
  const res = mockRes();
  await routes.handle(req, res);
  assert.equal(res.status, 400, 'signature passed; body rejected for missing data');
  config.whopSandboxWebhookSecret = '';
});
