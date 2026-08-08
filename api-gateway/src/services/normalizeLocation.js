/**
 * Nigerian address / city normalisation.
 *
 * properties.city often holds a full address line, which breaks comps
 * (priceIntelligence equality match) and neighborhood joins. Split known
 * city tokens out; keep neighbourhood hints when present.
 */

'use strict';

const KNOWN_CITIES = [
    { city: 'Abuja', aliases: ['abuja', 'fct', 'federal capital territory', 'abuja fct'] },
    { city: 'Kaduna', aliases: ['kaduna', 'kaduna state'] },
    { city: 'Minna', aliases: ['minna', 'niger state', 'niger'] },
    { city: 'Lagos', aliases: ['lagos', 'lagos state', 'ikeja'] },
    { city: 'Kano', aliases: ['kano', 'kano state'] },
    { city: 'Port Harcourt', aliases: ['port harcourt', 'ph', 'rivers', 'rivers state'] },
    { city: 'Ibadan', aliases: ['ibadan', 'oyo', 'oyo state'] },
    { city: 'Enugu', aliases: ['enugu', 'enugu state'] },
    { city: 'Benin City', aliases: ['benin city', 'benin', 'edo', 'edo state'] },
    { city: 'Jos', aliases: ['jos', 'plateau', 'plateau state'] },
];

const ABUJA_NEIGHBOURHOODS = [
    'gwarinpa', 'maitama', 'asokoro', 'wuse 2', 'wuse ii', 'wuse', 'jabi', 'lokogoma',
    'katampe', 'apo', 'kubwa', 'guzape', 'garki', 'lifecamp', 'life camp', 'lugbe',
    'karu', 'nyanya', 'jahi', 'kaura', 'dutse', 'mpape', 'utako', 'central business district',
    'cbd', 'three arms zone', 'gudu', 'durumi', 'galadimawa', 'games village',
];

function fold(s) {
    return String(s || '')
        .toLowerCase()
        .replace(/[^\w\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function matchKnownCity(raw) {
    const f = fold(raw);
    if (!f) return null;
    for (const row of KNOWN_CITIES) {
        for (const alias of row.aliases) {
            if (f === alias || f.endsWith(` ${alias}`) || f.startsWith(`${alias} `) || f.includes(`, ${alias}`)) {
                return row.city;
            }
        }
    }
    return null;
}

function guessNeighbourhood(raw, city) {
    const f = fold(raw);
    if (!f) return null;
    if (city === 'Abuja' || !city) {
        for (const n of ABUJA_NEIGHBOURHOODS) {
            if (f.includes(n)) {
                return n.split(' ').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
                    .replace(/\bIi\b/, 'II')
                    .replace(/\bCbd\b/, 'CBD');
            }
        }
    }
    return null;
}

/**
 * Parse a polluted city / address blob into structured parts.
 * @returns {{ city: string|null, neighbourhood: string|null, address_line: string|null, raw: string }}
 */
function parseCityAndAddress(rawCity, rawAddress) {
    const cityIn = String(rawCity || '').trim();
    const addrIn = String(rawAddress || '').trim();
    const combined = cityIn || addrIn;

    let city = matchKnownCity(cityIn) || matchKnownCity(addrIn) || matchKnownCity(combined);
    const neighbourhood = guessNeighbourhood(combined, city);

    let address_line = addrIn || null;
    // If city column held a full address, move it to address_line when empty.
    if (cityIn && (cityIn.includes(',') || cityIn.length > 40 || /\bstreet\b|\bclose\b|\bcrescent\b|\broad\b/i.test(cityIn))) {
        if (!address_line) address_line = cityIn;
        if (!city) city = matchKnownCity(cityIn);
    }

    // If city is still a long blob after match, keep only the known city token.
    if (city && cityIn && cityIn.length > 24 && fold(cityIn) !== fold(city)) {
        if (!address_line) address_line = cityIn;
    }

    return {
        city: city || (cityIn && cityIn.length <= 40 && !cityIn.includes(',') ? cityIn : null),
        neighbourhood,
        address_line,
        raw: combined,
    };
}

/**
 * One-shot heal: fix properties.city that contain full addresses.
 * Safe: only writes when we can confidently extract a known city.
 */
async function healPropertyCities(pool, { limit = 500 } = {}) {
    const client = await pool.connect();
    const stats = { scanned: 0, updated: 0, skipped: 0 };
    try {
        const { rows } = await client.query(
            `SELECT id, property_id, city, address, area
               FROM properties
              WHERE deleted_at IS NULL
                AND city IS NOT NULL
                AND (
                      length(city) > 40
                   OR city LIKE '%,%'
                   OR city ~* '(street|close|crescent|road|avenue|drive)'
                )
              ORDER BY updated_at DESC NULLS LAST
              LIMIT $1`,
            [limit],
        );
        stats.scanned = rows.length;
        for (const row of rows) {
            const parsed = parseCityAndAddress(row.city, row.address);
            if (!parsed.city || fold(parsed.city) === fold(row.city)) {
                stats.skipped += 1;
                continue;
            }
            const nextAddress = row.address && String(row.address).trim()
                ? row.address
                : parsed.address_line;
            const nextArea = row.area && String(row.area).trim()
                ? row.area
                : parsed.neighbourhood;
            await client.query(
                `UPDATE properties
                    SET city = $2,
                        address = COALESCE($3, address),
                        area = COALESCE($4, area),
                        updated_at = NOW()
                  WHERE id = $1`,
                [row.id, parsed.city, nextAddress, nextArea],
            );
            stats.updated += 1;
        }
        return stats;
    } finally {
        client.release();
    }
}

function cityForComps(rawCity, rawAddress) {
    const parsed = parseCityAndAddress(rawCity, rawAddress);
    return parsed.city || String(rawCity || '').trim() || null;
}

/** Shared alias for price-intelligence / comps agents — prefer this entrypoint. */
const normalizeCity = cityForComps;

module.exports = {
    KNOWN_CITIES,
    parseCityAndAddress,
    healPropertyCities,
    cityForComps,
    normalizeCity,
    matchKnownCity,
};
