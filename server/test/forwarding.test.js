const test = require('node:test');
const assert = require('node:assert');
const forwarding = require('../src/forwarding');

test('generateAddress makes a shop address on orders.agktechhub.com', () => {
  const a = forwarding.generateAddress();
  assert.match(a, /^shop-[a-z0-9]{10}@orders\.agktechhub\.com$/);
});

test('generateAddress makes a different address every time', () => {
  const seen = new Set();
  for (let i = 0; i < 100; i++) seen.add(forwarding.generateAddress());
  assert.equal(seen.size, 100);
});

test('isShopAddress only accepts our forwarding domain', () => {
  assert.equal(forwarding.isShopAddress('shop-abc123def4@orders.agktechhub.com'), true);
  assert.equal(forwarding.isShopAddress('shop-abc123def4@gmail.com'), false);
  assert.equal(forwarding.isShopAddress('not an address'), false);
  assert.equal(forwarding.isShopAddress(null), false);
});

test('extractShopAddress reads Delivered-To first', () => {
  const out = forwarding.extractShopAddress([
    'shop-aaa111bbb2@orders.agktechhub.com',
    'shop-ccc333ddd4@orders.agktechhub.com',
    'shop-eee555fff6@orders.agktechhub.com',
  ]);
  assert.equal(out, 'shop-aaa111bbb2@orders.agktechhub.com');
});

test('extractShopAddress falls back to X-Forwarded-To, then To', () => {
  assert.equal(
    forwarding.extractShopAddress(['', 'shop-ccc333ddd4@orders.agktechhub.com', 'shop-eee555fff6@orders.agktechhub.com']),
    'shop-ccc333ddd4@orders.agktechhub.com',
  );
  assert.equal(
    forwarding.extractShopAddress(['', '', 'Orders <shop-eee555fff6@orders.agktechhub.com>']),
    'shop-eee555fff6@orders.agktechhub.com',
  );
  assert.equal(forwarding.extractShopAddress(['someone@gmail.com']), null);
  assert.equal(forwarding.extractShopAddress([]), null);
  assert.equal(forwarding.extractShopAddress(null), null);
});

test('extractShopAddress skips non-shop addresses and keeps looking', () => {
  assert.equal(
    forwarding.extractShopAddress(['buyer@gmail.com', 'shop-aaa111bbb2@orders.agktechhub.com']),
    'shop-aaa111bbb2@orders.agktechhub.com',
  );
});

test('isConfirmationMail spots Gmail forwarding-confirmation mail', () => {
  assert.equal(forwarding.isConfirmationMail('forwarding-noreply@google.com', 'anything'), true);
  assert.equal(forwarding.isConfirmationMail('someone@gmail.com', 'Gmail Forwarding Confirmation'), true);
  assert.equal(forwarding.isConfirmationMail('someone@gmail.com', 'Your order is ready'), false);
  assert.equal(forwarding.isConfirmationMail('', ''), false);
});

test('extractConfirmationCode finds the code near the word code', () => {
  assert.equal(
    forwarding.extractConfirmationCode('To confirm, enter this code in Gmail: 12345678. Thanks.'),
    '12345678',
  );
  assert.equal(
    forwarding.extractConfirmationCode('Your confirmation code is 987654'),
    '987654',
  );
  assert.equal(forwarding.extractConfirmationCode('Hello, no code here.'), null);
  assert.equal(forwarding.extractConfirmationCode(''), null);
});

test('forwardingStatus: no mail yet is waiting, not stale', () => {
  const s = forwarding.forwardingStatus(null);
  assert.equal(s.hasMail, false);
  assert.equal(s.stale, false);
  assert.equal(s.lastMailAt, null);
});

test('forwardingStatus: recent mail is active, old mail is stale', () => {
  const recent = forwarding.forwardingStatus(new Date(Date.now() - 2 * 3600 * 1000));
  assert.equal(recent.hasMail, true);
  assert.equal(recent.stale, false);
  const twoDays = forwarding.forwardingStatus(new Date(Date.now() - 2 * 24 * 3600 * 1000));
  assert.equal(twoDays.stale, false);
  const fourDays = forwarding.forwardingStatus(new Date(Date.now() - 4 * 24 * 3600 * 1000));
  assert.equal(fourDays.hasMail, true);
  assert.equal(fourDays.stale, true);
});
