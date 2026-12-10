// Tests for Gumroad automatic payments (server/src/payments.js):
// price -> plan mapping, Ping signature verification, dedupe, email
// match / unmatched, test handling is in routes.test.js (the route
// checks it before calling this module), refunds and cancellations.
// The fake DB below is in-memory and matches on the same SQL the
// module sends, like diagnostics.test.js does.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const payments = require('../src/payments');

function fakeDb() {
  const db = {
    customers: [], // { id, email, status, plan_id, billing_cycle, paid_until, grace_until, shop_name, name }
    sales: [], // gumroad_sales rows
    async query(sql, params = []) {
      if (sql.includes('FROM gumroad_sales WHERE sale_id=$1 AND event=$2')) {
        const rows = db.sales.filter((s) => s.sale_id === params[0] && s.event === params[1]);
        return { rows: rows.map((s) => ({ sale_id: s.sale_id })) };
      }
      if (sql.includes('INSERT INTO gumroad_sales')) {
        const [sale_id, event, email, full_name, price_cents, product_id, product_name,
          subscription_id, resource_name, plan_id, billing_cycle, status] = params;
        // Distinct timestamps (1s apart) so "newest first" is testable:
        // two inserts in the same millisecond would tie in this fake DB.
        db.sales.push({
          sale_id, event, email, full_name, price_cents, product_id, product_name,
          subscription_id, resource_name, plan_id, billing_cycle, status,
          received_at: new Date(Date.now() + db.sales.length * 1000),
        });
        return { rows: [] };
      }
      if (sql.includes("event='refund'")) {
        const rows = db.sales.filter((s) => s.sale_id === params[0] && s.event === 'refund');
        return { rows: rows.map((s) => ({ sale_id: s.sale_id })) };
      }
      // Newest unmatched sale for one buyer email (linkUnmatchedByEmail).
      // This check comes before the LOWER(email) customer check below:
      // the query contains LOWER(email) too, but it is about sales.
      if (sql.includes("status='unmatched'")) {
        const matches = db.sales
          .filter((s) => s.event === 'sale' && s.status === 'unmatched' && s.email.toLowerCase() === params[0])
          .sort((a, b) => b.received_at - a.received_at);
        return { rows: matches.length ? [{ sale_id: matches[0].sale_id }] : [] };
      }
      if (sql.includes('LOWER(payment_email)')) {
        const c = db.customers.find((x) => (x.payment_email || '').toLowerCase() === params[0]);
        return { rows: c ? [{ id: c.id, email: c.email, status: c.status }] : [] };
      }
      if (sql.includes('LOWER(email)')) {
        const c = db.customers.find((x) => x.email.toLowerCase() === params[0]);
        return { rows: c ? [{ id: c.id, email: c.email, status: c.status }] : [] };
      }
      if (sql.includes('UPDATE customers SET plan_id=$1')) {
        const c = db.customers.find((x) => x.id === params[4]);
        if (c) {
          c.plan_id = params[0]; c.status = 'active'; c.billing_cycle = params[1];
          c.paid_until = params[2]; c.grace_until = params[3];
        }
        return { rows: [] };
      }
      if (sql.includes("status='matched'")) {
        const s = db.sales.find((x) => x.sale_id === params[3] && x.event === 'sale');
        if (s) { s.customer_id = params[0]; s.plan_id = params[1]; s.billing_cycle = params[2]; s.status = 'matched'; }
        return { rows: [] };
      }
      if (sql.includes("status='refunded'")) {
        const s = db.sales.find((x) => x.sale_id === params[0] && x.event === 'sale');
        if (s) s.status = 'refunded';
        return { rows: [] };
      }
      if (sql.includes('SET paid_until=$1, grace_until=$2')) {
        const c = db.customers.find((x) => x.id === params[2]);
        if (c) { c.paid_until = params[0]; c.grace_until = params[1]; }
        return { rows: [] };
      }
      if (sql.includes('SELECT customer_id, billing_cycle, plan_id FROM gumroad_sales')) {
        const s = db.sales.find((x) => x.sale_id === params[0] && x.event === 'sale');
        return { rows: s ? [{ customer_id: s.customer_id || null, billing_cycle: s.billing_cycle || null, plan_id: s.plan_id || null }] : [] };
      }
      if (sql.includes('SELECT customer_id FROM gumroad_sales')) {
        const s = db.sales.find((x) => x.sale_id === params[0] && x.event === 'sale');
        return { rows: s ? [{ customer_id: s.customer_id || null }] : [] };
      }
      if (sql.includes("status='cancelled'")) {
        const s = db.sales.find((x) => x.sale_id === params[0] && x.event === 'sale');
        if (s) s.status = 'cancelled';
        return { rows: [] };
      }
      if (sql.includes('SELECT * FROM gumroad_sales')) {
        const s = db.sales.find((x) => x.sale_id === params[0] && x.event === 'sale');
        return { rows: s ? [{ ...s }] : [] };
      }
      if (sql.includes('FROM customers WHERE id=$1')) {
        const c = db.customers.find((x) => x.id === params[0]);
        return { rows: c ? [{ id: c.id, email: c.email, status: c.status }] : [] };
      }
      if (sql.includes('LEFT JOIN customers')) {
        const rows = [...db.sales].sort((a, b) => b.received_at - a.received_at).map((s) => {
          const c = db.customers.find((x) => x.id === s.customer_id);
          return {
            ...s, customer_id: s.customer_id || null,
            shop_name: c?.shop_name || null, customer_name: c?.name || null, customer_email: c?.email || null,
          };
        });
        return { rows };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 90)}`);
    },
  };
  return db;
}

function saleFields(over = {}) {
  return {
    sale_id: 'sale-1', sale_timestamp: '2026-12-10T10:00:00Z',
    email: 'shop@gmail.com', full_name: 'Shop Owner',
    product_id: 'prod-1', product_name: 'Shop Worker',
    price: '1800', resource_name: 'sale', refunded: 'false', test: 'false',
    ...over,
  };
}

function addShop(db, over = {}) {
  const shop = {
    id: 'c1', email: 'shop@gmail.com', status: 'trial', plan_id: 'trial',
    billing_cycle: 'monthly', paid_until: null, grace_until: null,
    payment_email: null, shop_name: 'Test Shop', name: 'Shop Owner', ...over,
  };
  db.customers.push(shop);
  return shop;
}

// --- price -> plan ---

test('planForPrice: all four prices map, anything else is null', () => {
  assert.deepEqual(payments.planForPrice(1800), { planId: 'regular', billingCycle: 'monthly' });
  assert.deepEqual(payments.planForPrice(3600), { planId: 'plus', billingCycle: 'monthly' });
  assert.deepEqual(payments.planForPrice(21600), { planId: 'regular', billingCycle: 'yearly' });
  assert.deepEqual(payments.planForPrice(43200), { planId: 'plus', billingCycle: 'yearly' });
  assert.equal(payments.planForPrice(9999), null, 'unknown price maps to nothing — never guess');
  assert.equal(payments.planForPrice(0), null);
  assert.equal(payments.planForPrice('abc'), null, 'not a number');
  assert.deepEqual(payments.planForPrice('1800'), { planId: 'regular', billingCycle: 'monthly' }, 'string cents from the form body work');
});

test('paidUntilFrom + graceUntilFrom: monthly 1 month + 3 days, yearly 1 year + 31 days', () => {
  const saleDate = '2026-12-10T10:00:00Z';
  const monthlyPaid = payments.paidUntilFrom(saleDate, 'monthly');
  assert.equal(monthlyPaid.toISOString(), '2027-01-10T10:00:00.000Z');
  assert.equal(payments.graceUntilFrom(monthlyPaid, 'monthly').toISOString(), '2027-01-13T10:00:00.000Z');
  const yearlyPaid = payments.paidUntilFrom(saleDate, 'yearly');
  assert.equal(yearlyPaid.toISOString(), '2027-12-10T10:00:00.000Z');
  assert.equal(payments.graceUntilFrom(yearlyPaid, 'yearly').toISOString(), '2028-01-10T10:00:00.000Z');
});

// --- signature ---

function sign(secret, body, tSeconds) {
  const t = tSeconds ?? Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.`).update(Buffer.from(body)).digest('hex');
  return `t=${t},v1=${v1}`;
}

test('verifySignature: a correctly signed ping passes', () => {
  const body = 'sale_id=sale-1&email=shop%40gmail.com&price=1800';
  const header = sign('ping-secret', body);
  assert.deepEqual(payments.verifySignature('ping-secret', Buffer.from(body), header), { ok: true });
});

test('verifySignature: tampered body, wrong secret, missing header and stale time all fail', () => {
  const body = 'sale_id=sale-1&email=shop%40gmail.com&price=1800';
  const good = sign('ping-secret', body);
  assert.equal(payments.verifySignature('ping-secret', Buffer.from(body + '&x=1'), good).ok, false, 'body changed after signing');
  assert.equal(payments.verifySignature('wrong-secret', Buffer.from(body), good).ok, false, 'wrong secret');
  assert.equal(payments.verifySignature('ping-secret', Buffer.from(body), undefined).ok, false, 'no header at all');
  assert.equal(payments.verifySignature('ping-secret', Buffer.from(body), 'not-a-signature').ok, false, 'malformed header');
  const stale = sign('ping-secret', body, Math.floor(Date.now() / 1000) - 400);
  const staleRes = payments.verifySignature('ping-secret', Buffer.from(body), stale);
  assert.equal(staleRes.ok, false, 'older than 5 minutes');
  assert.equal(staleRes.reason, 'stale ping');
});

test('verifySignature: no secret set accepts the ping but says it is unsigned', () => {
  const res = payments.verifySignature('', Buffer.from('sale_id=x'), undefined);
  assert.equal(res.ok, true);
  assert.equal(res.unsigned, true);
});

test('parsePingBody: form-encoded body becomes fields', () => {
  const f = payments.parsePingBody('sale_id=sale-1&email=shop%40gmail.com&price=1800&refunded=false');
  assert.equal(f.sale_id, 'sale-1');
  assert.equal(f.email, 'shop@gmail.com');
  assert.equal(f.price, '1800');
  assert.equal(f.refunded, 'false');
});

test('eventFor: refunded, cancellation and plain sale', () => {
  assert.equal(payments.eventFor({ refunded: 'true', resource_name: 'sale' }), 'refund');
  assert.equal(payments.eventFor({ refunded: 'false', resource_name: 'cancellation' }), 'cancellation');
  assert.equal(payments.eventFor({ refunded: 'false', resource_name: 'subscription_ended' }), 'cancellation');
  assert.equal(payments.eventFor({ refunded: 'false', resource_name: 'sale' }), 'sale');
});

// --- sale: match, unmatched, dedupe, unknown price ---

test('processPing sale: matching email turns on Regular monthly with paid-until', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  const res = await payments.processPing(db, saleFields());
  assert.equal(res.ok, true);
  assert.equal(res.action, 'activated');
  assert.equal(res.planId, 'regular');
  assert.equal(res.billingCycle, 'monthly');
  assert.equal(res.customerId, 'c1');
  assert.equal(shop.plan_id, 'regular');
  assert.equal(shop.status, 'active');
  assert.equal(new Date(shop.paid_until).toISOString(), '2027-01-10T10:00:00.000Z');
  assert.equal(new Date(shop.grace_until).toISOString(), '2027-01-13T10:00:00.000Z');
  const row = db.sales.find((s) => s.sale_id === 'sale-1' && s.event === 'sale');
  assert.equal(row.status, 'matched');
  assert.equal(row.customer_id, 'c1');
  assert.equal(row.plan_id, 'regular');
});

test('processPing sale: yearly price turns on Plus yearly', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  const res = await payments.processPing(db, saleFields({ price: '43200' }));
  assert.equal(res.planId, 'plus');
  assert.equal(res.billingCycle, 'yearly');
  assert.equal(new Date(shop.paid_until).toISOString(), '2027-12-10T10:00:00.000Z');
  assert.equal(new Date(shop.grace_until).toISOString(), '2028-01-10T10:00:00.000Z');
});

test('processPing sale: unknown email is unmatched and creates NO customer', async () => {
  const db = fakeDb();
  addShop(db);
  const res = await payments.processPing(db, saleFields({ email: 'stranger@gmail.com' }));
  assert.equal(res.ok, true);
  assert.equal(res.action, 'unmatched');
  assert.equal(db.customers.length, 1, 'no customer was invented from the payment');
  const row = db.sales.find((s) => s.sale_id === 'sale-1');
  assert.equal(row.status, 'unmatched');
  assert.equal(row.customer_id, undefined);
});

test('processPing sale: same ping twice is a duplicate — the plan is set once', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  const first = await payments.processPing(db, saleFields());
  assert.equal(first.action, 'activated');
  const paidOnce = shop.paid_until;
  const second = await payments.processPing(db, saleFields());
  assert.equal(second.ok, true);
  assert.equal(second.duplicate, true);
  assert.equal(db.sales.filter((s) => s.event === 'sale').length, 1, 'only one sale row');
  assert.equal(shop.paid_until, paidOnce, 'the plan was not re-set');
});

test('processPing sale: unknown price is unmatched and turns nothing on', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  const res = await payments.processPing(db, saleFields({ price: '9999' }));
  assert.equal(res.action, 'unmatched');
  assert.match(res.reason, /unknown price/);
  assert.equal(shop.plan_id, 'trial', 'plan untouched');
  assert.equal(db.sales[0].plan_id, null);
});

test('processPing sale: a blocked shop is NOT activated by paying', async () => {
  const db = fakeDb();
  const shop = addShop(db, { status: 'blocked' });
  const res = await payments.processPing(db, saleFields());
  assert.equal(res.action, 'unmatched');
  assert.match(res.reason, /blocked/);
  assert.equal(shop.plan_id, 'trial');
  assert.equal(shop.status, 'blocked');
});

test('processPing: missing sale_id or email is rejected, never crashes', async () => {
  const db = fakeDb();
  assert.equal((await payments.processPing(db, {})).ok, false);
  assert.equal((await payments.processPing(db, { sale_id: 'x' })).ok, false);
  assert.equal((await payments.processPing(db, { email: 'a@b.com' })).ok, false);
  assert.equal(db.sales.length, 0, 'nothing stored');
});

// --- refund ---

test('processPing refund: sale then refund ends the paid period but keeps the grace', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  await payments.processPing(db, saleFields());
  assert.equal(shop.status, 'active');
  const before = Date.now();
  const res = await payments.processPing(db, saleFields({ refunded: 'true' }));
  assert.equal(res.ok, true);
  assert.equal(res.action, 'refunded');
  const saleRow = db.sales.find((s) => s.sale_id === 'sale-1' && s.event === 'sale');
  assert.equal(saleRow.status, 'refunded');
  const paidMs = new Date(shop.paid_until).getTime();
  assert.ok(paidMs >= before && paidMs <= Date.now() + 1000, 'paid period ends now');
  const graceMs = new Date(shop.grace_until).getTime();
  assert.ok(Math.abs(graceMs - (paidMs + 3 * 86400000)) < 2000, 'grace is 3 days for monthly');
  assert.equal(shop.status, 'active', 'still active through the grace');
});

test('processPing refund: refund arriving BEFORE the sale stops the sale activating', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  const refundFirst = await payments.processPing(db, saleFields({ refunded: 'true' }));
  assert.equal(refundFirst.action, 'refunded');
  assert.equal(refundFirst.note, 'sale not seen yet');
  const saleLater = await payments.processPing(db, saleFields());
  assert.equal(saleLater.action, 'refunded', 'the sale does not activate a refunded payment');
  assert.equal(shop.plan_id, 'trial', 'plan untouched');
  const saleRow = db.sales.find((s) => s.sale_id === 'sale-1' && s.event === 'sale');
  assert.equal(saleRow.status, 'refunded');
});

test('processPing refund: a refund ping is NOT a duplicate of its sale (same sale_id)', async () => {
  const db = fakeDb();
  addShop(db);
  await payments.processPing(db, saleFields());
  const refund = await payments.processPing(db, saleFields({ refunded: 'true' }));
  assert.equal(refund.duplicate, undefined, 'refund is its own event, not a dupe');
  assert.equal(db.sales.length, 2, 'sale row + refund row');
});

// --- cancellation ---

test('processPing cancellation: plan stays on until the paid period ends', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  await payments.processPing(db, saleFields());
  const paidBefore = shop.paid_until;
  const res = await payments.processPing(db, saleFields({ resource_name: 'subscription_ended' }));
  assert.equal(res.ok, true);
  assert.equal(res.action, 'cancelled');
  assert.equal(shop.status, 'active', 'still active — the paid period runs on');
  assert.equal(shop.paid_until, paidBefore, 'paid-until untouched');
  const saleRow = db.sales.find((s) => s.sale_id === 'sale-1' && s.event === 'sale');
  assert.equal(saleRow.status, 'cancelled', 'marked as not renewing');
});

// --- admin: link + list ---

test('linkSale: an unmatched sale links to a shop and turns on the plan', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  await payments.processPing(db, saleFields({ email: 'stranger@gmail.com' }));
  const res = await payments.linkSale(db, 'sale-1', 'c1');
  assert.equal(res.ok, true);
  assert.equal(res.action, 'activated');
  assert.equal(res.planId, 'regular');
  assert.equal(shop.status, 'active');
  const row = db.sales.find((s) => s.sale_id === 'sale-1' && s.event === 'sale');
  assert.equal(row.status, 'matched');
  assert.equal(row.customer_id, 'c1');
});

test('linkSale: already linked, unknown sale, unknown customer, blocked customer all fail', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  await payments.processPing(db, saleFields({ email: 'stranger@gmail.com' }));
  await payments.linkSale(db, 'sale-1', 'c1');
  assert.equal((await payments.linkSale(db, 'sale-1', 'c1')).ok, false, 'already linked');
  assert.equal((await payments.linkSale(db, 'no-such-sale', 'c1')).reason, 'sale not found');
  assert.equal((await payments.linkSale(db, 'sale-1', 'no-such-customer')).reason, 'sale is already linked');
  const db2 = fakeDb();
  addShop(db2);
  await payments.processPing(db2, saleFields({ price: '9999' }));
  assert.equal((await payments.linkSale(db2, 'sale-1', 'c1')).reason, 'cannot map this price to a plan');
  const db3 = fakeDb();
  addShop(db3);
  await payments.processPing(db3, saleFields({ email: 'stranger@gmail.com' }));
  assert.equal((await payments.linkSale(db3, 'sale-1', 'ghost')).reason, 'customer not found');
  const db4 = fakeDb();
  addShop(db4, { status: 'blocked' });
  await payments.processPing(db4, saleFields({ email: 'stranger@gmail.com' }));
  assert.equal((await payments.linkSale(db4, 'sale-1', 'c1')).reason, 'customer is blocked');
});

test('listSales: newest first with the matched shop name', async () => {
  const db = fakeDb();
  addShop(db);
  await payments.processPing(db, saleFields({ sale_id: 'sale-1' }));
  await payments.processPing(db, saleFields({ sale_id: 'sale-2', email: 'stranger@gmail.com' }));
  const rows = await payments.listSales(db);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].sale_id, 'sale-2', 'newest first');
  assert.equal(rows[1].sale_id, 'sale-1');
  assert.equal(rows[1].shop_name, 'Test Shop', 'matched shop name flows through');
  assert.equal(rows[1].customer_email, 'shop@gmail.com');
  assert.equal(rows[0].shop_name, null, 'unmatched sale has no shop');
});

// --- payment email (10 Dec 2026) ---
// A shop can pay on Gumroad with a different email from the one they
// signed in with. The Ping matches either email, and saving the payment
// email links a sale they already made with it.

test('parsePaymentEmail: a real email is trimmed and lowercased, empty clears, junk fails', () => {
  assert.equal(payments.parsePaymentEmail('Shop@Gmail.com'), 'shop@gmail.com');
  assert.equal(payments.parsePaymentEmail('  other@yahoo.com  '), 'other@yahoo.com');
  assert.equal(payments.parsePaymentEmail(''), null, 'empty clears it — back to the sign-in email');
  assert.equal(payments.parsePaymentEmail('   '), null, 'spaces only clears it');
  assert.equal(payments.parsePaymentEmail(null), null);
  assert.equal(payments.parsePaymentEmail(undefined), null);
  assert.equal(payments.parsePaymentEmail('not-an-email'), false);
  assert.equal(payments.parsePaymentEmail('a@b'), false, 'no dot in the domain');
  assert.equal(payments.parsePaymentEmail('a b@c.com'), false, 'spaces inside');
  assert.equal(payments.parsePaymentEmail('@c.com'), false, 'nothing before @');
});

test('processPing sale: a sale matching only the saved payment email turns on the plan', async () => {
  const db = fakeDb();
  const shop = addShop(db, { payment_email: 'other@yahoo.com' });
  const res = await payments.processPing(db, saleFields({ email: 'other@yahoo.com' }));
  assert.equal(res.ok, true);
  assert.equal(res.action, 'activated');
  assert.equal(res.customerId, 'c1');
  assert.equal(shop.plan_id, 'regular');
  assert.equal(shop.status, 'active');
});

test('processPing sale: the sign-in email still works when a different payment email is saved', async () => {
  const db = fakeDb();
  const shop = addShop(db, { payment_email: 'other@yahoo.com' });
  const res = await payments.processPing(db, saleFields());
  assert.equal(res.action, 'activated');
  assert.equal(res.customerId, 'c1');
  assert.equal(shop.plan_id, 'regular');
});

test('processPing sale: matching neither email stays unmatched', async () => {
  const db = fakeDb();
  addShop(db, { payment_email: 'other@yahoo.com' });
  const res = await payments.processPing(db, saleFields({ email: 'third@gmail.com' }));
  assert.equal(res.action, 'unmatched');
  assert.equal(db.sales[0].status, 'unmatched');
});

test('processPing sale: the payment-email match is case-insensitive', async () => {
  const db = fakeDb();
  addShop(db, { payment_email: 'Other@Yahoo.com' });
  const res = await payments.processPing(db, saleFields({ email: 'OTHER@yahoo.com' }));
  assert.equal(res.action, 'activated');
  assert.equal(res.customerId, 'c1');
});

test('processPing sale: a sign-in match wins over another shop\'s payment email', async () => {
  const db = fakeDb();
  const a = addShop(db, { id: 'c1', email: 'shop@gmail.com', payment_email: 'shared@gmail.com' });
  const b = addShop(db, { id: 'c2', email: 'shared@gmail.com' });
  const res = await payments.processPing(db, saleFields({ email: 'shared@gmail.com' }));
  assert.equal(res.customerId, 'c2', 'the shop that signed in with it gets the plan');
  assert.equal(b.plan_id, 'regular');
  assert.equal(a.plan_id, 'trial', 'the other shop is untouched');
});

test('processPing sale: a blocked shop is NOT activated through its payment email either', async () => {
  const db = fakeDb();
  const shop = addShop(db, { status: 'blocked', payment_email: 'other@yahoo.com' });
  const res = await payments.processPing(db, saleFields({ email: 'other@yahoo.com' }));
  assert.equal(res.action, 'unmatched');
  assert.match(res.reason, /blocked/);
  assert.equal(shop.plan_id, 'trial');
});

test('linkUnmatchedByEmail: saving the payment email links a prior unmatched sale and turns on the plan', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  await payments.processPing(db, saleFields({ email: 'other@yahoo.com' }));
  assert.equal(db.sales[0].status, 'unmatched');
  const res = await payments.linkUnmatchedByEmail(db, shop, 'other@yahoo.com');
  assert.equal(res.linked, true);
  assert.equal(res.planId, 'regular');
  assert.equal(res.billingCycle, 'monthly');
  assert.equal(shop.status, 'active');
  assert.equal(db.sales[0].status, 'matched');
  assert.equal(db.sales[0].customer_id, 'c1');
});

test('linkUnmatchedByEmail: no unmatched sale with that email links nothing', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  const res = await payments.linkUnmatchedByEmail(db, shop, 'other@yahoo.com');
  assert.equal(res.linked, false);
  assert.equal(shop.plan_id, 'trial');
});

test('linkUnmatchedByEmail: with several unmatched sales it links the newest one only', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  await payments.processPing(db, saleFields({ sale_id: 'sale-old', email: 'other@yahoo.com', price: '1800' }));
  await payments.processPing(db, saleFields({ sale_id: 'sale-new', email: 'other@yahoo.com', price: '3600' }));
  const res = await payments.linkUnmatchedByEmail(db, shop, 'other@yahoo.com');
  assert.equal(res.linked, true);
  assert.equal(res.planId, 'plus', 'the newest sale wins');
  assert.equal(db.sales.find((s) => s.sale_id === 'sale-new').status, 'matched');
  assert.equal(db.sales.find((s) => s.sale_id === 'sale-old').status, 'unmatched', 'the older one stays for the owner');
});

test('linkUnmatchedByEmail: an unmatched sale with an unknown price is not linked', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  await payments.processPing(db, saleFields({ email: 'other@yahoo.com', price: '9999' }));
  const res = await payments.linkUnmatchedByEmail(db, shop, 'other@yahoo.com');
  assert.equal(res.linked, false);
  assert.equal(shop.plan_id, 'trial');
  assert.equal(db.sales[0].status, 'unmatched');
});

test('linkUnmatchedByEmail: a refunded sale is never linked', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  await payments.processPing(db, saleFields({ refunded: 'true', email: 'other@yahoo.com' }));
  await payments.processPing(db, saleFields({ email: 'other@yahoo.com' }));
  assert.equal(db.sales.find((s) => s.event === 'sale').status, 'refunded');
  const res = await payments.linkUnmatchedByEmail(db, shop, 'other@yahoo.com');
  assert.equal(res.linked, false);
  assert.equal(shop.plan_id, 'trial');
});

test('linkUnmatchedByEmail: a blocked shop links nothing', async () => {
  const db = fakeDb();
  const shop = addShop(db, { status: 'blocked' });
  await payments.processPing(db, saleFields({ email: 'other@yahoo.com' }));
  const res = await payments.linkUnmatchedByEmail(db, shop, 'other@yahoo.com');
  assert.equal(res.linked, false);
  assert.equal(shop.plan_id, 'trial');
});

test('linkUnmatchedByEmail: matching is case-insensitive', async () => {
  const db = fakeDb();
  const shop = addShop(db);
  await payments.processPing(db, saleFields({ email: 'OTHER@yahoo.com' }));
  const res = await payments.linkUnmatchedByEmail(db, shop, 'other@YAHOO.com');
  assert.equal(res.linked, true);
  assert.equal(shop.status, 'active');
});
