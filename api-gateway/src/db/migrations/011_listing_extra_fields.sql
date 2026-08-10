-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 011 — Extra denormalised listing fields + property_images table
-- ─────────────────────────────────────────────────────────────────────────────
-- The agency wizard and the admin AI Listing Creator drawer both collect a
-- richer set of structured fields than what currently lands on `properties`
-- / `listings`. The canonical home for verification fields is
-- `listing_verifications`, but the consumer site reads off `properties`
-- directly, so we denormalise the headline structured fields here.
--
-- Idempotent: ALTER TABLE IF EXISTS + ADD COLUMN IF NOT EXISTS, safe to
-- re-run on any environment regardless of which tables exist.
-- ─────────────────────────────────────────────────────────────────────────────

-- ── properties (canonical) ───────────────────────────────────────────────────
ALTER TABLE IF EXISTS properties
    ADD COLUMN IF NOT EXISTS address                   VARCHAR,
    ADD COLUMN IF NOT EXISTS neighborhood              VARCHAR,
    ADD COLUMN IF NOT EXISTS intent                    VARCHAR,
    ADD COLUMN IF NOT EXISTS currency                  VARCHAR DEFAULT 'NGN',
    ADD COLUMN IF NOT EXISTS payment_plan              VARCHAR,
    ADD COLUMN IF NOT EXISTS service_charge_ngn_per_year NUMERIC,
    ADD COLUMN IF NOT EXISTS propabridge_commission_pct NUMERIC,
    ADD COLUMN IF NOT EXISTS attribution_window_months INTEGER,
    ADD COLUMN IF NOT EXISTS selling_entity_type       VARCHAR,
    ADD COLUMN IF NOT EXISTS selling_entity_legal_name VARCHAR,
    ADD COLUMN IF NOT EXISTS cac_rc_number             VARCHAR,
    ADD COLUMN IF NOT EXISTS power_supply              VARCHAR,
    ADD COLUMN IF NOT EXISTS water_supply              VARCHAR,
    ADD COLUMN IF NOT EXISTS sewage                    VARCHAR,
    ADD COLUMN IF NOT EXISTS road_access               VARCHAR,
    ADD COLUMN IF NOT EXISTS is_estate_unit            BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS estate_name               VARCHAR,
    ADD COLUMN IF NOT EXISTS construction_status       VARCHAR,
    ADD COLUMN IF NOT EXISTS condition                 VARCHAR,
    ADD COLUMN IF NOT EXISTS title_type                VARCHAR,
    ADD COLUMN IF NOT EXISTS title_file_no             VARCHAR,
    ADD COLUMN IF NOT EXISTS title_holder_name         VARCHAR,
    ADD COLUMN IF NOT EXISTS title_issued_date         DATE,
    ADD COLUMN IF NOT EXISTS title_issuing_authority   VARCHAR,
    ADD COLUMN IF NOT EXISTS cadastral_zone            VARCHAR,
    ADD COLUMN IF NOT EXISTS plot_number               VARCHAR,
    ADD COLUMN IF NOT EXISTS polygon_geojson           TEXT,
    ADD COLUMN IF NOT EXISTS latitude                  NUMERIC,
    ADD COLUMN IF NOT EXISTS longitude                 NUMERIC,
    ADD COLUMN IF NOT EXISTS built_up_area_sqm         NUMERIC,
    ADD COLUMN IF NOT EXISTS declared_plot_size_sqm    NUMERIC,
    ADD COLUMN IF NOT EXISTS amenities                 JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS images                    JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS cover_image_url           VARCHAR,
    ADD COLUMN IF NOT EXISTS description               TEXT;

-- ── listings (legacy mirror) ─────────────────────────────────────────────────
ALTER TABLE IF EXISTS listings
    ADD COLUMN IF NOT EXISTS address                   VARCHAR,
    ADD COLUMN IF NOT EXISTS neighborhood              VARCHAR,
    ADD COLUMN IF NOT EXISTS intent                    VARCHAR,
    ADD COLUMN IF NOT EXISTS currency                  VARCHAR DEFAULT 'NGN',
    ADD COLUMN IF NOT EXISTS payment_plan              VARCHAR,
    ADD COLUMN IF NOT EXISTS service_charge_ngn_per_year NUMERIC,
    ADD COLUMN IF NOT EXISTS propabridge_commission_pct NUMERIC,
    ADD COLUMN IF NOT EXISTS attribution_window_months INTEGER,
    ADD COLUMN IF NOT EXISTS selling_entity_type       VARCHAR,
    ADD COLUMN IF NOT EXISTS selling_entity_legal_name VARCHAR,
    ADD COLUMN IF NOT EXISTS cac_rc_number             VARCHAR,
    ADD COLUMN IF NOT EXISTS power_supply              VARCHAR,
    ADD COLUMN IF NOT EXISTS water_supply              VARCHAR,
    ADD COLUMN IF NOT EXISTS sewage                    VARCHAR,
    ADD COLUMN IF NOT EXISTS road_access               VARCHAR,
    ADD COLUMN IF NOT EXISTS is_estate_unit            BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS estate_name               VARCHAR,
    ADD COLUMN IF NOT EXISTS construction_status       VARCHAR,
    ADD COLUMN IF NOT EXISTS condition                 VARCHAR,
    ADD COLUMN IF NOT EXISTS title_type                VARCHAR,
    ADD COLUMN IF NOT EXISTS title_file_no             VARCHAR,
    ADD COLUMN IF NOT EXISTS title_holder_name         VARCHAR,
    ADD COLUMN IF NOT EXISTS title_issued_date         DATE,
    ADD COLUMN IF NOT EXISTS title_issuing_authority   VARCHAR,
    ADD COLUMN IF NOT EXISTS cadastral_zone            VARCHAR,
    ADD COLUMN IF NOT EXISTS plot_number               VARCHAR,
    ADD COLUMN IF NOT EXISTS polygon_geojson           TEXT,
    ADD COLUMN IF NOT EXISTS latitude                  NUMERIC,
    ADD COLUMN IF NOT EXISTS longitude                 NUMERIC,
    ADD COLUMN IF NOT EXISTS built_up_area_sqm         NUMERIC,
    ADD COLUMN IF NOT EXISTS declared_plot_size_sqm    NUMERIC;

-- ── property_images (normalised image storage) ───────────────────────────────
-- Both listings and properties IDs are UUIDs. We don't add a hard FK because
-- this table is shared across the legacy and canonical tables; the producer
-- (POST /listings, POST /agency/listings) is responsible for referential
-- integrity.
CREATE TABLE IF NOT EXISTS property_images (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    listing_id  UUID NOT NULL,
    url         VARCHAR NOT NULL,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    is_cover    BOOLEAN NOT NULL DEFAULT FALSE,
    created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_property_images_listing_id ON property_images (listing_id);
CREATE INDEX IF NOT EXISTS idx_property_images_cover      ON property_images (listing_id) WHERE is_cover = TRUE;
