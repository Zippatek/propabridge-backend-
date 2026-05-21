const { pool } = require('../../config/database');
const { toPublicMediaUrl, isBlockedMediaUrl } = require('./publicMediaUrl');

/**
 * Pick a representative listing cover for a neighborhood catalog name.
 * @param {string} neighborhoodName
 * @returns {Promise<string|null>}
 */
async function listingCoverForNeighborhood(neighborhoodName) {
    const name = String(neighborhoodName || '').trim();
    if (!name) return null;

    const { rows } = await pool.query(
        `SELECT cover_image_url
         FROM properties
         WHERE LOWER(TRIM(COALESCE(neighborhood, ''))) = LOWER(TRIM($1))
           AND cover_image_url IS NOT NULL
           AND TRIM(cover_image_url) <> ''
         ORDER BY featured DESC NULLS LAST, updated_at DESC NULLS LAST
         LIMIT 1`,
        [name],
    );

    const raw = rows[0]?.cover_image_url;
    if (!raw || isBlockedMediaUrl(raw)) return null;
    const url = toPublicMediaUrl(raw);
    return url && url.startsWith('http') ? url : null;
}

module.exports = { listingCoverForNeighborhood };
