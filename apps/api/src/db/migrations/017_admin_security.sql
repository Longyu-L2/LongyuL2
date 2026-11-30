-- Admin sign-in with a second factor: sessions that can be revoked, a record of every sign-in
-- attempt, and the chain monitor's remembered values (settings it compares against, counters).

CREATE TABLE admin_sessions (
  id UUID PRIMARY KEY,
  -- sha256 of the session token; the token itself is never stored.
  token_hash TEXT NOT NULL UNIQUE,
  admin TEXT NOT NULL,
  ip TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT
);
CREATE INDEX admin_sessions_admin_idx ON admin_sessions (admin, created_at);

CREATE TABLE admin_logins (
  id BIGSERIAL PRIMARY KEY,
  admin TEXT,
  ip TEXT NOT NULL,
  ok BOOLEAN NOT NULL,
  reason TEXT,
  at BIGINT NOT NULL
);
CREATE INDEX admin_logins_at_idx ON admin_logins (at);

CREATE TABLE monitor_state (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at BIGINT NOT NULL
);
