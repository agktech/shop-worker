// Shop Worker — inbound mail endpoint (forwarding way).
// The Cloudflare Email Worker POSTs { to, from, subject, date, text }
// with a shared-secret header. This module does the work; routes.js does
// the secret check and the HTTP part.
// Rules: unknown address → drop + log, still 200 (never reveal).
// Confirmation mail → save the code on the shop's row (and mark the row
// processed at once: the code is not an order, Gemini must never see it).
// Never throws on bad input — bad mail is dropped, not crashed on.
const crypto = require('node:crypto');
const config = require('./config');
const forwarding = require('./forwarding');

// Constant-time compare, so a wrong secret costs the same time as a right one.
// Fail closed: no secret configured on the server = every call is refused.
function checkSecret(headerValue) {
  const want = config.inboundSecret || '';
  if (!want || typeof headerValue !== 'string') return false;
  const a = Buffer.from(headerValue);
  const b = Buffer.from(want);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function processInbound(db, body) {
  try {
    const to = forwarding.extractShopAddress([body && body.to]);
    if (!to) return { ok: true, dropped: true, reason: 'no shop address' };
    const { rows } = await db.query(
      `SELECT id FROM customers WHERE forwarding_address=$1`,
      [to],
    );
    const customer = rows[0];
    if (!customer) {
      // Wrong address: drop + log the address only, never the mail content.
      console.log(`[inbound] dropped mail for unknown address ${to}`);
      return { ok: true, dropped: true, reason: 'unknown address' };
    }
    const from = String((body && body.from) || '');
    const subject = String((body && body.subject) || '');
    const text = String((body && body.text) || '');
    const isConf = forwarding.isConfirmationMail(from, subject);
    const code = isConf ? forwarding.extractConfirmationCode(text) : null;
    const receivedAt = body && body.date ? new Date(body.date) : new Date();
    const when = Number.isNaN(receivedAt.getTime()) ? new Date() : receivedAt;
    await db.query(
      `INSERT INTO incoming_messages (customer_id, from_addr, subject, body_text, received_at, gmail_message_id, processed, is_confirmation)
       VALUES ($1,$2,$3,$4,$5,NULL,$6,$7)`,
      [customer.id, from.slice(0, 500), subject.slice(0, 500), text.slice(0, 20000), when, isConf, isConf],
    );
    if (isConf && code) {
      await db.query(
        `UPDATE customers SET forwarding_code=$1, forwarding_verified_at=now() WHERE id=$2`,
        [code, customer.id],
      );
      return { ok: true, confirmation: true, codeSaved: true };
    }
    return { ok: true, confirmation: isConf, codeSaved: false };
  } catch (e) {
    console.error('[inbound] failed', e.message);
    return { ok: false, dropped: true };
  }
}

module.exports = { checkSecret, processInbound };
