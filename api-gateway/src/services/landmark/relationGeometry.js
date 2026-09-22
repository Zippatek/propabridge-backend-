/**
 * Relation word → geometry.
 *
 * Nigerian adverts are landmark-relative: "along the American International
 * School road", "opposite the filling station", "behind Durumi Market". Those
 * words carry real geometric meaning and collapsing them all into a circle
 * around the landmark throws that meaning away.
 *
 *   along X road   → the road POLYLINE buffered by ~60 m, not a blob on the name
 *   opposite/facing→ a 20–120 m annulus, restricted to the far side of the road
 *   behind         → a 30–250 m annulus, excluding the road-frontage side
 *   near / by      → a 500 m circle, and the answer is capped at block tier
 *
 * Two or more landmarks INTERSECT. The intersection is usually far smaller than
 * either region, and its area is the honest error radius — we quote that number
 * rather than pretending to a pin.
 *
 * Every region degrades safely. If we cannot find the fronting road we keep the
 * full annulus and set `side_known: false`, which widens the area and therefore
 * lowers the tier. We never guess a side.
 */

'use strict';

const {
    haversineM,
    bboxAround,
    bboxIntersect,
    bboxIsEmpty,
    geometryBbox,
    pointInPolygon,
    distanceToPolyline,
    sideOfSegment,
    signedDistanceToSegmentLine,
    areaOfPredicate,
    representativePoint,
    equivalentRadiusM,
} = require('./geo');

/** Relation words we understand, normalised to a canonical key. */
const RELATION_ALIASES = {
    along: 'along',
    off: 'along',
    on: 'along',
    opposite: 'opposite',
    facing: 'opposite',
    'directly opposite': 'opposite',
    across: 'opposite',
    'across from': 'opposite',
    behind: 'behind',
    'at the back of': 'behind',
    back: 'behind',
    near: 'near',
    by: 'near',
    beside: 'near',
    'close to': 'near',
    around: 'near',
};

const RELATION_PARAMS = {
    along: { bufferM: 60, capTier: 'street' },
    opposite: { innerM: 20, outerM: 120, capTier: 'street' },
    behind: { innerM: 30, outerM: 250, capTier: 'block' },
    near: { radiusM: 500, capTier: 'block' },
    // No relation word at all — the landmark name alone tells us very little.
    unspecified: { radiusM: 400, capTier: 'block' },
};

/** Tier ceilings, weakest last. A region may never promote past its own cap. */
const TIER_ORDER = ['rooftop', 'street', 'block', 'district', 'unresolved'];

function normalizeRelation(word) {
    const w = String(word || '')
        .toLowerCase()
        .replace(/[^a-z\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!w) return 'unspecified';
    if (RELATION_ALIASES[w]) return RELATION_ALIASES[w];
    // "just behind", "directly facing", "right opposite"
    for (const key of Object.keys(RELATION_ALIASES)) {
        if (new RegExp(`(^|\\s)${key}(\\s|$)`).test(w)) return RELATION_ALIASES[key];
    }
    return 'unspecified';
}

/** The weaker (later) of two tier caps. */
function weakerTier(a, b) {
    const ia = TIER_ORDER.indexOf(a);
    const ib = TIER_ORDER.indexOf(b);
    if (ia < 0) return b;
    if (ib < 0) return a;
    return TIER_ORDER[Math.max(ia, ib)];
}

function finalizeRegion(region) {
    if (bboxIsEmpty(region.bbox)) {
        return { ...region, empty: true, area_m2: 0, radius_m: null, centre: null };
    }
    const area = areaOfPredicate(region.bbox, region.contains);
    const centre = representativePoint(region.bbox, region.contains);
    return {
        ...region,
        empty: area <= 0 || !centre,
        area_m2: Math.round(area),
        radius_m: area > 0 ? Math.round(equivalentRadiusM(area)) : null,
        centre,
    };
}

/**
 * "along X road" — buffer the road centreline, not the landmark point.
 *
 * @param {Array<Array<number>>} line  polyline of [lng, lat]
 */
function alongRoadRegion(line, { bufferM = RELATION_PARAMS.along.bufferM, name = null } = {}) {
    const pts = Array.isArray(line) ? line.filter((p) => Array.isArray(p) && p.length >= 2) : [];
    if (pts.length < 2) {
        return {
            relation: 'along',
            empty: true,
            reason: 'no_road_polyline',
            cap_tier: 'block',
            area_m2: 0,
            radius_m: null,
            centre: null,
            contains: () => false,
            bbox: null,
        };
    }
    let bbox = null;
    for (const [lng, lat] of pts) {
        bbox = bbox
            ? bboxUnion(bbox, bboxAround(lat, lng, bufferM))
            : bboxAround(lat, lng, bufferM);
    }
    const contains = (lat, lng) => {
        const hit = distanceToPolyline(lat, lng, pts);
        return Boolean(hit && hit.distanceM <= bufferM);
    };
    return finalizeRegion({
        relation: 'along',
        landmark_name: name,
        buffer_m: bufferM,
        cap_tier: RELATION_PARAMS.along.capTier,
        side_known: true,
        contains,
        bbox,
    });
}

function bboxUnion(a, b) {
    if (!a) return b;
    if (!b) return a;
    return {
        minLat: Math.min(a.minLat, b.minLat),
        maxLat: Math.max(a.maxLat, b.maxLat),
        minLng: Math.min(a.minLng, b.minLng),
        maxLng: Math.max(a.maxLng, b.maxLng),
    };
}

/**
 * "opposite X" / "facing X" — across the fronting road from the landmark.
 *
 * The dividing line is the ROAD. Keep the annulus ring around the landmark, but
 * only the half that falls on the other side of the road from the landmark
 * itself. With no road we keep the whole ring and flag it.
 */
function oppositeRegion(landmark, { frontingRoad = null, innerM, outerM } = {}) {
    const inner = innerM ?? RELATION_PARAMS.opposite.innerM;
    const outer = outerM ?? RELATION_PARAMS.opposite.outerM;
    const bbox = bboxAround(landmark.lat, landmark.lng, outer);

    const road = usableRoad(frontingRoad, landmark);
    const landmarkSide = road ? sideOfSegment(road.segment, landmark.lat, landmark.lng) : 0;
    const sideKnown = Boolean(road && landmarkSide !== 0);

    const contains = (lat, lng) => {
        const d = haversineM(landmark.lat, landmark.lng, lat, lng);
        if (d < inner || d > outer) return false;
        if (!sideKnown) return true;
        return sideOfSegment(road.segment, lat, lng) === -landmarkSide;
    };

    return finalizeRegion({
        relation: 'opposite',
        landmark_name: landmark.name || null,
        inner_m: inner,
        outer_m: outer,
        // Without the road we cannot tell "across" from "beside", so the region
        // is a full ring and the caller should not promote past block.
        cap_tier: sideKnown ? RELATION_PARAMS.opposite.capTier : 'block',
        side_known: sideKnown,
        road_name: road ? road.name || null : null,
        contains,
        bbox,
    });
}

/**
 * "behind X" — beyond the landmark, away from the road it fronts.
 *
 * The dividing line here is NOT the road but a line through the landmark
 * parallel to it: behind means further from the road than the landmark is,
 * on the same side. That is a signed-distance comparison, and it is what makes
 * "behind" different from "opposite".
 */
function behindRegion(landmark, { frontingRoad = null, innerM, outerM } = {}) {
    const inner = innerM ?? RELATION_PARAMS.behind.innerM;
    const outer = outerM ?? RELATION_PARAMS.behind.outerM;
    const bbox = bboxAround(landmark.lat, landmark.lng, outer);

    const road = usableRoad(frontingRoad, landmark);
    const landmarkSigned = road
        ? signedDistanceToSegmentLine(road.segment, landmark.lat, landmark.lng)
        : 0;
    const sideKnown = Boolean(road && Math.abs(landmarkSigned) > 1);

    const contains = (lat, lng) => {
        const d = haversineM(landmark.lat, landmark.lng, lat, lng);
        if (d < inner || d > outer) return false;
        if (!sideKnown) return true;
        const signed = signedDistanceToSegmentLine(road.segment, lat, lng);
        // Same side of the road as the landmark, and further from it.
        if (Math.sign(signed) !== Math.sign(landmarkSigned)) return false;
        return Math.abs(signed) > Math.abs(landmarkSigned);
    };

    return finalizeRegion({
        relation: 'behind',
        landmark_name: landmark.name || null,
        inner_m: inner,
        outer_m: outer,
        cap_tier: RELATION_PARAMS.behind.capTier,
        side_known: sideKnown,
        road_name: road ? road.name || null : null,
        contains,
        bbox,
    });
}

/**
 * "near X" / "by X" — a 500 m circle. Deliberately blunt, and hard-capped at
 * block tier however well everything else scores, because "near" is the one
 * relation word that genuinely carries no direction.
 */
function nearRegion(landmark, { radiusM } = {}) {
    const r = radiusM ?? RELATION_PARAMS.near.radiusM;
    const bbox = bboxAround(landmark.lat, landmark.lng, r);
    const contains = (lat, lng) => haversineM(landmark.lat, landmark.lng, lat, lng) <= r;
    return finalizeRegion({
        relation: 'near',
        landmark_name: landmark.name || null,
        radius_cap_m: r,
        cap_tier: RELATION_PARAMS.near.capTier,
        side_known: false,
        contains,
        bbox,
    });
}

function unspecifiedRegion(landmark, { radiusM } = {}) {
    const r = radiusM ?? RELATION_PARAMS.unspecified.radiusM;
    const bbox = bboxAround(landmark.lat, landmark.lng, r);
    const contains = (lat, lng) => haversineM(landmark.lat, landmark.lng, lat, lng) <= r;
    return finalizeRegion({
        relation: 'unspecified',
        landmark_name: landmark.name || null,
        radius_cap_m: r,
        cap_tier: RELATION_PARAMS.unspecified.capTier,
        side_known: false,
        contains,
        bbox,
    });
}

/**
 * Pick the road segment nearest the landmark to act as its frontage.
 * Accepts either a bare polyline or { line, name }.
 */
function usableRoad(frontingRoad, landmark) {
    if (!frontingRoad) return null;
    const line = Array.isArray(frontingRoad) ? frontingRoad : frontingRoad.line;
    const name = Array.isArray(frontingRoad) ? null : frontingRoad.name || null;
    const pts = Array.isArray(line) ? line.filter((p) => Array.isArray(p) && p.length >= 2) : [];
    if (pts.length < 2) return null;
    const hit = distanceToPolyline(landmark.lat, landmark.lng, pts);
    if (!hit) return null;
    // A road 400 m away is not the frontage of anything.
    if (hit.distanceM > 200) return null;
    return { segment: hit.segment, name, distanceM: hit.distanceM };
}

/**
 * Build the region for one { landmark, relation } pair.
 *
 * @param {{lat:number,lng:number,name?:string,place_id?:string}} landmark
 * @param {string} relationWord raw word from the advert
 * @param {{frontingRoad?:object, roadLine?:Array}} opts
 */
function regionFor(landmark, relationWord, opts = {}) {
    if (!landmark || !Number.isFinite(Number(landmark.lat)) || !Number.isFinite(Number(landmark.lng))) {
        return {
            relation: normalizeRelation(relationWord),
            empty: true,
            reason: 'landmark_unresolved',
            cap_tier: 'district',
            area_m2: 0,
            radius_m: null,
            centre: null,
            contains: () => false,
            bbox: null,
        };
    }
    const lm = { ...landmark, lat: Number(landmark.lat), lng: Number(landmark.lng) };
    const rel = normalizeRelation(relationWord);
    switch (rel) {
        case 'along':
            // "along X" only means a corridor if we actually have X's centreline.
            // With just a point we fall back to a circle and say so.
            return opts.roadLine || (opts.frontingRoad && opts.frontingRoad.line)
                ? alongRoadRegion(opts.roadLine || opts.frontingRoad.line, {
                      name: lm.name,
                      bufferM: opts.bufferM,
                  })
                : { ...unspecifiedRegion(lm, opts), relation: 'along', degraded_from: 'along', reason: 'no_road_polyline' };
        case 'opposite':
            return oppositeRegion(lm, opts);
        case 'behind':
            return behindRegion(lm, opts);
        case 'near':
            return nearRegion(lm, opts);
        default:
            return unspecifiedRegion(lm, opts);
    }
}

/**
 * Intersect two or more regions, optionally clipped to the district polygon.
 *
 * This is where multi-landmark adverts earn their precision: "along the AIS
 * road, opposite the filling station" is a corridor crossed with a half-ring,
 * and the overlap is a genuinely small patch. The resulting area_m2 is the
 * error we quote — we never quote better than the intersection supports.
 */
function intersectRegions(regions, { districtPolygon = null } = {}) {
    const usable = (regions || []).filter((r) => r && !r.empty && r.bbox);
    if (!usable.length) {
        return {
            relation: 'intersection',
            empty: true,
            reason: 'no_usable_regions',
            parts: (regions || []).length,
            cap_tier: 'district',
            area_m2: 0,
            radius_m: null,
            centre: null,
            contains: () => false,
            bbox: null,
        };
    }

    let bbox = usable[0].bbox;
    for (let i = 1; i < usable.length; i++) bbox = bboxIntersect(bbox, usable[i].bbox);
    if (districtPolygon) {
        const db = geometryBbox(districtPolygon);
        if (db) bbox = bboxIntersect(bbox, db);
    }

    const contains = (lat, lng) => {
        if (districtPolygon && !pointInPolygon(lat, lng, districtPolygon)) return false;
        for (const r of usable) {
            if (!r.contains(lat, lng)) return false;
        }
        return true;
    };

    let capTier = 'rooftop';
    for (const r of usable) capTier = weakerTier(capTier, r.cap_tier || 'block');

    const out = finalizeRegion({
        relation: 'intersection',
        parts: usable.length,
        part_relations: usable.map((r) => r.relation),
        landmark_names: usable.map((r) => r.landmark_name).filter(Boolean),
        cap_tier: capTier,
        district_clipped: Boolean(districtPolygon),
        side_known: usable.every((r) => r.side_known !== false),
        contains,
        bbox,
    });

    if (out.empty) {
        // Landmarks that cannot all be satisfied at once mean the advert
        // contradicts itself, or one landmark resolved to the wrong place.
        return { ...out, reason: out.reason || 'regions_do_not_overlap' };
    }
    return out;
}

/**
 * Clip a single region to the district polygon. Every candidate must fall
 * inside the district; this is the cheap check that kills wrong-city errors.
 */
function clipToDistrict(region, districtPolygon) {
    if (!districtPolygon || !region || region.empty) return region;
    const db = geometryBbox(districtPolygon);
    const bbox = bboxIntersect(region.bbox, db);
    const inner = region.contains;
    return finalizeRegion({
        ...region,
        district_clipped: true,
        contains: (lat, lng) => inner(lat, lng) && pointInPolygon(lat, lng, districtPolygon),
        bbox,
    });
}

module.exports = {
    RELATION_ALIASES,
    RELATION_PARAMS,
    TIER_ORDER,
    normalizeRelation,
    weakerTier,
    alongRoadRegion,
    oppositeRegion,
    behindRegion,
    nearRegion,
    unspecifiedRegion,
    regionFor,
    intersectRegions,
    clipToDistrict,
};
