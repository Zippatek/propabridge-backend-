#!/usr/bin/env bash
#
# Sentinel-2 bare-vs-built helper for land / off-plan listings.
#
# Fully automated path when Earth Engine ADC / ee auth already exists on this
# machine. Otherwise prints the single founder click required.
#
# Usage:
#   bash scripts/geo/fetch_sentinel_chips.sh --lat 9.07 --lng 7.49 --out-dir ./chips
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LAT=""
LNG=""
OUT_DIR=""
LISTING_ID="manual"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --lat) LAT="$2"; shift 2 ;;
    --lng) LNG="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --listing-id) LISTING_ID="$2"; shift 2 ;;
    *) echo "Unknown: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$LAT" || -z "$LNG" ]]; then
  echo "Usage: $0 --lat <lat> --lng <lng> [--out-dir DIR] [--listing-id ID]" >&2
  exit 1
fi

ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
OUT_DIR="${OUT_DIR:-$ROOT/data/geo/sentinel/$LISTING_ID}"
mkdir -p "$OUT_DIR"

# Prefer Earth Engine if authenticated (no new founder account).
python3 - <<PY || {
  cat >&2 <<'EOF'

Sentinel-2 auto path unavailable (earthengine not authenticated / not installed).

ONE FOUNDER CLICK leftover (pick one):

  A) Earth Engine (recommended if GCP project already has EE API):
       pip install earthengine-api
       earthengine authenticate
       # then re-run this script

  B) Copernicus Browser manual export (no API key if using browser login):
       https://browser.dataspace.copernicus.eu/
       Search pin, export two Sentinel-2 L2A true-color / NDVI chips
       (dry-season baseline vs latest cloud-free), drop PNGs into:
         data/geo/sentinel/<listing_id>/{t0,t1}.png
       Then ops attaches paths on listing_verifications / verification_findings.

Do NOT invent CDSE / GEE accounts beyond existing Propabridge GCP.
EOF
  exit 2
}

import json, sys
from pathlib import Path
out = Path("$OUT_DIR")
lat, lng = float("$LAT"), float("$LNG")
try:
    import ee
except ImportError:
    sys.exit(1)
try:
    ee.Initialize()
except Exception:
    sys.exit(1)

point = ee.Geometry.Point([lng, lat])
region = point.buffer(150).bounds()

def best_scene(start, end):
    col = (ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
           .filterBounds(point)
           .filterDate(start, end)
           .filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', 30))
           .sort('CLOUDY_PIXEL_PERCENTAGE'))
    return ee.Image(col.first())

t0 = best_scene('2022-11-01', '2023-03-01')
t1 = best_scene('2025-11-01', '2026-03-01')

def ndvi(img):
    return img.normalizedDifference(['B8', 'B4']).rename('ndvi')

def built_proxy(img):
    # Simple NDBI-ish: (SWIR - NIR) / (SWIR + NIR) using B11/B8
    return img.normalizedDifference(['B11', 'B8']).rename('ndbi')

s0 = ndvi(t0).addBands(built_proxy(t0))
s1 = ndvi(t1).addBands(built_proxy(t1))
delta = s1.select('ndbi').subtract(s0.select('ndbi')).rename('built_delta')

# Sample mean built_delta at pin buffer
stats = delta.reduceRegion(ee.Reducer.mean(), region, 10).getInfo()
meta = {
  'lat': lat, 'lng': lng,
  'built_delta_mean': stats.get('built_delta'),
  't0': '2022-11/2023-03', 't1': '2025-11/2026-03',
  'note': 'Positive built_delta suggests more built / less vegetation; cloud-sensitive.',
  'finding_code': 'geo.temporal_structure',
}
(out / 'built_delta.json').write_text(json.dumps(meta, indent=2))
print(json.dumps(meta, indent=2))
print(f'Wrote {out / "built_delta.json"}')
# Thumbnail URLs (not downloaded bytes — Maps/EE ToS; store derived scalar only)
for name, img in [('t0', t0), ('t1', t1)]:
    url = img.getThumbURL({'bands': ['B4','B3','B2'], 'min': 0, 'max': 3000, 'region': region, 'dimensions': 512})
    (out / f'{name}_thumb_url.txt').write_text(url + '\n')
print('Thumb URLs written (download manually if needed; prefer storing built_delta scalar only).')
PY
