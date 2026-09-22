#!/usr/bin/env bash
#
# Download Overture Maps buildings for FCT, Kaduna and Niger state bboxes
# (not the tiny city cores). Official extract via overturemaps CLI.
#
# Usage:
#   bash scripts/geo/download_overture_buildings.sh
#   bash scripts/geo/download_overture_buildings.sh --release 2026-08-20.0
#
set -euo pipefail

RELEASE="${OVERTURE_RELEASE:-2026-08-20.0}"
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
META="$DATA_DIR/RELEASE.txt"
echo "$RELEASE" > "$META"

# west,south,east,north — matches ingest-open-geodata.js STATE_BBOX
# Filenames use state_ prefix so older city-core extracts are not skipped.
declare -a BBOXES=(
  "state_fct:6.6,8.4,7.6,9.4"
  "state_kaduna:6.0,9.0,9.0,11.5"
  "state_niger:3.6,8.4,7.8,11.4"
)

ensure_overturemaps() {
  VENV="$SCRIPT_DIR/.venv"
  if [[ ! -x "$VENV/bin/overturemaps" ]]; then
    python3 -m venv "$VENV"
    "$VENV/bin/pip" install -q "overturemaps" "pyarrow"
  fi
  export PATH="$VENV/bin:$PATH"
  command -v overturemaps >/dev/null 2>&1
}

echo "==> Overture buildings release $RELEASE -> $DATA_DIR"

if ! ensure_overturemaps; then
  echo "ERROR: could not install overturemaps" >&2
  exit 1
fi

COMBINED="$DATA_DIR/buildings_aoi.geojsonl"
: > "$COMBINED"

for entry in "${BBOXES[@]}"; do
  city="${entry%%:*}"
  bbox="${entry#*:}"
  city_out="$DATA_DIR/buildings_${city}.geojsonl"
  echo "  downloading $city buildings bbox=$bbox"
  if [[ -f "$city_out" && -s "$city_out" ]]; then
    echo "  skip existing $city_out"
  else
    overturemaps download \
      --bbox="$bbox" \
      -f geojsonseq \
      --type=building \
      --release="$RELEASE" \
      -o "$city_out"
  fi
  cat "$city_out" >> "$COMBINED"
done

LINES=$(wc -l < "$COMBINED" | tr -d ' ')
echo "==> Wrote $LINES building features to $COMBINED"
cat > "$DATA_DIR/ATTRIBUTION.txt" <<'EOF'
© Overture Maps Foundation (and per-feature sources)
https://docs.overturemaps.org/attribution/
ODbL. Internal Propabridge use only.
EOF
