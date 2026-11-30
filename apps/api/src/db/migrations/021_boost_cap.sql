-- Plans may now add up to +124% (the reward engine's boostCapBps, held under the distributor's
-- per-user bound); the limits written in 006 stopped at +100% and would refuse a C4 or C5 order.
ALTER TABLE orders DROP CONSTRAINT orders_boost_shape;
ALTER TABLE orders ADD CONSTRAINT orders_boost_shape CHECK (
  (product = 'mining_boost') = (user_id IS NOT NULL AND boost_plan IS NOT NULL AND boost_bps BETWEEN 1 AND 12400 AND boost_days BETWEEN 1 AND 365)
);
ALTER TABLE mining_boosts DROP CONSTRAINT mining_boosts_boost_bps_check;
ALTER TABLE mining_boosts ADD CONSTRAINT mining_boosts_boost_bps_check CHECK (boost_bps BETWEEN 1 AND 12400);
