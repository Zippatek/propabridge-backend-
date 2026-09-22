#!/usr/bin/env bash
#
# GRID3 Nigeria Settlement Extents v4.1 clipped to FCT, Kaduna, Niger.
#
# The FeatureServer does not carry a state_name column (blocks, not LGAs), so
# we clip with the same state bboxes as ingest-open-geodata.js STATE_BBOX.
# That is the three-state extract, not the 3-polygon fixture.
#
# Fallback: HDX 2.0 GB GeoPackage + ogr2ogr bbox clip.
# https://data.humdata.org/dataset/grid3-nga-settlement-extents-v4_1
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
DATA_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    *) echo "Unknown: $1" >&2; exit 1 ;;
  esac
done

DATA_DIR="${DATA_DIR:-$ROOT/data/geo/grid3}"
mkdir -p "$DATA_DIR"
OUT="$DATA_DIR/grid3-three-states.jsonl"
GPKG="$DATA_DIR/GRID3_NGA_settlement_extents_v4_1.gpkg"

if [[ -s "$OUT" ]]; then
  echo "==> GRID3 clip already present: $OUT ($(wc -l < "$OUT" | tr -d ' ') features)"
  exit 0
fi

LAYER_URL="https://services3.arcgis.com/BU6Aadhn6tbBEdyk/arcgis/rest/services/GRID3_NGA_settlement_extents_v4_1/FeatureServer/0"

echo "==> ArcGIS FeatureServer bbox clip for FCT/Kaduna/Niger…"
python3 - "$LAYER_URL" "$OUT" <<'PY'
import json, sys, urllib.parse, urllib.request
layer, out_path = sys.argv[1], sys.argv[2]
# Union of STATE_BBOX in ingest-open-geodata.js
envelope = "3.6,8.4,9.0,11.5"
n = 0
offset = 0
page = 2000
req_headers = {"User-Agent": "propabridge-geo-ingest/1.0"}
with open(out_path, "w", encoding="utf8") as fh:
    while True:
        qs = urllib.parse.urlencode({
            "where": "1=1",
            "geometry": envelope,
            "geometryType": "esriGeometryEnvelope",
            "inSR": 4326,
            "spatialRel": "esriSpatialRelIntersects",
            "outFields": "*",
            "f": "geojson",
            "resultOffset": offset,
            "resultRecordCount": page,
            "outSR": 4326,
        })
        url = layer + "/query?" + qs
        req = urllib.request.Request(url, headers=req_headers)
        with urllib.request.urlopen(req, timeout=180) as resp:
            data = json.load(resp)
        feats = data.get("features") or []
        if not feats:
            break
        for feat in feats:
            props = feat.get("properties") or {}
            props.setdefault("state_name", "Nigeria")
            props.setdefault("id", props.get("fid") or props.get("block_id") or props.get("OBJECTID"))
            row = {
                "type": "Feature",
                "properties": props,
                "geometry": feat.get("geometry"),
            }
            fh.write(json.dumps(row) + "\n")
            n += 1
        print("  fetched", n, flush=True)
        if not data.get("exceededTransferLimit") and len(feats) < page:
            break
        offset += len(feats)
print("Wrote", n, "features to", out_path)
if n < 1000:
    sys.exit(3)
PY

if [[ -s "$OUT" ]]; then
  echo "==> GRID3 ArcGIS clip: $(wc -l < "$OUT" | tr -d ' ') features"
  exit 0
fi

echo "==> ArcGIS clip failed — downloading HDX GeoPackage (2.0 GB)…"
HDX="https://data.humdata.org/dataset/grid3-nga-settlement-extents-v4_1/resource/c78c9033-af77-4bc3-85cc-f1c34710f504/download/grid3_nga_settlement_extents_v4_1.gpkg"
curl -L --fail --retry 3 -o "$GPKG" "$HDX"

if ! command -v ogr2ogr >/dev/null 2>&1; then
  echo "ERROR: ogr2ogr required to clip the national GeoPackage. brew install gdal" >&2
  exit 1
fi

ogr2ogr -f GeoJSONSeq "$OUT" "$GPKG" -spat 3.6 8.4 9.0 11.5
echo "==> GRID3 ogr2ogr clip: $(wc -l < "$OUT" | tr -d ' ') features"
