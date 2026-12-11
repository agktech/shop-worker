// Shop Worker — inbound mail endpoint (forwarding way).
// The Cloudflare Email Worker POSTs { to, from, subject, date, text }
// with a shared-secret header. This module does the work; routes.js does
// the secret check and the HTTP part.
// Rules: unknown address → drop + log, still 200 (never reveal).
// Confirmation mail → save the verification link (Gmail) or the code
// (another provider) on the shop's row (and mark the row processed at
// once: the confirmation is not an order, Gemini must never see it).
// Gmail forwarding check (5 Dec 2026): the Worker also sends forwarding
// evidence (envelope sender, Return-Path, X-Forwarded-For, first
// Received line, Authentication-Results). The mail is genuine when the
// envelope sender is the shop's signup email (plain, Gmail dot/plus
// variants, or SRS form). Mode FORWARDING_CHECK_MODE: 'log' (default)
// stores + logs the verdict but accepts the mail; 'enforce' drops
// non-exempt mail that does not match — before storing, so it never
// reaches the order book, the summary, or lastMailAt (which reads
// MAX(received_at) of stored rows). Exempt, always accepted: Gmail's
// forwarding-confirmation mail and our own test-connection mail.
// Never throws on bad input — bad mail is dropped, not crashed on.
const crypto = require('node:crypto');
const config = require('./config');
const forwarding = require('./forwarding');
const receiptSkip = require('./receipt-skip');
const settings = require('./settings');
const diag = require('./diagnostics');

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
    if (!to) {
      // Log it: this drop used to be silent, so a mail sent with the
      // wrong "to" (e.g. the shop owner's own address, which Gmail
      // forwarding leaves in Delivered-To) vanished with no trace.
      const dropLine = `[inbound] dropped mail with no shop address (to=${String((body && body.to) || '').slice(0, 100)})`;
      console.log(dropLine);
      diag.record(dropLine);
      diag.bumpDrop('no shop address');
      return { ok: true, dropped: true, reason: 'no shop address' };
    }
    const { rows } = await db.query(
      `SELECT id, email FROM customers WHERE forwarding_address=$1`,
      [to],
    );
    const customer = rows[0];
    if (!customer) {
      // Wrong address: drop + log the address only, never the mail content.
      const dropLine = `[inbound] dropped mail for unknown address ${to}`;
      console.log(dropLine);
      diag.record(dropLine);
      diag.bumpDrop('unknown address');
      return { ok: true, dropped: true, reason: 'unknown address' };
    }
    const from = String((body && body.from) || '');
    const subject = String((body && body.subject) || '');
    const text = String((body && body.text) || '');
    // The From: header (the customer on a forwarded order) — sent by the
    // Worker as headerFrom. `from` above is the ENVELOPE sender
    // (message.from), which is what the forwarding check uses.
    const headerFrom = String((body && body.headerFrom) || '');
    // Forwarding evidence: the Worker sends these fields; an older Worker
    // sends none, so the envelope sender falls back to `from` (the Worker
    // already sets it to the envelope sender, message.from).
    const evidence = {
      envelopeFrom: String((body && body.envelopeFrom) || from || ''),
      returnPath: String((body && body.returnPath) || ''),
      xForwardedFor: String((body && body.xForwardedFor) || ''),
      xForwardedTo: String((body && body.xForwardedTo) || ''),
      receivedFirst: String((body && body.receivedFirst) || ''),
      authResults: String((body && body.authResults) || ''),
    };
    // Exemptions — mail that must always be accepted even though it did
    // not come through the shop's Gmail:
    // (1) Gmail's forwarding-confirmation mail (from Google, not the shop).
    // (2) Our own test-connection mail (from no-reply.orders@agktechhub.com).
    // The test mail is matched on the From: header too, in case the
    // sending relay rewrites the envelope sender.
    // Boolean() — without it, a false first check plus an empty
    // headerFrom yields "" (not false), which Postgres rejects when
    // it lands in the boolean columns.
    const isConf = Boolean(forwarding.isConfirmationMail(from, subject)
      || (headerFrom && forwarding.isConfirmationMail(headerFrom, subject)));
    const headerFromAddr = forwarding.extractEmail(headerFrom);
    const isOwnMail = from.toLowerCase() === config.fromAddress.toLowerCase()
      || (headerFromAddr && headerFromAddr === config.fromAddress.toLowerCase());
    const exempt = isConf || isOwnMail;
    // The mode lives in the settings table (owner toggle) so it survives
    // a restart; the env var is only the fallback when no row exists.
    const mode = await settings.getForwardingCheckMode(db);
    const check = exempt
      ? { verdict: 'exempt', matchedBy: null, reason: isConf ? 'gmail confirmation mail' : 'own test mail' }
      : forwarding.checkForwardingEvidence(evidence, customer.email);
    // Log the verdict with the address only, never mail content.
    // The same line also goes to the admin diagnostics buffer.
    const verdictLine = `[inbound] forwarding check ${check.verdict} for ${to} mode=${mode}${check.matchedBy ? ` via ${check.matchedBy}` : ''} (${check.reason})`;
    console.log(verdictLine);
    diag.record(verdictLine);
    if (!exempt && mode === 'enforce' && check.verdict !== 'match') {
      // Dropped before storing: nothing reaches the order book, the
      // summary, or lastMailAt.
      return { ok: true, dropped: true, reason: 'forwarding check failed', forwardingVerdict: check.verdict };
    }
    const isConfirmation = isConf;
    // Our own summary email comes back through Gmail forwarding (the shop
    // forwards ALL mail, including the summary we sent). Its body lists the
    // orders, so Gemini would read it and save the same orders again with
    // today's date — a self-feeding duplicate loop. Mark it processed on
    // arrival, like confirmation mail, so the summary never sees it.
    // The from address is the Gmail forwarding envelope (not our sender),
    // so match on the subject we set in worker.js, not on the sender.
    const isOwnSummary = String(subject || '').toLowerCase().startsWith('your shop summary');
    // Payment receipts and bank alerts (Easypaisa, JazzCash, Telenor
    // Bank ...) are not orders. They arrive through Gmail forwarding
    // like any other mail, so catch them here by the ORIGINAL sender
    // (the From: header) and the subject — the envelope sender is the
    // shop owner's own Gmail address and tells us nothing. Mark them
    // processed on arrival, like confirmation mail, so Gemini never
    // sees them and no summary is burned on them.
    const receiptFrom = headerFrom || from;
    const isReceipt = receiptSkip.isReceiptMail({ from: receiptFrom, subject });
    if (isReceipt) {
      const dropLine = `[inbound] skipped receipt mail from ${receiptFrom.slice(0, 100)} (receipt mail)`;
      console.log(dropLine);
      diag.record(dropLine);
      diag.bumpDrop('receipt mail');
    }
    const processedOnArrival = isConfirmation || isOwnSummary || isReceipt;
    // Gmail's confirmation mail carries a verification LINK and no code;
    // another provider's mail may carry a code instead. Save whichever
    // the mail actually has — never a number guessed from a link.
    const code = isConfirmation ? forwarding.extractConfirmationCode(text) : null;
    const verifyLink = isConfirmation ? forwarding.extractVerificationLink(text) : null;
    const receivedAt = body && body.date ? new Date(body.date) : new Date();
    const when = Number.isNaN(receivedAt.getTime()) ? new Date() : receivedAt;
    // Evidence columns are appended last (params 8..13) so the earlier
    // param positions stay exactly as they were.
    await db.query(
      `INSERT INTO incoming_messages (customer_id, from_addr, subject, body_text, received_at, gmail_message_id, processed, is_confirmation,
         envelope_from, return_path, x_forwarded_for, received_first, auth_results, fwd_verdict)
       VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [customer.id, from.slice(0, 500), subject.slice(0, 500), text.slice(0, 20000), when, processedOnArrival, isConfirmation,
       evidence.envelopeFrom.slice(0, 500), evidence.returnPath.slice(0, 500),
       evidence.xForwardedFor.slice(0, 500), evidence.receivedFirst.slice(0, 1000),
       evidence.authResults.slice(0, 1000), check.verdict],
    );
    if (isConfirmation && (code || verifyLink)) {
      // The newest confirmation mail is the truth for both fields: a
      // Gmail mail saves the link and clears any older code (the old
      // '184973' was never a code — it was the support-article number),
      // a provider mail with a code saves the code and clears any older
      // link. A newer confirmation replaces the older link/code.
      await db.query(
        `UPDATE customers SET forwarding_code=$1, forwarding_verify_link=$2, forwarding_verified_at=now() WHERE id=$3`,
        [code, verifyLink ? verifyLink.slice(0, 2000) : null, customer.id],
      );
      return { ok: true, confirmation: true, codeSaved: Boolean(code), forwardingVerdict: check.verdict };
    }
    const result = { ok: true, confirmation: isConfirmation, codeSaved: false, forwardingVerdict: check.verdict };
    if (isReceipt) result.receiptSkipped = true;
    return result;
  } catch (e) {
    console.error('[inbound] failed', e.message);
    diag.record(`[inbound] failed ${e.message}`);
    return { ok: false, dropped: true };
  }
}

module.exports = { checkSecret, processInbound };
