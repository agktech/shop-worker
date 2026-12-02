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
  // NOTE: forwarding-mode shops NEVER use this key — their own key is
  // required (worker.js). The fallback is Google-mode only.
  geminiFallbackKey: env('GEMINI_FALLBACK_KEY', ''),
  // Forwarding way (Way B): the Cloudflare Email Worker POSTs inbound mail
  // to /api/inbound with this shared secret in the X-Inbound-Secret header.
  // Empty = the endpoint refuses everything (fail closed).
  inboundSecret: env('INBOUND_SECRET', ''),
  // Sending in forwarding mode: 'postfix' (our own Postfix on the Oracle
  // server, SMTP to localhost:25), 'ses' (Amazon SES over SMTP) or
  // 'oracle' (Oracle Email Delivery over SMTP, port 587 STARTTLS).
  // From address is always no-reply.orders@agktechhub.com (send.js).
  sendProvider: env('SEND_PROVIDER', 'postfix'),
  sesSmtpHost: env('SES_SMTP_HOST', ''),
  sesSmtpPort: Number(env('SES_SMTP_PORT', '465')),
  sesSmtpUser: env('SES_SMTP_USER', ''),
  sesSmtpPass: env('SES_SMTP_PASSWORD', ''),
  // Oracle Email Delivery (OCI, region eu-frankfurt-1): SMTP relay on
  // port 587 with STARTTLS. Oracle blocks outbound port 25, but 587
  // is open, so this works with no support request. First 100
  // emails/day free, then $0.085 per 1,000.
  oedSmtpHost: env('OED_SMTP_HOST', 'smtp.email.eu-frankfurt-1.oci.oraclecloud.com'),
  oedSmtpPort: Number(env('OED_SMTP_PORT', '587')),
  oedSmtpUser: env('OED_SMTP_USER', ''),
  oedSmtpPass: env('OED_SMTP_PASSWORD', ''),
  forwardingDomain: 'orders.agktechhub.com',
  fromAddress: 'no-reply.orders@agktechhub.com',
  geminiModel: 'gemini-3-flash-preview', // gemini-2.5-flash returns 404, do not use
  // gmail.send is REQUIRED: the worker sends the summary email and the
  // Gmail-expiry reminder from the customer's own Gmail (gmail.js
  // sendAsCustomer calls /messages/send). gmail.readonly alone cannot
  // send — with readonly only, every summary email fails with 403.
  // Adding this scope means every customer must re-allow Gmail once.
  // spreadsheets + drive.file are for the Google Sheets order book
  // (sheets.js): the worker makes an "Order Book" Sheet in the
  // customer's own Drive and adds each new order as a row. drive.file
  // only sees files this app created, which is all find-or-create needs.
  // Adding scopes also means every customer must re-allow Google once.
  gmailScopes: [
    'openid', 'email', 'profile',
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/drive.file',
  ],
  missing() {
    return REQUIRED.filter((k) => !process.env[k]);
  },
};

module.exports = config;
