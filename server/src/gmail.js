// Shop Worker server — Gmail API (read + send as the customer).
// Scopes in config.js: gmail.readonly (read orders) + gmail.send
// (send the summary email / reminders). Send needs gmail.send —
// readonly alone fails with 403 on /messages/send.
// All calls use the customer's own Gmail token, never ours.
const google = require('./google');
const config = require('./config');
const { encrypt, decrypt } = require('./crypto');
const db = require('./db');

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';

// Get a working access token for a customer (refresh if needed).
// Returns { accessToken } or throws with code 'invalid_grant' when the
// permission was revoked or expired — the caller then marks Gmail disconnected.
async function accessTokenFor(customer) {
  if (customer.gmail_access_token && customer.gmail_token_expiry
    && new Date(customer.gmail_token_expiry).getTime() > Date.now() + 60000) {
    return decrypt(config.encryptionKey, customer.gmail_access_token);
  }
  const refresh = decrypt(config.encryptionKey, customer.gmail_refresh_token);
  if (!refresh) throw new Error('no gmail refresh token');
  const data = await google.refreshAccess(refresh);
  const expiry = new Date(Date.now() + data.expires_in * 1000);
  await db.query(
    `UPDATE customers SET gmail_access_token=$1, gmail_token_expiry=$2 WHERE id=$3`,
    [encrypt(config.encryptionKey, data.access_token), expiry, customer.id],
  );
  return data.access_token;
}

async function gmailFetch(customer, path, options = {}) {
  const token = await accessTokenFor(customer);
  const res = await fetch(`${GMAIL}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
  });
  if (res.status === 401) {
    // Token dead even after refresh: permission revoked or expired.
    const err = new Error('gmail unauthorized');
    err.code = 'gmail_unauthorized';
    throw err;
  }
  return res;
}

// List new message ids since a date (Gmail search). Skips trash/spam.
// Returns [{ id, threadId }] newest first.
async function listNewMessageIds(customer, sinceDate) {
  const after = Math.floor(new Date(sinceDate).getTime() / 1000);
  const q = new URLSearchParams({ q: `after:${after} -in:trash -in:spam`, maxResults: '50' });
  const res = await gmailFetch(customer, `/messages?${q.toString()}`);
  const data = await res.json();
  if (!res.ok) throw new Error(`gmail list failed: ${res.status}`);
  return data.messages || [];
}

// Fetch one full message: subject, from, date, plain-text body, headers.
async function getMessage(customer, id) {
  const res = await gmailFetch(customer, `/messages/${id}?format=full`);
  const data = await res.json();
  if (!res.ok) throw new Error(`gmail get failed: ${res.status}`);
  const headers = {};
  for (const h of data.payload?.headers || []) headers[h.name.toLowerCase()] = h.value;
  return {
    id: data.id,
    threadId: data.threadId,
    from: headers.from || '',
    subject: headers.subject || '',
    date: headers.date || '',
    listUnsubscribe: Boolean(headers['list-unsubscribe']),
    body: extractText(data.payload),
  };
}

function decodeB64url(s) {
  return Buffer.from((s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function extractText(part) {
  if (!part) return '';
  if (part.mimeType === 'text/plain' && part.body?.data) return decodeB64url(part.body.data);
  if (part.parts) {
    for (const p of part.parts) {
      if (p.mimeType === 'text/plain' && p.body?.data) return decodeB64url(p.body.data);
    }
    for (const p of part.parts) {
      const t = extractText(p);
      if (t) return t;
    }
  }
  return '';
}

// Send an email as the customer (from their own Gmail, to an address they own).
// Used for the summary email and the Gmail-expiry reminder.
async function sendAsCustomer(customer, to, subject, text) {
  const raw = Buffer.from(
    `To: ${to}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}`,
    'utf8',
  ).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const res = await gmailFetch(customer, '/messages/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`gmail send failed: ${res.status}`);
  return data.id;
}

module.exports = { accessTokenFor, listNewMessageIds, getMessage, sendAsCustomer };
