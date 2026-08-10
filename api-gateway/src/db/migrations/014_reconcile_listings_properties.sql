-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 014 — Reconcile `listings` and `properties`
-- ─────────────────────────────────────────────────────────────────────────────
-- Both tables exist on prod. `properties` is canonical (every read/write path
-- already uses it except a handful of admin/listings endpoints that this
-- migration's accompanying code change moves to `properties` too). The
-- legacy `listings` table still holds historical agency-portal submissions
-- that never made it into `properties` because POST /agency/listings was
-- switched to write to `properties` without a backfill.
--
-- This migration:
--   1. Backfills any legacy `listings` rows into `properties` (idempotent
--      via a unique index on details->>'legacy_listing_id').
--   2. Renames the legacy table to `listings_legacy_014` (preserves data
--      per the "don't drop tables" constraint).
--   3. Creates a read-only VIEW `listings` over `properties` so any external
--      caller still issuing `SELECT … FROM listings` keeps working.
--
-- All steps are idempotent and guarded — safe to re-run, safe on fresh DBs
-- that never had a `listings` table.
-- ─────────────────────────────────────────────────────────────────────────────

-- Ensure properties has the columns we use for the dedupe key.
ALTER TABLE IF EXISTS properties
    ADD COLUMN IF NOT EXISTS details JSONB DEFAULT '{}'::jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS idx_properties_legacy_listing_id
    ON properties ((details->>'legacy_listing_id'))
    WHERE details ? 'legacy_listing_id';

DO $mig$
DECLARE
    has_listings BOOLEAN;
    has_view     BOOLEAN;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'listings' AND table_type = 'BASE TABLE'
    ) INTO has_listings;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.views
        WHERE table_schema = 'public' AND table_name = 'listings'
    ) INTO has_view;

    IF has_listings THEN
        -- 1. Backfill: insert legacy listings rows into properties whose
        --    legacy_listing_id is not already present. Only columns known to
        --    exist on both tables are copied; unknown extras are ignored.
        EXECUTE $sql$
            INSERT INTO properties (
                title, slug, property_id, status, price, location, neighbourhood, city,
                bedrooms, bathrooms, size_sqm, plot_sqm, parking, floors, year_built,
                finishing, transaction_type, property_type, listing_type,
                description, images, amenities,
                agency_id, owner_id, verified, featured,
                cover_image_url, previous_price, verification_status,
                address, neighborhood, intent, currency, payment_plan,
                sort_order, deleted_at,
                views, favorites,
                details,
                created_at, updated_at
            )
            SELECT
                l.title, l.slug, l.property_id, l.status, l.price, l.location, l.neighbourhood, l.city,
                l.bedrooms, l.bathrooms, l.size_sqm, l.plot_sqm, l.parking, l.floors, l.year_built,
                l.finishing, l.transaction_type, l.property_type, l.listing_type,
                l.description, l.images, l.amenities,
                l.agency_id, l.owner_id, l.verified, l.featured,
                l.cover_image_url, l.previous_price, l.verification_status,
                l.address, l.neighborhood, l.intent, l.currency, l.payment_plan,
                COALESCE(l.sort_order, 0), l.deleted_at,
                COALESCE(l.views, 0), COALESCE(l.favorites, 0),
                jsonb_build_object('legacy_listing_id', l.id::text),
                l.created_at, COALESCE(l.updated_at, NOW())
            FROM listings l
            WHERE NOT EXISTS (
                SELECT 1 FROM properties p
                WHERE p.details->>'legacy_listing_id' = l.id::text
            )
        $sql$;

        -- 2. Rename the legacy table out of the way.
        EXECUTE 'ALTER TABLE listings RENAME TO listings_legacy_014';
    END IF;

    -- 3. (Re)create the compatibility view. Drops view if present, no-op if
    --    a base table named `listings` somehow still exists (caught above).
    IF has_view THEN
        EXECUTE 'DROP VIEW listings';
    END IF;

    EXECUTE $sql$
        CREATE VIEW listings AS
        SELECT
            id::text                AS id,
            title,
            slug,
            property_id,
            status,
            price,
            previous_price,
            location,
            neighbourhood,
            neighborhood,
            address,
            city,
            bedrooms,
            bathrooms,
            size_sqm,
            plot_sqm,
            year_built,
            finishing,
            transaction_type,
            property_type,
            listing_type,
            description,
            images,
            amenities,
            cover_image_url,
            agency_id,
            owner_id,
            verified,
            featured,
            verification_status,
            views,
            favorites,
            sort_order,
            deleted_at,
            created_at,
            updated_at
        FROM properties
    $sql$;
END
$mig$;
