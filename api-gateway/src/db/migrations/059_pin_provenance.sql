-- ── 059. Pin provenance + backfill lat/lng from location_intel->'pin' ────────
--
-- Why: locationIntel.persistLocationIntel wrote only the location_intel JSONB
-- column, but every geospatial consumer (runOpenBuildingsCheck,
-- runSatelliteVisionCheck) reads properties.latitude / properties.longitude.
-- Result in production on 3 Aug 2026: 62 of 63 live listings carried a usable
-- pin inside location_intel->'pin' while 58 of them had NULL lat/lng columns,
-- so every spatial check skipped and every scored live listing sat at the 75
-- provisional cap.
--
-- pin_source records HOW we know the coordinate so an address-derived pin is
-- never weighted like an observed one:
--
--   capture_gps  device GPS from an L2 authenticated capture shot
--   field_gps    GPS recorded by a Looker / surveyor on a field job
--   manual       a human (ops) placed or corrected the pin  — strongest, never
--                overwritten automatically
--   ops_verified a human confirmed a machine-derived pin
--   geocode      derived from the address string by the Geocoding API
--   import       carried in from a bulk import of unknown method
--   unknown      the coordinate predates this column; provenance unrecorded
--
-- Additive and idempotent. Never clears an existing coordinate.

ALTER TABLE IF EXISTS properties
    ADD COLUMN IF NOT EXISTS pin_source      VARCHAR,
    ADD COLUMN IF NOT EXISTS pin_accuracy_m  NUMERIC,
    ADD COLUMN IF NOT EXISTS pin_observed_at TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'properties_pin_source_check'
    ) THEN
        ALTER TABLE properties
            ADD CONSTRAINT properties_pin_source_check
            CHECK (pin_source IS NULL OR pin_source IN (
                'capture_gps', 'field_gps', 'manual', 'ops_verified',
                'geocode', 'import', 'unknown'
            ));
    END IF;
END $$;

COMMENT ON COLUMN properties.pin_source IS
    'Provenance of latitude/longitude: capture_gps|field_gps|manual|ops_verified|geocode|import|unknown. Absence of a strong source is a ceiling on our claim, not an accusation against the seller.';
COMMENT ON COLUMN properties.pin_accuracy_m IS
    'Reported accuracy radius in metres when the source provides one (device GPS). NULL when unknown.';
COMMENT ON COLUMN properties.pin_observed_at IS
    'When the coordinate was observed / derived. Every spatial statement carries its observation date.';

-- 1. Existing coordinates keep their value; we only record that we do not know
--    where they came from. Never claim they were observed.
UPDATE properties
   SET pin_source = 'unknown'
 WHERE pin_source IS NULL
   AND latitude IS NOT NULL
   AND longitude IS NOT NULL;

-- 2. Backfill the columns from the geocoded pin for rows that have no
--    coordinate at all. Guarded by a Nigeria bounding box so a bad geocode can
--    never plant a pin on another continent, and stamped pin_source='geocode'
--    so the score can never treat it as an observed coordinate.
UPDATE properties p
   SET latitude        = (p.location_intel -> 'pin' ->> 'lat')::numeric,
       longitude       = (p.location_intel -> 'pin' ->> 'lng')::numeric,
       pin_source      = 'geocode',
       pin_observed_at = CASE
                             WHEN (p.location_intel ->> 'updated_at') ~ '^\d{4}-'
                             THEN (p.location_intel ->> 'updated_at')::timestamptz
                             ELSE NOW()
                         END,
       updated_at      = NOW()
 WHERE p.deleted_at IS NULL
   AND (p.latitude IS NULL OR p.longitude IS NULL)
   AND (p.location_intel -> 'pin' ->> 'lat') ~ '^-?\d+(\.\d+)?$'
   AND (p.location_intel -> 'pin' ->> 'lng') ~ '^-?\d+(\.\d+)?$'
   AND (p.location_intel -> 'pin' ->> 'lat')::numeric BETWEEN 4 AND 14
   AND (p.location_intel -> 'pin' ->> 'lng')::numeric BETWEEN 2.5 AND 15;

CREATE INDEX IF NOT EXISTS idx_properties_pin_source
    ON properties (pin_source) WHERE pin_source IS NOT NULL;

-- Coverage KPI support: cheap partial index for "live listings with usable
-- coordinates", the number the pin backfill is measured against.
CREATE INDEX IF NOT EXISTS idx_properties_has_pin
    ON properties (verification_status)
    WHERE deleted_at IS NULL AND latitude IS NOT NULL AND longitude IS NOT NULL;
