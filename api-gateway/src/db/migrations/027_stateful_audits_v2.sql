-- 027_stateful_audits_v2.sql
-- Transitioning property_audits to an Incremental State Reconciliation Engine

-- 1. Ensure all required stateful columns exist
ALTER TABLE property_audits 
    ADD COLUMN IF NOT EXISTS issue_type TEXT,
    ADD COLUMN IF NOT EXISTS finding_hash TEXT,
    ADD COLUMN IF NOT EXISTS field TEXT,
    ADD COLUMN IF NOT EXISTS message TEXT,
    ADD COLUMN IF NOT EXISTS suggestion TEXT,
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'OPEN',
    ADD COLUMN IF NOT EXISTS occurrence_count INTEGER DEFAULT 1,
    ADD COLUMN IF NOT EXISTS first_seen_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS scan_id UUID;

-- 2. Clean up any existing data that doesn't fit the new model (optional but recommended for a clean start)
-- Since we are moving from "per scan" to "per issue", old rows are semantically different.
DELETE FROM property_audits WHERE finding_hash IS NULL;

-- 3. Enforce the UNIQUE identity constraint
-- We use finding_hash as the primary anchor for idempotency.
ALTER TABLE property_audits DROP CONSTRAINT IF EXISTS property_audits_finding_hash_key;
ALTER TABLE property_audits ADD CONSTRAINT property_audits_finding_hash_key UNIQUE (finding_hash);

-- 4. Ensure status constraints
ALTER TABLE property_audits DROP CONSTRAINT IF EXISTS property_audits_status_check;
ALTER TABLE property_audits ADD CONSTRAINT property_audits_status_check CHECK (status IN ('OPEN', 'RESOLVED', 'REOPENED'));

-- 5. Add indexes for high-speed reconciliation
CREATE INDEX IF NOT EXISTS idx_property_audits_status ON property_audits (status);
CREATE INDEX IF NOT EXISTS idx_property_audits_last_seen ON property_audits (last_seen_at);
CREATE INDEX IF NOT EXISTS idx_property_audits_prop_status ON property_audits (property_id, status);
