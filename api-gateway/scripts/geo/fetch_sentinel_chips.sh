#!/usr/bin/env bash
#
# Sentinel-2 bare-vs-built helper for land / off-plan listings.
#
# Uses Earth Engine via service-account key / ADC (not the blocked desktop
# OAuth client). Source ~/.config/earthengine/env.sh first, or set
# GOOGLE_APPLICATION_CREDENTIALS + EARTHENGINE_PROJECT.
#
# Usage:
#   source ~/.config/earthengine/env.sh
#   bash scripts/geo/fetch_sentinel_chips.sh --lat 9.07 --lng 7.49 --listing-id demo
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

EE_PYTHON="python3"
if [[ -x "$SCRIPT_DIR/.venv/bin/python" ]]; then
  EE_PYTHON="$SCRIPT_DIR/.venv/bin/python"
fi

set +e
"$EE_PYTHON" - "$OUT_DIR" "$LAT" "$LNG" <<'PY'
import json, os, sys
from pathlib import Path

out = Path(sys.argv[1])
lat, lng = float(sys.argv[2]), float(sys.argv[3])

try:
    import ee
except ImportError:
    sys.exit(1)

project = (
    os.environ.get("EARTHENGINE_PROJECT")
    or os.environ.get("GOOGLE_CLOUD_PROJECT")
    or "studio-6084005125-75144"
)
key = os.environ.get("GOOGLE_APPLICATION_CREDENTIALS") or str(
    Path.home() / ".config" / "earthengine" / "propabridge-ee.json"
)
try:
    if key and Path(key).is_file():
        # Service-account path — avoids the blocked desktop OAuth client.
        creds = ee.ServiceAccountCredentials(
            json.loads(Path(key).read_text())["client_email"], key
        )
        ee.Initialize(creds, project=project)
    else:
        ee.Initialize(project=project)
except Exception:
    sys.exit(1)

point = ee.Geometry.Point([lng, lat])
region = point.buffer(150).bounds()


def best_scene(start, end):
    col = (
        ee.ImageCollection("COPERNICUS/S2_SR_HARMONIZED")
        .filterBounds(point)
        .filterDate(start, end)
        .filter(ee.Filter.lt("CLOUDY_PIXEL_PERCENTAGE", 30))
        .sort("CLOUDY_PIXEL_PERCENTAGE")
    )
    return ee.Image(col.first())


t0 = best_scene("2022-11-01", "2023-03-01")
t1 = best_scene("2025-11-01", "2026-03-01")


def ndvi(img):
    return img.normalizedDifference(["B8", "B4"]).rename("ndvi")


def built_proxy(img):
    # Simple NDBI-ish: (SWIR - NIR) / (SWIR + NIR) using B11/B8
    return img.normalizedDifference(["B11", "B8"]).rename("ndbi")


s0 = ndvi(t0).addBands(built_proxy(t0))
s1 = ndvi(t1).addBands(built_proxy(t1))
delta = s1.select("ndbi").subtract(s0.select("ndbi")).rename("built_delta")

stats = delta.reduceRegion(ee.Reducer.mean(), region, 10).getInfo()
meta = {
    "lat": lat,
    "lng": lng,
    "built_delta_mean": stats.get("built_delta"),
    "t0": "2022-11/2023-03",
    "t1": "2025-11/2026-03",
    "note": "Positive built_delta suggests more built / less vegetation; cloud-sensitive.",
    "finding_code": "geo.temporal_structure",
}
(out / "built_delta.json").write_text(json.dumps(meta, indent=2))
print(json.dumps(meta, indent=2))
print(f'Wrote {out / "built_delta.json"}')
# Thumbnail URLs — production downloads these into GCS via api-gateway.
# Local ops: URLs written for manual download; prefer Queue Recheck in prod.
for name, img in [("t0", t0), ("t1", t1)]:
    url = img.getThumbURL(
        {
            "bands": ["B4", "B3", "B2"],
            "min": 0,
            "max": 3000,
            "region": region,
            "dimensions": 512,
        }
    )
    (out / f"{name}_thumb_url.txt").write_text(url + "\n")
print("Thumb URLs written. Production persists chips to gs://…/geo/sentinel/{id}/.")
PY
ee_status=$?
set -e

if [[ $ee_status -ne 0 ]]; then
  cat >&2 <<'EOF'

Sentinel-2 auto path unavailable (Earth Engine not ready on this machine).

Preferred (service account — do NOT use earthengine authenticate OAuth):
  source ~/.config/earthengine/env.sh
  # Key path: ~/.config/earthengine/propabridge-ee.json
  # Project must be registered for commercial EE use (Limited is fine):
  #   https://code.earthengine.google.com/register?project=studio-6084005125-75144

Fallback — Copernicus Browser manual export:
  https://browser.dataspace.copernicus.eu/
  Drop PNGs into data/geo/sentinel/<listing_id>/{t0,t1}.png

Do NOT invent CDSE / GEE accounts beyond existing Propabridge GCP.
EOF
  exit 2
fi
