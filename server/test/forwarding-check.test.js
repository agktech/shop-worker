const test = require('node:test');
const assert = require('node:assert');
const forwarding = require('../src/forwarding');

const SHOP = 'asifkazi@gmail.com';

// --- envelopeSenderMatches ---

test('envelope sender match: plain Gmail address, case-insensitive', () => {
  assert.deepEqual(forwarding.envelopeSenderMatches('asifkazi@gmail.com', SHOP), { match: true, via: 'plain' });
  assert.deepEqual(forwarding.envelopeSenderMatches('AsifKazi@GMAIL.COM', SHOP), { match: true, via: 'plain' });
});

test('Gmail dots, plus tags and googlemail.com all match the shop', () => {
  assert.deepEqual(forwarding.envelopeSenderMatches('asif.kazi@gmail.com', SHOP), { match: true, via: 'plain' });
  assert.deepEqual(forwarding.envelopeSenderMatches('asifkazi+orders@gmail.com', SHOP), { match: true, via: 'plain' });
  assert.deepEqual(forwarding.envelopeSenderMatches('asif.kazi+shop@googlemail.com', SHOP), { match: true, via: 'plain' });
});

test('SRS form of the shop matches', () => {
  assert.deepEqual(
    forwarding.envelopeSenderMatches('SRS0=AbC123=TT=gmail.com=asifkazi@gmail.com', SHOP),
    { match: true, via: 'srs' },
  );
  assert.deepEqual(
    forwarding.envelopeSenderMatches('SRS1=AbC=gmail.com=XyZ=TT=gmail.com=asif.kazi@gmail.com', SHOP),
    { match: true, via: 'srs' },
  );
});

test('SRS form of a stranger does not match the shop', () => {
  assert.deepEqual(
    forwarding.envelopeSenderMatches('SRS0=AbC123=TT=yahoo.com=buyer@yahoo.com', SHOP),
    { match: false, via: null },
  );
});

test('stranger envelope sender does not match', () => {
  assert.deepEqual(forwarding.envelopeSenderMatches('buyer@yahoo.com', SHOP), { match: false, via: null });
  assert.deepEqual(forwarding.envelopeSenderMatches('someoneelse@gmail.com', SHOP), { match: false, via: null });
  assert.deepEqual(forwarding.envelopeSenderMatches('', SHOP), { match: false, via: null });
  assert.deepEqual(forwarding.envelopeSenderMatches(null, SHOP), { match: false, via: null });
});

test('non-Gmail shop: exact match only, dots matter', () => {
  assert.deepEqual(forwarding.envelopeSenderMatches('shop@outlook.com', 'shop@outlook.com'), { match: true, via: 'plain' });
  assert.deepEqual(forwarding.envelopeSenderMatches('shop.name@outlook.com', 'shopname@outlook.com'), { match: false, via: null });
});

// --- checkForwardingEvidence ---

test('Gmail envelope sender match', () => {
  const out = forwarding.checkForwardingEvidence({ envelopeFrom: 'asifkazi@gmail.com' }, SHOP);
  assert.equal(out.verdict, 'match');
  assert.equal(out.matchedBy, 'envelope');
});

test('SRS-rewritten envelope sender match', () => {
  const out = forwarding.checkForwardingEvidence(
    { envelopeFrom: 'SRS0=AbC123=TT=gmail.com=asifkazi@gmail.com' }, SHOP);
  assert.equal(out.verdict, 'match');
  assert.match(out.matchedBy, /srs/);
});

test('mismatch: direct mail from a stranger to the address', () => {
  const out = forwarding.checkForwardingEvidence(
    { envelopeFrom: 'stranger@evil.com', returnPath: '<stranger@evil.com>' }, SHOP);
  assert.equal(out.verdict, 'mismatch');
  assert.equal(out.matchedBy, null);
});

test('missing evidence: no headers at all', () => {
  assert.equal(forwarding.checkForwardingEvidence({}, SHOP).verdict, 'missing');
  assert.equal(forwarding.checkForwardingEvidence(null, SHOP).verdict, 'missing');
  assert.equal(
    forwarding.checkForwardingEvidence({ envelopeFrom: '', returnPath: '' }, SHOP).verdict,
    'missing',
  );
});

test('Return-Path is a fallback candidate when the envelope is empty', () => {
  const out = forwarding.checkForwardingEvidence(
    { envelopeFrom: '', returnPath: '<asifkazi@gmail.com>' }, SHOP);
  assert.equal(out.verdict, 'match');
  assert.equal(out.matchedBy, 'return-path');
});

test('X-Forwarded-For alone never matches: it is the original sender, not the forwarder', () => {
  // Even when X-Forwarded-For holds the shop's own address, it proves
  // nothing about who forwarded the mail — Gmail sets it to the
  // original sender (the customer). Only envelope / Return-Path count.
  const out = forwarding.checkForwardingEvidence(
    { envelopeFrom: '', returnPath: '', xForwardedFor: 'asifkazi@gmail.com' }, SHOP);
  assert.equal(out.verdict, 'missing');
});

test('header values with display names are parsed', () => {
  const out = forwarding.checkForwardingEvidence(
    { envelopeFrom: '', returnPath: 'Asif Kazi <asifkazi@gmail.com>' }, SHOP);
  assert.equal(out.verdict, 'match');
});
