/**
 * Lightweight assertions for the location trust ladder.
 * Run: node api-gateway/src/services/locationConsistency.test.js
 */
'use strict';

const assert = require('assert');
const { evaluateLocationLadder } = require('./locationConsistency');

function codes(findings) {
    return findings.map((f) => `${f.code}:${f.severity}`);
}

// 1. Gombe text + Abuja pin → city must-fix
{
    const f = evaluateLocationLadder({
        lat: 9.06,
        lng: 7.49,
        title: 'duplex — BCGA Near Bogo Primary School, Gombe , 5 bath, Kaduna',
        city: 'Gombe',
        addressLine: 'BCGA Near Bogo Primary School, Gombe',
    });
    assert.ok(f.some((x) => x.code === 'geo.city_pin_mismatch' && x.severity === 'block'), codes(f));
    assert.ok(!f.some((x) => x.code === 'geo.area_pin_mismatch'), 'city conflict should short-circuit area');
}

// 2. Maitama claimed, Wuye pin (~3–5km) → soft area flag, NOT block
{
    const f = evaluateLocationLadder({
        lat: 9.048,
        lng: 7.450, // Wuye centroid
        city: 'Abuja',
        neighborhood: 'Maitama',
        addressLine: 'Maitama, Abuja',
    });
    assert.ok(f.some((x) => x.code === 'geo.area_pin_mismatch' && x.severity === 'flag'), codes(f));
    assert.ok(!f.some((x) => x.severity === 'block'), 'area mismatch must not block');
    assert.strictEqual(f[0].payload.auto_reject, false);
}

// 3. Same area within 2km → no finding
{
    const f = evaluateLocationLadder({
        lat: 9.090,
        lng: 7.492,
        city: 'Abuja',
        neighborhood: 'Maitama',
    });
    assert.strictEqual(f.length, 0, codes(f));
}

// 4. Spelling variant Life Camp / Lifecamp near pin → no hard fail
{
    const f = evaluateLocationLadder({
        lat: 9.091,
        lng: 7.392,
        city: 'Abuja',
        neighborhood: 'Lifecamp',
    });
    assert.ok(!f.some((x) => x.severity === 'block'), codes(f));
}

console.log('locationConsistency.test.js OK');
