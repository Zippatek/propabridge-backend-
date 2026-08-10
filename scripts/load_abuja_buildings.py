#!/usr/bin/env python3
"""
Download Google Open Buildings v3 tile 105 (covers Nigeria/FCT),
filter to Abuja FCT bounding box, and bulk-insert into PostGIS.

No Earth Engine or ogr2ogr required — pure Python.

Usage:
    python3 scripts/load_abuja_buildings.py

Env vars (or edit the constants below):
    DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME
"""

import csv
import gzip
import os
import sys
import requests
import psycopg2
import psycopg2.extras

# ── Config ─────────────────────────────────────────────────────────────────────

TILE_URL = "https://storage.googleapis.com/open-buildings-data/v3/polygons_s2_level_4_gzip/105_buildings.csv.gz"

# FCT bounding box
LAT_MIN, LAT_MAX = 8.40, 9.40
LNG_MIN, LNG_MAX = 6.75, 7.85

MIN_CONFIDENCE = 0.70

DB_HOST     = os.environ.get("DB_HOST",     "34.72.167.43")
DB_PORT     = int(os.environ.get("DB_PORT", "5432"))
DB_USER     = os.environ.get("DB_USER",     "propabridge_user")
DB_PASSWORD = os.environ.get("DB_PASSWORD", "m4o.q-J%C1t-2`vM")
DB_NAME     = os.environ.get("DB_NAME",     "propabridge_db")

BATCH_SIZE = 2000

# ── Connect ────────────────────────────────────────────────────────────────────

print("[db] Connecting …")
conn = psycopg2.connect(
    host=DB_HOST, port=DB_PORT, user=DB_USER,
    password=DB_PASSWORD, dbname=DB_NAME,
    connect_timeout=15,
)
conn.autocommit = False
cur = conn.cursor()

# Ensure table exists (idempotent)
cur.execute("""
    CREATE EXTENSION IF NOT EXISTS postgis;
    CREATE TABLE IF NOT EXISTS building_footprints_abuja (
        id             BIGSERIAL PRIMARY KEY,
        geom           GEOGRAPHY(POLYGON, 4326) NOT NULL,
        confidence     NUMERIC(4,3) NOT NULL DEFAULT 0.0,
        area_in_meters NUMERIC,
        source_version VARCHAR NOT NULL DEFAULT 'v3_2023',
        plus_code      VARCHAR
    );
    CREATE INDEX IF NOT EXISTS idx_bfa_geom ON building_footprints_abuja USING GIST (geom);
    CREATE INDEX IF NOT EXISTS idx_bfa_confidence ON building_footprints_abuja (confidence);
""")
conn.commit()

print("[db] Truncating existing footprints …")
cur.execute("TRUNCATE building_footprints_abuja RESTART IDENTITY;")
conn.commit()

# ── Stream download ────────────────────────────────────────────────────────────

print(f"[dl] Streaming tile 105 from Google Open Buildings v3 (~2.4 GB) …")
print(f"     This will filter to FCT bbox and insert directly into PostGIS.")
print(f"     Expected: ~50k–200k buildings. May take 10–30 min depending on connection.")
print()

inserted = 0
skipped  = 0
batch    = []

def flush_batch(batch):
    psycopg2.extras.execute_values(
        cur,
        """
        INSERT INTO building_footprints_abuja
            (geom, confidence, area_in_meters, source_version, plus_code)
        VALUES %s
        """,
        batch,
        template="(ST_GeogFromText(%s), %s, %s, 'v3_2023', %s)",
    )
    conn.commit()

response = requests.get(TILE_URL, stream=True, timeout=60, headers={"User-Agent": "propabridge/1.0"})
response.raise_for_status()

with gzip.open(response.raw, "rt", encoding="utf-8") as gz:
    reader = csv.DictReader(gz)
    for row in reader:
        try:
            lat = float(row["latitude"])
            lng = float(row["longitude"])
            conf = float(row["confidence"])
        except (KeyError, ValueError):
            skipped += 1
            continue

        # Filter to FCT bbox and confidence threshold
        if not (LAT_MIN <= lat <= LAT_MAX and LNG_MIN <= lng <= LNG_MAX):
            skipped += 1
            continue
        if conf < MIN_CONFIDENCE:
            skipped += 1
            continue

        wkt = row.get("geometry", "").strip()
        if not wkt.startswith("POLYGON"):
            skipped += 1
            continue

        area = row.get("area_in_meters", None) or None
        plus_code = row.get("full_plus_code", None) or None

        batch.append((wkt, conf, area, plus_code))

        if len(batch) >= BATCH_SIZE:
            flush_batch(batch)
            inserted += len(batch)
            batch = []
            print(f"  inserted {inserted:,} …", end="\r", flush=True)

if batch:
    flush_batch(batch)
    inserted += len(batch)

print(f"\n[done] Inserted {inserted:,} buildings into building_footprints_abuja.")
print(f"       Skipped {skipped:,} rows (outside FCT, low confidence, or bad geometry).")

cur.execute("ANALYZE building_footprints_abuja;")
conn.commit()
cur.close()
conn.close()
print("[db] ANALYZE complete. Done.")
