/**
 * Resolve each landmark named in an advert, independently.
 *
 * Google Places Text Search (New), with a `locationRestriction` circle over the
 * district so a query for "American International School" cannot come back with
 * the one in Lagos. Restriction, not bias: the API will not reach outside it.
 *
 * The gate that matters is TOKEN OVERLAP. Places will cheerfully return the
 * nearest plausible thing for a query it does not recognise, so a result only
 * counts if a distinctive word from the advert's landmark string actually
 * appears in the returned displayName. `distinctiveQueryTokens()` from maps.js
 * already knows which Nigerian address words carry no information ("estate",
 * "road", "international"), and reusing it keeps one definition of that list.
 *
 * What we keep is the `place_id`. It is a permanent handle under the Google
 * Maps Platform terms and it is what lets us re-fetch a coordinate later
 * instead of storing one indefinitely. The lat/lng that comes back with it is
 * a 30-day cacheable value and is labelled as such for the caller.
 *
 * Landmarks resolve independently and one failure does not sink the others.
 * If NOTHING resolves the caller stops at district tier — that is the designed
 * outcome, not an error.
 */

'use strict';

const { distinctiveQueryTokens } = require('../maps');
const { haversineM } = require('./geo');

const TEXT_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';

const FIELD_MASK = [
    'places.id',
    'places.displayName',
    'places.formattedAddress',
    'places.location',
    'places.types',
    'places.primaryType',
].join(',');

/** Default circle when the district polygon gives us nothing better. */
const DEFAULT_RESTRICTION_RADIUS_M = 6000;
/** Places (New) caps locationRestriction circles at 50 km. */
const MAX_RESTRICTION_RADIUS_M = 50000;

function mapsKey() {
    return (
        process.env.GOOGLE_MAPS_KEY ||
        process.env.GOOGLE_MAPS_API_KEY ||
        process.env.GOOGLE_CLOUD_API_KEY ||
        ''
    ).trim();
}

/**
 * Words that describe what a landmark IS rather than which one it is.
 *
 * maps.js's stop list is tuned for validating a geocode of an address, so it
 * keeps words like "school" and "market" that genuinely help there. For
 * landmark matching they are noise: "Nigerian Turkish International School"
 * and "Lebanese International School" share nothing but their category, and
 * treating that as a match is exactly the wrong-building error we are removing.
 *
 * Layered on top of the shared helper rather than added to it, so geocode
 * validation keeps the behaviour it was tuned for.
 */
const LANDMARK_GENERIC_TOKENS = new Set([
    'school', 'academy', 'college', 'university', 'primary', 'secondary',
    'nursery', 'market', 'mall', 'plaza', 'shopping', 'church', 'cathedral',
    'mosque', 'hospital', 'clinic', 'medical', 'centre', 'center', 'complex',
    'station', 'filling', 'petrol', 'fuel', 'depot', 'junction', 'roundabout',
    'bridge', 'park', 'hotel', 'suites', 'bank', 'building', 'tower', 'towers',
    'gate', 'office', 'headquarters', 'branch', 'limited', 'company',
    'ventures', 'enterprises', 'global', 'group', 'model', 'central', 'main',
]);

function landmarkTokens(text) {
    return distinctiveQueryTokens(text).filter((t) => !LANDMARK_GENERIC_TOKENS.has(t));
}

/**
 * Do the advert's words and the returned name actually share anything?
 *
 * Both sides are reduced to distinctive tokens — words that identify WHICH
 * landmark, not what kind it is. We accept a prefix match of 5+ characters so
 * common Nigerian spelling drift does not throw away a correct hit.
 *
 * An advert that named nothing distinctive ("the filling station") abstains
 * rather than matching the first filling station Places offers.
 *
 * Returns { ok, overlap, advert_tokens, name_tokens, ratio }.
 */
function tokenOverlap(advertName, candidateName, extraHaystack = '') {
    const advertTokens = landmarkTokens(advertName);
    const nameTokens = landmarkTokens(`${candidateName || ''} ${extraHaystack || ''}`);

    if (!advertTokens.length) {
        // Nothing distinctive was said, so nothing can be confirmed.
        return { ok: false, overlap: [], advert_tokens: [], name_tokens: nameTokens, ratio: 0, reason: 'no_distinctive_tokens_in_advert' };
    }
    if (!nameTokens.length) {
        return { ok: false, overlap: [], advert_tokens: advertTokens, name_tokens: [], ratio: 0, reason: 'no_distinctive_tokens_in_result' };
    }

    const overlap = [];
    for (const a of advertTokens) {
        const hit = nameTokens.find(
            (n) =>
                n === a ||
                (a.length >= 5 && n.startsWith(a.slice(0, 5))) ||
                (n.length >= 5 && a.startsWith(n.slice(0, 5))),
        );
        if (hit && !overlap.includes(a)) overlap.push(a);
    }

    const ratio = overlap.length / advertTokens.length;
    return {
        ok: overlap.length > 0,
        overlap,
        advert_tokens: advertTokens,
        name_tokens: nameTokens,
        ratio: Math.round(ratio * 100) / 100,
        reason: overlap.length ? null : 'no_token_overlap',
    };
}

/**
 * Build the locationRestriction for Text Search (New).
 *
 * The API accepts only a RECTANGLE here — a circle is valid for
 * `locationBias`, which merely nudges ranking and will still return results
 * from anywhere. We want the hard version, so we take the district's bounding
 * rectangle. The polygon itself is then checked on each result, because a
 * rectangle around an irregular district still admits some slack.
 */
function restrictionRectangle(district) {
    if (!district) return null;

    // Prefer the real polygon's extent; fall back to a box around the centre.
    let box = null;
    if (district.polygon) {
        const { geometryBbox } = require('./geo');
        box = geometryBbox(district.polygon);
    }
    if (!box) {
        const centre = district.centre;
        if (!centre || !Number.isFinite(Number(centre.lat)) || !Number.isFinite(Number(centre.lng))) {
            return null;
        }
        const radius = Math.min(
            MAX_RESTRICTION_RADIUS_M,
            Math.max(500, Math.round(Number(district.radius_m) || DEFAULT_RESTRICTION_RADIUS_M)),
        );
        const { bboxAround } = require('./geo');
        box = bboxAround(Number(centre.lat), Number(centre.lng), radius);
    }
    if (!box) return null;

    return {
        rectangle: {
            low: { latitude: box.minLat, longitude: box.minLng },
            high: { latitude: box.maxLat, longitude: box.maxLng },
        },
    };
}

/** One Places Text Search (New) call. Returns [] on any failure. */
async function textSearch(query, restriction, { key, timeoutMs = 9000, maxResults = 8 } = {}) {
    const apiKey = key || mapsKey();
    if (!apiKey) return { places: [], error: 'maps_key_missing' };
    const body = {
        textQuery: String(query || '').slice(0, 300),
        maxResultCount: maxResults,
        languageCode: 'en',
        regionCode: 'NG',
    };
    if (restriction) body.locationRestriction = restriction;

    try {
        const res = await fetch(TEXT_SEARCH_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': apiKey,
                'X-Goog-FieldMask': FIELD_MASK,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
            return { places: [], error: `http_${res.status}` };
        }
        const data = await res.json();
        return { places: Array.isArray(data.places) ? data.places : [] };
    } catch (err) {
        return { places: [], error: err.message };
    }
}

function displayNameOf(place) {
    if (!place) return '';
    const dn = place.displayName;
    if (typeof dn === 'string') return dn;
    return (dn && dn.text) || '';
}

/**
 * Resolve ONE landmark string inside the district.
 *
 * @param {{name:string, relation?:string}} landmark
 * @param {{centre:{lat,lng}, radius_m?:number, polygon?:object, name?:string}} district
 * @returns {Promise<object>} resolved landmark or an abstention with a reason
 */
async function resolveLandmark(landmark, district, opts = {}) {
    const name = String((landmark && landmark.name) || '').trim();
    const relation = (landmark && landmark.relation) || null;
    const base = { query: name, relation, resolved: false };

    if (!name) return { ...base, reason: 'empty_landmark' };

    const restriction = restrictionRectangle(district);
    if (!restriction && !opts.allowUnrestricted) {
        // Without a district we cannot restrict the search, and an unrestricted
        // Places query is exactly the wrong-city failure we are here to remove.
        return { ...base, reason: 'no_district_restriction' };
    }

    // Name the district (and Abuja for FCT) in the query so "Diplomatic Zone"
    // is searched as a neighbourhood/POI inside that city, not a countrywide hit.
    const queryBits = [name];
    if (district && district.name && !new RegExp(`\\b${String(district.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(name)) {
        queryBits.push(district.name);
    }
    if (district && /^(fct|abuja)$/i.test(String(district.state || ''))) queryBits.push('Abuja');
    const query = queryBits.join(', ');
    if (opts.budget && !opts.budget.spend('text_search', name)) {
        return { ...base, reason: 'budget_exhausted' };
    }
    const { places, error } = await (opts.textSearch || textSearch)(query, restriction, opts);
    if (error && !places.length) return { ...base, reason: `places_error:${error}` };
    if (!places.length) return { ...base, reason: 'no_places_results' };

    const rejected = [];
    for (const p of places) {
        const dn = displayNameOf(p);
        const gate = tokenOverlap(name, dn, p.formattedAddress || '');
        const lat = p.location && Number(p.location.latitude);
        const lng = p.location && Number(p.location.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
            rejected.push({ name: dn, reason: 'no_location' });
            continue;
        }
        if (!gate.ok) {
            rejected.push({ name: dn, reason: gate.reason, overlap: gate.overlap });
            continue;
        }
        const neighbourhoodish = (p.types || []).some((t) =>
            /neighborhood|neighbourhood|sublocality|colloquial_area/i.test(String(t)),
        ) || /\bzone\b/i.test(dn);
        // Inside the district polygon if we have one. Neighbourhood/zone POIs
        // (Diplomatic Zone) may sit on a GRID3 edge; the locationRestriction
        // already kept the search inside Abuja / the district box.
        if (district && district.polygon && !neighbourhoodish) {
            const { pointInPolygon } = require('./geo');
            if (!pointInPolygon(lat, lng, district.polygon)) {
                rejected.push({ name: dn, reason: 'outside_district_polygon' });
                continue;
            }
        }
        return {
            query: name,
            relation,
            resolved: true,
            // place_id is the durable handle. It is explicitly exempt from the
            // 30-day coordinate caching limit, so this is what we store.
            place_id: p.id || null,
            display_name: dn,
            formatted_address: p.formattedAddress || null,
            types: p.types || [],
            primary_type: p.primaryType || null,
            lat,
            lng,
            // The coordinate is Google-derived and therefore time-limited.
            coordinate_source: 'google_places',
            coordinate_fetched_at: new Date().toISOString(),
            token_overlap: gate.overlap,
            token_ratio: gate.ratio,
            distance_from_district_centre_m:
                district && district.centre
                    ? Math.round(haversineM(district.centre.lat, district.centre.lng, lat, lng))
                    : null,
        };
    }

    return {
        ...base,
        reason: 'no_result_passed_token_gate',
        rejected: rejected.slice(0, 5),
    };
}

/**
 * Resolve every landmark in the advert. Independent, and tolerant of partial
 * failure — one landmark resolving is enough to leave district tier.
 *
 * @returns {Promise<{resolved:Array, unresolved:Array, any:boolean}>}
 */
async function resolveLandmarks(landmarks, district, opts = {}) {
    const list = (landmarks || []).filter((l) => l && l.name).slice(0, 4);
    if (!list.length) return { resolved: [], unresolved: [], any: false };

    const settled = [];
    for (const l of list) {
        try {
            settled.push(await resolveLandmark(l, district, opts));
        } catch (err) {
            settled.push({ query: l.name, relation: l.relation || null, resolved: false, reason: err.message });
        }
    }
    const resolved = settled.filter((r) => r.resolved);
    const unresolved = settled.filter((r) => !r.resolved);
    return { resolved, unresolved, any: resolved.length > 0 };
}

module.exports = {
    TEXT_SEARCH_URL,
    FIELD_MASK,
    DEFAULT_RESTRICTION_RADIUS_M,
    MAX_RESTRICTION_RADIUS_M,
    mapsKey,
    LANDMARK_GENERIC_TOKENS,
    landmarkTokens,
    tokenOverlap,
    restrictionRectangle,
    textSearch,
    displayNameOf,
    resolveLandmark,
    resolveLandmarks,
};
