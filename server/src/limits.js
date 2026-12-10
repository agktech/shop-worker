// Shop Worker server — plan limits (pure logic, unit-tested).
// Trial: 20 summaries in the 7 days after trial start.
// Regular: 100 summaries per calendar month. Plus: 200 per calendar month.
// Blocked customers get nothing. A limit hit is a plain message, not an error.
const CAPS = { trial: { cap: 20, window: 'trial' }, regular: { cap: 100, window: 'month' }, plus: { cap: 200, window: 'month' } };

function monthKey(date = new Date()) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

// counts: { trialUsed, monthUsed } — how many summaries the customer already has.
// Returns { allowed: true } or { allowed: false, reason }.
function summariesAllowed(customer, counts) {
  if (customer.status === 'blocked') return { allowed: false, reason: 'blocked' };
  const plan = CAPS[customer.plan_id] || CAPS.trial;
  if (customer.plan_id === 'trial') {
    const ends = customer.trial_ends_at ? new Date(customer.trial_ends_at) : null;
    if (ends && ends.getTime() < Date.now()) return { allowed: false, reason: 'trial_ended' };
    if ((counts.trialUsed || 0) >= plan.cap) return { allowed: false, reason: 'trial_used_up' };
    return { allowed: true };
  }
  // Paid plans (Gumroad, 10 Dec 2026): the paid period ends at
  // paid_until, then the grace runs (monthly 3 days, yearly 1 month).
  // After the grace, summaries stop until the shop pays again. A shop
  // with no paid_until was turned on by hand before automatic payments
  // — it is never cut off by this check.
  if (customer.paid_until) {
    const paidUntil = new Date(customer.paid_until);
    if (paidUntil.getTime() < Date.now()) {
      const graceUntil = customer.grace_until ? new Date(customer.grace_until) : null;
      if (!graceUntil || graceUntil.getTime() < Date.now()) {
        return { allowed: false, reason: 'payment_ended' };
      }
    }
  }
  if ((counts.monthUsed || 0) >= plan.cap) return { allowed: false, reason: 'monthly_limit' };
  return { allowed: true };
}

// Human words for a limit reason (plain simple English, shown on the dashboard).
function limitMessage(reason, planId) {
  if (reason === 'blocked') return 'Your account is blocked. Contact us to restart it.';
  if (reason === 'trial_ended') return 'Your 7-day trial ended. Pick a plan to keep going.';
  if (reason === 'trial_used_up') return 'You used all 20 trial summaries. Pick a plan to keep going.';
  if (reason === 'payment_ended') return 'Your plan ended. Pay again to keep going.';
  if (reason === 'monthly_limit') return `You used all your summaries for this month (${planId === 'plus' ? 200 : 100}). It resets on the 1st.`;
  return '';
}

// Upgrade nudge: Regular at 80 of 100 summaries.
function upgradeNudge(customer, monthUsed) {
  if (customer.plan_id === 'regular' && (monthUsed || 0) >= 80) {
    return 'Plus gives 200 summaries + WhatsApp';
  }
  return null;
}

module.exports = { CAPS, monthKey, summariesAllowed, limitMessage, upgradeNudge };
