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
  // Frontends that may call the API (comma-separated): the custom domain
  // first (primary — post-login redirects go there), then Pages.
  // The API echoes the request Origin only when it is in this list, so
  // a single static origin cannot lock the other frontend out.
  corsOrigins: (env('CORS_ORIGIN', 'https://shopworker.agktechhub.com,https://shop-worker.pages.dev'))
    .split(',').map((s) => s.trim()).filter(Boolean),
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
  // Gumroad Ping (automatic payments, 10 Dec 2026): Gumroad signs its
  // sale/refund/cancellation pings with this secret (HMAC-SHA256) when
  // signing is turned on in Gumroad Settings → Advanced. Empty = the
  // webhook accepts pings without a signature (testing only — set the
  // secret in Portainer before going live, then turn signing on in
  // Gumroad). Never log it.
  gumroadPingSecret: env('GUMROAD_PING_SECRET', ''),
  // Whop payments (16 Dec 2026): Whop signs JSON webhooks with this
  // ws_... secret. Empty = the endpoint refuses everything (fail
  // closed). Plan/variant IDs map a Whop plan to Regular/Plus; the
  // test list is only for the hidden $1 test product and must be
  // emptied after the test. Never log the secret.
  whopWebhookSecret: env('WHOP_WEBHOOK_SECRET', ''),
  // Whop API verification: the webhook is the instant trigger, then
  // the server re-reads the payment/membership from Whop's Current
  // API before turning a plan on. Read-only key, server env only.
  // Empty = payments are recorded but NOT auto-activated.
  whopApiKey: env('WHOP_API_KEY', ''),
  whopApiBaseUrl: env('WHOP_API_BASE_URL', 'https://api.whop.com/api/v1'),
  whopApiVersionDate: env('WHOP_API_VERSION_DATE', '2026-07-01'),
  whopProductIds: env('WHOP_PRODUCT_IDS', ''),
  whopRegularPlanIds: env('WHOP_REGULAR_PLAN_IDS', ''),
  whopPlusPlanIds: env('WHOP_PLUS_PLAN_IDS', ''),
  whopRegularYearlyPlanIds: env('WHOP_REGULAR_YEARLY_PLAN_IDS', ''),
  whopPlusYearlyPlanIds: env('WHOP_PLUS_YEARLY_PLAN_IDS', ''),
  whopTestPlanIds: env('WHOP_TEST_PLAN_IDS', ''),
  // Whop Sandbox (16 Dec 2026, Asif's word: test without payment
  // first). Separate sandbox account, secret, read-only key and plan
  // IDs. The route picks the profile whose secret verifies, so
  // sandbox and production can run side by side; empty the sandbox
  // values after the test to close it.
  whopSandboxWebhookSecret: env('WHOP_SANDBOX_WEBHOOK_SECRET', ''),
  whopSandboxApiKey: env('WHOP_SANDBOX_API_KEY', ''),
  whopSandboxApiBaseUrl: env('WHOP_SANDBOX_API_BASE_URL', 'https://sandbox-api.whop.com/api/v1'),
  whopSandboxProductIds: env('WHOP_SANDBOX_PRODUCT_IDS', ''),
  whopSandboxRegularPlanIds: env('WHOP_SANDBOX_REGULAR_PLAN_IDS', ''),
  whopSandboxPlusPlanIds: env('WHOP_SANDBOX_PLUS_PLAN_IDS', ''),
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
  // Gmail forwarding check (5 Dec 2026): 'log' (default) = store the
  // verdict + log it but accept the mail; 'enforce' = drop non-exempt
  // mail whose forwarding evidence does not match the shop's signup
  // email. Stay in 'log' until real Gmail-forwarded mail proves the
  // match — only then switch to 'enforce'. Any other value = 'log'.
  forwardingCheckMode: env('FORWARDING_CHECK_MODE', 'log'),
  geminiModel: 'gemini-3-flash-preview', // gemini-2.5-flash returns 404, do not use
  // Google sign-in ONLY (decided 2 Dec 2026): the app asks Google for
  // the customer's name and email, nothing else. No Gmail read, no
  // Gmail send, no Drive, no Sheets — the forwarding way is the only
  // way in, and the order book lives in the app (+ Excel download).
  // Older tokens (the owner's Google-mode account) still carry the
  // old scopes until they expire; new sign-ins get these three only.
  googleScopes: ['openid', 'email', 'profile'],
  missing() {
    return REQUIRED.filter((k) => !process.env[k]);
  },
};

module.exports = config;
