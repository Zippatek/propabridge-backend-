/**
 * Geometry primitives for landmark-relative resolution.
 *
 * Everything here is pure and synchronous so the relation-word rules can be
 * unit tested without a database or a network call.
 *
 * A "region" is the set of places a property could be, given one landmark and
 * one relation word. Regions expose the same four things:
 *
 *   contains(lat, lng)  → is this point inside?
 *   bbox                → { minLat, maxLat, minLng, maxLng } for cheap prefilters
 *   areaM2()            → how much ground the region covers
 *   describe()          → internal label, never customer copy
 *
 * The area of a region IS the error radius we are entitled to quote. A region
 * that covers half a district is not a pin, and the tier logic reads areaM2()
 * to refuse to say more than the geometry supports.
 */

'use strict';

const EARTH_R = 6371000;

const toRad = (d) => (Number(d) * Math.PI) / 180;
const toDeg = (r) => (Number(r) * 180) / Math.PI;

/** Great-circle distance in metres. */
function haversineM(lat1, lng1, lat2, lng2) {
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Initial compass bearing from A to B, degrees clockwise from north. */
function bearingDeg(lat1, lng1, lat2, lng2) {
    const p1 = toRad(lat1);
    const p2 = toRad(lat2);
    const dl = toRad(lng2 - lng1);
    const y = Math.sin(dl) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** Move `distanceM` from a point along `bearing` degrees. */
function destination(lat, lng, bearing, distanceM) {
    const d = distanceM / EARTH_R;
    const b = toRad(bearing);
    const p1 = toRad(lat);
    const l1 = toRad(lng);
    const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
    const l2 =
        l1 +
        Math.atan2(
            Math.sin(b) * Math.sin(d) * Math.cos(p1),
            Math.cos(d) - Math.sin(p1) * Math.sin(p2),
        );
    return { lat: toDeg(p2), lng: ((toDeg(l2) + 540) % 360) - 180 };
}

/** Metres per degree of longitude shrinks with latitude; latitude is ~constant. */
function metresPerDegLat() {
    return (Math.PI * EARTH_R) / 180;
}

function metresPerDegLng(lat) {
    return ((Math.PI * EARTH_R) / 180) * Math.cos(toRad(lat));
}

/**
 * Project lat/lng into a local flat plane in metres, centred on `origin`.
 * Over the few hundred metres a relation region spans, the error is negligible
 * and the side-of-road arithmetic becomes ordinary 2-D vector maths.
 */
function toLocalXY(origin, lat, lng) {
    return {
        x: (Number(lng) - origin.lng) * metresPerDegLng(origin.lat),
        y: (Number(lat) - origin.lat) * metresPerDegLat(),
    };
}

function fromLocalXY(origin, x, y) {
    return {
        lat: origin.lat + y / metresPerDegLat(),
        lng: origin.lng + x / metresPerDegLng(origin.lat),
    };
}

function bboxAround(lat, lng, radiusM) {
    const dLat = radiusM / metresPerDegLat();
    const dLng = radiusM / Math.max(1, metresPerDegLng(lat));
    return {
        minLat: lat - dLat,
        maxLat: lat + dLat,
        minLng: lng - dLng,
        maxLng: lng + dLng,
    };
}

function bboxIntersect(a, b) {
    if (!a) return b;
    if (!b) return a;
    return {
        minLat: Math.max(a.minLat, b.minLat),
        maxLat: Math.min(a.maxLat, b.maxLat),
        minLng: Math.max(a.minLng, b.minLng),
        maxLng: Math.min(a.maxLng, b.maxLng),
    };
}

function bboxIsEmpty(b) {
    return !b || b.minLat >= b.maxLat || b.minLng >= b.maxLng;
}

/** Ray casting on a GeoJSON ring of [lng, lat] pairs. */
function pointInRing(lat, lng, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i][0];
        const yi = ring[i][1];
        const xj = ring[j][0];
        const yj = ring[j][1];
        const straddles = yi > lat !== yj > lat;
        if (straddles && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
            inside = !inside;
        }
    }
    return inside;
}

/** Point in GeoJSON Polygon or MultiPolygon, honouring holes. */
function pointInPolygon(lat, lng, geometry) {
    if (!geometry) return false;
    const polys =
        geometry.type === 'MultiPolygon'
            ? geometry.coordinates
            : geometry.type === 'Polygon'
              ? [geometry.coordinates]
              : [];
    for (const rings of polys) {
        if (!rings || !rings.length) continue;
        if (!pointInRing(lat, lng, rings[0])) continue;
        let inHole = false;
        for (let h = 1; h < rings.length; h++) {
            if (pointInRing(lat, lng, rings[h])) {
                inHole = true;
                break;
            }
        }
        if (!inHole) return true;
    }
    return false;
}

function geometryBbox(geometry) {
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLng = Infinity;
    let maxLng = -Infinity;
    const walk = (coords) => {
        if (!Array.isArray(coords)) return;
        if (typeof coords[0] === 'number') {
            const [lng, lat] = coords;
            if (lat < minLat) minLat = lat;
            if (lat > maxLat) maxLat = lat;
            if (lng < minLng) minLng = lng;
            if (lng > maxLng) maxLng = lng;
            return;
        }
        for (const c of coords) walk(c);
    };
    walk(geometry && geometry.coordinates);
    if (!Number.isFinite(minLat)) return null;
    return { minLat, maxLat, minLng, maxLng };
}

/** Shoelace area in m² for a ring of [lng, lat] pairs. */
function ringAreaM2(ring) {
    if (!Array.isArray(ring) || ring.length < 4) return 0;
    const origin = { lat: ring[0][1], lng: ring[0][0] };
    let sum = 0;
    for (let i = 0; i < ring.length - 1; i++) {
        const a = toLocalXY(origin, ring[i][1], ring[i][0]);
        const b = toLocalXY(origin, ring[i + 1][1], ring[i + 1][0]);
        sum += a.x * b.y - b.x * a.y;
    }
    return Math.abs(sum) / 2;
}

function polygonAreaM2(geometry) {
    if (!geometry) return 0;
    const polys =
        geometry.type === 'MultiPolygon'
            ? geometry.coordinates
            : geometry.type === 'Polygon'
              ? [geometry.coordinates]
              : [];
    let total = 0;
    for (const rings of polys) {
        if (!rings || !rings.length) continue;
        total += ringAreaM2(rings[0]);
        for (let h = 1; h < rings.length; h++) total -= ringAreaM2(rings[h]);
    }
    return Math.max(0, total);
}

function centroidOfRing(ring) {
    let sx = 0;
    let sy = 0;
    const n = ring.length > 1 ? ring.length - 1 : ring.length;
    for (let i = 0; i < n; i++) {
        sx += ring[i][0];
        sy += ring[i][1];
    }
    return { lat: sy / n, lng: sx / n };
}

function polygonCentroid(geometry) {
    if (!geometry) return null;
    const polys =
        geometry.type === 'MultiPolygon'
            ? geometry.coordinates
            : geometry.type === 'Polygon'
              ? [geometry.coordinates]
              : [];
    if (!polys.length || !polys[0].length) return null;
    return centroidOfRing(polys[0][0]);
}

/**
 * Shortest distance in metres from a point to a polyline of [lng, lat] pairs,
 * plus the closest point and the bearing of the segment that won.
 */
function distanceToPolyline(lat, lng, line) {
    const pts = Array.isArray(line) ? line : [];
    if (pts.length < 2) return null;
    const origin = { lat, lng };
    const p = { x: 0, y: 0 };
    let best = null;
    for (let i = 0; i < pts.length - 1; i++) {
        const a = toLocalXY(origin, pts[i][1], pts[i][0]);
        const b = toLocalXY(origin, pts[i + 1][1], pts[i + 1][0]);
        const vx = b.x - a.x;
        const vy = b.y - a.y;
        const len2 = vx * vx + vy * vy;
        let t = len2 === 0 ? 0 : ((p.x - a.x) * vx + (p.y - a.y) * vy) / len2;
        t = Math.max(0, Math.min(1, t));
        const cx = a.x + t * vx;
        const cy = a.y + t * vy;
        const d = Math.hypot(p.x - cx, p.y - cy);
        if (!best || d < best.distanceM) {
            best = {
                distanceM: d,
                closest: fromLocalXY(origin, cx, cy),
                segment: [pts[i], pts[i + 1]],
            };
        }
    }
    return best;
}

/**
 * Which side of a directed segment does a point fall on?
 * Returns +1, -1, or 0 when the point sits on the line.
 *
 * "Opposite the school" and "behind the school" both reduce to this sign test
 * against the fronting road, which is the only reason a relation word can mean
 * anything more precise than a circle.
 */
function sideOfSegment(segment, lat, lng) {
    if (!segment || segment.length < 2) return 0;
    const origin = { lat: segment[0][1], lng: segment[0][0] };
    const a = toLocalXY(origin, segment[0][1], segment[0][0]);
    const b = toLocalXY(origin, segment[1][1], segment[1][0]);
    const p = toLocalXY(origin, lat, lng);
    const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    if (Math.abs(cross) < 1e-9) return 0;
    return cross > 0 ? 1 : -1;
}

/** Signed perpendicular distance in metres from a point to a directed segment's line. */
function signedDistanceToSegmentLine(segment, lat, lng) {
    if (!segment || segment.length < 2) return 0;
    const origin = { lat: segment[0][1], lng: segment[0][0] };
    const a = toLocalXY(origin, segment[0][1], segment[0][0]);
    const b = toLocalXY(origin, segment[1][1], segment[1][0]);
    const p = toLocalXY(origin, lat, lng);
    const vx = b.x - a.x;
    const vy = b.y - a.y;
    const len = Math.hypot(vx, vy);
    if (len === 0) return 0;
    return ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / len;
}

/**
 * Monte-Carlo-free area estimate for an arbitrary `contains` predicate.
 * A deterministic grid keeps unit tests stable; 60×60 over the bbox is plenty
 * for the "is this region block-sized or district-sized" question we ask.
 */
function areaOfPredicate(bbox, contains, steps = 60) {
    if (bboxIsEmpty(bbox)) return 0;
    const latSpan = bbox.maxLat - bbox.minLat;
    const lngSpan = bbox.maxLng - bbox.minLng;
    const midLat = (bbox.minLat + bbox.maxLat) / 2;
    const cellM2 =
        ((latSpan / steps) * metresPerDegLat()) * ((lngSpan / steps) * metresPerDegLng(midLat));
    let hits = 0;
    for (let i = 0; i < steps; i++) {
        const lat = bbox.minLat + ((i + 0.5) / steps) * latSpan;
        for (let j = 0; j < steps; j++) {
            const lng = bbox.minLng + ((j + 0.5) / steps) * lngSpan;
            if (contains(lat, lng)) hits++;
        }
    }
    return Math.max(0, hits * cellM2);
}

/** A representative interior point, used only for internal logging and map chips. */
function representativePoint(bbox, contains, steps = 40) {
    if (bboxIsEmpty(bbox)) return null;
    const latSpan = bbox.maxLat - bbox.minLat;
    const lngSpan = bbox.maxLng - bbox.minLng;
    let sumLat = 0;
    let sumLng = 0;
    let hits = 0;
    for (let i = 0; i < steps; i++) {
        const lat = bbox.minLat + ((i + 0.5) / steps) * latSpan;
        for (let j = 0; j < steps; j++) {
            const lng = bbox.minLng + ((j + 0.5) / steps) * lngSpan;
            if (contains(lat, lng)) {
                sumLat += lat;
                sumLng += lng;
                hits++;
            }
        }
    }
    if (!hits) return null;
    return { lat: sumLat / hits, lng: sumLng / hits };
}

/** Radius in metres of a circle with the same area — how we quote uncertainty. */
function equivalentRadiusM(areaM2) {
    if (!Number.isFinite(areaM2) || areaM2 <= 0) return null;
    return Math.sqrt(areaM2 / Math.PI);
}

module.exports = {
    EARTH_R,
    toRad,
    toDeg,
    haversineM,
    bearingDeg,
    destination,
    metresPerDegLat,
    metresPerDegLng,
    toLocalXY,
    fromLocalXY,
    bboxAround,
    bboxIntersect,
    bboxIsEmpty,
    pointInRing,
    pointInPolygon,
    geometryBbox,
    ringAreaM2,
    polygonAreaM2,
    polygonCentroid,
    distanceToPolyline,
    sideOfSegment,
    signedDistanceToSegmentLine,
    areaOfPredicate,
    representativePoint,
    equivalentRadiusM,
};
