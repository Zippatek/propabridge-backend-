#!/usr/bin/env python3
"""
Load Overture buildings GeoJSONL into building_footprints_abuja.

Usage:
  python3 scripts/geo/load_overture_footprints.py \\
      --geojsonl ../../data/geo/overture/buildings_aoi.geojsonl \\
      --db-host 127.0.0.1 --db-port 5434 \\
      --source-version overture_2026_07
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
from aoi import geom_in_aoi, geom_in_cities  # noqa: E402


def load_env_db():
    env_path = SCRIPT_DIR.parent.parent / ".env"
    vals = {}
    if not env_path.exists():
        return vals
    for line in env_path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        v = v.strip()
        if (v.startswith('"') and v.endswith('"')) or (v.startswith("'") and v.endswith("'")):
            v = v[1:-1]
        vals[k] = v
    return vals


def ensure_psycopg2():
    try:
        import psycopg2  # noqa: F401
        return
    except ImportError:
        pass
    import subprocess

    venv = SCRIPT_DIR / ".venv"
    py = venv / "bin" / "python"
    if not py.exists():
        subprocess.check_call([sys.executable, "-m", "venv", str(venv)])
    subprocess.check_call([str(venv / "bin" / "pip"), "install", "-q", "psycopg2-binary"])
    os.execv(str(py), [str(py), *sys.argv])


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
            # geojsonseq may prefix with RS (\x1e)
            if line.startswith("\x1e"):
                line = line[1:]
            obj = json.loads(line)
            if obj.get("type") == "Feature":
                yield obj
            elif obj.get("type") == "FeatureCollection":
                for f in obj.get("features") or []:
                    yield f


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--geojsonl", type=Path, required=True)
    ap.add_argument("--source-version", default="overture_2026_07")
    ap.add_argument("--db-host", default="127.0.0.1")
    ap.add_argument("--db-port", default="5434")
    ap.add_argument("--db-user", default=None)
    ap.add_argument("--db-password", default=None)
    ap.add_argument("--db-name", default=None)
    ap.add_argument("--batch-size", type=int, default=2000)
    ap.add_argument("--clip-aoi", action="store_true", default=True)
    ap.add_argument("--cities-only", action="store_true", default=True,
                    help="Clip to Abuja/Kaduna/Minna city cores (default)")
    ap.add_argument("--wide-aoi", action="store_true", help="Use wide AOI instead of city cores")
    args = ap.parse_args()
    if args.wide_aoi:
        args.cities_only = False

    ensure_psycopg2()
    import psycopg2
    from psycopg2.extras import execute_values

    env = load_env_db()
    user = args.db_user or env.get("DB_USER")
    password = args.db_password or env.get("DB_PASSWORD")
    dbname = args.db_name or env.get("DB_NAME")
    if not all([user, password, dbname]):
        raise SystemExit("DB credentials missing")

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
    cur = conn.cursor()
    cur.execute("DELETE FROM building_footprints_abuja WHERE source_version = %s", (args.source_version,))
    print(f"deleted prior {cur.rowcount} for {args.source_version}")
    conn.commit()

    insert_sql = """
        INSERT INTO building_footprints_abuja (geom, confidence, area_in_meters, source_version, plus_code)
        SELECT
          ST_GeogFromText('SRID=4326;' || ST_AsText(ST_MakeValid(ST_GeomFromGeoJSON(v.geojson)))),
          v.confidence,
          v.area_in_meters,
          v.source_version,
          NULL
        FROM (VALUES %s) AS v(geojson, confidence, area_in_meters, source_version)
        WHERE ST_GeometryType(ST_MakeValid(ST_GeomFromGeoJSON(v.geojson))) IN ('ST_Polygon', 'ST_MultiPolygon')
    """

    batch = []
    total = 0
    skipped = 0

    def flush(batch_rows):
        nonlocal total, skipped
        if not batch_rows:
            return
        try:
            execute_values(cur, insert_sql, batch_rows, page_size=len(batch_rows))
            total += len(batch_rows)
            conn.commit()
        except Exception as e:
            conn.rollback()
            print(f"  warn: batch failed ({e}); row-by-row", flush=True)
            single_sql = """
                INSERT INTO building_footprints_abuja (geom, confidence, area_in_meters, source_version, plus_code)
                SELECT
                  ST_GeogFromText('SRID=4326;' || ST_AsText(ST_MakeValid(ST_GeomFromGeoJSON(%s)))),
                  %s, %s, %s, NULL
                WHERE ST_GeometryType(ST_MakeValid(ST_GeomFromGeoJSON(%s))) IN ('ST_Polygon', 'ST_MultiPolygon')
            """
            for row in batch_rows:
                try:
                    cur.execute(single_sql, (row[0], row[1], row[2], row[3], row[0]))
                    if cur.rowcount:
                        total += 1
                    else:
                        skipped += 1
                    conn.commit()
                except Exception:
                    conn.rollback()
                    skipped += 1
        if total % 10000 < args.batch_size:
            print(f"  … {total:,} skipped={skipped:,}", flush=True)

    for feat in iter_features(args.geojsonl):
        geom = feat.get("geometry")
        if not geom:
            skipped += 1
            continue
        if args.cities_only:
            if not geom_in_cities(geom):
                skipped += 1
                continue
        elif args.clip_aoi and not geom_in_aoi(geom):
            skipped += 1
            continue
        if geom.get("type") == "MultiPolygon":
            geom = {"type": "Polygon", "coordinates": geom["coordinates"][0]}
        if geom.get("type") != "Polygon":
            skipped += 1
            continue
        ring = geom["coordinates"][0]
        area = approx_area_m2(ring) if ring and len(ring) >= 4 else None
        # Overture / OSM confidence varies; default high so pipeline filter keeps them
        conf = 1.0
        props = feat.get("properties") or {}
        if props.get("confidence") is not None:
            try:
                conf = float(props["confidence"])
                if conf < 0:
                    conf = 1.0
            except (TypeError, ValueError):
                conf = 1.0
        batch.append((json.dumps(geom), conf, area, args.source_version))
        if len(batch) >= args.batch_size:
            flush(batch)
            batch = []

    flush(batch)

    conn.commit()
    cur.execute(
        "SELECT COUNT(*) FROM building_footprints_abuja WHERE source_version = %s",
        (args.source_version,),
    )
    print(f"done inserted≈{total:,} skipped={skipped:,} table={cur.fetchone()[0]:,}")
    cur.execute("ANALYZE building_footprints_abuja;")
    conn.commit()
    cur.close()
    conn.close()


if __name__ == "__main__":
    main()
