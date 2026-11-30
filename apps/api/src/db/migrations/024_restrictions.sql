-- Accounts LONGYU has restricted for bad behaviour (restrictions.ts): they may still mine, but earn
-- nothing from the day they were restricted, and what they had not claimed is forfeited at that
-- day's settlement. Set once, by X username, and kept when the X account is renamed.
ALTER TABLE users ADD COLUMN restricted_at BIGINT;
ALTER TABLE users ADD COLUMN restricted_day BIGINT;
