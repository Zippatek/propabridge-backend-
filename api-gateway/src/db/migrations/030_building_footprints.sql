-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 026 — Google Open Buildings v3 (FCT) + title_documents
-- ─────────────────────────────────────────────────────────────────────────────
-- Adds two things:
--
--   1. building_footprints_abuja — stores the FCT subset of Google Open
--      Buildings v3 polygons (confidence ≥ 0.7). Populated once by the
--      Earth Engine export pipeline in scripts/export_open_buildings.py,
--      then refreshed when Open Buildings releases new versions.
--      The GiST index on `geom` makes ST_Intersects checks for a single
--      plot polygon fast (~1–5 ms on a Cloud SQL instance).
--
--   2. title_documents TEXT[] on properties — stores URLs of uploaded
--      C of O / title document scans linked to a listing.
--
-- Idempotent. Safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE EXTENSION IF NOT EXISTS postgis;

-- ── 1. Building footprints (FCT subset of Google Open Buildings v3) ───────────

CREATE TABLE IF NOT EXISTS building_footprints_abuja (
    id              BIGSERIAL PRIMARY KEY,
    -- WGS-84 polygon geometry from the Open Buildings dataset.
    geom            GEOGRAPHY(POLYGON, 4326) NOT NULL,
    -- Open Buildings per-building confidence score (0–1).
    confidence      NUMERIC(4,3) NOT NULL DEFAULT 0.0,
    -- Area in square metres as reported by Open Buildings.
    area_in_meters  NUMERIC,
    -- Dataset source version tag so we can refresh incrementally.
    source_version  VARCHAR NOT NULL DEFAULT 'v3_2024',
    -- Original plus_code if present in the source file.
    plus_code       VARCHAR
);

-- Primary spatial index — powers ST_Intersects lookups.
CREATE INDEX IF NOT EXISTS idx_bfa_geom ON building_footprints_abuja USING GIST (geom);

-- Confidence filter index — used when we filter by confidence >= 0.7.
CREATE INDEX IF NOT EXISTS idx_bfa_confidence ON building_footprints_abuja (confidence);


-- ── 2. title_documents column on properties ────────────────────────────────────

ALTER TABLE IF EXISTS properties
    ADD COLUMN IF NOT EXISTS title_documents TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Also add document_hash_sha256 JSONB to track uploaded document hashes for
-- duplicate-document detection. Stored as {sha256_hex: listing_id} map.
-- We use a separate table so queries stay fast.

CREATE TABLE IF NOT EXISTS title_document_hashes (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sha256      VARCHAR(64) NOT NULL,
    listing_id  UUID NOT NULL,
    document_url VARCHAR NOT NULL,
    created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tdh_sha256 ON title_document_hashes (sha256);
CREATE INDEX IF NOT EXISTS idx_tdh_listing   ON title_document_hashes (listing_id);
