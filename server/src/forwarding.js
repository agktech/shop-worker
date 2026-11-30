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
// subject "Gmail Forwarding Confirmation". The link in it cannot be used
// (it sits in our mailbox, not the shop's) — the code is the way.
function isConfirmationMail(from, subject) {
  const f = String(from || '').toLowerCase();
  const s = String(subject || '').toLowerCase();
  return f.includes(CONFIRM_FROM) || s.includes('gmail forwarding confirmation');
}

// Pull the confirmation code out of the email text. Gmail writes it as
// "enter this code: 12345678" — an 8-digit number. Fall back to the first
// 6–10 digit run. Returns the code string, or null.
function extractConfirmationCode(text) {
  const t = String(text || '');
  const near = t.match(/code[^0-9]{0,30}?(\d{6,10})/i);
  if (near) return near[1];
  const eight = t.match(/\b(\d{8})\b/);
  if (eight) return eight[1];
  const any = t.match(/\b(\d{6,10})\b/);
  return any ? any[1] : null;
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

module.exports = {
  FORWARDING_DOMAIN,
  ADDRESS_PREFIX,
  STALE_AFTER_MS,
  generateAddress,
  isShopAddress,
  extractShopAddress,
  isConfirmationMail,
  extractConfirmationCode,
  forwardingStatus,
};
