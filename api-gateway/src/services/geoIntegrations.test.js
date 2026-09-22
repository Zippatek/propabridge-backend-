/**
 * Run: node api-gateway/src/services/geoIntegrations.test.js
 *
 * Covers the modules added alongside landmark resolution:
 *   advert photo provenance, Mapillary fallback, the NIPOST stub,
 *   cooperative pin capture, the per-order API budget, and the
 *   calibration harness scoring.
 *
 * The recurring theme in these assertions is restraint: each of these
 * integrations has an obvious way to over-claim, and the tests pin down that
 * it does not.
 */
'use strict';

const assert = require('assert');

const app = require('./advertPhotoProvenance');
const mapillary = require('./mapillary');
const nipost = require('./nipostAvs');
const seller = require('./sellerPinCapture');
const geoPath = require('./perOrderGeoPath');
const calib = require('../../scripts/pin-calibration');
const { PIN_SOURCE_STRENGTH } = require('./pinProvenance');
const { ROOFTOP_PROVENANCE } = require('./landmark/pinPrecisionTier');

let passed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
    } catch (e) {
        console.error(`FAIL: ${name}\n  ${e.message}`);
        process.exitCode = 1;
    }
}
async function testAsync(name, fn) {
    try {
        await fn();
        passed++;
    } catch (e) {
        console.error(`FAIL: ${name}\n  ${e.message}`);
        process.exitCode = 1;
    }
}

// ── 6. Advert photo provenance ──────────────────────────────────────────────

test('stock-photo hosts are told apart from ordinary and low-signal hosts', () => {
    assert.ok(app.STOCK_HOSTS.test('shutterstock.com'));
    assert.ok(app.STOCK_HOSTS.test('images.gettyimages.com'));
    assert.ok(!app.STOCK_HOSTS.test('nigeriapropertycentre.com'));

    // A Pinterest repost says almost nothing about a Nigerian advert.
    assert.ok(app.LOW_SIGNAL_HOSTS.test('pinterest.com'));
    assert.ok(!app.LOW_SIGNAL_HOSTS.test('privateproperty.com.ng'));
});

test('host extraction survives junk instead of throwing', () => {
    assert.strictEqual(app.hostOf('https://www.example.com/a/b'), 'example.com');
    assert.strictEqual(app.hostOf('not a url'), null);
    assert.strictEqual(app.hostOf(null), null);
});

testAsync('with no photos the check reports it could not verify, and never "pass"', async () => {
    const r = await app.analyzeAdvertPhotoProvenance({ photoUrls: [] });
    assert.strictEqual(r.status, 'Could not verify');
    // The whole point of this check is that it is independent of the pin.
    assert.strictEqual(r.independent_of_pin, true);
    assert.ok(/could not check/i.test(r.text));
});

testAsync('the photo check announces it does not depend on the pin', async () => {
    // No DB and no search key: it must still run and still say this.
    const r = await app.analyzeAdvertPhotoProvenance({
        photoUrls: ['https://example.invalid/nope.jpg'],
    });
    assert.strictEqual(r.independent_of_pin, true);
    assert.ok(
        /does not depend on where the property is/i.test(r.text),
        'must state independence from the pin',
    );
});

testAsync('our own stock matching our own records is not a finding against anyone', async () => {
    const own = await app.analyzeAdvertPhotoProvenance({
        photoUrls: ['https://example.invalid/a.jpg'],
        ownCatalogue: true,
    });
    assert.strictEqual(own.own_catalogue, true);
    // And a third-party advert must never inherit that reassurance.
    const third = await app.analyzeAdvertPhotoProvenance({
        photoUrls: ['https://example.invalid/a.jpg'],
        ownCatalogue: false,
    });
    assert.strictEqual(third.own_catalogue, false);
    assert.ok(!/not a finding against anyone/i.test(third.text));
});

test('a near-duplicate threshold is set, and it is not "identical bytes only"', () => {
    // Re-compression and cropping change the bytes but not the picture, which
    // is the entire reason for a perceptual hash over a content hash.
    assert.ok(app.NEAR_DUPLICATE_HAMMING > 0 && app.NEAR_DUPLICATE_HAMMING <= 12);
});

// ── 13. Mapillary fallback ──────────────────────────────────────────────────

test('Mapillary is skipped silently when no token is configured', async () => {
    const before = process.env.MAPILLARY_TOKEN;
    delete process.env.MAPILLARY_TOKEN;
    delete process.env.MAPILLARY_ACCESS_TOKEN;
    assert.strictEqual(mapillary.configured(), false);
    const r = await mapillary.captureFallbackImagery(9.02, 7.46);
    assert.strictEqual(r.status, 'not_run');
    // Silent: an unconfigured optional source is not a finding in the report.
    assert.strictEqual(r.silent, true);
    assert.deepStrictEqual(r.images, []);
    if (before) process.env.MAPILLARY_TOKEN = before;
});

test('Mapillary attribution is CC BY-SA and names the contributors', () => {
    assert.ok(/CC BY-SA/i.test(mapillary.ATTRIBUTION));
    assert.ok(/Mapillary/i.test(mapillary.ATTRIBUTION));
});

test('the Mapillary bbox grows with the requested radius', () => {
    const [w1, s1, e1, n1] = mapillary.bboxFor(9.02, 7.46, 40).split(',').map(Number);
    const [w2, s2, e2, n2] = mapillary.bboxFor(9.02, 7.46, 400).split(',').map(Number);
    assert.ok(e2 - w2 > e1 - w1, 'wider radius must widen the box');
    assert.ok(n2 - s2 > n1 - s1);
    // And it must actually contain the point.
    assert.ok(w1 < 7.46 && e1 > 7.46 && s1 < 9.02 && n1 > 9.02);
});

test('a capture date renders as a plain month, and junk renders as nothing', () => {
    assert.strictEqual(mapillary.capturedLabel('2023-04-11T10:00:00Z'), 'April 2023');
    assert.strictEqual(mapillary.capturedLabel(null), null);
    assert.strictEqual(mapillary.capturedLabel('not a date'), null);
});

// ── 11. NIPOST AVS ──────────────────────────────────────────────────────────

test('NIPOST is off by default and makes no claim', () => {
    const before = process.env.NIPOST_AVS_ENABLED;
    delete process.env.NIPOST_AVS_ENABLED;
    const state = nipost.integrationState();
    assert.strictEqual(state.status, nipost.STATUS.DISABLED);
    assert.strictEqual(state.usable, false);
    assert.strictEqual(nipost.shouldAttempt(), false);
    if (before) process.env.NIPOST_AVS_ENABLED = before;
});

test('the flag alone is not enough — credentials are still required', () => {
    const before = { ...process.env };
    process.env.NIPOST_AVS_ENABLED = 'true';
    delete process.env.NIPOST_AVS_BASE_URL;
    delete process.env.NIPOST_AVS_API_KEY;
    delete process.env.NIPOST_API_KEY;
    const state = nipost.integrationState();
    assert.strictEqual(state.status, nipost.STATUS.MISSING_CREDENTIALS);
    assert.strictEqual(state.usable, false);
    process.env = before;
});

testAsync('an unconfigured NIPOST lookup resolves to a non-answer and never throws', async () => {
    const before = process.env.NIPOST_AVS_ENABLED;
    delete process.env.NIPOST_AVS_ENABLED;
    const r = await nipost.lookup({ address: 'Durumi, Abuja' });
    assert.strictEqual(r.verified, null);
    assert.strictEqual(r.address, null);
    if (before) process.env.NIPOST_AVS_ENABLED = before;
});

test('NIPOST produces NO buyer copy until it returns real verified data', () => {
    // This is the rule that matters: a sentence mentioning NIPOST implies we
    // checked something, and until there is an agreement we have not.
    assert.strictEqual(nipost.customerFacingNote(null), null);
    assert.strictEqual(nipost.customerFacingNote({ status: 'not_configured' }), null);
    assert.strictEqual(nipost.customerFacingNote({ verified: null, address: null }), null);
    assert.strictEqual(nipost.customerFacingNote({ verified: true, address: null }), null);

    // Only a real verified address produces a sentence, and even then it must
    // not overstate what a registered address proves.
    const note = nipost.customerFacingNote({ verified: true, address: '10 Foo St' });
    assert.ok(note && /NIPOST/.test(note));
    assert.ok(/says nothing about who owns/i.test(note));
});

test('NIPOST partner URLs are recorded as onboarding, not as an API to call', () => {
    assert.ok(/verify\.nipost\.gov\.ng/.test(nipost.PARTNER_URLS.verify));
    assert.ok(/avs\.nipost\.gov\.ng/.test(nipost.PARTNER_URLS.avs));
});

// ── 10. Cooperative pin capture ─────────────────────────────────────────────

test('a WhatsApp shared location is read from Twilio Latitude/Longitude', () => {
    const pin = seller.parseWhatsAppLocation({ Latitude: '9.0231', Longitude: '7.4593' });
    assert.ok(pin);
    assert.strictEqual(pin.source, 'shared_location');
    // We are not told an accuracy radius, and inventing one would be worse
    // than admitting we do not know.
    assert.strictEqual(pin.accuracyM, null);
});

test('a message with no location yields nothing rather than a zero coordinate', () => {
    assert.strictEqual(seller.parseWhatsAppLocation({ Body: 'hello' }), null);
    assert.strictEqual(seller.parseWhatsAppLocation({ Latitude: '0', Longitude: '0' }), null);
    assert.strictEqual(seller.parseWhatsAppLocation(null), null);
});

test('a shared location can raise the tier, but NEVER to rooftop', () => {
    // Cooperative, so stronger than a geocode...
    assert.ok(PIN_SOURCE_STRENGTH.shared_location > PIN_SOURCE_STRENGTH.geocode);
    // ...but WhatsApp lets you drag the marker, so it is not rooftop-grade.
    assert.ok(
        !ROOFTOP_PROVENANCE.includes('shared_location'),
        'a draggable WhatsApp marker must not reach rooftop tier',
    );
    for (const s of ['capture_gps', 'field_gps', 'ops_verified', 'manual']) {
        assert.ok(ROOFTOP_PROVENANCE.includes(s), `${s} should stay rooftop-eligible`);
    }
});

test('a shared location cannot overwrite a pin ops already corrected', () => {
    assert.ok(PIN_SOURCE_STRENGTH.shared_location <= PIN_SOURCE_STRENGTH.ops_verified);
    assert.ok(PIN_SOURCE_STRENGTH.shared_location < PIN_SOURCE_STRENGTH.capture_gps);
});

test('the inbound extractor prefers a shared location over digging through media', () => {
    const pin = seller.extractPinFromInbound({
        body: { Latitude: '9.02', Longitude: '7.46' },
        mediaBuffers: [Buffer.alloc(4096)],
    });
    assert.strictEqual(pin.kind, 'whatsapp_shared_location');
});

test('a message with neither a location nor EXIF yields null, not a guess', () => {
    assert.strictEqual(
        seller.extractPinFromInbound({ body: { Body: 'the house is near the school' } }),
        null,
    );
    // Too small to be an image, and certainly not a coordinate.
    assert.strictEqual(seller.parseGatePhotoGps(Buffer.alloc(10)), null);
    assert.strictEqual(seller.parseGatePhotoGps('not a buffer'), null);
});

test('confirmation copy does not describe a dragged marker as a GPS reading', () => {
    const shared = seller.confirmationText({ kind: 'whatsapp_shared_location' });
    assert.ok(/right street/i.test(shared));
    assert.ok(/does not tell us which unit/i.test(shared));
    assert.ok(!/GPS/i.test(shared), 'a shared pin is not a GPS reading');

    const exif = seller.confirmationText({ kind: 'gate_photo_exif' });
    assert.ok(/GPS/i.test(exif), 'an EXIF pin genuinely is a device reading');
});

test('asking for a pin is phrased as a request, not an accusation', () => {
    assert.ok(/send a whatsapp location/i.test(seller.ASK_TEXT));
    assert.ok(!/(suspicious|fraud|refuse|failed)/i.test(seller.ASK_TEXT));
});

// ── Per-order API path ──────────────────────────────────────────────────────

test('the planned sequence is Geocoding → Text Search → Nearby → metadata → Static', () => {
    const steps = geoPath.plannedSequence();
    assert.strictEqual(steps.length, 5);
    assert.ok(/Geocoding/.test(steps[0].api));
    assert.ok(/Text Search/.test(steps[1].api));
    assert.ok(/Nearby/.test(steps[2].api));
    assert.ok(/metadata/i.test(steps[3].api));
    assert.ok(/Static/.test(steps[4].api));

    // Metadata must come BEFORE Static, and must be marked free.
    assert.strictEqual(steps[3].billable, false);
    assert.strictEqual(steps[4].billable, true);
});

test('the per-order budget matches the costed path: 1 geocode, 2 text, 1 nearby, 3 frames', () => {
    assert.strictEqual(geoPath.BUDGET.geocode, 1);
    assert.strictEqual(geoPath.BUDGET.text_search, 2);
    assert.strictEqual(geoPath.BUDGET.nearby_search, 1);
    assert.strictEqual(geoPath.BUDGET.street_view_static, 3);
});

test('the budget refuses calls once a bucket is spent', () => {
    const b = geoPath.createGeoBudget();
    assert.strictEqual(b.spend('text_search'), true);
    assert.strictEqual(b.spend('text_search'), true);
    // Third landmark on a rambling advert must not quietly cost a third call.
    assert.strictEqual(b.spend('text_search'), false);
    assert.strictEqual(b.remaining('text_search'), 0);
    // An unknown bucket is refused rather than silently allowed.
    assert.strictEqual(b.spend('satellite_imagery'), false);
});

test('Street View metadata is counted but not billed', () => {
    const b = geoPath.createGeoBudget();
    b.spend('street_view_metadata');
    b.spend('street_view_metadata');
    b.spend('geocode');
    const s = b.summary();
    assert.strictEqual(s.free_calls, 2);
    assert.strictEqual(s.billable_calls, 1, 'metadata must not count as spend');
});

test('we do not buy an image from a camera too far away to be evidence', () => {
    assert.strictEqual(geoPath.shouldBuyStreetImagery({ found: false }).buy, false);

    const near = geoPath.shouldBuyStreetImagery({ found: true, distance_m: 22 });
    assert.strictEqual(near.buy, true);

    // 300m away is not this property. Buying three frames would spend the
    // order's budget to produce a misleading picture.
    const far = geoPath.shouldBuyStreetImagery({ found: true, distance_m: 300 });
    assert.strictEqual(far.buy, false);
    assert.strictEqual(far.reason, 'pano_too_far_to_be_evidence');

    // Right on the boundary still counts as evidence.
    assert.strictEqual(geoPath.shouldBuyStreetImagery({ found: true, distance_m: 150 }).buy, true);
});

test('Places Text Search stops when the per-order budget is exhausted', async () => {
    const { resolveLandmark } = require('./landmark/landmarkResolver');
    const budget = geoPath.createGeoBudget({ text_search: 1 });
    const district = {
        name: 'Durumi',
        centre: { lat: 9.02, lng: 7.49 },
        radius_m: 2000,
    };
    let calls = 0;
    const fakeTextSearch = async () => {
        calls += 1;
        return { places: [] };
    };
    await resolveLandmark({ name: 'American International School' }, district, {
        budget,
        textSearch: fakeTextSearch,
    });
    await resolveLandmark({ name: 'Durumi Market' }, district, {
        budget,
        textSearch: fakeTextSearch,
    });
    assert.strictEqual(calls, 1, 'second landmark must not fire a third paid call');
});

test('no new paid vendor sneaks into the geo path', () => {
    const src = require('fs').readFileSync(require.resolve('./perOrderGeoPath'), 'utf8');
    for (const banned of ['skysat', 'maxar', 'what3words', 'planet.com']) {
        assert.ok(!new RegExp(banned, 'i').test(src.replace(/No SkySat, no Maxar.*/i, '')),
            `${banned} must not be called`);
    }
});

// ── 12. Calibration harness ─────────────────────────────────────────────────

test('tier accuracy claims are the ones the report prints', () => {
    assert.strictEqual(calib.TIER_ACCURACY_M.rooftop, 15);
    assert.strictEqual(calib.TIER_ACCURACY_M.street, 40);
    assert.strictEqual(calib.TIER_ACCURACY_M.block, 150);
    // District makes no point claim, so a point error cannot falsify it.
    assert.strictEqual(calib.TIER_ACCURACY_M.district, null);
});

test('a row without an on-site coordinate is not scorable', () => {
    assert.strictEqual(calib.isScorable({ pending_ground_truth: true, truth_lat: 9, truth_lng: 7 }), false);
    assert.strictEqual(calib.isScorable({ truth_lat: null, truth_lng: null }), false);
    assert.strictEqual(calib.isScorable({ truth_lat: 9.02, truth_lng: 7.46 }), true);
});

test('scoring measures the real distance and compares it to the tier claim', () => {
    const label = { truth_lat: 9.0231, truth_lng: 7.4593 };

    // ~30m off: inside a street claim, outside a rooftop claim.
    const near = calib.score(label, { lat: 9.02337, lng: 7.4593, tier: 'street' });
    assert.ok(near.error_m >= 25 && near.error_m <= 35, `unexpected error ${near.error_m}`);
    assert.strictEqual(near.within_tier, true);
    assert.strictEqual(calib.score(label, { lat: 9.02337, lng: 7.4593, tier: 'rooftop' }).within_tier, false);

    // District tier asserts no point, so within_tier is not a pass or a fail.
    assert.strictEqual(calib.score(label, { lat: 9.05, lng: 7.5, tier: 'district' }).within_tier, null);

    // No prediction at all cannot be scored.
    assert.strictEqual(calib.score(label, { lat: null, lng: null, tier: 'unresolved' }).error_m, null);
});

test('the shipped fixtures are honest stubs, not invented ground truth', () => {
    const labels = calib.loadFixtures('data/calibration/durumi.json');
    assert.ok(labels.length >= 3, 'expected a handful of Durumi fixtures');
    // Every one must either carry a real on-site coordinate or be openly
    // flagged as pending. A fabricated label would read as evidence.
    for (const l of labels) {
        assert.ok(l.label_ref && l.advert_text, 'fixture needs a ref and an advert');
        const hasTruth = Number.isFinite(Number(l.truth_lat)) && Number.isFinite(Number(l.truth_lng));
        assert.ok(
            hasTruth || l.pending_ground_truth === true,
            `${l.label_ref} must either have ground truth or be marked pending`,
        );
        if (!hasTruth) assert.strictEqual(l.truth_source, null);
    }
    // And the harness must refuse to score the pending ones.
    assert.strictEqual(labels.filter(calib.isScorable).length, labels.filter((l) => !l.pending_ground_truth).length);
});

// ── Cross-cutting copy rules ────────────────────────────────────────────────

test('none of the new buyer-facing copy uses banned or internal words', async () => {
    const banned = /\b(premium|seamless|state-of-the-art|trusted|revolutionary|game-?changer|innovative)\b/i;
    const internal = /\b(nova|bedrock|gemini|earth engine|sentinel|overture|mapbox|serper)\b/i;

    const samples = [
        seller.ASK_TEXT,
        seller.confirmationText({ kind: 'whatsapp_shared_location' }),
        seller.confirmationText({ kind: 'gate_photo_exif' }),
        nipost.customerFacingNote({ verified: true, address: '10 Foo St' }),
        mapillary.ATTRIBUTION,
        (await app.analyzeAdvertPhotoProvenance({ photoUrls: [] })).text,
    ].filter(Boolean);

    for (const s of samples) {
        assert.ok(!banned.test(s), `banned word in: ${s}`);
        assert.ok(!internal.test(s), `internal name in: ${s}`);
    }
});

test('no new module produces a title-registry or title-insurance claim', () => {
    // Checked against what these modules can actually EMIT, rather than
    // against their source, so an internal comment warning us off AGIS does
    // not read as a violation.
    const forbidden = /\b(AGIS|title registry|land registry|title insurance)\b/i;
    const emitted = [
        seller.ASK_TEXT,
        seller.confirmationText({ kind: 'whatsapp_shared_location' }),
        seller.confirmationText({ kind: 'gate_photo_exif' }),
        nipost.customerFacingNote({ verified: true, address: '10 Foo St' }),
        nipost.integrationState().ops_note,
        mapillary.ATTRIBUTION,
    ].filter(Boolean);
    for (const s of emitted) {
        assert.ok(!forbidden.test(s), `must not claim a registry: ${s}`);
    }
});

setTimeout(() => {
    console.log(`geoIntegrations.test.js: ${passed} assertion groups passed`);
}, 250);
