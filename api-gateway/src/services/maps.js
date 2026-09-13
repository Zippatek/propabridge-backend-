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
        return {
            lat: r.geometry.location.lat,
            lng: r.geometry.location.lng,
            formatted: r.formatted_address || address,
            types: r.types || [],
        };
    }
    return null;
}

async function geocode(address) {
    const key = resolveMapsKey();
    if (!key) return knownAreaPin(address);
    try {
        for (const q of geocodeQueryFallbacks(address)) {
            const hit = await geocodeOnce(q, key);
            if (hit) return hit;
        }
    } catch (err) {
        console.error('[Maps API] Geocode failed:', err.message);
    }
    return knownAreaPin(address);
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

module.exports = {
    getLocationIntelligence,
    getDistanceFromLatLonInKm,
    geocode,
    knownAreaPin,
    geocodeQueryFallbacks,
};
