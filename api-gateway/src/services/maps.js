const axios = require('axios');

function resolveMapsKey() {
    return (
        process.env.GOOGLE_MAPS_KEY ||
        process.env.GOOGLE_MAPS_API_KEY ||
        process.env.GOOGLE_CLOUD_API_KEY ||
        ''
    ).trim();
}

const KNOWN_AREA_PINS = [
    { re: /lekki\s*phase\s*1/i, lat: 6.44781, lng: 3.47235, formatted: 'Lekki Phase 1, Lekki, Lagos, Nigeria' },
    { re: /victoria island/i, lat: 6.4281, lng: 3.4219, formatted: 'Victoria Island, Lagos, Nigeria' },
    { re: /\bikoyi\b/i, lat: 6.4541, lng: 3.4358, formatted: 'Ikoyi, Lagos, Nigeria' },
    { re: /villa nova|\bapo\b/i, lat: 8.983, lng: 7.49, formatted: 'Apo, Abuja, Nigeria' },
    { re: /\blugbe\b/i, lat: 8.973, lng: 7.367, formatted: 'Lugbe, Abuja, Nigeria' },
    { re: /\basokoro\b/i, lat: 9.047, lng: 7.526, formatted: 'Asokoro, Abuja, Nigeria' },
];

function knownAreaPin(address) {
    const q = String(address || '');
    for (const row of KNOWN_AREA_PINS) {
        if (row.re.test(q)) {
            return { lat: row.lat, lng: row.lng, formatted: row.formatted, types: ['neighborhood'], source: 'known_area' };
        }
    }
    return null;
}

function geocodeQueryFallbacks(address) {
    const raw = String(address || '').replace(/\s+/g, ' ').trim();
    if (!raw) return [];
    const withCountry = /nigeria/i.test(raw) ? raw : `${raw}, Nigeria`;
    const commaCity = withCountry
        .replace(/\s+lagos\s*,?\s*nigeria/i, ', Lagos, Nigeria')
        .replace(/\s+abuja\s*,?\s*nigeria/i, ', Abuja, Nigeria');
    const areaOnly = raw
        .replace(/\b(for sale|for rent|bedroom|apartment|flat|duplex)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return [...new Set([raw, withCountry, commaCity, areaOnly ? `${areaOnly}, Nigeria` : null].filter(Boolean))];
}

/** Words that must not count as proof Google found the typed estate. */
const GEOCODE_STOP_TOKENS = new Set([
    'nigeria', 'ng', 'estate', 'estates', 'phase', 'court', 'close', 'street', 'road',
    'avenue', 'gardens', 'garden', 'city', 'layout', 'extension', 'village', 'town',
    'area', 'district', 'housing', 'homes', 'plus', 'new', 'international', 'the',
    'and', 'of', 'in', 'near', 'by', 'lagos', 'abuja', 'state', 'lga', 'plot', 'land',
    'house', 'duplex', 'apartment', 'flat', 'for', 'sale', 'rent', 'bedroom', 'federal',
    'republic',
]);

const PRECISE_GEOCODE_TYPES = new Set([
    'street_address', 'premise', 'subpremise', 'route', 'intersection',
    'neighborhood', 'sublocality', 'sublocality_level_1', 'sublocality_level_2',
    'sublocality_level_3', 'establishment', 'point_of_interest', 'park',
    'airport', 'university', 'shopping_mall', 'plus_code',
]);

const CITY_GEOCODE_TYPES = new Set(['locality', 'administrative_area_level_2', 'postal_town']);

function distinctiveQueryTokens(query) {
    return String(query || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 4 && !GEOCODE_STOP_TOKENS.has(t));
}

function viewportSpanDeg(viewport) {
    if (!viewport || !viewport.northeast || !viewport.southwest) return null;
    return Math.max(
        Math.abs(Number(viewport.northeast.lat) - Number(viewport.southwest.lat)),
        Math.abs(Number(viewport.northeast.lng) - Number(viewport.southwest.lng))
    );
}

/**
 * Google Geocoding with components=country:NG will happily return the country
 * centroid (or a random city) for a nonsense estate name. That pin must not
 * become "Address Verified" or 0m amenities.
 */
function isUsablePlaceGeocode(hit, query) {
    if (!hit || hit.lat == null || hit.lng == null) return false;
    const types = Array.isArray(hit.types) ? hit.types : [];
    const formatted = String(hit.formatted || '').trim();
    if (!formatted) return false;
    if (/^(nigeria|federal republic of nigeria)\.?$/i.test(formatted)) return false;
    if (types.includes('country') && !types.some((t) => PRECISE_GEOCODE_TYPES.has(t) || CITY_GEOCODE_TYPES.has(t))) {
        return false;
    }
    const span = viewportSpanDeg(hit.viewport);
    // Nigeria itself is ~10°. A state-sized blob is not an estate pin.
    if (span != null && span > 2.5) return false;

    const tokens = distinctiveQueryTokens(query);
    const hay = formatted.toLowerCase();
    const tokenMatch = tokens.length ? tokens.some((t) => hay.includes(t)) : null;
    if (tokenMatch === false) return false;

    const hasPrecise = types.some((t) => PRECISE_GEOCODE_TYPES.has(t));
    const hasCity = types.some((t) => CITY_GEOCODE_TYPES.has(t));
    if (hasPrecise) return true;
    if (hasCity && (tokenMatch === true || tokens.length === 0)) return true;
    if (hit.location_type === 'APPROXIMATE' && !hasPrecise && !hasCity) return false;
    if (hit.partial_match && tokenMatch !== true) return false;
    if (hit.source === 'known_area') return true;
    return false;
}

function getDistanceFromLatLonInKm(lat1, lon1, lat2, lon2) {
    const R = 6371; // Radius of the earth in km
    const dLat = deg2rad(lat2 - lat1);
    const dLon = deg2rad(lon2 - lon1);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(deg2rad(lat1)) * Math.cos(deg2rad(lat2)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c; // Distance in km
}

function deg2rad(deg) {
    return deg * (Math.PI / 180);
}

/**
 * Fetch nearby places for a given type.
 */
async function fetchNearbyPlaces(lat, lng, type, radius = 5000) {
    const API_KEY = resolveMapsKey();
    if (!API_KEY) {
        console.warn('⚠️ GOOGLE_MAPS_API_KEY is not set. Mocking POIs.');
        return [];
    }
    
    try {
        const url = `https://maps.googleapis.com/maps/api/place/nearbysearch/json?location=${lat},${lng}&radius=${radius}&type=${type}&key=${API_KEY}`;
        const response = await axios.get(url);
        
        if (response.data.status !== 'OK') {
            if (response.data.status !== 'ZERO_RESULTS') {
                console.error(`[Maps API] Error fetching ${type}: ${response.data.status}`, response.data.error_message);
            }
            return [];
        }

        // Process results and calculate exact distance
        const places = response.data.results.map(place => {
            const distanceKm = getDistanceFromLatLonInKm(
                lat, lng, 
                place.geometry.location.lat, place.geometry.location.lng
            );
            return {
                name: place.name,
                distanceKm: parseFloat(distanceKm.toFixed(2)),
                vicinity: place.vicinity,
                rating: place.rating || null
            };
        });

        // Sort by distance and return top 3
        return places.sort((a, b) => a.distanceKm - b.distanceKm).slice(0, 3);
    } catch (err) {
        console.error(`[Maps API] Request failed for ${type}:`, err.message);
        return [];
    }
}

/**
 * Geocode address/neighborhood to lat/lng
 */
async function geocodeOnce(address, key) {
    const url =
        `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}` +
        `&region=ng&components=country:NG&key=${key}`;
    const response = await axios.get(url);
    if (response.data.status === 'OK' && response.data.results.length > 0) {
        const r = response.data.results[0];
        const geometry = r.geometry || {};
        const loc = geometry.location || {};
        return {
            lat: loc.lat,
            lng: loc.lng,
            formatted: r.formatted_address || address,
            types: r.types || [],
            location_type: geometry.location_type || null,
            viewport: geometry.viewport || null,
            partial_match: Boolean(r.partial_match),
            usable: true,
        };
    }
    return null;
}

async function geocode(address) {
    const key = resolveMapsKey();
    let lastRejected = null;
    if (!key) {
        const known = knownAreaPin(address);
        if (known && isUsablePlaceGeocode(known, address)) return { ...known, usable: true };
        return known ? { ...known, usable: false } : null;
    }
    try {
        for (const q of geocodeQueryFallbacks(address)) {
            const hit = await geocodeOnce(q, key);
            if (!hit) continue;
            if (isUsablePlaceGeocode(hit, address)) return hit;
            lastRejected = { ...hit, usable: false };
        }
    } catch (err) {
        console.error('[Maps API] Geocode failed:', err.message);
    }
    const known = knownAreaPin(address);
    if (known && isUsablePlaceGeocode(known, address)) return { ...known, usable: true };
    return lastRejected;
}

/**
 * Get comprehensive location intelligence for AI generation
 */
async function getLocationIntelligence(lat, lng, addressFallback) {
    let searchLat = lat;
    let searchLng = lng;

    if (!searchLat || !searchLng) {
        if (addressFallback) {
            const coords = await geocode(addressFallback);
            if (coords) {
                searchLat = coords.lat;
                searchLng = coords.lng;
            }
        }
    }

    if (!searchLat || !searchLng) return null;

    const [schools, hospitals, malls] = await Promise.all([
        fetchNearbyPlaces(searchLat, searchLng, 'school', 5000),
        fetchNearbyPlaces(searchLat, searchLng, 'hospital', 5000),
        fetchNearbyPlaces(searchLat, searchLng, 'shopping_mall', 5000)
    ]);

    return {
        schools,
        hospitals,
        malls
    };
}

function geocodePrecision(hit) {
    const types = Array.isArray(hit && hit.types) ? hit.types : [];
    if (types.some((t) => ['street_address', 'premise', 'subpremise'].includes(t))) return 'address';
    if (types.some((t) => ['route', 'intersection'].includes(t))) return 'street';
    if (types.some((t) => ['neighborhood', 'sublocality', 'sublocality_level_1', 'sublocality_level_2'].includes(t))) {
        return 'district';
    }
    if (types.some((t) => ['locality', 'administrative_area_level_2', 'postal_town'].includes(t))) return 'city';
    return 'unknown';
}

/**
 * Find Place is better than Geocode for "4-bed terrace Durumi American International School".
 * Geocode often returns a district centroid; this tries to match the named building.
 */
async function findPlaceFromText(query) {
    const key = resolveMapsKey();
    const q = String(query || '').replace(/\s+/g, ' ').trim();
    if (!key || q.length < 8) return null;
    try {
        const url =
            `https://maps.googleapis.com/maps/api/place/findplacefromtext/json` +
            `?input=${encodeURIComponent(q)}` +
            `&inputtype=textquery` +
            `&fields=geometry,formatted_address,name,types` +
            `&locationbias=rectangle:4,2.5|14,15` +
            `&key=${key}`;
        const response = await axios.get(url, { timeout: 8000 });
        const cand = (response.data && response.data.candidates && response.data.candidates[0]) || null;
        const loc = cand && cand.geometry && cand.geometry.location;
        if (!loc) return null;
        return {
            lat: loc.lat,
            lng: loc.lng,
            formatted: cand.formatted_address || q,
            types: cand.types || [],
            name: cand.name || null,
            source: 'places',
            usable: true,
        };
    } catch (err) {
        console.warn('[Maps API] Find Place skipped:', err.message);
        return null;
    }
}

module.exports = {
    getLocationIntelligence,
    getDistanceFromLatLonInKm,
    geocode,
    knownAreaPin,
    geocodeQueryFallbacks,
    isUsablePlaceGeocode,
    distinctiveQueryTokens,
    geocodePrecision,
    findPlaceFromText,
};
