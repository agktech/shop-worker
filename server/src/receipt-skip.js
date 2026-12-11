// Shop Worker — receipt / bank-mail skip list.
// A shop's Gmail forwards ALL mail to Shop Worker, so payment receipts,
// bank alerts and bills reach the server too. None of them is a customer
// order. This module spots them by sender domain and subject words and
// keeps them away from Gemini — first in inbound.js (marked processed on
// arrival), again in worker.js as a safety net.
//
// Match on the ORIGINAL sender (the From: header), not the Gmail
// forwarding envelope: a forwarded receipt's envelope sender is the
// shop owner's own Gmail address, so the envelope tells us nothing.
// Only the sender address and the subject are used here — never the
// mail body — so a customer who writes "I paid via Easypaisa" in the
// body of a real order is never skipped by this list.
//
// Add a domain or a subject word here when a new receipt sender shows
// up. Keep the lists short: obvious receipt / bank / utility senders
// only. When unsure, do NOT add it — Gemini and the worker's hard rule
// are the backstops, and a skipped real order is worse than a receipt
// that reaches Gemini.

// Sender domains that only ever send receipts, bills or alerts —
// never a customer order. A subdomain counts too
// (alerts@mail.easypaisa.com.pk matches easypaisa.com.pk).
const RECEIPT_DOMAINS = [
  // Mobile money / wallets (Pakistan)
  'easypaisa.com.pk',
  'jazzcash.com.pk',
  // Mobile networks (bills, balance and bundle alerts)
  'telenorbank.pk',
  'telenor.com.pk',
  'jazz.com.pk',
  'ufone.com',
  'zong.com.pk',
  // Utilities
  'ptcl.com.pk',
  'ke.com.pk',
  'sngpl.com.pk',
  'ssgc.com.pk',
  'lesco.gov.pk',
  // Banks (Pakistan)
  'hbl.com',
  'ubl.com.pk',
  'meezanbank.com',
  'mcb.com.pk',
  'abl.com',
  'askaribank.com.pk',
  'bankalfalah.com',
  'faysalbank.com',
  'nbp.com.pk',
  'sc.com',
  'jsbl.com',
  'soneribank.com',
  'bop.com.pk',
];

// Subject words that only appear on receipts, money alerts and bills —
// never on a customer order. Matched as phrases (lowercase substring);
// ' otp ' is matched as a whole word so it never catches e.g. "hotpot".
const RECEIPT_SUBJECT_WORDS = [
  'easypaisa',
  'jazzcash',
  'easyload',
  'telenor bank',
  'transaction alert',
  'payment receipt',
  'money transfer',
  'transaction successful',
  'debit alert',
  'credit alert',
  'one-time password',
  'one time password',
  'verification code',
  'bill payment',
  'utility bill',
];

// The domain part of a From: header ("Name <a@b.com>" or "a@b.com").
// Returns '' when there is no address to read.
function senderDomain(from) {
  const m = String(from || '').match(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/);
  return m ? m[1].toLowerCase() : '';
}

function isReceiptMail(msg) {
  const from = String((msg && msg.from) || '');
  const subject = String((msg && msg.subject) || '').toLowerCase();
  const domain = senderDomain(from);
  if (domain) {
    for (const d of RECEIPT_DOMAINS) {
      if (domain === d || domain.endsWith('.' + d)) return true;
    }
  }
  if (subject) {
    for (const w of RECEIPT_SUBJECT_WORDS) {
      if (subject.includes(w)) return true;
    }
    // 'otp' as a whole word only.
    if (/(^|\s)otp(\s|$)/.test(subject)) return true;
  }
  return false;
}

module.exports = { isReceiptMail, senderDomain, RECEIPT_DOMAINS, RECEIPT_SUBJECT_WORDS };
