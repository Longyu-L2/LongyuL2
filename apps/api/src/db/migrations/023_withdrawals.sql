-- Withdrawals from LONGYU to BSC that LONGYU finishes for the bridge fee paid with them
-- (jobs/withdrawals.ts). "open": still to prove or finalize; "done": finalized on BSC; "unpaid": no
-- valid fee, left to the bridge page. One fee pays for one withdrawal.
CREATE TABLE withdrawals (
  tx_hash TEXT PRIMARY KEY CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  l2_block BIGINT NOT NULL,
  from_address TEXT NOT NULL,
  to_address TEXT NOT NULL,
  amount NUMERIC(78, 0) NOT NULL,
  fee_tx TEXT UNIQUE CHECK (fee_tx ~ '^0x[0-9a-f]{64}$'),
  stage TEXT NOT NULL CHECK (stage IN ('open', 'done', 'unpaid')),
  prove_tx TEXT,
  finalize_tx TEXT,
  sent_at BIGINT,
  next_at BIGINT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at BIGINT NOT NULL,
  done_at BIGINT
);
CREATE INDEX withdrawals_due ON withdrawals (next_at) WHERE stage = 'open';
CREATE INDEX withdrawals_from ON withdrawals (from_address);

CREATE TABLE withdrawal_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_block BIGINT NOT NULL
);
