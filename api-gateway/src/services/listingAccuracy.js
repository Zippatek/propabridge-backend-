/**
 * Shared listing-submit / Verification OS accuracy path.
 *
 * L1 paid orders already run landmark tiers, Places Text Search, Street View
 * metadata gates, catalogue-first rent/year and pHash inside
 * verification-orders.runChecks. VOS listing submit used to stamp capture GPS
 * only. This module is the shared half: the same functions, not a copy, so a
 * property that enters through the agency portal or authenticated capture is
 * gated the same way as an L1 order.
 *
 * Never moves a capture_gps / field_gps / ops_verified / manual pin. We do
 * not claim AGIS or a title-registry API.
 */

'use strict';

const { isUsableCoordinate, stampPinPrecisionTier, stampPropertyPin } = require('./pinProvenance');
const { mayClaim, amenityDistancePolicy } = require('./landmark/pinPrecisionTier');
const { createGeoBudget, nearbyCandidates, shouldBuyStreetImagery } = require('./perOrderGeoPath');
const { buildListingPriceLabel } = require('../utils/listingPricing');
const { normalizeListingType } = require('../utils/normalizeListingType');

/**
 * What a coordinate on our own record honestly supports. Only a pin someone
 * physically stood on earns 'rooftop'; everything else is looser.
 */
function cataloguePinPrecision(cat) {
    const src = String((cat && cat.pin_source) || '').trim().toLowerCase();
    if (src === 'capture_gps' || src === 'field_gps') return 'rooftop';
    if (src === 'manual' || src === 'ops_verified') return 'street';
    if (src === 'geocode') return 'district';
    return 'block';
}

/**
 * Satellite, footprint and amenity-from-pin work is only honest when the pin
 * is tighter than a district centroid — unless the coordinate came from
 * someone standing there.
 */
function shouldRunPinDependentImagery({ havePin, pinSource, geocodePrecision }) {
    if (!havePin) return false;
    const src = String(pinSource || '').toLowerCase();
    if (['capture_gps', 'field_gps', 'ops_verified', 'manual', 'shared_location'].includes(src)) return true;
    if (['rooftop', 'address', 'street', 'block'].includes(String(geocodePrecision || ''))) return true;
    if (['district', 'city'].includes(String(geocodePrecision || ''))) return false;
    return true;
}

/** Satellite, Street View, Nearby, footprints as AREA context — any usable pin. */
function shouldRunAreaContextImagery({ havePin }) {
    return Boolean(havePin);
}

function advertTextFromRows(property, verification) {
    return [
        verification && verification.address_line,
        verification && verification.city,
        verification && verification.lga_or_area_council,
        verification && verification.estate_name,
        property && property.address_line,
        property && property.address,
        property && property.neighborhood,
        property && property.neighbourhood,
        property && property.city,
        property && property.title,
        property && property.description,
        property && property.estate_name,
    ]
        .filter(Boolean)
        .join(', ')
        .slice(0, 4000);
}

async function loadListingAndVerification(db, { listingId, verificationId } = {}) {
    let verification = null;
    if (verificationId) {
        const { rows } = await db.query(`SELECT * FROM listing_verifications WHERE id = $1`, [verificationId]);
        verification = rows[0] || null;
        if (verification && !listingId) listingId = verification.listing_id;
    }
    if (!listingId) return { property: null, verification };
    const { rows } = await db.query(
        `SELECT *
           FROM properties
          WHERE id::text = $1 OR property_id = $1
          LIMIT 1`,
        [String(listingId)],
    );
    return { property: rows[0] || null, verification, listingId: rows[0] ? rows[0].id : listingId };
}

/**
 * Catalogue-first rent/year: Nigerian residential rent is quoted per year
 * unless the record already says month / sqm / starts-at.
 */
async function ensureCatalogueRentYear(db, property) {
    if (!property || !property.id) return { patched: false, price_period: null };
    const listingType = normalizeListingType(property.listing_type);
    if (listingType !== 'rent') {
        return { patched: false, price_period: listingType === 'sale' ? 'total' : null };
    }
    const details = property.details && typeof property.details === 'object' ? property.details : {};
    const unit = String(details.pricing_unit || '').trim().toLowerCase();
    if (unit === 'per_year') return { patched: false, price_period: 'year' };
    if (unit === 'per_month' || /month/.test(unit)) return { patched: false, price_period: 'month' };
    if (unit === 'per_sqm' || unit === 'starts_at') return { patched: false, price_period: unit };
    const patch = {
        pricing_unit: 'per_year',
        price_label: buildListingPriceLabel(property.price, 'per_year', 'rent') || details.price_label || null,
    };
    await db.query(
        `UPDATE properties
            SET details = COALESCE(details, '{}'::jsonb) || $2::jsonb,
                updated_at = NOW()
          WHERE id = $1`,
        [property.id, JSON.stringify(patch)],
    );
    property.details = { ...details, ...patch };
    return { patched: true, price_period: 'year' };
}

async function persistLocationAccuracy(db, verificationId, payload) {
    if (!verificationId || !payload) return;
    try {
        await db.query(
            `UPDATE listing_verifications
                SET location_accuracy = $2::jsonb,
                    location_accuracy_at = NOW(),
                    updated_at = NOW()
              WHERE id = $1`,
            [verificationId, JSON.stringify(payload)],
        );
    } catch (e) {
        if (!/location_accuracy/i.test(String(e.message || ''))) {
            console.warn('[listingAccuracy] persist skipped:', e.message);
        }
    }
}

/**
 * Run the shared accuracy pipeline against a catalogue listing.
 * Safe to call after COMMIT (network + Places). Never throws.
 */
async function applyListingAccuracy(db, { listingId, verificationId } = {}) {
    const out = {
        status: 'not_run',
        pin_source: null,
        geocode_precision: null,
        have_pin: false,
        run_pin_imagery: false,
        run_area_imagery: false,
        catalogue_pin_precision: null,
        price_period: null,
        rent_year_patched: false,
        tier: null,
        landmark: null,
        amenity_policy: null,
        photo_provenance: null,
        amenities: null,
        pin_stamped: false,
    };
    try {
        const loaded = await loadListingAndVerification(db, { listingId, verificationId });
        const property = loaded.property;
        const verification = loaded.verification;
        if (!property) {
            out.status = 'no_listing';
            return out;
        }

        const rent = await ensureCatalogueRentYear(db, property);
        out.rent_year_patched = rent.patched;
        out.price_period = rent.price_period;

        const pinSource = property.pin_source || null;
        out.pin_source = pinSource;
        out.have_pin = isUsableCoordinate(property.latitude, property.longitude);
        out.catalogue_pin_precision = cataloguePinPrecision(property);
        out.geocode_precision = out.catalogue_pin_precision;
        out.run_pin_imagery = shouldRunPinDependentImagery({
            havePin: out.have_pin,
            pinSource,
            geocodePrecision: out.geocode_precision,
        });
        out.run_area_imagery = shouldRunAreaContextImagery({ havePin: out.have_pin });

        const geoBudget = createGeoBudget();
        const { resolveLandmarkPin } = require('./landmark');
        const resolved = await resolveLandmarkPin(
            {
                text: advertTextFromRows(property, verification),
                db,
                pinSource,
                geocodePrecision: out.geocode_precision,
            },
            { candidateLimit: 400, budget: geoBudget },
        );

        out.tier = resolved.tier || null;
        out.landmark = {
            status: 'complete',
            district: resolved.district ? resolved.district.name : null,
            district_source: resolved.district ? resolved.district.source : null,
            anchor_name: resolved.anchor_landmark ? resolved.anchor_landmark.name : null,
            anchor_place_id: resolved.anchor_landmark ? resolved.anchor_landmark.place_id : null,
            anchor_relation: resolved.anchor_landmark ? resolved.anchor_landmark.relation : null,
            wording: resolved.wording,
            stopped_at: resolved.stopped_at,
            attributions: resolved.attributions,
            coverage_caveat: resolved.coverage_caveat,
            candidate_count: resolved.ranking ? resolved.ranking.count : null,
        };
        const amenityOrigin =
            (resolved.anchor_landmark && resolved.anchor_landmark.name) ||
            (resolved.district && resolved.district.name) ||
            null;
        out.amenity_policy = resolved.amenity_policy
            || amenityDistancePolicy(resolved.tier, amenityOrigin);

        if (resolved.tier && resolved.tier.tier) {
            await stampPinPrecisionTier(db, property.id, resolved.tier).catch(() => {});
        }

        // Open-data derived pin may fill a missing/weak geocode. It cannot
        // replace capture GPS — stampPropertyPin ranks capture_gps higher.
        if (resolved.pin && resolved.pin.open_data) {
            const stamped = await stampPropertyPin(db, property.id, {
                lat: resolved.pin.lat,
                lng: resolved.pin.lng,
                source: 'open_data',
                accuracyM: resolved.pin.accuracy_m || null,
            }).catch((e) => ({ written: false, reason: e.message }));
            out.pin_stamped = Boolean(stamped && stamped.written);
            out.pin_stamp_reason = stamped && stamped.reason;
        }

        if (out.run_area_imagery && out.have_pin && out.amenity_policy && out.amenity_policy.mode !== 'suppressed') {
            const nearby = await nearbyCandidates(property.latitude, property.longitude, geoBudget, {
                radiusM: 1500,
                maxResults: 20,
            });
            out.amenities = {
                status: nearby.status,
                count: Array.isArray(nearby.places) ? nearby.places.length : 0,
                mode: out.amenity_policy.mode,
                note: out.amenity_policy.note || null,
            };
        } else {
            out.amenities = {
                status: 'not_run',
                note: out.run_area_imagery ? 'amenity_distances_gated' : 'pin_too_coarse',
                mode: out.amenity_policy ? out.amenity_policy.mode : 'suppress',
            };
        }

        const { rows: mediaRows } = await db.query(
            `SELECT url FROM property_media
              WHERE property_id::text = $1
              ORDER BY position ASC NULLS LAST
              LIMIT 6`,
            [String(property.id)],
        );
        const photoUrls = (mediaRows || []).map((r) => r.url).filter(Boolean);
        if (photoUrls.length) {
            const { analyzeAdvertPhotoProvenance } = require('./advertPhotoProvenance');
            out.photo_provenance = await analyzeAdvertPhotoProvenance({
                db,
                photoUrls,
                ownCatalogue: true,
                listingId: String(property.id),
            });
        }

        out.status = 'complete';
        out.geo_budget = geoBudget.summary ? geoBudget.summary() : null;
        out.may_claim_satellite = mayClaim(out.tier, 'satellite_structure_description');
        out.may_claim_street_view_facing = mayClaim(out.tier, 'street_view_facing');
        out.may_claim_amenity_from_pin = mayClaim(out.tier, 'amenity_distances_from_pin');

        const persistId = verification && verification.id;
        if (persistId) {
            await persistLocationAccuracy(db, persistId, {
                status: out.status,
                pin_source: out.pin_source,
                catalogue_pin_precision: out.catalogue_pin_precision,
                price_period: out.price_period,
                rent_year_patched: out.rent_year_patched,
                run_pin_imagery: out.run_pin_imagery,
                tier: out.tier,
                landmark: out.landmark,
                amenity_policy: out.amenity_policy,
                amenities: out.amenities,
                photo_provenance: out.photo_provenance
                    ? { status: out.photo_provenance.status, text: out.photo_provenance.text }
                    : null,
                pin_stamped: out.pin_stamped,
                may_claim_satellite: out.may_claim_satellite,
                may_claim_street_view_facing: out.may_claim_street_view_facing,
            });
        }
        return out;
    } catch (e) {
        console.warn('[listingAccuracy] failed (non-fatal):', e.message);
        out.status = 'error';
        out.note = e.message;
        return out;
    }
}

async function runListingAccuracy(db, opts) {
    return applyListingAccuracy(db, opts || {});
}

function queueListingAccuracy(db, opts) {
    setImmediate(() => {
        applyListingAccuracy(db, opts).catch((e) => {
            console.warn('[listingAccuracy] background run failed:', e.message);
        });
    });
}

module.exports = {
    cataloguePinPrecision,
    shouldRunPinDependentImagery,
    shouldRunAreaContextImagery,
    shouldBuyStreetImagery,
    ensureCatalogueRentYear,
    applyListingAccuracy,
    runListingAccuracy,
    queueListingAccuracy,
    advertTextFromRows,
};
