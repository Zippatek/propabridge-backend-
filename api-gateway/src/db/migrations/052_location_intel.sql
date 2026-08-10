-- Migration 052 — listing pin location intelligence (measured landmarks)
-- Structured Distance Matrix / Places rows. Never store invented drive times.
-- Does NOT touch description / overview / payment_plan.

ALTER TABLE IF EXISTS properties
    ADD COLUMN IF NOT EXISTS location_intel JSONB;

COMMENT ON COLUMN properties.location_intel IS
    'Measured pin insights: { anchors:[{name,place_id?,distance_text,duration_text,mode}], area_slug?, updated_at, source }';

CREATE INDEX IF NOT EXISTS idx_properties_location_intel_updated
    ON properties ((location_intel->>'updated_at'))
    WHERE location_intel IS NOT NULL;
