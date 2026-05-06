-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 005 — Backfill agency_id columns
-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 001 only added agency_id to listings/leads/appointments IF those
-- tables existed at the time it ran. On any DB where those tables came in
-- later (schema.sql is run separately, not by the migration runner), the
-- DO blocks no-oped and 001 was marked done — so the columns never landed.
--
-- This migration is unconditional. ALTER TABLE IF EXISTS + ADD COLUMN IF
-- NOT EXISTS makes it safe to run on any DB regardless of state.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE IF EXISTS listings
    ADD COLUMN IF NOT EXISTS agency_id UUID REFERENCES agencies(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_listings_agency_id ON listings (agency_id);

ALTER TABLE IF EXISTS leads
    ADD COLUMN IF NOT EXISTS agency_id UUID REFERENCES agencies(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_leads_agency_id ON leads (agency_id);

ALTER TABLE IF EXISTS appointments
    ADD COLUMN IF NOT EXISTS agency_id UUID REFERENCES agencies(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_appointments_agency_id ON appointments (agency_id);
