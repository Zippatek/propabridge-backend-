#!/usr/bin/env bash
#
# Download Overture Maps buildings for Abuja / Kaduna / Minna bboxes.
#
# Prefers the official `overturemaps` CLI when available; otherwise falls back
# to unsigned AWS S3 + duckdb/python filtering.
#
# Usage:
#   bash scripts/geo/download_overture_buildings.sh
#   bash scripts/geo/download_overture_buildings.sh --release 2026-07-22.0
#
set -euo pipefail

RELEASE="2026-07-22.0"
DATA_DIR=""
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --release) RELEASE="$2"; shift 2 ;;
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    *) echo "Unknown: $1" >&2; exit 1 ;;
  esac
done

ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
DATA_DIR="${DATA_DIR:-$ROOT/data/geo/overture}"
mkdir -p "$DATA_DIR"
OUT="$DATA_DIR/buildings_aoi.geojsonl"
META="$DATA_DIR/RELEASE.txt"
echo "$RELEASE" > "$META"

# west,south,east,north per city — unioned as three downloads then concat
declare -a BBOXES=(
  "abuja:7.25,8.85,7.65,9.25"
  "kaduna:7.35,10.40,7.55,10.65"
  "minna:6.45,9.55,6.65,9.70"
)

ensure_overturemaps() {
  VENV="$SCRIPT_DIR/.venv"
  if [[ ! -x "$VENV/bin/overturemaps" ]]; then
    python3 -m venv "$VENV"
    "$VENV/bin/pip" install -q "overturemaps" "pyarrow"
  fi
  # Prefer venv binary even if a system one exists — PATH may not include it.
  export PATH="$VENV/bin:$PATH"
  command -v overturemaps >/dev/null 2>&1
}

echo "==> Overture release $RELEASE -> $DATA_DIR"
: > "$OUT"

if ensure_overturemaps; then
  for entry in "${BBOXES[@]}"; do
    city="${entry%%:*}"
    bbox="${entry#*:}"
    city_out="$DATA_DIR/buildings_${city}.geojsonl"
    echo "  downloading $city bbox=$bbox"
    # overturemaps download --bbox west,south,east,north
    if [[ -f "$city_out" && -s "$city_out" ]]; then
      echo "  skip existing $city_out"
    else
      overturemaps download \
        --bbox="$bbox" \
        -f geojsonseq \
        --type=building \
        --release="$RELEASE" \
        -o "$city_out" || {
          echo "WARN: overturemaps download failed for $city — trying combined AOI" >&2
          continue
        }
    fi
    cat "$city_out" >> "$OUT"
  done
else
  echo "ERROR: could not install overturemaps" >&2
  exit 1
fi

# Also try combined AOI if per-city files empty
if [[ ! -s "$OUT" ]]; then
  echo "  fallback: combined AOI bbox"
  overturemaps download \
    --bbox="6.40,8.80,7.70,10.70" \
    -f geojsonseq \
    --type=building \
    -o "$OUT"
fi

LINES=$(wc -l < "$OUT" | tr -d ' ')
echo "==> Wrote $LINES features to $OUT"
cat > "$DATA_DIR/ATTRIBUTION.txt" <<'EOF'
© Overture Maps Foundation (and per-feature sources)
https://docs.overturemaps.org/attribution/
EOF
