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

// One Gemini call reads all new candidate emails and returns JSON:
// { orders: [{customer, item, amount, currency, date, question, unconfirmed}],
//   questions: ["..."], headline: "...", body: "..." }
// A "question" is an email that asks something and needs a reply (not an order).
// unconfirmed = Gemini could not find the price or the item: the order line
// is marked UNCONFIRMED instead of guessing a value. Never invent a price.
function buildSummaryPrompt(shopName, businessType, messages) {
  const lines = messages.map((m, i) => (
    `--- EMAIL ${i + 1} ---\nFrom: ${m.from}\nDate: ${m.date}\nSubject: ${m.subject}\n${(m.body || '').slice(0, 4000)}`
  )).join('\n\n');
  return [
    `You read order emails for a small shop called "${shopName}" (type: ${businessType}).`,
    'Read the emails below. Ignore newsletters, adverts, delivery tracking notes and anything that is not an order or a question about an order.',
    'Return ONLY valid JSON, no other text, no code fences:',
    '{"orders":[{"customer":"name","item":"what they ordered","amount":120,"currency":"AED","date":"2026-11-29","question":false,"unconfirmed":false}],"questions":["exact question text that needs a reply"],"headline":"3 new orders. 1 question with no reply.","body":"One short line per order: customer, item, amount. Then one line per question."}',
    'Rules: amount is a number only. If the email does NOT state a price, set amount to null — never guess a price. If you cannot tell what was ordered or who ordered it, set unconfirmed to true and write UNCONFIRMED in that order\'s body line instead of guessing. currency is AED unless the email says another. date is YYYY-MM-DD from the email date. question is true when the email asks something instead of placing an order. If there are no orders and no questions, return empty arrays and headline "No new orders.".',
    '',
    lines,
  ].join('\n');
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
    // No price stated = null, never 0-by-guessing. The worker stores NULL
    // and marks the line UNCONFIRMED when o.unconfirmed is true.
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

module.exports = { isObviousBulk, buildSummaryPrompt, parseSummaryResponse };
