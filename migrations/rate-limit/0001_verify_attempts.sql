-- For the dedicated rate-limit database (binding RATE_LIMIT_DB) only.
-- Do NOT run this on vaqz-account-inventory or temp-mail-d1.
CREATE TABLE IF NOT EXISTS verify_attempts (
  bucket TEXT PRIMARY KEY,            -- kind plus keyed hash; never a raw IP or Sales ID
  attempts INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  strikes INTEGER NOT NULL DEFAULT 0, -- cooldowns so far; makes the next one longer
  blocked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verify_attempts_updated ON verify_attempts(updated_at);
