/**
 * overpass.js — Query OpenStreetMap Overpass API for building footprints.
 *
 * Returns GeoJSON features tagged with { source: 'osm' } so callers can
 * merge them with Open Buildings (PostGIS) results and render both on a map.
 *
 * Uses the public Overpass API (no API key required). Rate limits are
 * generous for our volume (~dozens of checks/day).
 */

'use strict';

const https = require('https');

const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
const OVERPASS_TIMEOUT = 12; // seconds — server-side timeout in the QL query

/**
 * Fetch building footprints from OSM near a given lat/lng.
 *
 * @param {number} lat  Latitude
 * @param {number} lng  Longitude
 * @param {number} [radiusM=80]  Search radius in metres
 * @returns {Promise<GeoJSON.Feature[]>}  Array of GeoJSON Polygon features
 */
async function fetchOsmBuildings(lat, lng, radiusM = 80) {
    const query = `
[out:json][timeout:${OVERPASS_TIMEOUT}];
(
  way["building"](around:${radiusM},${lat},${lng});
  relation["building"](around:${radiusM},${lat},${lng});
);
out body geom;`;

    const body = `data=${encodeURIComponent(query)}`;

    return new Promise((resolve) => {
        const req = https.request(OVERPASS_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': Buffer.byteLength(body),
                'User-Agent': 'Propabridge/1.0 (Live verification backend)',
            },
        }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                try {
                    const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    const features = (json.elements || [])
                        .filter(el => el.type === 'way' && el.geometry && el.geometry.length >= 4)
                        .map(el => wayToFeature(el));
                    resolve(features);
                } catch {
                    resolve([]);
                }
            });
            res.on('error', () => resolve([]));
        });

        req.on('error', () => resolve([]));
        req.setTimeout(15000, () => { req.destroy(); resolve([]); });
        req.write(body);
        req.end();
    });
}

/**
 * Convert an Overpass "way" element with inline geometry into a GeoJSON Feature.
 */
function wayToFeature(el) {
    // Overpass returns geometry as [{lat, lon}, ...] — convert to GeoJSON [lng, lat]
    const ring = el.geometry.map(n => [n.lon, n.lat]);
    // Ensure ring is closed
    if (ring.length > 0) {
        const first = ring[0];
        const last = ring[ring.length - 1];
        if (first[0] !== last[0] || first[1] !== last[1]) {
            ring.push([...first]);
        }
    }

    return {
        type: 'Feature',
        geometry: {
            type: 'Polygon',
            coordinates: [ring],
        },
        properties: {
            source: 'osm',
            osm_id: el.id,
            building_type: el.tags?.building || 'yes',
            name: el.tags?.name || null,
            levels: el.tags?.['building:levels'] ? parseInt(el.tags['building:levels'], 10) : null,
        },
    };
}

/**
 * Compute approximate area of a polygon ring in square metres using the
 * Shoelace formula on WGS-84 coordinates (good enough for small polygons).
 */
function approxAreaM2(ring) {
    const R = 6371000;
    const toRad = Math.PI / 180;
    let area = 0;
    for (let i = 0; i < ring.length - 1; i++) {
        const [x1, y1] = ring[i];
        const [x2, y2] = ring[i + 1];
        area += (x2 * toRad - x1 * toRad) * (2 + Math.sin(y1 * toRad) + Math.sin(y2 * toRad));
    }
    return Math.abs(area * R * R / 2);
}

/**
 * Check if two polygons overlap substantially.
 * Uses a simple bounding-box overlap + centroid distance check.
 *
 * @param {number[][]} ringA  GeoJSON coordinate ring
 * @param {number[][]} ringB  GeoJSON coordinate ring
 * @returns {boolean}  True if they likely represent the same building
 */
function polygonsOverlap(ringA, ringB) {
    // Bounding box check
    const bboxA = getBbox(ringA);
    const bboxB = getBbox(ringB);
    if (bboxA[2] < bboxB[0] || bboxB[2] < bboxA[0] ||
        bboxA[3] < bboxB[1] || bboxB[3] < bboxA[1]) {
        return false; // No bbox overlap
    }

    // Centroid distance check — if centroids are within ~10m, likely same building
    const cA = centroid(ringA);
    const cB = centroid(ringB);
    const dist = haversineM(cA[1], cA[0], cB[1], cB[0]);
    return dist < 15; // 15m threshold
}

function getBbox(ring) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of ring) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
    }
    return [minX, minY, maxX, maxY];
}

function centroid(ring) {
    let sumX = 0, sumY = 0;
    const n = ring.length > 1 ? ring.length - 1 : ring.length; // exclude closing point
    for (let i = 0; i < n; i++) {
        sumX += ring[i][0];
        sumY += ring[i][1];
    }
    return [sumX / n, sumY / n];
}

function haversineM(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLon = (lon2 - lon1) * toRad;
    const a = Math.sin(dLat / 2) ** 2 +
              Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Merge footprint layers, deduplicating by spatial overlap.
 *
 * Primary set is usually Google Open Buildings (PostGIS). Additional layers
 * (live Overpass OSM, Microsoft GlobalML, Overture — already tagged with
 * properties.source) are folded in; overlaps promote source to 'both' or a
 * multi-source tag and are not double-counted in the merged FeatureCollection.
 *
 * @param {Array} obFeatures  Primary features — each has { geom, confidence, source? }
 * @param {Array} extraFeatures  GeoJSON Features (OSM / MS / Overture / …)
 * @returns {{ merged: GeoJSON.Feature[], stats: Object }}
 */
function mergeFootprints(obFeatures, extraFeatures = []) {
    const primary = (obFeatures || []).map(ob => {
        const source = ob.source || ob.properties?.source || 'open_buildings';
        return {
            type: 'Feature',
            geometry: ob.geom || ob.geometry,
            properties: {
                source,
                confidence: ob.confidence ?? ob.properties?.confidence ?? null,
                area_in_meters: approxAreaM2((ob.geom || ob.geometry)?.coordinates?.[0] || []),
                source_version: ob.source_version || ob.properties?.source_version || null,
            },
        };
    });

    const extrasOnly = [];
    let overlapCount = 0;
    const bySource = {};

    const bump = (key) => { bySource[key] = (bySource[key] || 0) + 1; };

    for (const feat of primary) {
        bump(feat.properties.source || 'open_buildings');
    }

    for (const extra of extraFeatures || []) {
        const ring = extra.geometry?.coordinates?.[0];
        if (!ring) continue;
        const extraSource = extra.properties?.source || 'osm';

        let overlaps = false;
        for (const base of primary) {
            const baseRing = base.geometry?.coordinates?.[0];
            if (!baseRing) continue;
            if (polygonsOverlap(ring, baseRing)) {
                const prev = base.properties.source;
                base.properties.source = prev === extraSource ? prev : 'both';
                base.properties.confirmed_sources = Array.from(new Set([
                    ...(base.properties.confirmed_sources || [prev]),
                    extraSource,
                ]));
                if (extra.properties?.osm_id != null) {
                    base.properties.osm_id = extra.properties.osm_id;
                }
                overlaps = true;
                overlapCount++;
                break;
            }
        }

        if (!overlaps) {
            extrasOnly.push(extra);
            bump(`${extraSource}_only`);
        }
    }

    // Back-compat stats keys used by admin UI + findings copy
    const openBuildingsOnly = primary.filter(f => f.properties.source === 'open_buildings').length;
    const both = primary.filter(f => f.properties.source === 'both').length;
    const osmOnly = extrasOnly.filter(f => (f.properties?.source || 'osm') === 'osm').length;
    const microsoftOnly = extrasOnly.filter(f => f.properties?.source === 'microsoft').length;
    const overtureOnly = extrasOnly.filter(f => f.properties?.source === 'overture').length;

    return {
        merged: [...primary, ...extrasOnly],
        stats: {
            open_buildings: openBuildingsOnly,
            osm_only: osmOnly,
            both,
            microsoft_only: microsoftOnly,
            overture_only: overtureOnly,
            overlaps: overlapCount,
            by_source: bySource,
        },
    };
}

module.exports = {
    fetchOsmBuildings,
    mergeFootprints,
    approxAreaM2,
};
