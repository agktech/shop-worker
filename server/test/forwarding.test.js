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

// A realistic Gmail forwarding-confirmation body, as it arrives from the
// Cloudflare Worker (plain text). Gmail writes NO code — only a link.
// The "learn more" link carries the Google support-article number
// answer=184973, which the old extractor wrongly returned as the code.
const GMAIL_CONFIRM_BODY = [
  'asifgkazi@gmail.com has requested to automatically forward mail to your email address shop-2b5kn0uzj7@orders.agktechhub.com.',
  '',
  'To confirm this request, please click the link below:',
  'https://mail.google.com/mail/vf-%5BAbC123dEf456GhI789jKl012MnO345PqR678StU901VwX234YzA567BcD890EfG123%5D-eiEb0E-otQJdS8B9sPqI_RxP-vw',
  '',
  'If you do not want to forward mail, click the link below to cancel this request:',
  'https://mail.google.com/mail/uf-AbC123dEf456CancelToken789',
  '',
  'To learn more about mail forwarding, go to http://support.google.com/mail/bin/answer.py?answer=184973',
].join('\n');

const GMAIL_CONFIRM_LINK = 'https://mail.google.com/mail/vf-%5BAbC123dEf456GhI789jKl012MnO345PqR678StU901VwX234YzA567BcD890EfG123%5D-eiEb0E-otQJdS8B9sPqI_RxP-vw';

test('extractVerificationLink finds the Gmail vf- confirm link', () => {
  assert.equal(forwarding.extractVerificationLink(GMAIL_CONFIRM_BODY), GMAIL_CONFIRM_LINK);
  assert.equal(forwarding.extractVerificationLink('Hello, no link here.'), null);
  assert.equal(forwarding.extractVerificationLink(''), null);
});

test('extractVerificationLink never picks the uf- cancel link', () => {
  assert.equal(
    forwarding.extractVerificationLink('If you do not want this, cancel here: https://mail.google.com/mail/uf-AbC123dEf456CancelToken789'),
    null,
  );
});

test('extractConfirmationCode never returns the support-article number from a Gmail confirmation mail', () => {
  // The old extractor returned '184973' here — the Google support
  // article ID in the "learn more" link, not a code. The mail has no code.
  assert.equal(forwarding.extractConfirmationCode(GMAIL_CONFIRM_BODY), null);
});

test('extractConfirmationCode still finds a real code written in words', () => {
  assert.equal(
    forwarding.extractConfirmationCode('Your confirmation code is 483920. Learn more: http://support.google.com/mail/bin/answer.py?answer=184973'),
    '483920',
  );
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
