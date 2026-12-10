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
