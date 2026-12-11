// Shop Worker server — the worker.
// One run: read new mail, let Gemini write the summary, save it,
// add new orders to the order book, email the summary to the customer.
// Runs on the timer (worker sweep) and on the "Get the summary now" button.
//
// Two intake modes (customers.intake_mode):
//   'google'     — read the shop's Gmail (gmail.js), send the summary from
//                  their own Gmail. Exactly as Phase 1 worked. The shop's
//                  own Gemini key first, our fallback key if they have none.
//   'forwarding' — read new mail from incoming_messages (forwarded to the
//                  shop's own shop-xxx@orders.agktechhub.com address),
//                  send the summary from no-reply.orders@agktechhub.com
//                  via our own mail server (send.js). The shop's OWN Gemini
//                  key is REQUIRED — no fallback. No key = no summaries.
// Sheets sync runs for Google shops only (it needs the Google grant).
// Raw forwarded mail older than 30 days is deleted by the sweep (privacy).
const config = require('./config');
const db = require('./db');
const gmail = require('./gmail');
const gemini = require('./gemini');
const extract = require('./extract');
const limits = require('./limits');
const receiptSkip = require('./receipt-skip');
const diag = require('./diagnostics');
const sheets = require('./sheets');
const send = require('./send');
const { decrypt } = require('./crypto');

const DEFAULT_DEPS = { db, gmail, gemini, extract, limits, sheets, send };

async function getCounts(customer, queryFn = db.query) {
  const month = limits.monthKey();
  const trial = await queryFn(
    `SELECT COUNT(*)::int AS n FROM summaries WHERE customer_id=$1 AND created_at >= (SELECT trial_started_at FROM customers WHERE id=$1)`,
    [customer.id],
  );
  const monthRow = await queryFn(
    `SELECT summaries_count FROM tokens WHERE customer_id=$1 AND month=$2`,
    [customer.id, month],
  );
  return { trialUsed: trial.rows[0]?.n || 0, monthUsed: monthRow.rows[0]?.summaries_count || 0 };
}

async function runSummaryForCustomer(customer, { manual = false, deps = DEFAULT_DEPS } = {}) {
  if (customer.status === 'blocked') return { ok: false, reason: 'blocked' };
  const isForwarding = customer.intake_mode === 'forwarding';
  // Google shops need Gmail connected. Forwarding shops never touch Gmail.
  if (!isForwarding && !customer.gmail_connected) return { ok: false, reason: 'gmail_not_connected' };
  const counts = await getCounts(customer, deps.db.query);
  const allowed = deps.limits.summariesAllowed(customer, counts);
  if (!allowed.allowed) return { ok: false, reason: allowed.reason };

  const since = customer.last_checked_at || new Date(Date.now() - 24 * 3600 * 1000);
  const messages = [];
  let inboundRows = [];
  if (isForwarding) {
    // New mail = unprocessed forwarded rows, oldest first. Confirmation
    // mail never reaches here (stored processed=true on arrival).
    const { rows } = await deps.db.query(
      `SELECT id, from_addr, subject, body_text, received_at FROM incoming_messages
        WHERE customer_id=$1 AND NOT processed ORDER BY received_at ASC LIMIT 50`,
      [customer.id],
    );
    inboundRows = rows;
    for (const r of rows) {
      const m = {
        id: `in-${r.id}`, from: r.from_addr || '', subject: r.subject || '',
        date: r.received_at, body: r.body_text || '', listUnsubscribe: false,
      };
      // Safety net for our own summary email (subject "Your shop summary — ..."):
      // it comes back through Gmail forwarding and its body lists the orders.
      // Gemini would read it and save the same orders again with today's date.
      // Skip it here (the row is still marked processed below). The primary
      // guard is inbound.js, which marks it processed on arrival.
      if (String(r.subject || '').toLowerCase().startsWith('your shop summary')) continue;
      // Safety net for payment receipts and bank alerts (Easypaisa,
      // JazzCash, Telenor Bank ...): they are not orders. The primary
      // guard is inbound.js, which marks them processed on arrival by
      // the ORIGINAL sender; this catches mail that arrived before that
      // guard existed. The row is still marked processed below.
      // Note: from_addr here is the Gmail forwarding envelope (the shop
      // owner's own address), so the match is mostly on the subject.
      if (receiptSkip.isReceiptMail(m)) {
        const line = `[worker] skipped receipt mail from ${String(m.from || '').slice(0, 100)} (receipt mail)`;
        console.log(line);
        diag.record(line);
        diag.bumpDrop('receipt mail');
        continue;
      }
      if (!deps.extract.isObviousBulk(m)) messages.push(m);
    }
  } else {
    const ids = await deps.gmail.listNewMessageIds(customer, since);
    if (ids.length === 0) {
      await deps.db.query(`UPDATE customers SET last_checked_at=now() WHERE id=$1`, [customer.id]);
      // No new mail: do NOT save a summary row (that would burn one of the
      // customer's 20/100/200 summaries for nothing). Return the check time
      // so the dashboard can show "Checked just now — no new orders."
      // instead of silently showing yesterday's summary again.
      return { ok: true, empty: true, headline: 'No new orders.', checkedAt: new Date().toISOString() };
    }
    for (const { id } of ids) {
      try {
        const m = await deps.gmail.getMessage(customer, id);
        // Same receipt guard as the forwarding branch: a payment
        // receipt or bank alert in the shop's Gmail is not an order.
        if (receiptSkip.isReceiptMail(m)) {
          const line = `[worker] skipped receipt mail from ${String(m.from || '').slice(0, 100)} (receipt mail)`;
          console.log(line);
          diag.record(line);
          diag.bumpDrop('receipt mail');
          continue;
        }
        if (!deps.extract.isObviousBulk(m)) messages.push(m);
      } catch (e) {
        console.error('[worker] gmail get failed', id, e.message);
      }
    }
  }
  if (messages.length === 0) {
    await deps.db.query(`UPDATE customers SET last_checked_at=now() WHERE id=$1`, [customer.id]);
    return { ok: true, empty: true, headline: 'No new orders.', checkedAt: new Date().toISOString() };
  }

  // Gemini key: forwarding shops MUST use their own key (no fallback).
  // Google shops: own key first, our fallback key if they have none.
  const ownKey = customer.gemini_key ? decrypt(config.encryptionKey, customer.gemini_key) : null;
  const apiKey = ownKey || (isForwarding ? null : config.geminiFallbackKey);
  if (!apiKey) return { ok: false, reason: 'no_gemini_key' };

  const prompt = deps.extract.buildSummaryPrompt(customer.shop_name || customer.email, customer.business_type, messages);
  const { text, tokens } = await deps.gemini.generate(apiKey, prompt);
  const summary = deps.extract.parseSummaryResponse(text);

  // Hard rule (11 Dec 2026): never save an order with no amount, no
  // item or an unknown customer. Gemini can still return one — a
  // payment receipt read as an order (amount null) — so drop it here:
  // it never reaches the order book and never counts in the headline.
  // The summary body may still mention it (Gemini's text) for the
  // owner to check, but the book stays clean.
  const validOrders = summary.orders.filter((o) => deps.extract.isValidOrder(o));
  const droppedCount = summary.orders.length - validOrders.length;
  if (droppedCount) {
    const line = `[worker] dropped ${droppedCount} invalid order(s) (no amount / no item / unknown customer)`;
    console.log(line);
    diag.record(line);
    diag.bumpDrop('invalid order');
  }
  // The headline counts only saved orders, not what Gemini claimed.
  let headline = summary.headline;
  if (droppedCount) {
    headline = validOrders.length === 0
      ? 'No new orders.'
      : `${validOrders.length} new order${validOrders.length === 1 ? '' : 's'}.`;
    if (summary.questions.length) {
      headline += ` ${summary.questions.length} question${summary.questions.length === 1 ? '' : 's'} with no reply.`;
    }
  }

  // Save the summary + orders (duplicate orders are skipped by the unique key).
  const month = deps.limits.monthKey();
  const saved = await deps.db.query(
    `INSERT INTO summaries (customer_id, headline, body, new_orders, questions, tokens_used, sent_via, source_message_ids)
     VALUES ($1,$2,$3,$4,$5,$6,'email',$7) RETURNING id, created_at`,
    [customer.id, headline, summary.body, validOrders.length, summary.questions.length, tokens, messages.map((m) => m.id)],
  );
  const source = isForwarding ? 'Email' : 'Gmail';
  const newOrders = [];
  for (const o of validOrders) {
    // Dedup key: same order twice (two emails, one order) = one row.
    const crypto = require('node:crypto');
    const dedupKey = crypto.createHash('sha256')
      .update([o.customer, o.item, o.amount || 0, o.date || ''].join('|')).digest('hex');
    const receivedAt = new Date();
    const amount = (o.amount === null || o.amount === undefined) ? null : o.amount;
    const extra = o.unconfirmed ? JSON.stringify({ unconfirmed: true }) : '{}';
    const ins = await deps.db.query(
      `INSERT INTO orders (customer_id, gmail_message_id, received_at, customer_name, order_text, amount, currency, source, status, dedup_key, extra)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'New',$9,$10)
       ON CONFLICT (customer_id, dedup_key) DO NOTHING RETURNING id`,
      [customer.id, messages[0]?.id || '', receivedAt, o.customer, o.item, amount, o.currency || 'AED', source, dedupKey, extra],
    ).catch((e) => { console.error('[worker] order insert failed', e.message); return { rows: [] }; });
    if (ins.rows.length) {
      newOrders.push({ received_at: receivedAt, customer_name: o.customer, order_text: o.item, amount, currency: o.currency || 'AED', source, status: 'New' });
    }
  }
  await deps.db.query(
    `INSERT INTO tokens (customer_id, month, tokens_used, summaries_count) VALUES ($1,$2,$3,1)
     ON CONFLICT (customer_id, month) DO UPDATE SET tokens_used=tokens.tokens_used+EXCLUDED.tokens_used,
       summaries_count=tokens.summaries_count+1, updated_at=now()`,
    [customer.id, month, tokens],
  );
  await deps.db.query(`UPDATE customers SET last_checked_at=now() WHERE id=$1`, [customer.id]);

  // Forwarding: the summary is saved, so the mail is done — mark the rows
  // processed now. A failed run (above) leaves them unprocessed, so the
  // next check re-reads them. Rows skipped as bulk mail are marked too:
  // they were looked at and are not orders.
  if (isForwarding && inboundRows.length) {
    await deps.db.query(
      `UPDATE incoming_messages SET processed=TRUE WHERE customer_id=$1 AND id = ANY($2::uuid[])`,
      [customer.id, inboundRows.map((r) => r.id)],
    ).catch((e) => console.error('[worker] mark processed failed', e.message));
  }

  // Google Sheets order book (Google shops only — it needs the Google
  // grant; forwarding shops have the in-app book + Excel instead).
  // Never fails the summary — a Sheets error is recorded and shown
  // on the dashboard instead.
  if (!isForwarding) {
    try {
      const sheet = await deps.sheets.syncOrders(customer, newOrders);
      if (sheet.error) {
        await deps.db.query(`UPDATE customers SET sheets_last_error=$1 WHERE id=$2`,
          [String(sheet.error).slice(0, 200), customer.id]);
      } else if (sheet.sheetId) {
        await deps.db.query(
          `UPDATE customers SET sheets_spreadsheet_id=$1, sheets_last_sync_at=now(), sheets_last_error=NULL WHERE id=$2`,
          [sheet.sheetId, customer.id],
        );
        if (sheet.isNew) {
          // Fresh sheet: fill it with every order so far, not just today's.
          const all = await deps.db.query(
            `SELECT received_at, customer_name, order_text, amount, currency, source, status
               FROM orders WHERE customer_id=$1 ORDER BY created_at ASC LIMIT 500`,
            [customer.id],
          );
          await deps.sheets.appendOrderRows(customer, sheet.sheetId, all.rows).catch((e) =>
            console.error('[worker] sheets backfill failed', e.message));
        }
      }
    } catch (e) {
      console.error('[worker] sheets sync failed', e.message);
    }
  }

  // Email the summary to the customer.
  // Forwarding: from our address, via our mail server.
  // Google: from their own Gmail, as before.
  let sent = false;
  try {
    if (isForwarding) {
      await deps.send.sendSummary(
        customer,
        {
          subject: `Your shop summary — ${headline}`,
          text: `${headline}\n\n${summary.body}\n\n— Shop Worker`,
        },
      );
    } else {
      await deps.gmail.sendAsCustomer(
        customer,
        customer.email,
        `Your shop summary — ${headline}`,
        `${headline}\n\n${summary.body}\n\n— Shop Worker`,
      );
    }
    sent = true;
    await deps.db.query(`UPDATE summaries SET sent_via='email' WHERE id=$1`, [saved.rows[0].id]);
  } catch (e) {
    console.error('[worker] summary email failed', e.message);
  }

  return {
    ok: true,
    summaryId: saved.rows[0].id,
    headline,
    body: summary.body,
    newOrders: validOrders.length,
    questions: summary.questions.length,
    tokens,
    sent,
  };
}

// Delete raw forwarded mail older than 30 days. Only the summary +
// order lines are kept long-term. Returns how many rows were deleted.
async function cleanupOldInbound(queryFn = db.query) {
  const { rows } = await queryFn(
    `DELETE FROM incoming_messages WHERE received_at < now() - interval '30 days' RETURNING id`,
  );
  if (rows.length) console.log(`[worker] cleaned ${rows.length} inbound rows older than 30 days`);
  return rows.length;
}

// Sweep: every customer whose timer is due, automatic on, not blocked.
// Google shops need Gmail connected; forwarding shops never do.
async function sweepDue() {
  await cleanupOldInbound().catch((e) => console.error('[worker] cleanup failed', e.message));
  const { rows } = await db.query(
    `SELECT * FROM customers
      WHERE auto_enabled AND status IN ('trial','active') AND (gmail_connected OR intake_mode='forwarding')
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
// Google shops only — forwarding shops have no Gmail permission to lose.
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

module.exports = { runSummaryForCustomer, sweepDue, sendGmailReminders, getCounts, cleanupOldInbound };
