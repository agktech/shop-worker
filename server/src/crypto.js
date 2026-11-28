// Shop Worker server — crypto helpers.
// Two jobs: (1) encrypt Gmail tokens + Gemini keys at rest (AES-256-GCM),
// (2) sign session cookies (HMAC-SHA256). No secret is ever logged.
const crypto = require('node:crypto');

function keyFrom(secret) {
  // The ENCRYPTION_KEY env var is a base64 string (32 bytes) or a passphrase.
  // A passphrase is stretched with a fixed salt; the key itself is never stored.
  const raw = Buffer.from(secret, 'base64');
  if (raw.length === 32) return raw;
  return crypto.scryptSync(secret, 'shop-worker-v1', 32);
}

function encrypt(secret, plaintext) {
  if (!plaintext) return null;
  const key = keyFrom(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function decrypt(secret, value) {
  if (!value) return null;
  const key = keyFrom(secret);
  const buf = Buffer.from(value, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

// Session cookie: base64url(payload) + '.' + hex HMAC. Payload is JSON:
// { sub: customerId, email, owner: true|false, exp: unix seconds }
function signSession(secret, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('hex');
  return `${body}.${sig}`;
}

function verifySession(secret, cookie) {
  if (!cookie || typeof cookie !== 'string') return null;
  const dot = cookie.lastIndexOf('.');
  if (dot < 1) return null;
  const body = cookie.slice(0, dot);
  const sig = cookie.slice(dot + 1);
  const expect = crypto.createHmac('sha256', secret).update(body).digest('hex');
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload || !payload.sub || !payload.exp) return null;
    if (payload.exp * 1000 < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

module.exports = { encrypt, decrypt, signSession, verifySession };
