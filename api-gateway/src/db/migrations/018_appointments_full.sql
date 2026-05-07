-- Idempotent: agency scheduling + admin listing (never drops data).
-- Adds scheduled_at, listing_id, notes; ensures agency_id FK exists when missing.

ALTER TABLE IF EXISTS appointments ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;
ALTER TABLE IF EXISTS appointments ADD COLUMN IF NOT EXISTS listing_id VARCHAR(255);
ALTER TABLE IF EXISTS appointments ADD COLUMN IF NOT EXISTS notes TEXT;

ALTER TABLE IF EXISTS appointments ADD COLUMN IF NOT EXISTS agency_id UUID REFERENCES agencies(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_appointments_scheduled_at ON appointments (scheduled_at);
CREATE INDEX IF NOT EXISTS idx_appointments_agency_scheduled ON appointments (agency_id, scheduled_at);
