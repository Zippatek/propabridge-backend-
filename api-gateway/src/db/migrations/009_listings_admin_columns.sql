-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 009 — Ensure agency_id / views / favorites columns exist
-- ─────────────────────────────────────────────────────────────────────────────
-- The admin and agency listing queries reference l.agency_id, l.views and
-- l.favorites on both the legacy `listings` table and the canonical
-- `properties` table. On older Cloud SQL instances those columns were never
-- backfilled, so the queries fail with `column "agency_id" does not exist`.
--
-- Idempotent: ALTER TABLE IF EXISTS + ADD COLUMN IF NOT EXISTS makes it safe
-- to run on any environment regardless of which tables are present.
-- ─────────────────────────────────────────────────────────────────────────────

-- listings (legacy table, still queried by /admin/listings)
ALTER TABLE IF EXISTS listings
    ADD COLUMN IF NOT EXISTS agency_id      UUID,
    ADD COLUMN IF NOT EXISTS views          INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS favorites      INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS listing_type   VARCHAR,
    ADD COLUMN IF NOT EXISTS cover_image_url VARCHAR,
    ADD COLUMN IF NOT EXISTS previous_price NUMERIC,
    ADD COLUMN IF NOT EXISTS verification_status VARCHAR DEFAULT 'draft';

CREATE INDEX IF NOT EXISTS idx_listings_agency_id_009 ON listings (agency_id);

-- properties (canonical table used by /listings, /agency/*)
ALTER TABLE IF EXISTS properties
    ADD COLUMN IF NOT EXISTS agency_id  UUID,
    ADD COLUMN IF NOT EXISTS views      INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS favorites  INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS slug       VARCHAR,
    ADD COLUMN IF NOT EXISTS listing_type VARCHAR,
    ADD COLUMN IF NOT EXISTS size_sqm   VARCHAR,
    ADD COLUMN IF NOT EXISTS verification_status VARCHAR DEFAULT 'draft',
    ADD COLUMN IF NOT EXISTS featured   BOOLEAN DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_properties_agency_id_009 ON properties (agency_id);
