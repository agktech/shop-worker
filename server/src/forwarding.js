// Shop Worker — forwarding way (Way B) helpers.
// Pure functions: address generation, header routing, Gmail confirmation
// code extraction, forwarding-status. Unit-tested (server/test/forwarding.test.js).
// No secrets here — the forwarding address is random, not secret.
const crypto = require('node:crypto');

const FORWARDING_DOMAIN = 'orders.agktechhub.com';
const ADDRESS_PREFIX = 'shop-';
const ADDRESS_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const STALE_AFTER_MS = 3 * 24 * 3600 * 1000; // 3 days with no mail = warning

// One different address per shop: shop-<10 random letters/digits>@orders.agktechhub.com
// Random so nobody can guess another shop's address. No mailbox exists
// behind it — Cloudflare catches the mail and our API stores it.
function generateAddress() {
  let code = '';
  for (let i = 0; i < 10; i++) code += ADDRESS_CHARS[crypto.randomInt(0, ADDRESS_CHARS.length)];
  return `${ADDRESS_PREFIX}${code}@${FORWARDING_DOMAIN}`;
}

function isShopAddress(addr) {
  return typeof addr === 'string'
    && new RegExp(`^${ADDRESS_PREFIX}[a-z0-9]+@${FORWARDING_DOMAIN.replace('.', '\\.')}$`, 'i').test(addr.trim());
}

// Find the shop's address in header values, in order: Delivered-To,
// X-Forwarded-To, To. Gmail forwarding rewrites the envelope, so the
// shop's address is usually NOT in To — it is in Delivered-To /
// X-Forwarded-To (Gmail adds both when it forwards).
// headerValues: array of strings, in priority order. Returns the address
// lower-cased, or null when none of them holds a shop address.
function extractShopAddress(headerValues) {
  const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g;
  for (const value of headerValues || []) {
    if (!value) continue;
    for (const match of String(value).matchAll(emailRe)) {
      if (isShopAddress(match[0])) return match[0].toLowerCase();
    }
  }
  return null;
}

const CONFIRM_FROM = 'forwarding-noreply@google.com';

// The Gmail forwarding-confirmation mail: from forwarding-noreply@google.com,
// subject "Gmail Forwarding Confirmation". Gmail verifies by the LINK in
// it, not by a code — the mail has no code at all. Other providers'
// confirmation mails may carry a code instead; that is what
// extractConfirmationCode is for.
function isConfirmationMail(from, subject) {
  const f = String(from || '').toLowerCase();
  const s = String(subject || '').toLowerCase();
  return f.includes(CONFIRM_FROM) || s.includes('gmail forwarding confirmation');
}

// The verification link in a Gmail forwarding-confirmation mail:
// https://mail.google.com/mail/vf-[...]-... The uf- link in the same
// mail CANCELS the request — never that one. Gmail's confirmation mail
// has no code at all, so this link — not a code — is how a Gmail shop
// verifies. Returns the link, or null.
function extractVerificationLink(text) {
  const t = String(text || '');
  const m = t.match(/https?:\/\/mail\.google\.com\/mail\/vf-[^\s<>"']+/i);
  if (!m) return null;
  // A trailing full stop or bracket is sentence punctuation, not the link.
  return m[0].replace(/[.,;:!?)]+$/, '');
}

// Pull a confirmation code out of an email — but ONLY when the mail
// actually writes a code in words ("confirmation code is 123456").
// Gmail's forwarding-confirmation mail has NO code (only a link), and
// its "learn more" link carries the Google support-article number
// (answer=184973) — that number is not a code and must never be
// returned. URLs are stripped before matching so no number inside a
// link can ever be picked up. Returns the code string, or null.
function extractConfirmationCode(text) {
  const t = String(text || '').replace(/https?:\/\/\S+/gi, ' ');
  const m = t.match(/(?:confirmation|verification)\s+code[^0-9]{0,40}?(\d{6,10})/i)
    || t.match(/\benter (?:this |the )?code[^0-9]{0,40}?(\d{6,10})/i);
  return m ? m[1] : null;
}

// Forwarding status from the last inbound mail time.
// stale = mail used to arrive, but nothing for 3 days (forwarding may be
// broken — warn the shop). A shop that never received mail is "waiting",
// not stale: no warning until the first mail has arrived once.
function forwardingStatus(lastMailAt, now = new Date()) {
  const last = lastMailAt ? new Date(lastMailAt) : null;
  const hasMail = Boolean(last) && !Number.isNaN(last.getTime());
  return {
    lastMailAt: hasMail ? last.toISOString() : null,
    hasMail,
    stale: hasMail && (now.getTime() - last.getTime() > STALE_AFTER_MS),
  };
}

// --- Gmail forwarding check (5 Dec 2026) ---
// A forwarded order arrives with the CUSTOMER in the From: header —
// never check From: against the shop, that would block every real order.
// What identifies the forwarder is the ENVELOPE sender (MAIL FROM):
// when Gmail forwards, it rewrites the envelope sender to the
// forwarding account (the shop's Gmail), sometimes in SRS form.
// A stranger sending straight to the routing address has their own
// address as envelope sender, so they fail the check.
// X-Forwarded-For is NOT a match signal: Gmail sets it to the ORIGINAL
// sender (the customer), not the forwarder. It is stored only so a
// human can see the path a mail took.
// NOTE (unverified, see log mode): this assumes Gmail's envelope
// sender is the forwarding account (plain or SRS-of-the-forwarder).
// SRS normally encodes the ORIGINAL sender — if live mail shows the
// envelope sender is SRS-of-the-customer, this rule must change before
// 'enforce' (see the Received chain / Authentication-Results evidence
// stored with each row). That is why the check starts in 'log' mode.

// Pull the first bare address out of a header value:
// "Name <a@b.com>" -> a@b.com; "a@b.com" -> a@b.com. The local part
// allows '=' because SRS addresses use it as a separator.
const EMAIL_RE = /[A-Za-z0-9._%+\-=]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
function extractEmail(value) {
  if (!value) return null;
  const m = String(value).match(EMAIL_RE);
  return m ? m[0].toLowerCase() : null;
}

// Normalize an address the way Gmail treats it: case does not matter,
// googlemail.com is gmail.com, dots in a Gmail local part do not
// matter, and a '+tag' does not matter. Other domains: only the case
// is normalized — dots matter there.
function normalizeForwarderAddress(addr) {
  const email = extractEmail(addr);
  if (!email) return null;
  const [local, domainRaw] = email.split('@');
  const domain = domainRaw === 'googlemail.com' ? 'gmail.com' : domainRaw;
  const localNorm = domain === 'gmail.com'
    ? local.replace(/\./g, '').split('+')[0]
    : local;
  return { local: localNorm, domain };
}

function sameForwarder(a, b) {
  return Boolean(a && b && a.local === b.local && a.domain === b.domain);
}

// Parse an SRS address (SRS0=hash=ts=domain=local, or the SRS1 double
// form). The encoded ORIGINAL sender is the last '=' segment (local
// part) and the segment before it (its domain). Returns the normalized
// { local, domain } of the encoded sender, or null when not SRS.
function parseSrsAddress(addr) {
  const email = extractEmail(addr);
  if (!email) return null;
  const [local] = email.split('@');
  if (!/^srs[01]=/i.test(local)) return null;
  const parts = local.split('=');
  if (parts.length < 5) return null;
  const origLocal = parts[parts.length - 1];
  const origDomainRaw = parts[parts.length - 2];
  if (!origLocal || !origDomainRaw) return null;
  const domain = origDomainRaw.toLowerCase() === 'googlemail.com' ? 'gmail.com' : origDomainRaw.toLowerCase();
  const localNorm = domain === 'gmail.com' ? origLocal.replace(/\./g, '').split('+')[0] : origLocal.toLowerCase();
  return { local: localNorm, domain };
}

// Does this envelope-sender address belong to the shop (signup email)?
// Accepts the plain address, Gmail dot/plus-tag/googlemail variants,
// and SRS forms whose encoded sender is the shop.
function envelopeSenderMatches(senderAddr, signupEmail) {
  const shop = normalizeForwarderAddress(signupEmail);
  if (!shop) return { match: false, via: null };
  const srs = parseSrsAddress(senderAddr);
  if (srs) {
    return sameForwarder(srs, shop)
      ? { match: true, via: 'srs' }
      : { match: false, via: null };
  }
  const sender = normalizeForwarderAddress(senderAddr);
  return sameForwarder(sender, shop)
    ? { match: true, via: 'plain' }
    : { match: false, via: null };
}

// Verdict for one inbound mail. evidence: { envelopeFrom, returnPath,
// xForwardedFor, ... } as sent by the Cloudflare Worker (envelopeFrom
// falls back to the message `from` when an older Worker sends none).
// Only the envelope sender and the Return-Path are match candidates —
// X-Forwarded-For is the original sender (customer), never the forwarder.
function checkForwardingEvidence(evidence, signupEmail) {
  const ev = evidence || {};
  const candidates = [
    ['envelope', ev.envelopeFrom],
    ['return-path', ev.returnPath],
  ];
  let sawAddress = false;
  for (const [where, value] of candidates) {
    const addr = extractEmail(value);
    if (!addr) continue;
    sawAddress = true;
    const r = envelopeSenderMatches(addr, signupEmail);
    if (r.match) {
      return { verdict: 'match', matchedBy: where + (r.via === 'srs' ? ' (srs)' : ''), reason: 'envelope sender is the shop' };
    }
  }
  if (!sawAddress) return { verdict: 'missing', matchedBy: null, reason: 'no envelope sender in the evidence' };
  return { verdict: 'mismatch', matchedBy: null, reason: 'envelope sender is not the shop' };
}

module.exports = {
  FORWARDING_DOMAIN,
  ADDRESS_PREFIX,
  STALE_AFTER_MS,
  generateAddress,
  isShopAddress,
  extractShopAddress,
  isConfirmationMail,
  extractConfirmationCode,
  extractVerificationLink,
  forwardingStatus,
  extractEmail,
  normalizeForwarderAddress,
  parseSrsAddress,
  envelopeSenderMatches,
  checkForwardingEvidence,
};
