#!/usr/bin/env python3
"""
Export the Abuja FCT subset of Google Open Buildings v3 to GeoJSON.

One-time (refreshable) pipeline step 1 of 2. Step 2 is load_footprints.sh,
which loads the GeoJSON this produces into the building_footprints_abuja
PostGIS table that GET /listings/:id/footprint-check queries.

Dataset:
  GOOGLE/Research/open-buildings/v3/polygons
  ~1.8B building polygons across Africa, per-building confidence scores.
  https://developers.google.com/earth-engine/datasets/catalog/GOOGLE_Research_open-buildings_v3_polygons

Prerequisites:
  pip install earthengine-api
  earthengine authenticate         # one-time OAuth
  # A Google Cloud project with the Earth Engine API enabled.

Usage:
  python3 scripts/export_open_buildings.py --project YOUR_GCP_PROJECT
  # then download the export from your Drive / GCS and run load_footprints.sh

Notes:
  - We filter to confidence >= 0.7 to match the WHERE clause the backend uses,
    keeping the export small and the table clean.
  - FCT is clipped to the GAUL level-1 admin boundary for "Federal Capital
    Territory" so we don't pull the whole country.
  - Earth Engine cannot stream a vector export back to the client; it writes to
    Drive or GCS. We default to GCS when --bucket is given, else Drive.
"""

import argparse
import sys

try:
    import ee
except ImportError:
    sys.exit("earthengine-api not installed. Run: pip install earthengine-api")

CONFIDENCE_MIN = 0.7
OPEN_BUILDINGS = "GOOGLE/Research/open-buildings/v3/polygons"
# GAUL 2015 level-1 administrative boundaries.
GAUL_L1 = "FAO/GAUL/2015/level1"


def fct_geometry():
    """The Federal Capital Territory admin boundary as an ee.Geometry."""
    admin = ee.FeatureCollection(GAUL_L1)
    fct = admin.filter(ee.Filter.eq("ADM1_NAME", "Federal Capital Territory"))
    return fct.geometry()


def main():
    ap = argparse.ArgumentParser(description="Export FCT Open Buildings v3 to GeoJSON.")
    ap.add_argument("--project", required=True, help="Google Cloud project with Earth Engine enabled")
    ap.add_argument("--bucket", help="GCS bucket for the export (omit to export to Drive)")
    ap.add_argument("--prefix", default="open_buildings_fct", help="Output file name prefix")
    ap.add_argument("--confidence", type=float, default=CONFIDENCE_MIN, help="Minimum building confidence")
    args = ap.parse_args()

    ee.Initialize(project=args.project)

    fct = fct_geometry()
    buildings = (
        ee.FeatureCollection(OPEN_BUILDINGS)
        .filterBounds(fct)
        .filter(ee.Filter.gte("confidence", args.confidence))
        # Keep only the columns load_footprints.sh maps into the table.
        .select(["confidence", "area_in_meters", "full_plus_code"])
    )

    count = buildings.size().getInfo()
    print(f"FCT buildings with confidence >= {args.confidence}: {count:,}")

    task_kwargs = dict(
        collection=buildings,
        description=args.prefix,
        fileFormat="GeoJSON",
    )
    if args.bucket:
        task = ee.batch.Export.table.toCloudStorage(
            bucket=args.bucket, fileNamePrefix=args.prefix, **task_kwargs
        )
        dest = f"gs://{args.bucket}/{args.prefix}.geojson"
    else:
        task = ee.batch.Export.table.toDrive(folder="earthengine", fileNamePrefix=args.prefix, **task_kwargs)
        dest = f"Drive: earthengine/{args.prefix}.geojson"

    task.start()
    print(f"Started Earth Engine export task {task.id} -> {dest}")
    print("Monitor at https://code.earthengine.google.com/tasks")
    print("When complete, download the GeoJSON and run:")
    print(f"  bash scripts/load_footprints.sh {args.prefix}.geojson")


if __name__ == "__main__":
    main()
