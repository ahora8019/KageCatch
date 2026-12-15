CREATE TABLE IF NOT EXISTS internal_request_nonces (
  nonce TEXT PRIMARY KEY NOT NULL CHECK (length(nonce) BETWEEN 16 AND 128),
  expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms > 0)
);

CREATE INDEX IF NOT EXISTS idx_internal_request_nonces_expiry
  ON internal_request_nonces(expires_at_ms);
