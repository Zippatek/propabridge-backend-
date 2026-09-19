/**
 * Run: node api-gateway/src/services/listingAccuracy.test.js
 */
'use strict';

const assert = require('assert');
const {
    cataloguePinPrecision,
    shouldRunPinDependentImagery,
    advertTextFromRows,
} = require('./listingAccuracy');

let passed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
    } catch (err) {
        console.error(`FAIL: ${name}`);
        throw err;
    }
}

test('catalogue pin precision matches L1 rooftop/street/district rules', () => {
    assert.strictEqual(cataloguePinPrecision({ pin_source: 'capture_gps' }), 'rooftop');
    assert.strictEqual(cataloguePinPrecision({ pin_source: 'manual' }), 'street');
    assert.strictEqual(cataloguePinPrecision({ pin_source: 'geocode' }), 'district');
    assert.strictEqual(cataloguePinPrecision({}), 'block');
});

test('pin-dependent imagery still runs for capture GPS even if a district name was geocoded', () => {
    assert.strictEqual(
        shouldRunPinDependentImagery({
            havePin: true,
            pinSource: 'capture_gps',
            geocodePrecision: 'district',
        }),
        true,
    );
    assert.strictEqual(
        shouldRunPinDependentImagery({
            havePin: true,
            pinSource: 'geocode',
            geocodePrecision: 'district',
        }),
        false,
    );
    assert.strictEqual(
        require('./listingAccuracy').shouldRunAreaContextImagery({ havePin: true }),
        true,
    );
    assert.strictEqual(
        shouldRunPinDependentImagery({
            havePin: false,
            pinSource: 'geocode',
            geocodePrecision: 'street',
        }),
        false,
    );
});

test('advert text comes from listing + verification and never mentions AGIS', () => {
    const text = advertTextFromRows(
        { title: '4-bed Durumi', neighborhood: 'Durumi', city: 'Abuja' },
        { address_line: 'Along American International School' },
    );
    assert.ok(/Durumi/.test(text));
    assert.ok(/American International School/.test(text));
    assert.ok(!/\bAGIS\b/i.test(text));
});

console.log(`listingAccuracy.test.js ok (${passed})`);
