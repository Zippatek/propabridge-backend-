/**
 * Rank candidate buildings, and refuse to choose when the ranking is not
 * decisive.
 *
 * The refusal is the point. "Eleven buildings in that block fit the
 * description, and we are not telling you which one" is a more valuable
 * sentence than a confident pin on the wrong roof, because the buyer can act
 * on the first and cannot recover from the second.
 *
 * So a winner is only declared when BOTH hold:
 *   • the top candidate beats the runner-up by a real margin, and
 *   • the candidate set is small enough that the comparison means something.
 *
 * And even then the result is never rooftop tier on text alone. Rooftop needs
 * capture_gps, field_gps, ops_verified or manual provenance. Text plus
 * satellite is, at its very best, "this building on this street".
 *
 * PLOT AREA IS NOT FLOOR AREA. A "400 SQM" Nigerian advert is almost always
 * the plot, and a duplex on a 400 m² plot has a footprint nearer 120–180 m².
 * Comparing 400 to a 150 m² footprint as though they were the same quantity
 * would reject the correct building, so the two are converted explicitly and
 * an unstated basis scores neutral rather than guessing.
 */

'use strict';

const { haversineM } = require('./geo');
const { neighboursWithin, frontageDistanceM } = require('./buildingCandidates');

/** Score weights. They sum to 1 so `score` reads as a fraction. */
const WEIGHTS = {
    area: 0.24,
    shape: 0.18,
    frontage: 0.14,
    relation_distance: 0.18,
    name_match: 0.16,
    street_view: 0.10,
};

/** A winner must beat the runner-up by this much of the 0–1 scale. */
const DECISIVE_MARGIN = 0.15;
/** Above this many candidates, no ranking is trustworthy enough to pick one. */
const MAX_SET_FOR_PROMOTION = 4;

/**
 * Typical share of a plot that a building actually covers, by property type.
 * Nigerian residential development is dense but setbacks are real; these are
 * the ranges we score against, not precise figures.
 */
const PLOT_COVERAGE = {
    detached: [0.25, 0.55],
    semi_detached: [0.3, 0.6],
    terrace: [0.35, 0.7],
    duplex: [0.25, 0.6],
    bungalow: [0.2, 0.5],
    block_of_flats: [0.3, 0.7],
    flat: [0.3, 0.8],
    maisonette: [0.25, 0.6],
    penthouse: [0.3, 0.8],
    land: [0, 1],
};

const DEFAULT_COVERAGE = [0.22, 0.7];

/**
 * A duplex's FOOTPRINT is roughly its floor area divided by its storeys.
 * Used when the advert states floor area rather than plot area.
 */
const TYPICAL_STOREYS = {
    detached: 2,
    semi_detached: 2,
    terrace: 2,
    duplex: 2,
    maisonette: 2,
    bungalow: 1,
    block_of_flats: 3,
    flat: 3,
    penthouse: 4,
};

function clamp01(n) {
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(1, n));
}

/** 1 when value sits inside [lo, hi], tapering off outside it. */
function bandScore(value, lo, hi, tolerance = 0.5) {
    if (!Number.isFinite(value) || value <= 0) return null;
    if (value >= lo && value <= hi) return 1;
    const ref = value < lo ? lo : hi;
    const ratio = value < lo ? value / lo : hi / value;
    // ratio is in (0,1); map it so `tolerance` of the way off scores 0.5.
    return clamp01((ratio - tolerance) / (1 - tolerance));
}

/**
 * Turn the advert's area claim into an expected FOOTPRINT range in m².
 *
 * Returns null when the basis is unstated, which is the common case and which
 * must score neutral — an unstated 400 could be either quantity and guessing
 * would throw away correct candidates.
 */
function expectedFootprintRange({ claimed_sqm, sqm_basis, property_type }) {
    const sqm = Number(claimed_sqm);
    if (!Number.isFinite(sqm) || sqm <= 0) return null;
    const type = String(property_type || '').toLowerCase();

    if (sqm_basis === 'plot') {
        const [lo, hi] = PLOT_COVERAGE[type] || DEFAULT_COVERAGE;
        return { lo: sqm * lo, hi: sqm * hi, basis: 'plot' };
    }
    if (sqm_basis === 'floor') {
        const storeys = TYPICAL_STOREYS[type] || 2;
        // Allow for the advert counting one floor or all of them.
        return { lo: (sqm / storeys) * 0.75, hi: sqm * 1.1, basis: 'floor' };
    }
    return null;
}

/** Footprint area vs the advert's area claim. */
function scoreArea(building, extraction) {
    const range = expectedFootprintRange(extraction || {});
    if (!range) return { score: null, note: 'area claim not comparable to a footprint' };
    const area = Number(building.area_m2);
    const s = bandScore(area, range.lo, range.hi);
    return {
        score: s,
        note:
            s == null
                ? 'no footprint area'
                : `footprint ${Math.round(area)} m² against an expected ${Math.round(range.lo)}–${Math.round(range.hi)} m² from a ${range.basis}-area claim`,
        expected_lo: Math.round(range.lo),
        expected_hi: Math.round(range.hi),
        basis: range.basis,
    };
}

/**
 * Shape and adjacency against the claimed property type.
 *
 * A terrace duplex is a run of similar rectangles sharing walls; a detached
 * duplex is one polygon standing clear of its neighbours. That distinction is
 * visible in footprint data and it is one of the few things that reliably
 * separates otherwise identical candidates.
 */
function scoreShape(building, extraction, allCandidates) {
    const type = String((extraction && extraction.property_type) || '').toLowerCase();
    if (!type) return { score: null, note: 'no property type claimed' };

    const neighbours = neighboursWithin(building, allCandidates);
    const attached = neighbours.length;

    if (type === 'terrace') {
        // A terrace should have at least one, usually two, close neighbours.
        const s = attached >= 2 ? 1 : attached === 1 ? 0.7 : 0.15;
        return {
            score: s,
            note: attached
                ? `${attached} adjoining footprint${attached === 1 ? '' : 's'}, consistent with a terrace`
                : 'stands alone, which is not what a terrace looks like',
            attached,
        };
    }
    if (type === 'semi_detached') {
        const s = attached === 1 ? 1 : attached === 0 ? 0.35 : 0.45;
        return { score: s, note: `${attached} adjoining footprint(s)`, attached };
    }
    if (type === 'detached' || type === 'bungalow') {
        const s = attached === 0 ? 1 : attached === 1 ? 0.4 : 0.1;
        return {
            score: s,
            note: attached
                ? `${attached} footprint${attached === 1 ? '' : 's'} adjoin this one, which a detached house should not have`
                : 'isolated footprint with clear space around it, consistent with a detached house',
            attached,
        };
    }
    if (type === 'block_of_flats' || type === 'flat' || type === 'penthouse') {
        const floors = Number(building.num_floors);
        if (Number.isFinite(floors) && floors >= 2) return { score: 1, note: `${floors} floors recorded`, attached };
        const s = (building.area_m2 || 0) >= 200 ? 0.7 : 0.4;
        return { score: s, note: 'no floor count recorded; judged on footprint size', attached };
    }
    if (type === 'land') {
        return { score: null, note: 'a land claim is not scored against a building' };
    }
    return { score: null, note: 'property type not scored' };
}

/** Does the candidate front a road at all? A plot with no frontage is unusual. */
function scoreFrontage(building, roadLine) {
    if (!Array.isArray(roadLine) || roadLine.length < 2) {
        return { score: null, note: 'no road centreline available' };
    }
    const d = frontageDistanceM(building, roadLine);
    if (d == null) return { score: null, note: 'frontage not measurable' };
    // On the road edge is ideal; past ~80 m it is a back plot.
    const s = d <= 25 ? 1 : d <= 50 ? 0.75 : d <= 80 ? 0.45 : 0.15;
    return { score: s, note: `about ${d}m from the road centreline`, distance_m: d };
}

/**
 * How well does the candidate sit within the relation region?
 *
 * Near the region's representative centre scores best. This is the weakest
 * kind of evidence — it says the candidate is typical of the region, not that
 * it is the right one — so it carries a middling weight only.
 */
function scoreRelationDistance(building, region) {
    if (!region || !region.centre || !building.centroid) {
        return { score: null, note: 'no region centre' };
    }
    const d = haversineM(
        region.centre.lat,
        region.centre.lng,
        building.centroid.lat,
        building.centroid.lng,
    );
    const r = region.radius_m || 150;
    const s = clamp01(1 - d / (r * 1.5));
    return { score: s, note: `${Math.round(d)}m from the middle of the described area`, distance_m: Math.round(d) };
}

/**
 * Does the footprint carry a name matching the advert's estate or landmark?
 * A named match is strong, but silence is the norm — most Nigerian footprints
 * are unnamed, so absence scores neutral rather than negative.
 */
function scoreNameMatch(building, extraction) {
    const name = String(building.name || '').trim();
    if (!name) return { score: null, note: 'footprint is unnamed' };
    const { tokenOverlap } = require('./landmarkResolver');
    const wanted = [extraction && extraction.estate_name, extraction && extraction.street]
        .filter(Boolean)
        .join(' ');
    if (!wanted) return { score: null, note: 'nothing in the advert to match the name against' };
    const gate = tokenOverlap(wanted, name);
    return {
        score: gate.ok ? Math.max(0.6, gate.ratio) : 0.2,
        note: gate.ok ? `footprint named "${name}" matches the advert` : `footprint named "${name}" does not match the advert`,
        overlap: gate.overlap,
    };
}

/** Can street imagery actually see this building? Unseen is neutral, not bad. */
function scoreStreetView(building, streetView) {
    if (!streetView || !streetView.found || !Number.isFinite(Number(streetView.lat))) {
        return { score: null, note: 'no street imagery nearby' };
    }
    const d = haversineM(
        Number(streetView.lat),
        Number(streetView.lng),
        building.centroid.lat,
        building.centroid.lng,
    );
    const s = d <= 40 ? 1 : d <= 100 ? 0.6 : d <= 200 ? 0.3 : 0.1;
    return { score: s, note: `nearest street imagery is ${Math.round(d)}m away`, distance_m: Math.round(d) };
}

/**
 * Combine the component scores, renormalising over the components that could
 * actually be measured. A candidate is not penalised for evidence we do not
 * have; it simply has a thinner basis, which `measured` reports.
 */
function combine(components) {
    let total = 0;
    let weight = 0;
    const measured = [];
    for (const [key, w] of Object.entries(WEIGHTS)) {
        const c = components[key];
        if (!c || c.score == null) continue;
        total += c.score * w;
        weight += w;
        measured.push(key);
    }
    return {
        score: weight > 0 ? total / weight : 0,
        weight_measured: Math.round(weight * 100) / 100,
        measured,
    };
}

/**
 * Score one candidate.
 */
function scoreCandidate(building, ctx) {
    const components = {
        area: scoreArea(building, ctx.extraction),
        shape: scoreShape(building, ctx.extraction, ctx.candidates || []),
        frontage: scoreFrontage(building, ctx.roadLine),
        relation_distance: scoreRelationDistance(building, ctx.region),
        name_match: scoreNameMatch(building, ctx.extraction),
        street_view: scoreStreetView(building, ctx.streetView),
    };
    const { score, weight_measured, measured } = combine(components);
    return {
        ...building,
        score: Math.round(score * 1000) / 1000,
        weight_measured,
        measured,
        components,
        reasons: Object.values(components)
            .map((c) => c && c.note)
            .filter(Boolean),
    };
}

/**
 * Rank a candidate set and decide whether we are allowed to name a winner.
 *
 * @returns {{
 *   ranked: Array, count: number, decisive: boolean, winner: object|null,
 *   margin: number|null, refusal_reason: string|null
 * }}
 */
function rankCandidates(candidates, ctx = {}) {
    const list = Array.isArray(candidates) ? candidates : [];
    if (!list.length) {
        return {
            ranked: [],
            count: 0,
            decisive: false,
            winner: null,
            margin: null,
            refusal_reason: 'no_candidates',
        };
    }

    const scored = list
        .map((b) => scoreCandidate(b, { ...ctx, candidates: list }))
        .sort((a, b) => b.score - a.score);

    const top = scored[0];
    const runnerUp = scored[1] || null;
    const margin = runnerUp ? Math.round((top.score - runnerUp.score) * 1000) / 1000 : null;

    let refusal = null;
    if (scored.length > MAX_SET_FOR_PROMOTION) {
        refusal = 'candidate_set_too_large';
    } else if (runnerUp && margin < DECISIVE_MARGIN) {
        refusal = 'top_two_too_close';
    } else if (top.weight_measured < 0.3) {
        refusal = 'too_little_evidence_measured';
    }

    return {
        ranked: scored,
        count: scored.length,
        decisive: !refusal,
        winner: refusal ? null : top,
        margin,
        top_score: top.score,
        runner_up_score: runnerUp ? runnerUp.score : null,
        refusal_reason: refusal,
    };
}

/**
 * The sentence we print when we decline to choose. Naming the number is the
 * useful part — it tells the buyer how much ambiguity is actually out there.
 */
function refusalSentence(ranking, landmarkName) {
    const n = ranking && ranking.count;
    if (!n) return null;
    const anchor = landmarkName ? ` near ${landmarkName}` : '';
    const words = [
        'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight',
        'Nine', 'Ten', 'Eleven', 'Twelve',
    ];
    const count = n <= 12 ? words[n - 1] : String(n);
    if (n === 1) {
        return `One building${anchor} fits the description, but not by a wide enough margin for us to point at it.`;
    }
    return `${count} buildings${anchor} fit the description, and we are not telling you which one.`;
}

module.exports = {
    WEIGHTS,
    DECISIVE_MARGIN,
    MAX_SET_FOR_PROMOTION,
    PLOT_COVERAGE,
    TYPICAL_STOREYS,
    bandScore,
    expectedFootprintRange,
    scoreArea,
    scoreShape,
    scoreFrontage,
    scoreRelationDistance,
    scoreNameMatch,
    scoreStreetView,
    combine,
    scoreCandidate,
    rankCandidates,
    refusalSentence,
};
