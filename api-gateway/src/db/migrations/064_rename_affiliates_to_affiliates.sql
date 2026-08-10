-- Migration: 064_rename_affiliates_to_affiliates.sql

-- 1. Rename tables
ALTER TABLE IF EXISTS affiliates RENAME TO affiliates;
ALTER TABLE IF EXISTS affiliate_rewards RENAME TO affiliate_rewards;
ALTER TABLE IF EXISTS affiliate_sessions RENAME TO affiliate_sessions;

-- 2. Rename columns in affiliates
-- affiliates.id is now affiliates.id

-- 3. Rename columns in affiliate_rewards
ALTER TABLE IF EXISTS affiliate_rewards RENAME COLUMN affiliate_id TO affiliate_id;

-- 4. Rename columns in affiliate_sessions
ALTER TABLE IF EXISTS affiliate_sessions RENAME COLUMN affiliate_id TO affiliate_id;

-- 5. Rename columns in attribution_events
ALTER TABLE IF EXISTS attribution_events RENAME COLUMN affiliate_id TO affiliate_id;

-- 6. Rename columns in attribution_locks
ALTER TABLE IF EXISTS attribution_locks RENAME COLUMN affiliate_id TO affiliate_id;

-- 7. Rename columns in affiliate_deals
ALTER TABLE IF EXISTS affiliate_deals RENAME COLUMN affiliate_id TO affiliate_id;

-- 8. Rename constraints / indexes if needed (optional but good practice)
-- Postgres constraint renames
-- ALTER INDEX affiliates_pkey RENAME TO affiliates_pkey;
-- ALTER INDEX affiliate_rewards_pkey RENAME TO affiliate_rewards_pkey;
-- (Skipping explicit constraint renames for safety unless they conflict)
