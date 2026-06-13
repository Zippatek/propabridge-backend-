/**
 * PROPABRIDGE — Property ID Generator
 *
 * Format: PB-[3-Letter City Code]-[4-Digit Number]
 * Rules:
 *   - Each city has its own sequential counter, base 1000 (first ID ends in 1001, never 0001)
 *   - 4-digit number is zero-padded only if the sequence reaches 4+ digits naturally (e.g. 1001 stays 1001)
 *   - Example: PB-ABJ-1001, PB-LGS-1001, PB-PHC-1001
 *
 * City Code Registry (3 uppercase letters):
 *   ABJ = Abuja
 *   LGS = Lagos
 *   PHC = Port Harcourt
 *   KAN = Kano
 *   IBM = Ibadan
 *   ENO = Enugu
 *   KDN = Kaduna
 *   BEN = Benin City
 *   MDG = Maiduguri
 *   JOS = Jos
 *
 * Add new cities here as needed.
 */

const { pool } = require('../config/database');

/**
 * Normalise a city name to a 3-letter city code.
 * Returns null if the city is not in the registry.
 * @param {string} cityName
 * @returns {string|null}
 */
function getCityCode(cityName) {
    if (!cityName) return null;
    const CITY_CODES = {
        'abuja': 'ABJ',
        'lagos': 'LGS',
        'port harcourt': 'PHC',
        'kano': 'KAN',
        'ibadan': 'IBM',
        'enugu': 'ENO',
        'kaduna': 'KDN',
        'benin city': 'BEN',
        'maiduguri': 'MDG',
        'jos': 'JOS',
    };
    return CITY_CODES[cityName.toLowerCase().trim()] || null;
}

/**
 * Generate the next property_id for a given 3-letter city code.
 * Queries the DB for the current highest number for that city prefix and increments it.
 * The counter starts at 1000, so the first ID for any city is always XXXX-1001.
 *
 * @param {string} cityCode  - 3-letter uppercase code, e.g. "ABJ"
 * @returns {Promise<string>} - e.g. "PB-ABJ-1001"
 */
async function generatePropertyId(cityCode) {
    if (!cityCode || cityCode.length !== 3) {
        throw new Error(`Invalid city code: "${cityCode}". Must be a 3-letter uppercase string.`);
    }
    const code = cityCode.toUpperCase();
    const prefix = `PB-${code}-`;

    // Find the highest numeric suffix already used for this city prefix in the properties table
    const result = await pool.query(
        `SELECT COALESCE(property_id, details->>'external_property_id') as property_id FROM properties
         WHERE property_id LIKE $1 OR details->>'external_property_id' LIKE $1
         ORDER BY COALESCE(property_id, details->>'external_property_id') DESC
         LIMIT 1`,
        [`${prefix}%`]
    );

    let nextNumber = 1001; // base: 1000 + 1

    if (result.rows.length > 0) {
        const lastId = result.rows[0].property_id; // e.g. "PB-ABJ-1003"
        const parts = lastId.split('-');            // ["PB", "ABJ", "1003"]
        const lastNum = parseInt(parts[2], 10);
        if (!isNaN(lastNum)) {
            nextNumber = lastNum + 1;
        }
    }

    return `${prefix}${nextNumber}`;
}

module.exports = { generatePropertyId, getCityCode };
