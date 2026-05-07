-- Migration 012 — sort_order + deleted_at on properties / listings.
-- Used by the admin drag-to-reorder UI and soft-delete flow.
-- Idempotent.

ALTER TABLE IF EXISTS properties
    ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP;

ALTER TABLE IF EXISTS listings
    ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP;

CREATE INDEX IF NOT EXISTS idx_properties_sort_order ON properties (sort_order DESC);
