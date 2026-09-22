/**
 * Location trust ladder for Verification OS.
 *
 * 1. City/state mismatch (Gombe text vs Abuja pin) → must-fix block
 * 2. Area mismatch same city (Maitama vs Wuye) → soft flag / needs-info
 *    NOT auto-reject. Allows estates, gate-vs-unit, spelling variants.
 * 3. Distance bands (same city): ≤2km OK; ~3–5km+ to-check; different city block
 *
 * Intentionally loose on area naming — honest listers often say "near X estate"
 * or mix adjacent districts.
 */

'use strict';

const {
    parseCityAndAddress,
    guessNeighbourhood,
    matchKnownCity,
    corridorOf,
    fold,
} = require('./normalizeLocation');

/** City/state envelopes — hard ladder step 1. */
const NG_CITY_BBOXES = [
    {
        key: 'abuja_fct',
        city: 'Abuja',
        aliases: ['abuja', 'fct', 'federal capital territory', 'federal capital'],
        minLat: 8.4, maxLat: 9.4, minLng: 6.75, maxLng: 7.85,
    },
    {
        key: 'gombe',
        city: 'Gombe',
        aliases: ['gombe'],
        minLat: 9.7, maxLat: 11.6, minLng: 10.3, maxLng: 11.9,
    },
    {
        key: 'kaduna',
        city: 'Kaduna',
        aliases: ['kaduna'],
        minLat: 9.0, maxLat: 11.6, minLng: 6.4, maxLng: 8.9,
    },
    {
        key: 'lagos',
        city: 'Lagos',
        aliases: ['lagos', 'lagos state'],
        minLat: 6.3, maxLat: 6.8, minLng: 2.9, maxLng: 3.7,
    },
    {
        key: 'kano',
        city: 'Kano',
        aliases: ['kano'],
        minLat: 11.3, maxLat: 12.2, minLng: 8.2, maxLng: 8.9,
    },
    {
        key: 'rivers',
        city: 'Port Harcourt',
        aliases: ['port harcourt', 'rivers', 'phc'],
        minLat: 4.6, maxLat: 5.2, minLng: 6.7, maxLng: 7.3,
    },
    {
        key: 'enugu',
        city: 'Enugu',
        aliases: ['enugu'],
        minLat: 6.3, maxLat: 6.7, minLng: 7.3, maxLng: 7.7,
    },
    {
        key: 'plateau',
        city: 'Jos',
        aliases: ['jos', 'plateau'],
        minLat: 9.7, maxLat: 10.1, minLng: 8.7, maxLng: 9.1,
    },
    {
        key: 'niger_minna',
        city: 'Minna',
        aliases: ['minna'],
        minLat: 9.4, maxLat: 9.8, minLng: 6.4, maxLng: 6.7,
    },
];

/**
 * Approximate district centroids for area drift (same-city soft ladder).
 * Generous — used only for relative distance, not cadastral truth.
 */
const AREA_CENTROIDS = {
    Abuja: {
        maitama: { lat: 9.088, lng: 7.495, aliases: ['maitama'] },
        asokoro: { lat: 9.047, lng: 7.526, aliases: ['asokoro'] },
        wuse: { lat: 9.064, lng: 7.467, aliases: ['wuse', 'wuse 2', 'wuse ii'] },
        wuye: { lat: 9.048, lng: 7.450, aliases: ['wuye'] },
        jabi: { lat: 9.064, lng: 7.432, aliases: ['jabi'] },
        utako: { lat: 9.070, lng: 7.440, aliases: ['utako'] },
        gwarinpa: { lat: 9.110, lng: 7.400, aliases: ['gwarinpa', 'gwarimpa'] },
        'life-camp': { lat: 9.090, lng: 7.390, aliases: ['life camp', 'lifecamp'] },
        lokogoma: { lat: 9.000, lng: 7.460, aliases: ['lokogoma'] },
        garki: { lat: 9.030, lng: 7.485, aliases: ['garki'] },
        apo: { lat: 8.980, lng: 7.520, aliases: ['apo'] },
        kubwa: { lat: 9.155, lng: 7.330, aliases: ['kubwa'] },
        lugbe: { lat: 8.980, lng: 7.370, aliases: ['lugbe'] },
        katampe: { lat: 9.100, lng: 7.440, aliases: ['katampe'] },
        jahi: { lat: 9.100, lng: 7.420, aliases: ['jahi'] },
        guzape: { lat: 9.040, lng: 7.510, aliases: ['guzape'] },
        durumi: { lat: 9.015, lng: 7.480, aliases: ['durumi'] },
        gudu: { lat: 9.010, lng: 7.490, aliases: ['gudu'] },
        galadimawa: { lat: 8.995, lng: 7.440, aliases: ['galadimawa'] },
        mpape: { lat: 9.130, lng: 7.490, aliases: ['mpape'] },
        karu: { lat: 9.020, lng: 7.580, aliases: ['karu'] },
        nyanya: { lat: 9.000, lng: 7.570, aliases: ['nyanya'] },
        cbd: { lat: 9.057, lng: 7.495, aliases: ['cbd', 'central business district'] },
        games_village: { lat: 9.020, lng: 7.455, aliases: ['games village'] },
        kaura: { lat: 9.075, lng: 7.410, aliases: ['kaura'] },
        bwari: { lat: 9.280, lng: 7.380, aliases: ['bwari'] },
        gwagwalada: { lat: 8.940, lng: 7.080, aliases: ['gwagwalada'] },
    },
    Kaduna: {
        barnawa: { lat: 10.480, lng: 7.440, aliases: ['barnawa'] },
        malali: { lat: 10.560, lng: 7.470, aliases: ['malali'] },
        kakuri: { lat: 10.450, lng: 7.430, aliases: ['kakuri'] },
        sabo: { lat: 10.520, lng: 7.420, aliases: ['sabo', 'sabon tasha'] },
    },
};

// Same-city distance bands (metres) — founder ladder.
const AREA_OK_M = 2000;
const AREA_SOFT_M = 3500; // start soft to-check
const AREA_STRONG_M = 5000;

function pointInCityBbox(lat, lng, bbox) {
    return lat >= bbox.minLat && lat <= bbox.maxLat
        && lng >= bbox.minLng && lng <= bbox.maxLng;
}

function haversineMeters(a, b) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const lat1 = toRad(a.lat);
    const lat2 = toRad(b.lat);
    const h = Math.sin(dLat / 2) ** 2
        + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
}

function extractCityHits(text) {
    const hay = fold(text);
    if (!hay) return [];
    const hits = [];
    for (const place of NG_CITY_BBOXES) {
        if (place.aliases.some((a) => hay.includes(fold(a)))) hits.push(place);
    }
    return hits;
}

function resolveAreaCentroid(city, areaName) {
    if (!city || !areaName) return null;
    const cityMap = AREA_CENTROIDS[city];
    if (!cityMap) return null;
    const f = fold(areaName);
    for (const [slug, entry] of Object.entries(cityMap)) {
        const aliases = entry.aliases || [slug];
        if (aliases.some((a) => f === fold(a) || f.includes(fold(a)) || fold(a).includes(f))) {
            return { slug, lat: entry.lat, lng: entry.lng, label: aliases[0] };
        }
    }
    return null;
}

function nearestAreaToPin(city, lat, lng) {
    const cityMap = AREA_CENTROIDS[city];
    if (!cityMap) return null;
    let best = null;
    for (const [slug, entry] of Object.entries(cityMap)) {
        const dist = haversineMeters({ lat, lng }, { lat: entry.lat, lng: entry.lng });
        if (!best || dist < best.distance_m) {
            best = {
                slug,
                label: (entry.aliases && entry.aliases[0]) || slug,
                lat: entry.lat,
                lng: entry.lng,
                distance_m: dist,
            };
        }
    }
    return best;
}

/**
 * Run the location ladder. Returns 0–2 findings (city block and/or area flag).
 */
function evaluateLocationLadder({
    lat,
    lng,
    city,
    propCity,
    lgaOrArea,
    addressLine,
    address,
    location,
    title,
    neighborhood,
    area,
}) {
    const findings = [];
    if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) {
        return findings;
    }

    const declaredText = [
        city, propCity, lgaOrArea, addressLine, address, location, title, neighborhood, area,
    ].filter(Boolean).join(' | ');

    const parsed = parseCityAndAddress(
        city || propCity || '',
        [addressLine, address, location, title, neighborhood, area, lgaOrArea].filter(Boolean).join(', '),
    );

    // ── Step 1: city/state mismatch → must-fix ────────────────────────────
    const cityHits = extractCityHits(declaredText);
    const uniqueCityKeys = [...new Set(cityHits.map((p) => p.key))];

    if (uniqueCityKeys.length > 1) {
        // Gombe + Kaduna in same title — always block.
        findings.push({
            code: 'geo.city_pin_mismatch',
            severity: 'block',
            section: 2,
            message:
                `Address text names conflicting cities/states (${uniqueCityKeys.join(' vs ')}) — `
                + 'clarify city/state before trusting the pin.',
            payload: {
                ladder: 'city_state',
                declared_places: uniqueCityKeys,
                latitude: lat,
                longitude: lng,
                declared_text: declaredText.slice(0, 240),
                conflict: 'declared_text',
            },
        });
        return findings; // city conflict dominates; skip soft area noise
    }

    const declaredCityHit = cityHits[0]
        || (parsed.city && NG_CITY_BBOXES.find((p) => fold(p.city) === fold(parsed.city)))
        || null;

    if (declaredCityHit && !pointInCityBbox(lat, lng, declaredCityHit)) {
        const pinCity = NG_CITY_BBOXES.find((p) => pointInCityBbox(lat, lng, p));
        findings.push({
            code: 'geo.city_pin_mismatch',
            severity: 'block',
            section: 2,
            message:
                `Declared location mentions ${declaredCityHit.city} but coordinates fall `
                + `${pinCity ? `in ${pinCity.city}` : 'outside that region'} `
                + `(${lat.toFixed(4)}, ${lng.toFixed(4)}). Must-fix before approve.`,
            payload: {
                ladder: 'city_state',
                declared_place: declaredCityHit.key,
                pin_place: pinCity?.key || null,
                latitude: lat,
                longitude: lng,
                declared_text: declaredText.slice(0, 240),
            },
        });
        return findings;
    }

    // ── Step 2: area mismatch same city → soft to-check ─────────────────────
    const cityName = declaredCityHit?.city
        || parsed.city
        || matchKnownCity(declaredText)
        || (pointInCityBbox(lat, lng, NG_CITY_BBOXES[0]) ? 'Abuja' : null);

    const declaredArea = parsed.neighbourhood
        || neighborhood
        || area
        || lgaOrArea
        || guessNeighbourhood(declaredText, cityName);

    if (!cityName || !declaredArea) return findings;

    // Skip ultra-generic tokens that are not real districts.
    const generic = /^(near|estate|phase|close|street|road|avenue|district|area)$/i;
    if (generic.test(fold(declaredArea))) return findings;

    const declaredCentroid = resolveAreaCentroid(cityName, declaredArea);
    if (!declaredCentroid) {
        // Unknown area name — do not invent a hard fail (estates / new spells).
        return findings;
    }

    const distM = haversineMeters(
        { lat, lng },
        { lat: declaredCentroid.lat, lng: declaredCentroid.lng },
    );

    if (distM <= AREA_OK_M) return findings;

    const pinArea = nearestAreaToPin(cityName, lat, lng);
    // Same corridor (Maitama↔Asokoro) within soft band → info only, no flag.
    const declaredCorr = corridorOf(cityName, declaredArea);
    const pinCorr = pinArea ? corridorOf(cityName, pinArea.label) : null;
    if (declaredCorr && pinCorr && declaredCorr === pinCorr && distM < AREA_STRONG_M) {
        return findings;
    }

    if (distM < AREA_SOFT_M) {
        // 2–3.5km: informational only — do not dock trust via open flag.
        return findings;
    }

    // ≥3.5km same city: soft to-check flag (not block / not auto-reject).
    const severity = distM >= AREA_STRONG_M ? 'flag' : 'flag';
    findings.push({
        code: 'geo.area_pin_mismatch',
        severity,
        section: 2,
        message:
            `Declared area "${declaredArea}" is ~${Math.round(distM / 100) * 100}m from the pin`
            + (pinArea ? ` (pin nearer "${pinArea.label}")` : '')
            + '. Same city — needs-info / reviewer check, not auto-reject. '
            + 'Estates, gate vs unit, and spelling variants are OK.',
        payload: {
            ladder: 'area_same_city',
            declared_area: declaredArea,
            declared_area_slug: declaredCentroid.slug,
            pin_area: pinArea?.label || null,
            pin_area_slug: pinArea?.slug || null,
            distance_m: Math.round(distM),
            band: distM >= AREA_STRONG_M ? 'strong_to_check' : 'soft_to_check',
            city: cityName,
            latitude: lat,
            longitude: lng,
            auto_reject: false,
        },
    });

    return findings;
}

module.exports = {
    NG_CITY_BBOXES,
    AREA_CENTROIDS,
    AREA_OK_M,
    AREA_SOFT_M,
    AREA_STRONG_M,
    evaluateLocationLadder,
    resolveAreaCentroid,
    nearestAreaToPin,
    haversineMeters,
    pointInCityBbox,
};
