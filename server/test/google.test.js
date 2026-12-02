// Shop Worker — Google sign-in scopes (sign-in only, decided 2 Dec 2026).
// The app asks Google ONLY for openid, email, profile — name + email.
// No Gmail read/send, no Drive, no Sheets. The forwarding way is the
// only way in; the order book lives in the app (+ Excel download).
process.env.GOOGLE_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.GOOGLE_REDIRECT_URI = 'https://example.test/api/auth/callback';
process.env.SESSION_SECRET = 'test-session-secret';
process.env.ENCRYPTION_KEY = 'test-encryption-key';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const google = require('../src/google');

describe('google scopes (sign-in only)', () => {
  it('requests exactly openid, email, profile — nothing else', () => {
    assert.deepEqual(config.googleScopes, ['openid', 'email', 'profile']);
  });

  it('authUrl asks for exactly those three scopes', () => {
    const u = new URL(google.authUrl('state123'));
    assert.equal(u.searchParams.get('scope'), 'openid email profile');
    assert.equal(u.searchParams.get('client_id'), 'test-client-id');
    assert.equal(u.searchParams.get('redirect_uri'), 'https://example.test/api/auth/callback');
    assert.equal(u.searchParams.get('state'), 'state123');
  });

  it('authUrl never asks for Gmail, Drive or Sheets', () => {
    const raw = google.authUrl('state123');
    for (const banned of ['gmail.readonly', 'gmail.send', 'spreadsheets', 'drive.file', 'googleapis.com/auth/gmail', 'googleapis.com/auth/drive']) {
      assert.ok(!raw.includes(banned), `authUrl must not contain ${banned}`);
    }
  });

  it('hasGmailScope is true only when a Gmail scope was granted', () => {
    assert.equal(google.hasGmailScope('openid email profile https://www.googleapis.com/auth/gmail.readonly'), true);
    assert.equal(google.hasGmailScope('openid email profile https://www.googleapis.com/auth/gmail.send'), true);
    assert.equal(google.hasGmailScope('openid email profile'), false);
    assert.equal(google.hasGmailScope(''), false);
    assert.equal(google.hasGmailScope(undefined), false);
    assert.equal(google.hasGmailScope(null), false);
  });
});
