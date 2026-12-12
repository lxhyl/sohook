-- An account is just an API key holder: keys come from POST /v1/keys, no sign-up.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

-- API keys are stored as SHA-256 hashes; the key itself is returned once.
CREATE TABLE api_keys (
  key_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX api_keys_user ON api_keys(user_id);

CREATE TABLE alerts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  type TEXT NOT NULL,              -- wallet_transfer | price_move
  filter_json TEXT NOT NULL,       -- the validated filter, defaults filled in
  hook_url TEXT NOT NULL,          -- where matching events are POSTed
  address TEXT,                    -- wallet_transfer: the watched wallet
  mint TEXT,                       -- resolved token mint, when the filter names one
  asset_symbol TEXT,               -- display symbol for that mint
  pool TEXT,                       -- price_move: the pool whose price change is read
  summary TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  paused_reason TEXT,              -- set when the service turned the alert off by itself
  created_at INTEGER NOT NULL,
  last_fired_at INTEGER
);
CREATE INDEX alerts_user ON alerts(user_id, active);
CREATE INDEX alerts_address ON alerts(address, active);
CREATE INDEX alerts_type ON alerts(type, active);

-- Token accounts owned by watched wallets, also sent to Helius.
CREATE TABLE token_accounts (
  account TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  mint TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX token_accounts_owner ON token_accounts(owner);

-- One row per alert firing (or suppression). The id makes a repeated push a no-op.
CREATE TABLE events (
  id TEXT PRIMARY KEY,
  alert_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL,            -- forwarded | suppressed
  reason TEXT,                     -- why it was suppressed
  message TEXT NOT NULL,           -- one human-readable line or few
  payload_json TEXT NOT NULL,      -- exactly what is POSTed: the compact event body
  created_at INTEGER NOT NULL
);
CREATE INDEX events_user ON events(user_id, created_at);
CREATE INDEX events_alert ON events(alert_id, created_at);

CREATE TABLE deliveries (
  event_id TEXT PRIMARY KEY,
  alert_id TEXT NOT NULL,
  url TEXT NOT NULL,
  status TEXT NOT NULL,            -- pending | sent | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  last_status INTEGER,
  last_error TEXT,
  next_attempt_at INTEGER
);
CREATE INDEX deliveries_pending ON deliveries(status, next_attempt_at);
CREATE INDEX deliveries_alert ON deliveries(alert_id, status);

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
