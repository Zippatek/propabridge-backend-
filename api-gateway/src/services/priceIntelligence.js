/**
 * Soft price-reasonableness signal for Verification OS.
 *
 * OWNERSHIP NOTE (Aug 2026): a sibling eng track owns world-class
 * suggest-price / comps reimplementation. This file may be rewritten —
 * keep city normalisation via `normalizeLocation.normalizeCity` only.
 * Do not add half-baked "request price change" UX here.
 *
 * Finding codes:
 *   PRICE_ABOVE_MARKET       asking > 1.5× Q3 of comps
 *   PRICE_BELOW_MARKET       asking < 0.5× Q1 of comps
 *   PRICE_INSUFFICIENT_COMPS too few peers — needs human review
 *
 * Tunable via env:
 *   PRICE_COMPS_MIN_SAMPLE (default 5)
 *   PRICE_HIGH_MULT (default 1.5)
 *   PRICE_LOW_MULT (default 0.5)
 */

'use strict';

const { normalizePropertyType } = require('../utils/normalizePropertyType');
const { normalizeListingType } = require('../utils/normalizeListingType');
// Shared city helper — prefer normalizeCity; price agent may replace the rest.
const { normalizeCity: cityForComps } = require('./normalizeLocation');

const MIN_SAMPLE = Math.max(3, Number(process.env.PRICE_COMPS_MIN_SAMPLE) || 5);
const HIGH_MULT = Number(process.env.PRICE_HIGH_MULT) || 1.5;
const LOW_MULT = Number(process.env.PRICE_LOW_MULT) || 0.5;

const PRICE_FINDING_CODES = new Set([
    'PRICE_ABOVE_MARKET',
    'PRICE_BELOW_MARKET',
    'PRICE_INSUFFICIENT_COMPS',
    'price_per_sqm_outlier', // legacy — cleared on recheck once PRICE_* runs
]);

function isPriceFindingCode(code) {
    return PRICE_FINDING_CODES.has(String(code || ''));
}

function parsePriceNg(price) {
    if (price == null) return null;
    let n;
    if (typeof price === 'number') {
        n = price;
    } else {
        const match = String(price).match(/(?:₦|NGN\s*)?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/i);
        if (!match) return null;
        n = Number(match[1].replace(/,/g, ''));
    }
    return Number.isFinite(n) && n > 0 ? n : null;
}

function parseIntMaybe(v) {
    if (v == null || v === '') return null;
    const n = parseInt(String(v), 10);
    return Number.isFinite(n) ? n : null;
}

/** Map verification intent → properties listing_type bucket. */
function intentToListingType(intent) {
    const k = String(intent || '').trim().toLowerCase().replace(/\s+/g, '_');
    if (k === 'for_rent' || k === 'rent' || k === 'lease' || k === 'shortlet') return 'rent';
    return 'sale';
}

function formatNairaCompact(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '—';
    if (v >= 1_000_000_000) return `₦${(v / 1_000_000_000).toFixed(v % 1_000_000_000 === 0 ? 0 : 1)}B`;
    if (v >= 1_000_000) return `₦${(v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1)}M`;
    if (v >= 1_000) return `₦${Math.round(v / 1_000)}k`;
    return `₦${Math.round(v).toLocaleString('en-NG')}`;
}

function formatNairaRange(lo, hi, periodLabel) {
    const a = formatNairaCompact(lo);
    const b = formatNairaCompact(hi);
    const suffix = periodLabel ? `/${periodLabel}` : '';
    return `${a}–${b}${suffix}`;
}

function percentile(sorted, p) {
    if (!sorted.length) return null;
    if (sorted.length === 1) return sorted[0];
    const idx = (sorted.length - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    const w = idx - lo;
    return sorted[lo] * (1 - w) + sorted[hi] * w;
}

function summarizePrices(prices) {
    const sorted = [...prices].filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
    if (!sorted.length) {
        return { sample_size: 0, median: null, q1: null, q3: null, min: null, max: null };
    }
    return {
        sample_size: sorted.length,
        median: percentile(sorted, 0.5),
        q1: percentile(sorted, 0.25),
        q3: percentile(sorted, 0.75),
        min: sorted[0],
        max: sorted[sorted.length - 1],
    };
}

/**
 * Fetch peer asking prices from live `properties` inventory.
 * Widens match gradually so thin markets (Kaduna / Minna) still get a signal.
 */
async function fetchComps(client, {
    city,
    neighborhood,
    propertyType,
    bedrooms,
    listingType,
    excludeListingIds = [],
    limit = 80,
}) {
    const cityNorm = cityForComps(city, null) || String(city || '').trim();
    if (!cityNorm || !propertyType || !listingType) {
        return { prices: [], scope: null, sample_size: 0 };
    }

    const exclude = (excludeListingIds || []).map(String).filter(Boolean);
    const beds = bedrooms != null ? Number(bedrooms) : null;
    const area = neighborhood ? String(neighborhood).trim() : '';

    // SQL: parse VARCHAR prices; treat sale/rent via listing_type OR intent.
    const baseSql = `
      SELECT
        p.id::text AS id,
        NULLIF(
          regexp_replace(
            regexp_replace(COALESCE(p.price::text, ''), '[^0-9.]', '', 'g'),
            '\\.(?=.*\\.)', '', 'g'
          ),
          ''
        )::numeric AS price_ngn,
        COALESCE(NULLIF(TRIM(p.neighborhood), ''), NULLIF(TRIM(p.neighbourhood), ''), NULLIF(TRIM(p.location), '')) AS area_name,
        NULLIF(regexp_replace(COALESCE(p.bedrooms::text, ''), '[^0-9]', '', 'g'), '')::int AS beds
      FROM properties p
      WHERE p.deleted_at IS NULL
        AND COALESCE(p.status, '') NOT IN ('deleted', 'archived', 'withdrawn')
        AND (
          LOWER(TRIM(COALESCE(p.city, ''))) = LOWER(TRIM($1))
          OR LOWER(TRIM(COALESCE(p.city, ''))) LIKE '%,' || LOWER(TRIM($1))
          OR LOWER(TRIM(COALESCE(p.city, ''))) LIKE '% ' || LOWER(TRIM($1))
        )
        AND (
          LOWER(TRIM(COALESCE(p.property_type, ''))) = LOWER(TRIM($2))
          OR LOWER(REPLACE(TRIM(COALESCE(p.property_type, '')), ' ', '_')) = LOWER(REPLACE(TRIM($2), ' ', '_'))
        )
        AND (
          CASE
            WHEN LOWER(TRIM(COALESCE(p.listing_type, ''))) IN ('rent', 'for_rent', 'lease', 'shortlet') THEN 'rent'
            WHEN LOWER(TRIM(COALESCE(p.intent, ''))) IN ('for_rent', 'rent', 'lease') THEN 'rent'
            WHEN LOWER(TRIM(COALESCE(p.listing_type, ''))) IN ('sale', 'for_sale', 'sell') THEN 'sale'
            WHEN LOWER(TRIM(COALESCE(p.intent, ''))) IN ('for_sale', 'sale', 'sell', 'off_plan') THEN 'sale'
            ELSE NULL
          END
        ) = $3
        AND p.price IS NOT NULL
        AND TRIM(p.price::text) <> ''
        AND TRIM(p.price::text) !~* '^(0|n/?a|null|tbd)$'
        AND ($4::text[] IS NULL OR cardinality($4::text[]) = 0 OR (
          p.id::text <> ALL($4::text[])
          AND (p.property_id IS NULL OR p.property_id <> ALL($4::text[]))
        ))
    `;

    const attempts = [];
    if (area && beds != null && Number.isFinite(beds)) {
        attempts.push({
            scope: 'city_area_type_beds',
            sql: `${baseSql}
              AND (
                LOWER(COALESCE(p.neighborhood, '')) = LOWER($5)
                OR LOWER(COALESCE(p.neighbourhood, '')) = LOWER($5)
                OR LOWER(COALESCE(p.location, '')) LIKE '%' || LOWER($5) || '%'
              )
              AND NULLIF(regexp_replace(COALESCE(p.bedrooms::text, ''), '[^0-9]', '', 'g'), '')::int = $6
              ORDER BY p.updated_at DESC NULLS LAST, p.created_at DESC
              LIMIT $7`,
            params: [cityNorm, propertyType, listingType, exclude, area, beds, limit],
        });
    }
    if (area) {
        attempts.push({
            scope: 'city_area_type',
            sql: `${baseSql}
              AND (
                LOWER(COALESCE(p.neighborhood, '')) = LOWER($5)
                OR LOWER(COALESCE(p.neighbourhood, '')) = LOWER($5)
                OR LOWER(COALESCE(p.location, '')) LIKE '%' || LOWER($5) || '%'
              )
              ORDER BY p.updated_at DESC NULLS LAST, p.created_at DESC
              LIMIT $6`,
            params: [cityNorm, propertyType, listingType, exclude, area, limit],
        });
    }
    if (beds != null && Number.isFinite(beds)) {
        attempts.push({
            scope: 'city_type_beds',
            sql: `${baseSql}
              AND NULLIF(regexp_replace(COALESCE(p.bedrooms::text, ''), '[^0-9]', '', 'g'), '')::int = $5
              ORDER BY p.updated_at DESC NULLS LAST, p.created_at DESC
              LIMIT $6`,
            params: [cityNorm, propertyType, listingType, exclude, beds, limit],
        });
    }
    attempts.push({
        scope: 'city_type',
        sql: `${baseSql}
          ORDER BY p.updated_at DESC NULLS LAST, p.created_at DESC
          LIMIT $5`,
        params: [cityNorm, propertyType, listingType, exclude, limit],
    });

    for (const attempt of attempts) {
        try {
            const { rows } = await client.query(attempt.sql, attempt.params);
            const prices = rows
                .map((r) => Number(r.price_ngn))
                .filter((n) => Number.isFinite(n) && n > 0);
            if (prices.length >= MIN_SAMPLE) {
                return { prices, scope: attempt.scope, sample_size: prices.length };
            }
            // Keep best-so-far if last attempt
            if (attempt === attempts[attempts.length - 1] && prices.length > 0) {
                return { prices, scope: attempt.scope, sample_size: prices.length };
            }
        } catch (err) {
            console.warn(`[priceIntelligence] comps query (${attempt.scope}) failed:`, err.message);
        }
    }

    return { prices: [], scope: null, sample_size: 0 };
}

/**
 * Core evaluator — returns a finding object or null (within market band).
 *
 * @param {object} client pg client
 * @param {object} input
 */
async function evaluateAskingPrice(client, input = {}) {
    const asking = parsePriceNg(input.asking_price_ngn ?? input.price);
    const city = cityForComps(input.city, input.address_line || input.address) || String(input.city || '').trim();
    const propertyType = normalizePropertyType(input.property_type) || String(input.property_type || '').trim();
    const bedrooms = parseIntMaybe(input.bedrooms);
    const neighborhood =
        String(input.neighborhood || input.neighbourhood || input.location || '').trim() || null;
    const listingType =
        normalizeListingType(input.listing_type) ||
        intentToListingType(input.intent) ||
        'sale';
    const periodLabel = listingType === 'rent' ? 'yr' : null;

    if (!asking || !city || !propertyType) {
        return null;
    }

    const exclude = [];
    if (input.listing_id) exclude.push(String(input.listing_id));
    if (input.property_id) exclude.push(String(input.property_id));
    if (Array.isArray(input.excludeListingIds)) exclude.push(...input.excludeListingIds);

    const comps = await fetchComps(client, {
        city,
        neighborhood,
        propertyType,
        bedrooms,
        listingType,
        excludeListingIds: exclude,
    });

    const stats = summarizePrices(comps.prices);
    const confidence =
        stats.sample_size >= MIN_SAMPLE * 2
            ? 'high'
            : stats.sample_size >= MIN_SAMPLE
              ? 'medium'
              : stats.sample_size >= 2
                ? 'low'
                : 'none';

    const basePayload = {
        asking_price_ngn: asking,
        suggested_low_ngn: stats.q1,
        suggested_high_ngn: stats.q3,
        suggested_median_ngn: stats.median,
        suggested_range_label:
            stats.q1 != null && stats.q3 != null
                ? formatNairaRange(stats.q1, stats.q3, periodLabel)
                : null,
        sample_size: stats.sample_size,
        min_sample: MIN_SAMPLE,
        confidence,
        scope: comps.scope,
        city,
        neighborhood,
        property_type: propertyType,
        bedrooms,
        listing_type: listingType,
        sources: ['internal_listings'],
        high_mult: HIGH_MULT,
        low_mult: LOW_MULT,
    };

    if (stats.sample_size < MIN_SAMPLE) {
        return {
            code: 'PRICE_INSUFFICIENT_COMPS',
            severity: 'info',
            section: 4,
            message:
                stats.sample_size === 0
                    ? `Not enough similar live listings in ${city} to judge this asking price (${formatNairaCompact(asking)}). Needs review.`
                    : `Only ${stats.sample_size} similar listing(s) in ${city} (need ${MIN_SAMPLE}). Asking ${formatNairaCompact(asking)} — needs human price review.`,
            payload: basePayload,
        };
    }

    const q1 = stats.q1;
    const q3 = stats.q3;
    const highBar = q3 * HIGH_MULT;
    const lowBar = q1 * LOW_MULT;
    const rangeLabel = formatNairaRange(q1, q3, periodLabel);

    if (asking > highBar) {
        const ratio = asking / q3;
        return {
            code: 'PRICE_ABOVE_MARKET',
            severity: 'flag',
            section: 4,
            message: `Asking ${formatNairaCompact(asking)} looks high vs area comps ~${rangeLabel} (${stats.sample_size} similar ${listingType === 'rent' ? 'rentals' : 'sales'}). ${(ratio * 100).toFixed(0)}% of upper quartile.`,
            payload: {
                ...basePayload,
                direction: 'above',
                ratio_vs_q3: ratio,
                threshold_ngn: highBar,
            },
        };
    }

    if (asking < lowBar) {
        const ratio = asking / q1;
        return {
            code: 'PRICE_BELOW_MARKET',
            severity: 'flag',
            section: 4,
            message: `Asking ${formatNairaCompact(asking)} looks low vs area comps ~${rangeLabel} (${stats.sample_size} similar). Check if unit rate / typo / distress.`,
            payload: {
                ...basePayload,
                direction: 'below',
                ratio_vs_q1: ratio,
                threshold_ngn: lowBar,
            },
        };
    }

    return null; // within soft band
}

module.exports = {
    evaluateAskingPrice,
    fetchComps,
    summarizePrices,
    parsePriceNg,
    formatNairaCompact,
    formatNairaRange,
    intentToListingType,
    isPriceFindingCode,
    PRICE_FINDING_CODES,
    MIN_SAMPLE,
    HIGH_MULT,
    LOW_MULT,
};
