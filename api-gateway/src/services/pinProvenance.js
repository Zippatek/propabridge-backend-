/**
 * Pin provenance — one place that decides whether a new coordinate is allowed to
 * replace the one already on a property, and what we are entitled to say about
 * where the coordinate came from.
 *
 * Rules:
 *   • A stronger source may replace a weaker one.
 *   • An equal-or-weaker source never touches an existing coordinate. In
 *     particular a fresh geocode never overwrites anything, because an
 *     address-derived pin is the weakest thing we have.
 *   • 'manual' outranks everything. Once ops has placed or corrected a pin, no
 *     automated path moves it.
 *   • A coordinate that predates the pin_source column is 'unknown', ranked
 *     level with a geocode so automation cannot quietly reshuffle it.
 *
 * Absence of a strong source is a ceiling on what we may claim, never an
 * accusation against the seller.
 */

'use strict';

const PIN_SOURCES = [
    'capture_gps',
    'field_gps',
    'manual',
    'ops_verified',
    'shared_location',
    'open_data',
    'geocode',
    'import',
    'unknown',
];

const PIN_SOURCE_STRENGTH = {
    manual: 5,
    capture_gps: 4,
    field_gps: 4,
    ops_verified: 3,
    // A pin the seller or buyer shared on WhatsApp. Cooperative and far better
    // than a geocode, so it lifts the precision tier — but WhatsApp does not
    // tell us whether the sender stood there or dragged the marker across
    // town, so it is NOT rooftop-eligible. See ROOFTOP_PROVENANCE.
    shared_location: 3,
    // A footprint centroid from Overture / OSM / Open Buildings. Still derived
    // rather than observed, so it stays below anything a human or a device
    // established — but it outranks a geocode of an address string, and unlike
    // a Google coordinate it is ours to keep indefinitely.
    open_data: 2,
    geocode: 1,
    import: 1,
    unknown: 1,
};

// Nigeria bounding box. A geocode that lands outside it is a bug, not a pin.
const NG_BOUNDS = { minLat: 4, maxLat: 14, minLng: 2.5, maxLng: 15 };

function normalizePinSource(source) {
    const s = String(source || '').trim().toLowerCase();
    return PIN_SOURCES.includes(s) ? s : 'unknown';
}

function pinStrength(source) {
    return PIN_SOURCE_STRENGTH[normalizePinSource(source)] ?? 0;
}

/** A coordinate we are willing to store: finite, non-null-island, inside Nigeria. */
function isUsableCoordinate(lat, lng) {
    const a = Number(lat);
    const b = Number(lng);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    if (a === 0 && b === 0) return false;
    return (
        a >= NG_BOUNDS.minLat &&
        a <= NG_BOUNDS.maxLat &&
        b >= NG_BOUNDS.minLng &&
        b <= NG_BOUNDS.maxLng
    );
}

/**
 * Should `incomingSource` be allowed to write over what is already there?
 *
 * No existing coordinate → always yes. Otherwise strictly stronger only, so a
 * re-geocode can never quietly move a pin that ops or a capture established.
 *
 * `allowEqual` exists for the one legitimate same-strength case: a NEW physical
 * observation of the same kind (a second capture session, a Looker re-attending).
 * That is a fresher reading of the same quality, not automation churn, so the
 * caller has to opt in explicitly rather than it being the default.
 */
function mayReplacePin({ existingLat, existingLng, existingSource, incomingSource, allowEqual = false }) {
    const hasExisting = existingLat != null && existingLng != null;
    if (!hasExisting) return true;
    const incoming = pinStrength(incomingSource);
    const existing = pinStrength(existingSource);
    if (allowEqual && incoming === existing) {
        // Never let allowEqual become a back door for the weakest sources.
        return incoming >= PIN_SOURCE_STRENGTH.ops_verified;
    }
    return incoming > existing;
}

/**
 * Write lat/lng + provenance onto a property, honouring mayReplacePin.
 *
 * @param {{query: Function}} db pool or client
 * @param {string} propertyId properties.id (text-compared)
 * @param {{lat:number,lng:number,source:string,accuracyM?:number|null,observedAt?:string|Date|null,allowEqual?:boolean}} pin
 * @returns {Promise<{written:boolean,reason?:string,source?:string}>}
 */
async function stampPropertyPin(db, propertyId, pin) {
    const source = normalizePinSource(pin && pin.source);
    if (!isUsableCoordinate(pin && pin.lat, pin && pin.lng)) {
        return { written: false, reason: 'coordinate_not_usable' };
    }

    const { rows } = await db.query(
        `SELECT latitude, longitude, pin_source
           FROM properties
          WHERE id::text = $1 AND deleted_at IS NULL
          LIMIT 1`,
        [String(propertyId)],
    );
    const current = rows[0];
    if (!current) return { written: false, reason: 'property_not_found' };

    if (
        !mayReplacePin({
            existingLat: current.latitude,
            existingLng: current.longitude,
            existingSource: current.pin_source,
            incomingSource: source,
            allowEqual: pin.allowEqual === true,
        })
    ) {
        return {
            written: false,
            reason: 'existing_pin_stronger_or_equal',
            source: normalizePinSource(current.pin_source),
        };
    }

    const observedAt = pin.observedAt ? new Date(pin.observedAt) : new Date();
    const tier = normalizePinPrecisionTier(pin && pin.tier);
    const { rowCount } = await db.query(
        `UPDATE properties
            SET latitude            = $2,
                longitude           = $3,
                pin_source          = $4,
                pin_accuracy_m      = $5,
                pin_observed_at     = $6,
                pin_precision_tier  = COALESCE($7, pin_precision_tier),
                updated_at          = NOW()
          WHERE id::text = $1 AND deleted_at IS NULL`,
        [
            String(propertyId),
            Number(pin.lat),
            Number(pin.lng),
            source,
            pin.accuracyM != null && Number.isFinite(Number(pin.accuracyM))
                ? Number(pin.accuracyM)
                : null,
            Number.isNaN(observedAt.getTime()) ? new Date() : observedAt,
            tier,
        ],
    );
    return { written: (rowCount || 0) > 0, source, tier: tier || null };
}

const PIN_PRECISION_TIERS = ['rooftop', 'street', 'block', 'district', 'unresolved'];

function normalizePinPrecisionTier(tier) {
    const t = String(tier || '').trim().toLowerCase();
    return PIN_PRECISION_TIERS.includes(t) ? t : null;
}

/**
 * Persist how tight the pin is, without moving the coordinate.
 * Absence of a tier is not an accusation — we simply do not write one.
 */
async function stampPinPrecisionTier(db, propertyId, tier) {
    const t = normalizePinPrecisionTier(tier && (tier.tier || tier));
    if (!t || !propertyId) return { written: false, reason: 'no_tier' };
    const { rowCount } = await db.query(
        `UPDATE properties
            SET pin_precision_tier = $2,
                updated_at = NOW()
          WHERE id::text = $1 AND deleted_at IS NULL`,
        [String(propertyId), t],
    );
    return { written: (rowCount || 0) > 0, tier: t };
}

module.exports = {
    PIN_SOURCES,
    PIN_SOURCE_STRENGTH,
    PIN_PRECISION_TIERS,
    NG_BOUNDS,
    normalizePinSource,
    normalizePinPrecisionTier,
    pinStrength,
    isUsableCoordinate,
    mayReplacePin,
    stampPropertyPin,
    stampPinPrecisionTier,
};
