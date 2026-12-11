const test = require('node:test');
const assert = require('node:assert');
const skip = require('../src/receipt-skip');

// The 10 Dec 2026 false order: Asif's own Easypaisa receipt
// ("Easyload of Ufone", Rs 600) was read as an order. A receipt is
// never a customer order, so the skip list must catch it by sender
// and by subject — and must never catch a real customer order.

test('Easypaisa sender domain is skipped', () => {
  assert.equal(skip.isReceiptMail({ from: 'Easypaisa <alerts@easypaisa.com.pk>', subject: 'Transaction Alert' }), true);
  assert.equal(skip.isReceiptMail({ from: 'noreply@easypaisa.com.pk', subject: 'Your transaction' }), true);
  // A subdomain of a listed domain counts too.
  assert.equal(skip.isReceiptMail({ from: 'alerts@mail.easypaisa.com.pk', subject: 'Alert' }), true);
});

test('Telenor Bank and JazzCash senders are skipped', () => {
  assert.equal(skip.isReceiptMail({ from: 'Telenor Bank <alerts@telenorbank.pk>', subject: 'Transaction Alert' }), true);
  assert.equal(skip.isReceiptMail({ from: 'JazzCash <noreply@jazzcash.com.pk>', subject: 'Money received' }), true);
  assert.equal(skip.isReceiptMail({ from: 'alerts@telenor.com.pk', subject: 'Bill' }), true);
});

test('bank and utility senders are skipped', () => {
  assert.equal(skip.isReceiptMail({ from: 'HBL <alerts@hbl.com>', subject: 'Debit Alert' }), true);
  assert.equal(skip.isReceiptMail({ from: 'UBL <noreply@ubl.com.pk>', subject: 'Statement' }), true);
  assert.equal(skip.isReceiptMail({ from: 'Meezan Bank <alerts@meezanbank.com>', subject: 'Transaction' }), true);
  assert.equal(skip.isReceiptMail({ from: 'K-Electric <noreply@ke.com.pk>', subject: 'Your bill' }), true);
  assert.equal(skip.isReceiptMail({ from: 'SNGPL <bill@sngpl.com.pk>', subject: 'Gas bill' }), true);
});

test('receipt subject words are skipped even from a generic sender', () => {
  assert.equal(skip.isReceiptMail({ from: 'alerts@somebank.example', subject: 'Easypaisa Transaction Alert' }), true);
  assert.equal(skip.isReceiptMail({ from: 'alerts@somebank.example', subject: 'Easyload successful' }), true);
  assert.equal(skip.isReceiptMail({ from: 'alerts@somebank.example', subject: 'Your OTP is 483920' }), true);
  assert.equal(skip.isReceiptMail({ from: 'alerts@somebank.example', subject: 'Payment receipt — thank you' }), true);
});

test('a real customer order is never skipped', () => {
  assert.equal(skip.isReceiptMail({ from: 'ahmed@gmail.com', subject: 'Order: 2x Perfume Gift Set' }), false);
  assert.equal(skip.isReceiptMail({ from: 'sara@yahoo.com', subject: 'I want 3 mugs, AED 90' }), false);
  // A shop whose name contains a brand word is not a bank: the match
  // is on the sender DOMAIN, not on words in the shop name.
  assert.equal(skip.isReceiptMail({ from: 'Jazz Store <orders@jazzstore.com>', subject: 'New order' }), false);
  // 'otp' as a whole word only: "hotpot" must not match.
  assert.equal(skip.isReceiptMail({ from: 'buyer@gmail.com', subject: 'Hotpot set order' }), false);
});

test('empty or missing fields never throw and never skip', () => {
  assert.equal(skip.isReceiptMail({}), false);
  assert.equal(skip.isReceiptMail(null), false);
  assert.equal(skip.isReceiptMail({ from: '', subject: '' }), false);
});

test('senderDomain reads the domain from a display-name address', () => {
  assert.equal(skip.senderDomain('Easypaisa <alerts@easypaisa.com.pk>'), 'easypaisa.com.pk');
  assert.equal(skip.senderDomain('alerts@hbl.com'), 'hbl.com');
  assert.equal(skip.senderDomain('no address here'), '');
  assert.equal(skip.senderDomain(''), '');
});
