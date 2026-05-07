-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 016 — property_images.listing_id → VARCHAR (loose ref to properties.id)
-- ─────────────────────────────────────────────────────────────────────────────
-- properties.id may be INTEGER or UUID depending on environment; storing the
-- textual id matches application usage (listing_id::text = properties.id::text)
-- and avoids invalid UUID casts. Existing PB-* values in properties.property_id
-- are not modified.
--
-- Idempotent.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
DECLARE
    col_type TEXT;
BEGIN
    SELECT data_type INTO col_type
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'property_images'
      AND column_name = 'listing_id';

    IF col_type IS NULL THEN
        RETURN;
    END IF;

    IF col_type = 'character varying' THEN
        RETURN;
    END IF;

    BEGIN
        EXECUTE 'ALTER TABLE property_images DROP CONSTRAINT IF EXISTS property_images_listing_id_fkey';
    EXCEPTION WHEN undefined_object THEN
        NULL;
    END;

    EXECUTE 'ALTER TABLE property_images
             ALTER COLUMN listing_id TYPE VARCHAR USING listing_id::text';
END $$;
