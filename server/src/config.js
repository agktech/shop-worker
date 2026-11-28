// Shop Worker server — config. All secrets come from the environment.
// Nothing secret is ever written to a file, a log or a chat.
const REQUIRED = ['DATABASE_URL', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'SESSION_SECRET', 'ENCRYPTION_KEY'];

function env(name, fallback = undefined) {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

const config = {
  port: Number(env('PORT', '8788')),
  databaseUrl: env('DATABASE_URL', ''),
  googleClientId: env('GOOGLE_CLIENT_ID', ''),
  googleClientSecret: env('GOOGLE_CLIENT_SECRET', ''),
  // Must match the redirect URI registered on the Google OAuth client.
  googleRedirectUri: env('GOOGLE_REDIRECT_URI', ''),
  sessionSecret: env('SESSION_SECRET', ''),
  encryptionKey: env('ENCRYPTION_KEY', ''),
  ownerEmails: (env('OWNER_EMAILS', 'asifgkazi@gmail.com,agktech25@gmail.com'))
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  corsOrigin: env('CORS_ORIGIN', ''), // e.g. https://shop-worker.pages.dev
  apiPublicUrl: env('API_PUBLIC_URL', ''),
  // Fallback Gemini key (ours) used only when a customer has no key yet.
  // One summary costs less than one cent. Never log it.
  geminiFallbackKey: env('GEMINI_FALLBACK_KEY', ''),
  geminiModel: 'gemini-3-flash-preview', // gemini-2.5-flash returns 404, do not use
  gmailScopes: [
    'openid', 'email', 'profile',
    'https://www.googleapis.com/auth/gmail.readonly',
  ],
  missing() {
    return REQUIRED.filter((k) => !process.env[k]);
  },
};

module.exports = config;
