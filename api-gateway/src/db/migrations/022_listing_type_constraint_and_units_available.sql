-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 022 — Fix listing_type check constraint + add units_available
-- ─────────────────────────────────────────────────────────────────────────────
--
-- 1. The existing `properties_listing_type_check` constraint only accepts a
--    limited set of values (e.g. 'sale','rent','shortlet') but the admin form
--    and agency wizard can emit additional values like 'for_sale','for_rent',
--    'off_plan','commercial','land','rental'. Drop and recreate with the full
--    set. Values are normalised (lowercase, underscore-separated).
--
-- 2. Add `units_available` (integer) to properties for multi-unit developments.
--
-- Idempotent — safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

-- 1. Drop the old constraint if it exists under either known name.
ALTER TABLE IF EXISTS properties
    DROP CONSTRAINT IF EXISTS properties_listing_type_check;

ALTER TABLE IF EXISTS properties
    DROP CONSTRAINT IF EXISTS listing_type_check;

-- Recreate with the comprehensive value set.
ALTER TABLE IF EXISTS properties
    ADD CONSTRAINT properties_listing_type_check
    CHECK (
        listing_type IS NULL OR listing_type IN (
            'sale',
            'rent',
            'shortlet',
            'for_sale',
            'for_rent',
            'off_plan',
            'commercial',
            'land',
            'rental',
            'lease'
        )
    );

-- 2. Add units_available column.
ALTER TABLE IF EXISTS properties
    ADD COLUMN IF NOT EXISTS units_available INTEGER;

-- Mirror on the legacy table if it still exists.
ALTER TABLE IF EXISTS listings_legacy_014
    ADD COLUMN IF NOT EXISTS units_available INTEGER;
