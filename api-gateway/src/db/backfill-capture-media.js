/**
 * Global capture → gallery backfill.
 *
 * Earlier attempts (migrations 074/075) were no-ops because they filtered on
 * `authenticated_captures.status = 'completed'` while the column's CHECK
 * constraint only ever allows 'complete', and because 074 additionally required
 * `property_media.source IS NULL` after migration 063 had already rewritten
 * every NULL source to 'legacy'.
 *
 * This runs on every boot and is safe to repeat:
 *   - it only ever appends rows whose URL is not already on the property,
 *   - new rows land after MAX(position) so an existing cover never moves,
 *   - the relabel touches only rows whose URL is literally a capture shot URL.
 *
 * The join is deliberately narrow. `authenticated_captures.listing_id` holds the
 * text form of `properties.id` everywhere it is written; a listing_id that is
 * not all digits is matched against `properties.property_id` instead. A shot
 * that resolves to zero or more than one property is counted and skipped rather
 * than guessed at.
 */

const { pool } = require('../config/database');

/**
 * One row per (capture, shot url) for finished captures.
 *
 * `status = 'complete'` is the normal marker, but some sessions carry a
 * completed_at and a full set of shots while their status was never advanced —
 * Nieltrac Brook (PB-ABJ-58628) is one: completed_at 2026-09-15, eight shots,
 * a certificate issued off it, status still 'pending'. Those are included only
 * when Propabridge actually issued an authenticated-capture certificate for the
 * listing, which is an explicit human/system acceptance of the capture rather
 * than a guess about a half-finished session.
 */
const SHOTS = `
    SELECT ac.id         AS capture_id,
           ac.listing_id AS listing_id,
           shot->>'url'  AS url
      FROM authenticated_captures ac
      CROSS JOIN LATERAL jsonb_array_elements(
          CASE jsonb_typeof(ac.shots) WHEN 'array' THEN ac.shots ELSE '[]'::jsonb END
      ) AS shot
     WHERE shot->>'url' ~* '^https?://'
       AND (
           ac.status = 'complete'
           OR (
               ac.completed_at IS NOT NULL
               AND EXISTS (
                   SELECT 1 FROM verification_os_certificates c
                    WHERE c.listing_id = ac.listing_id
                      AND c.coverage->>'authenticated_capture' = 'true'
               )
           )
       )
`;

/** Shot URLs that resolve to exactly one property. */
const RESOLVED = `
    SELECT s.capture_id,
           s.url,
           MIN(p.id) AS property_id
      FROM (${SHOTS}) s
      JOIN properties p
        ON (s.listing_id ~ '^[0-9]+$' AND p.id::text = s.listing_id)
        OR (s.listing_id !~ '^[0-9]+$' AND p.property_id = s.listing_id)
     GROUP BY s.capture_id, s.url
    HAVING COUNT(DISTINCT p.id) = 1
`;

async function backfillCaptureMedia() {
    const client = await pool.connect();
    try {
        const { rows: guardRows } = await client.query(`
            SELECT
                to_regclass('public.authenticated_captures') IS NOT NULL AS have_captures,
                to_regclass('public.property_media')         IS NOT NULL AS have_media,
                EXISTS (
                    SELECT 1 FROM information_schema.columns
                     WHERE table_name = 'property_media' AND column_name = 'source'
                ) AS have_source
        `);
        const guard = guardRows[0] || {};
        if (!guard.have_captures || !guard.have_media || !guard.have_source) {
            return { ok: false, skipped: 'schema_not_ready' };
        }

        // 1. Relabel gallery rows that are capture evidence but were never
        //    marked as such, so the badge can key off `source` alone.
        const relabelled = await client.query(`
            UPDATE property_media pm
               SET source     = 'capture',
                   capture_id = COALESCE(pm.capture_id, r.capture_id),
                   public_ok  = TRUE
              FROM (${RESOLVED}) r
             WHERE pm.property_id = r.property_id
               AND pm.url = r.url
               AND (pm.source IS DISTINCT FROM 'capture'
                    OR COALESCE(pm.public_ok, FALSE) = FALSE)
        `);

        // 2. Append capture photos that never made it into the gallery at all.
        //    Positions start after the current max so covers never move.
        const inserted = await client.query(`
            WITH missing AS (
                SELECT DISTINCT ON (r.property_id, r.url)
                       r.property_id, r.url, r.capture_id
                  FROM (${RESOLVED}) r
                 WHERE NOT EXISTS (
                     SELECT 1 FROM property_media pm
                      WHERE pm.property_id = r.property_id AND pm.url = r.url
                 )
                 ORDER BY r.property_id, r.url, r.capture_id
            ),
            base AS (
                SELECT m.property_id,
                       COALESCE(MAX(COALESCE(pm.position, 0)), -1) AS max_pos
                  FROM missing m
                  LEFT JOIN property_media pm ON pm.property_id = m.property_id
                 GROUP BY m.property_id
            )
            INSERT INTO property_media (property_id, url, position, source, capture_id, public_ok)
            SELECT m.property_id,
                   m.url,
                   base.max_pos + (ROW_NUMBER() OVER (PARTITION BY m.property_id ORDER BY m.url))::int,
                   'capture',
                   m.capture_id,
                   TRUE
              FROM missing m
              JOIN base ON base.property_id = m.property_id
        `);

        const { rows: statRows } = await client.query(`
            SELECT
                (SELECT COUNT(DISTINCT property_id) FROM property_media WHERE source = 'capture')
                    AS properties_with_capture_media,
                (SELECT COUNT(*) FROM property_media WHERE source = 'capture')
                    AS capture_media_rows,
                (SELECT COUNT(*) FROM (${SHOTS}) s
                  WHERE NOT EXISTS (
                      SELECT 1 FROM properties p
                       WHERE (s.listing_id ~ '^[0-9]+$' AND p.id::text = s.listing_id)
                          OR (s.listing_id !~ '^[0-9]+$' AND p.property_id = s.listing_id)
                  )) AS unresolved_shots,
                (SELECT COUNT(DISTINCT capture_id) FROM (${SHOTS}) s2)
                    AS completed_captures
        `);
        const s = statRows[0] || {};

        return {
            ok: true,
            relabelled: relabelled.rowCount || 0,
            inserted: inserted.rowCount || 0,
            completedCaptures: Number(s.completed_captures || 0),
            propertiesWithCaptureMedia: Number(s.properties_with_capture_media || 0),
            captureMediaRows: Number(s.capture_media_rows || 0),
            unresolvedShots: Number(s.unresolved_shots || 0),
        };
    } catch (e) {
        return { ok: false, error: e.message };
    } finally {
        client.release();
    }
}

module.exports = { backfillCaptureMedia };
