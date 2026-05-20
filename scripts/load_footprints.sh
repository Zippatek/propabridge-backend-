#!/usr/bin/env bash
# load_footprints.sh — Load Google Open Buildings GeoJSON into PostGIS.
#
# Usage:
#   bash scripts/load_footprints.sh [path/to/abuja_buildings.geojson]
#
# Requirements:
#   - ogr2ogr (part of GDAL: brew install gdal  OR  apt-get install gdal-bin)
#   - psql   (brew install libpq  OR  apt-get install postgresql-client)
#
# Environment variables (or set in .env):
#   DATABASE_URL  — postgres://user:pass@host:5432/dbname
#
# The script is idempotent: it truncates building_footprints_abuja before
# loading, so re-running on a new export always gives a clean state.

set -euo pipefail

GEOJSON="${1:-abuja_buildings.geojson}"

if [[ ! -f "$GEOJSON" ]]; then
    echo "Error: file not found: $GEOJSON"
    echo "Usage: bash scripts/load_footprints.sh path/to/abuja_buildings.geojson"
    exit 1
fi

# Load DATABASE_URL from .env if not already set.
if [[ -z "${DATABASE_URL:-}" ]]; then
    ENV_FILE="$(dirname "$0")/../api-gateway/.env"
    if [[ -f "$ENV_FILE" ]]; then
        # shellcheck disable=SC1090
        source <(grep -v '^#' "$ENV_FILE" | grep '=' | sed 's/^/export /')
    fi
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
    echo "Error: DATABASE_URL is not set."
    exit 1
fi

echo "[load] Ensuring migration 026 has run …"
psql "$DATABASE_URL" -c "
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE TABLE IF NOT EXISTS building_footprints_abuja (
    id              BIGSERIAL PRIMARY KEY,
    geom            GEOGRAPHY(POLYGON, 4326) NOT NULL,
    confidence      NUMERIC(4,3) NOT NULL DEFAULT 0.0,
    area_in_meters  NUMERIC,
    source_version  VARCHAR NOT NULL DEFAULT 'v3_2024',
    plus_code       VARCHAR
);
CREATE INDEX IF NOT EXISTS idx_bfa_geom ON building_footprints_abuja USING GIST (geom);
"

echo "[load] Truncating existing footprints …"
psql "$DATABASE_URL" -c "TRUNCATE building_footprints_abuja RESTART IDENTITY;"

echo "[load] Loading $GEOJSON via ogr2ogr …"
ogr2ogr \
    -f "PostgreSQL" \
    PG:"$(echo "$DATABASE_URL" | sed 's|postgres://||;s|postgresql://||')" \
    "$GEOJSON" \
    -nln building_footprints_abuja_tmp \
    -lco GEOMETRY_NAME=geom \
    -lco FID=id \
    -overwrite \
    -progress

# ogr2ogr creates its own table; we copy into our typed table and drop the temp.
echo "[load] Copying into building_footprints_abuja …"
psql "$DATABASE_URL" <<'SQL'
INSERT INTO building_footprints_abuja (geom, confidence, area_in_meters, plus_code)
SELECT
    ST_GeogFromWKB(ST_AsBinary(wkb_geometry)),
    COALESCE(confidence::numeric, 0),
    COALESCE(area_in_meters::numeric, NULL),
    plus_code
FROM building_footprints_abuja_tmp;

DROP TABLE IF EXISTS building_footprints_abuja_tmp;
ANALYZE building_footprints_abuja;
SQL

COUNT=$(psql "$DATABASE_URL" -t -c "SELECT COUNT(*) FROM building_footprints_abuja;")
echo "[load] Done. $COUNT rows loaded into building_footprints_abuja."
