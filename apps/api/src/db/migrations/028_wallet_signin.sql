-- Sign-in with the account's wallet, beside sign-in with X (modules/wallet-auth.ts). The wallet is a
-- second key to the account: someone whose X account was suspended can still sign in.

-- One row per message the API asked a wallet to sign: a sign-in (anyone, for any address: the
-- answer is the same whether or not an account uses it), or the proof a signed-in user gives before
-- linking a new X account. A nonce works once, for 5 minutes, whether or not the attempt passes.
-- `client` is the address a per-address limit counts against (IPv4 whole, IPv6 as its /64).
CREATE TABLE wallet_challenges (
  id UUID PRIMARY KEY,
  nonce TEXT UNIQUE NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('sign-in', 'x-link')),
  address TEXT NOT NULL,
  -- The signed-in user linking a new X account; empty for a sign-in.
  user_id UUID REFERENCES users (id),
  message TEXT NOT NULL,
  client TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at BIGINT,
  created_at BIGINT NOT NULL,
  CHECK ((purpose = 'x-link') = (user_id IS NOT NULL))
);
CREATE INDEX wallet_challenges_address_idx ON wallet_challenges (address, created_at);
CREATE INDEX wallet_challenges_client_idx ON wallet_challenges (client, created_at);
CREATE INDEX wallet_challenges_expires_idx ON wallet_challenges (expires_at);

-- Linking a new X account goes to X as a sign-in does, bound to the user who started it.
ALTER TABLE x_logins DROP CONSTRAINT x_logins_purpose_check;
ALTER TABLE x_logins ADD CONSTRAINT x_logins_purpose_check CHECK (purpose IN ('sign-in', 'wallet-change', 'x-link'));
ALTER TABLE x_logins DROP CONSTRAINT x_logins_check;
ALTER TABLE x_logins ADD CONSTRAINT x_logins_user_check CHECK ((purpose <> 'sign-in') = (user_id IS NOT NULL));

-- Every change of the X account an account signs in with. The account keeps everything else
-- (its wallet, its rewards, a restriction); the X account it had before no longer reaches it.
CREATE TABLE x_account_changes (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users (id),
  from_x_id TEXT NOT NULL,
  from_username TEXT,
  to_x_id TEXT NOT NULL,
  to_username TEXT NOT NULL,
  -- The device and client address the change was made from.
  device_id UUID REFERENCES devices (id),
  ip TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX x_account_changes_user_idx ON x_account_changes (user_id);
