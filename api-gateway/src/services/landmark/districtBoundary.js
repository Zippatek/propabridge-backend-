/**
 * District hard boundary.
 *
 * Every candidate must fall inside the district polygon. This single check
 * removes the whole wrong-city class of error — a Durumi advert can no longer
 * resolve onto a Durumi-named thing in another state, and a Places result that
 * escapes the restriction circle still gets caught here.
 *
 * Sources, in order of preference:
 *
 *   1. `district_boundaries` in PostGIS, loaded from Overture Maps divisions
 *      (division_area) and GRID3 Nigeria Settlement Extents v4.1. Both are
 *      ODbL / open, and the loaded store stays INTERNAL — see the licence note
 *      in the loader script. Publishing a report that cites a boundary is
 *      produced work; republishing the database would trigger share-alike.
 *
 *   2. A bounded circle around a geocode of the district name, flagged
 *      `approximate`. A circle is a weaker boundary than a polygon, so a
 *      district resolved this way caps the answer at block tier.
 *
 * If neither works we return null and the caller stops at district tier.
 *
 * Nothing here ever invents a boundary. An unknown district is unknown.
 */

'use strict';

const { pointInPolygon, geometryBbox, polygonAreaM2, polygonCentroid, haversineM, equivalentRadiusM } = require('./geo');

const TABLE = 'district_boundaries';

/** Cache resolved boundaries for the life of the process — they do not move. */
const cache = new Map();

function cacheKey(name, state) {
    return `${String(state || '').toLowerCase()}|${String(name || '').toLowerCase()}`;
}

function normalizeName(name) {
    return String(name || '')
        .toLowerCase()
        .replace(/\b(district|area council|lga|local government( area)?)\b/g, ' ')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Look the district up in PostGIS.
 *
 * Matches on the normalised name and, when we know it, the state. Prefers the
 * tightest polygon available: a settlement extent beats an administrative
 * division, because an FCT "district" as drawn by Overture can be far larger
 * than the built-up area a buyer means when they say "Durumi".
 */
async function fromPostgis(db, name, state) {
    if (!db || typeof db.query !== 'function') return null;
    const norm = normalizeName(name);
    if (!norm) return null;

    try {
        const { rows } = await db.query(
            `SELECT name,
                    state,
                    source,
                    source_id,
                    ST_AsGeoJSON(geom)::json      AS geojson,
                    ST_Area(geom::geography)      AS area_m2,
                    ST_Y(ST_Centroid(geom::geometry)) AS centre_lat,
                    ST_X(ST_Centroid(geom::geometry)) AS centre_lng
               FROM ${TABLE}
              WHERE name_normalized = $1
                AND ($2::text IS NULL OR state IS NULL OR lower(state) = lower($2))
              ORDER BY
                    -- settlement extents are tighter than admin divisions
                    CASE WHEN source = 'grid3_settlement_extents' THEN 0
                         WHEN source = 'overture_divisions'       THEN 1
                         ELSE 2 END,
                    ST_Area(geom::geography) ASC
              LIMIT 1`,
            [norm, state || null],
        );
        const row = rows[0];
        if (!row || !row.geojson) return null;
        const areaM2 = Number(row.area_m2) || polygonAreaM2(row.geojson);
        return {
            name: row.name,
            state: row.state || state || null,
            polygon: row.geojson,
            centre: { lat: Number(row.centre_lat), lng: Number(row.centre_lng) },
            area_m2: Math.round(areaM2),
            radius_m: Math.round(equivalentRadiusM(areaM2) || 0) || null,
            source: row.source,
            source_id: row.source_id || null,
            approximate: false,
            attribution: attributionFor(row.source),
        };
    } catch (err) {
        // A missing table is a deployment state, not a failure of the check.
        if (/relation .* does not exist/i.test(err.message)) return null;
        console.warn('[districtBoundary] postgis lookup skipped:', err.message);
        return null;
    }
}

function attributionFor(source) {
    switch (source) {
        case 'overture_divisions':
            return 'Boundary data © Overture Maps Foundation contributors, ODbL.';
        case 'grid3_settlement_extents':
            return 'Settlement extents: GRID3 Nigeria Settlement Extents v4.1, ODbL.';
        case 'osm':
            return 'Boundary data © OpenStreetMap contributors, ODbL.';
        default:
            return 'Boundary data from open sources.';
    }
}

/**
 * Approximate fallback: geocode the district name and treat it as a circle.
 *
 * Deliberately conservative. The radius is derived from the geocoder's own
 * viewport where one is returned, clamped so a district can never come back
 * the size of a state, and the result is marked `approximate: true` so the
 * tier logic refuses to promote past block on it.
 */
async function approximateFromGeocode(name, state, opts = {}) {
    const geocode = opts.geocode || require('../maps').geocode;
    const query = [name, state === 'FCT' ? 'Abuja' : state, 'Nigeria'].filter(Boolean).join(', ');
    let hit = null;
    try {
        hit = await geocode(query);
    } catch {
        return null;
    }
    if (!hit || hit.usable === false || !Number.isFinite(Number(hit.lat))) return null;

    let radius = 3000;
    const vp = hit.viewport;
    if (vp && vp.northeast && vp.southwest) {
        const diagonal = haversineM(
            Number(vp.southwest.lat),
            Number(vp.southwest.lng),
            Number(vp.northeast.lat),
            Number(vp.northeast.lng),
        );
        if (Number.isFinite(diagonal) && diagonal > 0) radius = diagonal / 2;
    }
    // Anything bigger than this is a city, not a district, and would let a
    // landmark resolve miles from where the buyer means.
    radius = Math.max(800, Math.min(12000, Math.round(radius)));

    return {
        // Keep the name the buyer used. The geocoder's "Durumi, Abuja, Federal
        // Capital Territory, Nigeria" is correct but reads as boilerplate in a
        // sentence, and the formatted version is kept alongside for the record.
        name: String(name || '').trim() || hit.formatted,
        formatted: hit.formatted || null,
        state: state || null,
        polygon: null,
        centre: { lat: Number(hit.lat), lng: Number(hit.lng) },
        area_m2: Math.round(Math.PI * radius * radius),
        radius_m: radius,
        source: 'geocode_circle',
        source_id: null,
        approximate: true,
        attribution: null,
        // A Google-derived centre. Time-limited, and never persisted as a pin.
        coordinate_source: 'google_geocode',
        coordinate_fetched_at: new Date().toISOString(),
    };
}

/**
 * Resolve the district a property must lie inside.
 *
 * @param {{db?:object, district?:string, state?:string, lga?:string}} input
 * @returns {Promise<object|null>}
 */
async function resolveDistrict({ db, district, state, lga } = {}, opts = {}) {
    const name = String(district || lga || '').trim();
    if (!name) return null;

    const key = cacheKey(name, state);
    if (!opts.noCache && cache.has(key)) return cache.get(key);

    let result = await fromPostgis(db, name, state);
    if (!result && lga && lga !== name) result = await fromPostgis(db, lga, state);
    if (!result && opts.allowApproximate !== false) {
        result = await approximateFromGeocode(name, state, opts);
    }

    if (result && !opts.noCache) cache.set(key, result);
    return result;
}

/**
 * The hard containment test. A district with only an approximate circle falls
 * back to a distance check rather than silently passing everything.
 */
function containsPoint(district, lat, lng) {
    if (!district) return false;
    if (district.polygon) return pointInPolygon(lat, lng, district.polygon);
    if (!district.centre) return false;
    return haversineM(district.centre.lat, district.centre.lng, lat, lng) <= (district.radius_m || 0);
}

function districtBbox(district) {
    if (!district) return null;
    if (district.polygon) return geometryBbox(district.polygon);
    if (!district.centre) return null;
    const { bboxAround } = require('./geo');
    return bboxAround(district.centre.lat, district.centre.lng, district.radius_m || 3000);
}

function clearCache() {
    cache.clear();
}

module.exports = {
    TABLE,
    normalizeName,
    attributionFor,
    fromPostgis,
    approximateFromGeocode,
    resolveDistrict,
    containsPoint,
    districtBbox,
    polygonCentroid,
    clearCache,
};
