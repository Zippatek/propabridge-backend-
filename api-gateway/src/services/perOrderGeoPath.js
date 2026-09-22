/**
 * The Google call sequence for ONE L1 order, with a hard budget.
 *
 * L1 Remote is ₦50,000 in Nigeria and US$40 for diaspora buyers. That has to
 * cover every API call, so the geo path is fixed and counted rather than left
 * to whatever the code happens to ask for. Tier 1–3 in the research report
 * maps onto this sequence:
 *
 *   1. Geocoding                — 1 call.  Where is this district?
 *   2. Places Text Search (New) — 2 calls. Resolve up to two landmarks, each
 *                                 with a district locationRestriction.
 *   3. Places Nearby Search     — 1 call.  Candidate POIs around the region.
 *   4. Street View METADATA     — 1 call.  FREE AND UNLIMITED. Always query
 *                                 this before spending anything on imagery;
 *                                 it tells us whether a pano exists and how
 *                                 far away it is, which is often enough to
 *                                 decide we should not buy the picture.
 *   5. Street View Static       — up to 3 frames, and only if metadata found a
 *                                 pano close enough to be evidence.
 *
 * No new paid vendors. No SkySat, no Maxar, no what3words. Everything here
 * runs on the GOOGLE_MAPS_API_KEY the L1 flow already has.
 *
 * The budget is enforced, not advisory: `spend()` refuses once a bucket is
 * exhausted, so a pathological advert with nine landmarks cannot quietly cost
 * nine text searches.
 */

'use strict';

/** Per-order ceilings. Metadata is free, so it is not capped by cost. */
const BUDGET = {
    geocode: 1,
    text_search: 2,
    nearby_search: 1,
    street_view_metadata: 4,
    street_view_static: 3,
};

/** Street View metadata is documented as free and unlimited. */
const FREE_BUCKETS = new Set(['street_view_metadata']);

function mapsKey() {
    return (
        process.env.GOOGLE_MAPS_KEY ||
        process.env.GOOGLE_MAPS_API_KEY ||
        process.env.GOOGLE_CLOUD_API_KEY ||
        ''
    ).trim();
}

function configured() {
    return Boolean(mapsKey());
}

/**
 * A counter with teeth. Create one per order and pass it down.
 */
function createGeoBudget(overrides = {}) {
    const limits = { ...BUDGET, ...overrides };
    const used = Object.fromEntries(Object.keys(limits).map((k) => [k, 0]));
    const log = [];
    return {
        limits,
        used,
        log,
        /** Claim one call from a bucket. False means "do not make the call". */
        spend(bucket, note) {
            if (!(bucket in used)) return false;
            if (used[bucket] >= limits[bucket]) {
                log.push({ bucket, allowed: false, note: note || null });
                return false;
            }
            used[bucket] += 1;
            log.push({ bucket, allowed: true, note: note || null });
            return true;
        },
        remaining(bucket) {
            return Math.max(0, (limits[bucket] || 0) - (used[bucket] || 0));
        },
        /** Billable calls only — metadata is free and excluded. */
        billableCalls() {
            return Object.entries(used)
                .filter(([b]) => !FREE_BUCKETS.has(b))
                .reduce((n, [, v]) => n + v, 0);
        },
        summary() {
            return {
                used: { ...used },
                limits: { ...limits },
                billable_calls: this.billableCalls(),
                free_calls: [...FREE_BUCKETS].reduce((n, b) => n + (used[b] || 0), 0),
            };
        },
    };
}

/**
 * Street View metadata. Free, unlimited, and the gate in front of every
 * Static request.
 *
 * Returns the nearest pano and its distance so the caller can decide whether
 * an image is worth buying: beyond ~150 m the frame is not evidence about
 * this property, so we simply do not spend.
 */
async function streetViewMetadata(lat, lng, budget, { radii = [40, 150, 400, 900] } = {}) {
    const key = mapsKey();
    if (!key) return { found: false, reason: 'maps_key_missing' };
    const { distanceM } = require('./streetView');

    for (const radius of radii) {
        if (budget && !budget.spend('street_view_metadata', `radius=${radius}`)) break;
        const url =
            `https://maps.googleapis.com/maps/api/streetview/metadata` +
            `?location=${lat},${lng}&radius=${radius}&source=outdoor&key=${key}`;
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
            const data = await res.json();
            if (data && data.status === 'OK' && data.location) {
                const panoLat = Number(data.location.lat);
                const panoLng = Number(data.location.lng);
                return {
                    found: true,
                    // pano_id is exempt from the 30-day caching limit and may
                    // be stored permanently, unlike the coordinate.
                    pano_id: data.pano_id || null,
                    lat: panoLat,
                    lng: panoLng,
                    date: data.date || null,
                    distance_m: distanceM(panoLat, panoLng, Number(lat), Number(lng)),
                    searched_radius_m: radius,
                };
            }
            if (data && data.status && data.status !== 'ZERO_RESULTS' && data.status !== 'NOT_FOUND') {
                return { found: false, reason: data.status };
            }
        } catch (e) {
            return { found: false, reason: `metadata_error:${e.message}` };
        }
    }
    return { found: false, reason: 'ZERO_RESULTS' };
}

/**
 * Places Nearby Search (New) for candidate POIs around the resolved region.
 * One call per order. Unlike Text Search, Nearby DOES accept a circle here.
 */
async function nearbyCandidates(lat, lng, budget, { radiusM = 400, types = [], maxResults = 10 } = {}) {
    const key = mapsKey();
    if (!key) return { status: 'not_run', note: 'maps_key_missing', places: [] };
    if (budget && !budget.spend('nearby_search')) {
        return { status: 'not_run', note: 'budget_exhausted', places: [] };
    }
    try {
        const res = await fetch('https://places.googleapis.com/v1/places:searchNearby', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': key,
                'X-Goog-FieldMask': 'places.id,places.displayName,places.location,places.types',
            },
            body: JSON.stringify({
                maxResultCount: maxResults,
                includedTypes: types.length ? types : undefined,
                locationRestriction: {
                    circle: {
                        center: { latitude: Number(lat), longitude: Number(lng) },
                        radius: Math.min(50000, Math.max(50, radiusM)),
                    },
                },
            }),
            signal: AbortSignal.timeout(9000),
        });
        if (!res.ok) return { status: 'not_run', note: `http_${res.status}`, places: [] };
        const data = await res.json();
        return {
            status: 'complete',
            places: (data.places || []).map((p) => ({
                place_id: p.id || null,
                name: (p.displayName && p.displayName.text) || null,
                lat: p.location && Number(p.location.latitude),
                lng: p.location && Number(p.location.longitude),
                types: p.types || [],
            })),
        };
    } catch (e) {
        return { status: 'not_run', note: e.message, places: [] };
    }
}

/**
 * Should we spend on Street View Static imagery at all?
 *
 * Metadata has already told us where the nearest camera is. If it is far
 * enough away that the frame would not be about this property, buying it
 * wastes the order's budget and produces a misleading picture.
 */
function shouldBuyStreetImagery(meta, { evidenceMaxM = 150 } = {}) {
    if (!meta || !meta.found) return { buy: false, reason: 'no_pano' };
    if (!Number.isFinite(Number(meta.distance_m))) return { buy: true, reason: 'distance_unknown' };
    if (Number(meta.distance_m) > evidenceMaxM) {
        return {
            buy: false,
            reason: 'pano_too_far_to_be_evidence',
            distance_m: meta.distance_m,
        };
    }
    return { buy: true, reason: 'pano_close_enough', distance_m: meta.distance_m };
}

/**
 * Describe the planned sequence without making any calls. Used by ops and by
 * the report's methodology note.
 */
function plannedSequence() {
    return [
        { step: 1, api: 'Geocoding', calls: BUDGET.geocode, billable: true, purpose: 'locate the district' },
        { step: 2, api: 'Places Text Search (New)', calls: BUDGET.text_search, billable: true, purpose: 'resolve named landmarks inside the district' },
        { step: 3, api: 'Places Nearby Search (New)', calls: BUDGET.nearby_search, billable: true, purpose: 'candidate points of interest around the region' },
        { step: 4, api: 'Street View metadata', calls: BUDGET.street_view_metadata, billable: false, purpose: 'find the nearest pano and its distance — free, always queried first' },
        { step: 5, api: 'Street View Static', calls: BUDGET.street_view_static, billable: true, purpose: 'up to three frames, only when a pano is close enough to be evidence' },
    ];
}

module.exports = {
    BUDGET,
    FREE_BUCKETS,
    mapsKey,
    configured,
    createGeoBudget,
    streetViewMetadata,
    nearbyCandidates,
    shouldBuyStreetImagery,
    plannedSequence,
};
