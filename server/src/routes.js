// Shop Worker server — HTTP API routes.
// Plain Node http, no framework. JSON in, JSON out.
// Auth: signed session cookie (see crypto.js). Owner = email on the list.
const crypto = require('node:crypto');
const config = require('./config');
const db = require('./db');
const google = require('./google');
const gmail = require('./gmail');
const gemini = require('./gemini');
const worker = require('./worker');
const limits = require('./limits');
const forwarding = require('./forwarding');
const inbound = require('./inbound');
const settings = require('./settings');
const diagnostics = require('./diagnostics');
const payments = require('./payments');
const whopPayments = require('./whop-payments');
const send = require('./send');
const { encrypt, decrypt, signSession, verifySession } = require('./crypto');

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

// Raw body as a Buffer, exactly as it arrived — the Gumroad Ping
// signature is an HMAC over these bytes, so the body must never be
// parsed and re-encoded before the check.
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    req.on('data', (c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      length += buf.length;
      if (length > 1e6) { req.destroy(); return reject(new Error('body too large')); }
      chunks.push(buf);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k) out[k] = decodeURIComponent(v.join('='));
  }
  return out;
}

function setSession(res, payload) {
  const cookie = signSession(config.sessionSecret, payload);
  const attrs = ['Path=/', 'HttpOnly', 'SameSite=None', 'Max-Age=2592000']; // 30 days
  // SameSite=None + Secure: the frontends live on other sites
  // (shopworker.agktechhub.com and shop-worker.pages.dev), so the cookie
  // must travel cross-site.
  if (config.apiPublicUrl.startsWith('https://')) attrs.push('Secure');
  res.setHeader('Set-Cookie', `sw_session=${cookie}; ${attrs.join('; ')}`);
}

async function requireSession(req) {
  const payload = verifySession(config.sessionSecret, parseCookies(req).sw_session);
  if (!payload) return null;
  const { rows } = await db.query(`SELECT * FROM customers WHERE id=$1`, [payload.sub]);
  return rows[0] || null;
}

function isOwner(customer) {
  return customer && config.ownerEmails.includes((customer.email || '').toLowerCase());
}

function publicCustomer(c) {
  return {
    id: c.id, email: c.email, name: c.name, shopName: c.shop_name,
    businessType: c.business_type, plan: c.plan_id, status: c.status,
    trialEndsAt: c.trial_ends_at, autoEnabled: c.auto_enabled,
    paidUntil: c.paid_until || null, graceUntil: c.grace_until || null,
    // Payment email: the email the shop pays with on Gumroad, which may
    // differ from the sign-in email. NULL means "use the sign-in email".
    paymentEmail: c.payment_email || null,
    checkIntervalMinutes: c.check_interval_minutes,
    tokenLimitMonthly: c.token_limit_monthly,
    gmailConnected: c.gmail_connected,
    gmailDaysLeft: google.gmailDaysLeft(c),
    hasGeminiKey: Boolean(c.gemini_key),
    isOwner: isOwner(c),
    // Forwarding way (Way B): the shop's own routing address + Gmail code.
    intakeMode: c.intake_mode || 'google',
    forwardingAddress: c.forwarding_address || null,
    forwardingCode: c.forwarding_code || null,
    forwardingVerifyLink: c.forwarding_verify_link || null,
    forwardingVerifiedAt: c.forwarding_verified_at || null,
  };
}

// Forwarding status for one customer: last inbound mail + stale warning.
// stale = mail used to arrive, but nothing for 3 days (forwarding may be broken).
async function forwardingInfo(customerId) {
  const { rows } = await db.query(
    `SELECT MAX(received_at) AS last FROM incoming_messages WHERE customer_id=$1`,
    [customerId],
  );
  return forwarding.forwardingStatus(rows[0]?.last || null);
}

async function usageFor(customerId) {
  const month = limits.monthKey();
  const today = new Date().toISOString().slice(0, 10);
  const m = await db.query(
    `SELECT tokens_used, summaries_count FROM tokens WHERE customer_id=$1 AND month=$2`,
    [customerId, month],
  );
  const t = await db.query(
    `SELECT COALESCE(SUM(tokens_used),0)::int AS n, COUNT(*)::int AS c FROM summaries
      WHERE customer_id=$1 AND created_at::date=$2`,
    [customerId, today],
  );
  const trial = await db.query(
    `SELECT COUNT(*)::int AS n FROM summaries WHERE customer_id=$1
      AND created_at >= (SELECT trial_started_at FROM customers WHERE id=$1)`,
    [customerId],
  );
  const ordersToday = await db.query(
    `SELECT COUNT(*)::int AS n FROM orders WHERE customer_id=$1 AND created_at::date=$2`,
    [customerId, today],
  );
  const unanswered = await db.query(
    `SELECT COUNT(*)::int AS n FROM summaries WHERE customer_id=$1 AND questions > 0 AND created_at::date=$2`,
    [customerId, today],
  );
  return {
    monthTokens: m.rows[0]?.tokens_used || 0,
    monthSummaries: m.rows[0]?.summaries_count || 0,
    todayTokens: t.rows[0]?.n || 0,
    trialUsed: trial.rows[0]?.n || 0,
    ordersToday: ordersToday.rows[0]?.n || 0,
    unansweredToday: unanswered.rows[0]?.n || 0,
  };
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;

  // CORS for the frontends (custom domain + Pages). Echo the request
  // Origin only when it is one of the allowed origins — a single static
  // origin would lock the other frontend out: its API calls would be
  // blocked and it would look signed out even with a valid session.
  const origin = req.headers.origin;
  if (origin && config.corsOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  }

  try {
    if (path === '/api/health') {
      let dbOk = false;
      try { await db.query('SELECT 1'); dbOk = true; } catch { /* down */ }
      return json(res, 200, { ok: true, db: dbOk, time: new Date().toISOString() });
    }

    // ---- Inbound mail (forwarding way) — shared-secret auth, NO session.
    // The Cloudflare Email Worker posts here. Wrong secret = 401, no detail.
    // Unknown address / bad input = 200 + dropped (never reveal, never throw).
    if (path === '/api/inbound' && req.method === 'POST') {
      if (!inbound.checkSecret(req.headers['x-inbound-secret'])) {
        return json(res, 401, { error: 'unauthorized' });
      }
      const body = await readBody(req).catch(() => null);
      if (!body || typeof body !== 'object') {
        // Log it: this drop used to be silent, so a mail whose body
        // the server could not read as JSON vanished with no trace.
        const dropLine = '[inbound] dropped mail: body is not a JSON object';
        console.log(dropLine);
        diagnostics.record(dropLine);
        diagnostics.bumpDrop('bad json body');
        return json(res, 200, { ok: true, dropped: true });
      }
      const result = await inbound.processInbound(db, body);
      // A genuine processing failure (DB error, etc.) is not an
      // intentional drop: answer 500 so the Worker throws and
      // Cloudflare retries the mail instead of silently losing it.
      if (result && result.ok === false) return json(res, 500, { error: 'inbound failed' });
      return json(res, 200, result);
    }

    // ---- Gumroad Ping (automatic payments) — signature auth, NO session.
    // Gumroad POSTs here on every sale, refund and cancellation. The body
    // is form-encoded, not JSON. Bad signature = 401; stale ping = 400;
    // a malformed ping is logged and answered 400 — never a crash, never
    // a 500 (a 500 would make Gumroad retry a ping that can never work).
    if (path === '/api/webhooks/gumroad' && req.method === 'POST') {
      const rawBody = await readRawBody(req).catch(() => null);
      if (rawBody === null) return json(res, 400, { error: 'bad body' });
      const sig = payments.verifySignature(config.gumroadPingSecret, rawBody, req.headers['x-gumroad-signature']);
      if (!sig.ok) {
        console.log(`[gumroad] rejected ping: ${sig.reason}`);
        return json(res, sig.status || 401, { error: sig.reason });
      }
      if (sig.unsigned) {
        // Fail closed (18 Dec 2026): no secret set = refuse every ping,
        // same as Whop. An unsigned ping must never turn a plan on.
        console.log('[gumroad] ping refused — GUMROAD_PING_SECRET is not set');
        return json(res, 503, { error: 'webhook secret is not set' });
      }
      const fields = payments.parsePingBody(rawBody);
      // Gumroad's own test ping: log it, answer 200, turn nothing on.
      if (String(fields.test || '') === 'true') {
        console.log('[gumroad] test ping ignored');
        return json(res, 200, { ok: true, test: true });
      }
      let result;
      try {
        result = await payments.processPing(db, fields);
      } catch (e) {
        console.error('[gumroad] ping failed', e.message);
        return json(res, 400, { error: 'ping failed' });
      }
      if (!result.ok) {
        console.log(`[gumroad] ping not processed: ${result.reason}`);
        return json(res, 400, { error: result.reason });
      }
      return json(res, 200, result);
    }

    // ---- Whop payments — signature auth, NO session.
    // Whop POSTs signed JSON here. Bad signature = 401; stale = 400;
    // no secret set = 503 (fail closed — never accept unsigned Whop
    // events). A malformed event is answered 400, never a crash.
    if (path === '/api/webhooks/whop' && req.method === 'POST') {
      const rawBody = await readRawBody(req).catch(() => null);
      if (rawBody === null) return json(res, 400, { error: 'bad body' });
      // Production and Sandbox have separate secrets; whichever one
      // verifies chooses the profile (API key, base URL, plan IDs).
      const profiles = [
        { name: 'production', secret: config.whopWebhookSecret, apiKey: config.whopApiKey,
          apiBaseUrl: config.whopApiBaseUrl, productIds: config.whopProductIds,
          regularPlanIds: config.whopRegularPlanIds, plusPlanIds: config.whopPlusPlanIds,
          regularYearlyPlanIds: config.whopRegularYearlyPlanIds,
          plusYearlyPlanIds: config.whopPlusYearlyPlanIds, testPlanIds: config.whopTestPlanIds },
        { name: 'sandbox', secret: config.whopSandboxWebhookSecret, apiKey: config.whopSandboxApiKey,
          apiBaseUrl: config.whopSandboxApiBaseUrl, productIds: config.whopSandboxProductIds,
          regularPlanIds: config.whopSandboxRegularPlanIds, plusPlanIds: config.whopSandboxPlusPlanIds,
          regularYearlyPlanIds: '', plusYearlyPlanIds: '', testPlanIds: '' },
      ];
      let profile = null;
      let sig = null;
      for (const candidate of profiles) {
        if (!candidate.secret) continue;
        const attempt = whopPayments.verifyWhopSignature(candidate.secret, rawBody, req.headers);
        if (attempt.ok) { profile = candidate; sig = attempt; break; }
        sig = attempt;
      }
      if (!profile) {
        const reason = sig ? sig.reason : 'webhook secret is not set';
        console.log(`[whop] rejected webhook: ${reason}`);
        return json(res, sig ? (sig.status || 401) : 503, { error: reason });
      }
      let envelope;
      try { envelope = JSON.parse(rawBody.toString('utf8')); }
      catch { return json(res, 400, { error: 'bad json' }); }
      let result;
      try {
        result = await whopPayments.processWhopEvent(db, envelope, {
          ...profile,
          apiVersionDate: config.whopApiVersionDate,
        });
        result.profile = profile.name;
      } catch (e) {
        // A genuine failure: answer 500 so Whop retries the delivery.
        console.error('[whop] webhook failed', e.message);
        return json(res, 500, { error: 'webhook failed' });
      }
      if (!result.ok) {
        console.log(`[whop] webhook not processed: ${result.reason}`);
        return json(res, 400, { error: result.reason });
      }
      return json(res, 200, result);
    }

    // ---- Sign-in (Google) ----
    if (path === '/api/auth/google' && req.method === 'GET') {
      const state = crypto.randomBytes(16).toString('hex');
      res.setHeader('Set-Cookie', `sw_oauth_state=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600`);
      res.writeHead(302, { Location: google.authUrl(state) });
      return res.end();
    }

    if (path === '/api/auth/callback' && req.method === 'GET') {
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      if (!code || state !== parseCookies(req).sw_oauth_state) {
        return json(res, 400, { error: 'bad oauth callback' });
      }
      const tokens = await google.exchangeCode(code);
      const me = await google.userinfo(tokens.access_token);
      const now = new Date();
      const trialEnds = new Date(now.getTime() + 7 * 86400000);
      // New signups are 'forwarding' with their own routing address.
      // Existing customers (ON CONFLICT) keep their mode and address.
      let customer = null;
      for (let attempt = 0; attempt < 3 && !customer; attempt++) {
        const address = forwarding.generateAddress();
        try {
          const { rows } = await db.query(
            `INSERT INTO customers (google_sub, email, name, plan_id, status, trial_started_at, trial_ends_at, plan_started_at, intake_mode, forwarding_address)
             VALUES ($1,$2,$3,'trial','trial',now(),$4,now(),'forwarding',$5)
             ON CONFLICT (email) DO UPDATE SET google_sub=EXCLUDED.google_sub, name=EXCLUDED.name
             RETURNING *`,
            [me.sub, me.email.toLowerCase(), me.name || '', trialEnds, address],
          );
          customer = rows[0];
        } catch (e) {
          // Random address collided with another shop's (near-impossible):
          // try a fresh one. Anything else is a real error — stop.
          if (e.code !== '23505' || attempt === 2) throw e;
        }
      }
      // Gmail tokens (encrypted at rest). Only store them when Google
      // actually granted Gmail access: sign-in-only grants (openid /
      // email / profile) carry no Gmail scope, so such a customer must
      // never be marked Gmail-connected. Refresh token only comes on
      // first consent.
      const hasGmail = google.hasGmailScope(tokens.scope);
      const updates = [];
      const params = [];
      if (hasGmail && tokens.refresh_token) {
        updates.push(`gmail_refresh_token=$${params.length + 1}`);
        params.push(encrypt(config.encryptionKey, tokens.refresh_token));
        updates.push(`gmail_connected=TRUE`);
        // Testing grant lasts 7 days from now.
        updates.push(`gmail_expires_at=$${params.length + 1}`);
        params.push(new Date(now.getTime() + 7 * 86400000));
      }
      if (hasGmail && tokens.access_token) {
        updates.push(`gmail_access_token=$${params.length + 1}`);
        params.push(encrypt(config.encryptionKey, tokens.access_token));
        updates.push(`gmail_token_expiry=$${params.length + 1}`);
        params.push(new Date(now.getTime() + (tokens.expires_in || 3600) * 1000));
      }
      if (updates.length) {
        params.push(customer.id);
        await db.query(`UPDATE customers SET ${updates.join(', ')} WHERE id=$${params.length}`, params);
      }
      setSession(res, { sub: customer.id, email: customer.email, exp: Math.floor(Date.now() / 1000) + 2592000 });
      // Back to the primary frontend (the first allowed origin — the
      // custom domain), not the API root (which has no page).
      res.writeHead(302, { Location: config.corsOrigins[0] || '/' });
      return res.end();
    }

    if (path === '/api/auth/logout' && req.method === 'POST') {
      const attrs = ['Path=/', 'HttpOnly', 'SameSite=None', 'Max-Age=0'];
      if (config.apiPublicUrl.startsWith('https://')) attrs.push('Secure');
      res.setHeader('Set-Cookie', `sw_session=; ${attrs.join('; ')}`);
      return json(res, 200, { ok: true });
    }

    // ---- Everything below needs a signed-in customer ----
    const customer = await requireSession(req);
    if (!customer) return json(res, 401, { error: 'sign in first' });

    if (path === '/api/me') {
      const usage = await usageFor(customer.id);
      const plan = (await db.query(`SELECT * FROM plans WHERE id=$1`, [customer.plan_id])).rows[0];
      return json(res, 200, { customer: publicCustomer(customer), plan, usage, nudge: limits.upgradeNudge(customer, usage.monthSummaries) });
    }

    if (path === '/api/dashboard' && req.method === 'GET') {
      const usage = await usageFor(customer.id);
      const latest = await db.query(
        `SELECT id, headline, body, new_orders, questions, tokens_used, sent_via, created_at
           FROM summaries WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 1`,
        [customer.id],
      );
      const orders = await db.query(
        `SELECT id, received_at, customer_name, order_text, amount, currency, source, status, extra
           FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 20`,
        [customer.id],
      );
      const fwd = await forwardingInfo(customer.id);
      const lastSummary = await db.query(
        `SELECT tokens_used FROM summaries WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 1`,
        [customer.id],
      );
      const sheetRow = await db.query(
        `SELECT sheets_spreadsheet_id, sheets_last_sync_at, sheets_last_error FROM customers WHERE id=$1`,
        [customer.id],
      );
      const sheet = sheetRow.rows[0] || {};
      // Newest forwarding-confirmation mail, for the verification card:
      // the shop taps it to see the Google verification link.
      const verifyRow = await db.query(
        `SELECT from_addr, subject, received_at FROM incoming_messages
           WHERE customer_id=$1 AND is_confirmation ORDER BY received_at DESC LIMIT 1`,
        [customer.id],
      );
      const verifyMail = verifyRow.rows[0] || null;
      const sheets = require('./sheets');
      return json(res, 200, {
        customer: publicCustomer(customer),
        usage: { ...usage, tokensLeft: Math.max(0, customer.token_limit_monthly - usage.monthTokens) },
        latestSummary: latest.rows[0] || null,
        lastSummaryTokens: lastSummary.rows[0]?.tokens_used || 0,
        orders: orders.rows,
        // Forwarding way: address, Gmail code, verification link + the
        // confirmation mail it came in, last mail + stale warning, and
        // whether summaries are stopped for want of the shop's own key.
        forwarding: {
          address: customer.forwarding_address || null,
          code: customer.forwarding_code || null,
          verifiedAt: customer.forwarding_verified_at || null,
          verifyLink: customer.forwarding_verify_link || null,
          verificationMail: verifyMail
            ? { from: verifyMail.from_addr, subject: verifyMail.subject, receivedAt: verifyMail.received_at }
            : null,
          lastMailAt: fwd.lastMailAt,
          hasMail: fwd.hasMail,
          stale: fwd.stale,
          needsKey: customer.intake_mode === 'forwarding' && !customer.gemini_key,
        },
        sheets: {
          spreadsheetId: sheet.sheets_spreadsheet_id || null,
          url: sheet.sheets_spreadsheet_id ? sheets.sheetUrl(sheet.sheets_spreadsheet_id) : null,
          lastSyncAt: sheet.sheets_last_sync_at || null,
          error: sheet.sheets_last_error || null,
        },
        nudge: limits.upgradeNudge(customer, usage.monthSummaries),
        limitMessage: limits.limitMessage(
          limits.summariesAllowed(customer, { trialUsed: usage.trialUsed, monthUsed: usage.monthSummaries }).reason,
          customer.plan_id,
        ),
      });
    }

    if (path === '/api/orders' && req.method === 'GET') {
      const status = url.searchParams.get('status');
      const q = (url.searchParams.get('q') || '').trim();
      const where = ['customer_id=$1'];
      const params = [customer.id];
      if (status) { params.push(status); where.push(`status=$${params.length}`); }
      if (q) { params.push(`%${q}%`); where.push(`(customer_name ILIKE $${params.length} OR order_text ILIKE $${params.length})`); }
      const { rows } = await db.query(
        `SELECT id, received_at, customer_name, order_text, amount, currency, source, status, extra
           FROM orders WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT 100`,
        params,
      );
      return json(res, 200, { orders: rows });
    }

    if (path === '/api/summaries' && req.method === 'GET') {
      const { rows } = await db.query(
        `SELECT id, headline, body, new_orders, questions, tokens_used, sent_via, created_at
           FROM summaries WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 30`,
        [customer.id],
      );
      return json(res, 200, { summaries: rows });
    }

    const summaryFix = path.match(/^\/api\/summaries\/([0-9a-f-]{36})$/);
    if (summaryFix && req.method === 'POST') {
      const body = await readBody(req);
      const { rows } = await db.query(
        `UPDATE summaries SET headline=$1, body=$2 WHERE id=$3 AND customer_id=$4 RETURNING id`,
        [String(body.headline || ''), String(body.body || ''), summaryFix[1], customer.id],
      );
      if (!rows.length) return json(res, 404, { error: 'summary not found' });
      return json(res, 200, { ok: true });
    }

    const messageView = path.match(/^\/api\/messages\/([\w-]+)$/);
    if (messageView && req.method === 'GET') {
      const msg = await gmail.getMessage(customer, messageView[1]);
      return json(res, 200, { from: msg.from, subject: msg.subject, date: msg.date, body: msg.body });
    }

    if (path === '/api/summary/now' && req.method === 'POST') {
      const result = await worker.runSummaryForCustomer(customer, { manual: true });
      if (!result.ok) {
        return json(res, 200, { ok: false, reason: result.reason, message: limits.limitMessage(result.reason, customer.plan_id) || result.reason });
      }
      return json(res, 200, result);
    }

    if (path === '/api/settings' && req.method === 'GET') {
      const fwd = await forwardingInfo(customer.id);
      return json(res, 200, {
        shopName: customer.shop_name, businessType: customer.business_type,
        autoEnabled: customer.auto_enabled, checkIntervalMinutes: customer.check_interval_minutes,
        tokenLimitMonthly: customer.token_limit_monthly, hasGeminiKey: Boolean(customer.gemini_key),
        gmailConnected: customer.gmail_connected, gmailDaysLeft: google.gmailDaysLeft(customer),
        intakeMode: customer.intake_mode || 'google',
        forwardingAddress: customer.forwarding_address || null,
        forwardingVerifiedAt: customer.forwarding_verified_at || null,
        forwardingLastMailAt: fwd.lastMailAt, forwardingStale: fwd.stale,
        paymentEmail: customer.payment_email || null,
      });
    }

    // ---- Payment email (signed-in shop only) ----
    // The email the shop pays with on Gumroad. It may differ from the
    // email they signed in with — saving it here means a Gumroad sale
    // with that email turns on their plan by itself. Saving it also
    // links a payment they already made with that email, so a shop who
    // paid with a different email does not lose access when the trial
    // ends. An empty value clears it (back to the sign-in email).
    // The row updated is always the signed-in shop's own — a shop can
    // never set another shop's payment email.
    if (path === '/api/settings/payment-email' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const parsed = payments.parsePaymentEmail(body.payment_email ?? body.paymentEmail);
      if (parsed === false) return json(res, 400, { error: 'enter a real email address' });
      await db.query(
        `UPDATE customers SET payment_email=$1, updated_at=now() WHERE id=$2`, [parsed, customer.id],
      );
      let linked = null;
      if (parsed) {
        let result = await payments.linkUnmatchedByEmail(db, customer, parsed);
        if (!result.linked) result = await whopPayments.linkUnmatchedByEmail(db, customer, parsed);
        if (result.linked) linked = result;
      }
      return json(res, 200, {
        ok: true, paymentEmail: parsed,
        linked: Boolean(linked),
        planId: linked ? linked.planId : null,
        billingCycle: linked ? linked.billingCycle : null,
      });
    }

    if (path === '/api/settings' && req.method === 'POST') {
      const body = await readBody(req);
      const minutes = Number(body.checkIntervalMinutes);
      const planMin = (await db.query(`SELECT check_minutes FROM plans WHERE id=$1`, [customer.plan_id])).rows[0]?.check_minutes || 30;
      const updates = [];
      const params = [];
      const set = (col, val) => { params.push(val); updates.push(`${col}=$${params.length}`); };
      if (typeof body.shopName === 'string') set('shop_name', body.shopName.slice(0, 120));
      if (['shop', 'doctor', 'hotel', 'tutor', 'trader'].includes(body.businessType)) set('business_type', body.businessType);
      if (typeof body.autoEnabled === 'boolean') set('auto_enabled', body.autoEnabled);
      // Intake mode switch: a shop can move between Google and forwarding.
      // Switching to forwarding without an address makes one for them.
      if (body.intakeMode === 'google' || body.intakeMode === 'forwarding') {
        set('intake_mode', body.intakeMode);
        if (body.intakeMode === 'forwarding' && !customer.forwarding_address) {
          set('forwarding_address', forwarding.generateAddress());
        }
      }
      // New routing address: the old one stops working at once (the Worker
      // routes by the address on the row, and the old one matches nothing).
      if (body.resetForwardingAddress === true) {
        set('forwarding_address', forwarding.generateAddress());
        set('forwarding_code', null);
        set('forwarding_verify_link', null);
        set('forwarding_verified_at', null);
      }
      // Timer: any whole minutes from the plan minimum (Regular/Trial 30, Plus 15)
      // up to 24 hours (1440). The sweep runs every minute and checks
      // last_checked_at + interval, so any value works — no fixed list.
      if (Number.isInteger(minutes) && minutes >= planMin && minutes <= 1440) set('check_interval_minutes', minutes);
      if (Number.isInteger(body.tokenLimitMonthly) && body.tokenLimitMonthly >= 1000) set('token_limit_monthly', body.tokenLimitMonthly);
      if (typeof body.geminiKey === 'string' && body.geminiKey.trim()) set('gemini_key', encrypt(config.encryptionKey, body.geminiKey.trim()));
      if (!updates.length) return json(res, 400, { error: 'nothing to update' });
      params.push(customer.id);
      await db.query(`UPDATE customers SET ${updates.join(', ')}, updated_at=now() WHERE id=$${params.length}`, params);
      return json(res, 200, { ok: true });
    }

    // ---- Forwarding way: test + reset (signed-in customer only) ----
    if (path === '/api/forwarding/test-connection' && req.method === 'POST') {
      if (!customer.forwarding_address) return json(res, 400, { error: 'no forwarding address yet' });
      try {
        await send.sendMail({
          to: customer.forwarding_address,
          subject: 'Shop Worker test mail — please ignore',
          text: 'This is a test from Shop Worker. If you see "Test mail arrived" on your dashboard, your forwarding address works.\n\n— Shop Worker',
        });
        return json(res, 200, { ok: true, sentAt: new Date().toISOString() });
      } catch (e) {
        console.error('[api] test mail failed', e.message);
        return json(res, 500, { error: `could not send the test mail: ${e.message}` });
      }
    }

    if (path === '/api/forwarding/test-key' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      // Test the key in the box (which may not be saved yet); fall back to
      // the stored key. The key is never logged and never returned.
      const pasted = typeof body.key === 'string' ? body.key.trim() : '';
      let key = pasted || null;
      if (!key && customer.gemini_key) {
        try { key = decrypt(config.encryptionKey, customer.gemini_key); } catch { key = null; }
      }
      if (!key) return json(res, 200, { ok: false, reason: 'no_key' });
      try {
        const out = await gemini.generate(key, 'Reply with exactly: ok');
        return json(res, 200, { ok: /ok/i.test(out.text || ''), reason: /ok/i.test(out.text || '') ? undefined : 'unexpected reply' });
      } catch (e) {
        return json(res, 200, { ok: false, reason: 'key_rejected', error: e.message });
      }
    }

    if (path === '/api/forwarding/reset-address' && req.method === 'POST') {
      const address = forwarding.generateAddress();
      await db.query(
        `UPDATE customers SET forwarding_address=$1, forwarding_code=NULL, forwarding_verify_link=NULL, forwarding_verified_at=NULL, updated_at=now() WHERE id=$2`,
        [address, customer.id],
      );
      return json(res, 200, { ok: true, forwardingAddress: address });
    }

    const orderStatus = path.match(/^\/api\/orders\/([0-9a-f-]{36})\/status$/);
    if (orderStatus && req.method === 'POST') {
      const body = await readBody(req);
      if (!['New', 'Processing', 'Completed'].includes(body.status)) return json(res, 400, { error: 'bad status' });
      const { rows } = await db.query(
        `UPDATE orders SET status=$1 WHERE id=$2 AND customer_id=$3 RETURNING id`,
        [body.status, orderStatus[1], customer.id],
      );
      if (!rows.length) return json(res, 404, { error: 'order not found' });
      return json(res, 200, { ok: true });
    }

    // ---- Owner only (/admin) ----
    if (path.startsWith('/api/admin')) {
      if (!isOwner(customer)) return json(res, 403, { error: 'owner only' });

      if (path === '/api/admin/customers' && req.method === 'GET') {
        const { rows } = await db.query(
          `SELECT c.id, c.email, c.name, c.shop_name, c.plan_id, c.status, c.created_at, c.gmail_connected, c.gmail_expires_at,
                  c.trial_ends_at, c.paid_until, c.grace_until, c.intake_mode, c.forwarding_address, COALESCE(t.summaries_count,0) AS month_summaries,
                  COALESCE(t.tokens_used,0) AS month_tokens
             FROM customers c
             LEFT JOIN tokens t ON t.customer_id=c.id AND t.month=$1
            ORDER BY c.created_at DESC`,
          [limits.monthKey()],
        );
        return json(res, 200, { customers: rows.map((r) => ({ ...r, gmailDaysLeft: google.gmailDaysLeft(r) })) });
      }

      // Gumroad payments (owner only): recent sales, refunds and
      // cancellations, newest first, with the shop each one matched to.
      if (path === '/api/admin/gumroad-sales' && req.method === 'GET') {
        return json(res, 200, { sales: await payments.listSales(db) });
      }

      // Link an unmatched sale to a shop by hand (owner only): the plan
      // turns on with the same price-to-plan mapping as the webhook.
      const saleLink = path.match(/^\/api\/admin\/gumroad-sales\/(.+)\/link$/);
      if (saleLink && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const saleId = decodeURIComponent(saleLink[1]);
        if (!body.customerId || typeof body.customerId !== 'string') {
          return json(res, 400, { error: 'customerId is required' });
        }
        const result = await payments.linkSale(db, saleId, body.customerId);
        if (!result.ok) return json(res, result.status || 400, { error: result.reason });
        return json(res, 200, result);
      }

      // Whop payments (owner only): recent Whop events, newest first.
      if (path === '/api/admin/whop-events' && req.method === 'GET') {
        return json(res, 200, { sales: await whopPayments.listWhopEvents(db) });
      }

      const whopLink = path.match(/^\/api\/admin\/whop-events\/(.+)\/link$/);
      if (whopLink && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const webhookId = decodeURIComponent(whopLink[1]);
        if (!body.customerId || typeof body.customerId !== 'string') {
          return json(res, 400, { error: 'customerId is required' });
        }
        const result = await whopPayments.linkWhopEvent(db, webhookId, body.customerId);
        if (!result.ok) return json(res, result.status || 400, { error: result.reason });
        return json(res, 200, result);
      }

      if (path === '/api/admin/stats' && req.method === 'GET') {
        const total = await db.query(`SELECT COUNT(*)::int AS n FROM customers`);
        const paying = await db.query(`SELECT plan_id, COUNT(*)::int AS n FROM customers WHERE status='active' GROUP BY plan_id`);
        const monthSum = await db.query(`SELECT COALESCE(SUM(summaries_count),0)::int AS n FROM tokens WHERE month=$1`, [limits.monthKey()]);
        const attention = await db.query(
          `SELECT email, name, shop_name, plan_id, trial_ends_at, gmail_expires_at, FALSE AS forwarding_stale FROM customers
            WHERE status IN ('trial','active') AND (trial_ends_at <= now() + interval '2 days' OR gmail_expires_at <= now() + interval '2 days')`,
        );
        // Forwarding shops whose mail stopped: verified once, but nothing
        // arrived for 3 days — their forwarding rule may be broken.
        const fwdStale = await db.query(
          `SELECT email, name, shop_name, plan_id, trial_ends_at, NULL AS gmail_expires_at, TRUE AS forwarding_stale
             FROM customers c
            WHERE c.intake_mode='forwarding' AND c.status IN ('trial','active')
              AND c.forwarding_verified_at IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM incoming_messages m WHERE m.customer_id=c.id AND m.received_at > now() - interval '3 days')`,
        );
        return json(res, 200, {
          totalCustomers: total.rows[0].n,
          payingByPlan: paying.rows,
          monthSummaries: monthSum.rows[0].n,
          // No payments in Phase 1: revenue is $0 until payment lands.
          revenueCents: 0,
          needsAttention: [...attention.rows, ...fwdStale.rows],
        });
      }

      // Owner diagnostics: recent inbound log lines, drop counts and
      // per-shop last mail, for the admin panel's Diagnostics section.
      // Read-only. The owner copies it and pastes it to Muse when a
      // mail goes missing — no mail bodies, secrets or keys in it.
      if (path === '/api/admin/diagnostics' && req.method === 'GET') {
        return json(res, 200, await diagnostics.getDiagnostics(db));
      }

      // Forwarding check mode (owner only): 'log' (off, default) keeps
      // every mail; 'enforce' (on) drops non-exempt mail whose
      // forwarding evidence does not match the shop. Stored in the
      // settings table so it survives a restart.
      if (path === '/api/admin/forwarding-check' && req.method === 'GET') {
        return json(res, 200, { mode: await settings.getForwardingCheckMode(db) });
      }
      if (path === '/api/admin/forwarding-check' && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        if (body.mode !== 'log' && body.mode !== 'enforce') return json(res, 400, { error: 'mode must be log or enforce' });
        return json(res, 200, { mode: await settings.setForwardingCheckMode(db, body.mode) });
      }

      const block = path.match(/^\/api\/admin\/customers\/([0-9a-f-]{36})\/(block|unblock)$/);
      if (block && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const id = block[1];
        if (block[2] === 'block') {
          await db.query(`UPDATE customers SET status='blocked' WHERE id=$1`, [id]);
          await db.query(
            `INSERT INTO blocked (customer_id, reason, blocked_by) VALUES ($1,$2,$3)
             ON CONFLICT (customer_id) DO UPDATE SET reason=EXCLUDED.reason, blocked_at=now(), blocked_by=EXCLUDED.blocked_by`,
            [id, String(body.reason || 'blocked by owner'), customer.email],
          );
        } else {
          await db.query(`UPDATE customers SET status='active' WHERE id=$1`, [id]);
          await db.query(`DELETE FROM blocked WHERE customer_id=$1`, [id]);
        }
        return json(res, 200, { ok: true });
      }
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('[api]', e.message);
    if (e.code === 'gmail_unauthorized' || e.code === 'invalid_grant') {
      return json(res, 401, { error: 'gmail disconnected — re-allow Gmail' });
    }
    return json(res, 500, { error: 'server error' });
  }
}

module.exports = { handle };
