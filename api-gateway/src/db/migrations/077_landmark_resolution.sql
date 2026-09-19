-- ── 077. Landmark-relative resolution + Google coordinate expiry ────────────
--
-- Two things ship together because they are two halves of the same problem:
-- we were treating a district centroid as a property pin, and we were storing
-- that Google-derived centroid forever.
--
-- PART A — landmark resolution
--
--   district_boundaries          hard polygon per district. Every candidate
--                                building must fall inside one. Loaded from
--    10|                                Overture divisions and GRID3 Nigeria
--                                Settlement Extents v4.1.
--   overture_buildings           conflated footprints (OSM + Microsoft +
--                                Google Open Buildings) carrying GERS stable
--                                IDs, for FCT / Kaduna / Niger to start.
--   open_buildings_s2_thresholds Google's published per-S2-cell confidence
--                                threshold for 90% precision. The per-building
--                                score is an uncalibrated ranking, not a
--                                probability, so a blanket cutoff would mean
--                                different things in different cells.
--    20|   properties.pin_precision_tier  how tight the pin is, alongside the
--                                existing pin_source, which says where it came
--                                from. Different questions.
--
-- LICENSING. Overture / Microsoft / OSM / GRID3 are ODbL. This store is
-- INTERNAL. Publishing a report that cites a footprint area is produced work
-- and is fine; republishing the conflated database would trigger share-alike.
-- Google Open Buildings is CC BY 4.0. Attribution is rendered wherever the
-- data is shown.
--
--    30| PART B — Google coordinate expiry
--
--   Google Maps Platform Service Specific Terms §6.3.1 allows caching a
--   coordinate for at most 30 consecutive days. place_id and pano_id are
--   explicitly exempt and may be kept permanently. So we record when a Google
--   coordinate was fetched and keep the identifiers forever.
--
--   Deliberately NOT backfilled onto existing rows. A pin whose origin we
--   cannot attribute is left alone rather than guessed at and deleted, so no
--   live listing — including the Durumi pin — loses its coordinate to this
--    40|   migration. Our own capture_gps / field_gps / ops_verified / manual pins
--   are our observations and are outside the policy entirely.
--
-- Additive and idempotent. Never clears an existing coordinate.

CREATE EXTENSION IF NOT EXISTS postgis;


-- ── A1. District boundaries ─────────────────────────────────────────────────

    50|CREATE TABLE IF NOT EXISTS district_boundaries (
    id              BIGSERIAL PRIMARY KEY,
    name            TEXT NOT NULL,
    -- Lowercased, punctuation stripped, "District"/"LGA" removed. The lookup key.
    name_normalized TEXT NOT NULL,
    state           TEXT,
    lga             TEXT,
    -- 'overture_divisions' | 'grid3_settlement_extents' | 'osm'
    source          TEXT NOT NULL,
    -- Stable upstream id (Overture GERS id, GRID3 feature id) for refreshes.
    source_id       TEXT,
    60|    geom            GEOMETRY(MULTIPOLYGON, 4326) NOT NULL,
    loaded_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_district_boundaries_geom
    ON district_boundaries USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_district_boundaries_name
    ON district_boundaries (name_normalized);
CREATE UNIQUE INDEX IF NOT EXISTS idx_district_boundaries_source_id
    ON district_boundaries (source, source_id) WHERE source_id IS NOT NULL;
    70|
COMMENT ON TABLE district_boundaries IS
    'Hard district polygons. Every candidate building must fall inside one — this is what removes the wrong-city class of error. ODbL sources; internal use only.';


-- ── A2. Overture buildings ──────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS overture_buildings (
    id           BIGSERIAL PRIMARY KEY,
    -- Overture GERS stable id, so a footprint keeps its identity across releases.
    80|    gers_id      TEXT,
    -- Contributing datasets: osm | microsoft | google_open_buildings | ...
    sources      TEXT[] NOT NULL DEFAULT ARRAY['overture']::TEXT[],
    -- Open Buildings score where the footprint is ML-derived. Uncalibrated:
    -- compare it only against that cell's published threshold, never a constant.
    confidence   NUMERIC(4,3),
    name         TEXT,
    class        TEXT,
    num_floors   INTEGER,
    height_m     NUMERIC,
    90|    geom         GEOMETRY(POLYGON, 4326) NOT NULL,
    release      TEXT,
    loaded_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_overture_buildings_geom
    ON overture_buildings USING GIST (geom);
CREATE UNIQUE INDEX IF NOT EXISTS idx_overture_buildings_gers
    ON overture_buildings (gers_id) WHERE gers_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_overture_buildings_sources
   100|    ON overture_buildings USING GIN (sources);

COMMENT ON TABLE overture_buildings IS
    'Conflated building footprints (OSM + Microsoft + Google Open Buildings) with GERS stable ids. ODbL / CC BY 4.0; internal store, attribution rendered where shown. A MISSING footprint is incomplete data, never evidence against a property or a seller.';


-- ── A3. Open Buildings per-S2-cell precision thresholds ─────────────────────

CREATE TABLE IF NOT EXISTS open_buildings_s2_thresholds (
    s2_token   TEXT PRIMARY KEY,
   110|    s2_level   INTEGER NOT NULL DEFAULT 4,
    -- Confidence at which this cell reaches 90% precision, per Google.
    threshold  NUMERIC(4,3) NOT NULL,
    release    TEXT,
    loaded_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE open_buildings_s2_thresholds IS
    'Google Open Buildings per-S2-cell confidence threshold for 90% precision. The per-building confidence is an uncalibrated ranking, so a blanket 0.65 cutoff is a false precision; this table is what makes the filter mean something.';


   120|-- ── A4. Pin precision tier on properties ────────────────────────────────────
--
-- Sits ALONGSIDE pin_source. pin_source says where a coordinate came from;
-- pin_precision_tier says how tight it is. An ops-verified pin on a gate is a
-- strong source at street precision.
--
-- rooftop requires capture_gps / field_gps / ops_verified / manual provenance.
-- Text alone can never reach it, however cleanly an advert parses.

ALTER TABLE IF EXISTS properties
   130|    ADD COLUMN IF NOT EXISTS pin_precision_tier   VARCHAR,
    ADD COLUMN IF NOT EXISTS pin_precision_reason TEXT,
    ADD COLUMN IF NOT EXISTS pin_anchor_place_id  TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'properties_pin_precision_tier_check'
    ) THEN
        ALTER TABLE properties
   140|            ADD CONSTRAINT properties_pin_precision_tier_check
            CHECK (pin_precision_tier IS NULL OR pin_precision_tier IN (
                'rooftop', 'street', 'block', 'district', 'unresolved'
            ));
    END IF;
END $$;

COMMENT ON COLUMN properties.pin_precision_tier IS
    'How tight the pin is: rooftop(~15m) | street(~40m) | block(~150m) | district(area only) | unresolved. Gates what the report may claim. rooftop needs observed provenance; text can never reach it.';


   150|-- ── A5. open_data becomes a recognised pin source ───────────────────────────
--
-- A footprint centroid from Overture / OSM / Open Buildings. Derived rather
-- than observed, so it ranks below anything a human or a device established,
-- but above a geocode of an address string — and unlike a Google coordinate
-- it is ours to keep indefinitely.

DO $$
BEGIN
    IF EXISTS (
   160|        SELECT 1 FROM pg_constraint WHERE conname = 'properties_pin_source_check'
    ) THEN
        ALTER TABLE properties DROP CONSTRAINT properties_pin_source_check;
    END IF;
    ALTER TABLE properties
        ADD CONSTRAINT properties_pin_source_check
        CHECK (pin_source IS NULL OR pin_source IN (
            'capture_gps', 'field_gps', 'manual', 'ops_verified',
            'shared_location', 'open_data', 'geocode', 'import', 'unknown'
        ));
   170|END $$;


-- ── B. Google coordinate expiry (Maps Platform terms §6.3.1) ────────────────

ALTER TABLE IF EXISTS properties
    -- When a Google-derived coordinate was fetched. NULL means either the pin
    -- is ours, or its origin is unattributable — in both cases the sweeper
    -- leaves it alone. Only a timestamped Google coordinate ever expires.
    ADD COLUMN IF NOT EXISTS pin_google_fetched_at TIMESTAMPTZ,
   180|    -- Exempt under §6.3.1 and storable permanently. Keeping the identifier is
    -- what lets us re-fetch the perishable coordinate instead of hoarding it.
    ADD COLUMN IF NOT EXISTS google_place_id       TEXT,
    ADD COLUMN IF NOT EXISTS google_pano_id        TEXT;

COMMENT ON COLUMN properties.pin_google_fetched_at IS
    'When a Google-derived lat/lng was fetched. Google Maps Platform Service Specific Terms 6.3.1 permits caching for at most 30 consecutive days. NULL = not attributable to Google; left untouched by the expiry sweep.';
COMMENT ON COLUMN properties.google_place_id IS
    'Google place_id. Explicitly exempt from the 30-day caching limit and stored permanently, so the perishable coordinate can be re-fetched rather than retained.';
COMMENT ON COLUMN properties.google_pano_id IS
   190|    'Google Street View pano_id. Exempt from the 30-day caching limit and stored permanently.';

-- Drives the expiry sweep. Partial, so it only indexes rows in scope.
CREATE INDEX IF NOT EXISTS idx_properties_google_pin_expiry
    ON properties (pin_google_fetched_at)
    WHERE pin_google_fetched_at IS NOT NULL;
