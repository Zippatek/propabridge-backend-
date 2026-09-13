/**
 * Run: node api-gateway/src/services/verification-orders.test.js
 */
'use strict';

const assert = require('assert');
const { assembleReport, buildPriceSection } = require('./verification-orders');

function baseRow() {
    return {
        public_id: 'VO-TESTJUNK',
        location_text: 'glendaleplus estate',
        media_urls: [],
        document_urls: [],
        created_at: '2026-09-13T00:00:00.000Z',
    };
}

function baseCtx(overrides) {
    return {
        checks: {
            geocode: { ok: false, query: 'glendaleplus estate' },
            map_image_url: null,
            document_count: 0,
            price: { status: 'not_run' },
        },
        listing: null,
        listingUrl: '',
        lat: null,
        lng: null,
        formatted: 'Nigeria',
        photoUrls: [],
        street: { status: 'not_run', images: [] },
        satellite: { status: 'not_run' },
        footprint: { status: 'not_run' },
        places: { status: 'not_run', places: [] },
        photos: { status: 'no_photos', photos: [] },
        documents: { status: 'no_documents' },
        dupPins: { status: 'not_run', count: 0 },
        ...overrides,
    };
}

{
    const { report } = assembleReport(baseRow(), baseCtx());
    const q1 = report.answers.find((a) => a.key === 'exists');
    assert.strictEqual(q1.status, 'Could not verify');
    assert.ok(/map pin/i.test(q1.finding));
    assert.ok(!/resolves to nigeria/i.test(q1.finding));
    assert.ok(!/verified/i.test(q1.status));

    const q3 = report.answers.find((a) => a.key === 'development');
    assert.strictEqual(q3.status, 'Could not verify');
    assert.ok(!/built structure/i.test(q3.finding));

    const q4 = report.answers.find((a) => a.key === 'surroundings');
    assert.strictEqual(q4.status, 'Could not verify');
    assert.ok(!/0m/i.test(q4.finding));
    assert.ok(!/Titanium/i.test(q4.finding || ''));
}

{
    const section = buildPriceSection({
        asking: 3,
        internal: {
            status: 'complete',
            opinion: {
                sample_size: 4,
                suggested_low_ngn: 3,
                suggested_median_ngn: 3500000,
                suggested_high_ngn: 270000000,
            },
        },
        publicComps: { status: 'not_run' },
        area: 'glendaleplus estate',
    });
    assert.ok(!/asks ₦3(?:\s|[.]|$)/.test(section.text));
    assert.ok(!/sit at ₦3\s/.test(section.text));
    assert.ok(!/₦3 –/.test(section.text));
}

{
    const section = buildPriceSection({
        asking: null,
        internal: { status: 'not_run' },
        publicComps: { status: 'not_run' },
        area: 'glendaleplus estate',
    });
    assert.strictEqual(section.status, 'Could not verify');
}

console.log('verification-orders.test.js ok');
