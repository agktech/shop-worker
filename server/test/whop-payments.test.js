// Tests for Whop automatic payments (server/src/whop-payments.js):
// Standard Webhooks signature, plan mapping (incl. the hidden $1 test
// plan), email match / unmatched, dedupe, refund and cancellation.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const whop = require('../src/whop-payments');

function fakeDb() {
  const db = {
    customers: [], events: [],
    async query(sql, params = []) {
      if (sql.includes('FROM whop_events WHERE webhook_id=$1')) {
        const rows = db.events.filter((e) => e.webhook_id === params[0]);
        return { rows: sql.includes('SELECT *') ? rows.map((e) => ({ ...e })) : rows.map((e) => ({ webhook_id: e.webhook_id, status: e.status })) };
      }
      if (sql.includes('INSERT INTO whop_events')) {
        const [webhook_id, event_type, payment_id, membership_id, email, amount_cents,
          currency, product_id, variant_id, plan_id, billing_cycle] = params;
        db.events.push({
          webhook_id, event_type, payment_id, membership_id, email, amount_cents, currency,
          product_id, variant_id, plan_id, billing_cycle, status: 'received', customer_id: null,
          received_at: new Date(Date.now() + db.events.length * 1000),
        });
        return { rows: [] };
      }
      if (sql.includes("event_type LIKE 'refund.%'")) {
        return { rows: db.events.filter((e) => e.payment_id === params[0] && e.event_type.startsWith('refund.') && e.status === 'refunded').map((e) => ({ webhook_id: e.webhook_id })) };
      }
      if (sql.includes('SET email=COALESCE')) {
        const e = db.events.find((x) => x.webhook_id === params[2]);
        if (e) { e.email = params[0] || e.email; e.membership_id = params[1] || e.membership_id; }
        return { rows: [] };
      }
      if (sql.includes('UPDATE whop_events SET status=$1')) {
        const e = db.events.find((x) => x.webhook_id === params[2]);
        if (e) { e.status = params[0]; if (params[1]) e.customer_id = params[1]; }
        return { rows: [] };
      }
      if (sql.includes("event_type='payment.succeeded' AND status='unmatched'")) {
        const rows = db.events.filter((e) => e.event_type === 'payment.succeeded' && e.status === 'unmatched' && (e.email || '').toLowerCase() === params[0])
          .sort((a, b) => b.received_at - a.received_at);
        return { rows: rows.length ? [{ webhook_id: rows[0].webhook_id }] : [] };
      }
      if (sql.includes('SELECT customer_id, billing_cycle, payment_id, membership_id FROM whop_events')) {
        const [pid, mid, em] = params;
        const rows = db.events.filter((e) => e.event_type === 'payment.succeeded' && e.customer_id
          && ((pid && e.payment_id === pid) || (mid && e.membership_id === mid)
            || (em && (e.email || '').toLowerCase() === em.toLowerCase())))
          .sort((a, b) => b.received_at - a.received_at);
        return { rows: rows.length ? [{ customer_id: rows[0].customer_id, billing_cycle: rows[0].billing_cycle, payment_id: rows[0].payment_id, membership_id: rows[0].membership_id }] : [] };
      }
      if (sql.includes("UPDATE whop_events SET status='refunded'")) {
        db.events.filter((e) => e.payment_id === params[0] && e.event_type === 'payment.succeeded')
          .forEach((e) => { e.status = 'refunded'; });
        return { rows: [] };
      }
      if (sql.includes("UPDATE whop_events SET status='disputed'")) {
        db.events.filter((e) => e.payment_id === params[0] && e.event_type === 'payment.succeeded').forEach((e) => { e.status = 'disputed'; });
        return { rows: [] };
      }
      if (sql.includes("UPDATE whop_events SET status='cancelled'")) {
        db.events.filter((e) => e.membership_id === params[0] && e.event_type === 'payment.succeeded' && e.status === 'matched')
          .forEach((e) => { e.status = 'cancelled'; });
        return { rows: [] };
      }
      if (sql.includes('UPDATE whop_events SET customer_id=$1')) {
        const e = db.events.find((x) => x.webhook_id === params[1]);
        if (e) { e.customer_id = params[0]; e.status = 'matched'; }
        return { rows: [] };
      }
      if (sql.includes('LOWER(payment_email)')) {
        const c = db.customers.find((x) => (x.payment_email || '').toLowerCase() === params[0]);
        return { rows: c ? [{ id: c.id, email: c.email, status: c.status }] : [] };
      }
      if (sql.includes('LOWER(email)')) {
        const c = db.customers.find((x) => x.email.toLowerCase() === params[0]);
        return { rows: c ? [{ id: c.id, email: c.email, status: c.status }] : [] };
      }
      if (sql.includes('FROM customers WHERE id=$1')) {
        const c = db.customers.find((x) => x.id === params[0]);
        return { rows: c ? [{ id: c.id, email: c.email, status: c.status }] : [] };
      }
      if (sql.includes('UPDATE customers SET plan_id=$1')) {
        const c = db.customers.find((x) => x.id === params[4]);
        if (c) { c.plan_id = params[0]; c.status = 'active'; c.billing_cycle = params[1]; c.paid_until = params[2]; c.grace_until = params[3]; }
        return { rows: [] };
      }
      if (sql.includes('SET paid_until=$1, grace_until=$2')) {
        const c = db.customers.find((x) => x.id === params[2]);
        if (c) { c.paid_until = params[0]; c.grace_until = params[1]; }
        return { rows: [] };
      }
      if (sql.includes('LEFT JOIN customers')) {
        return { rows: [...db.events].sort((a, b) => b.received_at - a.received_at).map((e) => ({ ...e, price_cents: e.amount_cents })) };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 90)}`);
    },
  };
  return db;
}

function addShop(db, over = {}) {
  const shop = { id: 'c1', email: 'shop@gmail.com', status: 'trial', plan_id: 'trial', billing_cycle: 'monthly', paid_until: null, grace_until: null, payment_email: null, ...over };
  db.customers.push(shop);
  return shop;
}

function paymentEvent(over = {}) {
  return {
    id: 'msg_1', type: 'payment.succeeded', timestamp: '2026-12-16T10:00:00Z',
    data: {
      id: 'pay_1', membership_id: 'mem_1', customer_email: 'shop@gmail.com',
      product_id: 'prod_shopworker', variant_id: 'plan_regular',
      total: { amount: '18.00', currency: 'usd', decimals: 2 },
      paid_at: '2026-12-16T10:00:00.000Z', status: 'paid',
      line_items: [{ product_id: 'prod_shopworker', product_title: 'Shop Worker', variant_id: 'plan_regular' }],
      ...over,
    },
  };
}

function fakeWhopApi(over = {}) {
  return async (url) => {
    const isMembership = url.includes('/memberships/');
    const body = isMembership
      ? { id: 'mem_1', status: 'active', variant_id: 'plan_regular', product_id: 'prod_shopworker' }
      : { id: 'pay_1', status: 'paid', substatus: 'succeeded', membership_id: 'mem_1', customer_email: 'shop@gmail.com', product_id: 'prod_shopworker', variant_id: 'plan_regular', total: { amount: '18.00' }, refunded_amount: { amount: '0.00' }, line_items: [{ product_id: 'prod_shopworker', product_title: 'Shop Worker', variant_id: 'plan_regular' }] };
    return { ok: true, status: 200, json: async () => ({ ...body, ...(isMembership ? over.membership : over.payment) }) };
  };
}
const OPTS = { regularPlanIds: 'plan_regular', plusPlanIds: 'plan_plus', testPlanIds: 'plan_test1', apiKey: 'test-key', fetchImpl: fakeWhopApi() };

test('signature: Whop docs example verifies (ws_ secret is the literal key)', () => {
  const secret = 'ws_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  // Body from the docs example is elided there; sign our own body the
  // documented way and check the same construction verifies.
  const body = JSON.stringify({ id: 'msg_x', type: 'payment.succeeded', data: {} });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac('sha256', secret).update(`msg_x.${ts}.`).update(Buffer.from(body)).digest('base64');
  const headers = { 'webhook-id': 'msg_x', 'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}` };
  assert.equal(whop.verifyWhopSignature(secret, Buffer.from(body), headers).ok, true);
  assert.equal(whop.verifyWhopSignature(secret, Buffer.from(body + ' '), headers).ok, false, 'tampered body fails');
  assert.equal(whop.verifyWhopSignature('ws_wrong', Buffer.from(body), headers).ok, false, 'wrong secret fails');
  const staleTs = String(Math.floor(Date.now() / 1000) - 400);
  const staleSig = crypto.createHmac('sha256', secret).update(`msg_x.${staleTs}.`).update(Buffer.from(body)).digest('base64');
  assert.equal(whop.verifyWhopSignature(secret, Buffer.from(body), { 'webhook-id': 'msg_x', 'webhook-timestamp': staleTs, 'webhook-signature': `v1,${staleSig}` }).reason, 'stale webhook');
  assert.equal(whop.verifyWhopSignature('', Buffer.from(body), headers).status, 503, 'no secret fails closed');
  assert.equal(whop.verifyWhopSignature(secret, Buffer.from(body), {}).ok, false, 'missing headers fail');
});

test('money + mapping: plan IDs win, $1 only via test plan ID, price fallback needs Shop Worker product', () => {
  assert.equal(whop.moneyToCents({ amount: '18.00' }), 1800);
  assert.equal(whop.moneyToCents(1), 100);
  assert.equal(whop.moneyToCents(null), null);
  assert.deepEqual(whop.mappingForEvent(paymentEvent().data, OPTS), { planId: 'regular', billingCycle: 'monthly' });
  const testPay = paymentEvent({ variant_id: 'plan_test1', total: { amount: '1.00' } }).data;
  assert.deepEqual(whop.mappingForEvent(testPay, OPTS), { planId: 'regular', billingCycle: 'monthly', test: true });
  assert.equal(whop.mappingForEvent(testPay, { regularPlanIds: 'plan_regular' }), null, '$1 never maps by price');
  const other = paymentEvent({ variant_id: 'plan_other', product_id: 'prod_other', line_items: [{ product_title: 'Notion Template' }] }).data;
  assert.equal(whop.mappingForEvent(other, OPTS), null, 'a random $18 sale of something else maps to nothing');
});

test('payment.succeeded: matching email turns on Regular; redelivery is a duplicate', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  const res = await whop.processWhopEvent(db, paymentEvent(), OPTS);
  assert.equal(res.action, 'activated');
  assert.equal(shop.plan_id, 'regular');
  assert.equal(shop.status, 'active');
  assert.equal(new Date(shop.paid_until).toISOString(), '2027-01-16T10:00:00.000Z');
  const again = await whop.processWhopEvent(db, paymentEvent(), OPTS);
  assert.equal(again.duplicate, true);
  assert.equal(db.events.length, 1);
});

test('payment.succeeded: $1 hidden test plan turns on Regular and is flagged test', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  const res = await whop.processWhopEvent(db, paymentEvent({ variant_id: 'plan_test1', total: { amount: '1.00' } }), { ...OPTS, fetchImpl: fakeWhopApi({ payment: { variant_id: 'plan_test1', total: { amount: '1.00' }, line_items: [{ product_id: 'prod_test', product_title: 'Shop Worker Test', variant_id: 'plan_test1' }] } }) });
  assert.equal(res.action, 'activated');
  assert.equal(res.test, true);
  assert.equal(shop.status, 'active');
});

test('payment.succeeded: unknown email unmatched, no customer invented; payment email matches', async () => {
  const db = fakeDb();
  addShop(db, { payment_email: 'other@yahoo.com' });
  const miss = await whop.processWhopEvent(db, paymentEvent({ customer_email: 'stranger@gmail.com' }), { ...OPTS, fetchImpl: fakeWhopApi({ payment: { customer_email: 'stranger@gmail.com' } }) });
  assert.equal(miss.action, 'unmatched');
  assert.equal(db.customers.length, 1);
  const hit = await whop.processWhopEvent(db, { ...paymentEvent({ customer_email: 'other@yahoo.com' }), id: 'msg_2' }, { ...OPTS, fetchImpl: fakeWhopApi({ payment: { customer_email: 'other@yahoo.com' } }) });
  assert.equal(hit.action, 'activated');
});

test('refund: ends paid period with grace; refund before payment stops activation', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  await whop.processWhopEvent(db, paymentEvent(), OPTS);
  const refund = { id: 'msg_r', type: 'refund.created', data: { id: 'rf_1', status: 'succeeded', amount: 18, payment: { id: 'pay_1', user: { email: 'shop@gmail.com' } } } };
  const res = await whop.processWhopEvent(db, refund, OPTS);
  assert.equal(res.action, 'refunded');
  assert.ok(new Date(shop.paid_until).getTime() <= Date.now() + 1000);
  assert.equal(db.events.find((e) => e.event_type === 'payment.succeeded').status, 'refunded');

  const db2 = fakeDb();
  const shop2 = addShop(db2);
  await whop.processWhopEvent(db2, refund, OPTS);
  const later = await whop.processWhopEvent(db2, paymentEvent(), OPTS);
  assert.equal(later.action, 'refunded');
  assert.equal(shop2.plan_id, 'trial');
});

test('membership cancel-at-period-end keeps dates; deactivated ends paid period', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  await whop.processWhopEvent(db, paymentEvent(), OPTS);
  const paidBefore = shop.paid_until;
  const cancel = { id: 'msg_c', type: 'membership.updated', data: { id: 'mem_1', status: 'active', cancel_at_period_end: true, product_id: 'prod_shopworker', variant_id: 'plan_regular' } };
  const res = await whop.processWhopEvent(db, cancel, OPTS);
  assert.equal(res.action, 'cancelled');
  assert.equal(shop.paid_until, paidBefore, 'paid period runs on');

  const gone = { id: 'msg_d', type: 'membership.updated', data: { id: 'mem_1', status: 'canceled', product_id: 'prod_shopworker', variant_id: 'plan_regular' } };
  const res2 = await whop.processWhopEvent(db, gone, OPTS);
  assert.equal(res2.action, 'cancelled');
  assert.ok(new Date(shop.paid_until).getTime() <= Date.now() + 1000, 'access ended now, grace kept');
});

test('admin link + payment-email link turn on an unmatched Whop payment', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  await whop.processWhopEvent(db, paymentEvent({ customer_email: 'other@yahoo.com' }), { ...OPTS, fetchImpl: fakeWhopApi({ payment: { customer_email: 'other@yahoo.com' } }) });
  const res = await whop.linkUnmatchedByEmail(db, shop, 'other@yahoo.com');
  assert.equal(res.linked, true);
  assert.equal(shop.status, 'active');
  const rows = await whop.listWhopEvents(db);
  assert.equal(rows[0].status, 'matched');
});

test('API verification: no API key records but does NOT activate; API saying unpaid blocks activation', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  const noKey = await whop.processWhopEvent(db, paymentEvent(), { regularPlanIds: 'plan_regular' });
  assert.equal(noKey.action, 'unmatched');
  assert.match(noKey.reason, /API key is not set/);
  assert.equal(shop.plan_id, 'trial');
  // Redelivery after the key is set reprocesses the unmatched event.
  const retry = await whop.processWhopEvent(db, paymentEvent(), OPTS);
  assert.equal(retry.action, 'activated');
  assert.equal(shop.status, 'active');

  const db2 = fakeDb();
  const shop2 = addShop(db2);
  const unpaid = await whop.processWhopEvent(db2, paymentEvent(), { ...OPTS, fetchImpl: fakeWhopApi({ payment: { status: 'pending', substatus: 'pending' } }) });
  assert.equal(unpaid.action, 'unmatched');
  assert.match(unpaid.reason, /Whop API says payment status/);
  assert.equal(shop2.plan_id, 'trial');
});

test('legacy event names normalize; dispute ends the paid period', async () => {
  assert.equal(whop.normalizeEventType('membership.went_valid'), 'membership.activated');
  assert.equal(whop.normalizeEventType('membership.went_invalid'), 'membership.deactivated');
  const db = fakeDb();
  const shop = addShop(db);
  await whop.processWhopEvent(db, paymentEvent(), OPTS);
  const res = await whop.processWhopEvent(db, { id: 'msg_x', type: 'dispute.created', data: { id: 'dp_1', payment: { id: 'pay_1' } } }, OPTS);
  assert.equal(res.action, 'disputed');
  assert.ok(new Date(shop.paid_until).getTime() <= Date.now() + 1000);
});

test('sandbox shapes: refund with payment_id field + pending status ends paid period; immediate cancel by email fallback', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  await whop.processWhopEvent(db, paymentEvent(), OPTS);
  assert.equal(shop.status, 'active');
  const res = await whop.processWhopEvent(db, { id: 'msg_rf2', type: 'refund.created', data: { id: 'rf_2', status: 'pending', payment_id: 'pay_1', membership_id: 'mem_1', amount: { amount: '18.00' } } }, OPTS);
  assert.equal(res.action, 'refunded');
  assert.ok(new Date(shop.paid_until).getTime() <= Date.now() + 1000, 'paid period ended');
  assert.ok(new Date(shop.grace_until).getTime() > Date.now(), 'grace kept');

  const db2 = fakeDb();
  const shop2 = addShop(db2);
  await whop.processWhopEvent(db2, paymentEvent(), OPTS);
  const cancel = await whop.processWhopEvent(db2, { id: 'msg_cx', type: 'membership.updated', data: { id: 'mem_unknown', status: 'cancelled', cancel_at_period_end: false, customer_email: 'shop@gmail.com' } }, OPTS);
  assert.equal(cancel.action, 'cancelled');
  assert.ok(new Date(shop2.paid_until).getTime() <= Date.now() + 1000);
});
