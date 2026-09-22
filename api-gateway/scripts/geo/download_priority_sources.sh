#!/usr/bin/env bash
#
# Download priority verification geo archives for Propabridge AOI
# (Abuja + Kaduna + Minna), then optionally upload to GCS and load PostGIS.
#
# What this fetches:
#   1. Microsoft GlobalML Nigeria tiles intersecting AOI (~200MB)
#   2. Geofabrik Nigeria OSM extract (~680MB)
#   3. Overture buildings for city bboxes (via overturemaps CLI / aws s3)
#
# Usage:
#   bash api-gateway/scripts/geo/download_priority_sources.sh
#   bash api-gateway/scripts/geo/download_priority_sources.sh --upload-gcs
#   bash api-gateway/scripts/geo/download_priority_sources.sh --load-ms
#
# Prerequisites: curl, python3, aws CLI (for Overture listing). Optional:
#   cloud-sql-proxy on :5434, gcloud/gsutil for --upload-gcs / --load-ms.
#
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
DATA="${GEO_DATA_DIR:-$ROOT/data/geo}"
GCS_GEO_PREFIX="${GCS_GEO_PREFIX:-gs://propabridge-listings-us/geo}"
MS_MANIFEST_URL="https://minedbuildings.z5.web.core.windows.net/global-buildings/dataset-links.csv"
GEOFABRIK_URL="https://download.geofabrik.de/africa/nigeria-latest.osm.pbf"
OVERTURE_RELEASE="${OVERTURE_RELEASE:-2026-07-22.0}"

UPLOAD_GCS=0
LOAD_MS=0
SKIP_OSM=0
SKIP_MS=0
SKIP_OVERTURE=0

for arg in "$@"; do
  case "$arg" in
    --upload-gcs) UPLOAD_GCS=1 ;;
    --load-ms) LOAD_MS=1 ;;
    --skip-osm) SKIP_OSM=1 ;;
    --skip-ms) SKIP_MS=1 ;;
    --skip-overture) SKIP_OVERTURE=1 ;;
    -h|--help)
      sed -n '2,25p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown arg: $arg" >&2
      exit 1
      ;;
  esac
done

mkdir -p "$DATA"/{ms/tiles,osm,overture,sentinel,attribution}

echo "==> Data root: $DATA"

# ── Attribution ──────────────────────────────────────────────────────────────
cat > "$DATA/attribution/MS_CDLA.txt" <<'EOF'
© Microsoft / Bing ML Buildings
License: CDLA Permissive 2.0
Source: https://github.com/microsoft/GlobalMLBuildingFootprints
EOF
cat > "$DATA/attribution/OSM_ODbL.txt" <<'EOF'
© OpenStreetMap contributors (ODbL 1.0)
Source: https://download.geofabrik.de/africa/nigeria.html
EOF
cat > "$DATA/attribution/OVERTURE.txt" <<'EOF'
© Overture Maps Foundation (and per-feature sources)
https://docs.overturemaps.org/attribution/
EOF

# ── 1. Microsoft GlobalML AOI tiles ──────────────────────────────────────────
if [[ "$SKIP_MS" -eq 0 ]]; then
  echo "==> Microsoft GlobalML: download manifest + AOI tiles"
  curl -fsSL -o "$DATA/ms/dataset-links.csv" "$MS_MANIFEST_URL"
  python3 "$(dirname "$0")/filter_ms_aoi_tiles.py" \
    --manifest "$DATA/ms/dataset-links.csv" \
    --out "$DATA/ms/aoi-tiles.csv"
  i=0
  while IFS=, read -r Location QuadKey Url Size UploadDate; do
    [[ "$Location" == "Location" ]] && continue
    i=$((i + 1))
    out="$DATA/ms/tiles/${QuadKey}.csv.gz"
    if [[ -f "$out" ]]; then
      echo "  [$i] skip existing $QuadKey"
      continue
    fi
    echo "  [$i] fetch $QuadKey ($Size)"
    curl -fsSL --retry 3 --retry-delay 2 -o "$out" "$Url"
  done < "$DATA/ms/aoi-tiles.csv"
  echo "  MS tiles: $(ls "$DATA/ms/tiles"/*.csv.gz 2>/dev/null | wc -l | tr -d ' ')"
fi

# ── 2. Geofabrik Nigeria OSM ─────────────────────────────────────────────────
if [[ "$SKIP_OSM" -eq 0 ]]; then
  echo "==> Geofabrik Nigeria OSM extract"
  if [[ -f "$DATA/osm/nigeria-latest.osm.pbf" ]]; then
    ls -lh "$DATA/osm/nigeria-latest.osm.pbf"
  else
    curl -fL --retry 3 --retry-delay 2 -o "$DATA/osm/nigeria-latest.osm.pbf" "$GEOFABRIK_URL"
  fi
  # Stamp download date for source_version naming
  date -u +%Y%m%d > "$DATA/osm/DOWNLOAD_DATE.txt"
fi

# ── 3. Overture buildings (city bboxes) ──────────────────────────────────────
if [[ "$SKIP_OVERTURE" -eq 0 ]]; then
  echo "==> Overture buildings ($OVERTURE_RELEASE) for city bboxes"
  bash "$(dirname "$0")/download_overture_buildings.sh" --release "$OVERTURE_RELEASE" --data-dir "$DATA/overture"
fi

# ── Optional: upload raw archives to GCS ─────────────────────────────────────
if [[ "$UPLOAD_GCS" -eq 1 ]]; then
  echo "==> Uploading to $GCS_GEO_PREFIX/"
  STAMP=$(date -u +%Y%m%d)
  gsutil -m cp -n "$DATA/ms/aoi-tiles.csv" "$GCS_GEO_PREFIX/microsoft/$STAMP/aoi-tiles.csv" || true
  gsutil -m cp -n "$DATA/ms/tiles/"*.csv.gz "$GCS_GEO_PREFIX/microsoft/$STAMP/tiles/" || true
  gsutil -m cp -n "$DATA/osm/nigeria-latest.osm.pbf" "$GCS_GEO_PREFIX/osm/nigeria-$STAMP.osm.pbf" || true
  if compgen -G "$DATA/overture/*" > /dev/null; then
    gsutil -m cp -n -r "$DATA/overture/"* "$GCS_GEO_PREFIX/overture/$STAMP/" || true
  fi
  gsutil -m cp -n "$DATA/attribution/"* "$GCS_GEO_PREFIX/attribution/" || true
  echo "  uploaded under $GCS_GEO_PREFIX/"
fi

# ── Optional: load MS into PostGIS ───────────────────────────────────────────
if [[ "$LOAD_MS" -eq 1 ]]; then
  echo "==> Loading Microsoft footprints into PostGIS (expects cloud-sql-proxy on :5434)"
  python3 "$(dirname "$0")/convert_ms_footprints.py" \
    --tiles-dir "$DATA/ms/tiles" \
    --load \
    --db-host 127.0.0.1 \
    --db-port 5434 \
    --source-version "ms_global_ml_202602"
fi

echo "==> Done. Next:"
echo "  # Start proxy (if loading):"
echo "  cloud-sql-proxy --address 127.0.0.1 --port 5434 studio-6084005125-75144:us-central1:propabridge-database"
echo "  # Load MS:"
echo "  bash api-gateway/scripts/geo/download_priority_sources.sh --skip-osm --skip-overture --load-ms"
echo "  # Load Overture:"
echo "  python3 api-gateway/scripts/geo/load_overture_footprints.py --geojsonl \$DATA/overture/buildings_aoi.geojsonl"
echo "  # Extract OSM buildings (needs osmium):"
echo "  bash api-gateway/scripts/geo/extract_osm_buildings.sh"
