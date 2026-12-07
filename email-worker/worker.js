// Cloudflare Email Worker — catch-all for orders.agktechhub.com.
// Every mail sent to shop-xxx@orders.agktechhub.com lands here.
// The Worker reads the shop address from the headers (Delivered-To first,
// then X-Forwarded-To, then To), pulls out the plain-text body, and POSTs
// it as JSON to our API /api/inbound with the shared secret.
// The API looks up the address, stores the mail, and the worker sweep
// turns it into a summary. Nothing here needs a mailbox — the address is
// a routing address only.
//
// Forwarding evidence (5 Dec 2026): the POST also carries the envelope
// sender (message.from — the SMTP MAIL FROM, NOT the From: header),
// the From: header, Return-Path, X-Forwarded-For, X-Forwarded-To, the
// first Received header line, and Cloudflare's Authentication-Results
// header. The API uses them for the Gmail forwarding check: a forwarded
// order's envelope sender is the shop's Gmail (the customer is in the
// From: header). The full raw mail is never sent.
//
// Setup (all in the Cloudflare dashboard, NOT in wrangler.toml):
//   1. Workers & Pages → Create → this file as a new Worker.
//   2. Settings → Variables: API_URL (e.g. https://shopworker-api.agktechhub.com),
//      INBOUND_SECRET (same value as the API server's INBOUND_SECRET env).
//   3. Email → Email Routing → Routing rules → Catch-all → Send to Worker →
//      pick this Worker. (Email Routing also sets the MX records for
//      orders.agktechhub.com — do not add MX records by hand.)
//   4. Test: forward a real order email to a shop address, then check the
//      shop's dashboard — "Forwarding: active, last mail just now".
//
// If the POST fails, we throw: Cloudflare retries the mail instead of
// silently losing it. If no shop address is found in the headers, the
// mail is rejected at the door (setReject) — it never reaches the API.
export default {
  async fetch(request, env) {
    return new Response('Shop Worker inbound mail worker — use Email Routing, not HTTP.', { status: 405 });
  },

  async email(message, env) {
    const to = pickAddress(message.headers);
    if (!to) {
      message.setReject('No Shop Worker address found.');
      return;
    }
    const text = await plainText(message.raw);
    // Forwarding evidence for the API's Gmail check (see header comment).
    // message.from is the envelope sender (MAIL FROM), not the From:
    // header. headers.get returns the first value when a header repeats
    // (Received) — that is the topmost hop, into Cloudflare.
    const res = await fetch(`${env.API_URL}/api/inbound`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-inbound-secret': env.INBOUND_SECRET,
      },
      body: JSON.stringify({
        to,
        from: message.from,
        subject: message.headers.get('subject') || '',
        date: message.headers.get('date') || '',
        text,
        envelopeFrom: message.from,
        headerFrom: message.headers.get('from') || '',
        returnPath: message.headers.get('return-path') || '',
        xForwardedFor: message.headers.get('x-forwarded-for') || '',
        xForwardedTo: message.headers.get('x-forwarded-to') || '',
        receivedFirst: message.headers.get('received') || '',
        authResults: message.headers.get('authentication-results') || '',
      }),
    });
    if (!res.ok) throw new Error(`inbound API ${res.status}`);
  },
};

// The shop address: Delivered-To first (the real recipient after
// forwarding), then X-Forwarded-To, then To — but ONLY a shop address
// (shop-xxx@orders.agktechhub.com). Gmail forwarding keeps the shop
// owner's own address in Delivered-To, so taking the first address in
// that header would grab the owner's address and the API would drop
// the mail as "no shop address". Non-shop addresses are skipped and
// the next header is tried.
const SHOP_ADDRESS_RE = /^shop-[a-z0-9]+@orders\.agktechhub\.com$/i;
function pickAddress(headers) {
  const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  for (const name of ['delivered-to', 'x-forwarded-to', 'to']) {
    const value = headers.get(name);
    if (!value) continue;
    for (const match of value.matchAll(emailRe)) {
      if (SHOP_ADDRESS_RE.test(match[0])) return match[0].toLowerCase();
    }
  }
  return null;
}

// Plain-text body out of a raw MIME message: text/plain part when present
// (base64 or quoted-printable decoded), otherwise the whole body stripped
// of tags. Attachments (photos, PDFs) are ignored for now — a later step
// will read them with Gemini's multimodal input.
async function plainText(raw) {
  const buf = await new Response(raw).arrayBuffer();
  const rawText = new TextDecoder().decode(buf);
  const headEnd = rawText.indexOf('\r\n\r\n');
  const head = headEnd === -1 ? rawText : rawText.slice(0, headEnd);
  const body = headEnd === -1 ? '' : rawText.slice(headEnd + 4);
  const boundaryMatch = head.match(/boundary="?([^";\r\n]+)"?/i);
  if (!boundaryMatch) return decodeBody(head, body);
  const boundary = '--' + boundaryMatch[1];
  const parts = body.split(boundary);
  for (const part of parts) {
    const split = part.indexOf('\r\n\r\n');
    if (split === -1) continue;
    const partHead = part.slice(0, split);
    const partBody = part.slice(split + 4);
    if (/content-type:\s*text\/plain/i.test(partHead)) return decodeBody(partHead, partBody);
  }
  // No plain-text part: take the first part and strip HTML tags.
  for (const part of parts) {
    const split = part.indexOf('\r\n\r\n');
    if (split === -1) continue;
    const partHead = part.slice(0, split);
    const partBody = part.slice(split + 4);
    if (/content-type:\s*text\/html/i.test(partHead)) {
      return decodeBody(partHead, partBody).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    }
  }
  return decodeBody(head, body);
}

function decodeBody(head, body) {
  const enc = (head.match(/content-transfer-encoding:\s*([^\s;]+)/i) || [])[1];
  let text = body.replace(/\r\n--$/, '').trim();
  if (enc === 'base64') {
    try { text = new TextDecoder().decode(Uint8Array.from(atob(text.replace(/\s/g, '')), (c) => c.charCodeAt(0))); } catch { /* keep raw */ }
  } else if (enc === 'quoted-printable') {
    text = text.replace(/=\r\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
  return text.slice(0, 20000);
}
