// Tests for the /api/inbound route in server/src/routes.js:
// a body the server cannot read as JSON is logged (never silent),
// and a genuine processing failure answers 500 so the Worker throws
// and Cloudflare retries the mail instead of silently losing it.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const config = require('../src/config');
const inbound = require('../src/inbound');
const routes = require('../src/routes');

config.inboundSecret = 'test-secret';

// Minimal mock req: an EventEmitter that emits the body then 'end'.
// Minimal mock res: captures status + parsed JSON body.
function mockReq({ method = 'POST', url = '/api/inbound', body = '{}', secret = 'test-secret' } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { 'x-inbound-secret': secret };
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
