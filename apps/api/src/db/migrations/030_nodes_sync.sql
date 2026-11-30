-- The servers' own sync view (027_nodes.sql gained this column after it had run on mainnet, so the
-- live table lacked it and every server's hello failed). Adding it is a no-op where it exists.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS sync JSONB;
