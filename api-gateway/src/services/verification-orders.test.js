/**
 * Run: node api-gateway/src/services/verification-orders.test.js
 */
'use strict';

const assert = require('assert');
const { assembleReport, buildPriceSection, paymentHowTo, normalizeL1FeedbackInput } = require('./verification-orders');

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

{
    const { sanitizeCustomerText, L1_FOOTER, assembleReport } = require('./verification-orders');
    assert.ok(!/AGIS|telephone|maps, satellite/i.test(sanitizeCustomerText(
        'L1 Remote — an independent check from maps, satellite, street imagery, listing photos, and public records. We will not telephone AGIS. We still have no AGIS login.'
    )));
    assert.ok(!/Google/i.test(sanitizeCustomerText(
        'Google has never driven a road at this location, which is itself a sign of limited access.'
    )));
    assert.ok(/street-level imagery/i.test(sanitizeCustomerText(
        'No street imagery at this location — Google has never driven this road.'
    )));
    assert.ok(/compare what is on the page/i.test(sanitizeCustomerText(
        'Send C of O / deed / survey. We will only compare text. We will not telephone AGIS.'
    )));
    assert.ok(/photos and documents/i.test(sanitizeCustomerText(
        're-running the remaining L1 checks (photos, Nova vision, documents)'
    )));
    assert.ok(!/Nova/i.test(sanitizeCustomerText(
        're-running the remaining L1 checks (photos, Nova vision, documents)'
    )));
    assert.ok(L1_FOOTER.includes('not title insurance'));
    assert.ok(!/AGIS/i.test(L1_FOOTER));

    const { report } = assembleReport(baseRow(), baseCtx());
    const publicBlob = [
        report.disclaimer,
        report.scope && report.scope.what_this_is,
        report.scope && report.scope.what_this_is_not,
        ...(report.limits || []),
        ...(report.requests || []),
        report.lawyer_pack && report.lawyer_pack.intro,
        report.lawyer_pack && report.lawyer_pack.what_we_did_not,
    ].filter(Boolean).join('\n');
    assert.ok(!/AGIS/i.test(publicBlob));
    assert.ok(!/telephone/i.test(publicBlob));
    assert.ok(!/maps, satellite/i.test(publicBlob));
    assert.ok(!/Earth Engine|Sentinel|Nova|Bedrock/i.test(publicBlob));
    assert.ok(/lawyer/i.test(publicBlob));
}

{
    const { firstSentence, customerReport } = require('./verification-orders');
    assert.strictEqual(
        firstSentence(
            'Comparable Apo resettlement properties sit at ₦51.0m – ₦249m across 8 comparables, based on current public adverts for similar properties. This is a market signal.'
        ),
        'Comparable Apo resettlement properties sit at ₦51.0m – ₦249m across 8 comparables, based on current public adverts for similar properties.'
    );
    assert.strictEqual(
        firstSentence(
            'The plot sits about 25.9m above the lowest ground within 1km, which is comfortably elevated for this catchment. Demolition was reported.'
        ),
        'The plot sits about 25.9m above the lowest ground within 1km, which is comfortably elevated for this catchment.'
    );

    const served = customerReport({
        public_id: 'VO-6187EC96',
        report_json: {
            summary: 'Comparable Apo resettlement properties sit at ₦51. The plot sits about 25.',
            competing_claim: {
                status: 'Verified',
                text: 'A duplicate-advert search did not complete. No other Propabridge check sits within 60m of this pin.',
                label: 'Competing claim / double-sale',
            },
            sections: [
                {
                    key: 'price',
                    status: 'Evidence found',
                    text: 'Comparable Apo resettlement properties sit at ₦51.0m – ₦249m across 8 comparables, based on current public adverts for similar properties. This is a market signal from listing prices, not a valuation.',
                },
                {
                    key: 'environment',
                    status: 'Evidence found',
                    text: 'The plot sits about 25.9m above the lowest ground within 1km, which is comfortably elevated for this catchment. Demolition or building-approval enforcement has been reported in this area.',
                },
            ],
            answers: [],
        },
    });
    assert.ok(/₦51\.0m/.test(served.summary));
    assert.ok(/25\.9m/.test(served.summary));
    assert.ok(!/sit at ₦51\.(?:\s|$)/.test(served.summary));
    assert.ok(!/about 25\.(?:\s|$)/.test(served.summary));
    assert.strictEqual(served.competing_claim.status, 'Could not verify');
}

{
    const { buildPriceSection, customerReport } = require('./verification-orders');
    const mixed = buildPriceSection({
        asking: 15000000,
        listingType: 'rent',
        pricePeriod: 'year',
        internal: {
            status: 'complete',
            opinion: {
                sample_size: 5,
                suggested_low_ngn: 200000000,
                suggested_median_ngn: 275000000,
                suggested_high_ngn: 350000000,
            },
        },
        publicComps: { status: 'not_run' },
        area: 'Durumi',
    });
    assert.strictEqual(mixed.status, 'Could not verify');
    assert.strictEqual(mixed.viz.type_match, false);
    assert.ok(!/95%/.test(mixed.text));
    assert.ok(!/advance-fee/.test(mixed.text));
    assert.ok(/per year/.test(mixed.text));

    const served = customerReport({
        public_id: 'VO-0F47814A',
        listing_url: 'https://propabridge.com/properties-details/4-bedroom-terrace-duplex-durumi-abuja',
        report_json: {
            verdict: 'High risk',
            recommendation: 'Critical discrepancies detected.',
            identity: {
                listing_type: 'rent',
                price_label: '₦15,000,000 / year',
                source: 'propabridge_catalog',
                source_url: 'https://propabridge.com/properties-details/4-bedroom-terrace-duplex-durumi-abuja',
            },
            answers: [],
            sections: [
                {
                    key: 'price',
                    status: 'Evidence found',
                    text:
                        'The advert asks ₦15.0m per year. Comparable Durumi sale properties sit at ₦200m – ₦350m across 5 comparables, based on our own verified listings in this city. That puts the asking price roughly 95% below the middle of the band. A price this far under the market is a common feature of advance-fee and impersonation scams. Confirm ownership before you send anything.',
                    viz: {
                        ask: 15000000,
                        low: 200000000,
                        high: 350000000,
                        mid: 275000000,
                        type_match: true,
                        listing_type: 'rent',
                    },
                },
                {
                    key: 'environment',
                    status: 'Evidence found',
                    text: 'Demolition or building-approval enforcement has been reported in this area.',
                },
                {
                    key: 'source',
                    status: 'Verified',
                    text: 'This advert is a Propabridge listing.',
                    viz: { source: 'Propabridge', property_id: 'PB-ABJ-0099', capture_photos: 3 },
                },
            ],
        },
    });
    assert.notStrictEqual(served.verdict, 'High risk');
    assert.strictEqual(served.verdict, 'Clear');
    assert.ok(/Capture-verified by Propabridge/i.test(served.recommendation));
    assert.ok(!/Critical discrepancies/i.test(served.recommendation));
    const price = (served.sections || []).find((s) => s.key === 'price');
    assert.ok(price);
    assert.strictEqual(price.status, 'Could not verify');
    assert.ok(!/95% below/.test(price.text));
    assert.ok(!/advance-fee/.test(price.text));
}

{
    const { customerReport } = require('./verification-orders');
    const thirdParty = customerReport({
        public_id: 'VO-THIRDPARTY',
        listing_url: 'https://jiji.ng/abuja/houses-apartments-for-sale/scam-listing',
        report_json: {
            verdict: 'High risk',
            recommendation: 'Critical discrepancies detected between the seller’s claims and the physical/digital reality. A formal legal review is required before proceeding.',
            identity: { source: 'Listing URL', source_url: 'https://jiji.ng/abuja/houses-apartments-for-sale/scam-listing' },
            answers: [
                {
                    key: 'matches',
                    status: 'Evidence found',
                    finding: 'The photos do not match the pin — they contradict the advertised building.',
                },
            ],
            sections: [],
        },
    });
    assert.strictEqual(thirdParty.verdict, 'High risk');
    assert.ok(/Critical discrepancies/i.test(thirdParty.recommendation));
}

{
    const withLink = paymentHowTo({
        public_id: 'VO-E88C9481',
        currency: 'NGN',
        authorization_url: 'https://checkout.paystack.com/abc',
    });
    assert.ok(/Pay ₦50,000 with card: https:\/\/checkout.paystack.com\/abc/.test(withLink));
    assert.ok(!/^GTBank/.test(withLink));
    const withoutLink = paymentHowTo({ public_id: 'VO-E88C9481', currency: 'USD' });
    assert.ok(/Pay with card/.test(withoutLink));
    assert.ok(/US\$40/.test(withoutLink));
    assert.ok(!/bank transfer on request/.test(withoutLink));
    assert.ok(!/GTBank/.test(withoutLink));
}

{
    const yes = normalizeL1FeedbackInput({ helpful: true });
    assert.strictEqual(yes.helpful, true);
    assert.strictEqual(yes.comment, null);
    const no = normalizeL1FeedbackInput({ helpful: false, comment: '  Missing street view  ' });
    assert.strictEqual(no.helpful, false);
    assert.strictEqual(no.comment, 'Missing street view');
    let threw = false;
    try {
        normalizeL1FeedbackInput({});
    } catch (err) {
        threw = err.status === 400;
    }
    assert.ok(threw);
}

// Durumi: our own ₦15,000,000/year rental must read as rent, per year, on a
// new report — not as a bare figure a reader can mistake for a sale price.
{
    const {
        askingLabel,
        pricePeriod,
        transactionKind,
        cataloguePinPrecision,
    } = require('./verification-orders');

    assert.strictEqual(transactionKind({ listing_type: 'rent' }), 'rent');
    assert.strictEqual(pricePeriod({ pricing_unit: 'per_year' }), 'year');
    assert.strictEqual(pricePeriod({ pricing_unit: 'total', price_label: '₦15,000,000/year' }), 'year');
    assert.strictEqual(pricePeriod({ pricing_unit: 'total' }), null);

    assert.strictEqual(
        askingLabel({ listing_type: 'rent', price_ngn: 15000000, price_period: 'year' }),
        '₦15,000,000/year'
    );
    // An unlabelled rental still gets a period rather than a naked amount.
    assert.strictEqual(askingLabel({ listing_type: 'rent', price_ngn: 15000000 }), '₦15,000,000/year');
    assert.strictEqual(askingLabel({ listing_type: 'rent', price_ngn: 900000, price_period: 'month' }), '₦900,000/month');
    assert.strictEqual(askingLabel({ listing_type: 'sale', price_ngn: 95000000 }), '₦95,000,000');
    assert.strictEqual(askingLabel({}), null);

    assert.strictEqual(cataloguePinPrecision({ pin_source: 'capture_gps' }), 'rooftop');
    assert.strictEqual(cataloguePinPrecision({ pin_source: 'manual' }), 'street');
    assert.strictEqual(cataloguePinPrecision({ pin_source: 'geocode' }), 'district');
    assert.strictEqual(cataloguePinPrecision({}), 'block');

    const { shouldRunPinDependentImagery, shouldRunAreaContextImagery } = require('./verification-orders');
    assert.strictEqual(
        shouldRunPinDependentImagery({ havePin: true, pinSource: 'capture_gps', geocodePrecision: 'district' }),
        true,
        'own GPS must still get satellite/street even if a district name was also geocoded',
    );
    assert.strictEqual(
        shouldRunPinDependentImagery({ havePin: true, pinSource: 'geocode', geocodePrecision: 'district' }),
        false,
        'a district centroid must not drive plot-level satellite claims',
    );
    assert.strictEqual(
        shouldRunAreaContextImagery({ havePin: true, pinSource: 'geocode', geocodePrecision: 'district' }),
        true,
        'district pins still run area Nearby, flood press, and satellite context',
    );
    assert.strictEqual(
        shouldRunPinDependentImagery({ havePin: false, pinSource: 'geocode', geocodePrecision: 'street' }),
        false,
    );
}

{
    const pinTier = require('./landmark/pinPrecisionTier').derivePinPrecisionTier({
        geocodePrecision: 'district',
        pinSource: 'geocode',
        districtKnown: true,
    });
    const { assembleReport, buildEnvironmentSection } = require('./verification-orders');
    const { report } = assembleReport(baseRow(), baseCtx({
        checks: {
            geocode: { ok: true, query: 'Diplomatic Zone Asokoro', precision: 'district' },
            pin_precision_tier: pinTier,
            landmark: { district: 'Asokoro', anchor_name: 'Diplomatic Zone', wording: 'Asokoro district pin' },
            price: { status: 'not_run' },
        },
        listing: {
            area: 'Diplomatic Zone Asokoro',
            listing_type: 'rent',
            property_type: 'house',
            price_ngn: 15000000,
            price_period: 'year',
        },
        lat: 9.043,
        lng: 7.515,
        formatted: 'Asokoro, Abuja',
        places: {
            status: 'complete',
            count: 3,
            places: [
                { name: 'Asokoro General Hospital', bucket: 'hospital', distance_m: 363 },
                { name: 'Alozie Street Market', bucket: 'market', distance_m: 520 },
            ],
            amenities: {
                hospital: { name: 'Asokoro General Hospital', distance_m: 363 },
                market: { name: 'Alozie Street Market', distance_m: 520 },
            },
        },
        areaRisk: {
            status: 'complete',
            flood: { count: 0, sources: [] },
            demolition: { count: 0, sources: [] },
        },
        satellite: {
            status: 'complete',
            analysis: {
                structure_present: true,
                change_detected: false,
                chip_urls: { t0: 'https://example.com/t0.jpg' },
            },
        },
        footprint: { status: 'complete', building_count: 12 },
        publicComps: {
            status: 'complete',
            intent: 'rent',
            type_match: true,
            count: 3,
            low_ngn: 8000000,
            median_ngn: 12000000,
            high_ngn: 18000000,
            samples: [
                {
                    title: '4 bedroom house for rent Asokoro',
                    url: 'https://nigeriapropertycentre.com/for-rent/houses/abuja/asokoro/3666301-4-bedroom',
                    price_ngn: 8000000,
                },
            ],
        },
    }));
    const q3 = report.answers.find((a) => a.key === 'development');
    const q4 = report.answers.find((a) => a.key === 'surroundings');
    const nearby = (report.sections || []).find((s) => s.key === 'infrastructure');
    const env = (report.sections || []).find((s) => s.key === 'environment');
    assert.notStrictEqual(q3.status, 'Could not verify');
    assert.ok(/diplomatic zone|asokoro/i.test(q3.finding));
    assert.ok(!/structure at this pin/i.test(q3.finding));
    assert.ok(/cannot say which is this advert/i.test(q3.finding));
    assert.ok(/centroid/i.test(q4.finding), q4.finding);
    assert.ok(!/this property is 363m/i.test(q4.finding));
    assert.ok(nearby && nearby.status === 'Verified');
    assert.ok(/centroid/i.test(nearby.text));
    assert.ok(env && env.status === 'Verified');
    assert.ok(/no press reporting of flooding/i.test(env.text));
    assert.ok(!/\d+\.?\d*m above the lowest ground/i.test(env.text), env.text);
    assert.strictEqual(env.viz.relief_m, null);
    const satEv = (report.evidence || []).find((e) => e.kind === 'satellite');
    assert.ok(satEv && satEv.status === 'ok');
    assert.ok(/not this plot/i.test(satEv.text));
}

{
    const { buildEnvironmentSection } = require('./verification-orders');
    const env = buildEnvironmentSection({
        terrain: { ok: true, height_above_local_low_m: 29.5, water_occurrence_pct_within_1km: 1 },
        areaRisk: { status: 'complete', flood: { count: 0, sources: [] }, demolition: { count: 0, sources: [] } },
        grain: 'area',
        areaName: 'Asokoro',
    });
    assert.ok(/asokoro/i.test(env.text));
    assert.ok(!/The plot sits about 29\.5m/i.test(env.text));
    assert.ok(/no press reporting of flooding/i.test(env.text));
}

console.log('verification-orders.test.js ok');
