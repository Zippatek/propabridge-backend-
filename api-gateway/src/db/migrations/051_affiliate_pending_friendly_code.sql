-- Affiliate Network: pending applications + friendly code length (3–24)

-- Allow pending (public apply) alongside invite/active lifecycle
ALTER TABLE affiliates DROP CONSTRAINT IF EXISTS affiliates_status_check;
ALTER TABLE affiliates ADD CONSTRAINT affiliates_status_check
    CHECK (status IN ('active', 'paused', 'suspended', 'invited', 'pending'));

-- Friendly slugs are ≤24; keep column width headroom
ALTER TABLE affiliates ALTER COLUMN code TYPE VARCHAR(32);
