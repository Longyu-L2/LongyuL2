-- Plans paid in BNB on LONGYU as well as on BSC. A BNB plan order gets a second on-chain ID: the
-- one the LONGYU PaymentRouter derives from the same reference and amount (orderIdOf with LONGYU's
-- chain ID and router). Whichever chain pays first activates the order; a payment for it on the
-- other chain finds it closed and is recorded as not_open, to be refunded.
ALTER TABLE orders ADD COLUMN l2_order_id TEXT UNIQUE CHECK (l2_order_id ~ '^0x[0-9a-f]{64}$');
