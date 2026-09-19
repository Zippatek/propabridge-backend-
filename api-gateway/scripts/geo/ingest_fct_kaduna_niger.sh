#!/usr/bin/env bash
#
# One-command ingest of Overture buildings + divisions and GRID3 settlement
# extents for FCT, Kaduna and Niger — the three states L1/VOS actually cover.
#
# Does NOT load the tiny committed fixtures. Clips the official extracts to
# those states, then loads PostGIS via ingest-open-geodata.js.
#
# Usage (from repo root, with DATABASE_URL or DB_* in api-gateway/.env):
#
#   bash api-gateway/scripts/geo/ingest_fct_kaduna_niger.sh
#   bash api-gateway/scripts/geo/ingest_fct_kaduna_niger.sh --skip-download
#   bash api-gateway/scripts/geo/ingest_fct_kaduna_niger.sh --overture-only
#   bash api-gateway/scripts/geo/ingest_fct_kaduna_niger.sh --grid3-only
#
# ECS / ops (after the task can reach Cloud SQL):
#
#   cd /app && bash api-gateway/scripts/geo/ingest_fct_kaduna_niger.sh
#
# Data lands under data/geo/ (gitignored). Attribution is ODbL; this store is
# internal. We do not claim AGIS.
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
DATA="${GEO_DATA_DIR:-$ROOT/data/geo}"
RELEASE="${OVERTURE_RELEASE:-2026-08-20.0}"
SKIP_DOWNLOAD=0
OVERTURE_ONLY=0
GRID3_ONLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-download) SKIP_DOWNLOAD=1; shift ;;
    --overture-only) OVERTURE_ONLY=1; shift ;;
    --grid3-only) GRID3_ONLY=1; shift ;;
    --release) RELEASE="$2"; shift 2 ;;
    --data-dir) DATA="$2"; shift 2 ;;
    *) echo "Unknown: $1" >&2; exit 1 ;;
  esac
done

mkdir -p "$DATA/overture" "$DATA/grid3" "$DATA/attribution"
cd "$ROOT"

if [[ -f "$ROOT/api-gateway/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT/api-gateway/.env"
  set +a
elif [[ -f "$ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT/.env"
  set +a
fi

echo "==> Overture release $RELEASE"
echo "==> Data dir $DATA"

if [[ "$SKIP_DOWNLOAD" -eq 0 && "$GRID3_ONLY" -eq 0 ]]; then
  bash "$SCRIPT_DIR/download_overture_buildings.sh" --release "$RELEASE" --data-dir "$DATA/overture"
  bash "$SCRIPT_DIR/download_overture_divisions.sh" --release "$RELEASE" --data-dir "$DATA/overture"
fi

if [[ "$SKIP_DOWNLOAD" -eq 0 && "$OVERTURE_ONLY" -eq 0 ]]; then
  bash "$SCRIPT_DIR/download_grid3_settlements.sh" --data-dir "$DATA/grid3"
fi

INGEST="node api-gateway/scripts/ingest-open-geodata.js"

if [[ "$GRID3_ONLY" -eq 0 ]]; then
  if [[ -s "$DATA/overture/buildings_aoi.geojsonl" ]] && grep -q state_ "$DATA/overture/RELEASE.txt" 2>/dev/null; then
    echo "==> Loading Overture buildings from buildings_aoi.geojsonl"
    $INGEST --buildings "$DATA/overture/buildings_aoi.geojsonl" --release "$RELEASE"
  else
    for f in "$DATA/overture"/buildings_state_{fct,kaduna,niger}.geojsonl; do
      [[ -s "$f" ]] || continue
      echo "==> Loading buildings $f"
      $INGEST --buildings "$f" --release "$RELEASE"
    done
  fi
  if [[ -s "$DATA/overture/divisions_aoi.geojsonl" ]]; then
    echo "==> Loading Overture divisions from divisions_aoi.geojsonl"
    $INGEST --districts "$DATA/overture/divisions_aoi.geojsonl" --district-source overture_divisions
  else
    for f in "$DATA/overture"/divisions_state_{fct,kaduna,niger}.geojsonl; do
      [[ -s "$f" ]] || continue
      echo "==> Loading divisions $f"
      $INGEST --districts "$f" --district-source overture_divisions
    done
  fi
fi

if [[ "$OVERTURE_ONLY" -eq 0 ]]; then
  GRID3=""
  for f in "$DATA/grid3"/grid3-three-states.jsonl "$DATA/grid3"/grid3-fct-kaduna-niger.jsonl; do
    [[ -s "$f" ]] && GRID3="$f" && break
  done
  if [[ -z "$GRID3" ]]; then
    echo "ERROR: no GRID3 jsonl clip under $DATA/grid3 — download_grid3_settlements.sh should have written one." >&2
    exit 1
  fi
  echo "==> Loading GRID3 settlement extents from $GRID3"
  $INGEST --districts "$GRID3" --district-source grid3_settlement_extents
fi

echo "==> Ingest finished. Attribution: Overture/OSM/Microsoft/GRID3 are ODbL; store is internal."
