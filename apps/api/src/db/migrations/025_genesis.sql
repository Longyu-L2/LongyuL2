-- LONGYU Genesis mint passes (modules/genesis.ts): which wallet got one, from which network, and when.
-- Read for the per-network and per-wallet daily limits; the collection itself keeps one mint per wallet.
CREATE TABLE genesis_passes (
  id UUID PRIMARY KEY,
  address TEXT NOT NULL,
  ip TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX genesis_passes_ip ON genesis_passes (ip, created_at);
CREATE INDEX genesis_passes_address ON genesis_passes (address, created_at);
