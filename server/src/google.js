// Shop Worker server — Google OAuth (sign-in + Gmail read + Sheets order book).
// One web OAuth client, scopes: openid, email, profile, gmail.readonly,
// gmail.send, spreadsheets, drive.file.
// The client is created in Google Cloud Console (Testing, 100 users).
// This file only uses it; it never creates it.
const config = require('./config');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';

function authUrl(state) {
  const q = new URLSearchParams({
    client_id: config.googleClientId,
    redirect_uri: config.googleRedirectUri,
    response_type: 'code',
    scope: config.gmailScopes.join(' '),
    access_type: 'offline', // we need a refresh token for Gmail
    prompt: 'consent', // make sure a refresh token is returned every time
    state,
  });
  return `${AUTH_URL}?${q.toString()}`;
}

async function exchangeCode(code) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: config.googleClientId,
      client_secret: config.googleClientSecret,
      redirect_uri: config.googleRedirectUri,
      grant_type: 'authorization_code',
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`google token exchange failed: ${data.error || res.status}`);
  return data; // { access_token, refresh_token?, expires_in, id_token, scope }
}

async function refreshAccess(refreshToken) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: config.googleClientId,
      client_secret: config.googleClientSecret,
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(`google token refresh failed: ${data.error || res.status}`);
    err.code = data.error;
    throw err;
  }
  return data; // { access_token, expires_in, scope }
}

async function userinfo(accessToken) {
  const res = await fetch(USERINFO_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`google userinfo failed: ${res.status}`);
  return data; // { sub, email, name, picture }
}

// True when the stored Gmail permission is about to run out (Testing = 7 days).
// The dashboard warns at 2 days left; the server emails a reminder at 2 days.
function gmailDaysLeft(customer) {
  if (!customer.gmail_connected || !customer.gmail_expires_at) return null;
  const ms = new Date(customer.gmail_expires_at).getTime() - Date.now();
  return Math.floor(ms / 86400000);
}

module.exports = { authUrl, exchangeCode, refreshAccess, userinfo, gmailDaysLeft };
