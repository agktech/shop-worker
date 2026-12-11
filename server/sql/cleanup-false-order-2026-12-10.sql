-- Shop Worker — one-time cleanup of the 10 Dec 2026 false order.
-- The 10 Dec 3:27 PM summary counted a payment receipt as an order:
--   customer "ASIF GUL QAZI", item "Easyload of Ufone", amount NULL.
-- That is Asif's own Easypaisa receipt (10 Dec 10:40 AM, Easyload of
-- Ufone, Rs 600, from ASIF GUL QAZI to 03332702669), not a shop order.
-- This file deletes ONLY that one order row. Nothing else is touched.
-- Run on the Oracle server via psql (deploy task). Do NOT run it
-- anywhere else. The 10 Dec 3:27 PM summary email already went out and
-- cannot be unsent; this cleans the order book only.
--
-- The row to delete (as reported 10 Dec 2026):
--   customer_id   = 10a59ed0-cb89-47e4-939f-002cc310121d  (asifgkazi@gmail.com, test shop)
--   customer_name = 'ASIF GUL QAZI'
--   order_text    = 'Easyload of Ufone'
--   amount        = NULL
--   received_at   = 2026-12-10 (the summary ran 3:27 PM that day)

-- Step 1: show what will be deleted (expect exactly 1 row).
SELECT id, customer_id, customer_name, order_text, amount, currency, received_at, created_at
FROM orders
WHERE customer_id = '10a59ed0-cb89-47e4-939f-002cc310121d'
  AND order_text ILIKE '%easyload%'
  AND amount IS NULL
  AND received_at >= '2026-12-10'
  AND received_at < '2026-12-11';

-- Step 2: delete ONLY that row.
DELETE FROM orders
WHERE customer_id = '10a59ed0-cb89-47e4-939f-002cc310121d'
  AND order_text ILIKE '%easyload%'
  AND amount IS NULL
  AND received_at >= '2026-12-10'
  AND received_at < '2026-12-11';
