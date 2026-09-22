/**
 * Mapillary fallback for street-level imagery.
 *
 * Google Street View coverage in Nigeria is patchy outside the main roads, and
 * a ZERO_RESULTS there currently ends the street-level check. Mapillary is
 * crowd-sourced and often has a dashcam or phone sequence on estate roads that
 * Google never drove.
 *
 * Rules:
 *   • Only runs AFTER Google returns no coverage. It is a fallback, not a
 *     second opinion, so it costs nothing on the normal path.
 *   • Silently skipped when MAPILLARY_TOKEN is absent. No error, no note in
 *     the report — an unconfigured optional source is not a finding.
 *   • Mapillary imagery is CC BY-SA. Attribution is returned with every frame
 *     and must be rendered wherever the image is shown.
 *   • Crowd-sourced imagery is less reliable about WHEN it was taken and WHO
 *     took it, so it is labelled as community imagery and never captioned
 *     "facing the property".
 */

'use strict';

const GRAPH_URL = 'https://graph.mapillary.com/images';

/** Same escalating search radii as the Google path, so the two are comparable. */
const SEARCH_RADII_M = [40, 150, 400, 900];

const ATTRIBUTION = 'Street-level imagery from Mapillary contributors, CC BY-SA 4.0.';

function token() {
    return (process.env.MAPILLARY_TOKEN || process.env.MAPILLARY_ACCESS_TOKEN || '').trim();
}

function configured() {
    return Boolean(token());
}

/** Degrees of latitude/longitude covering `radiusM` at this latitude. */
function bboxFor(lat, lng, radiusM) {
    const dLat = radiusM / 110574;
    const dLng = radiusM / (111320 * Math.cos((lat * Math.PI) / 180) || 1);
    return [lng - dLng, lat - dLat, lng + dLng, lat + dLat].join(',');
}

function haversineM(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(a))));
}

/**
 * Nearest Mapillary image to a point, widening the search until one appears.
 *
 * @returns {Promise<{found:boolean, id?:string, lat?:number, lng?:number,
 *                    captured_at?:string|null, thumb_url?:string|null,
 *                    distance_m?:number, reason?:string}>}
 */
async function findImage(lat, lng, { timeoutMs = 9000 } = {}) {
    const t = token();
    if (!t) return { found: false, reason: 'not_configured' };
    if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) {
        return { found: false, reason: 'no_coordinates' };
    }

    for (const radius of SEARCH_RADII_M) {
        const url =
            `${GRAPH_URL}?access_token=${encodeURIComponent(t)}` +
            `&fields=id,computed_geometry,captured_at,thumb_1024_url,is_pano` +
            `&bbox=${bboxFor(Number(lat), Number(lng), radius)}` +
            `&limit=10`;
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
            if (!res.ok) return { found: false, reason: `http_${res.status}` };
            const data = await res.json();
            const items = Array.isArray(data && data.data) ? data.data : [];
            let best = null;
            for (const im of items) {
                const c = im.computed_geometry && im.computed_geometry.coordinates;
                if (!Array.isArray(c) || c.length < 2) continue;
                const d = haversineM(Number(lat), Number(lng), c[1], c[0]);
                if (!best || d < best.distance_m) {
                    best = {
                        found: true,
                        id: im.id,
                        lat: c[1],
                        lng: c[0],
                        captured_at: im.captured_at || null,
                        thumb_url: im.thumb_1024_url || null,
                        is_pano: Boolean(im.is_pano),
                        distance_m: d,
                        radius_m: radius,
                        attribution: ATTRIBUTION,
                    };
                }
            }
            if (best) return best;
        } catch (e) {
            return { found: false, reason: `request_error:${e.message}` };
        }
    }
    return { found: false, reason: 'no_coverage' };
}

/** "2023-04-11T…" or an epoch ms number → "April 2023". */
function capturedLabel(capturedAt) {
    if (capturedAt == null) return null;
    const d = new Date(typeof capturedAt === 'number' ? capturedAt : Date.parse(capturedAt));
    if (Number.isNaN(d.getTime())) return null;
    const months = [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December',
    ];
    return `${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * Fallback street-level frame, shaped like the Google captureStreetView result
 * so the report layer does not need to branch.
 *
 * Returns { status: 'not_run' } with no note when Mapillary is not configured,
 * so an unset token changes nothing about the report.
 */
async function captureFallbackImagery(lat, lng, { maxDistanceM = 150 } = {}) {
    if (!configured()) return { status: 'not_run', images: [], silent: true };

    const hit = await findImage(lat, lng);
    if (!hit.found) return { status: 'no_coverage', note: hit.reason, images: [], silent: true };

    // Same honesty rule as the Google path: too far away is not evidence.
    if (hit.distance_m > maxDistanceM) {
        return {
            status: 'no_coverage',
            note: 'nearest community imagery too far to be evidence',
            distance_m: hit.distance_m,
            images: [],
        };
    }

    const when = capturedLabel(hit.captured_at);
    return {
        status: 'ok',
        provider: 'mapillary',
        image_id: hit.id,
        distance_m: hit.distance_m,
        captured: when,
        // Crowd-sourced, so never "facing the property".
        images: hit.thumb_url
            ? [{
                  url: hit.thumb_url,
                  label: `Community street imagery, ${hit.distance_m}m from our pin${when ? `, ${when}` : ''}`,
              }]
            : [],
        attribution: ATTRIBUTION,
        note: 'Google has no street imagery at this pin. This frame is community-contributed, so treat the date and the exact viewpoint as approximate.',
    };
}

module.exports = {
    GRAPH_URL,
    SEARCH_RADII_M,
    ATTRIBUTION,
    token,
    configured,
    bboxFor,
    findImage,
    capturedLabel,
    captureFallbackImagery,
};
