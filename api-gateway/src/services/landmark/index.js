/**
 * Landmark-relative property resolution.
 *
 * The problem this solves: a buyer pastes "Durumi, Along American
 * International School, Abuja", we geocode it, Google hands back a district
 * centroid, and the report then describes satellite structures, footprints,
 * street view and amenity distances as though that centroid were the
 * property. It is usually a different building, sometimes a different street.
 *
 * Nigerian addressing is landmark-relative and there is no usable parcel or
 * title API. AGIS is not an API and we never claim one. So instead of
 * pretending to a pin, we resolve what the advert actually said:
 *
 *   1. extract the advert into fields, abstaining per field
 *   2. get a hard district polygon; every candidate must be inside it
 *   3. resolve each landmark independently, gated on real token overlap
 *   4. turn each relation word into geometry, and intersect them
 *   5. pull candidate footprints from the region
 *   6. rank them
 *   7. refuse to name a winner unless the ranking is decisive
 *
 * The output is a tier, not a coordinate. Downstream copy is gated on the
 * tier, so a block-tier answer physically cannot print a roof description.
 *
 * Every stage degrades rather than throws. No district, no landmark, no
 * building store and no model all produce a lower tier and an honest reason.
 */

'use strict';

const { extractAdvert } = require('./advertExtraction');
const { resolveDistrict, containsPoint } = require('./districtBoundary');
const { resolveLandmarks } = require('./landmarkResolver');
const { regionFor, intersectRegions, clipToDistrict, normalizeRelation, weakerTier } = require('./relationGeometry');
const { loadCandidates, containingBuilding, COVERAGE_CAVEAT } = require('./buildingCandidates');
const { rankCandidates, refusalSentence } = require('./candidateScoring');
const {
    derivePinPrecisionTier,
    locationWording,
    amenityDistancePolicy,
    streetViewCaption,
    unresolvedAsk,
    STANDING_FOOTER,
    isNeighbourhoodPlace,
} = require('./pinPrecisionTier');
const roads = require('./roads');

/**
 * Resolve an advert to a precision tier and, where honest, a pin.
 *
 * @param {object} input
 * @param {string} input.text            advert body or typed address
 * @param {object} [input.db]            pg pool/client for PostGIS layers
 * @param {string} [input.pinSource]     existing pin provenance, if any
 * @param {{lat:number,lng:number}} [input.existingPin]
 * @param {string} [input.geocodePrecision] from maps.geocodePrecision()
 * @param {object} [input.streetView]    { found, lat, lng, distance_m }
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
async function resolveLandmarkPin(input = {}, opts = {}) {
    const started = Date.now();
    const trace = [];
    const note = (stage, detail) => trace.push({ stage, ...detail });

    // ── 1. Structured extraction ───────────────────────────────────────────
    const extraction = await extractAdvert(input.text, {
        useModel: opts.useModel !== false,
        converseJson: opts.converseJson,
    });
    note('extraction', {
        district: extraction.district,
        state: extraction.state,
        landmarks: (extraction.landmarks || []).length,
        source: extraction.extraction_source,
    });

    const base = {
        extraction,
        district: null,
        landmarks: { resolved: [], unresolved: [], any: false },
        region: null,
        candidates: null,
        ranking: null,
        pin: null,
        attributions: [],
        coverage_caveat: COVERAGE_CAVEAT,
        footer: STANDING_FOOTER,
        trace,
        took_ms: 0,
    };

    const finish = (result) => ({ ...result, took_ms: Date.now() - started });

    // ── 2. District hard boundary ──────────────────────────────────────────
    const district = await resolveDistrict(
        {
            db: input.db,
            district: extraction.district,
            state: extraction.state,
            lga: extraction.lga,
        },
        opts,
    );
    base.district = district;
    note('district', district
        ? { name: district.name, source: district.source, approximate: district.approximate, radius_m: district.radius_m }
        : { resolved: false });

    if (!district) {
        const tier = derivePinPrecisionTier({
            geocodePrecision: input.geocodePrecision,
            pinSource: input.pinSource,
            districtKnown: false,
            landmarkResolved: false,
        });
        return finish({
            ...base,
            tier,
            wording: locationWording(tier, {}),
            ask: unresolvedAsk(),
            amenity_policy: amenityDistancePolicy(tier, null),
            stopped_at: 'no_district',
        });
    }

    if (district.attribution) base.attributions.push(district.attribution);

    // ── 3. Resolve each landmark independently ─────────────────────────────
    const landmarks = await resolveLandmarks(extraction.landmarks, district, opts);
    base.landmarks = landmarks;
    note('landmarks', {
        resolved: landmarks.resolved.map((l) => ({ q: l.query, name: l.display_name, rel: l.relation })),
        unresolved: landmarks.unresolved.map((l) => ({ q: l.query, why: l.reason })),
    });

    // No landmark resolved → stop at district tier. This is a designed
    // outcome: we know the district, we do not know the plot, and saying so
    // is worth more than a centroid dressed up as a pin.
    if (!landmarks.any) {
        const tier = derivePinPrecisionTier({
            geocodePrecision: input.geocodePrecision,
            pinSource: input.pinSource,
            districtKnown: true,
            landmarkResolved: false,
        });
        return finish({
            ...base,
            tier,
            wording: locationWording(tier, { districtName: district.name }),
            ask: unresolvedAsk(),
            amenity_policy: amenityDistancePolicy(tier, district.name),
            stopped_at: 'no_landmark_resolved',
        });
    }

    // ── 4. Relation word → geometry ────────────────────────────────────────
    const regions = [];
    for (const lm of landmarks.resolved) {
        const rel = normalizeRelation(lm.relation);
        let roadLine = null;
        let fronting = null;

        if (rel === 'along' && opts.fetchRoads !== false) {
            // "Along the American International School" names the school, not a
            // road. Try a road carrying that name first, and otherwise take the
            // road the landmark actually fronts — which is what the phrase
            // means. Either way we end up buffering a real centreline rather
            // than dropping a circle on the landmark.
            const named = await safe(() => roads.findNamedRoad(lm.lat, lm.lng, lm.query || lm.display_name));
            if (named && named.line) {
                roadLine = named.line;
                if (named.attribution) base.attributions.push(named.attribution);
            } else {
                const front = await safe(() => roads.frontingRoad(lm.lat, lm.lng));
                if (front && front.line) {
                    roadLine = front.line;
                    if (front.attribution) base.attributions.push(front.attribution);
                }
            }
        }
        if ((rel === 'opposite' || rel === 'behind') && opts.fetchRoads !== false) {
            fronting = await safe(() => roads.frontingRoad(lm.lat, lm.lng));
            if (fronting && fronting.attribution) base.attributions.push(fronting.attribution);
        }

        const region = regionFor(lm, lm.relation, { roadLine, frontingRoad: fronting });
        region.landmark = lm;
        regions.push(region);
        note('region', {
            landmark: lm.display_name,
            relation: region.relation,
            area_m2: region.area_m2,
            radius_m: region.radius_m,
            side_known: region.side_known,
            cap: region.cap_tier,
        });
    }

    // Two or more landmarks intersect; the intersection area IS the error.
    const usable = regions.filter((r) => r && !r.empty);
    let region =
        usable.length > 1
            ? intersectRegions(usable, { districtPolygon: district.polygon })
            : usable.length === 1
              ? (() => {
                    const clipped = clipToDistrict(usable[0], district.polygon);
                    if (clipped && clipped.empty && isNeighbourhoodPlace(landmarks.resolved[0])) {
                        return usable[0];
                    }
                    return clipped;
                })()
              : null;

    if (region && region.empty && usable.length > 1) {
        // The landmarks contradict each other. Fall back to the tightest single
        // region rather than reporting nothing, and record that they disagreed.
        note('intersection_empty', { parts: usable.length });
        const tightest = [...usable].sort((a, b) => a.area_m2 - b.area_m2)[0];
        region = clipToDistrict(tightest, district.polygon);
        if (region) region.landmarks_disagreed = true;
    }

    base.region = region
        ? {
              relation: region.relation,
              area_m2: region.area_m2,
              radius_m: region.radius_m,
              centre: region.centre,
              cap_tier: region.cap_tier,
              side_known: region.side_known,
              parts: region.parts || 1,
              landmarks_disagreed: Boolean(region.landmarks_disagreed),
          }
        : null;

    const anchorLandmark = landmarks.resolved[0] || null;
    const anchorName = anchorLandmark ? anchorLandmark.display_name || anchorLandmark.query : null;

    if (!region || region.empty) {
        const tier = derivePinPrecisionTier({
            geocodePrecision: input.geocodePrecision,
            pinSource: input.pinSource,
            districtKnown: true,
            landmarkResolved: false,
        });
        return finish({
            ...base,
            tier,
            wording: locationWording(tier, { districtName: district.name }),
            ask: unresolvedAsk(),
            amenity_policy: amenityDistancePolicy(tier, anchorName),
            stopped_at: 'region_empty',
        });
    }

    // ── 5. Candidate buildings ─────────────────────────────────────────────
    const candidates = await loadCandidates(input.db, region, {
        districtPolygon: district.polygon,
        limit: opts.candidateLimit,
    });
    base.candidates = {
        status: candidates.status,
        count: candidates.count || 0,
        note: candidates.note || null,
        s2_token: candidates.s2_token || null,
        s2_threshold: candidates.s2_threshold ?? null,
        s2_threshold_published: candidates.s2_threshold_published ?? null,
        rejected_by_confidence: candidates.rejected_by_confidence || 0,
        truncated: Boolean(candidates.truncated),
    };
    for (const a of candidates.attributions || []) base.attributions.push(a);
    note('candidates', base.candidates);

    // ── 6. Rank ────────────────────────────────────────────────────────────
    const roadLineForScoring =
        regions.find((r) => r.relation === 'along' && r.buffer_m)?.line || null;
    const ranking = rankCandidates(candidates.candidates || [], {
        extraction,
        region,
        roadLine: roadLineForScoring,
        streetView: input.streetView,
    });
    base.ranking = {
        count: ranking.count,
        decisive: ranking.decisive,
        margin: ranking.margin,
        top_score: ranking.top_score ?? null,
        runner_up_score: ranking.runner_up_score ?? null,
        refusal_reason: ranking.refusal_reason,
        refusal_sentence: ranking.decisive ? null : refusalSentence(ranking, anchorName),
        top: ranking.ranked.slice(0, 5).map((c) => ({
            gers_id: c.gers_id,
            score: c.score,
            area_m2: Math.round(c.area_m2 || 0),
            sources: c.sources,
            centroid: c.centroid,
        })),
    };
    note('ranking', {
        count: ranking.count,
        decisive: ranking.decisive,
        refusal: ranking.refusal_reason,
    });

    // ── 7. Tier, with every gate applied ───────────────────────────────────
    const winner = ranking.winner;
    const pinCandidate = winner ? winner.centroid : region.centre;
    const insideFootprint = Boolean(
        winner &&
            pinCandidate &&
            containingBuilding([winner], pinCandidate.lat, pinCandidate.lng),
    );
    const svDistance =
        input.streetView && Number.isFinite(Number(input.streetView.distance_m))
            ? Number(input.streetView.distance_m)
            : null;

    const tier = derivePinPrecisionTier({
        geocodePrecision: input.geocodePrecision,
        pinSource: input.pinSource,
        insideFootprint,
        candidateCount: candidates.status === 'complete' ? ranking.count : null,
        streetViewDistanceM: svDistance,
        landmarkResolved: true,
        relationCapTier: region.cap_tier,
        districtKnown: true,
        regionRadiusM: region.radius_m,
        neighbourhoodPoi: isNeighbourhoodPlace(anchorLandmark),
        decisiveCandidate: ranking.decisive,
    });

    // The pin we are willing to hand back. Derived from OPEN data — an Overture
    // footprint centroid, or the centre of a region built from open road
    // geometry — so it is ours to store. Google contributed the landmark's
    // identity via place_id, which is exempt from the caching limit.
    const pin =
        pinCandidate && containsPoint(district, pinCandidate.lat, pinCandidate.lng)
            ? {
                  lat: pinCandidate.lat,
                  lng: pinCandidate.lng,
                  derived_from: winner ? 'overture_building_centroid' : 'relation_region_centre',
                  open_data: true,
                  accuracy_m: winner ? null : region.radius_m,
                  tier: tier.tier,
              }
            : null;

    return finish({
        ...base,
        pin,
        tier,
        anchor_landmark: anchorLandmark
            ? {
                  name: anchorName,
                  place_id: anchorLandmark.place_id,
                  relation: anchorLandmark.relation,
                  token_overlap: anchorLandmark.token_overlap,
              }
            : null,
        wording: locationWording(tier, {
            districtName: district.name,
            landmarkName: anchorName,
            candidateCount: ranking.count || null,
            relation: anchorLandmark ? anchorLandmark.relation : null,
            radiusM: region.radius_m,
        }),
        refusal_sentence: ranking.decisive ? null : refusalSentence(ranking, anchorName),
        amenity_policy: amenityDistancePolicy(tier, anchorName || district.name),
        street_view_caption: streetViewCaption(svDistance, tier, anchorName || district.name),
        ask: tier.tier === 'unresolved' || tier.tier === 'district' ? unresolvedAsk() : null,
        attributions: [...new Set(base.attributions)],
        stopped_at: null,
    });
}

/** Run an IO step, swallowing failures — a missing layer lowers the tier. */
async function safe(fn) {
    try {
        return await fn();
    } catch {
        return null;
    }
}

module.exports = {
    resolveLandmarkPin,
    // Re-exported so callers have one import for the whole pipeline.
    extractAdvert,
    resolveDistrict,
    resolveLandmarks,
    regionFor,
    intersectRegions,
    loadCandidates,
    rankCandidates,
    derivePinPrecisionTier,
    locationWording,
    amenityDistancePolicy,
    streetViewCaption,
    weakerTier,
    STANDING_FOOTER,
    COVERAGE_CAVEAT,
};
