/**
 * Candidate building footprints inside a relation region.
 *
 * Source of truth is `overture_buildings` in PostGIS. Overture already
 * conflates OSM, Microsoft GlobalML and Google Open Buildings and carries GERS
 * stable IDs, so we get one deduplicated polygon per building with a record of
 * where it came from — rather than three overlapping guesses we have to merge
 * ourselves at query time.
 *
 * CONFIDENCE. Where a footprint is ML-derived from Google Open Buildings we
 * apply Google's published per-S2-cell threshold for 90% precision, not a
 * blanket cutoff. The per-building confidence score is an uncalibrated ranking:
 * 0.65 in one cell and 0.65 in another do not mean the same thing, so a single
 * global number is a false precision. OSM and Microsoft footprints are not
 * scored this way and are not filtered on confidence at all.
 *
 * ABSENCE IS NOT EVIDENCE. Google's Open Buildings inference is from May 2023,
 * so estates built in Abuja since then are simply not in it, and Microsoft's
 * Nigeria recall is around 69%. A missing footprint therefore means our data
 * is incomplete — it never means the building is not there, and it must never
 * be reported as something against the seller. `coverage_caveat` carries that
 * statement to the report layer so the wording cannot drift.
 *
 * LICENSING. Overture / Microsoft / OSM / GRID3 are ODbL and this PostGIS
 * store stays internal. Quoting a footprint area in a report is produced work
 * and is fine; republishing the conflated database would trigger share-alike.
 * Google Open Buildings is CC BY 4.0. `attributions()` returns what must be
 * rendered wherever this data is shown.
 */

'use strict';

const { cellToken } = require('./s2');
const {
    polygonAreaM2,
    polygonCentroid,
    haversineM,
    distanceToPolyline,
    pointInPolygon,
} = require('./geo');

const BUILDINGS_TABLE = 'overture_buildings';
const THRESHOLDS_TABLE = 'open_buildings_s2_thresholds';

/** Open Buildings publishes its precision thresholds against S2 level 4. */
const S2_THRESHOLD_LEVEL = 4;

/**
 * Used only when a cell is genuinely absent from the published table.
 *
 * Google's own documentation describes 0.75 as the conservative general-purpose
 * cutoff, so an unknown cell gets that rather than the permissive 0.65 that a
 * blanket filter would use. The value is flagged so callers can tell a
 * published threshold from a fallback.
 */
const FALLBACK_THRESHOLD = 0.75;

const COVERAGE_CAVEAT =
    'Open building data does not cover every new build. The machine-derived layer was inferred in May 2023 and independent coverage for Nigeria is incomplete, so a building can be missing from the map and still be standing. We never read a missing footprint as a problem with the property or the seller.';

const ATTRIBUTIONS = {
    overture: 'Building footprints © Overture Maps Foundation contributors, ODbL.',
    osm: 'Building footprints © OpenStreetMap contributors, ODbL.',
    microsoft: 'Building footprints © Microsoft, ODbL.',
    google_open_buildings: 'Building footprints: Google Open Buildings, CC BY 4.0.',
};

/** Per-process cache; the published thresholds do not change between releases. */
const thresholdCache = new Map();

/**
 * The confidence threshold that achieves 90% precision in this location's
 * S2 cell, per Google's published table.
 */
async function thresholdForPoint(db, lat, lng) {
    const token = cellToken(lat, lng, S2_THRESHOLD_LEVEL);
    if (thresholdCache.has(token)) return thresholdCache.get(token);

    let result = { s2_token: token, threshold: FALLBACK_THRESHOLD, published: false };
    if (db && typeof db.query === 'function') {
        try {
            const { rows } = await db.query(
                `SELECT threshold FROM ${THRESHOLDS_TABLE} WHERE s2_token = $1 LIMIT 1`,
                [token],
            );
            if (rows[0] && Number.isFinite(Number(rows[0].threshold))) {
                result = { s2_token: token, threshold: Number(rows[0].threshold), published: true };
            }
        } catch (err) {
            if (!/relation .* does not exist/i.test(err.message)) {
                console.warn('[buildingCandidates] threshold lookup skipped:', err.message);
            }
        }
    }
    thresholdCache.set(token, result);
    return result;
}

/**
 * Is this footprint good enough to be a candidate?
 *
 * Only Google-Open-Buildings-derived polygons are confidence-filtered, and
 * only against their own cell's published threshold. A footprint that OSM or
 * Microsoft also sees is corroborated by a non-ML source and passes regardless.
 */
function passesConfidence(building, threshold) {
    const sources = normalizeSources(building);
    const mlOnly =
        sources.includes('google_open_buildings') &&
        !sources.some((s) => s === 'osm' || s === 'microsoft' || s === 'manual');
    if (!mlOnly) return { ok: true, reason: 'non_ml_or_corroborated', sources };
    const c = Number(building.confidence);
    if (!Number.isFinite(c)) return { ok: true, reason: 'ml_without_score', sources };
    return {
        ok: c >= threshold,
        reason: c >= threshold ? 'ml_above_cell_threshold' : 'ml_below_cell_threshold',
        confidence: c,
        threshold,
        sources,
    };
}

function normalizeSources(building) {
    const raw = building && (building.sources || building.source);
    if (Array.isArray(raw)) return raw.map((s) => String(s).toLowerCase());
    if (typeof raw === 'string') {
        return raw
            .split(/[,;|]/)
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean);
    }
    return ['overture'];
}

/**
 * Load buildings whose centroid falls inside the region's bbox, then filter to
 * the region predicate itself and to the district polygon.
 *
 * @param {object} db pg pool or client
 * @param {object} region a region from relationGeometry
 * @param {object} [opts]
 * @returns {Promise<{status:string, candidates:Array, ...}>}
 */
async function loadCandidates(db, region, opts = {}) {
    const limit = Math.min(Math.max(Number(opts.limit) || 400, 1), 2000);
    if (!region || region.empty || !region.bbox) {
        return { status: 'not_run', note: 'no region', candidates: [], coverage_caveat: COVERAGE_CAVEAT };
    }
    if (!db || typeof db.query !== 'function') {
        return { status: 'not_run', note: 'no database', candidates: [], coverage_caveat: COVERAGE_CAVEAT };
    }

    const { minLat, maxLat, minLng, maxLng } = region.bbox;
    let rows = [];
    try {
        const res = await db.query(
            `SELECT gers_id,
                    sources,
                    confidence,
                    name,
                    class,
                    num_floors,
                    height_m,
                    ST_AsGeoJSON(geom)::json AS geojson,
                    ST_Area(geom::geography) AS area_m2,
                    ST_Y(ST_Centroid(geom::geometry)) AS centre_lat,
                    ST_X(ST_Centroid(geom::geometry)) AS centre_lng
               FROM ${BUILDINGS_TABLE}
              WHERE geom && ST_MakeEnvelope($1, $2, $3, $4, 4326)
              LIMIT $5`,
            [minLng, minLat, maxLng, maxLat, limit],
        );
        rows = res.rows || [];
    } catch (err) {
        if (/relation .* does not exist/i.test(err.message)) {
            return {
                status: 'not_run',
                note: 'building store not loaded',
                candidates: [],
                coverage_caveat: COVERAGE_CAVEAT,
            };
        }
        return { status: 'not_run', note: err.message, candidates: [], coverage_caveat: COVERAGE_CAVEAT };
    }

    const centre = region.centre || { lat: (minLat + maxLat) / 2, lng: (minLng + maxLng) / 2 };
    const { threshold, s2_token, published } = await thresholdForPoint(db, centre.lat, centre.lng);

    const candidates = [];
    let rejectedByConfidence = 0;
    let rejectedByRegion = 0;

    for (const r of rows) {
        const lat = Number(r.centre_lat);
        const lng = Number(r.centre_lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        if (!region.contains(lat, lng)) {
            rejectedByRegion++;
            continue;
        }
        if (opts.districtPolygon && !pointInPolygon(lat, lng, opts.districtPolygon)) {
            rejectedByRegion++;
            continue;
        }
        const gate = passesConfidence(r, threshold);
        if (!gate.ok) {
            rejectedByConfidence++;
            continue;
        }
        candidates.push({
            gers_id: r.gers_id || null,
            sources: gate.sources,
            confidence: Number.isFinite(Number(r.confidence)) ? Number(r.confidence) : null,
            confidence_basis: gate.reason,
            name: r.name || null,
            class: r.class || null,
            num_floors: r.num_floors != null ? Number(r.num_floors) : null,
            height_m: r.height_m != null ? Number(r.height_m) : null,
            geometry: r.geojson,
            area_m2: Number(r.area_m2) || polygonAreaM2(r.geojson),
            centroid: { lat, lng },
        });
    }

    return {
        status: 'complete',
        candidates,
        count: candidates.length,
        scanned: rows.length,
        rejected_by_confidence: rejectedByConfidence,
        rejected_outside_region: rejectedByRegion,
        s2_token,
        s2_threshold: threshold,
        s2_threshold_published: published,
        truncated: rows.length >= limit,
        coverage_caveat: COVERAGE_CAVEAT,
        attributions: attributions(candidates),
    };
}

/** Attribution lines for whatever sources actually contributed a candidate. */
function attributions(candidates) {
    const seen = new Set();
    for (const c of candidates || []) {
        for (const s of c.sources || []) {
            if (ATTRIBUTIONS[s]) seen.add(ATTRIBUTIONS[s]);
        }
    }
    if (!seen.size) seen.add(ATTRIBUTIONS.overture);
    return [...seen];
}

/** Does any candidate polygon contain the pin? Drives the rooftop tier test. */
function containingBuilding(candidates, lat, lng) {
    for (const c of candidates || []) {
        if (c.geometry && pointInPolygon(lat, lng, c.geometry)) return c;
    }
    return null;
}

/**
 * Shortest distance from a footprint to a road polyline, for the frontage
 * score. Uses the centroid rather than the polygon edge; at the 60 m buffer
 * widths we work with the difference does not change any ranking.
 */
function frontageDistanceM(building, roadLine) {
    if (!building || !building.centroid || !Array.isArray(roadLine) || roadLine.length < 2) return null;
    const hit = distanceToPolyline(building.centroid.lat, building.centroid.lng, roadLine);
    return hit ? Math.round(hit.distanceM) : null;
}

/** Neighbouring footprints within `withinM`, used to tell terrace from detached. */
function neighboursWithin(building, candidates, withinM = 12) {
    if (!building || !building.centroid) return [];
    const out = [];
    for (const c of candidates || []) {
        if (c === building) continue;
        if (!c.centroid) continue;
        const d = haversineM(
            building.centroid.lat,
            building.centroid.lng,
            c.centroid.lat,
            c.centroid.lng,
        );
        // Centroid separation comparable to building size means shared walls.
        const scale = Math.sqrt(Math.max(building.area_m2 || 0, c.area_m2 || 0)) + withinM;
        if (d <= scale) out.push({ building: c, distance_m: Math.round(d) });
    }
    return out;
}

module.exports = {
    BUILDINGS_TABLE,
    THRESHOLDS_TABLE,
    S2_THRESHOLD_LEVEL,
    FALLBACK_THRESHOLD,
    COVERAGE_CAVEAT,
    ATTRIBUTIONS,
    thresholdForPoint,
    passesConfidence,
    normalizeSources,
    loadCandidates,
    attributions,
    containingBuilding,
    frontageDistanceM,
    neighboursWithin,
    polygonCentroid,
};
