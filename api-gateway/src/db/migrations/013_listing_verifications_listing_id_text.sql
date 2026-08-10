-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 013 — listing_verifications.listing_id → VARCHAR
-- ─────────────────────────────────────────────────────────────────────────────
-- Why: properties.id is INTEGER in this deployment, but
-- listing_verifications.listing_id was declared UUID (migration 002, written
-- against a hypothetical UUID listings table). Inserting an integer id into
-- a UUID column raises 22P02 (invalid input syntax for type uuid), which
-- silently rolled back every POST /agency/listings — the agency portal saw
-- a "success" (because the dashboard proxy fell back to mock data on 500),
-- but no row was ever written and the admin verification queue stayed empty.
--
-- Fix: relax the column to VARCHAR so it can hold either an integer id or a
-- UUID string. The /admin/verifications JOIN already casts both sides to
-- text (see 7d41d8c) so this is consistent with how the column is read.
-- Idempotent.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
DECLARE
    col_type TEXT;
BEGIN
    SELECT data_type INTO col_type
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'listing_verifications'
      AND column_name = 'listing_id';

    IF col_type IS NOT NULL AND col_type <> 'character varying' THEN
        -- Drop the FK if any (migration 002 only adds it when a 'listings' table
        -- exists; in this deployment the listings table is `properties` and no
        -- FK was ever added, but be defensive).
        BEGIN
            EXECUTE 'ALTER TABLE listing_verifications DROP CONSTRAINT listing_verifications_listing_id_fkey';
        EXCEPTION WHEN undefined_object THEN NULL;
        END;

        EXECUTE 'ALTER TABLE listing_verifications
                 ALTER COLUMN listing_id TYPE VARCHAR USING listing_id::text';
    END IF;
END $$;
