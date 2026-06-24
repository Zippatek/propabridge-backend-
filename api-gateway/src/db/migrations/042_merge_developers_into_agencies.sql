-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 042 — Merge developers into agencies; drop the developer entity
-- ─────────────────────────────────────────────────────────────────────────────
-- "agency" is the single source of truth for property ownership. Developers are
-- redundant, so their data is folded into agencies and the developer entity is
-- removed. Fully idempotent + guarded so it is safe to re-run (the boot
-- safeguard ensureDeveloperConsolidation() runs the same steps every startup to
-- survive drift where the tracked migration loop aborts on an earlier failure).
-- ─────────────────────────────────────────────────────────────────────────────

-- 1. Relax agencies so a name-only "unclaimed" agency can exist until invited.
ALTER TABLE agencies ALTER COLUMN email DROP NOT NULL;
ALTER TABLE agencies ALTER COLUMN password_hash DROP NOT NULL;

-- 2. Allow the lifecycle statuses the app already uses, plus 'unclaimed'.
ALTER TABLE agencies DROP CONSTRAINT IF EXISTS agencies_status_check;
ALTER TABLE agencies ADD CONSTRAINT agencies_status_check
    CHECK (status IN ('active', 'paused', 'suspended', 'invited', 'unclaimed'));

-- 3. Merge: create an unclaimed agency for every developer name still owning a
--    property without an agency, then link those properties. Agency wins where
--    both exist. Guarded so it no-ops once the developers table is gone.
DO $$
BEGIN
    IF to_regclass('public.developers') IS NOT NULL THEN
        INSERT INTO agencies (name, status)
        SELECT DISTINCT d.name, 'unclaimed'
        FROM developers d
        JOIN properties p ON p.developer_id = d.id AND p.agency_id IS NULL
        WHERE COALESCE(TRIM(d.name), '') <> ''
          AND NOT EXISTS (
              SELECT 1 FROM agencies a WHERE LOWER(a.name) = LOWER(d.name)
          );

        UPDATE properties p
        SET agency_id = a.id
        FROM developers d
        JOIN agencies a ON LOWER(a.name) = LOWER(d.name)
        WHERE p.developer_id = d.id AND p.agency_id IS NULL;
    END IF;
END $$;

-- 4. Drop the developer entity.
ALTER TABLE properties DROP COLUMN IF EXISTS developer_id;
DROP TABLE IF EXISTS developers;
