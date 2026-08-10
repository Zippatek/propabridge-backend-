-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 041 — Agency username identity
-- ─────────────────────────────────────────────────────────────────────────────
-- Adds a self-chosen, human-readable username to agencies. The username is the
-- identity surfaced in the admin/agency UIs and (later) notifications. The
-- authoritative owner key remains agencies.id (UUID FK on properties.agency_id
-- and leads.agency_id). Additive + backwards-compatible: column is nullable and
-- uniqueness is enforced case-insensitively only on non-NULL values.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE agencies ADD COLUMN IF NOT EXISTS username VARCHAR;

CREATE UNIQUE INDEX IF NOT EXISTS idx_agencies_username_lower
    ON agencies (LOWER(username)) WHERE username IS NOT NULL;

-- Direct property link on a lead (the single property a buyer interacted with).
-- leads.agency_id already exists (migration 005); property_id is additive and
-- lets us resolve/record the owning agency at capture time.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS property_id VARCHAR;
CREATE INDEX IF NOT EXISTS idx_leads_property_id ON leads (property_id);
