// Shop Worker server — the worker.
// One run: read new Gmail, let Gemini write the summary, save it,
// add new orders to the order book, email the summary to the customer.
// Runs on the timer (worker sweep) and on the "Get the summary now" button.
const config = require('./config');
const db = require('./db');
const gmail = require('./gmail');
const gemini = require('./gemini');
const extract = require('./extract');
const limits = require('./limits');
const sheets = require('./sheets');
const { decrypt } = require('./crypto');

async function getCounts(customerId) {
  const month = limits.monthKey();
  const trial = await db.query(
    `SELECT COUNT(*)::int AS n FROM summaries WHERE customer_id=$1 AND created_at >= (SELECT trial_started_at FROM customers WHERE id=$1)`,
    [customerId],
  );
  const monthRow = await db.query(
    `SELECT summaries_count FROM tokens WHERE customer_id=$1 AND month=$2`,
    [customerId, month],
  );
  return { trialUsed: trial.rows[0]?.n || 0, monthUsed: monthRow.rows[0]?.summaries_count || 0 };
}

async function runSummaryForCustomer(customer, { manual = false } = {}) {
  if (customer.status === 'blocked') return { ok: false, reason: 'blocked' };
  if (!customer.gmail_connected) return { ok: false, reason: 'gmail_not_connected' };
  const counts = await getCounts(customer.id);
  const allowed = limits.summariesAllowed(customer, counts);
  if (!allowed.allowed) return { ok: false, reason: allowed.reason };

  const since = customer.last_checked_at || new Date(Date.now() - 24 * 3600 * 1000);
  const ids = await gmail.listNewMessageIds(customer, since);
  if (ids.length === 0) {
    await db.query(`UPDATE customers SET last_checked_at=now() WHERE id=$1`, [customer.id]);
    // No new mail: do NOT save a summary row (that would burn one of the
    // customer's 20/100/200 summaries for nothing). Return the check time
    // so the dashboard can show "Checked just now — no new orders."
    // instead of silently showing yesterday's summary again.
    return { ok: true, empty: true, headline: 'No new orders.', checkedAt: new Date().toISOString() };
  }
  const messages = [];
  for (const { id } of ids) {
    try {
      const m = await gmail.getMessage(customer, id);
      if (!extract.isObviousBulk(m)) messages.push(m);
    } catch (e) {
      console.error('[worker] gmail get failed', id, e.message);
    }
  }
  if (messages.length === 0) {
    await db.query(`UPDATE customers SET last_checked_at=now() WHERE id=$1`, [customer.id]);
    return { ok: true, empty: true, headline: 'No new orders.', checkedAt: new Date().toISOString() };
  }

  const apiKey = customer.gemini_key
    ? decrypt(config.encryptionKey, customer.gemini_key)
    : config.geminiFallbackKey;
  if (!apiKey) return { ok: false, reason: 'no_gemini_key' };

  const prompt = extract.buildSummaryPrompt(customer.shop_name || customer.email, customer.business_type, messages);
  const { text, tokens } = await gemini.generate(apiKey, prompt);
  const summary = extract.parseSummaryResponse(text);

  // Save the summary + orders (duplicate orders are skipped by the unique key).
  const month = limits.monthKey();
  const saved = await db.query(
    `INSERT INTO summaries (customer_id, headline, body, new_orders, questions, tokens_used, sent_via, source_message_ids)
     VALUES ($1,$2,$3,$4,$5,$6,'email',$7) RETURNING id, created_at`,
    [customer.id, summary.headline, summary.body, summary.orders.length, summary.questions.length, tokens, messages.map((m) => m.id)],
  );
  const newOrders = [];
  for (const o of summary.orders) {
    // Dedup key: same order twice (two emails, one order) = one row.
    const crypto = require('node:crypto');
    const dedupKey = crypto.createHash('sha256')
      .update([o.customer, o.item, o.amount || 0, o.date || ''].join('|')).digest('hex');
    const receivedAt = new Date();
    const ins = await db.query(
      `INSERT INTO orders (customer_id, gmail_message_id, received_at, customer_name, order_text, amount, currency, source, status, dedup_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'Gmail','New',$8)
       ON CONFLICT (customer_id, dedup_key) DO NOTHING RETURNING id`,
      [customer.id, messages[0]?.id || '', receivedAt, o.customer, o.item, o.amount || 0, o.currency || 'AED', dedupKey],
    ).catch((e) => { console.error('[worker] order insert failed', e.message); return { rows: [] }; });
    if (ins.rows.length) {
      newOrders.push({ received_at: receivedAt, customer_name: o.customer, order_text: o.item, amount: o.amount || 0, currency: o.currency || 'AED', source: 'Gmail', status: 'New' });
    }
  }
  await db.query(
    `INSERT INTO tokens (customer_id, month, tokens_used, summaries_count) VALUES ($1,$2,$3,1)
     ON CONFLICT (customer_id, month) DO UPDATE SET tokens_used=tokens.tokens_used+EXCLUDED.tokens_used,
       summaries_count=tokens.summaries_count+1, updated_at=now()`,
    [customer.id, month, tokens],
  );
  await db.query(`UPDATE customers SET last_checked_at=now() WHERE id=$1`, [customer.id]);

  // Google Sheets order book: add the new orders to the customer's own
  // Sheet. Never fails the summary — a Sheets error is recorded and
  // shown on the dashboard instead.
  try {
    const sheet = await sheets.syncOrders(customer, newOrders);
    if (sheet.error) {
      await db.query(`UPDATE customers SET sheets_last_error=$1 WHERE id=$2`,
        [String(sheet.error).slice(0, 200), customer.id]);
    } else if (sheet.sheetId) {
      await db.query(
        `UPDATE customers SET sheets_spreadsheet_id=$1, sheets_last_sync_at=now(), sheets_last_error=NULL WHERE id=$2`,
        [sheet.sheetId, customer.id],
      );
      if (sheet.isNew) {
        // Fresh sheet: fill it with every order so far, not just today's.
        const all = await db.query(
          `SELECT received_at, customer_name, order_text, amount, currency, source, status
             FROM orders WHERE customer_id=$1 ORDER BY created_at ASC LIMIT 500`,
          [customer.id],
        );
        await sheets.appendOrderRows(customer, sheet.sheetId, all.rows).catch((e) =>
          console.error('[worker] sheets backfill failed', e.message));
      }
    }
  } catch (e) {
    console.error('[worker] sheets sync failed', e.message);
  }

  // Email the summary to the customer, from their own Gmail.
  let sent = false;
  try {
    await gmail.sendAsCustomer(
      customer,
      customer.email,
      `Your shop summary — ${summary.headline}`,
      `${summary.headline}\n\n${summary.body}\n\n— Shop Worker`,
    );
    sent = true;
    await db.query(`UPDATE summaries SET sent_via='email' WHERE id=$1`, [saved.rows[0].id]);
  } catch (e) {
    console.error('[worker] summary email failed', e.message);
  }

  return {
    ok: true,
    summaryId: saved.rows[0].id,
    headline: summary.headline,
    body: summary.body,
    newOrders: summary.orders.length,
    questions: summary.questions.length,
    tokens,
    sent,
  };
}

// Sweep: every customer whose timer is due, automatic on, not blocked.
async function sweepDue() {
  const { rows } = await db.query(
    `SELECT * FROM customers
      WHERE auto_enabled AND status IN ('trial','active') AND gmail_connected
      AND (last_checked_at IS NULL OR last_checked_at + (check_interval_minutes || ' minutes')::interval <= now())`,
  );
  const results = [];
  for (const customer of rows) {
    try {
      const r = await runSummaryForCustomer(customer);
      results.push({ customer: customer.email, ...r });
    } catch (e) {
      console.error('[worker] sweep failed for', customer.email, e.message);
      results.push({ customer: customer.email, ok: false, reason: e.message });
      if (e.code === 'gmail_unauthorized' || e.code === 'invalid_grant') {
        await db.query(
          `UPDATE customers SET gmail_connected=FALSE, gmail_expires_at=NULL WHERE id=$1`,
          [customer.id],
        ).catch(() => {});
      }
    }
  }
  return results;
}

// Gmail expiry reminders: 2 days before the permission ends, email the
// customer (from their own Gmail, while it still works) and flag it.
async function sendGmailReminders() {
  const { rows } = await db.query(
    `SELECT * FROM customers WHERE gmail_connected AND gmail_expires_at IS NOT NULL
      AND gmail_expires_at <= now() + interval '2 days'
      AND (reminder_sent_at IS NULL OR reminder_sent_at < gmail_expires_at - interval '2 days')`,
  );
  for (const customer of rows) {
    try {
      await gmail.sendAsCustomer(
        customer,
        customer.email,
        'Shop Worker — your Gmail permission ends in 2 days',
        'Your Gmail permission for Shop Worker ends in 2 days. Open your dashboard and tap "Re-allow Gmail", or summaries will stop.\n\n— Shop Worker',
      );
      await db.query(`UPDATE customers SET reminder_sent_at=now() WHERE id=$1`, [customer.id]);
    } catch (e) {
      console.error('[worker] reminder failed for', customer.email, e.message);
    }
  }
  return rows.length;
}

module.exports = { runSummaryForCustomer, sweepDue, sendGmailReminders, getCounts };
