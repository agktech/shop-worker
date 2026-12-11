// Shop Worker server — order finding + summary prompt.
// Two steps: (1) a cheap rule filter drops obvious bulk mail before it ever
// reaches Gemini; (2) Gemini reads the rest and returns structured JSON.
// Pure functions here are unit-tested (server/test/extract.test.js).

// Obvious bulk mail: a list-unsubscribe header from a marketing sender.
// Real order emails never carry one. When unsure, keep the email —
// Gemini decides, the filter only drops the obvious.
function isObviousBulk(msg) {
  const from = (msg.from || '').toLowerCase();
  const subject = (msg.subject || '').toLowerCase();
  if (!msg.listUnsubscribe) return false;
  if (/noreply|no-reply|donotreply|newsletter|marketing|offers|deals@/.test(from)) return true;
  if (/unsubscribe|newsletter|weekly deals|daily deals/.test(subject)) return true;
  return false;
}

// A real order has ALL THREE: a customer name, an item the shop sells,
// and an amount of money. If any one is missing, it is NOT an order —
// do not list it in orders at all, not even as unconfirmed.
// NOT AN ORDER — never list these in orders, even if they mention money
// or a product: payment receipts, money-transfer confirmations, bank
// messages, bills, invoices the shop received, OTP and security codes,
// account alerts, newsletters, adverts, delivery tracking notes.
// A receipt, bill or bank message is never a customer asking the shop
// for something, so it is never an order.
function buildSummaryPrompt(shopName, businessType, messages) {
  const lines = messages.map((m, i) => (
    `--- EMAIL ${i + 1} ---\nFrom: ${m.from}\nDate: ${m.date}\nSubject: ${m.subject}\n${(m.body || '').slice(0, 4000)}`
  )).join('\n\n');
  return [
    `You read order emails for a small shop called "${shopName}" (type: ${businessType}).`,
    'A real order has ALL THREE: a customer name, an item the shop sells, and an amount of money. If any one is missing, it is NOT an order — do not list it in orders at all, not even as unconfirmed.',
    'NOT AN ORDER — never list these in orders, even if they mention money or a product: payment receipts, money-transfer confirmations, bank messages, bills, invoices the shop received, OTP and security codes, account alerts, newsletters, adverts, delivery tracking notes. These are not customer orders.',
    'Read the emails below. Ignore everything that is not an order or a question about an order.',
    'Return ONLY valid JSON, no other text, no code fences:',
    '{"orders":[{"customer":"name","item":"what they ordered","amount":120,"currency":"AED","date":"2026-11-29","question":false,"unconfirmed":false}],"questions":["exact question text that needs a reply"],"headline":"3 new orders. 1 question with no reply.","body":"One short line per order: customer, item, amount. Then one line per question."}',
    'Rules: amount is a number only — never guess a price. Exception: if an email IS clearly a customer asking the shop to send them something, but the price or the exact item is written unclearly, list it once with amount null, unconfirmed true and UNCONFIRMED in that order\'s body line instead of guessing. A receipt, bill or bank message is never clearly a customer order, so this exception never applies to them. currency is AED unless the email says another. date is YYYY-MM-DD from the email date. question is true when the email asks something instead of placing an order. If there are no orders and no questions, return empty arrays and headline "No new orders.".',
    '',
    lines,
  ].join('\n');
}

// Hard rule (11 Dec 2026): an order only counts when it has a real
// amount, a real item and a known customer. Gemini can still return a
// bad order (e.g. a payment receipt read as an order, amount null) —
// the worker drops it here so it never reaches the order book.
// Amount must be a positive number: null, 0 and NaN are not an order.
function isValidOrder(o) {
  if (!o) return false;
  const amount = o.amount;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return false;
  if (!String(o.item || '').trim()) return false;
  const customer = String(o.customer || '').trim();
  if (!customer || customer.toLowerCase() === 'unknown') return false;
  return true;
}

// Parse Gemini's reply: strip code fences, JSON.parse, fill safe defaults.
function parseSummaryResponse(text) {
  const clean = String(text || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  const start = clean.indexOf('{');
  const end = clean.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('gemini did not return JSON');
  const data = JSON.parse(clean.slice(start, end + 1));
  const orders = Array.isArray(data.orders) ? data.orders.map((o) => ({
    customer: String(o.customer || 'Unknown'),
    item: String(o.item || ''),
    // No price stated = null, never 0-by-guessing. The worker drops
    // amount-null orders (hard rule, 11 Dec 2026) so a receipt read as
    // an order never reaches the order book; the summary body may still
    // carry the UNCONFIRMED line for the owner to check.
    amount: (o.amount === null || o.amount === undefined || o.amount === '') ? null : (Number(o.amount) || 0),
    currency: String(o.currency || 'AED'),
    date: String(o.date || ''),
    question: Boolean(o.question),
    unconfirmed: Boolean(o.unconfirmed),
  })) : [];
  const questions = Array.isArray(data.questions) ? data.questions.map(String) : [];
  return {
    orders,
    questions,
    headline: String(data.headline || `${orders.length} new orders.`),
    body: String(data.body || ''),
  };
}

module.exports = { isObviousBulk, buildSummaryPrompt, parseSummaryResponse, isValidOrder };
