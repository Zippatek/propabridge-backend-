-- Migration 025: Convert appointments.id to VARCHAR so we can use named IDs (appt_xxxx)
-- Safe: drops and re-creates the PK constraint with a varchar column.
-- Only runs if column is still integer type.

DO $$
BEGIN
    -- Check if id column is integer (SERIAL); if so, convert it
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'appointments'
          AND column_name = 'id'
          AND data_type IN ('integer', 'bigint', 'smallint')
    ) THEN
        -- Drop the primary key constraint first
        ALTER TABLE appointments DROP CONSTRAINT IF EXISTS appointments_pkey;
        -- Change column type to VARCHAR
        ALTER TABLE appointments ALTER COLUMN id TYPE VARCHAR USING 'appt_legacy_' || id::text;
        -- Re-add primary key
        ALTER TABLE appointments ADD PRIMARY KEY (id);
    END IF;
END $$;
