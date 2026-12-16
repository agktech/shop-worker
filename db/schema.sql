-- Shop Worker — database schema (Postgres, own server on Oracle).
-- Run by the API on boot (idempotent) and by hand with psql.
-- Version 1 — Phase 1, 29 Nov 2026.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Plans (seeded by the API on boot; prices are Asif's call, never edited here)
CREATE TABLE IF NOT EXISTS plans (
  id          TEXT PRIMARY KEY,          -- 'trial' | 'regular' | 'plus'
  name        TEXT NOT NULL,
  price_cents INTEGER NOT NULL,          -- monthly, USD cents; trial = 0
  summaries_per_month INTEGER,           -- NULL = no monthly cap (trial uses trial_cap)
  trial_cap   INTEGER,                   -- trial only: 20 summaries in 7 days
  check_minutes INTEGER NOT NULL,        -- smallest timer the plan allows
  whatsapp    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Customers (one row per shop)
CREATE TABLE IF NOT EXISTS customers (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  google_sub            TEXT UNIQUE,
  email                 TEXT NOT NULL UNIQUE,
  name                  TEXT,
  shop_name             TEXT,
  business_type         TEXT NOT NULL DEFAULT 'shop',  -- shop|doctor|hotel|tutor|trader
  plan_id               TEXT NOT NULL REFERENCES plans(id) DEFAULT 'trial',
  status                TEXT NOT NULL DEFAULT 'trial',
  -- status: trial | active | blocked | trial_ended
  trial_started_at      TIMESTAMPTZ,
  trial_ends_at         TIMESTAMPTZ,
  plan_started_at       TIMESTAMPTZ,
  billing_cycle         TEXT NOT NULL DEFAULT 'monthly', -- monthly | yearly
  paid_until            TIMESTAMPTZ,   -- end of the paid period (Gumroad Ping sets it)
  grace_until           TIMESTAMPTZ,
  payment_email         TEXT,          -- email the shop pays with on Gumroad; may differ from the sign-in email (10 Dec 2026). The Ping matches either email.
  auto_enabled          BOOLEAN NOT NULL DEFAULT TRUE,
  check_interval_minutes INTEGER NOT NULL DEFAULT 360,
  token_limit_monthly   INTEGER NOT NULL DEFAULT 1000000,
  gmail_connected       BOOLEAN NOT NULL DEFAULT FALSE,
  gmail_expires_at      TIMESTAMPTZ,
  gmail_refresh_token   TEXT,              -- AES-256-GCM, see server crypto.js
  gmail_access_token    TEXT,              -- AES-256-GCM, short-lived
  gmail_token_expiry    TIMESTAMPTZ,
  gemini_key            TEXT,              -- AES-256-GCM, customer's own free key
  -- Forwarding way (Way B, 1 Dec 2026): how orders reach the shop.
  -- 'google' = read the shop's Gmail (as today); 'forwarding' = the shop
  -- forwards mail to their own address below. New signups are 'forwarding'.
  intake_mode           TEXT NOT NULL DEFAULT 'forwarding',  -- google | forwarding
  forwarding_address    TEXT UNIQUE,       -- shop-<10 random chars>@orders.agktechhub.com
  forwarding_code       TEXT,              -- confirmation code (non-Gmail providers; Gmail sends none)
  forwarding_verify_link TEXT,             -- Gmail forwarding verification link (vf- URL from the confirmation mail)
  forwarding_verified_at TIMESTAMPTZ,      -- when the verification mail (link or code) last arrived
  sheets_spreadsheet_id TEXT,              -- Google Sheets order book (sheets.js)
  sheets_last_sync_at   TIMESTAMPTZ,
  sheets_last_error     TEXT,
  last_checked_at       TIMESTAMPTZ,
  reminder_sent_at      TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Summaries (one row per summary made)
CREATE TABLE IF NOT EXISTS summaries (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  headline         TEXT NOT NULL,
  body             TEXT NOT NULL,
  new_orders       INTEGER NOT NULL DEFAULT 0,
  questions        INTEGER NOT NULL DEFAULT 0,
  tokens_used      INTEGER NOT NULL DEFAULT 0,
  sent_via         TEXT NOT NULL DEFAULT 'page',  -- page | email
  source_message_ids TEXT[] NOT NULL DEFAULT '{}'
);

-- Tokens (monthly rollup per customer; updated on every summary)
CREATE TABLE IF NOT EXISTS tokens (
  customer_id    UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  month          TEXT NOT NULL,           -- 'YYYY-MM'
  tokens_used    BIGINT NOT NULL DEFAULT 0,
  summaries_count INTEGER NOT NULL DEFAULT 0,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, month)
);

-- Orders (the order book; one row per order found in an email)
CREATE TABLE IF NOT EXISTS orders (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  gmail_message_id TEXT NOT NULL,
  received_at      TIMESTAMPTZ,
  customer_name    TEXT,
  order_text       TEXT NOT NULL,
  amount           NUMERIC(12,2),
  currency         TEXT NOT NULL DEFAULT 'AED',
  source           TEXT NOT NULL DEFAULT 'Gmail',  -- Gmail | WhatsApp
  status           TEXT NOT NULL DEFAULT 'New',    -- New | Processing | Completed
  extra            JSONB NOT NULL DEFAULT '{}',     -- business-type fields
  dedup_key        TEXT NOT NULL,                  -- hash of customer+item+amount+date: same order twice = one row
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (customer_id, gmail_message_id),
  UNIQUE (customer_id, dedup_key)
);

-- Incoming mail (forwarding way only): raw forwarded mail as it arrives
-- from the Cloudflare Email Worker. Only the summary + order lines are
-- kept long-term — the raw row is deleted after 30 days (worker cleanup).
-- processed = already read by a successful summary. Confirmation mail
-- (Gmail forwarding code) is stored processed=true at once: the code is
-- not an order and Gemini must never see it.
CREATE TABLE IF NOT EXISTS incoming_messages (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  from_addr        TEXT,
  subject          TEXT,
  body_text        TEXT,
  received_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  gmail_message_id TEXT,               -- NULL for forwarded mail (no Gmail id)
  processed        BOOLEAN NOT NULL DEFAULT FALSE,
  is_confirmation  BOOLEAN NOT NULL DEFAULT FALSE,
  -- Gmail forwarding check (5 Dec 2026): evidence as sent by the
  -- Cloudflare Worker. from_addr is the envelope sender (MAIL FROM).
  -- fwd_verdict: match | mismatch | missing | exempt.
  envelope_from    TEXT,
  return_path      TEXT,
  x_forwarded_for  TEXT,               -- original sender (customer), NOT the forwarder
  received_first   TEXT,               -- first Received header line (hop into Cloudflare)
  auth_results     TEXT,               -- Cloudflare Authentication-Results header
  fwd_verdict      TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_incoming_customer_unprocessed ON incoming_messages (customer_id, processed, received_at);
CREATE INDEX IF NOT EXISTS idx_incoming_received_at ON incoming_messages (received_at);

-- Blocked (who is blocked, why, since when)
CREATE TABLE IF NOT EXISTS blocked (
  customer_id  UUID PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
  reason       TEXT NOT NULL,
  blocked_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  blocked_by   TEXT NOT NULL DEFAULT 'system'
);

CREATE INDEX IF NOT EXISTS idx_summaries_customer_created ON summaries (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_customer_created ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_customer_status ON orders (customer_id, status);
CREATE INDEX IF NOT EXISTS idx_customers_plan_status ON customers (plan_id, status);

-- Server settings (key/value): the forwarding check mode lives here so
-- the owner can change it from the admin page and it survives restarts.
-- The env var FORWARDING_CHECK_MODE is only the fallback when no row
-- exists yet. Created on boot (schema.sql runs in migrate()).
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Gumroad sales (automatic payments, 10 Dec 2026): one row per Gumroad
-- Ping event. Gumroad POSTs every sale, refund and cancellation to
-- /api/webhooks/gumroad; the server matches the buyer email to a shop
-- and turns on the plan by itself — no manual activation.
-- A refund reuses the sale's sale_id (Gumroad's own doc), so the key is
-- (sale_id, event): a refund ping is NOT a duplicate of the sale ping.
-- status: matched (plan turned on) | unmatched (no shop for that email,
-- the owner links it by hand) | refunded | cancelled.
CREATE TABLE IF NOT EXISTS gumroad_sales (
  sale_id        TEXT NOT NULL,
  event          TEXT NOT NULL DEFAULT 'sale',  -- sale | refund | cancellation
  email          TEXT NOT NULL,
  full_name      TEXT,
  price_cents    INTEGER,
  product_id     TEXT,
  product_name   TEXT,
  subscription_id TEXT,
  resource_name  TEXT,
  customer_id    UUID REFERENCES customers(id) ON DELETE SET NULL,
  plan_id        TEXT,                          -- regular | plus, from the price
  billing_cycle  TEXT,                          -- monthly | yearly, from the price
  status         TEXT NOT NULL DEFAULT 'unmatched', -- matched | unmatched | refunded | cancelled
  received_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (sale_id, event)
);
CREATE INDEX IF NOT EXISTS idx_gumroad_sales_email ON gumroad_sales (email);
CREATE INDEX IF NOT EXISTS idx_gumroad_sales_received ON gumroad_sales (received_at DESC);

-- Whop payments (16 Dec 2026): one row per Whop webhook event.
-- Whop POSTs signed JSON to /api/webhooks/whop; payment.succeeded
-- turns the plan on by buyer email. Delivery is at-least-once, so
-- webhook_id is the dedupe key. status: received | matched |
-- unmatched | refunded | cancelled | ignored.
CREATE TABLE IF NOT EXISTS whop_events (
  webhook_id     TEXT PRIMARY KEY,
  event_type     TEXT NOT NULL,
  payment_id     TEXT,
  membership_id  TEXT,
  email          TEXT,
  amount_cents   INTEGER,
  currency       TEXT,
  product_id     TEXT,
  variant_id     TEXT,
  customer_id    UUID REFERENCES customers(id) ON DELETE SET NULL,
  plan_id        TEXT,
  billing_cycle  TEXT,
  status         TEXT NOT NULL DEFAULT 'received',
  received_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_whop_events_payment ON whop_events (payment_id);
CREATE INDEX IF NOT EXISTS idx_whop_events_membership ON whop_events (membership_id);
CREATE INDEX IF NOT EXISTS idx_whop_events_received ON whop_events (received_at DESC);
