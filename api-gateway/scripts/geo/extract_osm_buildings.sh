#!/usr/bin/env bash
#
# Extract building polygons from the Geofabrik Nigeria .osm.pbf into GeoJSONL
# clipped to the Propabridge AOI, then optionally load PostGIS.
#
# Preferred tool: osmium (brew install osmium-tool). Fallback message if missing.
#
# Usage:
#   bash scripts/geo/extract_osm_buildings.sh
#   bash scripts/geo/extract_osm_buildings.sh --load
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
DATA="${GEO_DATA_DIR:-$ROOT/data/geo}"
PBF="${1:-$DATA/osm/nigeria-latest.osm.pbf}"
OUT_DIR="$DATA/osm"
AOI_PBF="$OUT_DIR/nigeria_aoi.osm.pbf"
BUILDINGS_PBF="$OUT_DIR/nigeria_aoi_buildings.osm.pbf"
GEOJSONL="$OUT_DIR/buildings_aoi.geojsonl"
SOURCE_VERSION="osm_geofabrik_$(date -u +%Y%m)"
LOAD=0

for arg in "$@"; do
  case "$arg" in
    --load) LOAD=1 ;;
  esac
done

if [[ ! -f "$PBF" ]]; then
  echo "Missing $PBF — run download_priority_sources.sh first" >&2
  exit 1
fi

if ! command -v osmium >/dev/null 2>&1; then
  cat >&2 <<'EOF'
osmium not found.

One-click leftover for founder / eng:
  brew install osmium-tool
  # then re-run:
  bash api-gateway/scripts/geo/extract_osm_buildings.sh --load

Until then the full Nigeria extract is usable offline:
  data/geo/osm/nigeria-latest.osm.pbf
  (or gs://propabridge-listings-us/geo/osm/ after --upload-gcs)

Public Overpass remains the live fallback in services/overpass.js.
EOF
  exit 2
fi

mkdir -p "$OUT_DIR"

# AOI: west south east north  →  osmium bbox is left,bottom,right,top
echo "==> Clipping PBF to AOI"
osmium extract --bbox 6.40,8.80,7.70,10.70 -o "$AOI_PBF" --overwrite "$PBF"

echo "==> Filtering building=* ways/relations"
osmium tags-filter -o "$BUILDINGS_PBF" --overwrite "$AOI_PBF" w/building r/building

echo "==> Export GeoJSONSeq"
osmium export -f geojsonseq -o "$GEOJSONL" --overwrite "$BUILDINGS_PBF"
echo "  lines: $(wc -l < "$GEOJSONL" | tr -d ' ')"

if [[ "$LOAD" -eq 1 ]]; then
  echo "==> Loading into PostGIS as $SOURCE_VERSION"
  python3 "$SCRIPT_DIR/load_overture_footprints.py" \
    --geojsonl "$GEOJSONL" \
    --source-version "$SOURCE_VERSION" \
    --db-host 127.0.0.1 \
    --db-port 5434
fi

echo "==> Done"
echo "  PBF AOI: $AOI_PBF"
echo "  buildings: $BUILDINGS_PBF"
echo "  geojsonl: $GEOJSONL"
