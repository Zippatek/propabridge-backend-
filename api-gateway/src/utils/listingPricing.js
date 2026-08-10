/**
 * Listing price display helpers.
 *
 * pricing_unit values (stored in properties.details.pricing_unit):
 *   total     ? fixed total price ? "?X"
 *   per_sqm   ? rate per square metre ? "?X per sqm"
 *   per_year  ? annual rent ? "?X/year"
 *   starts_at ? non-fixed / from price (distinct from per_sqm) ? "Start at ?X"
 *
 * price_label is the public string shown on the website / AI.
 */

const { normalizeListingType } = require('./normalizeListingType');

const NAIRA = '\u20A6';

function formatNairaAmount(price) {
    if (price == null || price === '') return null;
    let n;
    if (typeof price === 'number') {
        n = price;
    } else {
        const match = String(price).match(/(?:\u20A6|NGN\s*)?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/i);
        if (!match) return null;
        n = parseFloat(match[1].replace(/,/g, ''));
    }
    if (!Number.isFinite(n) || n <= 0) return null;
    return `${NAIRA}${n.toLocaleString('en-NG', { maximumFractionDigits: 0 })}`;
}

/** Normalize pricing_unit; unknown values fall back to total. */
function normalizePricingUnit(unit) {
    const u = String(unit || 'total').trim().toLowerCase();
    if (u === 'per_sqm' || u === 'per_year' || u === 'starts_at' || u === 'total') return u;
    if (u === 'start_at' || u === 'starting_from' || u === 'from') return 'starts_at';
    return 'total';
}

/** Public-site label stored in properties.details.price_label */
function buildListingPriceLabel(price, unit, listingType) {
    const formatted = formatNairaAmount(price);
    if (!formatted) return null;
    const u = normalizePricingUnit(unit);
    if (u === 'starts_at') return `Start at ${formatted}`;
    if (u === 'per_sqm') return `${formatted} per sqm`;
    if (u === 'per_year' || (u === 'total' && listingType === 'rent')) return `${formatted}/year`;
    return formatted;
}

/**
 * Build a JSONB patch for details from a request body.
 * Returns null when nothing pricing-related was sent.
 */
function pricingDetailsPatch(body) {
    if (!body || typeof body !== 'object') return null;
    if (
        body.price === undefined
        && body.asking_price_ngn === undefined
        && body.pricing_unit === undefined
        && body.price_label === undefined
    ) {
        return null;
    }
    const listingType = body.listing_type !== undefined
        ? normalizeListingType(body.listing_type)
        : (body.type !== undefined ? normalizeListingType(body.type) : undefined);
    const unit = body.pricing_unit !== undefined
        ? normalizePricingUnit(body.pricing_unit)
        : 'total';
    const amount = body.price !== undefined && body.price !== null && body.price !== ''
        ? body.price
        : body.asking_price_ngn;
    let label = body.price_label;
    if ((label === undefined || label === null || label === '') && amount != null && amount !== '') {
        label = buildListingPriceLabel(amount, unit, listingType);
    }
    const patch = {};
    if (label) patch.price_label = label;
    if (body.pricing_unit !== undefined) patch.pricing_unit = unit;
    return Object.keys(patch).length ? patch : null;
}

async function syncPricingDetails(clientOrPool, propertyId, body) {
    const patch = pricingDetailsPatch(body);
    if (!patch) return null;
    await clientOrPool.query(
        `UPDATE properties
         SET details = COALESCE(details, '{}'::jsonb) || $1::jsonb, updated_at = NOW()
         WHERE id::text = $2`,
        [JSON.stringify(patch), String(propertyId)],
    );
    return patch;
}

module.exports = {
    formatNairaAmount,
    normalizePricingUnit,
    buildListingPriceLabel,
    pricingDetailsPatch,
    syncPricingDetails,
};
