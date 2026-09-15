/**
 * Propabridge Price Opinion engine
 * ─────────────────────────────────
 * Comparable-based hedonic adjustments on Propabridge inventory.
 * Nigeria-first (Abuja / Kaduna / Minna / Kontagora).
 *
 * Honesty contract:
 *   - Labelled "Propabridge Price Opinion", never a Red Book / IVS certificate
 *     unless a licensed L4 surveyor later signs.
 *   - Thin data → confidence `unmeasured`, band null — never fake precision.
 *   - Rent and sale never mix without an explicit conversion disclaimer
 *     (we do not auto-convert).
 *   - Comps are primarily asking prices (plus verification/capture tier weights,
 *     spatial proximity, inspection-booked peers). Closed deals are preferred
 *     when outcome labels exist but are rare today.
 *
 * Finding codes (material gaps only):
 *   PRICE_ABOVE_MARKET | PRICE_BELOW_MARKET | PRICE_INSUFFICIENT_COMPS
 *
 * Env tunables:
 *   PRICE_COMPS_MIN_SAMPLE (default 5)
 *   PRICE_MATERIAL_GAP_PCT (default 25) — ask vs mid outside ±this → finding
 *   PRICE_SPATIAL_RADIUS_M (default 2500)
 */

'use strict';

const { normalizePropertyType } = require('../utils/normalizePropertyType');
const { normalizeListingType } = require('../utils/normalizeListingType');
const {
    normalizeCity: cityForComps,
    normalizeSubjectLocation,
    locationRelation,
} = require('./normalizeLocation');

const MIN_SAMPLE = Math.max(3, Number(process.env.PRICE_COMPS_MIN_SAMPLE) || 5);
const MATERIAL_GAP_PCT = Number(process.env.PRICE_MATERIAL_GAP_PCT) || 25;
const SPATIAL_RADIUS_M = Number(process.env.PRICE_SPATIAL_RADIUS_M) || 2500;
const HIGH_MULT = Number(process.env.PRICE_HIGH_MULT) || 1.5; // legacy compat
const LOW_MULT = Number(process.env.PRICE_LOW_MULT) || 0.5;

const OPINION_LABEL = 'Propabridge Price Opinion';
const DISCLAIMER =
    'Propabridge Price Opinion — comparable-based ops signal from our inventory and verification signals. Not a Red Book / IVS valuation certificate. A licensed estate surveyor must sign for any formal valuation (L4 path).';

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
    if (typeof price === 'number') return price > 0 ? price : null;
    
    const str = String(price);
    
    // 1. Look for explicit Naira
    const ngnMatch = str.match(/(?:₦|NGN)\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/i);
    if (ngnMatch) {
        const n = Number(ngnMatch[1].replace(/,/g, ''));
        if (Number.isFinite(n) && n > 0) return n;
    }
    
    // 2. Look for explicit USD
    const usdMatch = str.match(/(?:\$|USD)\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/i);
    if (usdMatch) {
        // Multiply by an approximate exchange rate (e.g., 1500 NGN/USD) if no NGN is present
        const n = Number(usdMatch[1].replace(/,/g, '')) * 1500;
        if (Number.isFinite(n) && n > 0) return n;
    }
    
    // 3. Fallback to the first number found
    const match = str.match(/(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/);
    if (match) {
        const n = Number(match[1].replace(/,/g, ''));
        if (Number.isFinite(n) && n > 0) return n;
    }
    
    return null;
}

function parseIntMaybe(v) {
    if (v == null || v === '') return null;
    const n = parseInt(String(v), 10);
    return Number.isFinite(n) ? n : null;
}

function parseNumMaybe(v) {
    if (v == null || v === '') return null;
    const n = Number(String(v).replace(/[^0-9.]/g, ''));
    return Number.isFinite(n) && n > 0 ? n : null;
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

function anonymiseId(id) {
    const s = String(id || '');
    if (s.length <= 8) return `PB-${s}`;
    return `PB-${s.slice(0, 4)}…${s.slice(-4)}`;
}

function pricingUnitOf(row) {
    try {
        const d = typeof row.details === 'string' ? JSON.parse(row.details) : row.details;
        const u = d && d.pricing_unit ? String(d.pricing_unit).toLowerCase() : 'total';
        return u || 'total';
    } catch {
        return 'total';
    }
}

/** Reject unit-rate / starts-at asks from total-price comps (poison). */
function isUsableTotalAsk(row, priceNgn) {
    if (!Number.isFinite(priceNgn) || priceNgn <= 0) return false;
    const unit = pricingUnitOf(row);
    if (unit === 'per_sqm' || unit === 'starts_at') return false;
    // Heuristic: apartment/house ask under ₦1.5M for sale is almost always a unit rate
    const listingType = row._listing_bucket;
    if (listingType === 'sale' && priceNgn < 1_500_000) return false;
    if (listingType === 'rent' && priceNgn < 50_000) return false;
    return true;
}

const COMP_SELECT = `
  p.id::text AS id,
  p.property_id,
  NULLIF(
    regexp_replace(
      regexp_replace(COALESCE(p.price::text, ''), '[^0-9.]', '', 'g'),
      '\\.(?=.*\\.)', '', 'g'
    ),
    ''
  )::numeric AS price_ngn,
  COALESCE(
    NULLIF(TRIM(p.neighborhood), ''),
    NULLIF(TRIM(p.area), ''),
    NULLIF(TRIM(p.location), '')
  ) AS area_name,
  p.city,
  p.estate_name,
  p.is_estate_unit,
  NULLIF(regexp_replace(COALESCE(p.bedrooms::text, ''), '[^0-9]', '', 'g'), '')::int AS beds,
  NULLIF(regexp_replace(COALESCE(p.bathrooms::text, ''), '[^0-9]', '', 'g'), '')::int AS baths,
  NULLIF(regexp_replace(COALESCE(p.size_sqm::text, ''), '[^0-9.]', '', 'g'), '')::numeric AS size_sqm,
  p.built_up_area_sqm,
  p.verification_status,
  p.details,
  p.latitude,
  p.longitude,
  p.updated_at,
  p.created_at,
  CASE
    WHEN LOWER(TRIM(COALESCE(p.listing_type, ''))) IN ('rent', 'for_rent', 'lease', 'shortlet') THEN 'rent'
    WHEN LOWER(TRIM(COALESCE(p.intent, ''))) IN ('for_rent', 'rent', 'lease') THEN 'rent'
    WHEN LOWER(TRIM(COALESCE(p.listing_type, ''))) IN ('sale', 'for_sale', 'sell') THEN 'sale'
    WHEN LOWER(TRIM(COALESCE(p.intent, ''))) IN ('for_sale', 'sale', 'sell', 'off_plan') THEN 'sale'
    ELSE NULL
  END AS listing_bucket
`;

const COMP_BASE_WHERE = `
  p.deleted_at IS NULL
  AND COALESCE(p.status, '') NOT IN ('deleted', 'archived', 'withdrawn')
  AND p.price IS NOT NULL
  AND TRIM(p.price::text) <> ''
  AND TRIM(p.price::text) !~* '^(0|n/?a|null|tbd)$'
`;

function cityMatchSql(paramIdx) {
    // Match normalised city, "Abuja FCT", polluted address blobs, location text.
    return `(
      LOWER(TRIM(COALESCE(p.city, ''))) = LOWER(TRIM($${paramIdx}))
      OR LOWER(TRIM(COALESCE(p.city, ''))) LIKE LOWER(TRIM($${paramIdx})) || ' %'
      OR LOWER(TRIM(COALESCE(p.city, ''))) LIKE LOWER(TRIM($${paramIdx})) || ',%'
      OR LOWER(TRIM(COALESCE(p.city, ''))) LIKE '%,' || LOWER(TRIM($${paramIdx}))
      OR LOWER(TRIM(COALESCE(p.city, ''))) LIKE '% ' || LOWER(TRIM($${paramIdx}))
      OR LOWER(COALESCE(p.location, '')) LIKE '%' || LOWER(TRIM($${paramIdx})) || '%'
      OR LOWER(COALESCE(p.address, '')) LIKE '%' || LOWER(TRIM($${paramIdx})) || '%'
    )`;
}

function typeMatchSql(paramIdx) {
    return `(
      LOWER(TRIM(COALESCE(p.property_type, ''))) = LOWER(TRIM($${paramIdx}))
      OR LOWER(REPLACE(TRIM(COALESCE(p.property_type, '')), ' ', '_')) = LOWER(REPLACE(TRIM($${paramIdx}), ' ', '_'))
    )`;
}

function listingTypeMatchSql(paramIdx) {
    return `(
      CASE
        WHEN LOWER(TRIM(COALESCE(p.listing_type, ''))) IN ('rent', 'for_rent', 'lease', 'shortlet') THEN 'rent'
        WHEN LOWER(TRIM(COALESCE(p.intent, ''))) IN ('for_rent', 'rent', 'lease') THEN 'rent'
        WHEN LOWER(TRIM(COALESCE(p.listing_type, ''))) IN ('sale', 'for_sale', 'sell') THEN 'sale'
        WHEN LOWER(TRIM(COALESCE(p.intent, ''))) IN ('for_sale', 'sale', 'sell', 'off_plan') THEN 'sale'
        ELSE NULL
      END
    ) = $${paramIdx}`;
}

function excludeSql(paramIdx) {
    return `($${paramIdx}::text[] IS NULL OR cardinality($${paramIdx}::text[]) = 0 OR (
      p.id::text <> ALL($${paramIdx}::text[])
      AND (p.property_id IS NULL OR p.property_id <> ALL($${paramIdx}::text[]))
    ))`;
}

function mapCompRow(r, source) {
    const price = Number(r.price_ngn);
    const row = {
        ...r,
        _listing_bucket: r.listing_bucket,
        details: r.details,
    };
    if (!isUsableTotalAsk(row, price)) return null;
    const size =
        parseNumMaybe(r.size_sqm) ||
        parseNumMaybe(r.built_up_area_sqm) ||
        null;
    const verified =
        ['verified', 'field_verified', 'trust_verified'].includes(
            String(r.verification_status || '').toLowerCase(),
        );
    return {
        id: String(r.id),
        anon_id: anonymiseId(r.id),
        price_ngn: price,
        beds: r.beds != null ? Number(r.beds) : null,
        baths: r.baths != null ? Number(r.baths) : null,
        size_sqm: size,
        size_is_proxy: !parseNumMaybe(r.size_sqm) && !!parseNumMaybe(r.built_up_area_sqm),
        area_name: r.area_name || null,
        city: r.city || null,
        estate_name: r.estate_name || null,
        is_estate_unit: r.is_estate_unit === true,
        property_type: null,
        listing_type: r.listing_bucket,
        latitude: r.latitude != null ? Number(r.latitude) : null,
        longitude: r.longitude != null ? Number(r.longitude) : null,
        distance_m: r.distance_m != null ? Number(r.distance_m) : null,
        verified,
        verification_status: r.verification_status || null,
        updated_at: r.updated_at || null,
        source,
        source_tier: verified ? 'verified_listing' : source,
    };
}

/**
 * Attribute comps — widens scope for thin markets.
 */
async function fetchAttributeComps(client, {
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
        return { comps: [], scope: null };
    }

    const exclude = (excludeListingIds || []).map(String).filter(Boolean);
    const beds = bedrooms != null ? Number(bedrooms) : null;
    const area = neighborhood ? String(neighborhood).trim() : '';

    const attempts = [];
    // city + area + type + beds
    if (area && beds != null && Number.isFinite(beds)) {
        attempts.push({
            scope: 'city_area_type_beds',
            sql: `
              SELECT ${COMP_SELECT}
              FROM properties p
              WHERE ${COMP_BASE_WHERE}
                AND ${cityMatchSql(1)}
                AND ${typeMatchSql(2)}
                AND ${listingTypeMatchSql(3)}
                AND ${excludeSql(4)}
                AND (
                  LOWER(COALESCE(p.neighborhood, '')) = LOWER($5)
                  OR LOWER(COALESCE(p.area, '')) = LOWER($5)
                  OR LOWER(COALESCE(p.location, '')) LIKE '%' || LOWER($5) || '%'
                  OR LOWER(COALESCE(p.estate_name, '')) LIKE '%' || LOWER($5) || '%'
                )
                AND NULLIF(regexp_replace(COALESCE(p.bedrooms::text, ''), '[^0-9]', '', 'g'), '')::int
                    BETWEEN ($6::int - 1) AND ($6::int + 1)
              ORDER BY
                CASE WHEN NULLIF(regexp_replace(COALESCE(p.bedrooms::text, ''), '[^0-9]', '', 'g'), '')::int = $6 THEN 0 ELSE 1 END,
                p.updated_at DESC NULLS LAST
              LIMIT $7`,
            params: [cityNorm, propertyType, listingType, exclude, area, beds, limit],
        });
    }
    if (area) {
        attempts.push({
            scope: 'city_area_type',
            sql: `
              SELECT ${COMP_SELECT}
              FROM properties p
              WHERE ${COMP_BASE_WHERE}
                AND ${cityMatchSql(1)}
                AND ${typeMatchSql(2)}
                AND ${listingTypeMatchSql(3)}
                AND ${excludeSql(4)}
                AND (
                  LOWER(COALESCE(p.neighborhood, '')) = LOWER($5)
                  OR LOWER(COALESCE(p.area, '')) = LOWER($5)
                  OR LOWER(COALESCE(p.location, '')) LIKE '%' || LOWER($5) || '%'
                  OR LOWER(COALESCE(p.estate_name, '')) LIKE '%' || LOWER($5) || '%'
                )
              ORDER BY p.updated_at DESC NULLS LAST
              LIMIT $6`,
            params: [cityNorm, propertyType, listingType, exclude, area, limit],
        });
    }
    if (beds != null && Number.isFinite(beds)) {
        attempts.push({
            scope: 'city_type_beds',
            sql: `
              SELECT ${COMP_SELECT}
              FROM properties p
              WHERE ${COMP_BASE_WHERE}
                AND ${cityMatchSql(1)}
                AND ${typeMatchSql(2)}
                AND ${listingTypeMatchSql(3)}
                AND ${excludeSql(4)}
                AND NULLIF(regexp_replace(COALESCE(p.bedrooms::text, ''), '[^0-9]', '', 'g'), '')::int
                    BETWEEN ($5::int - 1) AND ($5::int + 1)
              ORDER BY
                CASE WHEN NULLIF(regexp_replace(COALESCE(p.bedrooms::text, ''), '[^0-9]', '', 'g'), '')::int = $5 THEN 0 ELSE 1 END,
                p.updated_at DESC NULLS LAST
              LIMIT $6`,
            params: [cityNorm, propertyType, listingType, exclude, beds, limit],
        });
    }
    attempts.push({
        scope: 'city_type',
        sql: `
          SELECT ${COMP_SELECT}
          FROM properties p
          WHERE ${COMP_BASE_WHERE}
            AND ${cityMatchSql(1)}
            AND ${typeMatchSql(2)}
            AND ${listingTypeMatchSql(3)}
            AND ${excludeSql(4)}
          ORDER BY p.updated_at DESC NULLS LAST
          LIMIT $5`,
        params: [cityNorm, propertyType, listingType, exclude, limit],
    });

    let best = { comps: [], scope: null };
    for (const attempt of attempts) {
        try {
            const { rows } = await client.query(attempt.sql, attempt.params);
            const comps = rows.map((r) => mapCompRow(r, 'internal_listings')).filter(Boolean);
            if (comps.length >= MIN_SAMPLE) {
                return { comps, scope: attempt.scope };
            }
            if (comps.length > best.comps.length) {
                best = { comps, scope: attempt.scope };
            }
        } catch (err) {
            console.warn(`[priceIntelligence] attribute comps (${attempt.scope}) failed:`, err.message);
        }
    }
    return best;
}

/**
 * Spatial comps — same listing_type + type within radius of subject pin.
 */
async function fetchSpatialComps(client, {
    lat,
    lng,
    propertyType,
    listingType,
    excludeListingIds = [],
    radiusM = SPATIAL_RADIUS_M,
    limit = 40,
}) {
    if (lat == null || lng == null || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) {
        return { comps: [], scope: null };
    }
    const exclude = (excludeListingIds || []).map(String).filter(Boolean);
    try {
        const { rows } = await client.query(
            `SELECT ${COMP_SELECT},
                    ST_Distance(
                      ST_SetSRID(ST_MakePoint(p.longitude::float8, p.latitude::float8), 4326)::geography,
                      ST_SetSRID(ST_MakePoint($1::float8, $2::float8), 4326)::geography
                    ) AS distance_m
               FROM properties p
              WHERE ${COMP_BASE_WHERE}
                AND p.latitude IS NOT NULL AND p.longitude IS NOT NULL
                AND ${typeMatchSql(3)}
                AND ${listingTypeMatchSql(4)}
                AND ${excludeSql(5)}
                AND ST_DWithin(
                      ST_SetSRID(ST_MakePoint(p.longitude::float8, p.latitude::float8), 4326)::geography,
                      ST_SetSRID(ST_MakePoint($1::float8, $2::float8), 4326)::geography,
                      $6::float8
                    )
              ORDER BY distance_m ASC, p.updated_at DESC NULLS LAST
              LIMIT $7`,
            [Number(lng), Number(lat), propertyType, listingType, exclude, radiusM, limit],
        );
        const comps = rows.map((r) => mapCompRow(r, 'spatial_proximity')).filter(Boolean);
        return { comps, scope: comps.length ? 'spatial_radius' : null };
    } catch (err) {
        // PostGIS may be unavailable in some envs — soft fail
        console.warn('[priceIntelligence] spatial comps failed:', err.message);
        return { comps: [], scope: null };
    }
}

/**
 * Inspection-booked peers: listings with completed appointments (demand signal).
 * Still asking prices, but higher weight — someone booked a viewing.
 */
async function fetchInspectionBookedComps(client, {
    city,
    propertyType,
    listingType,
    excludeListingIds = [],
    limit = 20,
}) {
    const cityNorm = cityForComps(city, null) || String(city || '').trim();
    if (!cityNorm || !propertyType || !listingType) return { comps: [] };
    const exclude = (excludeListingIds || []).map(String).filter(Boolean);
    try {
        const { rows } = await client.query(
            `SELECT ${COMP_SELECT}
               FROM properties p
               INNER JOIN appointments ap
                 ON ap.listing_id::text = p.id::text
                 OR (p.property_id IS NOT NULL AND ap.listing_id::text = p.property_id)
              WHERE ${COMP_BASE_WHERE}
                AND ${cityMatchSql(1)}
                AND ${typeMatchSql(2)}
                AND ${listingTypeMatchSql(3)}
                AND ${excludeSql(4)}
                AND LOWER(TRIM(COALESCE(ap.status, ''))) IN ('completed', 'confirmed')
              ORDER BY ap.scheduled_at DESC NULLS LAST, p.updated_at DESC NULLS LAST
              LIMIT $5`,
            [cityNorm, propertyType, listingType, exclude, limit],
        );
        const comps = rows.map((r) => mapCompRow(r, 'inspection_booked')).filter(Boolean);
        return { comps };
    } catch (err) {
        // appointments table may be missing columns on old DBs
        console.warn('[priceIntelligence] inspection comps failed:', err.message);
        return { comps: [] };
    }
}

/**
 * Closed-deal outcomes — rare, but preferred when present.
 * Uses verification_outcomes.deal_closed snapshot asking if stored; else listing ask.
 */
async function fetchClosedDealComps(client, {
    city,
    propertyType,
    listingType,
    excludeListingIds = [],
    limit = 10,
}) {
    const cityNorm = cityForComps(city, null) || String(city || '').trim();
    if (!cityNorm) return { comps: [] };
    const exclude = (excludeListingIds || []).map(String).filter(Boolean);
    try {
        const { rows } = await client.query(
            `SELECT ${COMP_SELECT},
                    vo.snapshot
               FROM verification_outcomes vo
               INNER JOIN properties p
                 ON p.id::text = vo.listing_id
                 OR (p.property_id IS NOT NULL AND p.property_id = vo.listing_id)
              WHERE vo.label = 'deal_closed'
                AND ${COMP_BASE_WHERE}
                AND ${cityMatchSql(1)}
                AND ${typeMatchSql(2)}
                AND ${listingTypeMatchSql(3)}
                AND ${excludeSql(4)}
              ORDER BY vo.observed_at DESC
              LIMIT $5`,
            [cityNorm, propertyType, listingType, exclude, limit],
        );
        const comps = rows
            .map((r) => {
                const base = mapCompRow(r, 'closed_deal');
                if (!base) return null;
                // Prefer snapshot sale price if ops recorded one
                try {
                    const snap = typeof r.snapshot === 'string' ? JSON.parse(r.snapshot) : r.snapshot;
                    const closed = parsePriceNg(snap?.sale_price_ngn || snap?.asking_price_ngn);
                    if (closed) base.price_ngn = closed;
                } catch { /* keep ask */ }
                base.source_tier = 'closed_deal';
                return base;
            })
            .filter(Boolean);
        return { comps };
    } catch (err) {
        console.warn('[priceIntelligence] closed-deal comps failed:', err.message);
        return { comps: [] };
    }
}

function daysSince(ts) {
    if (!ts) return 365;
    const t = new Date(ts).getTime();
    if (!Number.isFinite(t)) return 365;
    return Math.max(0, (Date.now() - t) / (86400 * 1000));
}

/**
 * Surveyor-style adjustments → adjusted_price + weight.
 */
function adjustComp(subject, comp) {
    const notes = [];
    let factor = 1;
    let weight = 1;

    // Source tier weights
    switch (comp.source_tier || comp.source) {
        case 'closed_deal':
            weight *= 2.0;
            notes.push('closed-deal outcome (preferred)');
            break;
        case 'inspection_booked':
            weight *= 1.35;
            notes.push('inspection booked');
            break;
        case 'verified_listing':
            weight *= 1.25;
            notes.push('verified listing');
            break;
        case 'spatial_proximity':
            weight *= 1.15;
            break;
        default:
            break;
    }

    // Location
    const rel = locationRelation(
        {
            city: subject.city,
            neighborhood: subject.neighborhood,
            estate_name: subject.estate_name,
        },
        {
            city: cityForComps(comp.city, null) || comp.city,
            neighborhood: comp.area_name,
            estate_name: comp.estate_name,
            area_name: comp.area_name,
        },
    );
    switch (rel) {
        case 'same_estate':
            weight *= 1.4;
            notes.push('same estate');
            break;
        case 'same_neighbourhood':
            weight *= 1.25;
            notes.push('same neighbourhood');
            break;
        case 'same_corridor':
            weight *= 1.1;
            notes.push('same corridor');
            break;
        case 'same_city':
            weight *= 0.85;
            factor *= 0.97; // slight caution when city-wide
            notes.push('same city, different area');
            break;
        case 'different_city':
            weight *= 0.3;
            notes.push('different city — low weight');
            break;
        default:
            weight *= 0.7;
            break;
    }

    // Beds
    if (subject.bedrooms != null && comp.beds != null) {
        const d = subject.bedrooms - comp.beds;
        if (d !== 0) {
            const adj = Math.max(-0.2, Math.min(0.2, d * 0.08));
            factor *= 1 + adj;
            notes.push(`beds ${comp.beds}→${subject.bedrooms} (${adj >= 0 ? '+' : ''}${(adj * 100).toFixed(0)}%)`);
        }
    } else {
        weight *= 0.9;
    }

    // Baths
    if (subject.bathrooms != null && comp.baths != null) {
        const d = subject.bathrooms - comp.baths;
        if (d !== 0) {
            const adj = Math.max(-0.1, Math.min(0.1, d * 0.03));
            factor *= 1 + adj;
        }
    }

    // Size (floor area preferred; built footprint only as careful proxy)
    const subjSize = subject.size_sqm || subject.built_up_area_sqm || null;
    if (subjSize && comp.size_sqm) {
        const ratio = subjSize / comp.size_sqm;
        const pctDiff = (ratio - 1);
        let adj = Math.max(-0.25, Math.min(0.25, pctDiff * 0.4));
        if (comp.size_is_proxy || subject.size_is_proxy) {
            adj *= 0.5;
            weight *= 0.85;
            notes.push('size proxy (footprint/built) — half weight');
        }
        if (Math.abs(adj) > 0.01) {
            factor *= 1 + adj;
            notes.push(`size adj ${(adj * 100).toFixed(0)}%`);
        }
    }

    // Estate amenity proxy
    if (subject.is_estate_unit && !comp.is_estate_unit && !comp.estate_name) {
        factor *= 1.05;
        notes.push('subject in estate vs non-estate peer');
    } else if (!subject.is_estate_unit && (comp.is_estate_unit || comp.estate_name)) {
        factor *= 0.95;
    }

    // Freshness of asking price
    const age = daysSince(comp.updated_at || comp.created_at);
    if (age > 180) {
        weight *= 0.75;
        notes.push('ask older than 6 months');
    } else if (age > 90) {
        weight *= 0.9;
    }

    // Distance decay for spatial
    if (comp.distance_m != null && Number.isFinite(comp.distance_m)) {
        if (comp.distance_m < 500) weight *= 1.2;
        else if (comp.distance_m < 1500) weight *= 1.05;
        else if (comp.distance_m > 3000) weight *= 0.85;
    }

    const adjusted = Math.round(comp.price_ngn * factor);
    return {
        ...comp,
        location_relation: rel,
        adjustment_factor: Number(factor.toFixed(3)),
        weight: Number(weight.toFixed(3)),
        adjusted_price_ngn: adjusted,
        adjustment_notes: notes,
    };
}

function mergeComps(buckets) {
    const byId = new Map();
    for (const { comps, preferTier } of buckets) {
        for (const c of comps) {
            const prev = byId.get(c.id);
            if (!prev) {
                byId.set(c.id, c);
                continue;
            }
            // Keep higher-tier source
            const tierRank = (t) =>
                ({ closed_deal: 4, inspection_booked: 3, verified_listing: 2, spatial_proximity: 1 }[t] || 0);
            if (tierRank(c.source_tier) > tierRank(prev.source_tier)) {
                byId.set(c.id, { ...c, distance_m: c.distance_m ?? prev.distance_m });
            } else if (prev.distance_m == null && c.distance_m != null) {
                byId.set(c.id, { ...prev, distance_m: c.distance_m });
            }
            void preferTier;
        }
    }
    return [...byId.values()];
}

function weightedPercentile(items, p) {
    // items: { value, weight }
    const sorted = items
        .filter((x) => Number.isFinite(x.value) && x.value > 0 && x.weight > 0)
        .sort((a, b) => a.value - b.value);
    if (!sorted.length) return null;
    const totalW = sorted.reduce((s, x) => s + x.weight, 0);
    const target = totalW * p;
    let acc = 0;
    for (const x of sorted) {
        acc += x.weight;
        if (acc >= target) return x.value;
    }
    return sorted[sorted.length - 1].value;
}

function scoreConfidence({ adjusted, scope, sourcesUsed, hasSpatial, closedCount }) {
    const n = adjusted.length;
    if (n < 3) return 'unmeasured';
    const tightScope = ['city_area_type_beds', 'city_area_type', 'spatial_radius'].includes(scope);
    if (n >= 8 && tightScope && (hasSpatial || closedCount > 0 || sourcesUsed.includes('inspection_booked'))) {
        return 'high';
    }
    if (n >= MIN_SAMPLE && (tightScope || n >= 8)) return 'medium';
    if (n >= 3) return 'low';
    return 'unmeasured';
}

function buildMomSummary(opinion) {
    const conf = opinion.confidence;
    const ask = opinion.asking_price_ngn;
    if (conf === 'unmeasured' || !opinion.band?.low_ngn) {
        return ask
            ? `We do not have enough similar ${opinion.listing_intent === 'rent' ? 'rentals' : 'sales'} yet to give a firm read on ${formatNairaCompact(ask)}. Marked unmeasured — needs a human surveyor eye.`
            : 'Not enough similar listings to form a Propabridge Price Opinion yet.';
    }
    const band = opinion.range_label;
    const confWord = conf === 'high' ? 'high' : conf === 'medium' ? 'medium' : 'low';
    let line = `Our read: ${band} (${confWord} confidence).`;
    if (ask && opinion.vs_asking?.gap_pct != null) {
        const g = Math.abs(opinion.vs_asking.gap_pct);
        if (opinion.vs_asking.direction === 'above') {
            line += ` Asking is ${g}% above our mid comps.`;
        } else if (opinion.vs_asking.direction === 'below') {
            line += ` Asking is ${g}% below our mid comps.`;
        } else {
            line += ` Asking sits inside the band.`;
        }
    }
    return line;
}

/**
 * Core: always returns a full opinion object (never silent null).
 */
async function computePriceOpinion(client, input = {}) {
    const loc = normalizeSubjectLocation(input);
    const asking = parsePriceNg(input.asking_price_ngn ?? input.price);
    const propertyType = normalizePropertyType(input.property_type) || String(input.property_type || '').trim();
    const bedrooms = parseIntMaybe(input.bedrooms);
    const bathrooms = parseIntMaybe(input.bathrooms);
    const listingType =
        normalizeListingType(input.listing_type) ||
        intentToListingType(input.intent) ||
        'sale';
    const periodLabel = listingType === 'rent' ? 'yr' : null;
    const size_sqm = parseNumMaybe(input.size_sqm) || parseNumMaybe(input.built_up_area_sqm);
    const size_is_proxy = !parseNumMaybe(input.size_sqm) && !!parseNumMaybe(input.built_up_area_sqm);
    const lat = parseNumMaybe(input.latitude ?? input.lat);
    const lng = parseNumMaybe(input.longitude ?? input.lng);

    const subject = {
        city: loc.city,
        neighborhood: loc.neighborhood,
        address_line: loc.address_line,
        property_type: propertyType,
        bedrooms,
        bathrooms,
        listing_type: listingType,
        size_sqm,
        size_is_proxy,
        built_up_area_sqm: parseNumMaybe(input.built_up_area_sqm),
        is_estate_unit: input.is_estate_unit === true,
        estate_name: input.estate_name ? String(input.estate_name).trim() : null,
        latitude: lat,
        longitude: lng,
        listing_id: input.listing_id ? String(input.listing_id) : null,
        property_id: input.property_id ? String(input.property_id) : null,
    };

    const method_notes = [
        'Method: comparable sales/asks with surveyor-style adjustments (location, size, beds, estate, freshness).',
        'Sources are Propabridge-internal first. Asking prices dominate until closed-deal volume grows.',
        DISCLAIMER,
    ];

    if (!loc.city || !propertyType) {
        return {
            label: OPINION_LABEL,
            disclaimer: DISCLAIMER,
            subject,
            band: null,
            low_ngn: null,
            mid_ngn: null,
            high_ngn: null,
            range_label: null,
            confidence: 'unmeasured',
            method: 'comparable_hedonic_internal',
            method_notes: [
                ...method_notes,
                'Missing city or property type — cannot form comps.',
            ],
            comps: [],
            sources_used: [],
            asking_price_ngn: asking,
            vs_asking: { gap_pct: null, direction: 'unknown', material: false },
            material_gap: false,
            finding: {
                code: 'PRICE_INSUFFICIENT_COMPS',
                severity: 'info',
                section: 4,
                message: `Cannot form a price opinion — need city and property type. Asking ${asking ? formatNairaCompact(asking) : 'unknown'}.`,
                payload: null,
            },
            listing_intent: listingType,
            mom_summary: buildMomSummary({
                confidence: 'unmeasured',
                asking_price_ngn: asking,
                listing_intent: listingType,
            }),
            scope: null,
        };
    }

    const exclude = [];
    if (input.listing_id) exclude.push(String(input.listing_id));
    if (input.property_id) exclude.push(String(input.property_id));
    if (Array.isArray(input.excludeListingIds)) exclude.push(...input.excludeListingIds);

    const attr = await fetchAttributeComps(client, {
        city: loc.city,
        neighborhood: loc.neighborhood,
        propertyType,
        bedrooms,
        listingType,
        excludeListingIds: exclude,
    });
    const spatial = await fetchSpatialComps(client, {
        lat,
        lng,
        propertyType,
        listingType,
        excludeListingIds: exclude,
    });
    const booked = await fetchInspectionBookedComps(client, {
        city: loc.city,
        propertyType,
        listingType,
        excludeListingIds: exclude,
    });
    const closed = await fetchClosedDealComps(client, {
        city: loc.city,
        propertyType,
        listingType,
        excludeListingIds: exclude,
    });

    const merged = mergeComps([
        { comps: closed.comps },
        { comps: booked.comps },
        { comps: spatial.comps },
        { comps: attr.comps },
    ]);

    // Hard rule: never mix rent and sale
    const filtered = merged.filter((c) => c.listing_type === listingType);
    if (merged.length !== filtered.length) {
        method_notes.push('Excluded cross-intent comps (rent vs sale never mixed).');
    }

    const adjusted = filtered
        .map((c) => adjustComp(subject, c))
        .filter((c) => c.weight >= 0.25 && c.adjusted_price_ngn > 0)
        .sort((a, b) => b.weight - a.weight)
        .slice(0, 24);

    const sourcesUsed = [...new Set(adjusted.map((c) => c.source))];
    const scope = spatial.comps.length >= 3 ? 'spatial_radius' : attr.scope;
    const closedCount = adjusted.filter((c) => c.source_tier === 'closed_deal').length;
    const confidence = scoreConfidence({
        adjusted,
        scope,
        sourcesUsed,
        hasSpatial: spatial.comps.length > 0,
        closedCount,
    });

    if (size_is_proxy) {
        method_notes.push('Subject size uses built/footprint proxy — band widened, confidence capped.');
    }
    if (closedCount === 0) {
        method_notes.push('No closed-deal outcomes in set — band is asking-price comps with adjustments, not sold evidence.');
    }
    if (scope === 'city_type') {
        method_notes.push('Wide city-type scope — thin neighbourhood match; treat band cautiously.');
    }

    let low = null;
    let mid = null;
    let high = null;
    let range_label = null;

    if (adjusted.length >= 3 && confidence !== 'unmeasured') {
        const weighted = adjusted.map((c) => ({ value: c.adjusted_price_ngn, weight: c.weight }));
        low = Math.round(weightedPercentile(weighted, 0.25));
        mid = Math.round(weightedPercentile(weighted, 0.5));
        high = Math.round(weightedPercentile(weighted, 0.75));
        // Widen band when low confidence or size proxy
        if (confidence === 'low' || size_is_proxy) {
            const spread = (high - low) * 0.15;
            low = Math.round(low - spread);
            high = Math.round(high + spread);
            method_notes.push('Band widened for low confidence / size proxy.');
        }
        if (low > mid) low = mid;
        if (high < mid) high = mid;
        range_label = formatNairaRange(low, high, periodLabel);
    } else if (adjusted.length > 0) {
        method_notes.push(
            `Only ${adjusted.length} usable comp(s) after filters (need ≥3). Opinion marked unmeasured.`,
        );
    } else {
        method_notes.push(`No usable comps in ${loc.city} for ${propertyType} ${listingType}.`);
    }

    // vs asking
    let vs_asking = { gap_pct: null, direction: 'unknown', material: false };
    if (asking && mid) {
        const gap = ((asking - mid) / mid) * 100;
        const direction = gap > 5 ? 'above' : gap < -5 ? 'below' : 'in_band';
        const material =
            confidence !== 'unmeasured' &&
            (asking < low * 0.9 || asking > high * 1.1 || Math.abs(gap) >= MATERIAL_GAP_PCT);
        vs_asking = {
            gap_pct: Math.round(gap),
            direction,
            material,
        };
    }

    const publicComps = adjusted.slice(0, 12).map((c) => ({
        anon_id: c.anon_id,
        beds: c.beds,
        baths: c.baths,
        size_sqm: c.size_sqm,
        area: c.area_name,
        price_ngn: c.price_ngn,
        adjusted_price_ngn: c.adjusted_price_ngn,
        distance_m: c.distance_m != null ? Math.round(c.distance_m) : null,
        source_tier: c.source_tier,
        location_relation: c.location_relation,
        weight: c.weight,
    }));

    const opinion = {
        label: OPINION_LABEL,
        disclaimer: DISCLAIMER,
        subject,
        band: low != null ? { low_ngn: low, mid_ngn: mid, high_ngn: high } : null,
        low_ngn: low,
        mid_ngn: mid,
        high_ngn: high,
        range_label,
        confidence: adjusted.length < 3 ? 'unmeasured' : confidence,
        method: 'comparable_hedonic_internal',
        method_notes,
        comps: publicComps,
        sample_size: adjusted.length,
        sources_used: sourcesUsed,
        asking_price_ngn: asking,
        vs_asking,
        material_gap: Boolean(vs_asking.material),
        listing_intent: listingType,
        scope,
        period_label: periodLabel,
    };

    opinion.mom_summary = buildMomSummary(opinion);
    opinion.finding = opinionToFinding(opinion);
    return opinion;
}

function opinionToFinding(opinion) {
    const asking = opinion.asking_price_ngn;
    const periodLabel = opinion.period_label;
    const basePayload = {
        label: OPINION_LABEL,
        disclaimer: DISCLAIMER,
        asking_price_ngn: asking,
        suggested_low_ngn: opinion.low_ngn,
        suggested_high_ngn: opinion.high_ngn,
        suggested_median_ngn: opinion.mid_ngn,
        suggested_range_label: opinion.range_label,
        sample_size: opinion.sample_size,
        min_sample: MIN_SAMPLE,
        confidence: opinion.confidence,
        scope: opinion.scope,
        city: opinion.subject?.city,
        neighborhood: opinion.subject?.neighborhood,
        property_type: opinion.subject?.property_type,
        bedrooms: opinion.subject?.bedrooms,
        listing_type: opinion.listing_intent,
        sources: opinion.sources_used,
        method_notes: opinion.method_notes,
        comps: opinion.comps,
        vs_asking_gap_pct: opinion.vs_asking?.gap_pct,
        mom_summary: opinion.mom_summary,
        high_mult: HIGH_MULT,
        low_mult: LOW_MULT,
        material_gap: opinion.material_gap,
    };

    if (opinion.confidence === 'unmeasured' || !opinion.band) {
        return {
            code: 'PRICE_INSUFFICIENT_COMPS',
            severity: 'info',
            section: 4,
            message:
                asking
                    ? `Not enough similar ${opinion.listing_intent === 'rent' ? 'rentals' : 'sales'} to judge ${formatNairaCompact(asking)}. Propabridge Price Opinion: unmeasured.`
                    : 'Not enough similar listings for a Propabridge Price Opinion.',
            payload: basePayload,
        };
    }

    // Only emit directional findings when gap is material
    if (opinion.material_gap && opinion.vs_asking?.direction === 'above') {
        return {
            code: 'PRICE_ABOVE_MARKET',
            severity: 'flag',
            section: 4,
            message: `${opinion.mom_summary} ${opinion.sample_size} comps · scope ${opinion.scope || 'n/a'}.`,
            payload: { ...basePayload, direction: 'above' },
        };
    }
    if (opinion.material_gap && opinion.vs_asking?.direction === 'below') {
        return {
            code: 'PRICE_BELOW_MARKET',
            severity: 'flag',
            section: 4,
            message: `${opinion.mom_summary} Check unit rate / typo / distress. ${opinion.sample_size} comps.`,
            payload: { ...basePayload, direction: 'below' },
        };
    }

    // In band — no finding (but opinion still persisted)
    return null;
}

/**
 * Persist opinion history. Soft-fails if table missing (pre-migration).
 */
async function persistPriceOpinion(client, opinion, meta = {}) {
    if (!opinion) return null;
    try {
        const { rows } = await client.query(
            `INSERT INTO listing_price_opinions (
                listing_id, verification_id, pending_listing_id,
                subject, low_ngn, mid_ngn, high_ngn, range_label,
                listing_intent, confidence, method, method_notes, comps, sources_used,
                asking_price_ngn, vs_asking_gap_pct, vs_asking_direction, material_gap,
                finding_code, disclaimer, computed_by
             ) VALUES (
                $1,$2,$3,
                $4::jsonb,$5,$6,$7,$8,
                $9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,
                $15,$16,$17,$18,
                $19,$20,$21
             )
             RETURNING id, created_at`,
            [
                meta.listing_id || opinion.subject?.listing_id || null,
                meta.verification_id || null,
                meta.pending_listing_id || null,
                JSON.stringify(opinion.subject || {}),
                opinion.low_ngn,
                opinion.mid_ngn,
                opinion.high_ngn,
                opinion.range_label,
                opinion.listing_intent,
                opinion.confidence,
                opinion.method,
                JSON.stringify(opinion.method_notes || []),
                JSON.stringify(opinion.comps || []),
                JSON.stringify(opinion.sources_used || []),
                opinion.asking_price_ngn,
                opinion.vs_asking?.gap_pct ?? null,
                opinion.vs_asking?.direction || null,
                Boolean(opinion.material_gap),
                opinion.finding?.code || null,
                opinion.disclaimer || DISCLAIMER,
                meta.computed_by || 'system',
            ],
        );
        return rows[0] || null;
    } catch (err) {
        console.warn('[priceIntelligence] persistPriceOpinion failed:', err.message);
        return null;
    }
}

async function getLatestPriceOpinion(client, listingId) {
    if (!listingId) return null;
    try {
        const { rows } = await client.query(
            `SELECT * FROM listing_price_opinions
              WHERE listing_id = $1
              ORDER BY created_at DESC
              LIMIT 1`,
            [String(listingId)],
        );
        return rows[0] || null;
    } catch {
        return null;
    }
}

/**
 * Compat wrapper — returns finding or null (within band / no material gap).
 * Prefer computePriceOpinion for new call sites.
 */
async function evaluateAskingPrice(client, input = {}) {
    const opinion = await computePriceOpinion(client, input);
    // Persist when we have a listing id
    if (input.listing_id || input.property_id) {
        await persistPriceOpinion(client, opinion, {
            listing_id: input.listing_id ? String(input.listing_id) : null,
            verification_id: input.verification_id || null,
            pending_listing_id: input.pending_listing_id || null,
            computed_by: input.computed_by || 'anomaly_check',
        });
    }
    return opinion.finding;
}

/**
 * Legacy fetchComps — prices array only (tests / older callers).
 */
async function fetchComps(client, opts) {
    const { comps, scope } = await fetchAttributeComps(client, opts);
    const prices = comps.map((c) => c.price_ngn);
    return { prices, scope, sample_size: prices.length, comps };
}

module.exports = {
    computePriceOpinion,
    persistPriceOpinion,
    getLatestPriceOpinion,
    evaluateAskingPrice,
    opinionToFinding,
    fetchComps,
    fetchAttributeComps,
    fetchSpatialComps,
    summarizePrices,
    parsePriceNg,
    formatNairaCompact,
    formatNairaRange,
    intentToListingType,
    isPriceFindingCode,
    PRICE_FINDING_CODES,
    OPINION_LABEL,
    DISCLAIMER,
    MIN_SAMPLE,
    HIGH_MULT,
    LOW_MULT,
    MATERIAL_GAP_PCT,
};
