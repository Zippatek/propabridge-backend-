/**
 * Run: node api-gateway/src/services/landmark.test.js
 *
 * Covers the five things that must not regress:
 *   relation-word geometry, the token-overlap gate, tier derivation,
 *   candidate ranking, and the 30-day Google pin expiry.
 */
'use strict';

const assert = require('assert');

const { destination, haversineM, pointInPolygon, polygonAreaM2 } = require('./landmark/geo');
const rg = require('./landmark/relationGeometry');
const { tokenOverlap, restrictionRectangle } = require('./landmark/landmarkResolver');
const tier = require('./landmark/pinPrecisionTier');
const scoring = require('./landmark/candidateScoring');
const extraction = require('./landmark/advertExtraction');
const s2 = require('./landmark/s2');
const bc = require('./landmark/buildingCandidates');
const gpc = require('./googlePinCache');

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

// A landmark with an east-west road 40 m to its south.
const LM = { lat: 8.98, lng: 7.47, name: 'American International School' };
const roadPt = destination(LM.lat, LM.lng, 180, 40);
const roadW = destination(roadPt.lat, roadPt.lng, 270, 400);
const roadE = destination(roadPt.lat, roadPt.lng, 90, 400);
const ROAD = { line: [[roadW.lng, roadW.lat], [roadE.lng, roadE.lat]], name: 'AIS Road' };

// ─── 1. Relation-word geometry ──────────────────────────────────────────────

test('relation words normalise to canonical keys', () => {
    assert.strictEqual(rg.normalizeRelation('Along'), 'along');
    assert.strictEqual(rg.normalizeRelation('OFF'), 'along');
    assert.strictEqual(rg.normalizeRelation('facing'), 'opposite');
    assert.strictEqual(rg.normalizeRelation('directly opposite'), 'opposite');
    assert.strictEqual(rg.normalizeRelation('just behind'), 'behind');
    assert.strictEqual(rg.normalizeRelation('close to'), 'near');
    assert.strictEqual(rg.normalizeRelation('by'), 'near');
    assert.strictEqual(rg.normalizeRelation('blah'), 'unspecified');
});

test('"along" buffers the road polyline, not a blob on the landmark', () => {
    const r = rg.alongRoadRegion(ROAD.line, { name: 'AIS Road' });
    assert.ok(!r.empty);
    // On the centreline: in. 200 m off it: out.
    assert.ok(r.contains(roadPt.lat, roadPt.lng));
    const off = destination(roadPt.lat, roadPt.lng, 180, 200);
    assert.ok(!r.contains(off.lat, off.lng));
    // Just inside the 60 m buffer: in.
    const edge = destination(roadPt.lat, roadPt.lng, 180, 55);
    assert.ok(r.contains(edge.lat, edge.lng));
    assert.strictEqual(r.cap_tier, 'street');
});

test('"along" with no polyline degrades to a circle and says so', () => {
    const r = rg.regionFor(LM, 'along', {});
    assert.strictEqual(r.relation, 'along');
    assert.strictEqual(r.reason, 'no_road_polyline');
    assert.ok(r.cap_tier !== 'street', 'a degraded "along" must not keep the street ceiling');
});

test('"opposite" keeps only the far side of the road', () => {
    const r = rg.oppositeRegion(LM, { frontingRoad: ROAD });
    assert.strictEqual(r.side_known, true);
    const farSide = destination(roadPt.lat, roadPt.lng, 180, 60); // beyond the road
    const sameSide = destination(LM.lat, LM.lng, 0, 60); // landmark's own side
    assert.ok(r.contains(farSide.lat, farSide.lng), 'far side of the road must be inside');
    assert.ok(!r.contains(sameSide.lat, sameSide.lng), 'landmark side must be excluded');
    // Inside the 20 m hole is excluded.
    assert.ok(!r.contains(LM.lat, LM.lng));
});

test('"opposite" without a road keeps the full ring and drops to block', () => {
    const r = rg.oppositeRegion(LM, {});
    assert.strictEqual(r.side_known, false);
    assert.strictEqual(r.cap_tier, 'block');
    const any = destination(LM.lat, LM.lng, 45, 60);
    assert.ok(r.contains(any.lat, any.lng));
});

test('"behind" is beyond the landmark away from the road, not across it', () => {
    const r = rg.behindRegion(LM, { frontingRoad: ROAD });
    assert.strictEqual(r.side_known, true);
    const behind = destination(LM.lat, LM.lng, 0, 100); // north, away from road
    const acrossRoad = destination(roadPt.lat, roadPt.lng, 180, 60);
    assert.ok(r.contains(behind.lat, behind.lng), 'away from the road must be inside');
    assert.ok(!r.contains(acrossRoad.lat, acrossRoad.lng), '"behind" must not mean "opposite"');
    // Between the landmark and the road is frontage, not behind.
    const frontage = destination(LM.lat, LM.lng, 180, 20);
    assert.ok(!r.contains(frontage.lat, frontage.lng));
});

test('"behind" half-annulus area matches the analytic value', () => {
    const r = rg.behindRegion(LM, { frontingRoad: ROAD });
    const full = Math.PI * (250 ** 2 - 30 ** 2);
    assert.ok(Math.abs(r.area_m2 - full / 2) / (full / 2) < 0.05);
});

test('"near" is a 500 m circle and is hard-capped at block', () => {
    const r = rg.nearRegion(LM);
    assert.strictEqual(r.cap_tier, 'block');
    const expected = Math.PI * 500 * 500;
    assert.ok(Math.abs(r.area_m2 - expected) / expected < 0.02);
    const far = destination(LM.lat, LM.lng, 30, 600);
    assert.ok(!r.contains(far.lat, far.lng));
});

test('two landmarks intersect, and the intersection is the error radius', () => {
    const along = rg.alongRoadRegion(ROAD.line, { name: 'AIS Road' });
    const opp = rg.oppositeRegion(LM, { frontingRoad: ROAD });
    const both = rg.intersectRegions([along, opp]);
    assert.ok(!both.empty);
    assert.strictEqual(both.parts, 2);
    // Strictly smaller than either part — that is the whole point.
    assert.ok(both.area_m2 < along.area_m2);
    assert.ok(both.area_m2 <= opp.area_m2);
    assert.ok(both.radius_m > 0 && both.radius_m < opp.radius_m + 1);
});

test('non-overlapping landmarks produce an empty intersection, not a guess', () => {
    const a = rg.nearRegion({ lat: 8.98, lng: 7.47 }, { radiusM: 100 });
    const b = rg.nearRegion({ lat: 9.2, lng: 7.9 }, { radiusM: 100 });
    const both = rg.intersectRegions([a, b]);
    assert.strictEqual(both.empty, true);
});

test('district clipping removes everything outside the polygon', () => {
    // A small square around the landmark.
    const d = 0.004;
    const poly = {
        type: 'Polygon',
        coordinates: [[
            [LM.lng - d, LM.lat - d], [LM.lng + d, LM.lat - d],
            [LM.lng + d, LM.lat + d], [LM.lng - d, LM.lat + d],
            [LM.lng - d, LM.lat - d],
        ]],
    };
    const wide = rg.nearRegion(LM, { radiusM: 2000 });
    const clipped = rg.clipToDistrict(wide, poly);
    assert.ok(clipped.area_m2 < wide.area_m2);
    assert.ok(Math.abs(clipped.area_m2 - polygonAreaM2(poly)) / polygonAreaM2(poly) < 0.1);
    const outside = destination(LM.lat, LM.lng, 90, 1500);
    assert.ok(!clipped.contains(outside.lat, outside.lng));
    assert.ok(pointInPolygon(LM.lat, LM.lng, poly));
});

test('a cap can only ever weaken a tier', () => {
    assert.strictEqual(rg.weakerTier('rooftop', 'block'), 'block');
    assert.strictEqual(rg.weakerTier('district', 'street'), 'district');
    assert.strictEqual(rg.weakerTier('street', 'street'), 'street');
});

// ─── 2. Token-overlap gate ──────────────────────────────────────────────────

test('token overlap accepts a genuine match', () => {
    const g = tokenOverlap('American International School', 'American International School Abuja');
    assert.strictEqual(g.ok, true);
    assert.ok(g.overlap.includes('american'));
});

test('token overlap rejects an unrelated Places result', () => {
    // This is the failure mode: Places returns the nearest plausible thing.
    const g = tokenOverlap('Promenade Mall', 'Durumi Market');
    assert.strictEqual(g.ok, false);
    assert.strictEqual(g.reason, 'no_token_overlap');
});

test('token overlap ignores words that carry no information', () => {
    // "international" and "school" are stop tokens; only shared filler means
    // nothing was actually confirmed.
    const g = tokenOverlap('Nigerian Turkish International School', 'Lebanese International School');
    assert.strictEqual(g.ok, false);
});

test('token overlap abstains when the advert said nothing distinctive', () => {
    const g = tokenOverlap('the estate road', 'Durumi Market');
    assert.strictEqual(g.ok, false);
    assert.strictEqual(g.reason, 'no_distinctive_tokens_in_advert');
});

test('token overlap tolerates spelling drift via a prefix match', () => {
    const g = tokenOverlap('Gwarinpa Estate', 'Gwarinpa Housing Estate');
    assert.strictEqual(g.ok, true);
});

test('location restriction is a hard rectangle over the district', () => {
    // Text Search (New) accepts only a rectangle here. A circle is bias-only
    // and would still return results from outside the district.
    const r = restrictionRectangle({ centre: { lat: 8.98, lng: 7.47 }, radius_m: 2500 });
    assert.ok(r.rectangle, 'must be a rectangle, not a circle');
    assert.ok(r.rectangle.low.latitude < 8.98 && r.rectangle.high.latitude > 8.98);
    assert.ok(r.rectangle.low.longitude < 7.47 && r.rectangle.high.longitude > 7.47);
    assert.strictEqual(restrictionRectangle(null), null);

    // A real polygon takes precedence over the fallback box.
    const d = 0.01;
    const poly = {
        type: 'Polygon',
        coordinates: [[[7.46, 8.97], [7.48, 8.97], [7.48, 8.99], [7.46, 8.99], [7.46, 8.97]]],
    };
    const p = restrictionRectangle({ polygon: poly, centre: { lat: 8.98, lng: 7.47 }, radius_m: 50000 });
    assert.ok(Math.abs(p.rectangle.low.latitude - 8.97) < 1e-9);
    assert.ok(Math.abs(p.rectangle.high.longitude - 7.48) < 1e-9);
    assert.ok(d > 0);
});

// ─── 3. Tier derivation ─────────────────────────────────────────────────────

test('text alone NEVER reaches rooftop, even inside a footprint', () => {
    const t = tier.derivePinPrecisionTier({
        geocodePrecision: 'address',
        pinSource: 'geocode',
        insideFootprint: true,
        candidateCount: 1,
        streetViewDistanceM: 12,
        landmarkResolved: true,
        districtKnown: true,
    });
    assert.notStrictEqual(t.tier, 'rooftop');
    assert.strictEqual(t.rooftop_eligible, false);
    assert.ok(t.reasons.some((r) => /rooftop is refused/.test(r)));
});

test('rooftop needs observed provenance', () => {
    for (const src of ['capture_gps', 'field_gps', 'ops_verified', 'manual']) {
        const t = tier.derivePinPrecisionTier({
            geocodePrecision: 'address',
            pinSource: src,
            insideFootprint: true,
            candidateCount: 1,
            districtKnown: true,
        });
        assert.strictEqual(t.tier, 'rooftop', `${src} should reach rooftop`);
        assert.ok(tier.mayClaim(t, 'footprint_area'));
    }
});

test('street tier forbids naming the unit in a terrace', () => {
    const t = tier.derivePinPrecisionTier({
        geocodePrecision: 'street',
        pinSource: 'ops_verified',
        insideFootprint: false,
        candidateCount: 1,
        streetViewDistanceM: 25,
        landmarkResolved: true,
        districtKnown: true,
    });
    assert.strictEqual(t.tier, 'street');
    assert.strictEqual(tier.mayClaim(t, 'unit_within_terrace'), false);
    assert.strictEqual(tier.mayClaim(t, 'footprint_area'), false);
    assert.strictEqual(tier.mayClaim(t, 'gate_and_street_description'), true);
});

test('block tier forbids every structural claim but allows the count', () => {
    const t = tier.derivePinPrecisionTier({
        geocodePrecision: 'district',
        pinSource: 'geocode',
        landmarkResolved: true,
        candidateCount: 11,
        districtKnown: true,
        relationCapTier: 'block',
        regionRadiusM: 180,
    });
    assert.strictEqual(t.tier, 'block');
    assert.strictEqual(tier.mayClaim(t, 'candidate_count'), true);
    assert.strictEqual(tier.mayClaim(t, 'name_anchoring_landmark'), true);
    assert.strictEqual(tier.mayClaim(t, 'satellite_structure_description'), false);
    assert.strictEqual(tier.mayClaim(t, 'footprint_area'), false);
    assert.strictEqual(tier.mayClaim(t, 'amenity_distances_from_pin'), false);
    assert.strictEqual(tier.mayClaim(t, 'amenity_distances_from_area'), true);
});

test('district tier forbids satellite structure and amenity distances from the pin, but allows area claims', () => {
    const t = tier.derivePinPrecisionTier({
        geocodePrecision: 'district',
        pinSource: 'geocode',
        landmarkResolved: false,
        districtKnown: true,
    });
    assert.strictEqual(t.tier, 'district');
    for (const claim of [
        'satellite_structure_description', 'footprint_area', 'roof_count',
        'facing_the_property', 'amenity_distances_from_pin',
    ]) {
        assert.strictEqual(tier.mayClaim(t, claim), false, `${claim} must be refused at district`);
    }
    assert.strictEqual(tier.mayClaim(t, 'price_plausibility'), true);
    assert.strictEqual(tier.mayClaim(t, 'amenity_distances_from_area'), true);
    assert.strictEqual(tier.mayClaim(t, 'area_satellite_context'), true);
    assert.strictEqual(tier.mayClaim(t, 'flood_press_area'), true);
    assert.strictEqual(tier.claimGrain(t), 'area');
});

test('nothing resolved is unresolved, and we ask for a pin', () => {
    const t = tier.derivePinPrecisionTier({ pinSource: null, landmarkResolved: false, districtKnown: false });
    assert.strictEqual(t.tier, 'unresolved');
    assert.ok(/could not place/i.test(tier.locationWording(t, {})));
    assert.ok(/location pin|gate/i.test(tier.unresolvedAsk()));
});

test('the "near" cap drags an otherwise strong answer down to block', () => {
    const t = tier.derivePinPrecisionTier({
        geocodePrecision: 'address',
        pinSource: 'ops_verified',
        insideFootprint: false,
        candidateCount: 1,
        streetViewDistanceM: 10,
        landmarkResolved: true,
        districtKnown: true,
        relationCapTier: 'block',
    });
    assert.strictEqual(t.tier, 'block');
});

test('the standing footer is present at every tier', () => {
    for (const t of ['rooftop', 'street', 'block', 'district', 'unresolved']) {
        const d = tier.derivePinPrecisionTier({
            pinSource: t === 'rooftop' ? 'capture_gps' : 'geocode',
            insideFootprint: t === 'rooftop',
            districtKnown: true,
        });
        assert.ok(d.footer.includes('not to a plot boundary'));
        assert.ok(d.footer.includes('we do not check land registries'));
    }
});

// ─── Street view captioning and amenity suppression ─────────────────────────

test('a pano beyond 40 m is not "Facing the property"', () => {
    const t = tier.derivePinPrecisionTier({
        geocodePrecision: 'address', pinSource: 'capture_gps', insideFootprint: true, districtKnown: true,
    });
    const near = tier.streetViewCaption(12, t);
    assert.strictEqual(near.caption, 'Facing the property');
    const mid = tier.streetViewCaption(90, t);
    assert.strictEqual(mid.show, true);
    assert.ok(/neighbourhood street imagery/i.test(mid.caption));
    assert.ok(/90m/i.test(mid.caption));
    assert.ok(!/facing the property/i.test(mid.caption));
});

test('a pano beyond 150 m is not shown as plot evidence, but district still shows neighbourhood street imagery', () => {
    const plot = tier.derivePinPrecisionTier({
        geocodePrecision: 'address', pinSource: 'capture_gps', insideFootprint: true, districtKnown: true,
    });
    const farPlot = tier.streetViewCaption(320, plot);
    assert.strictEqual(farPlot.show, false);
    assert.strictEqual(farPlot.reason, 'pano_too_far_to_be_evidence');

    const district = tier.derivePinPrecisionTier({ pinSource: 'geocode', districtKnown: true });
    const area = tier.streetViewCaption(320, district, 'Asokoro');
    assert.strictEqual(area.show, true);
    assert.ok(/neighbourhood street imagery/i.test(area.caption));
    assert.ok(/asokoro/i.test(area.caption));
    assert.ok(!/facing the property/i.test(area.caption));
});

test('below street tier, amenity distances move to the area origin', () => {
    const block = tier.derivePinPrecisionTier({
        pinSource: 'geocode', landmarkResolved: true, candidateCount: 8,
        districtKnown: true, relationCapTier: 'block', regionRadiusM: 150,
    });
    const withLandmark = tier.amenityDistancePolicy(block, 'Durumi Market');
    assert.strictEqual(withLandmark.mode, 'from_area');
    assert.ok(withLandmark.note.includes('Durumi Market'));
    assert.ok(!/this property is \d+m/i.test(withLandmark.note));

    const district = tier.derivePinPrecisionTier({ pinSource: 'geocode', districtKnown: true });
    assert.strictEqual(tier.amenityDistancePolicy(district, 'Asokoro').mode, 'from_area');
    assert.ok(/asokoro/i.test(tier.amenityDistancePolicy(district, 'Asokoro').note));

    const street = tier.derivePinPrecisionTier({
        geocodePrecision: 'street', pinSource: 'ops_verified', candidateCount: 1,
        streetViewDistanceM: 20, landmarkResolved: true, districtKnown: true,
    });
    assert.strictEqual(tier.amenityDistancePolicy(street, null).mode, 'from_pin');
});

// ─── 4. Candidate ranking ───────────────────────────────────────────────────

function building(id, areaM2, lat, lng, extra = {}) {
    const d = 0.00012;
    return {
        gers_id: id,
        area_m2: areaM2,
        centroid: { lat, lng },
        sources: ['osm'],
        geometry: {
            type: 'Polygon',
            coordinates: [[
                [lng - d, lat - d], [lng + d, lat - d],
                [lng + d, lat + d], [lng - d, lat + d], [lng - d, lat - d],
            ]],
        },
        ...extra,
    };
}

test('a 400 SQM plot claim is not compared to a 400 m2 footprint', () => {
    const r = scoring.expectedFootprintRange({
        claimed_sqm: 400, sqm_basis: 'plot', property_type: 'detached',
    });
    assert.ok(r.hi < 400, 'a 400 m2 plot must expect a smaller footprint');
    assert.ok(r.lo >= 80);
    // A 150 m2 footprint on a 400 m2 plot should score well, not be rejected.
    const s = scoring.scoreArea(building('a', 150, 8.98, 7.47), {
        claimed_sqm: 400, sqm_basis: 'plot', property_type: 'detached',
    });
    assert.strictEqual(s.score, 1);
});

test('an unstated area basis scores neutral rather than guessing', () => {
    assert.strictEqual(
        scoring.expectedFootprintRange({ claimed_sqm: 400, sqm_basis: 'unstated' }),
        null,
    );
    const s = scoring.scoreArea(building('a', 150, 8.98, 7.47), { claimed_sqm: 400, sqm_basis: 'unstated' });
    assert.strictEqual(s.score, null);
});

test('a floor-area claim is divided by storeys before comparison', () => {
    const r = scoring.expectedFootprintRange({
        claimed_sqm: 300, sqm_basis: 'floor', property_type: 'duplex',
    });
    assert.ok(r.lo < 150 && r.hi >= 300);
});

test('terrace wants adjoining footprints; detached wants none', () => {
    const row = [
        building('t1', 120, 8.9800, 7.4700),
        building('t2', 120, 8.98005, 7.47012),
        building('t3', 120, 8.98010, 7.47024),
    ];
    const terrace = scoring.scoreShape(row[1], { property_type: 'terrace' }, row);
    assert.ok(terrace.score >= 0.7, 'a middle terrace unit should score well');

    const detachedClaim = scoring.scoreShape(row[1], { property_type: 'detached' }, row);
    assert.ok(detachedClaim.score < 0.5, 'a detached claim on an attached footprint should score badly');

    const lone = building('lone', 150, 8.99, 7.48);
    const loneDetached = scoring.scoreShape(lone, { property_type: 'detached' }, [lone]);
    assert.strictEqual(loneDetached.score, 1);
    const loneTerrace = scoring.scoreShape(lone, { property_type: 'terrace' }, [lone]);
    assert.ok(loneTerrace.score < 0.3);
});

test('we refuse to name a winner when the candidate set is large', () => {
    const many = [];
    for (let i = 0; i < 11; i++) many.push(building(`b${i}`, 140 + i, 8.98 + i * 0.0002, 7.47));
    const region = rg.nearRegion(LM, { radiusM: 300 });
    const ranked = scoring.rankCandidates(many, {
        extraction: { property_type: 'detached', claimed_sqm: 400, sqm_basis: 'plot' },
        region,
    });
    assert.strictEqual(ranked.count, 11);
    assert.strictEqual(ranked.decisive, false);
    assert.strictEqual(ranked.winner, null);
    assert.strictEqual(ranked.refusal_reason, 'candidate_set_too_large');
    const sentence = scoring.refusalSentence(ranked, 'American International School');
    assert.ok(/Eleven buildings/.test(sentence), sentence);
    assert.ok(/not telling you which one/.test(sentence));
});

test('we refuse when the top two are too close', () => {
    const region = rg.nearRegion(LM, { radiusM: 300 });
    const twins = [
        building('x', 150, 8.9801, 7.4701),
        building('y', 151, 8.98012, 7.47012),
    ];
    const ranked = scoring.rankCandidates(twins, {
        extraction: { property_type: 'detached', claimed_sqm: 400, sqm_basis: 'plot' },
        region,
    });
    assert.strictEqual(ranked.decisive, false);
    assert.strictEqual(ranked.refusal_reason, 'top_two_too_close');
});

test('a clear winner in a small set is allowed through', () => {
    const region = rg.nearRegion(LM, { radiusM: 300 });
    const good = building('good', 160, LM.lat, LM.lng, { name: 'Palm Court Estate' });
    const bad = building('bad', 4000, 8.9825, 7.4725);
    const ranked = scoring.rankCandidates([good, bad], {
        extraction: {
            property_type: 'detached', claimed_sqm: 400, sqm_basis: 'plot',
            estate_name: 'Palm Court Estate',
        },
        region,
    });
    assert.strictEqual(ranked.decisive, true);
    assert.strictEqual(ranked.winner.gers_id, 'good');
    assert.ok(ranked.margin >= scoring.DECISIVE_MARGIN);
});

test('an empty candidate set refuses rather than inventing one', () => {
    const ranked = scoring.rankCandidates([], {});
    assert.strictEqual(ranked.decisive, false);
    assert.strictEqual(ranked.refusal_reason, 'no_candidates');
    assert.strictEqual(scoring.refusalSentence(ranked, 'X'), null);
});

// ─── Open Buildings confidence: per-cell, not blanket ───────────────────────

test('only ML-only footprints are confidence filtered, against the cell value', () => {
    const mlOnly = { sources: ['google_open_buildings'], confidence: 0.7 };
    assert.strictEqual(bc.passesConfidence(mlOnly, 0.78).ok, false);
    assert.strictEqual(bc.passesConfidence(mlOnly, 0.65).ok, true);

    // Corroborated by a non-ML source: not filtered on confidence at all.
    const corroborated = { sources: ['google_open_buildings', 'osm'], confidence: 0.2 };
    assert.strictEqual(bc.passesConfidence(corroborated, 0.9).ok, true);

    // OSM alone is never confidence filtered.
    assert.strictEqual(bc.passesConfidence({ sources: ['osm'] }, 0.9).ok, true);
});

test('the fallback threshold is conservative, not the permissive 0.65', () => {
    assert.ok(bc.FALLBACK_THRESHOLD > 0.65);
});

test('a missing footprint is never framed against the seller', () => {
    assert.ok(/never read a missing footprint as a problem/i.test(bc.COVERAGE_CAVEAT));
    assert.ok(/May 2023/.test(bc.COVERAGE_CAVEAT));
});

test('S2 level-0 tokens are the six canonical cube faces', () => {
    const faces = [[0, 0], [0, 90], [85, 0], [0, 180], [0, -90], [-85, 0]]
        .map(([a, b]) => s2.cellToken(a, b, 0));
    assert.deepStrictEqual(faces, ['1', '3', '5', '7', '9', 'b']);
});

test('S2 cells are stable nearby and differ far away', () => {
    assert.strictEqual(s2.cellToken(8.98, 7.47, 10), s2.cellToken(8.9801, 7.4701, 10));
    assert.notStrictEqual(s2.cellToken(8.98, 7.47, 10), s2.cellToken(6.45, 3.47, 10));
});

// ─── 5. Thirty-day Google pin expiry ────────────────────────────────────────

const NOW = Date.parse('2026-09-19T12:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 86400000).toISOString();

test('our own pins never expire and are never touched', () => {
    for (const src of ['capture_gps', 'field_gps', 'ops_verified', 'manual']) {
        const c = gpc.classifyPin(
            { pin_source: src, latitude: 8.98, longitude: 7.47, pin_google_fetched_at: daysAgo(400) },
            NOW,
        );
        assert.strictEqual(c.vendor, 'ours', src);
        assert.strictEqual(c.expirable, false);
        assert.strictEqual(c.expired, false);
    }
});

test('a Google pin inside 30 days is usable', () => {
    const row = { pin_source: 'geocode', latitude: 8.98, longitude: 7.47, pin_google_fetched_at: daysAgo(29) };
    const c = gpc.classifyPin(row, NOW);
    assert.strictEqual(c.expired, false);
    assert.ok(c.days_remaining > 0);
    assert.strictEqual(gpc.usablePin(row, NOW).ok, true);
});

test('a Google pin at or past 30 days expires', () => {
    for (const age of [30, 31, 365]) {
        const row = { pin_source: 'geocode', latitude: 8.98, longitude: 7.47, pin_google_fetched_at: daysAgo(age) };
        const c = gpc.classifyPin(row, NOW);
        assert.strictEqual(c.expired, true, `age ${age}`);
        const u = gpc.usablePin(row, NOW);
        assert.strictEqual(u.ok, false);
        assert.strictEqual(u.reason, 'google_cache_expired');
    }
});

test('an untimestamped legacy pin is left alone, not deleted', () => {
    // This is what protects existing listings, including the Durumi pin.
    const row = { pin_source: 'geocode', latitude: 8.98, longitude: 7.47, pin_google_fetched_at: null };
    const c = gpc.classifyPin(row, NOW);
    assert.strictEqual(c.expirable, false);
    assert.strictEqual(c.expired, false);
    assert.strictEqual(c.needs_timestamp, true);
    assert.strictEqual(gpc.usablePin(row, NOW).ok, true);
});

test('expiry prefers open data, then place_id, then clears the coordinate', async () => {
    const calls = [];
    const fakeDb = (openDataRows) => ({
        query: async (sql, params) => {
            calls.push({ sql: sql.replace(/\s+/g, ' ').trim().slice(0, 40), params });
            if (/overture_buildings/.test(sql)) return { rows: openDataRows };
            return { rows: [{ id: '1' }] };
        },
    });
    const expired = {
        id: '1', latitude: 8.98, longitude: 7.47,
        pin_source: 'geocode', pin_google_fetched_at: daysAgo(45), google_place_id: null,
    };

    // Open data available → re-derived, clock stops.
    const a = await gpc.refreshProperty(
        fakeDb([{ gers_id: 'g1', lat: 8.9801, lng: 7.4701, distance_m: 12 }]),
        expired, { now: NOW },
    );
    assert.strictEqual(a.action, 'rederived_from_open_data');
    assert.strictEqual(a.source, 'overture_building_centroid');

    // Nothing open and no place_id → coordinate cleared, identifiers kept.
    const b = await gpc.refreshProperty(fakeDb([]), expired, { now: NOW });
    assert.strictEqual(b.action, 'coordinate_expired_and_cleared');
    assert.ok(/exempt from the 30-day/.test(b.note));

    // A pin still in date is skipped entirely.
    const fresh = { ...expired, pin_google_fetched_at: daysAgo(3) };
    const c = await gpc.refreshProperty(fakeDb([]), fresh, { now: NOW });
    assert.strictEqual(c.action, 'skipped');
});

test('place_id and pano_id are documented as permanently storable', () => {
    assert.ok(/exempt from the 30-day coordinate caching limit/.test(gpc.PLACE_ID_NOTE));
    assert.strictEqual(gpc.MAX_CACHE_DAYS, 30);
});

test('open_data ranks above a geocode but below anything observed', () => {
    const { pinStrength, mayReplacePin } = require('./pinProvenance');
    assert.ok(pinStrength('open_data') > pinStrength('geocode'));
    assert.ok(pinStrength('open_data') < pinStrength('ops_verified'));
    assert.strictEqual(
        mayReplacePin({ existingLat: 1, existingLng: 1, existingSource: 'geocode', incomingSource: 'open_data' }),
        true,
    );
    assert.strictEqual(
        mayReplacePin({ existingLat: 1, existingLng: 1, existingSource: 'capture_gps', incomingSource: 'open_data' }),
        false,
    );
});

// ─── Structured extraction ──────────────────────────────────────────────────

test('the Durumi query extracts district, state and the along-landmark', () => {
    const e = extraction.extractDeterministic('Durumi, Along American International School, Abuja');
    assert.strictEqual(e.district, 'Durumi');
    assert.strictEqual(e.state, 'FCT');
    assert.strictEqual(e.landmarks.length, 1);
    assert.strictEqual(e.landmarks[0].name, 'American International School');
    assert.strictEqual(e.landmarks[0].relation, 'along');
});

test('Diplomatic Zone Asokoro extracts Asokoro plus a Diplomatic Zone neighbourhood token', () => {
    const e = extraction.extractDeterministic(
        'VO-C00CED89 PropertyPro Diplomatic Zone Asokoro Abuja',
    );
    assert.strictEqual(e.district, 'Asokoro');
    assert.ok(e.landmarks.some((l) => /diplomatic zone/i.test(l.name)), JSON.stringify(e.landmarks));
});

test('Diplomatic Zone neighbourhood POI can reach block without GRID3 buildings', () => {
    const t = tier.derivePinPrecisionTier({
        geocodePrecision: 'district',
        pinSource: 'geocode',
        landmarkResolved: true,
        neighbourhoodPoi: true,
        candidateCount: 0,
        districtKnown: true,
        regionRadiusM: 400,
    });
    assert.strictEqual(t.tier, 'block');
    assert.strictEqual(tier.mayClaim(t, 'satellite_structure_description'), false);
    assert.strictEqual(tier.mayClaim(t, 'amenity_distances_from_area'), true);
});

test('extraction abstains per field instead of guessing', () => {
    const e = extraction.extractDeterministic('Nice house for sale');
    assert.strictEqual(e.district, null);
    assert.strictEqual(e.state, null);
    assert.strictEqual(e.price, null);
    assert.strictEqual(e.bedrooms, null);
    assert.deepStrictEqual(e.landmarks, []);
    // LGA is never inferred from a district.
    const f = extraction.extractDeterministic('Durumi, Abuja');
    assert.strictEqual(f.lga, null);
});

test('plot and floor area claims are distinguished by the nearest qualifier', () => {
    assert.strictEqual(extraction.extractSqm('400sqm plot').sqm_basis, 'plot');
    assert.strictEqual(
        extraction.extractSqm('Plot 1234 Cadastral Zone A07, 650 sqm of floor space').sqm_basis,
        'floor',
    );
    assert.strictEqual(extraction.extractSqm('measuring 300 sqm').sqm_basis, 'unstated');
});

test('every relation word in the spec is captured', () => {
    for (const w of ['along', 'opposite', 'facing', 'behind', 'near', 'by', 'off']) {
        const e = extraction.extractDeterministic(`3 bed flat ${w} Durumi Market, Abuja`);
        assert.strictEqual(e.landmarks.length, 1, `relation "${w}" was not captured`);
        assert.strictEqual(e.landmarks[0].relation, w);
        assert.strictEqual(e.landmarks[0].name, 'Durumi Market');
    }
});

test('the model pass may only fill gaps, never overwrite the text', () => {
    const rules = extraction.extractDeterministic('Durumi, Along American International School, Abuja');
    const merged = extraction.mergeExtractions(rules, {
        district: 'Maitama', // a model hallucination must not win
        bedrooms: 4, // a genuine gap may be filled
        landmarks: [],
    });
    assert.strictEqual(merged.district, 'Durumi');
    assert.strictEqual(merged.bedrooms, 4);
});

test('malformed model output is coerced away rather than trusted', () => {
    const c = extraction.coerceModelOutput({
        district: 'Durumi', bedrooms: 'four', price: -5,
        claimed_sqm: 'big', sqm_basis: 'guess',
        landmarks: [{ name: 'ok landmark', relation: 'towards' }, { name: 'a' }, null],
    });
    assert.strictEqual(c.bedrooms, null);
    assert.strictEqual(c.price, null);
    assert.strictEqual(c.claimed_sqm, null);
    assert.strictEqual(c.sqm_basis, null);
    assert.strictEqual(c.landmarks.length, 1);
    assert.strictEqual(c.landmarks[0].relation, null, 'an unknown relation must not be kept');
});

// ─── Copy safety ────────────────────────────────────────────────────────────

test('no banned marketing words and no internal model names in buyer copy', () => {
    const banned = /\b(premium|seamless|state-of-the-art|trusted|revolutionary|game-?changer|innovative)\b/i;
    const internal = /\b(nova|bedrock|gemini|earth engine|sentinel|overture|GERS|S2 cell)\b/i;
    const samples = [
        tier.STANDING_FOOTER,
        tier.unresolvedAsk(),
        bc.COVERAGE_CAVEAT,
        ...Object.values(tier.TIER_SUMMARY),
    ];
    for (const t of ['rooftop', 'street', 'block', 'district', 'unresolved']) {
        const d = tier.derivePinPrecisionTier({
            pinSource: t === 'rooftop' ? 'capture_gps' : 'geocode',
            insideFootprint: t === 'rooftop', districtKnown: true,
        });
        samples.push(tier.locationWording(d, { districtName: 'Durumi', landmarkName: 'AIS', candidateCount: 9 }));
        samples.push(tier.amenityDistancePolicy(d, 'Durumi Market').note || '');
    }
    for (const s of samples) {
        assert.ok(!banned.test(s), `banned word in: ${s}`);
        assert.ok(!internal.test(s), `internal name in: ${s}`);
    }
});

test('we never claim AGIS, a title registry API, or title insurance', () => {
    const forbidden = /\b(AGIS|title registry api|land registry api|title insurance)\b/i;
    assert.ok(!forbidden.test(tier.STANDING_FOOTER));
    assert.ok(/we do not check land registries/i.test(tier.STANDING_FOOTER));
});

test('Diplomatic Zone is Text-Searched with a district locationRestriction', async () => {
    const { resolveLandmark } = require('./landmark/landmarkResolver');
    const calls = [];
    const district = {
        name: 'Asokoro',
        state: 'FCT',
        centre: { lat: 9.043, lng: 7.515 },
        radius_m: 3000,
    };
    const hit = await resolveLandmark(
        { name: 'Diplomatic Zone', relation: null },
        district,
        {
            allowUnrestricted: false,
            textSearch: async (query, restriction) => {
                calls.push({ query, restriction });
                return {
                    places: [
                        {
                            id: 'places/diplomatic-zone',
                            displayName: { text: 'Diplomatic Zone' },
                            formattedAddress: 'Diplomatic Zone, Asokoro, Abuja',
                            location: { latitude: 9.041, longitude: 7.52 },
                            types: ['neighborhood', 'political'],
                            primaryType: 'neighborhood',
                        },
                    ],
                };
            },
        },
    );
    assert.strictEqual(calls.length, 1);
    assert.ok(/diplomatic zone/i.test(calls[0].query), calls[0].query);
    assert.ok(/asokoro/i.test(calls[0].query), calls[0].query);
    assert.ok(calls[0].restriction && calls[0].restriction.rectangle, 'Places must be restricted to the district box');
    assert.strictEqual(hit.resolved, true);
    assert.ok(tier.isNeighbourhoodPlace(hit));
});

console.log(`landmark.test.js: ${passed} assertions groups passed`);
