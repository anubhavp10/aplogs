ALTER TABLE demo_sessions
  ADD COLUMN token_hash bytea UNIQUE CHECK (octet_length(token_hash) = 32),
  ADD COLUMN expires_at timestamptz,
  ADD CHECK ((token_hash IS NULL) = (expires_at IS NULL));

ALTER TABLE sources
  ADD COLUMN key_hash bytea UNIQUE CHECK (octet_length(key_hash) = 32);
