/**
 * Run: node api-gateway/src/services/maps.test.js
 */
'use strict';

const assert = require('assert');
const { isUsablePlaceGeocode, distinctiveQueryTokens, geocodeQueryFallbacks } = require('./maps');

{
    const tokens = distinctiveQueryTokens('glendaleplus estate');
    assert.deepStrictEqual(tokens, ['glendaleplus']);
}

{
    const nigeria = {
        lat: 9.082,
        lng: 8.6753,
        formatted: 'Nigeria',
        types: ['country', 'political'],
        location_type: 'APPROXIMATE',
        viewport: { northeast: { lat: 13.9, lng: 14.7 }, southwest: { lat: 4.2, lng: 2.7 } },
        partial_match: true,
    };
    assert.strictEqual(isUsablePlaceGeocode(nigeria, 'glendaleplus estate'), false);
}

{
    const ota = {
        lat: 6.7,
        lng: 3.23,
        formatted: 'Ota, Ogun, Nigeria',
        types: ['locality', 'political'],
        location_type: 'APPROXIMATE',
        viewport: { northeast: { lat: 6.75, lng: 3.28 }, southwest: { lat: 6.65, lng: 3.18 } },
        partial_match: true,
    };
    assert.strictEqual(isUsablePlaceGeocode(ota, 'glendaleplus estate'), false);
}

{
    const lekki = {
        lat: 6.44781,
        lng: 3.47235,
        formatted: 'Lekki Phase 1, Lekki, Lagos, Nigeria',
        types: ['neighborhood', 'political'],
        location_type: 'APPROXIMATE',
        source: 'known_area',
    };
    assert.strictEqual(isUsablePlaceGeocode(lekki, 'Lekki Phase 1'), true);
}

{
    const maitama = {
        lat: 9.08,
        lng: 7.49,
        formatted: 'Maitama, Abuja, Nigeria',
        types: ['neighborhood', 'political'],
        location_type: 'GEOMETRIC_CENTER',
    };
    assert.strictEqual(isUsablePlaceGeocode(maitama, 'Maitama Abuja'), true);
}

{
    const q = geocodeQueryFallbacks('glendaleplus estate');
    assert.ok(q.includes('glendaleplus estate, Nigeria'));
}

console.log('maps.test.js ok');
