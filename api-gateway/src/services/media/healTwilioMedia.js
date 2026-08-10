/**
 * Heal Twilio Media URLs still stored on properties (cover / images JSONB)
 * and any legacy property_media rows that slipped past the CHECK constraint.
 */

const { pool } = require('../../config/database');
const { normalizeImage } = require('./normalizeImage');
const { toPublicMediaUrl, isCanonicalMediaUrl } = require('./publicMediaUrl');

const TWILIO_LIKE = '%api.twilio.com%';

async function normalizeOne(url) {
    if (!url || typeof url !== 'string') return null;
    if (!url.includes('api.twilio.com')) {
        const pub = toPublicMediaUrl(url);
        return pub && isCanonicalMediaUrl(pub) ? pub : null;
    }
    const normalized = await normalizeImage(url);
    return normalized ? toPublicMediaUrl(normalized) || normalized : null;
}

/**
 * @param {{ limit?: number }} [opts]
 * @returns {Promise<{ healed: number, failed: number, skipped: number, details: object[] }>}
 */
async function healTwilioMediaUrls(opts = {}) {
    const limit = Math.min(Math.max(parseInt(String(opts.limit || 40), 10) || 40, 1), 200);
    const details = [];
    let healed = 0;
    let failed = 0;
    let skipped = 0;

    // 1) property_media with Twilio URLs (legacy / NOT VALID constraint)
    const { rows: mediaRows } = await pool.query(
        `SELECT id, property_id::text AS property_id, url
         FROM property_media
         WHERE url ILIKE $1
         ORDER BY id ASC
         LIMIT $2`,
        [TWILIO_LIKE, limit],
    );

    for (const row of mediaRows) {
        try {
            const stored = await normalizeOne(row.url);
            if (!stored || stored === row.url) {
                skipped += 1;
                details.push({ kind: 'property_media', id: row.id, status: 'skipped' });
                continue;
            }
            await pool.query(`UPDATE property_media SET url = $1 WHERE id = $2`, [stored, row.id]);
            healed += 1;
            details.push({
                kind: 'property_media',
                id: row.id,
                property_id: row.property_id,
                status: 'healed',
                from: row.url.slice(0, 80),
                to: stored,
            });
        } catch (err) {
            failed += 1;
            details.push({
                kind: 'property_media',
                id: row.id,
                status: 'failed',
                error: err.message,
            });
        }
    }

    const remaining = limit - (healed + failed + skipped);

    // 2) cover_image_url
    if (remaining > 0) {
        const { rows: covers } = await pool.query(
            `SELECT id::text AS id, cover_image_url
             FROM properties
             WHERE cover_image_url ILIKE $1
             ORDER BY updated_at DESC NULLS LAST
             LIMIT $2`,
            [TWILIO_LIKE, remaining],
        );
        for (const row of covers) {
            try {
                const stored = await normalizeOne(row.cover_image_url);
                if (!stored || stored === row.cover_image_url) {
                    skipped += 1;
                    details.push({ kind: 'cover', id: row.id, status: 'skipped' });
                    continue;
                }
                await pool.query(
                    `UPDATE properties SET cover_image_url = $1, updated_at = NOW() WHERE id::text = $2`,
                    [stored, row.id],
                );
                // Also ensure property_media has the healed URL
                try {
                    const { rows: exists } = await pool.query(
                        `SELECT 1 FROM property_media WHERE property_id::text = $1 AND url = $2 LIMIT 1`,
                        [row.id, stored],
                    );
                    if (!exists.length) {
                        await pool.query(
                            `INSERT INTO property_media (property_id, url, position)
                             VALUES ($1, $2, 0)
                             ON CONFLICT DO NOTHING`,
                            [row.id, stored],
                        );
                    }
                } catch {
                    /* CHECK / schema — non-fatal */
                }
                healed += 1;
                details.push({
                    kind: 'cover',
                    id: row.id,
                    status: 'healed',
                    to: stored,
                });
            } catch (err) {
                failed += 1;
                details.push({ kind: 'cover', id: row.id, status: 'failed', error: err.message });
            }
        }
    }

    // 3) properties.images JSONB containing Twilio strings
    const remaining2 = limit - (healed + failed + skipped);
    if (remaining2 > 0) {
        const { rows: withImages } = await pool.query(
            `SELECT id::text AS id, images
             FROM properties
             WHERE images IS NOT NULL
               AND images::text ILIKE $1
             ORDER BY updated_at DESC NULLS LAST
             LIMIT $2`,
            [TWILIO_LIKE, remaining2],
        );
        for (const row of withImages) {
            try {
                const raw = Array.isArray(row.images) ? row.images : [];
                const next = [];
                let changed = false;
                for (const img of raw) {
                    const u =
                        typeof img === 'string'
                            ? img
                            : img && typeof img === 'object'
                              ? String(img.url || img.src || '')
                              : '';
                    if (!u) continue;
                    if (u.includes('api.twilio.com')) {
                        const stored = await normalizeOne(u);
                        if (stored) {
                            next.push(stored);
                            changed = true;
                        }
                        // drop unhealable Twilio URLs
                        else changed = true;
                    } else {
                        next.push(u);
                    }
                }
                if (!changed) {
                    skipped += 1;
                    details.push({ kind: 'images', id: row.id, status: 'skipped' });
                    continue;
                }
                await pool.query(
                    `UPDATE properties SET images = $2::jsonb, updated_at = NOW() WHERE id::text = $1`,
                    [row.id, JSON.stringify(next)],
                );
                healed += 1;
                details.push({ kind: 'images', id: row.id, status: 'healed', count: next.length });
            } catch (err) {
                failed += 1;
                details.push({ kind: 'images', id: row.id, status: 'failed', error: err.message });
            }
        }
    }

    return { healed, failed, skipped, details };
}

module.exports = { healTwilioMediaUrls, normalizeOne };
