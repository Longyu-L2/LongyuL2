-- The activity list (modules/activity.ts). What each miner's session earned on a settled day is kept
-- from the settlement: the proofs that also hold it are dropped once no root can pay them. Days
-- settled before this table was added have no rows.
CREATE TABLE mining_rewards (
  user_id UUID NOT NULL REFERENCES users (id),
  day BIGINT NOT NULL,
  -- As the settlement added it to the ledger: entitled, or held back until the entitled tier.
  amount NUMERIC(78, 0) NOT NULL CHECK (amount > 0),
  PRIMARY KEY (user_id, day)
);

-- An account's own claims and wallet changes, newest first; a claim's amount is read against the
-- address's earlier claims.
CREATE INDEX claims_user_idx ON claims (user_id, created_at);
CREATE INDEX claims_address_idx ON claims (address, created_at);
CREATE INDEX wallet_changes_user_idx ON wallet_changes (user_id, created_at);
