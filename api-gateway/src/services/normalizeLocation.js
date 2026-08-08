/**
 * Nigerian address / city normalisation.
 *
 * properties.city often holds a full address line, which breaks comps
 * (priceIntelligence equality match) and neighborhood joins. Split known
 * city tokens out; keep neighbourhood hints when present.
 *
 * Coverage focus: Abuja / Kaduna / Minna / Kontagora (+ major NG cities).
 */

'use strict';

const KNOWN_CITIES = [
    { city: 'Abuja', aliases: ['abuja', 'fct', 'federal capital territory', 'abuja fct'] },
    { city: 'Kaduna', aliases: ['kaduna', 'kaduna state'] },
    { city: 'Minna', aliases: ['minna', 'niger state'] },
    { city: 'Kontagora', aliases: ['kontagora', 'kontogora'] },
    { city: 'Lagos', aliases: ['lagos', 'lagos state', 'ikeja'] },
    { city: 'Kano', aliases: ['kano', 'kano state'] },
    { city: 'Port Harcourt', aliases: ['port harcourt', 'ph', 'rivers', 'rivers state'] },
    { city: 'Ibadan', aliases: ['ibadan', 'oyo', 'oyo state'] },
    { city: 'Enugu', aliases: ['enugu', 'enugu state'] },
    { city: 'Benin City', aliases: ['benin city', 'benin', 'edo', 'edo state'] },
    { city: 'Jos', aliases: ['jos', 'plateau', 'plateau state'] },
];

/** Neighbourhood / district dictionaries — order matters (longer phrases first). */
const NEIGHBOURHOODS_BY_CITY = {
    Abuja: [
        'central business district', 'three arms zone', 'wuse 2', 'wuse ii', 'life camp',
        'games village', 'gwarinpa', 'maitama', 'asokoro', 'wuse', 'jabi', 'lokogoma',
        'katampe', 'apo', 'kubwa', 'guzape', 'garki', 'lifecamp', 'lugbe', 'karu',
        'nyanya', 'jahi', 'kaura', 'dutse', 'mpape', 'utako', 'cbd', 'gudu', 'durumi',
        'galadimawa', 'gwagwalada', 'kuje', 'bwari', 'karshi', 'iddo', 'pyakasa',
        'sabo', 'dei-dei', 'dei dei', 'orozo',
    ],
    Kaduna: [
        'barnawa', 'ungwan rimi', 'ungwar rimi', 'malali', 'sabo', 'kakuri', 'sabon tasha',
        'narayi', 'rigasa', 'ungwan shanu', 'kabala costain', 'kabala', 'goron dutse',
        'television', 'nassarawa', 'rigachikun', 'chikun',
    ],
    Minna: [
        'tura', 'bosso', 'maikunkele', 'chidogo', 'sauka kahuta', 'm.i. wushishi',
        'kpakungu', 'tunga', 'f layout', 'mobil', 'barkin sale',
    ],
    Kontagora: [
        'tudun wada', 'nagwamatse', 'old airport', 'sabon gari', 'ungwan sarki',
    ],
};

function fold(s) {
    return String(s || '')
        .toLowerCase()
        .replace(/[^\w\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function titleCaseNeighbourhood(n) {
    return n
        .split(' ')
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ')
        .replace(/\bIi\b/, 'II')
        .replace(/\bCbd\b/, 'CBD')
        .replace(/\bM\.i\./i, 'M.I.');
}

function matchKnownCity(raw) {
    const f = fold(raw);
    if (!f) return null;
    // Prefer longer / more specific aliases first (Kontagora before bare "niger")
    const ranked = [];
    for (const row of KNOWN_CITIES) {
        for (const alias of row.aliases) {
            ranked.push({ city: row.city, alias, len: alias.length });
        }
    }
    ranked.sort((a, b) => b.len - a.len);
    for (const row of ranked) {
        const alias = row.alias;
        if (f === alias || f.endsWith(` ${alias}`) || f.startsWith(`${alias} `) || f.includes(`, ${alias}`)) {
            return row.city;
        }
    }
    return null;
}

function guessNeighbourhood(raw, city) {
    const f = fold(raw);
    if (!f) return null;
    const lists = [];
    if (city && NEIGHBOURHOODS_BY_CITY[city]) lists.push(NEIGHBOURHOODS_BY_CITY[city]);
    if (!city || city === 'Abuja') lists.push(NEIGHBOURHOODS_BY_CITY.Abuja);
    const seen = new Set();
    for (const list of lists) {
        // Longer phrases first
        const ordered = [...list].sort((a, b) => b.length - a.length);
        for (const n of ordered) {
            if (seen.has(n)) continue;
            seen.add(n);
            if (f.includes(n)) return titleCaseNeighbourhood(n);
        }
    }
    return null;
}

/**
 * Adjacent / same-corridor hints for surveyor location adjustments.
 * Same key = same corridor; shared membership = adjacent.
 */
const CORRIDORS = {
    Abuja: {
        'prime_central': ['Maitama', 'Asokoro', 'Wuse', 'Wuse 2', 'Wuse II', 'Guzape', 'Jabi', 'Utako', 'CBD', 'Central Business District'],
        'life_camp_west': ['Life Camp', 'Lifecamp', 'Gwarinpa', 'Kaura', 'Jahi', 'Katampe'],
        'lokogoma_south': ['Lokogoma', 'Galadimawa', 'Games Village', 'Gudu', 'Durumi', 'Apo'],
        'kubwa_bwari': ['Kubwa', 'Bwari', 'Dutse', 'Mpape'],
        'karu_east': ['Karu', 'Nyanya', 'Orozo', 'Karshi'],
        'gwagwalada': ['Gwagwalada', 'Kuje', 'Iddo'],
        'lugbe_airport': ['Lugbe', 'Pyakasa', 'Dei-Dei', 'Dei Dei', 'Sabo'],
    },
};

function corridorOf(city, neighbourhood) {
    if (!city || !neighbourhood) return null;
    const map = CORRIDORS[city];
    if (!map) return null;
    const f = fold(neighbourhood);
    for (const [key, names] of Object.entries(map)) {
        if (names.some((n) => fold(n) === f || f.includes(fold(n)))) return key;
    }
    return null;
}

/**
 * locationRelation: same_neighbourhood | same_estate | same_corridor | same_city | unknown
 */
function locationRelation(subject, peer) {
    const sCity = fold(subject.city);
    const pCity = fold(peer.city);
    if (sCity && pCity && sCity !== pCity) return 'different_city';

    const sEst = fold(subject.estate_name);
    const pEst = fold(peer.estate_name);
    if (sEst && pEst && sEst === pEst) return 'same_estate';

    const sN = fold(subject.neighborhood || subject.neighbourhood || subject.area);
    const pN = fold(peer.neighborhood || peer.neighbourhood || peer.area || peer.area_name);
    if (sN && pN && (sN === pN || sN.includes(pN) || pN.includes(sN))) return 'same_neighbourhood';

    const sCorr = corridorOf(subject.city, subject.neighborhood || subject.neighbourhood);
    const pCorr = corridorOf(peer.city, peer.neighborhood || peer.neighbourhood || peer.area_name);
    if (sCorr && pCorr && sCorr === pCorr) return 'same_corridor';

    if (sCity && pCity && sCity === pCity) return 'same_city';
    return 'unknown';
}

/**
 * Parse a polluted city / address blob into structured parts.
 * @returns {{ city: string|null, neighbourhood: string|null, address_line: string|null, raw: string }}
 */
function parseCityAndAddress(rawCity, rawAddress) {
    const cityIn = String(rawCity || '').trim();
    const addrIn = String(rawAddress || '').trim();
    const combined = [cityIn, addrIn].filter(Boolean).join(', ');

    let city = matchKnownCity(cityIn) || matchKnownCity(addrIn) || matchKnownCity(combined);
    const neighbourhood =
        guessNeighbourhood(combined, city) ||
        guessNeighbourhood(cityIn, city) ||
        guessNeighbourhood(addrIn, city);

    let address_line = addrIn || null;
    if (cityIn && (cityIn.includes(',') || cityIn.length > 40 || /\bstreet\b|\bclose\b|\bcrescent\b|\broad\b/i.test(cityIn))) {
        if (!address_line) address_line = cityIn;
        if (!city) city = matchKnownCity(cityIn);
    }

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
 * Also backfills neighborhood / area when we can extract a district hint.
 */
async function healPropertyCities(pool, { limit = 500 } = {}) {
    const client = await pool.connect();
    const stats = { scanned: 0, updated: 0, skipped: 0 };
    try {
        const { rows } = await client.query(
            `SELECT id, property_id, city, address, area, neighborhood, neighbourhood, location
               FROM properties
              WHERE deleted_at IS NULL
                AND city IS NOT NULL
                AND (
                      length(city) > 40
                   OR city LIKE '%,%'
                   OR city ~* '(street|close|crescent|road|avenue|drive)'
                   OR (
                        LOWER(TRIM(city)) NOT IN (
                          'abuja','kaduna','minna','kontagora','lagos','kano',
                          'port harcourt','ibadan','enugu','benin city','jos'
                        )
                        AND length(city) > 12
                      )
                )
              ORDER BY updated_at DESC NULLS LAST
              LIMIT $1`,
            [limit],
        );
        stats.scanned = rows.length;
        for (const row of rows) {
            const parsed = parseCityAndAddress(
                row.city,
                [row.address, row.location, row.area, row.neighborhood, row.neighbourhood]
                    .filter(Boolean)
                    .join(', '),
            );
            const cityClean = parsed.city && fold(parsed.city) !== fold(row.city);
            const needHood =
                parsed.neighbourhood &&
                !String(row.neighborhood || '').trim() &&
                !String(row.neighbourhood || '').trim() &&
                !String(row.area || '').trim();

            if (!cityClean && !needHood) {
                stats.skipped += 1;
                continue;
            }
            const nextAddress = row.address && String(row.address).trim()
                ? row.address
                : parsed.address_line;
            const nextArea = row.area && String(row.area).trim()
                ? row.area
                : parsed.neighbourhood;
            const nextNeighborhood =
                (row.neighborhood && String(row.neighborhood).trim()) ||
                (row.neighbourhood && String(row.neighbourhood).trim()) ||
                parsed.neighbourhood ||
                null;

            await client.query(
                `UPDATE properties
                    SET city = COALESCE($2, city),
                        address = COALESCE($3, address),
                        area = COALESCE($4, area),
                        neighborhood = COALESCE($5, neighborhood),
                        neighbourhood = COALESCE($5, neighbourhood),
                        updated_at = NOW()
                  WHERE id = $1`,
                [
                    row.id,
                    cityClean ? parsed.city : null,
                    nextAddress,
                    nextArea,
                    nextNeighborhood,
                ],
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

function normalizeSubjectLocation(input = {}) {
    const parsed = parseCityAndAddress(
        input.city,
        [input.address_line, input.address, input.location, input.neighborhood, input.neighbourhood, input.area]
            .filter(Boolean)
            .join(', '),
    );
    const neighborhood =
        String(input.neighborhood || input.neighbourhood || '').trim() ||
        parsed.neighbourhood ||
        String(input.area || '').trim() ||
        null;
    return {
        city: parsed.city || String(input.city || '').trim() || null,
        neighborhood,
        address_line: parsed.address_line || input.address_line || input.address || null,
    };
}

module.exports = {
    KNOWN_CITIES,
    NEIGHBOURHOODS_BY_CITY,
    CORRIDORS,
    parseCityAndAddress,
    healPropertyCities,
    cityForComps,
    normalizeCity,
    matchKnownCity,
    guessNeighbourhood,
    locationRelation,
    corridorOf,
    normalizeSubjectLocation,
    fold,
};
