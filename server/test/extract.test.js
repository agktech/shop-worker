const test = require('node:test');
const assert = require('node:assert');
const extract = require('../src/extract');

test('bulk filter drops obvious marketing mail, keeps real orders', () => {
  const bulk = { from: 'offers@shop.com', subject: 'Weekly deals — unsubscribe here', listUnsubscribe: true };
  const order = { from: 'ahmed@gmail.com', subject: 'Order: 2x Perfume Gift Set', listUnsubscribe: false };
  const newsletterish = { from: 'news@store.com', subject: 'Our newsletter', listUnsubscribe: true };
  assert.equal(extract.isObviousBulk(bulk), true);
  assert.equal(extract.isObviousBulk(order), false);
  assert.equal(extract.isObviousBulk(newsletterish), true);
});

test('prompt contains the emails and asks for JSON only', () => {
  const p = extract.buildSummaryPrompt('Al Noor', 'shop', [
    { from: 'a@b.com', date: 'Sat, 29 Nov 2026', subject: 'Order', body: 'I want 2x perfume, AED 240' },
  ]);
  assert.match(p, /Al Noor/);
  assert.match(p, /2x perfume/);
  assert.match(p, /Return ONLY valid JSON/);
});

test('parses Gemini JSON, strips fences, fills defaults', () => {
  const raw = '```json\n{"orders":[{"customer":"Ahmed","item":"2x Perfume","amount":240,"currency":"AED","date":"2026-11-29","question":false}],"questions":["Do you deliver to Abu Dhabi?"],"headline":"1 new order. 1 question.","body":"Ahmed — 2x Perfume — AED 240"}\n```';
  const out = extract.parseSummaryResponse(raw);
  assert.equal(out.orders.length, 1);
  assert.equal(out.orders[0].customer, 'Ahmed');
  assert.equal(out.orders[0].amount, 240);
  assert.deepEqual(out.questions, ['Do you deliver to Abu Dhabi?']);
  assert.match(out.headline, /1 new order/);
});

test('prompt tells Gemini never to guess a price', () => {
  const p = extract.buildSummaryPrompt('Al Noor', 'shop', [
    { from: 'a@b.com', date: 'Sat, 29 Nov 2026', subject: 'Order', body: 'I want a gift box' },
  ]);
  assert.match(p, /never guess a price/i);
  assert.match(p, /unconfirmed/i);
});

// 11 Dec 2026 false order: an Easypaisa receipt ("Easyload of Ufone",
// Rs 600) was read as an order. The prompt must now say a real order
// needs all three — customer, item, amount — and name receipts, bank
// messages and bills as NOT an order.
test('prompt requires all three (customer, item, amount) and names receipts as not-an-order', () => {
  const p = extract.buildSummaryPrompt('Al Noor', 'shop', [
    { from: 'alerts@easypaisa.com.pk', date: 'Thu, 10 Dec 2026', subject: 'Easypaisa Transaction Alert', body: 'Easyload of Ufone, Rs 600' },
  ]);
  assert.match(p, /ALL THREE/i);
  assert.match(p, /payment receipts/i);
  assert.match(p, /bank messages/i);
  assert.match(p, /bills/i);
  assert.match(p, /NOT AN ORDER/i);
  assert.match(p, /do not list it in orders at all/i);
});

test('isValidOrder: a real order passes, a receipt-like order fails', () => {
  assert.equal(extract.isValidOrder({ customer: 'Ahmed', item: '2x Perfume', amount: 240 }), true);
  // The 10 Dec false order: amount null.
  assert.equal(extract.isValidOrder({ customer: 'ASIF GUL QAZI', item: 'Easyload of Ufone', amount: null }), false);
  assert.equal(extract.isValidOrder({ customer: 'Ahmed', item: '2x Perfume', amount: 0 }), false);
  assert.equal(extract.isValidOrder({ customer: 'Ahmed', item: '', amount: 240 }), false);
  assert.equal(extract.isValidOrder({ customer: 'Unknown', item: '2x Perfume', amount: 240 }), false);
  assert.equal(extract.isValidOrder({ customer: '', item: '2x Perfume', amount: 240 }), false);
  assert.equal(extract.isValidOrder(null), false);
  // An unconfirmed order WITH a real amount still counts (the flag is kept).
  assert.equal(extract.isValidOrder({ customer: 'Sara', item: 'Gift box', amount: 120, unconfirmed: true }), true);
});

test('parses an unconfirmed order: amount stays null, flag is kept', () => {
  const raw = '{"orders":[{"customer":"Sara","item":"Gift box","amount":null,"currency":"AED","date":"2026-12-01","question":false,"unconfirmed":true}],"questions":[],"headline":"1 new order.","body":"Sara — Gift box — UNCONFIRMED"}';
  const out = extract.parseSummaryResponse(raw);
  assert.equal(out.orders.length, 1);
  assert.equal(out.orders[0].amount, null);
  assert.equal(out.orders[0].unconfirmed, true);
});

test('a stated price still parses as a number, unconfirmed false', () => {
  const raw = '{"orders":[{"customer":"Ahmed","item":"2x Perfume","amount":240,"currency":"AED","date":"2026-11-29","question":false}],"questions":[],"headline":"1 new order.","body":"Ahmed — 2x Perfume — AED 240"}';
  const out = extract.parseSummaryResponse(raw);
  assert.equal(out.orders[0].amount, 240);
  assert.equal(out.orders[0].unconfirmed, false);
});

test('empty reply becomes "No new orders."', () => {
  const out = extract.parseSummaryResponse('{"orders":[],"questions":[],"headline":"No new orders.","body":""}');
  assert.equal(out.orders.length, 0);
  assert.equal(out.headline, 'No new orders.');
});

test('bad reply throws', () => {
  assert.throws(() => extract.parseSummaryResponse('not json at all'));
});
