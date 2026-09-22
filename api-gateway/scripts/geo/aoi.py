"""Shared AOI for Abuja + Kaduna + Minna verification footprint loads."""

# Combined bbox covering FCT residential, Kaduna city, Minna (with margin).
# Used to select Microsoft tiles / Geofabrik extract windows.
AOI = {
    "min_lon": 6.40,
    "min_lat": 8.80,
    "max_lon": 7.70,
    "max_lat": 10.70,
}

# Named city boxes (west, south, east, north) — preferred for PostGIS loads
# so we don't ingest ~2M MS footprints from the wide tile AOI.
CITY_BBOXES = {
    "abuja": (7.25, 8.85, 7.65, 9.25),
    "kaduna": (7.35, 10.40, 7.55, 10.65),
    "minna": (6.45, 9.55, 6.65, 9.70),
}


def point_in_aoi(lon: float, lat: float, aoi=None) -> bool:
    a = aoi or AOI
    return a["min_lon"] <= lon <= a["max_lon"] and a["min_lat"] <= lat <= a["max_lat"]


def point_in_cities(lon: float, lat: float, cities=None) -> bool:
    boxes = cities if cities is not None else CITY_BBOXES.values()
    for west, south, east, north in boxes:
        if west <= lon <= east and south <= lat <= north:
            return True
    return False


def ring_centroid(ring):
    n = len(ring) - 1 if len(ring) > 1 else len(ring)
    if n <= 0:
        return None
    sx = sum(p[0] for p in ring[:n])
    sy = sum(p[1] for p in ring[:n])
    return sx / n, sy / n


def geom_in_aoi(geom: dict, aoi=None) -> bool:
    """True if polygon centroid falls inside AOI (fast filter for tile spills)."""
    if not geom:
        return False
    gtype = geom.get("type")
    coords = geom.get("coordinates")
    if gtype == "Polygon" and coords:
        c = ring_centroid(coords[0])
        return bool(c) and point_in_aoi(c[0], c[1], aoi)
    if gtype == "MultiPolygon" and coords:
        c = ring_centroid(coords[0][0])
        return bool(c) and point_in_aoi(c[0], c[1], aoi)
    return False


def geom_in_cities(geom: dict, cities=None) -> bool:
    if not geom:
        return False
    gtype = geom.get("type")
    coords = geom.get("coordinates")
    if gtype == "Polygon" and coords:
        c = ring_centroid(coords[0])
        return bool(c) and point_in_cities(c[0], c[1], cities)
    if gtype == "MultiPolygon" and coords:
        c = ring_centroid(coords[0][0])
        return bool(c) and point_in_cities(c[0], c[1], cities)
    return False
