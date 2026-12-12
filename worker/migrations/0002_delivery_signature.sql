-- What the last attempt sent, so an agent can check a delivery's signature against its signing_secret.
ALTER TABLE deliveries ADD COLUMN signed_at INTEGER;   -- the x-sohook-timestamp value
ALTER TABLE deliveries ADD COLUMN signature TEXT;      -- the x-sohook-signature value
