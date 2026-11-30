-- The mining days whose Node rewards (owner rewards and operator fees, from node_days and
-- node_day_operators) have entered a mining root, each once. Days settled before Node rewards were
-- claimable are not here: the first settlement with NODE_REWARDS_CLAIMABLE adds them as a backlog.
CREATE TABLE node_reward_roots (
  day BIGINT PRIMARY KEY,
  -- The mining day whose settlement added them.
  settled_day BIGINT NOT NULL
);
