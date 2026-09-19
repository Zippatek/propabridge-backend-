#!/usr/bin/env bash
#
# Download Overture division_area polygons for FCT / Kaduna / Niger bboxes.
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

declare -a BBOXES=(
  "state_fct:6.6,8.4,7.6,9.4"
  "state_kaduna:6.0,9.0,9.0,11.5"
  "state_niger:3.6,8.4,7.8,11.4"
)

VENV="$SCRIPT_DIR/.venv"
if [[ ! -x "$VENV/bin/overturemaps" ]]; then
  python3 -m venv "$VENV"
  "$VENV/bin/pip" install -q "overturemaps" "pyarrow"
fi
export PATH="$VENV/bin:$PATH"

echo "==> Overture divisions release $RELEASE -> $DATA_DIR"
COMBINED="$DATA_DIR/divisions_aoi.geojsonl"
: > "$COMBINED"

for entry in "${BBOXES[@]}"; do
  city="${entry%%:*}"
  bbox="${entry#*:}"
  out="$DATA_DIR/divisions_${city}.geojsonl"
  echo "  downloading $city division_area bbox=$bbox"
  if [[ -f "$out" && -s "$out" ]]; then
    echo "  skip existing $out"
  else
    overturemaps download \
      --bbox="$bbox" \
      -f geojsonseq \
      --type=division_area \
      --release="$RELEASE" \
      -o "$out" || {
        echo "WARN: division_area download failed for $city" >&2
        continue
      }
  fi
  [[ -s "$out" ]] && cat "$out" >> "$COMBINED"
done

LINES=$(wc -l < "$COMBINED" | tr -d ' ')
echo "==> Wrote $LINES division features to $COMBINED"
