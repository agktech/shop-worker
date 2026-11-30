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
