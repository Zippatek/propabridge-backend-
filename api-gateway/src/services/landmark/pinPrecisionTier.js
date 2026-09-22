/**
 * Pin precision tiers — how good is this pin, and what may we therefore say?
 *
 * Sits alongside `pin_source`. `pin_source` records WHERE a coordinate came
 * from; `pin_precision_tier` records HOW TIGHT it is. They are different
 * questions: an ops-verified pin dropped on a gate is a strong source at
 * street precision, and a geocode that happens to land inside a footprint is
 * a weak source that still may not claim the roof.
 *
 * Derived from four things:
 *   • geocodePrecision()  — what Google thinks it matched
 *   • pinStrength()       — pinProvenance's ranking of the source
 *   • footprint containment — is the pin inside exactly one building?
 *   • nearest Street View pano distance
 * …then capped by the relation geometry, which can only ever lower the tier.
 *
 * ROOFTOP IS NOT REACHABLE FROM TEXT. However well an advert parses and
 * however cleanly one footprint wins, text cannot establish which roof. The
 * rooftop tier requires capture_gps, field_gps, ops_verified or manual
 * provenance in pinProvenance terms. That gate is enforced here rather than
 * in copy, so no future caller can talk its way past it.
 *
 * Each tier carries explicit `may` and `must_not` lists, and the report layer
 * asks this module rather than deciding for itself. That is what stops a
 * district-tier job printing a roof description.
 */

'use strict';

const { pinStrength, normalizePinSource } = require('../pinProvenance');

const TIERS = ['rooftop', 'street', 'block', 'district', 'unresolved'];

/** Provenances that are allowed to reach rooftop. Text never is. */
const ROOFTOP_PROVENANCE = ['capture_gps', 'field_gps', 'ops_verified', 'manual'];

/** Nearest pano beyond this is not "facing the property". */
const STREET_VIEW_FACING_M = 40;
/** Beyond this, street imagery is not evidence of THIS property (plot grain). */
const STREET_VIEW_EVIDENCE_M = 150;
/** Neighbourhood street photos around an area pin — not a plot facing shot. */
const STREET_VIEW_NEIGHBOURHOOD_M = 1200;

/** Neighbourhood / zone Places types that can lift a district pin to block. */
const NEIGHBOURHOOD_PLACE_TYPES = new Set([
    'neighborhood',
    'neighbourhood',
    'sublocality',
    'sublocality_level_1',
    'sublocality_level_2',
    'colloquial_area',
]);

/**
 * Plot claims need a street/rooftop pin. Area claims are honest at district
 * and block: they describe the named place, never this house.
 */
const AREA_CLAIMS = [
    'describe_district',
    'price_plausibility',
    'non_location_checks',
    'area_satellite_context',
    'area_building_outlines',
    'amenity_distances_from_area',
    'neighbourhood_street_imagery',
    'flood_press_area',
    'distances_from_landmark',
];
const PLOT_CLAIMS = [
    'name_building',
    'footprint_area',
    'roof_and_structure',
    'frontage',
    'amenity_distances_from_pin',
    'street_view_facing',
    'satellite_structure_description',
    'gate_and_street_description',
    'specific_structure',
    'unit_within_compound',
    'unit_within_terrace',
    'facing_the_property',
    'roof_count',
];

const TIER_META = {
    rooftop: {
        label: 'Rooftop',
        accuracy: 'about 15 m',
        may: [
            'name_building',
            'footprint_area',
            'roof_and_structure',
            'frontage',
            'amenity_distances_from_pin',
            'street_view_facing',
            'satellite_structure_description',
        ],
        must_not: [],
    },
    street: {
        label: 'Street',
        accuracy: 'about 40 m',
        may: [
            'frontage',
            'gate_and_street_description',
            'amenity_distances_from_pin',
            'street_view_facing',
        ],
        must_not: [
            'unit_within_compound',
            'unit_within_terrace',
            'footprint_area',
            'name_building',
        ],
    },
    block: {
        label: 'Block',
        accuracy: 'about 150 m',
        may: [
            'name_block',
            'name_anchoring_landmark',
            'candidate_count',
            'distances_from_landmark',
            'amenity_distances_from_area',
            'area_satellite_context',
            'area_building_outlines',
            'neighbourhood_street_imagery',
            'flood_press_area',
            'price_plausibility',
            'non_location_checks',
            'describe_district',
        ],
        must_not: [
            'specific_structure',
            'roof_and_structure',
            'footprint_area',
            'satellite_structure_description',
            'amenity_distances_from_pin',
            'street_view_facing',
            'unit_within_compound',
            'unit_within_terrace',
            'name_building',
            'facing_the_property',
            'roof_count',
        ],
    },
    district: {
        label: 'District',
        accuracy: 'area only',
        may: [
            'describe_district',
            'price_plausibility',
            'non_location_checks',
            'amenity_distances_from_area',
            'distances_from_landmark',
            'area_satellite_context',
            'area_building_outlines',
            'neighbourhood_street_imagery',
            'flood_press_area',
        ],
        must_not: [
            'satellite_structure_description',
            'footprint_area',
            'roof_count',
            'roof_and_structure',
            'facing_the_property',
            'street_view_facing',
            'amenity_distances_from_pin',
            'specific_structure',
            'name_building',
        ],
    },
    unresolved: {
        label: 'Unresolved',
        accuracy: 'not placed',
        may: ['non_location_checks'],
        must_not: [
            'satellite_structure_description',
            'footprint_area',
            'roof_count',
            'roof_and_structure',
            'facing_the_property',
            'street_view_facing',
            'amenity_distances_from_pin',
            'specific_structure',
            'name_building',
            'name_block',
            'distances_from_landmark',
        ],
    },
};

/** The standing footer. Printed at every tier, without exception. */
const STANDING_FOOTER =
    'Distances are to the pin we derived, not to a plot boundary anyone has shown us. We have not seen a title document and we do not check land registries. This is a remote check of an advert.';

const TIER_SUMMARY = {
    rooftop:
        'We have placed this on a specific building and we can describe that building.',
    street:
        'We have placed this on the right street segment. We cannot tell you which unit in a compound or terrace it is.',
    block:
        'We have placed this in a block, anchored to a landmark. We are not describing any particular structure.',
    district:
        'We can confirm the district and check everything that does not depend on an exact location. We have not placed the property within it.',
    unresolved:
        'We could not place this property on a map.',
};

function tierIndex(t) {
    const i = TIERS.indexOf(t);
    return i < 0 ? TIERS.length - 1 : i;
}

/** The weaker (later) of two tiers. Caps only ever lower. */
function weaker(a, b) {
    return TIERS[Math.max(tierIndex(a), tierIndex(b))];
}

function isRooftopProvenance(pinSource) {
    return ROOFTOP_PROVENANCE.includes(normalizePinSource(pinSource));
}

/**
 * Derive the tier.
 *
 * @param {object} input
 * @param {string} [input.geocodePrecision] from maps.geocodePrecision()
 * @param {string} [input.pinSource]        from pinProvenance
 * @param {boolean}[input.insideFootprint]  pin inside exactly one building
 * @param {number} [input.candidateCount]   buildings that fit the description
 * @param {number} [input.streetViewDistanceM]
 * @param {boolean}[input.landmarkResolved]
 * @param {string} [input.relationCapTier]  ceiling from relationGeometry
 * @param {boolean}[input.districtKnown]
 * @param {number} [input.regionRadiusM]
 * @returns {object}
 */
function derivePinPrecisionTier(input = {}) {
    const {
        geocodePrecision = null,
        pinSource = null,
        insideFootprint = false,
        candidateCount = null,
        streetViewDistanceM = null,
        landmarkResolved = false,
        relationCapTier = null,
        districtKnown = false,
        regionRadiusM = null,
        neighbourhoodPoi = false,
        decisiveCandidate = false,
    } = input;

    const reasons = [];
    let tier = 'unresolved';

    // ── Rooftop. Provenance gate first; nothing else can open this door. ────
    const rooftopOk = isRooftopProvenance(pinSource);
    if (insideFootprint && rooftopOk) {
        tier = 'rooftop';
        reasons.push(`pin sits inside a single building footprint with ${normalizePinSource(pinSource)} provenance`);
    } else if (insideFootprint && !rooftopOk) {
        // This is the case the whole module exists for.
        reasons.push(
            'pin falls inside a building footprint, but the coordinate came from text rather than an observation, so rooftop is refused',
        );
        tier = 'street';
    }

    // ── Street. Right segment, a pano close by, one candidate fronting it. ──
    if (tier !== 'rooftop') {
        const panoClose =
            Number.isFinite(Number(streetViewDistanceM)) &&
            Number(streetViewDistanceM) <= STREET_VIEW_FACING_M;
        const oneFronting = candidateCount === 1 || decisiveCandidate === true;
        const streetish = ['address', 'street'].includes(geocodePrecision) || insideFootprint;
        if (streetish && panoClose && oneFronting) {
            tier = 'street';
            reasons.push(
                `street-level geocode, nearest street imagery ${Math.round(Number(streetViewDistanceM))}m away, and a single candidate fronting the pin`,
            );
        } else if (tier !== 'street') {
            tier = 'unresolved';
        }
    }

    // ── Block. A landmark / neighbourhood POI resolved. Empty building stores
    // (GRID3/Overture not loaded) must not trap us at district: the named
    // place is still tighter than the district centroid.
    if (tier === 'unresolved' && landmarkResolved) {
        const buildingsUnknown = candidateCount == null || Number(candidateCount) === 0;
        const setOk = buildingsUnknown || (Number(candidateCount) >= 1 && Number(candidateCount) <= 40);
        const sizeLimit = neighbourhoodPoi ? 2000 : 800;
        const sizeOk = regionRadiusM == null || Number(regionRadiusM) <= sizeLimit;
        if (setOk && sizeOk) {
            tier = 'block';
            reasons.push(
                neighbourhoodPoi
                    ? 'named neighbourhood or zone resolved inside the district; we still cannot say which plot'
                    : buildingsUnknown
                      ? 'landmark resolved; independent building outlines were empty, so we stay at the landmark not the roof'
                      : `landmark resolved and the described area narrows to ${candidateCount} candidate buildings`,
            );
        }
    }

    // ── District. We know where the district is, but not where inside it. ───
    if (tier === 'unresolved' && districtKnown) {
        tier = 'district';
        reasons.push('district boundary known; nothing placed the property inside it');
    }

    // A geocode that only reached city/district level cannot, on its own, beat
    // district tier. It does NOT cap a landmark-derived answer: resolving
    // "opposite the filling station" against open geometry is independent of,
    // and better than, what the geocoder made of the address string. Capping
    // here would throw away the precision this pipeline exists to recover.
    if (!landmarkResolved && ['district', 'city'].includes(geocodePrecision)) {
        const capped = weaker(tier, 'district');
        if (capped !== tier) {
            reasons.push(`geocode only matched at ${geocodePrecision} level and no landmark resolved`);
            tier = capped;
        }
    }

    // ── Apply the relation-geometry ceiling. ────────────────────────────────
    if (relationCapTier) {
        const capped = weaker(tier, relationCapTier);
        if (capped !== tier) {
            reasons.push(`the relation word in the advert caps this at ${relationCapTier}`);
            tier = capped;
        }
    }

    const meta = TIER_META[tier];
    return {
        tier,
        label: meta.label,
        accuracy: meta.accuracy,
        summary: TIER_SUMMARY[tier],
        may: meta.may.slice(),
        must_not: meta.must_not.slice(),
        reasons,
        pin_source: normalizePinSource(pinSource),
        pin_strength: pinStrength(pinSource),
        rooftop_eligible: rooftopOk,
        candidate_count: candidateCount,
        footer: STANDING_FOOTER,
    };
}

function isNeighbourhoodPlace(place) {
    if (!place) return false;
    const types = []
        .concat(place.types || [])
        .concat(place.primary_type || place.primaryType || [])
        .map((t) => String(t || '').toLowerCase());
    if (types.some((t) => NEIGHBOURHOOD_PLACE_TYPES.has(t))) return true;
    const name = String(place.display_name || place.displayName || place.name || '');
    return /\b(zone|quarter|layout|extension)\b/i.test(name) && !/\bcadastral\b/i.test(name);
}

/** plot = this house; area = the named district / landmark; none = unplaced. */
function claimGrain(tierResult) {
    const t = (tierResult && tierResult.tier) || (typeof tierResult === 'string' ? tierResult : null);
    if (t === 'rooftop' || t === 'street') return 'plot';
    if (t === 'block' || t === 'district') return 'area';
    return 'none';
}

/** Is a given claim permitted at this tier? The report layer asks this. */
function mayClaim(tierResult, claimKey) {
    if (!tierResult) return false;
    if ((tierResult.must_not || []).includes(claimKey)) return false;
    if ((tierResult.may || []).includes(claimKey)) return true;
    const grain = claimGrain(tierResult);
    if (grain === 'area' && AREA_CLAIMS.includes(claimKey) && !PLOT_CLAIMS.includes(claimKey)) {
        return true;
    }
    return false;
}

/**
 * Caption for a street-view frame, honest about how far the camera was.
 *
 * A pano 300 m away captioned "Facing the property" is the single most
 * misleading thing the old report printed, so the distance decides the words
 * and beyond 150 m the frame is not shown at all.
 */
function streetViewCaption(distanceM, tierResult, originName) {
    const d = Number(distanceM);
    if (!Number.isFinite(d)) {
        return { show: false, caption: null, reason: 'no_distance' };
    }
    const grain = claimGrain(tierResult);
    const origin = originName ? String(originName).trim() : null;
    const canFace =
        grain === 'plot' &&
        d <= STREET_VIEW_FACING_M &&
        mayClaim(tierResult, 'street_view_facing');
    if (canFace) {
        return { show: true, caption: 'Facing the property', reason: 'pano_at_pin' };
    }
    const areaLimit = grain === 'plot' ? STREET_VIEW_EVIDENCE_M : STREET_VIEW_NEIGHBOURHOOD_M;
    if (d > areaLimit) {
        return {
            show: false,
            caption: null,
            reason: 'pano_too_far_to_be_evidence',
            note: `The nearest street imagery is about ${Math.round(d)}m away, which is too far to show you anything about this ${grain === 'plot' ? 'property' : 'area'}.`,
        };
    }
    const from = origin ? `${origin} pin` : 'area pin';
    return {
        show: true,
        caption: `Neighbourhood street imagery, about ${Math.round(d)}m from the ${from} — not facing this property`,
        reason: grain === 'plot' ? 'pano_beyond_facing_distance' : 'neighbourhood_street_imagery',
    };
}

/**
 * Amenity distances below street tier are meaningless from the pin, because
 * the pin is not the property. Re-express them from the anchoring landmark
 * where we have one, and suppress them entirely where we do not.
 */
function amenityDistancePolicy(tierResult, landmarkName) {
    if (mayClaim(tierResult, 'amenity_distances_from_pin')) {
        return { mode: 'from_pin', note: null };
    }
    const origin = landmarkName ? String(landmarkName).trim() : '';
    const areaOk =
        origin &&
        (mayClaim(tierResult, 'distances_from_landmark') ||
            mayClaim(tierResult, 'amenity_distances_from_area'));
    if (areaOk) {
        return {
            mode: 'from_area',
            landmark: origin,
            note: `Distances below are measured from the ${origin} centroid — not from this property’s gate. We have not placed the plot.`,
        };
    }
    if (claimGrain(tierResult) === 'none') {
        return {
            mode: 'suppressed',
            note: 'We have not placed this property on a map, so we are not printing distances to a school or hospital.',
        };
    }
    return {
        mode: 'suppressed',
        note: 'We have not placed this property precisely enough for distances to a school or hospital to mean anything, so we are not printing them.',
    };
}

/** One-line location sentence for the buyer, matched to the tier. */
function locationWording(tierResult, ctx = {}) {
    const { districtName, landmarkName, candidateCount, relation, radiusM } = ctx;
    const where = districtName ? `${districtName}` : 'the area given';
    switch (tierResult && tierResult.tier) {
        case 'rooftop':
            return `We have this on one building in ${where}, to about 15 m.`;
        case 'street':
            return `We have this on the right street in ${where}, to about 40 m. We cannot tell you which unit in a compound or terrace it is.`;
        case 'block': {
            const anchor = landmarkName
                ? ` anchored to ${landmarkName}${relation ? ` (the advert says ${relation})` : ''}`
                : '';
            const spread = radiusM ? ` The area it could be in is about ${radiusM} m across.` : '';
            const count =
                candidateCount != null && candidateCount > 1
                    ? ` ${candidateCount} buildings there fit the description, and we are not telling you which one.`
                    : '';
            return `We have this to a block in ${where}${anchor}, to about 150 m.${spread}${count}`;
        }
        case 'district':
            return `We can confirm ${where} as a place and check everything that does not depend on the exact plot, but we have not placed this property inside it.`;
        default:
            return 'We could not place this property on a map. Send us a shared location pin from the gate, or a photo of the gate, and we will place it.';
    }
}

/** What to ask the buyer for when we are stuck. */
function unresolvedAsk() {
    return 'Share a WhatsApp location pin taken at the gate, or a photo of the gate with the street visible, and we will place this properly.';
}

module.exports = {
    TIERS,
    TIER_META,
    TIER_SUMMARY,
    ROOFTOP_PROVENANCE,
    STREET_VIEW_FACING_M,
    STREET_VIEW_EVIDENCE_M,
    STREET_VIEW_NEIGHBOURHOOD_M,
    NEIGHBOURHOOD_PLACE_TYPES,
    AREA_CLAIMS,
    PLOT_CLAIMS,
    STANDING_FOOTER,
    tierIndex,
    weaker,
    isRooftopProvenance,
    derivePinPrecisionTier,
    mayClaim,
    claimGrain,
    isNeighbourhoodPlace,
    streetViewCaption,
    amenityDistancePolicy,
    locationWording,
    unresolvedAsk,
};
