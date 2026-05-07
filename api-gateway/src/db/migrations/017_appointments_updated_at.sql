-- Ensure appointments.updated_at exists (required by /scheduler/remind and /agency/inspections PATCH)
ALTER TABLE IF EXISTS appointments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
