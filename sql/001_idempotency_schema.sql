-- SQLite / Cloudflare D1 / PostgreSQL. The CRM row IS the durable effect.
-- A provider is a stable store/account namespace, not a delivery attempt.
CREATE TABLE IF NOT EXISTS crm_orders (
  record_id         TEXT PRIMARY KEY NOT NULL,
  provider          TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 64),
  order_id          TEXT NOT NULL CHECK (length(order_id) BETWEEN 1 AND 128),
  first_delivery_id TEXT NOT NULL CHECK (length(first_delivery_id) BETWEEN 1 AND 128),
  customer_email    TEXT NOT NULL CHECK (length(customer_email) BETWEEN 3 AND 254),
  amount_cents      BIGINT NOT NULL CHECK (amount_cents BETWEEN 0 AND 9007199254740991),
  currency          TEXT NOT NULL CHECK (length(currency) = 3),
  created_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (provider, order_id)
);

-- The D1 adapter uses SQLite's INSERT OR IGNORE. For a PostgreSQL adapter use
-- INSERT ... ON CONFLICT (provider, order_id) DO NOTHING followed by a lookup
-- in the same transaction at READ COMMITTED isolation.
