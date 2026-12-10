// Shop Worker — Gumroad automatic payments (10 Dec 2026).
// Gumroad POSTs every sale, refund and cancellation to /api/webhooks/gumroad
// (the "Ping URL" in Gumroad Settings → Advanced). This module turns a
// ping into a plan: the buyer email is matched to a shop and the plan is
// turned on by itself — no manual activation. Pure logic + DB writes,
// no HTTP, so it is unit-tested without a server.
//
// Gumroad Ping facts (gumroad.com/ping, verified 10 Dec 2026):
// - Body is application/x-www-form-urlencoded, NOT JSON.
// - Fields: sale_id, sale_timestamp, email, full_name, product_id,
//   product_name, subscription_id, price (USD cents), refunded,
//   is_recurring_charge, test, resource_name.
// - Signing is OFF by default. When turned on in Gumroad settings, every
//   ping carries X-Gumroad-Signature: t=<unix seconds>,v1=<hex> where v1
//   is the hex HMAC-SHA256 of t + "." + the raw body exactly as it
//   arrived. Reject a timestamp more than 5 minutes from our clock.
// - Delivery is at-least-once and unordered: a refund ping can arrive
//   BEFORE the sale ping it refers to, and the same ping can arrive
//   twice. Dedupe on (sale_id, event) — a refund reuses the sale_id,
//   so sale_id alone is NOT the key.
// - A ping is a trigger, not the source of truth: we never trust it to
//   invent a customer, and we never guess a plan from a price we do
//   not recognise.
const crypto = require('node:crypto');

const MAX_SKEW_SECONDS = 300; // 5 minutes, per Gumroad's own doc

// Price (USD cents) -> plan + billing cycle. These are Asif's prices;
// changing a price is his call, never edited here.
const PRICE_TO_PLAN = {
  1800: { planId: 'regular', billingCycle: 'monthly' },
  3600: { planId: 'plus', billingCycle: 'monthly' },
  21600: { planId: 'regular', billingCycle: 'yearly' },
  43200: { planId: 'plus', billingCycle: 'yearly' },
};

function planForPrice(priceCents) {
  const n = Number(priceCents);
  if (!Number.isInteger(n)) return null;
  return PRICE_TO_PLAN[n] || null;
}

// --- Payment email (10 Dec 2026) ---
// A shop can pay on Gumroad with a DIFFERENT email from the one they
// signed in with. If the Ping only matched the sign-in email, that
// shop would pay and still lose access when the trial ends — the plan
// would never turn on. So each shop can save a payment email, and the
// Ping matches either one.
//
// parsePaymentEmail: the value a shop types in Settings.
// - Empty / missing -> null (clear it: back to the sign-in email).
// - A real-looking email -> trimmed + lowercased.
// - Anything else -> false (the route answers 400).
function parsePaymentEmail(value) {
  if (value === undefined || value === null) return null;
  const email = String(value).trim().toLowerCase();
  if (!email) return null;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return email;
  return false;
}

// Grace after the paid period ends: monthly 3 days, yearly 1 month.
function graceMsForCycle(cycle) {
  return cycle === 'yearly' ? 31 * 86400000 : 3 * 86400000;
}

// Paid period: 1 month (monthly) or 1 year (yearly) from the sale time.
function paidUntilFrom(saleDate, cycle) {
  const d = new Date(saleDate);
  if (Number.isNaN(d.getTime())) return new Date(Date.now() + (cycle === 'yearly' ? 366 : 31) * 86400000);
  if (cycle === 'yearly') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d;
}

function graceUntilFrom(paidUntil, cycle) {
  return new Date(new Date(paidUntil).getTime() + graceMsForCycle(cycle));
}

// --- Signature verification (Gumroad Ping) ---

// Parse "t=1751472000,v1=9d0b9b0a...". Returns { t, v1 } or null.
function parseSignatureHeader(header) {
  if (typeof header !== 'string') return null;
  const m = header.match(/^\s*t=(\d+)\s*,\s*v1=([0-9a-fA-F]+)\s*$/);
  if (!m) return null;
  return { t: m[1], v1: m[2].toLowerCase() };
}

// Verify a ping. secret = the GUMROAD_PING_SECRET env value.
// - No secret set: signing is off — accept, but say so (the route logs it).
// - Secret set, no/bad header: reject.
// - Stale timestamp (>5 min): reject.
// - Bad digest: reject.
// rawBody must be the raw bytes exactly as they arrived — never a
// re-encoded copy of the parsed parameters.
function verifySignature(secret, rawBody, headerValue, nowMs = Date.now()) {
  if (!secret) return { ok: true, unsigned: true };
  const parsed = parseSignatureHeader(headerValue);
  if (!parsed) return { ok: false, reason: 'missing or bad signature header', status: 401 };
  const tSeconds = Number(parsed.t);
  if (!/^\d+$/.test(parsed.t) || Math.abs(nowMs / 1000 - tSeconds) > MAX_SKEW_SECONDS) {
    return { ok: false, reason: 'stale ping', status: 400 };
  }
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody));
  const expected = crypto.createHmac('sha256', secret).update(`${parsed.t}.`).update(bodyBuf).digest('hex');
  const received = Buffer.from(parsed.v1);
  const expectedBuf = Buffer.from(expected);
  if (received.length !== expectedBuf.length || !crypto.timingSafeEqual(received, expectedBuf)) {
    return { ok: false, reason: 'bad signature', status: 401 };
  }
  return { ok: true };
}

// --- Ping parsing ---

// Form-encoded body -> plain fields object. URLSearchParams handles the
// decoding; a body that is not form-encoded yields an empty object and
// the caller rejects it for missing sale_id/email.
function parsePingBody(rawBody) {
  const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  const out = {};
  for (const [k, v] of new URLSearchParams(text)) out[k] = v;
  return out;
}

// Which kind of event is this ping? A refund reuses the sale's sale_id;
// a cancellation ends the subscription but the paid period still runs.
function eventFor(fields) {
  if (String(fields.refunded || '') === 'true') return 'refund';
  const resource = String(fields.resource_name || '');
  if (resource === 'cancellation' || resource === 'subscription_ended' || resource === 'subscription_cancelled') {
    return 'cancellation';
  }
  return 'sale';
}

// --- Plan activation (shared by the webhook and the admin link) ---

async function activateCustomer(db, customer, mapping, saleDate) {
  const paidUntil = paidUntilFrom(saleDate, mapping.billingCycle);
  const graceUntil = graceUntilFrom(paidUntil, mapping.billingCycle);
  await db.query(
    `UPDATE customers SET plan_id=$1, status='active', billing_cycle=$2, plan_started_at=now(),
       paid_until=$3, grace_until=$4, updated_at=now() WHERE id=$5`,
    [mapping.planId, mapping.billingCycle, paidUntil, graceUntil, customer.id],
  );
  return { paidUntil, graceUntil };
}

// --- The ping itself ---

// Process one parsed Gumroad ping. Never throws for bad input — returns
// { ok:false, reason } and the route answers 400. Returns { ok:true,
// duplicate:true } for a retry of an event already recorded.
async function processPing(db, f) {
  const saleId = String(f.sale_id || '').trim();
  const email = String(f.email || '').trim().toLowerCase();
  if (!saleId || !email) return { ok: false, reason: 'missing sale_id or email' };
  const resourceName = String(f.resource_name || 'sale');
  const priceCents = parseInt(String(f.price || ''), 10);
  const saleDate = f.sale_timestamp ? new Date(f.sale_timestamp) : new Date();
  const event = eventFor(f);
  const mapping = planForPrice(priceCents);

  // Dedupe: the same (sale, event) twice is one row. A refund ping has
  // the same sale_id as its sale, so it is a different event, not a dupe.
  const dup = await db.query(
    `SELECT sale_id FROM gumroad_sales WHERE sale_id=$1 AND event=$2`, [saleId, event],
  );
  if (dup.rows.length) return { ok: true, duplicate: true, event };

  // Record the event first, so a retry is deduped even if the work
  // below fails halfway.
  const initialStatus = event === 'sale' ? 'unmatched' : event === 'refund' ? 'refunded' : 'cancelled';
  await db.query(
    `INSERT INTO gumroad_sales (sale_id, event, email, full_name, price_cents, product_id, product_name,
       subscription_id, resource_name, plan_id, billing_cycle, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [saleId, event, email, String(f.full_name || '') || null,
     Number.isInteger(priceCents) ? priceCents : null,
     String(f.product_id || '') || null, String(f.product_name || '') || null,
     String(f.subscription_id || '') || null, resourceName,
     mapping ? mapping.planId : null, mapping ? mapping.billingCycle : null, initialStatus],
  );

  if (event === 'refund') return handleRefund(db, saleId, mapping, email);
  if (event === 'cancellation') return handleCancellation(db, saleId);
  return handleSale(db, saleId, email, mapping, saleDate);
}

async function handleSale(db, saleId, email, mapping, saleDate) {
  // A refund ping can arrive BEFORE the sale ping. If it already did,
  // the money is gone — record the sale as refunded and do not activate.
  const refunded = await db.query(
    `SELECT sale_id FROM gumroad_sales WHERE sale_id=$1 AND event='refund'`, [saleId],
  );
  if (refunded.rows.length) {
    await db.query(
      `UPDATE gumroad_sales SET status='refunded' WHERE sale_id=$1 AND event='sale'`, [saleId],
    );
    return { ok: true, action: 'refunded', note: 'refund arrived before the sale' };
  }
  if (!mapping) {
    return { ok: true, action: 'unmatched', reason: 'unknown price — no plan matches' };
  }
  // Match the buyer email to a shop: the sign-in email first, then the
  // payment email the shop saved. If two shops could match (one shop's
  // payment email is another shop's sign-in email), the sign-in match
  // wins — it is the shop the payment was made as.
  let customer = null;
  const bySignin = await db.query(
    `SELECT id, email, status FROM customers WHERE LOWER(email)=$1`, [email],
  );
  customer = bySignin.rows[0];
  if (!customer) {
    const byPayment = await db.query(
      `SELECT id, email, status FROM customers WHERE LOWER(payment_email)=$1`, [email],
    );
    customer = byPayment.rows[0];
  }
  if (!customer) {
    // Never invent a customer from a payment. The owner links it by hand,
    // or the shop saves this email as their payment email and it links.
    return { ok: true, action: 'unmatched', reason: 'no shop with that email' };
  }
  if (customer.status === 'blocked') {
    // A block is the owner's call (abuse, chargeback). A payment does
    // not undo it — the owner decides, in the admin page.
    return { ok: true, action: 'unmatched', reason: 'shop is blocked' };
  }
  const { paidUntil, graceUntil } = await activateCustomer(db, customer, mapping, saleDate);
  await db.query(
    `UPDATE gumroad_sales SET customer_id=$1, plan_id=$2, billing_cycle=$3, status='matched'
      WHERE sale_id=$4 AND event='sale'`,
    [customer.id, mapping.planId, mapping.billingCycle, saleId],
  );
  return {
    ok: true, action: 'activated', planId: mapping.planId, billingCycle: mapping.billingCycle,
    customerId: customer.id, paidUntil: paidUntil.toISOString(), graceUntil: graceUntil.toISOString(),
  };
}

async function handleRefund(db, saleId, mapping, email) {
  // Find the sale this refund belongs to, if it has arrived already.
  const { rows } = await db.query(
    `SELECT customer_id, billing_cycle, plan_id FROM gumroad_sales WHERE sale_id=$1 AND event='sale'`, [saleId],
  );
  const sale = rows[0];
  if (!sale) {
    // The sale ping has not arrived yet. It is recorded; when it does
    // arrive, handleSale sees this refund and does not activate.
    return { ok: true, action: 'refunded', note: 'sale not seen yet' };
  }
  await db.query(
    `UPDATE gumroad_sales SET status='refunded' WHERE sale_id=$1 AND event='sale'`, [saleId],
  );
  if (!sale.customer_id) return { ok: true, action: 'refunded' };
  // The money is back with the buyer: the paid period ends now, but the
  // shop keeps access through the grace period (monthly 3 days, yearly
  // 1 month) — the same grace as a lapsed payment. limits.js cuts them
  // off once the grace passes; the status stays 'active' so the owner
  // can still see the shop was a paying customer.
  const cycle = sale.billing_cycle || (mapping ? mapping.billingCycle : 'monthly');
  const now = new Date();
  const graceUntil = graceUntilFrom(now, cycle);
  await db.query(
    `UPDATE customers SET paid_until=$1, grace_until=$2, updated_at=now() WHERE id=$3`,
    [now, graceUntil, sale.customer_id],
  );
  return { ok: true, action: 'refunded', customerId: sale.customer_id, graceUntil: graceUntil.toISOString() };
}

async function handleCancellation(db, saleId) {
  // The subscription will not renew, but the shop paid for the period:
  // keep the plan active until the existing paid_until. Nothing extends
  // it (a cancelled subscription sends no renewal ping), so it ends on
  // its own — no date change needed here.
  const { rows } = await db.query(
    `SELECT customer_id FROM gumroad_sales WHERE sale_id=$1 AND event='sale'`, [saleId],
  );
  const sale = rows[0];
  if (sale) {
    await db.query(
      `UPDATE gumroad_sales SET status='cancelled' WHERE sale_id=$1 AND event='sale'`, [saleId],
    );
    return { ok: true, action: 'cancelled', customerId: sale.customer_id || null };
  }
  return { ok: true, action: 'cancelled', note: 'sale not seen yet' };
}

// --- Admin: list + link ---

async function listSales(db) {
  const { rows } = await db.query(
    `SELECT g.sale_id, g.event, g.email, g.full_name, g.price_cents, g.product_name,
            g.subscription_id, g.plan_id, g.billing_cycle, g.status, g.received_at,
            c.id AS customer_id, c.shop_name, c.name AS customer_name, c.email AS customer_email
       FROM gumroad_sales g LEFT JOIN customers c ON c.id = g.customer_id
      ORDER BY g.received_at DESC LIMIT 50`,
  );
  return rows;
}

// Link an unmatched sale to a shop by hand (owner only) and turn on the
// plan with the same price-to-plan mapping as the webhook.
async function linkSale(db, saleId, customerId) {
  const saleRes = await db.query(
    `SELECT * FROM gumroad_sales WHERE sale_id=$1 AND event='sale'`, [saleId],
  );
  const sale = saleRes.rows[0];
  if (!sale) return { ok: false, reason: 'sale not found', status: 404 };
  if (sale.status === 'matched') return { ok: false, reason: 'sale is already linked', status: 400 };
  const custRes = await db.query(
    `SELECT id, email, status FROM customers WHERE id=$1`, [customerId],
  );
  const customer = custRes.rows[0];
  if (!customer) return { ok: false, reason: 'customer not found', status: 404 };
  if (customer.status === 'blocked') return { ok: false, reason: 'customer is blocked', status: 400 };
  const mapping = planForPrice(sale.price_cents);
  if (!mapping) return { ok: false, reason: 'cannot map this price to a plan', status: 400 };
  const { paidUntil, graceUntil } = await activateCustomer(db, customer, mapping, new Date());
  await db.query(
    `UPDATE gumroad_sales SET customer_id=$1, plan_id=$2, billing_cycle=$3, status='matched'
      WHERE sale_id=$4 AND event='sale'`,
    [customer.id, mapping.planId, mapping.billingCycle, saleId],
  );
  return {
    ok: true, action: 'activated', planId: mapping.planId, billingCycle: mapping.billingCycle,
    customerId: customer.id, paidUntil: paidUntil.toISOString(), graceUntil: graceUntil.toISOString(),
  };
}

// A shop saved the email they paid with: link their NEWEST unmatched
// sale with that email and turn on the plan. This covers "I already
// paid with a different email" — the shop writes that email in
// Settings and the plan turns on at once.
// Only an unmatched sale counts: a matched sale is already linked, a
// refunded sale must never turn a plan on, and a price with no plan
// is never guessed. linkSale enforces all of that again, so this
// function only finds the candidate and hands it over.
async function linkUnmatchedByEmail(db, customer, email) {
  if (!customer || customer.status === 'blocked') return { linked: false };
  const norm = String(email || '').trim().toLowerCase();
  if (!norm) return { linked: false };
  const { rows } = await db.query(
    `SELECT sale_id FROM gumroad_sales
      WHERE event='sale' AND status='unmatched' AND LOWER(email)=$1
      ORDER BY received_at DESC LIMIT 1`, [norm],
  );
  const sale = rows[0];
  if (!sale) return { linked: false };
  const result = await linkSale(db, sale.sale_id, customer.id);
  if (!result.ok) return { linked: false, reason: result.reason };
  return { linked: true, ...result };
}

module.exports = {
  PRICE_TO_PLAN, planForPrice, paidUntilFrom, graceUntilFrom, graceMsForCycle,
  parseSignatureHeader, verifySignature, parsePingBody, eventFor,
  activateCustomer, processPing, listSales, linkSale, linkUnmatchedByEmail,
  parsePaymentEmail, MAX_SKEW_SECONDS,
};
