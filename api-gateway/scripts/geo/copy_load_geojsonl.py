#!/usr/bin/env python3
"""
COPY-load any buildings GeoJSONL (OSM extract / Overture) into building_footprints_abuja.

Uses ST_Dump(ST_CollectionExtract(...)) so MakeValid MultiPolygons don't abort.

Usage:
  python3 scripts/geo/copy_load_geojsonl.py \\
      --geojsonl ../../data/geo/osm/buildings_aoi.geojsonl \\
      --source-version osm_geofabrik_202608 \\
      --db-host 127.0.0.1 --db-port 5434
"""

from __future__ import annotations

import argparse
import io
import json
import math
import os
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
from aoi import geom_in_cities  # noqa: E402
from convert_ms_footprints import ensure_psycopg2, load_env_db  # noqa: E402


def approx_area_m2(ring) -> float:
    R = 6371000.0
    to_rad = math.pi / 180.0
    area = 0.0
    for i in range(len(ring) - 1):
        x1, y1 = ring[i]
        x2, y2 = ring[i + 1]
        area += (x2 * to_rad - x1 * to_rad) * (2 + math.sin(y1 * to_rad) + math.sin(y2 * to_rad))
    return abs(area * R * R / 2.0)


def iter_features(path: Path):
    with path.open(encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            if line.startswith("\x1e"):
                line = line[1:]
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if obj.get("type") == "Feature":
                yield obj
            elif obj.get("type") == "FeatureCollection":
                for f in obj.get("features") or []:
                    yield f


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--geojsonl", type=Path, required=True)
    ap.add_argument("--source-version", required=True)
    ap.add_argument("--db-host", default="127.0.0.1")
    ap.add_argument("--db-port", default="5434")
    ap.add_argument("--copy-chunk", type=int, default=20000)
    ap.add_argument("--wide-aoi", action="store_true")
    args = ap.parse_args()

    ensure_psycopg2()
    import psycopg2

    env = load_env_db()
    conn = psycopg2.connect(
        host=args.db_host,
        port=int(args.db_port),
        user=env["DB_USER"],
        password=env["DB_PASSWORD"],
        dbname=env["DB_NAME"],
        connect_timeout=30,
        keepalives=1,
        keepalives_idle=30,
        keepalives_interval=10,
        keepalives_count=5,
    )
    cur = conn.cursor()
    cur.execute("DELETE FROM building_footprints_abuja WHERE source_version = %s", (args.source_version,))
    print(f"deleted {cur.rowcount}", flush=True)
    conn.commit()

    cur.execute(
        """
        CREATE TEMP TABLE _gj_stage (
            geojson text NOT NULL,
            confidence double precision NOT NULL,
            area_in_meters double precision
        ) ON COMMIT PRESERVE ROWS
        """
    )
    conn.commit()

    buf = io.StringIO()
    staged = 0
    inserted_total = 0
    skipped = 0
    cities_only = not args.wide_aoi

    def flush():
        nonlocal buf, staged, inserted_total
        if staged == 0:
            return
        buf.seek(0)
        cur.copy_expert(
            "COPY _gj_stage (geojson, confidence, area_in_meters) FROM STDIN WITH (FORMAT csv, DELIMITER E'\\t', QUOTE E'\\b')",
            buf,
        )
        cur.execute(
            """
            INSERT INTO building_footprints_abuja (geom, confidence, area_in_meters, source_version, plus_code)
            SELECT
              ST_GeogFromText('SRID=4326;' || ST_AsText(d.geom)),
              s.confidence,
              s.area_in_meters,
              %s,
              NULL
            FROM _gj_stage s
            CROSS JOIN LATERAL ST_Dump(
              ST_CollectionExtract(ST_MakeValid(ST_GeomFromGeoJSON(s.geojson)), 3)
            ) AS d
            WHERE GeometryType(d.geom) = 'POLYGON'
            """,
            (args.source_version,),
        )
        inserted_total += cur.rowcount
        cur.execute("TRUNCATE _gj_stage")
        conn.commit()
        print(f"  … staged={staged:,} inserted≈{inserted_total:,} skipped={skipped:,}", flush=True)
        buf = io.StringIO()
        staged = 0

    for feat in iter_features(args.geojsonl):
        geom = feat.get("geometry")
        if not geom:
            skipped += 1
            continue
        if cities_only and not geom_in_cities(geom):
            skipped += 1
            continue
        if geom.get("type") == "MultiPolygon":
            geom = {"type": "Polygon", "coordinates": geom["coordinates"][0]}
        if geom.get("type") != "Polygon":
            skipped += 1
            continue
        ring = geom["coordinates"][0]
        area = approx_area_m2(ring) if ring and len(ring) >= 4 else None
        geo = json.dumps(geom, separators=(",", ":")).replace("\t", " ").replace("\n", " ").replace("\r", " ")
        area_s = "" if area is None else str(area)
        buf.write(f"{geo}\t1.0\t{area_s}\n")
        staged += 1
        if staged >= args.copy_chunk:
            flush()

    flush()
    cur.execute(
        "SELECT COUNT(*) FROM building_footprints_abuja WHERE source_version = %s",
        (args.source_version,),
    )
    print(f"==> Done table={cur.fetchone()[0]:,}", flush=True)
    cur.execute("ANALYZE building_footprints_abuja")
    conn.commit()
    cur.close()
    conn.close()


if __name__ == "__main__":
    main()
