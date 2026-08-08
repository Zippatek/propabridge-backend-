#!/usr/bin/env python3
"""
Convert Microsoft GlobalML building footprint tiles (geojsonl in .csv.gz)
into a GeoJSON FeatureCollection clipped to the Propabridge AOI, then optionally
load into building_footprints_abuja with source_version=ms_global_ml_YYYYMM.

Microsoft tiles are one GeoJSON Feature per line inside gzip files listed in
dataset-links.csv (Location=Nigeria).

Usage:
  # Convert only (writes GeoJSON NDJSON or FeatureCollection)
  python3 scripts/geo/convert_ms_footprints.py \\
      --tiles-dir ../../data/geo/ms/tiles \\
      --out ../../data/geo/ms/aoi_buildings.geojsonl

  # Convert + load via Cloud SQL Auth Proxy on localhost:5434
  python3 scripts/geo/convert_ms_footprints.py \\
      --tiles-dir ../../data/geo/ms/tiles \\
      --load --db-host 127.0.0.1 --db-port 5434 \\
      --source-version ms_global_ml_202602

License: CDLA Permissive 2.0 — keep data/geo/attribution/MS_CDLA.txt
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import os
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
from aoi import AOI, geom_in_aoi, geom_in_cities  # noqa: E402


def load_env_db():
    """Parse api-gateway/.env without shell (passwords may contain backticks)."""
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


def approx_area_m2(ring) -> float:
    """Shoelace on WGS84 — good enough for small footprints."""
    R = 6371000.0
    to_rad = math.pi / 180.0
    area = 0.0
    for i in range(len(ring) - 1):
        x1, y1 = ring[i]
        x2, y2 = ring[i + 1]
        area += (x2 * to_rad - x1 * to_rad) * (2 + math.sin(y1 * to_rad) + math.sin(y2 * to_rad))
    return abs(area * R * R / 2.0)


def normalize_confidence(raw) -> float:
    """MS often ships confidence=-1 (unknown). Treat unknown as 1.0 so OB filter (>=0.7) keeps them."""
    try:
        c = float(raw)
    except (TypeError, ValueError):
        return 1.0
    if c < 0:
        return 1.0
    return max(0.0, min(1.0, c))


def iter_ms_features(tiles_dir: Path, cities_only: bool = True):
    files = sorted(tiles_dir.glob("*.csv.gz")) + sorted(tiles_dir.glob("*.geojsonl.gz"))
    if not files:
        raise SystemExit(f"No tiles found in {tiles_dir}")
    for path in files:
        with gzip.open(path, "rt", encoding="utf-8", errors="replace") as fh:
            for line_no, line in enumerate(fh, 1):
                line = line.strip()
                if not line:
                    continue
                try:
                    feat = json.loads(line)
                except json.JSONDecodeError:
                    print(f"warn: skip bad JSON {path.name}:{line_no}", file=sys.stderr)
                    continue
                geom = feat.get("geometry")
                if cities_only:
                    if not geom_in_cities(geom):
                        continue
                elif not geom_in_aoi(geom, AOI):
                    continue
                props = feat.get("properties") or {}
                ring = (geom.get("coordinates") or [[]])[0] if geom.get("type") == "Polygon" else None
                area = approx_area_m2(ring) if ring and len(ring) >= 4 else None
                yield {
                    "type": "Feature",
                    "geometry": geom,
                    "properties": {
                        "confidence": normalize_confidence(props.get("confidence")),
                        "area_in_meters": area,
                        "height_m": props.get("height"),
                        "source": "microsoft",
                        "tile": path.stem,
                    },
                }


def write_geojsonl(tiles_dir: Path, out_path: Path, cities_only: bool = True) -> int:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    n = 0
    with out_path.open("w", encoding="utf-8") as out:
        for feat in iter_ms_features(tiles_dir, cities_only=cities_only):
            out.write(json.dumps(feat, separators=(",", ":")) + "\n")
            n += 1
            if n % 50000 == 0:
                print(f"  … wrote {n:,} features", flush=True)
    return n


def ensure_psycopg2():
    try:
        import psycopg2  # noqa: F401
        from psycopg2.extras import execute_values  # noqa: F401
        return
    except ImportError:
        pass
    import subprocess

    venv = SCRIPT_DIR / ".venv"
    py = venv / "bin" / "python"
    if not py.exists():
        subprocess.check_call([sys.executable, "-m", "venv", str(venv)])
    subprocess.check_call([str(venv / "bin" / "pip"), "install", "-q", "psycopg2-binary"])
    # Re-exec under venv so imports resolve
    os.execv(str(py), [str(py), *sys.argv])


def load_to_postgis(tiles_dir: Path, source_version: str, db: dict, batch_size: int = 2000, cities_only: bool = True) -> int:
    ensure_psycopg2()
    import psycopg2
    from psycopg2.extras import execute_values

    conn = psycopg2.connect(
        host=db["host"],
        port=db["port"],
        user=db["user"],
        password=db["password"],
        dbname=db["dbname"],
        connect_timeout=30,
        keepalives=1,
        keepalives_idle=30,
        keepalives_interval=10,
        keepalives_count=5,
    )
    conn.autocommit = False
    cur = conn.cursor()
    print(f"==> Deleting prior rows for source_version={source_version}")
    cur.execute("DELETE FROM building_footprints_abuja WHERE source_version = %s", (source_version,))
    deleted = cur.rowcount
    conn.commit()
    print(f"    deleted {deleted}")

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

    def flush(batch_rows):
        """Insert one batch; on failure, fall back to row-by-row so bad geoms don't abort the load."""
        nonlocal total, skipped
        if not batch_rows:
            return
        try:
            execute_values(cur, insert_sql, batch_rows, page_size=len(batch_rows))
            total += len(batch_rows)
            conn.commit()
        except Exception as e:
            conn.rollback()
            print(f"  warn: batch failed ({e}); retrying row-by-row", flush=True)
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
        print(f"  … loaded {total:,} (skipped {skipped:,})", flush=True)

    batch = []
    total = 0
    skipped = 0
    for feat in iter_ms_features(tiles_dir, cities_only=cities_only):
        geom = feat["geometry"]
        # Collapse MultiPolygon rare cases: take first polygon only for POLYGON column
        if geom.get("type") == "MultiPolygon":
            if not geom.get("coordinates"):
                skipped += 1
                continue
            geom = {"type": "Polygon", "coordinates": geom["coordinates"][0]}
        if geom.get("type") != "Polygon":
            skipped += 1
            continue
        props = feat["properties"]
        batch.append(
            (
                json.dumps(geom),
                float(props["confidence"]),
                props.get("area_in_meters"),
                source_version,
            )
        )
        if len(batch) >= batch_size:
            flush(batch)
            batch = []

    flush(batch)

    cur.execute(
        "SELECT COUNT(*) FROM building_footprints_abuja WHERE source_version = %s",
        (source_version,),
    )
    count = cur.fetchone()[0]
    cur.execute("ANALYZE building_footprints_abuja;")
    conn.commit()
    cur.close()
    conn.close()
    print(f"==> Done. inserted≈{total:,} skipped={skipped:,} table_count={count:,}")
    return count


def main():
    ap = argparse.ArgumentParser(description="Convert/load Microsoft GlobalML footprints for Propabridge AOI")
    ap.add_argument("--tiles-dir", type=Path, required=True)
    ap.add_argument("--out", type=Path, help="Write AOI-clipped GeoJSONL")
    ap.add_argument("--load", action="store_true", help="Load into PostGIS building_footprints_abuja")
    ap.add_argument("--source-version", default="ms_global_ml_202602")
    ap.add_argument("--wide-aoi", action="store_true",
                    help="Use wide tile AOI (~2M buildings) instead of city cores (default)")
    ap.add_argument("--db-host", default=os.environ.get("DB_HOST", "127.0.0.1"))
    ap.add_argument("--db-port", default=os.environ.get("DB_PORT", "5434"))
    ap.add_argument("--db-user", default=None)
    ap.add_argument("--db-password", default=None)
    ap.add_argument("--db-name", default=None)
    args = ap.parse_args()

    if not args.out and not args.load:
        ap.error("Specify --out and/or --load")

    cities_only = not args.wide_aoi

    if args.out:
        print(f"==> Writing GeoJSONL -> {args.out} (cities_only={cities_only})")
        n = write_geojsonl(args.tiles_dir, args.out, cities_only=cities_only)
        print(f"==> Wrote {n:,} features")

    if args.load:
        env = load_env_db()
        db = {
            "host": args.db_host,
            "port": int(args.db_port),
            "user": args.db_user or env.get("DB_USER") or os.environ.get("DB_USER"),
            "password": args.db_password or env.get("DB_PASSWORD") or os.environ.get("DB_PASSWORD"),
            "dbname": args.db_name or env.get("DB_NAME") or os.environ.get("DB_NAME"),
        }
        if not all([db["user"], db["password"], db["dbname"]]):
            raise SystemExit("DB credentials missing (pass --db-* or set api-gateway/.env)")
        print(f"==> Loading into {db['host']}:{db['port']}/{db['dbname']} as {db['user']} (cities_only={cities_only})")
        load_to_postgis(args.tiles_dir, args.source_version, db, cities_only=cities_only)


if __name__ == "__main__":
    main()
