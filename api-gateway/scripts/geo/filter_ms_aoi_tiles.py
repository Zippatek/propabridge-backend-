#!/usr/bin/env python3
"""Filter Microsoft GlobalML dataset-links.csv to Nigeria tiles intersecting AOI."""

from __future__ import annotations

import argparse
import csv
import math
from pathlib import Path

from aoi import AOI


def quadkey_to_tile(qk: str):
    x = y = 0
    z = len(qk)
    for i, c in enumerate(qk):
        mask = 1 << (z - 1 - i)
        if c == "1":
            x |= mask
        elif c == "2":
            y |= mask
        elif c == "3":
            x |= mask
            y |= mask
        elif c != "0":
            raise ValueError(qk)
    return x, y, z


def tile_bounds(x, y, z):
    n = 2.0**z
    lon_min = x / n * 360.0 - 180.0
    lon_max = (x + 1) / n * 360.0 - 180.0

    def merc_lat(ty):
        return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * ty / n))))

    lat_max = merc_lat(y)
    lat_min = merc_lat(y + 1)
    return lon_min, lat_min, lon_max, lat_max


def intersects(a, b):
    return not (a[2] < b[0] or b[2] < a[0] or a[3] < b[1] or b[3] < a[1])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--location", default="Nigeria")
    args = ap.parse_args()

    aoi_box = (AOI["min_lon"], AOI["min_lat"], AOI["max_lon"], AOI["max_lat"])
    kept = []
    with args.manifest.open(newline="") as f:
        for row in csv.DictReader(f):
            loc = (row.get("Location") or "").strip()
            if loc.lower() != args.location.lower():
                continue
            box = tile_bounds(*quadkey_to_tile(row["QuadKey"]))
            if intersects(box, aoi_box):
                kept.append(row)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("w", newline="") as f:
        if not kept:
            raise SystemExit("No AOI tiles matched — check Location filter / AOI")
        w = csv.DictWriter(f, fieldnames=kept[0].keys())
        w.writeheader()
        w.writerows(kept)
    print(f"Wrote {len(kept)} AOI tiles -> {args.out}")


if __name__ == "__main__":
    main()
