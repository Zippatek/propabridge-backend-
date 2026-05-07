-- Ensure appointments.updated_at exists (required by /scheduler/remind and /agency/inspections PATCH).
-- Boot also runs ensureAppointmentsUpdatedAtColumn() for drift recovery if this migration was skipped.
ALTER TABLE IF EXISTS appointments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
