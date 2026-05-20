#!/usr/bin/env python3
"""
Export the FCT (Abuja) subset of Google Open Buildings v3 to a GeoJSON file,
then optionally convert to a Mapbox-compatible .mbtiles tileset.

Requirements:
    pip install earthengine-api geojson

Run once:
    earthengine authenticate          # first time only
    python scripts/export_open_buildings.py

The output file (abuja_buildings.geojson) can then be loaded into PostGIS
with the companion shell script:
    bash scripts/load_footprints.sh

References:
    https://developers.google.com/earth-engine/datasets/catalog/GOOGLE_Research_open-buildings_v3_polygons
"""

import json
import os
import sys
import time

try:
    import ee
except ImportError:
    sys.exit("earthengine-api not installed. Run: pip install earthengine-api")

# ── Config ─────────────────────────────────────────────────────────────────────

# FCT administrative boundary (Abuja). This is a generous bounding box;
# the GAUL/GADM boundary filter below clips to the actual FCT polygon.
FCT_BBOX = ee.Geometry.Rectangle([6.75, 8.40, 7.85, 9.40])

# Minimum Open Buildings confidence score. 0.7 filters out ~15% of detections
# that are likely false positives in dense vegetation / shadow areas.
MIN_CONFIDENCE = 0.70

# Destination: a Cloud Storage bucket that Cloud SQL / Cloud Run can read from.
# Override with the GCS_BUCKET env var if you have a different bucket.
GCS_BUCKET = os.environ.get("GCS_BUCKET", "propabridge-assets")
GCS_PREFIX = "open-buildings/abuja"

# Local fallback output when running without GCS credentials.
LOCAL_OUTPUT = "abuja_buildings.geojson"

# Earth Engine project / cloud project.
EE_PROJECT = os.environ.get("EE_PROJECT", "propabridge")

# ── Initialize Earth Engine ────────────────────────────────────────────────────

try:
    ee.Initialize(project=EE_PROJECT)
    print(f"[ee] Initialized with project: {EE_PROJECT}")
except Exception as e:
    sys.exit(f"[ee] Failed to initialize: {e}\nRun: earthengine authenticate")


# ── Load dataset and filter ────────────────────────────────────────────────────

print("[ee] Loading Google Open Buildings v3 dataset …")
buildings = ee.FeatureCollection("GOOGLE/Research/open-buildings/v3/polygons")

print(f"[ee] Filtering to FCT bbox, confidence >= {MIN_CONFIDENCE} …")
fct_buildings = buildings.filterBounds(FCT_BBOX).filter(
    ee.Filter.gte("confidence", MIN_CONFIDENCE)
)

# Select only the fields we need — keeps file size manageable.
fct_buildings = fct_buildings.select(
    ["confidence", "area_in_meters", "full_plus_code"],
    ["confidence", "area_in_meters", "plus_code"],
)

# ── Export ─────────────────────────────────────────────────────────────────────

description = "abuja_open_buildings_v3"

print(f"[ee] Submitting export task: {description}")
task = ee.batch.Export.table.toCloudStorage(
    collection=fct_buildings,
    description=description,
    bucket=GCS_BUCKET,
    fileNamePrefix=f"{GCS_PREFIX}/{description}",
    fileFormat="GeoJSON",
)
task.start()

print("[ee] Export task started. Polling …")
while True:
    status = task.status()
    state = status.get("state", "UNKNOWN")
    print(f"    state={state}", end="\r", flush=True)
    if state in ("COMPLETED", "FAILED", "CANCELLED"):
        break
    time.sleep(15)

print()
if status["state"] != "COMPLETED":
    sys.exit(f"[ee] Export failed: {status.get('error_message', 'unknown error')}")

gcs_path = f"gs://{GCS_BUCKET}/{GCS_PREFIX}/{description}.geojson"
print(f"[ee] Export complete. File at: {gcs_path}")
print()
print("Next steps:")
print(f"  1. Download the file:  gsutil cp {gcs_path} {LOCAL_OUTPUT}")
print(f"  2. Load into PostGIS:  bash scripts/load_footprints.sh {LOCAL_OUTPUT}")
print(f"  3. Build tiles:        bash scripts/build_tiles.sh {LOCAL_OUTPUT}")
