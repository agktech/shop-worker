const test = require('node:test');
const assert = require('node:assert');
const limits = require('../src/limits');

const trial = { plan_id: 'trial', status: 'trial', trial_ends_at: new Date(Date.now() + 86400000) };
const regular = { plan_id: 'regular', status: 'active' };
const plus = { plan_id: 'plus', status: 'active' };
const blocked = { plan_id: 'regular', status: 'blocked' };

test('trial: 20 summaries allowed, 21st refused', () => {
  assert.equal(limits.summariesAllowed(trial, { trialUsed: 19 }).allowed, true);
  assert.equal(limits.summariesAllowed(trial, { trialUsed: 20 }).allowed, false);
  assert.equal(limits.summariesAllowed(trial, { trialUsed: 20 }).reason, 'trial_used_up');
});

test('trial: ended trial refused', () => {
  const ended = { ...trial, trial_ends_at: new Date(Date.now() - 1000) };
  assert.equal(limits.summariesAllowed(ended, { trialUsed: 0 }).reason, 'trial_ended');
});

test('regular: 100 a month, 101st refused', () => {
  assert.equal(limits.summariesAllowed(regular, { monthUsed: 99 }).allowed, true);
  assert.equal(limits.summariesAllowed(regular, { monthUsed: 100 }).reason, 'monthly_limit');
});

test('plus: 200 a month', () => {
  assert.equal(limits.summariesAllowed(plus, { monthUsed: 199 }).allowed, true);
  assert.equal(limits.summariesAllowed(plus, { monthUsed: 200 }).allowed, false);
});

test('blocked customer gets nothing', () => {
  assert.equal(limits.summariesAllowed(blocked, { monthUsed: 0 }).reason, 'blocked');
});

test('upgrade nudge at 80 of 100 on Regular only', () => {
  assert.equal(limits.upgradeNudge(regular, 80), 'Plus gives 200 summaries + WhatsApp');
  assert.equal(limits.upgradeNudge(regular, 79), null);
  assert.equal(limits.upgradeNudge(plus, 199), null);
});

test('monthKey is YYYY-MM', () => {
  assert.match(limits.monthKey(new Date('2026-11-29T00:00:00Z')), /^2026-11$/);
});
