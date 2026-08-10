/**
 * PROPABRIDGE — Full CDN Image Migration (Batch Version)
 * Processes a limited number of existing images to stay within connection timeouts.
 *
 * Prefer Twilio heal via POST /admin/media/heal-twilio for Queue breakage.
 * This script rewrites non-CDN/GCS URLs (including Twilio) onto public bucket URLs.
 */

require('dotenv').config();
const { pool } = require('../src/config/database');
const { normalizeImage } = require('../src/services/media/normalizeImage');
const {
    objectPathFromUrl,
    gcsPublicUrl,
    toPublicMediaUrl,
    isBlockedMediaUrl,
} = require('../src/services/media/publicMediaUrl');

const BATCH_SIZE = 5;
const MAX_PER_RUN = 50; // Total to process in this specific execution

async function migrate() {
    console.log(`🚀 Starting CDN Migration Batch (Max ${MAX_PER_RUN})...`);
    const start = Date.now();
    const CDN_PREFIX = `https://${process.env.CDN_DOMAIN || 'cdn.propabridge.com'}/%`;
    const GCS_PREFIX = 'https://storage.googleapis.com/%';

    try {
        // Prioritize Twilio URLs — they break browser <img> and CSP.
        const { rows: mediaItems } = await pool.query(
            `SELECT id, url, property_id FROM property_media
             WHERE url ILIKE '%api.twilio.com%'
                OR (
                    url NOT LIKE $1
                    AND url NOT LIKE $2
                )
             ORDER BY CASE WHEN url ILIKE '%api.twilio.com%' THEN 0 ELSE 1 END, id ASC
             LIMIT $3`,
            [CDN_PREFIX, GCS_PREFIX, MAX_PER_RUN],
        );
        console.log(`[1/2] Found ${mediaItems.length} pending records in property_media.`);

        let mediaMigrated = 0;
        for (let i = 0; i < mediaItems.length; i += BATCH_SIZE) {
            const batch = mediaItems.slice(i, i + BATCH_SIZE);
            const promises = batch.map(async (item) => {
                try {
                    // Fast path: same object already on GCS — rewrite URL without re-downloading
                    const path = objectPathFromUrl(item.url);
                    if (path && !String(item.url).includes('api.twilio.com')) {
                        const gcsUrl = gcsPublicUrl(path);
                        if (gcsUrl !== item.url) {
                            await pool.query(
                                `UPDATE property_media SET url = $1 WHERE id = $2`,
                                [gcsUrl, item.id],
                            );
                            process.stdout.write('.');
                            return true;
                        }
                    }
                    const normalized = await normalizeImage(item.url);
                    const stored = normalized ? toPublicMediaUrl(normalized) || normalized : null;
                    if (stored && stored !== item.url) {
                        await pool.query(
                            `UPDATE property_media SET url = $1 WHERE id = $2`,
                            [stored, item.id],
                        );
                        process.stdout.write('.');
                        return true;
                    }
                } catch (e) {
                    process.stdout.write('x');
                    console.error(`\n  ⚠️ Failed media item ${item.id}:`, e.message);
                }
                return false;
            });

            const results = await Promise.all(promises);
            mediaMigrated += results.filter(Boolean).length;
        }
        console.log(`\n✅ Migrated ${mediaMigrated} records in property_media.`);

        // 2. Process cover_image_url
        if (mediaMigrated < MAX_PER_RUN) {
            const remaining = MAX_PER_RUN - mediaMigrated;
            const { rows: properties } = await pool.query(
                `SELECT id, property_id, cover_image_url FROM properties
                 WHERE cover_image_url IS NOT NULL
                   AND (
                     cover_image_url ILIKE '%api.twilio.com%'
                     OR (
                       cover_image_url NOT LIKE $1
                       AND cover_image_url NOT LIKE $2
                     )
                   )
                 ORDER BY CASE WHEN cover_image_url ILIKE '%api.twilio.com%' THEN 0 ELSE 1 END,
                          updated_at DESC NULLS LAST
                 LIMIT $3`,
                [CDN_PREFIX, GCS_PREFIX, remaining],
            );
            console.log(`[2/2] Found ${properties.length} pending cover images.`);

            let coverMigrated = 0;
            for (let i = 0; i < properties.length; i += BATCH_SIZE) {
                const batch = properties.slice(i, i + BATCH_SIZE);
                const promises = batch.map(async (p) => {
                    try {
                        if (isBlockedMediaUrl(p.cover_image_url)) {
                            const { rows: pm } = await pool.query(
                                `SELECT url FROM property_media
                                 WHERE property_id = $1
                                 ORDER BY position ASC NULLS LAST, id ASC
                                 LIMIT 1`,
                                [p.id],
                            );
                            const fromGallery = pm[0]?.url ? toPublicMediaUrl(pm[0].url) : null;
                            if (fromGallery) {
                                await pool.query(
                                    `UPDATE properties SET cover_image_url = $1 WHERE id = $2`,
                                    [fromGallery, p.id],
                                );
                                process.stdout.write('.');
                                return true;
                            }
                        }
                        const path = objectPathFromUrl(p.cover_image_url);
                        if (path && !String(p.cover_image_url).includes('api.twilio.com')) {
                            const gcsUrl = gcsPublicUrl(path);
                            if (gcsUrl !== p.cover_image_url) {
                                await pool.query(
                                    `UPDATE properties SET cover_image_url = $1 WHERE id = $2`,
                                    [gcsUrl, p.id],
                                );
                                process.stdout.write('.');
                                return true;
                            }
                        }
                        const normalized = await normalizeImage(p.cover_image_url);
                        const stored = normalized ? toPublicMediaUrl(normalized) || normalized : null;
                        if (stored && stored !== p.cover_image_url) {
                            await pool.query(
                                `UPDATE properties SET cover_image_url = $1 WHERE id = $2`,
                                [stored, p.id],
                            );
                            process.stdout.write('.');
                            return true;
                        }
                    } catch (e) {
                        process.stdout.write('x');
                        console.error(`\n  ⚠️ Failed cover image for ${p.property_id}:`, e.message);
                    }
                    return false;
                });

                const results = await Promise.all(promises);
                coverMigrated += results.filter(Boolean).length;
            }
            console.log(`\n✅ Migrated ${coverMigrated} cover images.`);
            mediaMigrated += coverMigrated;
        }

        const duration = ((Date.now() - start) / 1000).toFixed(2);
        console.log(`\n✨ Batch complete in ${duration}s.`);
        console.log(`Total: ${mediaMigrated} images normalized to CDN.`);
        return { migrated: mediaMigrated, durationSec: Number(duration) };
    } catch (err) {
        console.error('\n❌ Migration batch failed:', err.message);
        throw err;
    }
}

module.exports = { migrate };

// CLI only — do not auto-run when required from HTTP (sync-media).
if (require.main === module) {
    migrate()
        .then(() => pool.end())
        .catch(async (err) => {
            console.error(err);
            await pool.end().catch(() => {});
            process.exit(1);
        });
}
