-- ── 062. Let an inspection actually be recorded as a no-show ─────────────────
--
-- PATCH /agency/inspections/:id has validated against
-- ['pending','confirmed','completed','cancelled','no_show'] since it was written,
-- but the CHECK constraint from schema.sql only ever permitted the first four.
-- Every attempt to record a no-show therefore raised a check violation and the
-- row kept its old status — silently, from the agency's point of view.
--
-- This matters beyond the bug: `inspection_no_show` is one of the outcome labels
-- in migration 061, and a no-show is one of the few cheap negative signals we can
-- observe (buyer went, property was not worth the trip / did not exist). Without
-- this constraint widened, that label has no possible data source.
--
-- Production on first deploy had at least one appointment whose status was
-- outside even the old allowed set (constraint add failed with "violated by
-- some row"). Those outliers are normalised to 'cancelled' before the new CHECK
-- is installed — never invented as a success state.

-- 1. Drop the old constraint so we can rewrite outliers if needed.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'appointments'::regclass
           AND conname = 'appointments_status_check'
    ) THEN
        ALTER TABLE appointments DROP CONSTRAINT appointments_status_check;
    END IF;
EXCEPTION
    WHEN undefined_table THEN
        RAISE NOTICE 'appointments table not present — skipping 062';
END $$;

-- 2. Normalise any status that would block the new CHECK. Unknown / empty /
--    legacy spellings become 'cancelled' — an ops-closed state, not a success.
UPDATE appointments
   SET status = 'cancelled'
 WHERE status IS NULL
    OR TRIM(status) = ''
    OR LOWER(TRIM(status)) NOT IN (
        'pending', 'confirmed', 'completed', 'cancelled', 'no_show'
    );

-- Also fold common casing / spelling variants onto the canonical values.
UPDATE appointments SET status = 'pending'   WHERE LOWER(TRIM(status)) = 'pending'   AND status <> 'pending';
UPDATE appointments SET status = 'confirmed' WHERE LOWER(TRIM(status)) = 'confirmed' AND status <> 'confirmed';
UPDATE appointments SET status = 'completed' WHERE LOWER(TRIM(status)) = 'completed' AND status <> 'completed';
UPDATE appointments SET status = 'cancelled' WHERE LOWER(TRIM(status)) IN ('cancelled', 'canceled') AND status <> 'cancelled';
UPDATE appointments SET status = 'no_show'   WHERE LOWER(TRIM(REPLACE(status, ' ', '_'))) IN ('no_show', 'noshow') AND status <> 'no_show';

-- 3. Install the widened CHECK.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'appointments'::regclass
           AND conname = 'appointments_status_check_v2'
    ) THEN
        ALTER TABLE appointments
            ADD CONSTRAINT appointments_status_check_v2
            CHECK (status IN ('pending', 'confirmed', 'completed', 'cancelled', 'no_show'));
    END IF;
EXCEPTION
    WHEN undefined_table THEN
        RAISE NOTICE 'appointments table not present — skipping 062';
END $$;
