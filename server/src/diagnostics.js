// Shop Worker — admin diagnostics.
// The server keeps the last ~200 inbound log lines in memory (no DB,
// no disk) so the owner can see what happened to a mail without
// opening Portainer. The admin panel copies this as plain text to
// paste to Muse for a fast root-cause check.
// Never record mail bodies, subjects, secrets, keys or tokens here —
// only addresses, verdicts and counts. The buffer and the drop
// counters reset when the server restarts (they are a diagnostic aid,
// not billing).
const MAX_LINES = 200;
const lines = []; // { t, text }
const dropReasons = {}; // reason -> count, this process lifetime

function record(text) {
  lines.push({ t: new Date().toISOString(), text: String(text || '') });
  if (lines.length > MAX_LINES) lines.shift();
}

function bumpDrop(reason) {
  dropReasons[reason] = (dropReasons[reason] || 0) + 1;
}

function snapshot() {
  return { lines: lines.slice(), drops: { ...dropReasons } };
}

// For tests only: empty the buffer and the counters.
function clear() {
  lines.length = 0;
  for (const k of Object.keys(dropReasons)) delete dropReasons[k];
}

async function getDiagnostics(db) {
  const today = new Date().toISOString().slice(0, 10);
  const counts = await db.query(
    `SELECT (SELECT COUNT(*)::int FROM customers) AS customers,
            (SELECT COUNT(*)::int FROM incoming_messages WHERE received_at::date=$1) AS messages_today,
            (SELECT COUNT(*)::int FROM orders WHERE created_at::date=$1) AS orders_today,
            (SELECT COUNT(*)::int FROM summaries WHERE created_at::date=$1) AS summaries_today`,
    [today],
  );
  const shops = await db.query(
    `SELECT c.email, c.shop_name, c.name, c.forwarding_address, c.forwarding_verified_at,
            (SELECT MAX(received_at) FROM incoming_messages m WHERE m.customer_id=c.id) AS last_mail_at,
            (SELECT fwd_verdict FROM incoming_messages m WHERE m.customer_id=c.id ORDER BY received_at DESC LIMIT 1) AS last_verdict
       FROM customers c ORDER BY c.created_at DESC`,
  );
  const recent = await db.query(
    `SELECT from_addr, subject, received_at, fwd_verdict
       FROM incoming_messages ORDER BY received_at DESC LIMIT 10`,
  );
  return {
    time: new Date().toISOString(),
    uptimeSec: Math.floor(process.uptime()),
    ...counts.rows[0],
    ...snapshot(),
    shops: shops.rows,
    recentMail: recent.rows,
  };
}

module.exports = { record, bumpDrop, snapshot, clear, getDiagnostics, MAX_LINES };
