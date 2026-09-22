/**
 * Road centrelines from OpenStreetMap via Overpass.
 *
 * "Along the American International School road" only means a corridor if we
 * actually have that road's geometry. Without it the phrase degrades to a
 * circle and the tier drops accordingly — which is correct, but we can
 * usually do better, because Abuja's named roads are well mapped in OSM.
 *
 * Also used to find the road a landmark FRONTS, which is what makes
 * "opposite" and "behind" mean different things.
 *
 * OSM is ODbL. Attribution is returned with the geometry so the caller can
 * render it wherever the data is shown.
 */

'use strict';

const https = require('https');

const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
const QL_TIMEOUT_S = 12;
const ATTRIBUTION = 'Road centrelines © OpenStreetMap contributors, ODbL.';

/** Road classes worth treating as frontage. Tracks and paths are not. */
const HIGHWAY_FILTER =
    '"highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)$"';

function overpass(query, timeoutMs = 15000) {
    const body = `data=${encodeURIComponent(query)}`;
    return new Promise((resolve) => {
        const req = https.request(
            OVERPASS_URL,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Content-Length': Buffer.byteLength(body),
                    'User-Agent': 'Propabridge/1.0 (property verification)',
                },
            },
            (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    try {
                        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                    } catch {
                        resolve(null);
                    }
                });
                res.on('error', () => resolve(null));
            },
        );
        req.on('error', () => resolve(null));
        req.setTimeout(timeoutMs, () => {
            req.destroy();
            resolve(null);
        });
        req.write(body);
        req.end();
    });
}

function waysToLines(json) {
    const out = [];
    for (const el of (json && json.elements) || []) {
        if (el.type !== 'way' || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
        out.push({
            osm_id: el.id,
            name: (el.tags && el.tags.name) || null,
            highway: (el.tags && el.tags.highway) || null,
            line: el.geometry.map((n) => [n.lon, n.lat]),
        });
    }
    return out;
}

/**
 * Join ways that share a name into one polyline per road.
 * OSM splits a long road at every junction; a corridor buffer wants the whole
 * thing, and simple concatenation is good enough for a distance-to-line test.
 */
function mergeByName(ways) {
    const byName = new Map();
    for (const w of ways) {
        const key = (w.name || `__${w.osm_id}`).toLowerCase();
        if (!byName.has(key)) {
            byName.set(key, { name: w.name, highway: w.highway, line: [], osm_ids: [] });
        }
        const entry = byName.get(key);
        entry.line.push(...w.line);
        entry.osm_ids.push(w.osm_id);
    }
    return [...byName.values()];
}

/**
 * Named roads near a point. `nameHint` is matched case-insensitively by
 * Overpass so "American International School Road" finds the tagged way.
 */
async function findNamedRoad(lat, lng, nameHint, { radiusM = 2500 } = {}) {
    const hint = String(nameHint || '').trim();
    if (!hint || !Number.isFinite(Number(lat))) return null;
    // Strip the generic suffix; OSM may tag it "AIS Road" or just the name.
    const core = hint.replace(/\b(road|street|way|close|crescent|avenue|drive)\b/gi, '').trim();
    const needle = (core.length >= 4 ? core : hint).replace(/["\\]/g, '');
    const query = `
[out:json][timeout:${QL_TIMEOUT_S}];
way[${HIGHWAY_FILTER}]["name"~"${needle}",i](around:${radiusM},${lat},${lng});
out body geom;`;
    const json = await overpass(query);
    const merged = mergeByName(waysToLines(json));
    if (!merged.length) return null;
    merged.sort((a, b) => b.line.length - a.line.length);
    return { ...merged[0], attribution: ATTRIBUTION };
}

/**
 * Every road near a point, used to work out which one a landmark fronts.
 */
async function roadsNear(lat, lng, { radiusM = 250 } = {}) {
    if (!Number.isFinite(Number(lat))) return [];
    const query = `
[out:json][timeout:${QL_TIMEOUT_S}];
way[${HIGHWAY_FILTER}](around:${radiusM},${lat},${lng});
out body geom;`;
    const json = await overpass(query);
    return mergeByName(waysToLines(json)).map((r) => ({ ...r, attribution: ATTRIBUTION }));
}

/**
 * The road a landmark fronts: the nearest sizeable road to it.
 * Returns { line, name, distanceM } or null.
 */
async function frontingRoad(lat, lng, opts = {}) {
    const { distanceToPolyline } = require('./geo');
    const roads = await roadsNear(lat, lng, opts);
    let best = null;
    for (const r of roads) {
        const hit = distanceToPolyline(lat, lng, r.line);
        if (!hit) continue;
        if (!best || hit.distanceM < best.distanceM) {
            best = { line: r.line, name: r.name, distanceM: Math.round(hit.distanceM), attribution: ATTRIBUTION };
        }
    }
    return best;
}

module.exports = {
    ATTRIBUTION,
    HIGHWAY_FILTER,
    waysToLines,
    mergeByName,
    findNamedRoad,
    roadsNear,
    frontingRoad,
};
