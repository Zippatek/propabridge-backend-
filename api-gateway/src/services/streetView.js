/**
 * Street-level imagery for paid Property Verification.
 *
 * Google Street View Static API. Metadata is queried first with an escalating
 * radius so we never store the grey "no imagery here" placeholder: if no pano
 * is found we return no_coverage and the report says so in plain language.
 *
 * Images land in the listings bucket under verify/{public_id}/street/ and are
 * served from CloudFront with the immutable cache header uploadToCDN already sets.
 */

'use strict';

/** Escalating search radii (m). 40 = at the pin, 900 = "nearest road we can see". */
const SEARCH_RADII_M = [40, 150, 400, 900];

/** Beyond this the camera is not looking at the property, whatever it is pointed at. */
const FACING_MAX_M = 40;
/** Beyond this the frame tells the buyer nothing about this property, so we do not show it. */
const EVIDENCE_MAX_M = 150;

/** Extra look-arounds relative to the bearing that faces the pin. */
const RELATIVE_HEADINGS = [0, -58, 58];

const IMAGE_SIZE = '640x400';
const FOV = 82;

function mapsKey() {
    return (
        process.env.GOOGLE_MAPS_KEY ||
        process.env.GOOGLE_MAPS_API_KEY ||
        process.env.GOOGLE_CLOUD_API_KEY ||
        ''
    ).trim();
}

function toRad(d) {
    return (d * Math.PI) / 180;
}

function toDeg(r) {
    return (r * 180) / Math.PI;
}

/** Great-circle distance in metres. */
function distanceM(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

/** Compass bearing from the camera to the target, so the pin is in frame. */
function bearing(fromLat, fromLng, toLat, toLng) {
    const φ1 = toRad(fromLat);
    const φ2 = toRad(toLat);
    const Δλ = toRad(toLng - fromLng);
    const y = Math.sin(Δλ) * Math.cos(φ2);
    const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
    return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function normalizeHeading(h) {
    return Math.round(((h % 360) + 360) % 360);
}

/** Human month label from the metadata "YYYY-MM" capture date. */
function captureLabel(date) {
    const m = String(date || '').match(/^(\d{4})-(\d{2})$/);
    if (!m) return null;
    const months = [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December',
    ];
    const name = months[Number(m[2]) - 1];
    return name ? `${name} ${m[1]}` : m[1];
}

/**
 * Find the nearest usable outdoor pano, widening the radius until one appears.
 * @returns {Promise<{ found: boolean, pano_id?: string, lat?: number, lng?: number,
 *                     date?: string|null, radius_m?: number, reason?: string }>}
 */
async function findPano(lat, lng, budget) {
    const key = mapsKey();
    if (!key) return { found: false, reason: 'maps_key_missing' };

    let lastStatus = null;
    for (const radius of SEARCH_RADII_M) {
        if (budget && !budget.spend('street_view_metadata', `radius=${radius}`)) break;
        const url =
            `https://maps.googleapis.com/maps/api/streetview/metadata` +
            `?location=${lat},${lng}&radius=${radius}&source=outdoor&key=${key}`;
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
            const data = await res.json();
            lastStatus = data && data.status;
            if (data && data.status === 'OK' && data.location) {
                return {
                    found: true,
                    pano_id: data.pano_id || null,
                    lat: Number(data.location.lat),
                    lng: Number(data.location.lng),
                    date: data.date || null,
                    radius_m: radius,
                };
            }
            // OVER_QUERY_LIMIT / REQUEST_DENIED will not improve with a wider radius.
            if (lastStatus && lastStatus !== 'ZERO_RESULTS' && lastStatus !== 'NOT_FOUND') {
                return { found: false, reason: lastStatus };
            }
        } catch (e) {
            return { found: false, reason: `metadata_error:${e.message}` };
        }
    }
    return { found: false, reason: lastStatus || 'ZERO_RESULTS' };
}

async function fetchStreetImage({ panoId, lat, lng, heading, key }) {
    const target = panoId ? `pano=${encodeURIComponent(panoId)}` : `location=${lat},${lng}`;
    const url =
        `https://maps.googleapis.com/maps/api/streetview` +
        `?size=${IMAGE_SIZE}&${target}&heading=${heading}&pitch=4&fov=${FOV}` +
        `&source=outdoor&return_error_code=true&key=${key}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    // The grey placeholder is a small flat image; a real pano frame is far bigger.
    if (buf.length < 12000) return null;
    return buf;
}

/**
 * Capture street-level frames facing the verified pin.
 *
 * @param {string} publicId  Verification order public id (used as the S3 prefix)
 * @param {number} lat
 * @param {number} lng
 * @returns {Promise<{
 *   status: 'ok'|'no_coverage'|'not_run',
 *   note?: string,
 *   pano_id?: string|null,
 *   captured?: string|null,
 *   distance_m?: number|null,
 *   images: { url: string, heading: number, label: string }[],
 * }>}
 */
async function captureStreetView(publicId, lat, lng, { budget } = {}) {
    const key = mapsKey();
    if (!key) return { status: 'not_run', note: 'maps key missing', images: [] };
    if (lat == null || lng == null || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) {
        return { status: 'not_run', note: 'no coordinates', images: [] };
    }

    // findPano hits the Street View METADATA endpoint, which is free and
    // unlimited. Nothing below spends on a Static frame until metadata has
    // confirmed a pano exists and told us how far away it is.
    const pano = await findPano(Number(lat), Number(lng), budget);
    if (!pano.found) {
        const denied = /REQUEST_DENIED|OVER_QUERY_LIMIT|maps_key_missing/i.test(pano.reason || '');
        if (!denied) {
            // Google never drove a lot of Nigerian estate roads. Mapillary is
            // crowd-sourced and sometimes has a sequence there. Silently
            // skipped when MAPILLARY_TOKEN is unset.
            const fallback = await require('./mapillary').captureFallbackImagery(
                Number(lat),
                Number(lng),
                { maxDistanceM: EVIDENCE_MAX_M },
            );
            if (fallback.status === 'ok' && fallback.images.length) {
                return {
                    ...fallback,
                    // Community imagery never claims to face the property.
                    facing_property: false,
                    show_as_evidence: true,
                };
            }
        }
        return {
            status: denied ? 'not_run' : 'no_coverage',
            note: pano.reason || 'no pano',
            images: [],
        };
    }

    const away = distanceM(pano.lat, pano.lng, Number(lat), Number(lng));

    const { shouldBuyStreetImagery } = require('./perOrderGeoPath');
    const buy = shouldBuyStreetImagery({ found: true, distance_m: away });
    // Past EVIDENCE_MAX_M the frame is not evidence about this property, so
    // buying three Static images would be spending an order's budget to
    // produce a misleading picture. Keep the free pano_id and stop here.
    if (!buy.buy || away > EVIDENCE_MAX_M) {
        return {
            status: 'no_coverage',
            note: `nearest pano ${away}m away — too far to be evidence`,
            pano_id: pano.pano_id || null,
            distance_m: away,
            images: [],
            show_as_evidence: false,
            facing_property: false,
        };
    }
    const facing = away > 6 ? bearing(pano.lat, pano.lng, Number(lat), Number(lng)) : 0;
    const { uploadToCDN } = require('./media/uploadToCDN');
    const prefix = `verify/${String(publicId).replace(/[^a-zA-Z0-9._-]/g, '_')}/street/`;

    // A camera 300m away is not "facing the property", and captioning it that
    // way was the most misleading line in the old report. The distance decides
    // the words, and past FACING_MAX_M we say where the camera actually stood.
    const facingLabel =
        away <= FACING_MAX_M
            ? 'Facing the property'
            : `Nearest street imagery in the area, ${away}m from our pin`;
    const wanted = RELATIVE_HEADINGS.map((rel, i) => ({
        heading: normalizeHeading(facing + rel),
        label: i === 0 ? facingLabel : rel < 0 ? 'Looking left along the street' : 'Looking right along the street',
    }));

    const settled = await Promise.all(
        wanted.map(async (shot) => {
            try {
                if (budget && !budget.spend('street_view_static', shot.label)) return null;
                const buf = await fetchStreetImage({
                    panoId: pano.pano_id,
                    lat: pano.lat,
                    lng: pano.lng,
                    heading: shot.heading,
                    key,
                });
                if (!buf) return null;
                const url = await uploadToCDN(buf, 'image/jpeg', prefix);
                return url ? { url, heading: shot.heading, label: shot.label } : null;
            } catch (e) {
                console.warn('[streetView] frame failed:', e.message);
                return null;
            }
        })
    );

    const images = settled.filter(Boolean);
    if (!images.length) {
        return { status: 'no_coverage', note: 'frames unavailable', images: [] };
    }

    return {
        status: 'ok',
        // pano_id is exempt from the 30-day Google caching limit, so unlike the
        // coordinate it can be kept permanently and re-resolved later.
        pano_id: pano.pano_id || null,
        captured: captureLabel(pano.date),
        capture_date: pano.date || null,
        distance_m: away,
        // The report shows the frames only when the camera was close enough for
        // them to be about this property rather than about the neighbourhood.
        show_as_evidence: away <= EVIDENCE_MAX_M,
        facing_property: away <= FACING_MAX_M,
        images,
    };
}

/**
 * Customer-facing sentence. Honest about distance and vintage; never implies the
 * camera stood on the plot when it did not.
 */
function streetViewText(sv) {
    if (!sv || sv.status === 'not_run') return 'Street imagery was not available for this check.';
    if (sv.status === 'no_coverage') {
        return 'No street-level imagery at this pin.';
    }
    if (sv.distance_m != null && sv.distance_m > EVIDENCE_MAX_M) {
        return `The nearest street-level imagery is about ${sv.distance_m}m away. That is too far to show you anything about this property, so we are not treating it as evidence.`;
    }
    const bits = [];
    if (sv.distance_m != null && sv.distance_m > 25) {
        bits.push(`Nearest street view is about ${sv.distance_m}m from the pin`);
    } else {
        bits.push('Street view sits on the pin');
    }
    if (sv.captured) bits.push(`captured ${sv.captured}`);
    return `${bits.join(', ')}.`;
}

module.exports = {
    SEARCH_RADII_M,
    FACING_MAX_M,
    EVIDENCE_MAX_M,
    captureStreetView,
    streetViewText,
    findPano,
    distanceM,
    bearing,
    captureLabel,
};
