-- New keys per visitor, for an exact per-IP limit (Cloudflare's rate-limit binding is approximate).
CREATE TABLE key_grants (
  ip_hash TEXT NOT NULL,   -- HMAC of the visitor's IP; the IP itself isn't stored
  at INTEGER NOT NULL
);
CREATE INDEX key_grants_ip_at ON key_grants(ip_hash, at);
CREATE INDEX key_grants_at ON key_grants(at);
