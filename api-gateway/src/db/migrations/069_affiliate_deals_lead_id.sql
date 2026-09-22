-- Add missing lead_id column to affiliate_deals
ALTER TABLE IF EXISTS affiliate_deals
    ADD COLUMN IF NOT EXISTS lead_id VARCHAR(100);
