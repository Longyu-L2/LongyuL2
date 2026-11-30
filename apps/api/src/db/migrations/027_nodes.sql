-- LONGYU Nodes (docs/NODES.md; src/nodes.ts, modules/nodes.ts, jobs/nodes.ts). People call the owned
-- token a Node and the machine their server; the code and these tables call the token the licence,
-- and the machine a node.

-- Every Node minted on BSC, from the sale's events, against the account whose wallet holds it, and
-- its mirror on LONGYU.
CREATE TABLE node_licenses (
  token_id BIGINT PRIMARY KEY,
  -- The wallet that holds it on BSC (the buyer, or whoever it was transferred to).
  wallet TEXT NOT NULL,
  user_id UUID REFERENCES users (id),
  season INT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('free', 'paid')),
  -- The token paid with (0x000…0 for BNB), the amount in its units, and the pass discount.
  pay_token TEXT,
  paid NUMERIC(78, 0) NOT NULL DEFAULT 0,
  discount_bps INT NOT NULL DEFAULT 0,
  tx_hash TEXT NOT NULL,
  log_index INT NOT NULL,
  block_number BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  -- The mirror on LONGYU: since when it should match BSC (recorded, or moved), set once it does; the
  -- last transaction sent, and the retry state.
  mirror_wanted_at BIGINT NOT NULL,
  mirrored_at BIGINT,
  mirror_tx TEXT,
  mirror_sent_at BIGINT,
  mirror_attempts INT NOT NULL DEFAULT 0,
  mirror_next_at BIGINT NOT NULL DEFAULT 0,
  mirror_error TEXT,
  UNIQUE (tx_hash, log_index)
);
CREATE INDEX node_licenses_user_idx ON node_licenses (user_id);
CREATE INDEX node_licenses_wallet_idx ON node_licenses (wallet);
CREATE INDEX node_licenses_unmirrored_idx ON node_licenses (mirror_next_at) WHERE mirrored_at IS NULL;

-- The servers that said hello: the node key's address, the owner wallet it named and that wallet's
-- account. Active once the account approved it; then it can run the account's Node and, with hosting
-- on, other people's.
CREATE TABLE nodes (
  address TEXT PRIMARY KEY,
  owner_wallet TEXT NOT NULL,
  user_id UUID REFERENCES users (id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'revoked')),
  version TEXT,
  -- The node's own view at its last proof (l1Head, safeL2, unsafeL2), for display only.
  sync JSONB,
  first_seen BIGINT NOT NULL,
  last_seen BIGINT,
  last_proof_at BIGINT,
  approved_at BIGINT,
  revoked_at BIGINT,
  -- Community hosting: on, under a public name, since when.
  hosting BOOLEAN NOT NULL DEFAULT FALSE,
  hosting_name TEXT,
  hosting_since BIGINT,
  CHECK (NOT hosting OR (status = 'active' AND hosting_name IS NOT NULL))
);
CREATE INDEX nodes_owner_idx ON nodes (owner_wallet);
CREATE INDEX nodes_user_idx ON nodes (user_id);
CREATE INDEX nodes_proof_idx ON nodes (last_proof_at);
CREATE INDEX nodes_hosting_idx ON nodes (hosting) WHERE hosting;
-- A public name is one server's at a time, whatever its case.
CREATE UNIQUE INDEX nodes_hosting_name_idx ON nodes (lower(hosting_name)) WHERE hosting;

-- Which server ran each licence, slot by slot: from_slot up to (not including) to_slot, open while it
-- still runs it. A change counts from the next slot, so a slot's server is fixed once the slot starts.
-- mode 'own': the holder's own server; 'operator': someone else's, who keeps a fee of the Node reward.
CREATE TABLE node_runs (
  id UUID PRIMARY KEY,
  token_id BIGINT NOT NULL REFERENCES node_licenses (token_id),
  server TEXT NOT NULL REFERENCES nodes (address),
  mode TEXT NOT NULL CHECK (mode IN ('own', 'operator')),
  owner_user UUID REFERENCES users (id),
  operator_user UUID REFERENCES users (id),
  from_slot BIGINT NOT NULL,
  to_slot BIGINT,
  created_at BIGINT NOT NULL,
  CHECK (to_slot IS NULL OR to_slot > from_slot),
  CHECK ((mode = 'operator') = (operator_user IS NOT NULL))
);
CREATE UNIQUE INDEX node_runs_open_idx ON node_runs (token_id) WHERE to_slot IS NULL;
CREATE INDEX node_runs_licence_idx ON node_runs (token_id, from_slot);
CREATE INDEX node_runs_server_idx ON node_runs (server, from_slot);
CREATE INDEX node_runs_operator_idx ON node_runs (operator_user) WHERE operator_user IS NOT NULL;

-- One challenge per server and slot: a random address to prove, answered once.
CREATE TABLE node_challenges (
  id UUID PRIMARY KEY,
  node TEXT NOT NULL REFERENCES nodes (address),
  slot BIGINT NOT NULL,
  day BIGINT NOT NULL,
  nonce TEXT NOT NULL,
  address TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  answered_at BIGINT,
  block_number BIGINT,
  outcome TEXT CHECK (outcome IN ('accepted', 'expired', 'unknown_block', 'not_canonical', 'too_old', 'bad_proof')),
  UNIQUE (node, slot)
);
CREATE INDEX node_challenges_day_idx ON node_challenges (day);
CREATE INDEX node_challenges_answered_idx ON node_challenges (answered_at) WHERE outcome = 'accepted';

-- What each licence earned on a settled mining day: slots up, uptime, the boost to its holder's
-- session (credited: the holder had one), and the Node reward in LONG wei, all of it and the holder's
-- part after operators' fees (accounted, paid at the TGE).
CREATE TABLE node_days (
  token_id BIGINT NOT NULL,
  day BIGINT NOT NULL,
  user_id UUID,
  slots_up INT NOT NULL,
  uptime_bps INT NOT NULL,
  boost_bps INT NOT NULL,
  credited BOOLEAN NOT NULL,
  reward NUMERIC(78, 0) NOT NULL DEFAULT 0,
  owner_reward NUMERIC(78, 0) NOT NULL DEFAULT 0,
  PRIMARY KEY (token_id, day)
);
CREATE INDEX node_days_day_idx ON node_days (day);
CREATE INDEX node_days_user_idx ON node_days (user_id);

-- The operators' fees of a settled day: per licence and operator server, the slots it ran and its fee.
CREATE TABLE node_day_operators (
  token_id BIGINT NOT NULL,
  day BIGINT NOT NULL,
  server TEXT NOT NULL,
  user_id UUID,
  slots_up INT NOT NULL,
  reward NUMERIC(78, 0) NOT NULL,
  PRIMARY KEY (token_id, day, server)
);
CREATE INDEX node_day_operators_user_idx ON node_day_operators (user_id);
CREATE INDEX node_day_operators_day_idx ON node_day_operators (day);

-- The free and discount lists: account ids one admin submits and another approves. Only approved
-- lists count, and together they hold at most NODE_FREE_COUNT and NODE_DISCOUNT_COUNT accounts.
CREATE TABLE node_allocation_batches (
  id UUID PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved')),
  free_count INT NOT NULL,
  discount_count INT NOT NULL,
  discount_bps INT NOT NULL,
  requested_by TEXT NOT NULL,
  approved_by TEXT,
  created_at BIGINT NOT NULL,
  approved_at BIGINT,
  CHECK (approved_by IS NULL OR approved_by <> requested_by)
);
CREATE INDEX node_allocation_batches_status_idx ON node_allocation_batches (status);

CREATE TABLE node_allocations (
  batch_id UUID NOT NULL REFERENCES node_allocation_batches (id),
  user_id UUID NOT NULL REFERENCES users (id),
  kind TEXT NOT NULL CHECK (kind IN ('free', 'discount')),
  discount_bps INT NOT NULL DEFAULT 0,
  -- The Node the account then got.
  used_token_id BIGINT,
  used_at BIGINT,
  PRIMARY KEY (batch_id, user_id)
);
CREATE INDEX node_allocations_user_idx ON node_allocations (user_id);

-- Passes given: one account per app install, the daily limits per account and network, and every
-- nonce signed, so none is signed twice.
CREATE TABLE node_passes (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users (id),
  install_id TEXT NOT NULL,
  wallet TEXT NOT NULL,
  kind SMALLINT NOT NULL CHECK (kind IN (0, 1)),
  discount_bps INT NOT NULL,
  quantity INT NOT NULL CHECK (quantity >= 1),
  nonce TEXT NOT NULL UNIQUE,
  ip TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX node_passes_install_idx ON node_passes (install_id);
CREATE INDEX node_passes_user_idx ON node_passes (user_id, created_at);
CREATE INDEX node_passes_ip_idx ON node_passes (ip, created_at);
