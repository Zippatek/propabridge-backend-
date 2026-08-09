/**
 * Bulk / scheduled geo recheck for pinned listings still provisional or
 * missing spatial coverage. Safe rate limits — never holds one DB txn across
 * Gemini / Earth Engine I/O.
 */

'use strict';

const verification = require('./verification');

async function withSavepoint(client, name, fn) {
    const sp = String(name || 'sp').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 40);
    await client.query(`SAVEPOINT ${sp}`);
    try {
        const result = await fn();
        await client.query(`RELEASE SAVEPOINT ${sp}`);
        return result;
    } catch (e) {
        try { await client.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch { /* ignore */ }
        try { await client.query(`RELEASE SAVEPOINT ${sp}`); } catch { /* ignore */ }
        throw e;
    }
}

const DEFAULT_LIMIT = Math.max(1, Number(process.env.GEO_BATCH_LIMIT) || 12);
const DEFAULT_CONCURRENCY = Math.max(1, Number(process.env.GEO_BATCH_CONCURRENCY) || 1);
const MIN_GAP_MS = Math.max(0, Number(process.env.GEO_BATCH_GAP_MS) || 1500);

let _running = false;

async function selectCandidates(pool, { limit = DEFAULT_LIMIT } = {}) {
    const { rows } = await pool.query(
        `SELECT p.property_id AS listing_id,
                p.id AS property_pk,
                p.latitude,
                p.longitude,
                lv.id AS verification_id,
                lv.trust_score_band,
                lv.detected_built_footprint_sqm,
                lv.model_confidence,
                lv.satellite_vision_at,
                lv.footprint_check_at
           FROM properties p
           LEFT JOIN LATERAL (
                SELECT *
                  FROM listing_verifications lv2
                 WHERE lv2.listing_id = p.property_id
                    OR lv2.listing_id = p.id::text
                 ORDER BY lv2.updated_at DESC NULLS LAST
                 LIMIT 1
           ) lv ON TRUE
          WHERE p.deleted_at IS NULL
            AND p.latitude IS NOT NULL
            AND p.longitude IS NOT NULL
            AND p.latitude BETWEEN 4 AND 14
            AND p.longitude BETWEEN 2.5 AND 15
            AND (
                  lv.id IS NULL
               OR lv.trust_score_band IS NULL
               OR lv.trust_score_band = 'provisional'
               OR lv.detected_built_footprint_sqm IS NULL
               OR lv.model_confidence IS NULL
               OR lv.model_confidence = 0
            )
            AND (
                  lv.satellite_vision_at IS NULL
               OR lv.satellite_vision_at < NOW() - INTERVAL '7 days'
               OR lv.footprint_check_at IS NULL
               OR lv.footprint_check_at < NOW() - INTERVAL '7 days'
            )
          ORDER BY
            CASE WHEN lv.trust_score_band = 'provisional' OR lv.trust_score_band IS NULL THEN 0 ELSE 1 END,
            COALESCE(lv.updated_at, p.updated_at) ASC NULLS FIRST
          LIMIT $1`,
        [limit],
    );
    return rows;
}

async function recheckOne(pool, row) {
    const listingId = row.listing_id || String(row.property_pk);
    const client = await pool.connect();
    let verificationId = row.verification_id;
    const out = {
        listing_id: listingId,
        verification_id: verificationId,
        footprint: null,
        satellite: null,
        sentinel: null,
        trust: null,
        error: null,
    };
    try {
        await client.query('BEGIN');
        if (!verificationId) {
            verificationId = await verification.ensureVerificationRow(client, listingId);
            out.verification_id = verificationId;
        }
        if (!verificationId) {
            await client.query('ROLLBACK');
            out.error = 'no_verification_row';
            return out;
        }

        try {
            out.footprint = await withSavepoint(client, 'sp_batch_fp', () =>
                verification.runOpenBuildingsCheck(client, verificationId),
            );
        } catch (e) {
            out.footprint = { status: 'error', note: e.message };
        }
        await client.query('COMMIT');
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch { /* ignore */ }
        out.error = e.message;
        return out;
    } finally {
        client.release();
    }

    // Satellite outside open txn (Gemini + Maps I/O).
    try {
        let satelliteResult = await verification.analyzeSatelliteVision(pool, verificationId);
        if (satelliteResult && satelliteResult.status === 'complete') {
            const writeClient = await pool.connect();
            try {
                await writeClient.query('BEGIN');
                satelliteResult = await verification.persistSatelliteVisionResult(
                    writeClient,
                    verificationId,
                    satelliteResult,
                );
                await writeClient.query('COMMIT');
            } catch (e) {
                try { await writeClient.query('ROLLBACK'); } catch { /* ignore */ }
                satelliteResult = { status: 'error', note: e.message };
            } finally {
                writeClient.release();
            }
        }
        out.satellite = satelliteResult;
    } catch (e) {
        out.satellite = { status: 'error', note: e.message };
    }

    // Sentinel (land/off-plan only — batch uses force=false).
    try {
        const sentClient = await pool.connect();
        try {
            await sentClient.query('BEGIN');
            out.sentinel = await withSavepoint(sentClient, 'sp_batch_sent', () =>
                verification.runSentinelTemporalCheck(sentClient, verificationId, { force: false }),
            );
            out.trust = await verification.computeTrustScore(sentClient, verificationId);
            await sentClient.query('COMMIT');
        } catch (e) {
            try { await sentClient.query('ROLLBACK'); } catch { /* ignore */ }
            out.sentinel = { status: 'error', note: e.message };
        } finally {
            sentClient.release();
        }
    } catch (e) {
        out.sentinel = { status: 'error', note: e.message };
    }

    // Soft AI auto-notify — never fail the batch on Twilio.
    try {
        const ops = require('./intakeSellerOps');
        out.auto_whatsapp = await ops.maybeAutoNotifyVerificationProblems({
            listingId,
            verificationId,
            trigger: 'geo_batch',
        });
    } catch (e) {
        out.auto_whatsapp = { ok: false, skipped: false, error: e.message };
    }

    return out;
}

async function runProvisionalGeoBatch(pool, {
    limit = DEFAULT_LIMIT,
    concurrency = DEFAULT_CONCURRENCY,
    gapMs = MIN_GAP_MS,
} = {}) {
    if (_running) {
        return { status: 'busy', note: 'A geo batch is already running on this instance' };
    }
    _running = true;
    const started = Date.now();
    const results = [];
    try {
        const candidates = await selectCandidates(pool, { limit });
        for (let i = 0; i < candidates.length; i += concurrency) {
            const slice = candidates.slice(i, i + concurrency);
            const chunk = await Promise.all(slice.map((row) => recheckOne(pool, row)));
            results.push(...chunk);
            if (i + concurrency < candidates.length && gapMs > 0) {
                await new Promise((r) => setTimeout(r, gapMs));
            }
        }
        const ok = results.filter((r) => !r.error && r.trust).length;
        return {
            status: 'complete',
            candidates: candidates.length,
            processed: results.length,
            scored: ok,
            elapsed_ms: Date.now() - started,
            results: results.map((r) => ({
                listing_id: r.listing_id,
                trust_score: r.trust?.trust_score ?? null,
                trust_score_band: r.trust?.trust_score_band ?? null,
                footprint_status: r.footprint?.status || (r.footprint?.available === false ? 'unavailable' : 'ok'),
                satellite_status: r.satellite?.status || null,
                sentinel_status: r.sentinel?.status || null,
                error: r.error,
            })),
        };
    } catch (e) {
        return { status: 'error', note: e.message, results, elapsed_ms: Date.now() - started };
    } finally {
        _running = false;
    }
}

function isBatchRunning() {
    return _running;
}

module.exports = {
    runProvisionalGeoBatch,
    selectCandidates,
    isBatchRunning,
};
