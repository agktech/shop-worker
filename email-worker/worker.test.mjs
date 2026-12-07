// Tests for the Cloudflare Email Worker (email-worker/worker.js).
// The Worker is an ES module for Cloudflare, so the test loads the
// shipped file as .mjs and calls its email handler with mock messages.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Load the shipped Worker file as ESM (copy to a temp .mjs, import, delete).
const tmp = path.join(os.tmpdir(), `shop-worker-inbound-test-${process.pid}.mjs`);
fs.copyFileSync(new URL('./worker.js', import.meta.url), tmp);
const worker = (await import(pathToFileURL(tmp).href)).default;
fs.unlinkSync(tmp);

const SHOP = 'shop-aaa111bbb2@orders.agktechhub.com';

function headers(entries) {
  const map = new Map(entries.map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name) => map.get(name.toLowerCase()) ?? null };
}

function mockMessage(hdrs, { from = 'buyer@gmail.com', raw = 'Hi, order.' } = {}) {
  let rejected = null;
  return {
    message: {
      headers: headers(hdrs),
      from,
      raw,
      setReject: (reason) => { rejected = reason; },
    },
    wasRejected: () => rejected,
  };
}

async function runEmail(hdrs, opts) {
  const { message, wasRejected } = mockMessage(hdrs, opts);
  const posts = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    posts.push({ url, body: JSON.parse(init.body), secret: init.headers['x-inbound-secret'] });
    return { ok: true };
  };
  try {
    await worker.email(message, { API_URL: 'https://shopworker-api.agktech.online', INBOUND_SECRET: 'test-secret' });
  } finally {
    globalThis.fetch = origFetch;
  }
  return { posts, wasRejected };
}

test('Gmail-forwarded mail: Delivered-To holds the owner address, X-Forwarded-To holds the shop address', async () => {
  // Regression test for 7 Dec 2026: the Worker used to take the first
  // address in Delivered-To (the owner's own address) and the API
  // dropped the mail as "no shop address" — #1004 vanished.
  const { posts, wasRejected } = await runEmail([
    ['Delivered-To', 'asifgkazi@gmail.com'],
    ['X-Forwarded-To', SHOP],
    ['To', 'Asif Kazi <Asifgkazi@gmail.com>'],
    ['Subject', 'New order#1004'],
    ['From', 'buyer@gmail.com'],
  ]);
  assert.equal(wasRejected(), null, 'mail is not rejected');
  assert.equal(posts.length, 1, 'one POST to the API');
  assert.equal(posts[0].url, 'https://shopworker-api.agktech.online/api/inbound');
  assert.equal(posts[0].body.to, SHOP, 'POST carries the shop address, not the owner address');
  assert.equal(posts[0].secret, 'test-secret');
});

test('direct mail to the routing address: To holds the shop address', async () => {
  const { posts } = await runEmail([
    ['To', SHOP],
    ['Subject', 'Shop Worker test mail — please ignore'],
    ['From', 'Shop Worker <no-reply.orders@agktechhub.com>'],
  ]);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.to, SHOP);
});

test('no shop address anywhere: mail is rejected at the door, no POST', async () => {
  const { posts, wasRejected } = await runEmail([
    ['Delivered-To', 'asifgkazi@gmail.com'],
    ['To', 'Asif Kazi <Asifgkazi@gmail.com>'],
    ['Subject', 'Hello'],
  ]);
  assert.equal(posts.length, 0, 'nothing is POSTed');
  assert.equal(wasRejected(), 'No Shop Worker address found.');
});

test('Delivered-To lists the shop address second: it is still found', async () => {
  const { posts } = await runEmail([
    ['Delivered-To', `asifgkazi@gmail.com, ${SHOP}`],
    ['To', 'Asif Kazi <Asifgkazi@gmail.com>'],
  ]);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.to, SHOP);
});

test('API failure: the Worker throws so Cloudflare retries instead of losing the mail', async () => {
  const { message } = mockMessage([['To', SHOP]]);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 500 });
  try {
    await assert.rejects(
      worker.email(message, { API_URL: 'https://shopworker-api.agktech.online', INBOUND_SECRET: 'test-secret' }),
      /inbound API 500/,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});
