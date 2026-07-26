-- Partner Network: pending applications + friendly code length (3–24)

-- Allow pending (public apply) alongside invite/active lifecycle
ALTER TABLE partners DROP CONSTRAINT IF EXISTS partners_status_check;
ALTER TABLE partners ADD CONSTRAINT partners_status_check
    CHECK (status IN ('active', 'paused', 'suspended', 'invited', 'pending'));

-- Friendly slugs are ≤24; keep column width headroom
ALTER TABLE partners ALTER COLUMN code TYPE VARCHAR(32);
