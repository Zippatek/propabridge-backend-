#!/usr/bin/env python3
"""
Sentinel-2 bare-vs-built delta for Verification OS.

Prints one JSON object to stdout (ops + Cloud Run Node caller).
Auth: service-account key via GOOGLE_APPLICATION_CREDENTIALS (file) or
EARTHENGINE_SA_KEY_JSON (inline JSON). Never use desktop `earthengine authenticate`.

Usage:
  python3 sentinel_built_delta.py --lat 9.03 --lng 7.39 --listing-id PB-ABJ-44317
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from pathlib import Path


def _init_ee(project: str):
    import ee

    inline = os.environ.get("EARTHENGINE_SA_KEY_JSON")
    key_path = os.environ.get("GOOGLE_APPLICATION_CREDENTIALS")
    default_key = Path.home() / ".config" / "earthengine" / "propabridge-ee.json"

    tmp_path = None
    try:
        if inline:
            info = json.loads(inline)
            fd, tmp_path = tempfile.mkstemp(prefix="ee-sa-", suffix=".json")
            with os.fdopen(fd, "w") as f:
                json.dump(info, f)
            creds = ee.ServiceAccountCredentials(info["client_email"], tmp_path)
            ee.Initialize(creds, project=project)
        else:
            path = key_path if key_path and Path(key_path).is_file() else str(default_key)
            if not Path(path).is_file():
                raise FileNotFoundError(
                    "No EE credentials: set GOOGLE_APPLICATION_CREDENTIALS or EARTHENGINE_SA_KEY_JSON"
                )
            info = json.loads(Path(path).read_text())
            creds = ee.ServiceAccountCredentials(info["client_email"], path)
            ee.Initialize(creds, project=project)
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def terrain_context(lat: float, lng: float) -> dict:
    """
    Terrain, surface-water and night-light context at the pin.

    All of these are proxies, not authoritative determinations. There is no
    Nigerian flood-zone API; local relief and observed surface water are the
    honest signals available from the Earth Engine catalog.

    Batched into two reduceRegion round-trips so the caller's timeout still holds.
    """
    import ee

    point = ee.Geometry.Point([lng, lat])
    plot = point.buffer(120)
    catchment = point.buffer(1000)
    out: dict = {}

    try:
        dem = ee.Image("USGS/SRTMGL1_003").select("elevation")
        slope = ee.Terrain.slope(dem).rename("slope")
        # Percent of observations where water was seen, 1984-present, 30 m.
        water = (
            ee.Image("JRC/GSW1_4/GlobalSurfaceWater")
            .select("occurrence")
            .unmask(0)
            .rename("water_occurrence")
        )
        # Recent 12 monthly composites — a proxy for "is this area actually lit".
        nightlight = (
            ee.ImageCollection("NOAA/VIIRS/DNB/MONTHLY_V1/VCMSLCFG")
            .select("avg_rad")
            .sort("system:time_start", False)
            .limit(12)
            .mean()
            .rename("night_radiance")
        )

        stack = dem.rename("elevation").addBands([slope, water, nightlight])
        at_plot = stack.reduceRegion(ee.Reducer.mean(), plot, 30).getInfo() or {}
        # Max water occurrence near the plot catches a seasonal channel the mean hides.
        near = (
            water.addBands(slope.rename("slope_max"))
            .reduceRegion(ee.Reducer.max(), catchment, 30)
            .getInfo()
            or {}
        )
        low = dem.reduceRegion(ee.Reducer.min(), catchment, 30).getInfo() or {}

        elev = at_plot.get("elevation")
        floor = low.get("elevation")
        out["elevation_m"] = round(elev, 1) if isinstance(elev, (int, float)) else None
        out["slope_deg"] = (
            round(at_plot["slope"], 2) if isinstance(at_plot.get("slope"), (int, float)) else None
        )
        out["water_occurrence_pct_at_plot"] = (
            round(at_plot["water_occurrence"], 2)
            if isinstance(at_plot.get("water_occurrence"), (int, float))
            else None
        )
        out["water_occurrence_pct_within_1km"] = (
            round(near["occurrence"], 2) if isinstance(near.get("occurrence"), (int, float)) else None
        )
        out["night_radiance"] = (
            round(at_plot["night_radiance"], 3)
            if isinstance(at_plot.get("night_radiance"), (int, float))
            else None
        )

        # Height above the lowest ground within 1 km. Small values on flat, wet
        # ground are where Abuja's seasonal flooding actually happens.
        if isinstance(elev, (int, float)) and isinstance(floor, (int, float)):
            out["height_above_local_low_m"] = round(elev - floor, 1)
        else:
            out["height_above_local_low_m"] = None

        out["ok"] = True
        out["source"] = "srtm-dem + jrc-global-surface-water + viirs-dnb"
    except Exception as e:  # dataset rename / quota — never kill the main result
        out = {"ok": False, "error": str(e)[:200]}

    return out


def compute(lat: float, lng: float, listing_id: str | None = None) -> dict:
    import ee

    point = ee.Geometry.Point([lng, lat])
    region = point.buffer(150).bounds()

    def best_scene(start: str, end: str):
        col = (
            ee.ImageCollection("COPERNICUS/S2_SR_HARMONIZED")
            .filterBounds(point)
            .filterDate(start, end)
            .filter(ee.Filter.lt("CLOUDY_PIXEL_PERCENTAGE", 30))
            .sort("CLOUDY_PIXEL_PERCENTAGE")
        )
        img = ee.Image(col.first())
        # Fail closed when no scene in window
        return img, col.size()

    t0_start, t0_end = "2022-11-01", "2023-03-01"
    t1_start, t1_end = "2025-11-01", "2026-03-01"
    t0, n0 = best_scene(t0_start, t0_end)
    t1, n1 = best_scene(t1_start, t1_end)

    n0_count = int(n0.getInfo() or 0)
    n1_count = int(n1.getInfo() or 0)
    if n0_count < 1 or n1_count < 1:
        return {
            "ok": False,
            "coverage": False,
            "listing_id": listing_id,
            "lat": lat,
            "lng": lng,
            "t0": f"{t0_start[:7]}/{t0_end[:7]}",
            "t1": f"{t1_start[:7]}/{t1_end[:7]}",
            "scenes_t0": n0_count,
            "scenes_t1": n1_count,
            "error": "insufficient_cloud_free_scenes",
            "finding_code": "geo.temporal_structure",
            "note": "Cloud cover or missing scenes — do not invent a temporal pass.",
            # Terrain does not depend on cloud-free optical scenes, so it still ships.
            "terrain": terrain_context(lat, lng),
        }

    def ndbi(img):
        return img.normalizedDifference(["B11", "B8"]).rename("ndbi")

    s0 = ndbi(t0)
    s1 = ndbi(t1)
    delta = s1.subtract(s0).rename("built_delta")
    # Separate reduceRegion calls — same band name 'ndbi' would collide in a stack.
    ndbi_t0 = (s0.reduceRegion(ee.Reducer.mean(), region, 10).getInfo() or {}).get("ndbi")
    ndbi_t1 = (s1.reduceRegion(ee.Reducer.mean(), region, 10).getInfo() or {}).get("ndbi")
    built_delta = (delta.reduceRegion(ee.Reducer.mean(), region, 10).getInfo() or {}).get(
        "built_delta"
    )

    # NDBI: higher ≈ more built / less veg. Thresholds are coarse (10 m Sentinel).
    NDBI_BUILT = -0.05
    DELTA_CHANGE = 0.04
    structure_present = None
    if isinstance(ndbi_t1, (int, float)):
        structure_present = bool(ndbi_t1 >= NDBI_BUILT)
    change_detected = None
    if isinstance(built_delta, (int, float)):
        change_detected = bool(abs(built_delta) >= DELTA_CHANGE)

    thumbs = {}
    for name, img in (("t0", t0), ("t1", t1)):
        try:
            thumbs[name] = img.getThumbURL(
                {
                    "bands": ["B4", "B3", "B2"],
                    "min": 0,
                    "max": 3000,
                    "region": region,
                    "dimensions": 512,
                }
            )
        except Exception:
            thumbs[name] = None

    return {
        "ok": True,
        "coverage": True,
        "listing_id": listing_id,
        "lat": lat,
        "lng": lng,
        "built_delta_mean": built_delta,
        "ndbi_t0_mean": ndbi_t0,
        "ndbi_t1_mean": ndbi_t1,
        "structure_present": structure_present,
        "change_detected": change_detected,
        "t0": "2022-11/2023-03",
        "t1": "2025-11/2026-03",
        "scenes_t0": n0_count,
        "scenes_t1": n1_count,
        "thumb_urls": thumbs,
        "terrain": terrain_context(lat, lng),
        "finding_code": "geo.temporal_structure",
        "source": "sentinel-2-ndbi-delta",
        "note": (
            "Positive built_delta suggests more built / less vegetation between dates; "
            "cloud-sensitive; not duplex-level change detection. "
            "Production persists RGB chips to GCS via api-gateway."
        ),
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--lat", type=float, required=True)
    parser.add_argument("--lng", type=float, required=True)
    parser.add_argument("--listing-id", default=None)
    parser.add_argument("--out", default=None, help="Optional path to write built_delta.json")
    args = parser.parse_args()

    project = (
        os.environ.get("EARTHENGINE_PROJECT")
        or os.environ.get("GOOGLE_CLOUD_PROJECT")
        or "studio-6084005125-75144"
    )

    try:
        import ee  # noqa: F401
    except ImportError:
        print(json.dumps({"ok": False, "error": "earthengine-api_not_installed"}), flush=True)
        return 2

    try:
        _init_ee(project)
        result = compute(args.lat, args.lng, args.listing_id)
    except Exception as e:
        print(
            json.dumps({"ok": False, "error": str(e), "error_type": type(e).__name__}),
            flush=True,
        )
        return 1

    print(json.dumps(result), flush=True)
    if args.out:
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(result, indent=2))
    return 0 if result.get("ok") else 3


if __name__ == "__main__":
    sys.exit(main())
