# Shop Worker — Email Worker (forwarding way)

Catch-all for `orders.agktechhub.com`. Every mail sent to a shop's own
address (`shop-xxx@orders.agktechhub.com`) lands here, and the Worker
forwards it to our API (`POST /api/inbound`) with a shared secret.
The shop address is a **routing address only** — there is no mailbox
behind it, nobody logs into it, and it costs nothing.

## What it does

1. Reads the shop address from the mail headers, in this order:
   `Delivered-To`, `X-Forwarded-To`, `To`.
2. Pulls the plain-text body out of the raw MIME mail (base64 and
   quoted-printable decoded; HTML-only mail is stripped to text).
3. POSTs `{to, from, subject, date, text}` as JSON to
   `API_URL/api/inbound` with header `X-Inbound-Secret`.
4. If no shop address is found, the mail is rejected at the door
   (`setReject`) — it never reaches the API.
5. If the API POST fails, the Worker throws, so Cloudflare retries
   the mail instead of silently losing it.

Gmail forwarding-confirmation mail (`forwarding-noreply@google.com`)
goes through the same path — the API spots it and stores the code
on the shop's row, so the dashboard can show it.

## Deploy (Cloudflare dashboard — NOT wrangler.toml)

1. **Workers & Pages → Create** → paste `worker.js` as a new Worker
   (name it e.g. `shop-worker-inbound`).
2. **Settings → Variables** (same Worker):
   - `API_URL` = `https://shopworker-api.agktechhub.com`
   - `INBOUND_SECRET` = the same secret as the API server's
     `INBOUND_SECRET` env var. Never put it in this repo.
3. **Email → Email Routing → Routing rules → Catch-all → Send to
   Worker** → pick this Worker. Email Routing sets the MX records
   for `orders.agktechhub.com` by itself — do not add MX records
   by hand.
4. **Test:** forward a real order email to a shop's address, then
   check the shop's dashboard — it should say
   "Forwarding: active, last mail just now".

## Notes

- Attachments (photos, PDFs) are ignored for now. A later step will
  read them with Gemini's multimodal input.
- Body text is capped at 20,000 characters per mail, matching the
  API's own cap.
- No secrets live in this folder. If `INBOUND_SECRET` leaks, change
  it in both places (Worker variables + API server env) at the same time.
