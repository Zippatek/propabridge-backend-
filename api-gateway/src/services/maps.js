const axios = require('axios');

function resolveMapsKey() {
    return (
        process.env.GOOGLE_MAPS_KEY ||
        process.env.GOOGLE_MAPS_API_KEY ||
        process.env.GOOGLE_CLOUD_API_KEY ||
        ''
    ).trim();
}

const API_KEY = resolveMapsKey();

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
async function geocode(address) {
    if (!API_KEY) return null;
    try {
        const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${API_KEY}`;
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
    } catch (err) {
        console.error('[Maps API] Geocode failed:', err.message);
    }
    return null;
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
    geocode
};
