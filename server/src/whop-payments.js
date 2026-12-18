// Shop Worker — Whop automatic payments (16 Dec 2026).
// Whop POSTs signed JSON to /api/webhooks/whop. payment.succeeded is
// the authority for turning a plan on; membership events record cancel
// / loss of access; refund events end the paid period with the same
// grace as Gumroad. The buyer email is matched to a shop's sign-in
// email first, then the payment email saved in Settings. A payment
// never invents a customer and a blocked shop is never activated.
//
// Signature: Whop uses Standard Webhooks headers. The signed string is
// "{webhook-id}.{webhook-timestamp}.{raw body}", HMAC-SHA256, base64.
// The key is the whole ws_... secret exactly as Whop gave it — never
// strip the prefix and never base64-decode it. Reject timestamps more
// than 5 minutes from our clock. Delivery is at-least-once: dedupe on
// webhook-id. Docs: docs.whop.com/developer/guides/webhooks.
const crypto = require('node:crypto');
const payments = require('./payments');

const MAX_SKEW_SECONDS = 300;

function verifyWhopSignature(secret, rawBody, headers, nowMs = Date.now()) {
  if (!secret) return { ok: false, reason: 'webhook secret is not set', status: 503 };
  const id = String(headers['webhook-id'] || '');
  const timestamp = String(headers['webhook-timestamp'] || '');
  const signature = String(headers['webhook-signature'] || '');
  if (!id || !/^\d+$/.test(timestamp) || !signature) {
    return { ok: false, reason: 'missing signature headers', status: 401 };
  }
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) {
    return { ok: false, reason: 'stale webhook', status: 400 };
  }
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''));
  const expected = crypto.createHmac('sha256', secret)
    .update(`${id}.${timestamp}.`).update(body).digest();
  // Header can carry several space-separated "v1,<base64>" signatures
  // (secret rotation); any one match is enough.
  for (const part of signature.split(/\s+/)) {
    const m = part.match(/^v1,(.+)$/);
    if (!m) continue;
    let received;
    try { received = Buffer.from(m[1], 'base64'); } catch { continue; }
    if (received.length === expected.length && crypto.timingSafeEqual(received, expected)) {
      return { ok: true, webhookId: id };
    }
  }
  return { ok: false, reason: 'bad signature', status: 401 };
}

// Whop money arrives as { amount: "18.00", currency: "usd", decimals: 2 }
// on current payloads, and as a plain number on some legacy refund
// payloads. Normalise both to integer cents; anything unclear -> null.
function moneyToCents(value) {
  if (value === null || value === undefined) return null;
  const raw = typeof value === 'object' ? value.amount : value;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}

function parseIdList(value) {
  return new Set(String(value || '').split(',').map((s) => s.trim()).filter(Boolean));
}

// Plan mapping. The Whop plan/variant IDs are configured in the server
// environment once the listing exists (and for the hidden $1 test
// product). Price is only a fallback for the real Shop Worker prices,
// and only when the product is recognisably Shop Worker — a random
// $18 sale of something else must never turn on a Shop Worker plan.
// The $1 test price NEVER maps by price: only a configured test plan
// ID maps it, so deleting that env entry after the test closes it.
function mappingForEvent(data, options = {}) {
  const variantId = String(data.variant_id || data.plan?.id || data.line_items?.[0]?.variant_id || '');
  const regular = parseIdList(options.regularPlanIds);
  const plus = parseIdList(options.plusPlanIds);
  const regularYearly = parseIdList(options.regularYearlyPlanIds);
  const plusYearly = parseIdList(options.plusYearlyPlanIds);
  const test = parseIdList(options.testPlanIds);
  if (variantId && test.has(variantId)) return { planId: 'regular', billingCycle: 'monthly', test: true };
  if (variantId && regular.has(variantId)) return { planId: 'regular', billingCycle: 'monthly' };
  if (variantId && plus.has(variantId)) return { planId: 'plus', billingCycle: 'monthly' };
  if (variantId && regularYearly.has(variantId)) return { planId: 'regular', billingCycle: 'yearly' };
  if (variantId && plusYearly.has(variantId)) return { planId: 'plus', billingCycle: 'yearly' };

  const productId = String(data.product_id || data.product?.id || data.line_items?.[0]?.product_id || '');
  const productTitle = String(data.product?.title || data.line_items?.[0]?.product_title || data.line_items?.[0]?.label || '');
  const knownProduct = parseIdList(options.productIds).has(productId) || /shop\s*worker/i.test(productTitle);
  if (!knownProduct) return null;
  return payments.planForPrice(moneyToCents(data.total ?? data.usd_total ?? data.subtotal));
}

function emailForEvent(data) {
  const email = data.customer_email || data.user?.email || data.member?.email
    || data.payment?.user?.email || '';
  return String(email || '').trim().toLowerCase();
}

async function findCustomer(db, email) {
  if (!email) return null;
  let { rows } = await db.query(
    `SELECT id, email, status FROM customers WHERE LOWER(email)=$1`, [email],
  );
  if (rows[0]) return rows[0];
  ({ rows } = await db.query(
    `SELECT id, email, status FROM customers WHERE LOWER(payment_email)=$1`, [email],
  ));
  return rows[0] || null;
}

async function endPaidPeriod(db, customerId, cycle) {
  const now = new Date();
  const graceUntil = payments.graceUntilFrom(now, cycle || 'monthly');
  await db.query(
    `UPDATE customers SET paid_until=$1, grace_until=$2, updated_at=now() WHERE id=$3`,
    [now, graceUntil, customerId],
  );
  return graceUntil;
}

// --- Whop API verification (webhook + API, Asif's word 16 Dec) ---
// The webhook is the instant trigger; before a plan turns on, the
// server re-reads the payment (and membership) from Whop's Current
// API (api.whop.com/api/v1) with a read-only key from the server
// environment. No key = record the event, do NOT auto-activate.
// A transient API failure throws, the route answers 500, and Whop
// retries the delivery; a redelivery of an unmatched event is
// reprocessed, not treated as a finished duplicate.
async function whopApiGet(options, path) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const base = String(options.apiBaseUrl || 'https://api.whop.com/api/v1').replace(/\/$/, '');
  const res = await fetchImpl(`${base}${path}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      'Api-Version-Date': options.apiVersionDate || '2026-07-01',
      Accept: 'application/json',
    },
  });
  if (!res || !res.ok) throw new Error(`Whop API ${path} failed (${res ? res.status : 'no response'})`);
  const body = await res.json();
  return body && typeof body === 'object' && body.data && typeof body.data === 'object' ? body.data : body;
}

// Returns { ok:true, payment, membership } | { ok:false, reason }.
// Throws only on transient API failure (retry), never on a clear no.
async function verifyWithWhopApi(options, paymentId, membershipId) {
  if (!options.apiKey) return { ok: false, reason: 'Whop API key is not set — payment recorded, plan not auto-activated', pending: true };
  if (!paymentId) return { ok: false, reason: 'no payment id to verify' };
  const payment = await whopApiGet(options, `/payments/${encodeURIComponent(paymentId)}`);
  const status = String(payment.status || '').toLowerCase();
  const substatus = String(payment.substatus || '').toLowerCase();
  if (!(status === 'paid' || substatus === 'succeeded')) {
    return { ok: false, reason: `Whop API says payment status is ${status || substatus || 'unknown'}` };
  }
  if ((moneyToCents(payment.refunded_amount) || 0) > 0 || payment.refunded_at) {
    return { ok: false, reason: 'Whop API says this payment was refunded', refunded: true };
  }
  let membership = null;
  const memId = membershipId || payment.membership_id || '';
  if (memId) {
    membership = await whopApiGet(options, `/memberships/${encodeURIComponent(memId)}`);
    const mStatus = String(membership.status || '').toLowerCase();
    if (!['active', 'trialing'].includes(mStatus)) {
      return { ok: false, reason: `Whop API says membership status is ${mStatus || 'unknown'}` };
    }
  }
  return { ok: true, payment, membership };
}

function normalizeEventType(type) {
  const legacy = {
    'membership.went_valid': 'membership.activated',
    'membership.went_invalid': 'membership.deactivated',
    'payment.refunded': 'refund.created',
  };
  return legacy[type] || type;
}

async function activateVerified(db, setStatus, email, mapping, data, envelope) {
  const customer = await findCustomer(db, email);
  if (!customer) {
    await setStatus('unmatched');
    return { ok: true, action: 'unmatched', reason: 'no shop with that email' };
  }
  if (customer.status === 'blocked') {
    await setStatus('unmatched');
    return { ok: true, action: 'unmatched', reason: 'shop is blocked' };
  }
  const paidAt = data.paid_at || data.created_at || envelope.timestamp || new Date();
  const { paidUntil, graceUntil } = await payments.activateCustomer(db, customer, mapping, paidAt);
  await setStatus('matched', customer.id);
  return {
    ok: true, action: 'activated', planId: mapping.planId, billingCycle: mapping.billingCycle,
    customerId: customer.id, paidUntil: paidUntil.toISOString(), graceUntil: graceUntil.toISOString(),
    ...(mapping.test ? { test: true } : {}),
  };
}

// Find the matched payment row for a refund/dispute/cancel, by
// payment id first, then membership id, then buyer email. Sandbox
// payloads (18 Dec 2026) showed ids can sit in different fields, so
// one missing id must not leave a refunded shop still active.
async function findSale(db, { paymentId, membershipId, email }) {
  const { rows } = await db.query(
    `SELECT customer_id, billing_cycle, payment_id, membership_id FROM whop_events
      WHERE event_type='payment.succeeded' AND customer_id IS NOT NULL
        AND (($1::text IS NOT NULL AND payment_id=$1)
          OR ($2::text IS NOT NULL AND membership_id=$2)
          OR ($3::text IS NOT NULL AND lower(email)=lower($3)))
      ORDER BY (payment_id=$1) DESC, received_at DESC LIMIT 1`,
    [paymentId || null, membershipId || null, email || null],
  );
  return rows[0] || null;
}

// Process one verified Whop event envelope { id, type, data }.
// Never throws for bad input. Returns { ok:true, duplicate:true } for
// a redelivery of the same webhook-id.
async function processWhopEvent(db, envelope, options = {}) {
  const webhookId = String(envelope?.id || '').trim();
  const type = normalizeEventType(String(envelope?.type || '').trim());
  const data = envelope?.data && typeof envelope.data === 'object' ? envelope.data : null;
  if (!webhookId || !type || !data) return { ok: false, reason: 'missing id, type or data' };

  const paymentId = String(data.payment?.id || data.payment_id
    || (String(data.id || '').startsWith('pay_') ? data.id : '') || '');
  const membershipId = String(data.membership_id || data.membership?.id
    || data.payment?.membership_id || data.payment?.membership?.id
    || (String(data.id || '').startsWith('mem_') ? data.id : '') || '');
  const email = emailForEvent(data);
  const amountCents = moneyToCents(data.total ?? data.usd_total ?? data.subtotal ?? data.amount);
  const productId = String(data.product_id || data.product?.id || data.payment?.product?.id
    || data.line_items?.[0]?.product_id || '') || null;
  const variantId = String(data.variant_id || data.plan?.id || data.payment?.plan?.id
    || data.line_items?.[0]?.variant_id || '') || null;
  const mapping = mappingForEvent(data, options);

  const dup = await db.query(
    `SELECT webhook_id, status FROM whop_events WHERE webhook_id=$1`, [webhookId],
  );
  const existing = dup.rows[0];
  if (existing && !(type === 'payment.succeeded' && ['received', 'unmatched'].includes(existing.status))) {
    return { ok: true, duplicate: true, type };
  }

  if (!existing) await db.query(
    `INSERT INTO whop_events (webhook_id, event_type, payment_id, membership_id, email,
       amount_cents, currency, product_id, variant_id, plan_id, billing_cycle, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'received')`,
    [webhookId, type, paymentId || null, membershipId || null, email || null,
     amountCents, String(data.currency || 'usd').toLowerCase(), productId, variantId,
     mapping ? mapping.planId : null, mapping ? mapping.billingCycle : null],
  );

  const setStatus = (status, customerId = null) => db.query(
    `UPDATE whop_events SET status=$1, customer_id=COALESCE($2, customer_id) WHERE webhook_id=$3`,
    [status, customerId, webhookId],
  );

  if (type === 'payment.succeeded') {
    // A refund can arrive before the payment it belongs to.
    if (paymentId) {
      const refunded = await db.query(
        `SELECT webhook_id FROM whop_events
          WHERE payment_id=$1 AND event_type LIKE 'refund.%' AND status='refunded'`, [paymentId],
      );
      if (refunded.rows.length) {
        await setStatus('refunded');
        return { ok: true, action: 'refunded', note: 'refund arrived before the payment' };
      }
    }
    const verified = await verifyWithWhopApi(options, paymentId, membershipId);
    if (!verified.ok) {
      await setStatus(verified.refunded ? 'refunded' : 'unmatched');
      return { ok: true, action: verified.refunded ? 'refunded' : 'unmatched', reason: verified.reason };
    }
    // Trust the API copy over the webhook copy for email and mapping.
    const apiEmail = emailForEvent(verified.payment) || email;
    const apiMapping = mappingForEvent(verified.payment, options) || mapping;
    if (!apiMapping) {
      await setStatus('unmatched');
      return { ok: true, action: 'unmatched', reason: 'unknown Whop plan or price — no plan matches' };
    }
    await db.query(
      `UPDATE whop_events SET email=COALESCE($1,email),
         membership_id=COALESCE($2,membership_id) WHERE webhook_id=$3`,
      [apiEmail || null, verified.payment.membership_id || membershipId || null, webhookId],
    );
    return activateVerified(db, setStatus, apiEmail, apiMapping, data, envelope);
  }

  if (type === 'dispute.created' || type === 'dispute.updated') {
    await setStatus('disputed');
    const sale = await findSale(db, { paymentId, membershipId, email });
    if (sale?.payment_id) await db.query(
      `UPDATE whop_events SET status='disputed'
        WHERE payment_id=$1 AND event_type='payment.succeeded'`, [sale.payment_id],
    );
    if (!sale?.customer_id) return { ok: true, action: 'disputed' };
    const graceUntil = await endPaidPeriod(db, sale.customer_id, sale.billing_cycle);
    return { ok: true, action: 'disputed', customerId: sale.customer_id, graceUntil: graceUntil.toISOString() };
  }


  if (type === 'refund.created' || type === 'refund.updated') {
    const refundStatus = String(data.status || '').toLowerCase();
    if (refundStatus && ['failed', 'cancelled', 'canceled', 'rejected'].includes(refundStatus)) {
      await setStatus('received');
      return { ok: true, action: 'ignored', reason: `refund status is ${refundStatus}` };
    }
    await setStatus('refunded');
    const sale = await findSale(db, { paymentId, membershipId, email });
    if (sale?.payment_id) await db.query(
      `UPDATE whop_events SET status='refunded'
        WHERE payment_id=$1 AND event_type='payment.succeeded'`, [sale.payment_id],
    );
    if (!sale?.customer_id) return { ok: true, action: 'refunded' };
    const graceUntil = await endPaidPeriod(db, sale.customer_id, sale.billing_cycle);
    return { ok: true, action: 'refunded', customerId: sale.customer_id, graceUntil: graceUntil.toISOString() };
  }

  if (type === 'membership.activated' || type === 'membership.updated' || type === 'membership.deactivated') {
    const status = String(data.status || '').toLowerCase();
    const cancelAtPeriodEnd = data.cancel_at_period_end === true;
    const lostAccess = type === 'membership.deactivated'
      || ['canceled', 'cancelled', 'expired', 'inactive', 'past_due', 'unpaid'].includes(status);
    if (cancelAtPeriodEnd && !lostAccess) {
      // Will not renew, but the paid period still runs — same as a
      // Gumroad cancellation. Mark it, change no dates.
      if (membershipId) {
        await db.query(
          `UPDATE whop_events SET status='cancelled'
            WHERE membership_id=$1 AND event_type='payment.succeeded' AND status='matched'`,
          [membershipId],
        );
      }
      await setStatus('cancelled');
      return { ok: true, action: 'cancelled', note: 'cancel at period end — paid period runs on' };
    }
    if (lostAccess) {
      await setStatus('cancelled');
      const sale = await findSale(db, { paymentId, membershipId, email });
      if (!sale?.customer_id) return { ok: true, action: 'cancelled' };
      const graceUntil = await endPaidPeriod(db, sale.customer_id, sale.billing_cycle);
      return { ok: true, action: 'cancelled', customerId: sale.customer_id, graceUntil: graceUntil.toISOString() };
    }
    // Active membership: payment.succeeded is what turns the plan on
    // (it carries the buyer email and the amount). Record and wait.
    await setStatus('received');
    return { ok: true, action: 'recorded', note: 'membership active — payment event turns the plan on' };
  }

  await setStatus('ignored');
  return { ok: true, action: 'ignored', type };
}

// --- Admin: list + link (owner only, same shape as Gumroad sales) ---

async function listWhopEvents(db) {
  const { rows } = await db.query(
    `SELECT w.webhook_id, w.event_type, w.payment_id, w.email, w.amount_cents AS price_cents,
            w.plan_id, w.billing_cycle, w.status, w.received_at,
            c.id AS customer_id, c.shop_name, c.name AS customer_name, c.email AS customer_email
       FROM whop_events w LEFT JOIN customers c ON c.id = w.customer_id
      ORDER BY w.received_at DESC LIMIT 50`,
  );
  return rows;
}

async function linkWhopEvent(db, webhookId, customerId) {
  const { rows } = await db.query(
    `SELECT * FROM whop_events WHERE webhook_id=$1`, [webhookId],
  );
  const event = rows[0];
  if (!event) return { ok: false, reason: 'payment not found', status: 404 };
  if (event.event_type !== 'payment.succeeded') return { ok: false, reason: 'only a payment can be linked', status: 400 };
  if (event.status === 'matched') return { ok: false, reason: 'payment is already linked', status: 400 };
  if (event.status === 'refunded') return { ok: false, reason: 'payment was refunded', status: 400 };
  if (!event.plan_id) return { ok: false, reason: 'cannot map this Whop plan to a Shop Worker plan', status: 400 };
  const custRes = await db.query(
    `SELECT id, email, status FROM customers WHERE id=$1`, [customerId],
  );
  const customer = custRes.rows[0];
  if (!customer) return { ok: false, reason: 'customer not found', status: 404 };
  if (customer.status === 'blocked') return { ok: false, reason: 'customer is blocked', status: 400 };
  const mapping = { planId: event.plan_id, billingCycle: event.billing_cycle || 'monthly' };
  const { paidUntil, graceUntil } = await payments.activateCustomer(db, customer, mapping, new Date());
  await db.query(
    `UPDATE whop_events SET customer_id=$1, status='matched' WHERE webhook_id=$2`,
    [customer.id, webhookId],
  );
  return {
    ok: true, action: 'activated', planId: mapping.planId, billingCycle: mapping.billingCycle,
    customerId: customer.id, paidUntil: paidUntil.toISOString(), graceUntil: graceUntil.toISOString(),
  };
}

// A shop saved the email they paid with: link their newest unmatched
// Whop payment with that email (same rule as Gumroad).
async function linkUnmatchedByEmail(db, customer, email) {
  if (!customer || customer.status === 'blocked') return { linked: false };
  const norm = String(email || '').trim().toLowerCase();
  if (!norm) return { linked: false };
  const { rows } = await db.query(
    `SELECT webhook_id FROM whop_events
      WHERE event_type='payment.succeeded' AND status='unmatched' AND LOWER(email)=$1
      ORDER BY received_at DESC LIMIT 1`, [norm],
  );
  if (!rows[0]) return { linked: false };
  const result = await linkWhopEvent(db, rows[0].webhook_id, customer.id);
  if (!result.ok) return { linked: false, reason: result.reason };
  return { linked: true, ...result };
}

module.exports = {
  MAX_SKEW_SECONDS, verifyWhopSignature, moneyToCents, mappingForEvent,
  emailForEvent, verifyWithWhopApi, normalizeEventType, processWhopEvent, listWhopEvents, linkWhopEvent, linkUnmatchedByEmail,
};
