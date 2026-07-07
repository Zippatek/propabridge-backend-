-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 039 — Normalize listing_verifications.listing_id to PB-string
-- ─────────────────────────────────────────────────────────────────────────────
-- Root cause:
--   The agency submission path (agency.js POST /listings) stored listing_id
--   as String(properties.id) — the integer serial, e.g. '42'.
--   The buyer-facing /api/documents route filters by appointment.property_id,
--   which stores the PB-prefixed string (e.g. 'PB-ABJ-1001').
--   The JOIN was silently returning zero documents for all buyers.
--
-- Fix:
--   Update every listing_verifications row whose listing_id is currently an
--   integer-string (matches properties.id::text) to the canonical property_id
--   string (matches properties.property_id — the PB-xxx identifier).
--   Rows already holding a PB-string are left unchanged.
--
-- Safety:
--   • Wrapped in a transaction — all-or-nothing.
--   • UPDATE only touches rows where a matching properties row exists.
--   • Rows with no matching property (orphans) are left unchanged — they
--     cannot be re-keyed without knowing the correct property_id.
--   • Idempotent: rows already on PB-string will not match the
--     WHERE clause (p.id::text = lv.listing_id but p.property_id != lv.listing_id).
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

-- De-duplicate: delete integer-keyed verifications if a PB-keyed verification already exists for that property
DELETE FROM listing_verifications lv
WHERE lv.listing_id IN (
    SELECT p.id::text
    FROM properties p
    JOIN listing_verifications lv2 ON lv2.listing_id = p.property_id
    WHERE p.id::text = lv.listing_id::text
);

UPDATE listing_verifications lv
SET    listing_id = p.property_id,
       updated_at = NOW()
FROM   properties p
WHERE  p.id::text = lv.listing_id::text        -- row stored the integer id
  AND  p.property_id IS NOT NULL               -- property has a PB-string
  AND  p.property_id <> ''
  AND  lv.listing_id <> p.property_id;        -- not already correct


-- Verify: show remaining rows that still use an integer-string key (should be 0)
DO $$
DECLARE
    bad_count INTEGER;
BEGIN
    SELECT COUNT(*) INTO bad_count
    FROM   listing_verifications lv
    JOIN   properties p ON p.id::text = lv.listing_id::text
    WHERE  lv.listing_id NOT LIKE 'PB-%';

    IF bad_count > 0 THEN
        RAISE WARNING '039: % listing_verifications row(s) still use integer listing_id. These may be orphaned (no matching property_id).', bad_count;
    ELSE
        RAISE NOTICE '039: All listing_verifications rows now use PB-string listing_id. Migration complete.';
    END IF;
END $$;

COMMIT;
