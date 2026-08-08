#!/usr/bin/env python3
"""
Fast COPY-based loader for Microsoft footprints (city cores by default).

Creates a temp staging table, COPY geojson text rows, then INSERT…SELECT into
building_footprints_abuja. Much more durable than per-batch execute_values
over Cloud SQL Auth Proxy.

Usage:
  python3 scripts/geo/copy_load_ms_footprints.py \\
      --tiles-dir ../../data/geo/ms/tiles \\
      --db-host 127.0.0.1 --db-port 5434 \\
      --source-version ms_global_ml_202602
"""

from __future__ import annotations

import argparse
import io
import json
import os
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from convert_ms_footprints import (  # noqa: E402
    ensure_psycopg2,
    iter_ms_features,
    load_env_db,
)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tiles-dir", type=Path, required=True)
    ap.add_argument("--source-version", default="ms_global_ml_202602")
    ap.add_argument("--wide-aoi", action="store_true")
    ap.add_argument("--db-host", default="127.0.0.1")
    ap.add_argument("--db-port", default="5434")
    ap.add_argument("--copy-chunk", type=int, default=50000, help="Rows per COPY round")
    args = ap.parse_args()

    ensure_psycopg2()
    import psycopg2

    env = load_env_db()
    user = env.get("DB_USER")
    password = env.get("DB_PASSWORD")
    dbname = env.get("DB_NAME")
    conn = psycopg2.connect(
        host=args.db_host,
        port=int(args.db_port),
        user=user,
        password=password,
        dbname=dbname,
        connect_timeout=30,
        keepalives=1,
        keepalives_idle=30,
        keepalives_interval=10,
        keepalives_count=5,
    )
    conn.autocommit = False
    cur = conn.cursor()

    print(f"==> Reset source_version={args.source_version}")
    cur.execute("DELETE FROM building_footprints_abuja WHERE source_version = %s", (args.source_version,))
    print(f"    deleted {cur.rowcount}")
    conn.commit()

    cur.execute(
        """
        CREATE TEMP TABLE _ms_stage (
            geojson text NOT NULL,
            confidence double precision NOT NULL,
            area_in_meters double precision
        ) ON COMMIT PRESERVE ROWS
        """
    )
    conn.commit()

    cities_only = not args.wide_aoi
    buf = io.StringIO()
    staged = 0
    inserted_total = 0

    def flush_copy():
        nonlocal buf, staged, inserted_total
        if staged == 0:
            return
        buf.seek(0)
        cur.copy_expert(
            "COPY _ms_stage (geojson, confidence, area_in_meters) FROM STDIN WITH (FORMAT csv, DELIMITER E'\\t', QUOTE E'\\b')",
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
            FROM _ms_stage s
            CROSS JOIN LATERAL ST_Dump(
              ST_CollectionExtract(ST_MakeValid(ST_GeomFromGeoJSON(s.geojson)), 3)
            ) AS d
            WHERE GeometryType(d.geom) = 'POLYGON'
            """,
            (args.source_version,),
        )
        inserted_total += cur.rowcount
        cur.execute("TRUNCATE _ms_stage")
        conn.commit()
        print(f"  … COPY flush staged={staged:,} table_inserted≈{inserted_total:,}", flush=True)
        buf = io.StringIO()
        staged = 0

    # Use a rare quote char so GeoJSON commas don't break CSV; we escape tabs/newlines.
    for feat in iter_ms_features(args.tiles_dir, cities_only=cities_only):
        geom = feat["geometry"]
        if geom.get("type") == "MultiPolygon":
            geom = {"type": "Polygon", "coordinates": geom["coordinates"][0]}
        if geom.get("type") != "Polygon":
            continue
        props = feat["properties"]
        geo = json.dumps(geom, separators=(",", ":")).replace("\t", " ").replace("\n", " ").replace("\r", " ")
        area = props.get("area_in_meters")
        area_s = "" if area is None else str(area)
        buf.write(f"{geo}\t{props['confidence']}\t{area_s}\n")
        staged += 1
        if staged >= args.copy_chunk:
            flush_copy()

    flush_copy()

    cur.execute(
        "SELECT COUNT(*) FROM building_footprints_abuja WHERE source_version = %s",
        (args.source_version,),
    )
    count = cur.fetchone()[0]
    cur.execute("ANALYZE building_footprints_abuja")
    conn.commit()
    print(f"==> Done. table_count={count:,}")
    cur.close()
    conn.close()


if __name__ == "__main__":
    main()
