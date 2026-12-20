CREATE TABLE IF NOT EXISTS products (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT    NOT NULL,
  url           TEXT    NOT NULL,
  selector      TEXT    NOT NULL,          -- CSS selector: .price  #price  span.amount  meta[itemprop="price"]
  attr          TEXT,                      -- optional: read this attribute instead of the text (e.g. content)
  currency      TEXT,                      -- GEL, USD or GBP (or any other label); NULL = auto-detect on first check
  target_price  REAL,                      -- alert when price <= this (NULL = never alert)
  active        INTEGER NOT NULL DEFAULT 1,
  last_price    REAL,
  last_text     TEXT,                      -- raw text the selector returned last time
  last_checked  TEXT,                      -- ISO timestamp of last attempt (success or failure)
  last_error    TEXT,
  fail_count    INTEGER NOT NULL DEFAULT 0, -- failures in a row; 3 → warning, 24 → auto-pause
  alert_price   REAL,                      -- price we last alerted at (prevents repeated alerts)
  headers       TEXT,                      -- optional JSON of extra request headers for this shop
  created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- One row per price CHANGE (not per check), so it stays small. Rows older than 2 years are
-- deleted daily, except the newest row of each product.
CREATE TABLE IF NOT EXISTS history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  price       REAL    NOT NULL,
  raw_text    TEXT,
  checked_at  TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_history_product ON history(product_id, checked_at);

-- One row per price alert sent (for /stats, /info and the daily digest).
CREATE TABLE IF NOT EXISTS alerts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id  INTEGER NOT NULL,
  price       REAL    NOT NULL,
  sent_at     TEXT    NOT NULL
);

-- Non-urgent messages held during quiet hours (23:00-13:00), delivered afterwards.
CREATE TABLE IF NOT EXISTS pending_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  text        TEXT    NOT NULL,
  created_at  TEXT    NOT NULL
);

-- Telegram update ids already handled (duplicates are ignored); cleaned after 2 days.
CREATE TABLE IF NOT EXISTS seen_updates (
  update_id   INTEGER PRIMARY KEY,
  seen_at     TEXT    NOT NULL
);

-- Small key/value store: last_digest, last_cleanup (local dates).
CREATE TABLE IF NOT EXISTS state (
  key         TEXT PRIMARY KEY,
  value       TEXT
);

-- No index on products(last_checked): it is updated on every check, and in D1 every index
-- update counts as an extra written row. The products table is small, so a scan is cheap.
-- (Removes the index from databases created with the first version of this file.)
DROP INDEX IF EXISTS idx_products_due;
