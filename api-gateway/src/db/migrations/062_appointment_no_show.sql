-- ── 062. Let an inspection actually be recorded as a no-show ─────────────────
--
-- PATCH /agency/inspections/:id has validated against
-- ['pending','confirmed','completed','cancelled','no_show'] since it was written,
-- but the CHECK constraint from schema.sql only ever permitted the first four.
-- Every attempt to record a no-show therefore raised a check violation and the
-- row kept its old status — silently, from the agency's point of view.
--
-- This matters beyond the bug: `inspection_no_show` is one of the outcome labels
-- in migration 060, and a no-show is one of the few cheap negative signals we can
-- observe (buyer went, property was not worth the trip / did not exist). Without
-- this constraint widened, that label has no possible data source.
--
-- Additive and idempotent: widens an allowed-value list, rewrites no rows.

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'appointments'::regclass
           AND conname = 'appointments_status_check'
    ) THEN
        ALTER TABLE appointments DROP CONSTRAINT appointments_status_check;
    END IF;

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
        RAISE NOTICE 'appointments table not present — skipping 061';
END $$;
