-- A server that sends a hello while syncing marks its slot as 'alive': it earns uptime while it
-- catches up with the chain, the same as an accepted proof.
ALTER TABLE node_challenges DROP CONSTRAINT IF EXISTS node_challenges_outcome_check;
ALTER TABLE node_challenges ADD CONSTRAINT node_challenges_outcome_check
  CHECK (outcome IN ('accepted', 'expired', 'unknown_block', 'not_canonical', 'too_old', 'bad_proof', 'alive'));
