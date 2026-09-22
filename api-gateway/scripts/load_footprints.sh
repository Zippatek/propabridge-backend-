#!/usr/bin/env bash
#
# Load a Google Open Buildings v3 (FCT) GeoJSON export into the
# building_footprints_abuja PostGIS table queried by
# GET /listings/:id/footprint-check.
#
# One-time (refreshable) pipeline step 2 of 2. Step 1 is
# export_open_buildings.py, which produces the GeoJSON this consumes.
#
# Prerequisites:
#   - gdal (ogr2ogr) and postgresql-client (psql) installed.
#       macOS:  brew install gdal libpq
#       Debian: apt-get install gdal-bin postgresql-client
#   - Migration 030_building_footprints.sql already applied (creates the table
#     + GiST index). This script only inserts rows; it does not create schema.
#   - DB connection from the same env vars the Node app uses. Source them from
#     the api-gateway .env (DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME).
#
# Usage:
#   bash scripts/load_footprints.sh path/to/open_buildings_fct.geojson [source_version]
#
# Idempotency: each run replaces all rows from the same source_version, so
# re-running with a newer export refreshes cleanly without duplicating.

set -euo pipefail

GEOJSON="${1:?Usage: load_footprints.sh <geojson> [source_version]}"
SOURCE_VERSION="${2:-v3_2024}"

if [[ ! -f "$GEOJSON" ]]; then
  echo "File not found: $GEOJSON" >&2
  exit 1
fi

# Load DB_* from .env if present (does not override an already-set env).
ENV_FILE="$(dirname "$0")/../.env"
if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

: "${DB_HOST:?DB_HOST not set}"
: "${DB_USER:?DB_USER not set}"
: "${DB_NAME:?DB_NAME not set}"
DB_PORT="${DB_PORT:-5432}"

export PGPASSWORD="${DB_PASSWORD:-}"
PG_CONN="host=$DB_HOST port=$DB_PORT user=$DB_USER dbname=$DB_NAME"
PSQL=(psql "$PG_CONN" -v ON_ERROR_STOP=1 -q)

STAGING="_ob_staging"

echo "==> Loading $GEOJSON into staging table $STAGING ..."
# ogr2ogr streams the GeoJSON into a fresh staging table. -overwrite drops any
# prior staging table; geometry lands in column `wkb_geometry` as 4326 geometry.
ogr2ogr \
  -f PostgreSQL \
  "PG:$PG_CONN" \
  "$GEOJSON" \
  -nln "$STAGING" \
  -overwrite \
  -lco GEOMETRY_NAME=wkb_geometry \
  -lco FID=fid \
  -nlt PROMOTE_TO_MULTI \
  -t_srs EPSG:4326

echo "==> Copying confidence >= 0.7 polygons into building_footprints_abuja (source_version=$SOURCE_VERSION) ..."
"${PSQL[@]}" <<SQL
BEGIN;

-- Refresh: clear any rows from a previous load of this same version.
DELETE FROM building_footprints_abuja WHERE source_version = '${SOURCE_VERSION}';

-- ogr2ogr promotes Polygon -> MultiPolygon; the target column is POLYGON, so
-- explode multipolygons back to their constituent polygons via ST_Dump.
INSERT INTO building_footprints_abuja (geom, confidence, area_in_meters, source_version, plus_code)
SELECT
  (ST_Dump(wkb_geometry)).geom::geography,
  COALESCE(confidence, 0.0),
  area_in_meters,
  '${SOURCE_VERSION}',
  full_plus_code
FROM ${STAGING}
WHERE COALESCE(confidence, 0.0) >= 0.7;

DROP TABLE IF EXISTS ${STAGING};

COMMIT;
SQL

echo "==> Done. Row count:"
"${PSQL[@]}" -c "SELECT COUNT(*) AS footprints, source_version FROM building_footprints_abuja GROUP BY source_version;"

echo
echo "Optional: build a Mapbox vector tileset for client overlay:"
echo "  tippecanoe -o footprints_fct.mbtiles -zg --drop-densest-as-needed -l footprints $GEOJSON"
