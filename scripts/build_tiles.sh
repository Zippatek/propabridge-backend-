#!/usr/bin/env bash
# build_tiles.sh — Convert Open Buildings GeoJSON to Mapbox vector tiles (.mbtiles).
#
# Usage:
#   bash scripts/build_tiles.sh [path/to/abuja_buildings.geojson] [output.mbtiles]
#
# Requirements:
#   tippecanoe (brew install tippecanoe  OR  build from source on Linux)
#
# The resulting .mbtiles file can be:
#   - Hosted on a Mapbox-compatible tile server (mb-util + nginx, or Mapbox Uploads API)
#   - Served directly via the @mapbox/tilebelt / @mapbox/mbtiles packages
#   - Uploaded to Mapbox Studio as a custom tileset

set -euo pipefail

GEOJSON="${1:-abuja_buildings.geojson}"
OUTPUT="${2:-abuja_buildings.mbtiles}"

if [[ ! -f "$GEOJSON" ]]; then
    echo "Error: file not found: $GEOJSON"
    exit 1
fi

if ! command -v tippecanoe &>/dev/null; then
    echo "Error: tippecanoe not installed."
    echo "  macOS:  brew install tippecanoe"
    echo "  Linux:  https://github.com/felt/tippecanoe#installation"
    exit 1
fi

echo "[tiles] Building $OUTPUT from $GEOJSON …"
tippecanoe \
    --output="$OUTPUT" \
    --layer=buildings \
    --minimum-zoom=12 \
    --maximum-zoom=18 \
    --drop-densest-as-needed \
    --extend-zooms-if-still-dropping \
    --force \
    "$GEOJSON"

echo "[tiles] Done: $OUTPUT"
echo ""
echo "To serve locally for testing:"
echo "  npx mbview $OUTPUT"
echo ""
echo "To upload to Mapbox Uploads API:"
echo "  mapbox upload <username>.abuja-buildings $OUTPUT"
