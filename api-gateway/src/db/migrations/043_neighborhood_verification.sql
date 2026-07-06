-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 043 — Neighborhood verification lifecycle
-- ─────────────────────────────────────────────────────────────────────────────
-- Agencies propose neighborhoods (pending); admins verify before catalog publish.
-- Existing seeded rows are backfilled as admin-verified.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE IF EXISTS neighborhoods
    ADD COLUMN IF NOT EXISTS status VARCHAR NOT NULL DEFAULT 'verified',
    ADD COLUMN IF NOT EXISTS source VARCHAR NOT NULL DEFAULT 'admin',
    ADD COLUMN IF NOT EXISTS submitted_by_agency_id UUID REFERENCES agencies(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMP,
    ADD COLUMN IF NOT EXISTS verified_at TIMESTAMP,
    ADD COLUMN IF NOT EXISTS verified_by VARCHAR,
    ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
    ADD COLUMN IF NOT EXISTS normalized_name VARCHAR;

UPDATE neighborhoods
SET status = 'verified',
    source = COALESCE(NULLIF(source, ''), 'admin'),
    verified_at = COALESCE(verified_at, created_at, NOW())
WHERE status IS NULL OR status = '' OR status NOT IN ('verified', 'pending', 'rejected');

UPDATE neighborhoods
SET normalized_name = LOWER(TRIM(REGEXP_REPLACE(name, '\s+', ' ', 'g')))
WHERE normalized_name IS NULL AND name IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_neighborhoods_status ON neighborhoods (status);
CREATE INDEX IF NOT EXISTS idx_neighborhoods_normalized_city
    ON neighborhoods (normalized_name, LOWER(TRIM(city)));

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'neighborhoods_status_check'
    ) THEN
        ALTER TABLE neighborhoods
            ADD CONSTRAINT neighborhoods_status_check
            CHECK (status IN ('verified', 'pending', 'rejected'));
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'neighborhoods_source_check'
    ) THEN
        ALTER TABLE neighborhoods
            ADD CONSTRAINT neighborhoods_source_check
            CHECK (source IN ('admin', 'agency'));
    END IF;
END $$;
