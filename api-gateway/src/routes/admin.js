const express = require('express');
const https = require('https');
const router = express.Router();
const { pool } = require('../config/database');
const { normalizeListingType } = require('../utils/normalizeListingType');
const { normalizePropertyType } = require('../utils/normalizePropertyType');
const verification = require('../services/verification');
const { CDN_DOMAIN, uploadToCDN } = require('../services/media/uploadToCDN');
const { toPublicMediaUrl } = require('../services/media/publicMediaUrl');
const { listKeys, deleteObject, listingsBucket, publicUrlForKey } = require('../services/media/objectStore');
const { fetchOsmBuildings, mergeFootprints } = require('../services/overpass');
const { generatePropertyId, getCityCode } = require('../utils/propertyId');
const multer = require('multer');
const csv = require('csv-parser');
const fs = require('fs');
const upload = multer({ dest: '/tmp/csv-uploads/' });
const uploadMem = multer({ storage: multer.memoryStorage() });

// POST /admin/upload-image
// General-purpose image upload for the admin dashboard (e.g., properties)
router.post('/upload-image', verifyAdminRole, uploadMem.single('file'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ detail: 'No file uploaded' });
        }
        
        // Determine object prefix based on query param (e.g. ?folder=properties)
        const folder = req.query.folder || 'misc';
        const prefix = `${folder}/`;
        
        const publicUrl = await uploadToCDN(req.file.buffer, req.file.mimetype, prefix);
        
        res.json({ url: publicUrl });
    } catch (err) {
        console.error('[Admin Upload Image Error]', err.message);
        res.status(500).json({ detail: 'Upload failed: ' + err.message });
    }
});
/** Accepts property id (including PB- prefixed) or listing_verifications.id UUID in the URL. */
async function resolveListingIdForVerificationParam(db, rawParam) {
    const id = rawParam == null ? '' : String(rawParam).trim();
    if (!id) return null;
    const { rows: byProp } = await db.query(
        `SELECT id::text AS id FROM properties WHERE id::text = $1 OR property_id = $1`,
        [id]
    );
    if (byProp.length > 0) return byProp[0].id;
    const { rows: byVer } = await db.query(
        `SELECT listing_id::text AS listing_id FROM listing_verifications WHERE id::text = $1`,
        [id]
    );
    if (byVer.length > 0 && byVer[0].listing_id) {
        // Resolve the raw ID in case the verification row is already keyed on a PB-string
        const { rows: byVerProp } = await db.query(
            `SELECT id::text AS id FROM properties WHERE property_id = $1 OR id::text = $1`,
            [byVer[0].listing_id]
        );
        if (byVerProp.length > 0) return byVerProp[0].id;
    }
    return null;
}

/**
 * Run fn inside a SAVEPOINT so a SQL failure does not abort the outer transaction.
 * Postgres leaves the whole txn unusable after any error unless rolled back to a savepoint.
 */
async function withSavepoint(client, name, fn) {
    const sp = String(name || 'sp').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 60) || 'sp';
    let spActive = false;
    try {
        await client.query(`SAVEPOINT ${sp}`);
        spActive = true;
    } catch {
        return fn();
    }
    try {
        const result = await fn();
        await client.query(`RELEASE SAVEPOINT ${sp}`);
        return result;
    } catch (err) {
        if (spActive) {
            try {
                await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
            } catch (rollbackErr) {
                console.warn(`[savepoint] ROLLBACK TO ${sp} failed:`, rollbackErr.message);
            }
        }
        throw err;
    }
}

// Admin auth — token read from ADMIN_BACKEND_TOKEN env var.
// Falls back to 'supersecret-admin-token' so the service still works locally without a .env.
const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

function verifyAdminRole(req, res, next) {
    const adminToken = req.headers['x-admin-token'];
    if (!adminToken || adminToken !== ADMIN_TOKEN) {
        return res.status(403).json({ success: false, message: 'Forbidden. Admin role required.' });
    }
    next();
};


// ── GET/PUT /admin/settings/twilio/:key ─────────────────────────────────
router.get('/settings/twilio/:key', verifyAdminRole, async (req, res) => {
    try {
        const { getTwilioMarketingSetting, TWILIO_COST_NOTE, publicSource } = require('../services/platformSettings');
        const key = req.params.key;
        const setting = await getTwilioMarketingSetting(key);
        res.json({
            key: key,
            label: 'Twilio Option',
            enabled: setting.enabled,
            source: publicSource(setting.source),
            updated_at: setting.updated_at || null,
            note: TWILIO_COST_NOTE
        });
    } catch (e) {
        console.error('Failed to get Twilio setting:', e);
        res.status(500).json({ error: e.message });
    }
});

router.put('/settings/twilio/:key', verifyAdminRole, async (req, res) => {
    try {
        if (typeof req.body?.enabled !== 'boolean') {
            return res.status(400).json({ error: 'Body must include boolean enabled' });
        }
        const { setTwilioMarketingSetting, TWILIO_COST_NOTE, publicSource } = require('../services/platformSettings');
        const updatedBy = (req.headers['x-admin-actor'] && String(req.headers['x-admin-actor']).slice(0, 120)) || 'admin';
        const key = req.params.key;
        const setting = await setTwilioMarketingSetting(key, !!req.body.enabled, updatedBy);
        res.json({
            ok: true,
            key: key,
            enabled: setting.enabled,
            source: publicSource(setting.source),
            updated_at: setting.updated_at || null,
            note: TWILIO_COST_NOTE
        });
    } catch (e) {
        console.error('Failed to update Twilio setting:', e);
        res.status(500).json({ error: e.message });
    }
});

// ── GET/PUT /admin/settings/earth-engine ─────────────────────────────────────
// Persistent cost-control toggle for Google Earth Engine (Sentinel temporal).
// Default ON. Off skips EE init/spawn and returns last cached result when present.
router.get('/settings/earth-engine', verifyAdminRole, async (_req, res) => {
    try {
        const {
            getEarthEngineSetting,
            envEarthEngineDefault,
            EE_COST_NOTE,
            KEY_EARTH_ENGINE,
            publicSource,
        } = require('../services/platformSettings');
        const setting = await getEarthEngineSetting();
        res.json({
            key: KEY_EARTH_ENGINE,
            label: 'Earth Engine / satellite analysis',
            enabled: setting.enabled,
            source: publicSource(setting.source),
            env_default: envEarthEngineDefault(),
            updated_at: setting.updated_at || null,
            updated_by: setting.updated_by || null,
            note: EE_COST_NOTE,
        });
    } catch (err) {
        console.error('[settings/earth-engine GET]', err.message);
        res.status(500).json({ error: err.message || 'Failed to read Earth Engine setting' });
    }
});

router.put('/settings/earth-engine', verifyAdminRole, async (req, res) => {
    try {
        if (typeof req.body?.enabled !== 'boolean') {
            return res.status(400).json({ error: 'Body must include boolean enabled' });
        }
        const {
            setEarthEngineEnabled,
            EE_COST_NOTE,
            KEY_EARTH_ENGINE,
            publicSource,
        } = require('../services/platformSettings');
        const updatedBy =
            (req.headers['x-admin-actor'] && String(req.headers['x-admin-actor']).slice(0, 120)) ||
            'admin';
        const setting = await setEarthEngineEnabled(!!req.body.enabled, updatedBy);
        console.log(
            `[settings/earth-engine] set enabled=${setting.enabled} by=${updatedBy}`,
        );
        res.json({
            ok: true,
            key: KEY_EARTH_ENGINE,
            label: 'Earth Engine / satellite analysis',
            enabled: setting.enabled,
            source: publicSource(setting.source),
            updated_at: setting.updated_at || null,
            updated_by: setting.updated_by || null,
            note: EE_COST_NOTE,
        });
    } catch (err) {
        console.error('[settings/earth-engine PUT]', err.message);
        res.status(500).json({ error: err.message || 'Failed to update Earth Engine setting' });
    }
});

// ── GET/PUT /admin/settings/radar-prospecting ────────────────────────────────
// Persistent cost-control toggle for Radar / Serper lead-finding.
// Default ON. Off skips new prospecting calls; last cached leads stay visible.
// Does NOT gate Serper used by paid L1 verification reports (webSearch.js).
router.get('/settings/radar-prospecting', verifyAdminRole, async (_req, res) => {
    try {
        const {
            getRadarProspectingSetting,
            envRadarProspectingDefault,
            RADAR_COST_NOTE,
            KEY_RADAR_PROSPECTING,
            publicSource,
        } = require('../services/platformSettings');
        const setting = await getRadarProspectingSetting();
        res.json({
            key: KEY_RADAR_PROSPECTING,
            label: 'Radar prospect / lead-finding',
            enabled: setting.enabled,
            source: publicSource(setting.source),
            env_default: envRadarProspectingDefault(),
            updated_at: setting.updated_at || null,
            updated_by: setting.updated_by || null,
            note: RADAR_COST_NOTE,
        });
    } catch (err) {
        console.error('[settings/radar-prospecting GET]', err.message);
        res.status(500).json({ error: err.message || 'Failed to read Radar prospecting setting' });
    }
});

router.put('/settings/radar-prospecting', verifyAdminRole, async (req, res) => {
    try {
        if (typeof req.body?.enabled !== 'boolean') {
            return res.status(400).json({ error: 'Body must include boolean enabled' });
        }
        const {
            setRadarProspectingEnabled,
            RADAR_COST_NOTE,
            KEY_RADAR_PROSPECTING,
            publicSource,
        } = require('../services/platformSettings');
        const updatedBy =
            (req.headers['x-admin-actor'] && String(req.headers['x-admin-actor']).slice(0, 120)) ||
            'admin';
        const setting = await setRadarProspectingEnabled(!!req.body.enabled, updatedBy);
        console.log(
            `[settings/radar-prospecting] set enabled=${setting.enabled} by=${updatedBy}`,
        );
        res.json({
            ok: true,
            key: KEY_RADAR_PROSPECTING,
            label: 'Radar prospect / lead-finding',
            enabled: setting.enabled,
            source: publicSource(setting.source),
            updated_at: setting.updated_at || null,
            updated_by: setting.updated_by || null,
            note: RADAR_COST_NOTE,
        });
    } catch (err) {
        console.error('[settings/radar-prospecting PUT]', err.message);
        res.status(500).json({ error: err.message || 'Failed to update Radar prospecting setting' });
    }
});

router.get('/ops/errors', verifyAdminRole, async (req, res) => {
    try {
        const { fetchOpsErrors } = require('../services/opsErrors');
        const window = String(req.query.window || '1h');
        const rawLimit = parseInt(String(req.query.limit || '80'), 10);
        const limit = Math.min(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 80, 200);
        const errors = await fetchOpsErrors({ window, limit });
        res.json({ ok: true, window, count: errors.length, errors });
    } catch (err) {
        console.error('[ops/errors GET]', err.message);
        res.status(500).json({ error: err.message || 'Failed to read ops errors' });
    }
});

/** Upcoming / all appointments (agency + consumer scheduler rows), soonest first. */
router.get('/appointments', verifyAdminRole, async (req, res) => {
    try {
        const rawLimit = parseInt(String(req.query.limit || '50'), 10);
        const limit = Math.min(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50, 500);
        const { rows } = await pool.query(
            `SELECT a.*, ag.name AS agency_name,
                    CASE
                        WHEN a.scheduled_at IS NOT NULL THEN a.scheduled_at
                        WHEN a.date IS NOT NULL THEN
                            TO_TIMESTAMP(
                                (a.date)::text || ' ' || COALESCE(
                                    regexp_replace(COALESCE(NULLIF(trim(a.time), ''), '10:00'), '\\s*(AM|PM)\\s*$', '', 'gi'),
                                    '10:00'
                                ),
                                'YYYY-MM-DD HH24:MI'
                            )
                    END AS scheduled_for
             FROM appointments a
             LEFT JOIN agencies ag ON ag.id = a.agency_id
             ORDER BY COALESCE(
                 a.scheduled_at,
                 CASE WHEN a.date IS NOT NULL AND (a.date)::text ~ '^\\d{4}-\\d{2}-\\d{2}$' THEN
                     TO_TIMESTAMP(
                         (a.date)::text || ' ' || COALESCE(
                             regexp_replace(COALESCE(NULLIF(trim(a.time), ''), '10:00'), '\\s*(AM|PM)\\s*$', '', 'gi'),
                             '10:00'
                         ),
                         'YYYY-MM-DD HH24:MI'
                     )
                 END,
                 a.created_at
             ) ASC NULLS LAST
             LIMIT $1`,
            [limit]
        );
        res.json({ success: true, count: rows.length, items: rows, data: rows });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Route: GET /admin/users
// Description: List all registered users (used by the admin dashboard Users page)
router.get('/users', verifyAdminRole, async (req, res) => {
    try {
        const limit = parseInt(req.query.limit) || 100;
        const query = `
            SELECT id, first_name, last_name, email, phone, role, kyc_status, created_at
            FROM users
            ORDER BY created_at DESC
            LIMIT $1
        `;
        const result = await pool.query(query, [limit]);
        res.json({ success: true, count: result.rowCount, data: result.rows });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Route: GET /admin/kyc/pending
// Description: Fetches all users currently sitting in the manual review queue
router.get('/kyc/pending', verifyAdminRole, async (req, res) => {
    try {
        const query = `
            SELECT id, first_name, last_name, email, phone, role, kyc_status, kyc_document, created_at 
            FROM users 
            WHERE kyc_status = 'pending'
            ORDER BY created_at DESC
        `;
        const result = await pool.query(query);
        res.json({ success: true, count: result.rowCount, users: result.rows });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Route: POST /admin/users/:userId/kyc/review
// Description: Manually approve or reject a pending KYC document
router.post('/users/:userId/kyc/review', verifyAdminRole, async (req, res) => {
    const { userId } = req.params;
    // Accept both 'decision' (dashboard) and legacy 'action' field
    const decision = req.body.decision || req.body.action;
    const notes = req.body.reason || req.body.notes;

    if (!decision || !['approved', 'rejected', 'approve', 'reject'].includes(decision)) {
        return res.status(400).json({ success: false, message: "decision must be 'approved' or 'rejected'" });
    }

    const newStatus = (decision === 'approved' || decision === 'approve') ? 'verified' : 'rejected';

    try {
        const updateResult = await pool.query(`
            UPDATE users 
            SET kyc_status = $1, updated_at = NOW() 
            WHERE id = $2 
            RETURNING id, kyc_status
        `, [newStatus, userId]);

        if (updateResult.rowCount === 0) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        res.json({
            success: true,
            message: `User KYC ${newStatus} successfully.`,
            user: updateResult.rows[0]
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Route: GET /admin/fraud-alerts
// Description: Returns all fraud alerts generated by the pipeline
router.get('/fraud-alerts', verifyAdminRole, async (req, res) => {
    try {
        const query = `
            SELECT id, listing_title, fraud_score, flags, status, detected_at, resolved_at 
            FROM admin_fraud_alerts 
            ORDER BY detected_at DESC
        `;
        const result = await pool.query(query);
        res.json({ success: true, count: result.rowCount, alerts: result.rows });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Route: PATCH /admin/fraud-alerts/:alertId
// Description: Resolves or dismisses a fraud alert
router.patch('/fraud-alerts/:alertId', verifyAdminRole, async (req, res) => {
    const { alertId } = req.params;
    const { status, notes } = req.body; // status: 'resolved' or 'false_positive'

    if (!status || !['resolved', 'false_positive'].includes(status)) {
        return res.status(400).json({ success: false, message: "Status must be 'resolved' or 'false_positive'" });
    }

    try {
        const updateResult = await pool.query(`
            UPDATE admin_fraud_alerts 
            SET status = $1, notes = $2, resolved_at = NOW() 
            WHERE id = $3 
            RETURNING id, status, notes
        `, [status, notes, alertId]);

        if (updateResult.rowCount === 0) {
            return res.status(404).json({ success: false, message: 'Alert not found' });
        }

        res.json({
            success: true,
            message: `Alert marked as ${status}`,
            alert: updateResult.rows[0]
        });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Listings management (canonical: `properties`)
// ─────────────────────────────────────────────────────────────────────────────

const { syncListingsToSheet } = require('../services/googleSheets');

/** Active listings only; optional search/status filters. */
function buildAdminListingsWhere({ q, status, duplicatesOnly }) {
    const conditions = ['l.deleted_at IS NULL'];
    const params = [];
    let idx = 1;

    if (q) {
        conditions.push(`(l.title ILIKE $${idx} OR l.city ILIKE $${idx})`);
        params.push(q);
        idx++;
    }
    if (status) {
        conditions.push(`l.verification_status = $${idx}`);
        params.push(status);
        idx++;
    }
    if (duplicatesOnly === 'true' || duplicatesOnly === '1') {
        conditions.push(`dup.slug IS NOT NULL`);
    }

    return { where: `WHERE ${conditions.join(' AND ')}`, params, nextIdx: idx };
}

const ADMIN_LISTING_SELECT = `
    l.id::text AS id,
    l.title,
    l.slug,
    l.city,
    l.neighborhood,
    l.listing_type,
    l.property_type,
    l.bedrooms,
    l.bathrooms,
    l.size_sqm,
    l.price,
    l.previous_price,
    l.cover_image_url,
    l.featured,
    l.verification_status,
    l.year_built,
    l.units_available,
    l.created_at,
    l.updated_at,
    a.name AS agency_name,
    a.phone AS agency_phone,
    a.id   AS agency_id,
    (dup.slug IS NOT NULL) AS duplicate_slug`;

async function fetchAllAdminListingsForExport() {
    const { rows } = await pool.query(
        `SELECT ${ADMIN_LISTING_SELECT}
         FROM properties l
         LEFT JOIN agencies a ON a.id = l.agency_id
         LEFT JOIN (
             SELECT slug FROM (
                 SELECT slug, COUNT(*) as cnt FROM properties
                 WHERE deleted_at IS NULL AND slug IS NOT NULL
                 GROUP BY slug
             ) t WHERE cnt > 1
         ) dup ON dup.slug = l.slug
         WHERE l.deleted_at IS NULL
         ORDER BY COALESCE(a.name, ''), l.title ASC NULLS LAST`,
    );
    return rows;
}

async function adminListingsStatusBreakdown() {
    const { rows } = await pool.query(
        `SELECT verification_status, COUNT(*)::int AS count
         FROM properties l
         WHERE l.deleted_at IS NULL
         GROUP BY verification_status
         ORDER BY verification_status`,
    );
    return rows;
}

// POST /admin/listings/enrich-location-intel
// Measured Places + Distance Matrix only. Never rewrites description/overview/payment_plan.
// Body: { city?: string, limit?: number, force?: boolean, delayMs?: number }
router.post('/listings/enrich-location-intel', verifyAdminRole, async (req, res) => {
    try {
        const locationIntel = require('../services/locationIntel');
        const city = req.body?.city ? String(req.body.city).trim() : undefined;
        const limit = req.body?.limit != null ? Number(req.body.limit) : undefined;
        const force = !!req.body?.force;
        const delayMs = req.body?.delayMs != null ? Number(req.body.delayMs) : undefined;
        const summary = await locationIntel.enrichBatch(pool, { city, limit, force, delayMs });
        res.json(summary);
    } catch (err) {
        console.error('[admin POST /listings/enrich-location-intel]', err.message);
        const status = err.code === 'NO_MAPS_KEY' ? 503 : 500;
        res.status(status).json({
            ok: false,
            error: err.message,
            code: err.code || null,
        });
    }
});

// POST /admin/listings/sync-sheet — rewrite Property listings Google Sheet from DB
router.post('/listings/sync-sheet', verifyAdminRole, async (req, res) => {
    try {
        const rows = await fetchAllAdminListingsForExport();
        if (rows.length === 0) {
            return res.status(400).json({ error: 'No active listings to export.' });
        }
        const sheet = await syncListingsToSheet(rows);
        res.json({
            ok: true,
            generated_at: new Date().toISOString(),
            total: rows.length,
            duplicate_slug_count: rows.filter((r) => r.duplicate_slug).length,
            ...sheet,
        });
    } catch (err) {
        console.error('[admin POST /listings/sync-sheet]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// GET /admin/listings/duplicate-slugs — slug groups with more than one active row
router.get('/listings/duplicate-slugs', verifyAdminRole, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT l.slug,
                    COUNT(*)::int AS count,
                    array_agg(l.id::text ORDER BY l.created_at DESC) AS ids,
                    array_agg(l.title ORDER BY l.created_at DESC) AS titles
             FROM properties l
             WHERE l.deleted_at IS NULL AND l.slug IS NOT NULL AND TRIM(l.slug) <> ''
             GROUP BY l.slug
             HAVING COUNT(*) > 1
             ORDER BY COUNT(*) DESC, l.slug`,
        );
        res.json({ items: rows, total: rows.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET /admin/listings — paginated list with optional search
router.get('/listings', verifyAdminRole, async (req, res) => {
    try {
        const limit  = Math.min(parseInt(req.query.limit, 10)  || 50, 500);
        const offset = parseInt(req.query.offset, 10) || 0;
        const q      = req.query.q ? `%${req.query.q}%` : null;
        const status = req.query.status || null;
        const duplicatesOnly = req.query.duplicates_only;

        const { where, params, nextIdx: idx } = buildAdminListingsWhere({ q, status, duplicatesOnly });
        const queryParams = [...params, limit, offset];

        const { rows } = await pool.query(
            `SELECT ${ADMIN_LISTING_SELECT}
             FROM properties l
             LEFT JOIN agencies a ON a.id = l.agency_id
             LEFT JOIN (
                 SELECT slug FROM (
                     SELECT slug, COUNT(*) as cnt FROM properties
                     WHERE deleted_at IS NULL AND slug IS NOT NULL
                     GROUP BY slug
                 ) t WHERE cnt > 1
             ) dup ON dup.slug = l.slug
             ${where}
             ORDER BY l.created_at DESC
             LIMIT $${idx} OFFSET $${idx + 1}`,
            queryParams,
        );

        const { rows: countRows } = await pool.query(
            `SELECT COUNT(*)::int AS count 
             FROM properties l 
             LEFT JOIN (
                 SELECT slug FROM (
                     SELECT slug, COUNT(*) as cnt FROM properties
                     WHERE deleted_at IS NULL AND slug IS NOT NULL
                     GROUP BY slug
                 ) t WHERE cnt > 1
             ) dup ON dup.slug = l.slug
             ${where}`,
            params,
        );

        const { resolvePropertyMedia } = require('../services/db');
        const items = await resolvePropertyMedia(
            rows.map((row) => ({ ...row, images: [] })),
        );

        const status_breakdown = await adminListingsStatusBreakdown();

        res.json({
            items,
            total: countRows[0]?.count ?? 0,
            status_breakdown,
            duplicate_slug_count: items.filter((r) => r.duplicate_slug).length,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /admin/listings/bulk-upload
router.post('/listings/bulk-upload', verifyAdminRole, upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const results = [];
    const errors = [];
    let rowNum = 1;

    fs.createReadStream(req.file.path)
        .pipe(csv())
        .on('data', (data) => {
            rowNum++;
            // Trim headers to be safe
            const row = {};
            for (const key of Object.keys(data)) {
                row[key.trim()] = data[key];
            }
            results.push({ rowNum, data: row });
        })
        .on('end', async () => {
            let successCount = 0;
            for (const item of results) {
                const row = item.data;
                const rn = item.rowNum;

                // Mandatory fields
                if (!row.title || !row.price || !row.property_type || !row.location) {
                    errors.push(`Row ${rn}: Missing mandatory fields (title, price, property_type, location)`);
                    continue;
                }

                try {
                    const price = parseFloat(row.price.replace(/,/g, ''));
                    const pt = normalizePropertyType(row.property_type);
                    const lt = normalizeListingType(row.intent || 'sale');

                    const { rows } = await pool.query(`
                        INSERT INTO properties (
                            title, description, price, property_type, listing_type,
                            address, city, bedrooms, bathrooms,
                            verification_status
                        ) VALUES (
                            $1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending_review'
                        ) RETURNING id
                    `, [
                        row.title,
                        row.description || '',
                        price,
                        pt,
                        lt,
                        row.location,
                        row.city || 'Abuja',
                        parseInt(row.bedrooms) || null,
                        parseInt(row.bathrooms) || null
                    ]);
                    successCount++;
                } catch (e) {
                    errors.push(`Row ${rn}: DB Error - ${e.message}`);
                }
            }

            // Cleanup
            fs.unlink(req.file.path, () => {});

            res.json({
                success: true,
                message: `Successfully queued ${successCount} properties for review.`,
                errors
            });
        });
});

// PATCH /admin/listings/:id — edit editable fields
router.patch('/listings/:id', verifyAdminRole, async (req, res) => {
    const allowed = [
        'title', 'price', 'listing_type', 'property_type',
        'featured', 'verification_status', 'city',
        'bedrooms', 'bathrooms', 'size_sqm', 'slug',
        'units_available',
    ];
    const sets   = [];
    const values = [];
    let   i      = 1;

    for (const k of allowed) {
        if (req.body[k] !== undefined) {
            sets.push(`${k} = $${i++}`);
            let value = req.body[k];
            if (k === 'listing_type') value = normalizeListingType(value);
            else if (k === 'property_type') value = normalizePropertyType(value);
            values.push(value);
        }
    }

    // Optional agency assignment — validated against agencies; null/'' unassigns.
    // This is the field that restores agency lead visibility (leads inherit the
    // property's agency_id at capture time).
    if (req.body.agency_id !== undefined) {
        const rawAgency = req.body.agency_id;
        if (rawAgency === null || rawAgency === '') {
            sets.push(`agency_id = $${i++}`);
            values.push(null);
        } else {
            try {
                const chk = await pool.query('SELECT 1 FROM agencies WHERE id = $1', [rawAgency]);
                if (chk.rowCount === 0) {
                    return res.status(400).json({ error: 'Unknown agency_id — must reference a registered agency' });
                }
            } catch (e) {
                return res.status(400).json({ error: 'Invalid agency_id' });
            }
            sets.push(`agency_id = $${i++}`);
            values.push(rawAgency);
        }
    }

    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update' });
    sets.push('updated_at = NOW()');
    values.push(req.params.id);

    try {
        // Capture snapshot before admin edit for diff view
        try {
            const { rows: snapshotRows } = await pool.query(
                `SELECT * FROM properties WHERE id::text = $1`, [req.params.id]
            );
            if (snapshotRows.length > 0) {
                const changedFields = Object.keys(req.body).filter(k => req.body[k] !== undefined && allowed.includes(k));
                await pool.query(
                    `INSERT INTO listing_history (listing_id, edit_source, snapshot, changed_fields)
                     VALUES ($1, 'admin', $2, $3)`,
                    [req.params.id, JSON.stringify(snapshotRows[0]), changedFields]
                );
            }
        } catch (histErr) {
            console.error('[admin PATCH] listing_history capture failed (non-fatal):', histErr.message);
        }

        const { rows } = await pool.query(
            `UPDATE properties SET ${sets.join(', ')}
             WHERE id::text = $${i}
             RETURNING id::text AS id, title, price, listing_type, property_type,
                       featured, verification_status, agency_id::text AS agency_id, updated_at`,
            values
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Listing not found' });
        res.json(rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Verification coverage KPI
// ─────────────────────────────────────────────────────────────────────────────
// The one number that says whether the verification pipeline can actually see
// the listings it is scoring: how many live listings carry a usable coordinate,
// and how many have a VOS tier. Before the pin backfill, 58 of 62 listings with
// a perfectly good geocoded pin in location_intel had NULL latitude/longitude,
// so every spatial check silently skipped and every score sat on the 75
// provisional cap. This endpoint is how we watch that it stays fixed.
router.get('/verifications-coverage', verifyAdminRole, async (req, res) => {
    try {
        const { verificationCoverageSnapshot } = require('../db/auto-migrate');
        const { outcomeLabelCounts } = require('../services/verificationOutcomes');
        const [coverage, outcomes] = await Promise.all([
            verificationCoverageSnapshot(),
            outcomeLabelCounts(pool),
        ]);

        // Field-job evidence gate: how many public "Field-verified" claims are
        // actually backed by evidence.
        let qaGate = null;
        try {
            const { rows } = await pool.query(
                `SELECT COUNT(*)::int AS qa_pass_total,
                        COUNT(*) FILTER (WHERE qa_evidence_ok IS TRUE)::int  AS evidence_ok,
                        COUNT(*) FILTER (WHERE qa_evidence_ok IS FALSE)::int AS badge_withheld,
                        COUNT(*) FILTER (WHERE qa_evidence_ok IS NULL)::int  AS ungated
                   FROM field_jobs
                  WHERE status = 'qa_pass'`
            );
            qaGate = rows[0] || null;
        } catch (e) {
            qaGate = { error: e.message };
        }

        // Trust band distribution — the honest read on how much we can vouch for.
        let bands = [];
        try {
            const { rows } = await pool.query(
                `SELECT COALESCE(trust_score_band, 'unscored') AS band,
                        COUNT(*)::int AS n,
                        ROUND(AVG(trust_score))::int AS avg_score
                   FROM listing_verifications
                  GROUP BY 1
                  ORDER BY n DESC`
            );
            bands = rows;
        } catch (e) {
            bands = [{ error: e.message }];
        }

        res.json({
            coverage,
            trust_bands: bands,
            field_job_qa_gate: qaGate,
            outcome_labels: outcomes,
            generated_at: new Date().toISOString(),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Manual catch-up sweep for outcome labels. Runs at boot too; this is here so the
// founder can force it after an ops change without waiting for a redeploy.
router.post('/verifications-coverage/sweep-outcomes', verifyAdminRole, async (req, res) => {
    try {
        const { sweepOutcomeLabels } = require('../services/verificationOutcomes');
        const result = await sweepOutcomeLabels(pool);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Bulk geo recheck for pinned provisional / missing-coverage listings.
// Safe rate limits; also runs on an hourly scheduler + boot delay.
router.post('/verifications/geo-checks/batch', verifyAdminRole, async (req, res) => {
    try {
        const { runProvisionalGeoBatch, isBatchRunning } = require('../services/geoRecheckBatch');
        if (isBatchRunning()) {
            return res.status(409).json({ error: 'A geo batch is already running' });
        }
        const limit = Math.min(50, Math.max(1, parseInt(req.body?.limit, 10) || 12));
        const result = await runProvisionalGeoBatch(pool, {
            limit,
            concurrency: 1,
            gapMs: Number(req.body?.gap_ms) || 1500,
        });
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Heal polluted properties.city values (full address → known city token).
router.post('/verifications/heal-cities', verifyAdminRole, async (req, res) => {
    try {
        const { healPropertyCities } = require('../services/normalizeLocation');
        const result = await healPropertyCities(pool, {
            limit: Math.min(2000, Math.max(1, parseInt(req.body?.limit, 10) || 500)),
        });
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Propabridge Price Opinion — run evaluator on a listing or ad-hoc subject.
 * POST /admin/price-opinion
 * Body: { listingId } OR subject fields (city, property_type, bedrooms, asking_price_ngn, …)
 */
router.post('/price-opinion', verifyAdminRole, async (req, res) => {
    try {
        const {
            computePriceOpinion,
            persistPriceOpinion,
        } = require('../services/priceIntelligence');
        const body = req.body || {};
        let input = { ...body, computed_by: 'admin_tools' };

        if (body.listingId || body.listing_id) {
            const lid = await resolveListingIdForVerificationParam(
                pool,
                body.listingId || body.listing_id,
            );
            if (!lid) return res.status(404).json({ error: 'Listing not found' });
            const { rows } = await pool.query(
                `SELECT id::text AS id, property_id, city, neighborhood, area,
                        location, address, property_type, bedrooms, bathrooms, listing_type,
                        intent, price, latitude, longitude, size_sqm, built_up_area_sqm,
                        is_estate_unit, estate_name
                   FROM properties
                  WHERE id::text = $1
                  LIMIT 1`,
                [lid],
            );
            const p = rows[0];
            if (!p) return res.status(404).json({ error: 'Listing not found' });
            input = {
                asking_price_ngn: body.asking_price_ngn ?? p.price,
                city: body.city ?? p.city,
                neighborhood: body.neighborhood ?? p.neighborhood ?? p.area ?? p.location,
                property_type: body.property_type ?? p.property_type,
                bedrooms: body.bedrooms ?? p.bedrooms,
                bathrooms: body.bathrooms ?? p.bathrooms,
                listing_type: body.listing_type ?? p.listing_type,
                intent: body.intent ?? p.intent,
                listing_id: p.id,
                property_id: p.property_id,
                latitude: body.latitude ?? body.lat ?? p.latitude,
                longitude: body.longitude ?? body.lng ?? p.longitude,
                size_sqm: body.size_sqm ?? p.size_sqm,
                built_up_area_sqm: body.built_up_area_sqm ?? p.built_up_area_sqm,
                is_estate_unit: body.is_estate_unit ?? p.is_estate_unit,
                estate_name: body.estate_name ?? p.estate_name,
                address: p.address || p.location,
                computed_by: 'admin_tools',
            };
        }

        const opinion = await computePriceOpinion(pool, input);
        const saved = await persistPriceOpinion(pool, opinion, {
            listing_id: input.listing_id || null,
            computed_by: 'admin_tools',
        });
        res.json({ ok: true, opinion, saved });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** Latest persisted opinion for a listing. */
router.get('/price-opinion/:listingId', verifyAdminRole, async (req, res) => {
    try {
        const { getLatestPriceOpinion } = require('../services/priceIntelligence');
        const lid = await resolveListingIdForVerificationParam(pool, req.params.listingId);
        if (!lid) return res.status(404).json({ error: 'Listing not found' });
        const row = await getLatestPriceOpinion(pool, lid);
        res.json({ ok: true, listingId: lid, opinion: row });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Document OCR → findings (no government registry claim).
router.post('/verifications/:listingId/documents/ocr', verifyAdminRole, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const listingId = await resolveListingIdForVerificationParam(client, req.params.listingId);
        if (!listingId) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Property not found' });
        }
        const verificationId = await verification.ensureVerificationRow(client, listingId);
        const documentUrl = req.body?.document_url || req.body?.url;
        if (!documentUrl) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'document_url required' });
        }
        const { runDocumentOcrCheck } = require('../services/documentOcr');
        const result = await runDocumentOcrCheck(client, verificationId, {
            documentUrl,
            documentKind: req.body?.document_kind || req.body?.kind || null,
            uploadedBy: req.body?.uploaded_by || 'admin',
        });
        const trust = await verification.computeTrustScore(client, verificationId);
        await client.query('COMMIT');
        res.json({ ...result, trust });
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { /* ignore */ }
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// Confirm staged capture media into the public listing gallery.
router.post('/verifications/:listingId/capture-gallery/confirm', verifyAdminRole, async (req, res) => {
    try {
        const captures = require('../services/authenticatedCaptures');
        const listingId = req.params.listingId;
        const result = await captures.confirmCaptureGallery(listingId, {
            captureId: req.body?.capture_id || null,
            urls: Array.isArray(req.body?.urls) ? req.body.urls : null,
            setCover: !!req.body?.set_cover,
            confirmedBy: req.body?.confirmed_by || 'ops',
        });
        res.json(result);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Verification queue
// ─────────────────────────────────────────────────────────────────────────────
// One inbox. Each row is a listing waiting for a decision. The reviewer sees
// the count of open blocks at a glance — that is the only number that matters
// before opening a row.

router.get('/verifications', verifyAdminRole, async (req, res) => {
    try {
        const status = req.query.status || 'submitted,in_review,needs_info';
        const statuses = status.split(',').map((s) => s.trim()).filter(Boolean);
        const limit = Math.min(parseInt(req.query.limit) || 100, 500);

        const { rows } = await pool.query(
            `SELECT
                l.id              AS listing_id,
                l.title,
                l.city,
                l.verification_status,
                l.created_at,
                a.name            AS agency_name,
                a.phone           AS agency_phone,
                lv.id             AS verification_id,
                lv.cadastral_zone,
                lv.plot_number,
                lv.title_file_no,
                lv.asking_price_ngn,
                lv.trust_score,
                lv.trust_score_band,
                COUNT(vf.id) FILTER (WHERE vf.state = 'open' AND vf.severity = 'block') AS open_blocks,
                COUNT(vf.id) FILTER (WHERE vf.state = 'open' AND vf.severity = 'flag')  AS open_flags,
                (
                  SELECT json_build_object(
                    'id', pf.id,
                    'code', pf.code,
                    'severity', pf.severity,
                    'message', pf.message,
                    'payload', pf.payload
                  )
                  FROM verification_findings pf
                  WHERE pf.verification_id::text = lv.id::text
                    AND pf.state = 'open'
                    AND pf.code IN (
                      'PRICE_ABOVE_MARKET',
                      'PRICE_BELOW_MARKET',
                      'PRICE_INSUFFICIENT_COMPS',
                      'price_per_sqm_outlier'
                    )
                  ORDER BY
                    CASE pf.code
                      WHEN 'PRICE_ABOVE_MARKET' THEN 1
                      WHEN 'PRICE_BELOW_MARKET' THEN 2
                      WHEN 'price_per_sqm_outlier' THEN 3
                      ELSE 4
                    END,
                    pf.created_at DESC
                  LIMIT 1
                ) AS price_signal
             FROM properties l
             LEFT JOIN agencies a ON a.id::text = l.agency_id::text
             LEFT JOIN listing_verifications lv
               ON lv.listing_id::text = l.id::text
               OR (l.property_id IS NOT NULL AND lv.listing_id::text = l.property_id)
             LEFT JOIN verification_findings vf ON vf.verification_id::text = lv.id::text
             WHERE l.verification_status = ANY($1::varchar[])
             GROUP BY l.id, a.name, a.phone, lv.id
             ORDER BY l.created_at DESC
             LIMIT $2`,
            [statuses, limit]
        );
        res.json({ items: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Full detail for one listing — verification record, all findings, all docs.
router.get('/verifications/:listingId', verifyAdminRole, async (req, res) => {
    try {
        const listingId = await resolveListingIdForVerificationParam(pool, req.params.listingId);
        if (!listingId) return res.status(404).json({ error: 'Property not found' });

        const { rows: lrows } = await pool.query(
            `SELECT l.*, a.name AS agency_name, a.phone AS agency_phone
             FROM properties l LEFT JOIN agencies a ON a.id = l.agency_id
             WHERE l.id::text = $1`,
            [listingId]
        );
        if (lrows.length === 0) return res.status(404).json({ error: 'Property not found' });

        // Attach property_media URLs so Verification OS / UI see cover + gallery
        // even when properties.images JSONB is empty.
        const listing = lrows[0];
        try {
            const { rows: mediaRows } = await pool.query(
                `SELECT url FROM property_media
                 WHERE property_id::text = $1
                 ORDER BY position ASC NULLS LAST, created_at ASC NULLS LAST`,
                [listingId]
            );
            const mediaUrls = mediaRows.map((r) => r.url).filter(Boolean);
            const existingImages = Array.isArray(listing.images) ? listing.images : [];
            const merged = [];
            const pushUrl = (u) => {
                if (typeof u === 'string' && u.trim() && !merged.includes(u.trim())) merged.push(u.trim());
            };
            for (const img of existingImages) {
                if (typeof img === 'string') pushUrl(img);
                else if (img && typeof img === 'object' && img.url) pushUrl(String(img.url));
            }
            for (const u of mediaUrls) pushUrl(u);
            if (listing.cover_image_url) pushUrl(listing.cover_image_url);
            if (merged.length > 0) listing.images = merged;

            // Best-effort: heal Twilio URLs still on this listing so next load is GCS.
            const hasTwilio = merged.some((u) => String(u).includes('api.twilio.com'));
            if (hasTwilio) {
                setImmediate(() => {
                    const { healTwilioMediaUrls } = require('../services/media/healTwilioMedia');
                    healTwilioMediaUrls({ limit: 10 }).catch((e) =>
                        console.warn('[verifications/:id] twilio heal skipped:', e.message),
                    );
                });
            }
        } catch (mediaErr) {
            console.warn('[GET /admin/verifications/:id] property_media attach skipped:', mediaErr.message);
        }

        // Prefer human-readable lat/lng over raw PostGIS WKB hex for centroid /
        // plot_polygon — the admin UI should never dump 0101000020… blobs.
        const { rows: vrows } = await pool.query(
            `SELECT lv.*,
                    ST_Y(lv.centroid::geometry) AS centroid_lat,
                    ST_X(lv.centroid::geometry) AS centroid_lng,
                    CASE WHEN lv.plot_polygon IS NOT NULL
                         THEN ST_AsGeoJSON(lv.plot_polygon::geometry)::jsonb
                         ELSE NULL END AS plot_polygon_geojson
             FROM listing_verifications lv
             WHERE lv.listing_id::text = $1
                OR lv.listing_id::text = (
                     SELECT property_id FROM properties
                     WHERE id::text = $1 AND property_id IS NOT NULL
                     LIMIT 1
                   )
             ORDER BY lv.updated_at DESC NULLS LAST
             LIMIT 1`,
            [listingId]
        );
        let verificationRow = vrows[0] || null;
        if (verificationRow) {
            const { centroid, plot_polygon, centroid_lat, centroid_lng, plot_polygon_geojson, ...rest } =
                verificationRow;
            verificationRow = {
                ...rest,
                centroid:
                    centroid_lat != null && centroid_lng != null
                        ? { lat: Number(centroid_lat), lng: Number(centroid_lng) }
                        : null,
                plot_polygon: plot_polygon_geojson || null,
            };
            // Drop helper columns from the payload
            delete verificationRow.centroid_lat;
            delete verificationRow.centroid_lng;
            delete verificationRow.plot_polygon_geojson;
        }

        let findings = [];
        let documents = [];
        if (verificationRow) {
            const fr = await pool.query(
                `SELECT * FROM verification_findings WHERE verification_id = $1
                 ORDER BY severity DESC, created_at DESC`,
                [verificationRow.id]
            );
            findings = fr.rows;
            const dr = await pool.query(
                `SELECT * FROM verification_documents WHERE verification_id = $1
                 ORDER BY section, created_at`,
                [verificationRow.id]
            );
            documents = dr.rows;
        }

        let price_opinion = null;
        try {
            const { getLatestPriceOpinion } = require('../services/priceIntelligence');
            price_opinion = await getLatestPriceOpinion(pool, listingId);
        } catch {
            /* table may not exist pre-migration */
        }

        res.json({ listing, verification: verificationRow, findings, documents, price_opinion });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Run the §10 geospatial cross-check (legacy fraud-service U-Net stub).
// Production existence uses PostGIS multi-source footprints, not U-Net.
// Stub correctly returns {status:'unavailable'} — by design, never fabricated.
router.post('/verifications/:listingId/geospatial-recheck', verifyAdminRole, async (req, res) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const listingId = await resolveListingIdForVerificationParam(client, req.params.listingId);
        if (!listingId) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Property not found' });
        }
        const verificationId = await verification.ensureVerificationRow(client, listingId);
        if (!verificationId) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Property not found' });
        }
        let result;
        try {
            result = await withSavepoint(client, 'sp_geo_check', () =>
                verification.runGeospatialCheck(client, verificationId)
            );
        } catch (e) {
            console.warn('[geospatial-recheck] check failed (non-fatal):', e.message);
            result = { status: 'error', note: e.message };
        }
        const trust = await verification.computeTrustScore(client, verificationId);
        await client.query('COMMIT');
        res.json({ ...result, trust });
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { /* ignore */ }
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// Re-run all automated checks for a listing (anomaly + Open Buildings footprint
// + satellite vision).
//
// Three phases, deliberately. The satellite vision check makes two HTTPS image
// fetches plus a Gemini generation — ~40 s measured in production. Running that
// inside BEGIN…COMMIT held a pooled Cloud SQL connection open across 40 s of
// network I/O for every recheck, which is a plausible cause of intermittent
// recheck failure under any concurrency.
//
//   Phase 1 (transaction)  fast DB-only checks, commit, release the connection.
//   Phase 2 (no DB)        image fetches + Gemini. Nothing held.
//   Phase 3 (transaction)  persist the vision result, recompute trust, commit.
//
// Phase 1 is durable on its own: if phase 2 or 3 fails, the anomaly and
// footprint findings from phase 1 are already saved.
router.post('/verifications/:listingId/recheck', verifyAdminRole, async (req, res) => {
    let verificationId = null;
    let findings = [];
    let footprintResult = null;
    let trust = null;

    // ── Phase 1: fast checks in a short transaction ──────────────────────────
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const listingId = await resolveListingIdForVerificationParam(client, req.params.listingId);
        if (!listingId) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Property not found' });
        }

        verificationId = await verification.ensureVerificationRow(client, listingId);
        if (!verificationId) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Property not found' });
        }

        // Run existing anomaly checks (price/sqm, title evidence, duplicate plot,
        // near-duplicate pin, etc.).
        findings = await verification.runAnomalyChecks(client, verificationId);

        // Run Google Open Buildings footprint check and persist findings.
        // Best-effort: SAVEPOINT so a SQL error does not poison the outer txn.
        try {
            footprintResult = await withSavepoint(client, 'sp_recheck_footprint', () =>
                verification.runOpenBuildingsCheck(client, verificationId)
            );
        } catch (e) {
            console.warn('[recheck] Open Buildings check failed (non-fatal):', e.message);
        }

        trust = await verification.computeTrustScore(client, verificationId);
        await client.query('COMMIT');
    } catch (err) {
        try { await client.query('ROLLBACK'); } catch { /* ignore */ }
        client.release();
        return res.status(500).json({ error: err.message });
    }
    client.release();

    // ── Phase 2+4: Maps/Bedrock vision + Sentinel EE in parallel ─────────────
    // Never wait on Gemini. Cap each upstream so Recheck cannot hang the ALB.
    const withTimeout = (promise, ms, label) =>
        Promise.race([
            promise,
            new Promise((resolve) =>
                setTimeout(
                    () => resolve({ status: 'error', note: `${label} timed out. Try Recheck again.` }),
                    ms,
                ),
            ),
        ]);

    const [satelliteRaw, sentinelRaw] = await Promise.all([
        withTimeout(
            verification.analyzeSatelliteVision(pool, verificationId).catch((e) => ({
                status: 'error',
                note: e.message,
            })),
            25000,
            'AI Vision (Maps + Bedrock)',
        ),
        withTimeout(
            (async () => {
                const sentClient = await pool.connect();
                try {
                    await sentClient.query('BEGIN');
                    const result = await withSavepoint(sentClient, 'sp_recheck_sentinel', () =>
                        verification.runSentinelTemporalCheck(sentClient, verificationId, {
                            force: true,
                            timeoutMs: 25000,
                        }),
                    );
                    trust = await verification.computeTrustScore(sentClient, verificationId);
                    await sentClient.query('COMMIT');
                    return result;
                } catch (e) {
                    try { await sentClient.query('ROLLBACK'); } catch { /* ignore */ }
                    console.warn('[recheck] Sentinel temporal failed (non-fatal):', e.message);
                    return { status: 'error', note: e.message };
                } finally {
                    sentClient.release();
                }
            })(),
            28000,
            'Earth Engine',
        ),
    ]);

    let satelliteResult = satelliteRaw;
    let sentinelResult = sentinelRaw;
    if (satelliteResult && satelliteResult.note) {
        satelliteResult = {
            ...satelliteResult,
            note: verification.humanizeGeoCheckNote(satelliteResult.note),
        };
    }
    if (sentinelResult && sentinelResult.note) {
        sentinelResult = {
            ...sentinelResult,
            note: verification.humanizeGeoCheckNote(sentinelResult.note),
        };
    }
    if (satelliteResult && satelliteResult.status !== 'complete' && satelliteResult.status !== 'error') {
        if (satelliteResult.status === 'unavailable' || satelliteResult.status === 'no_geometry') {
            satelliteResult = {
                ...satelliteResult,
                note: verification.humanizeGeoCheckNote(satelliteResult.note || satelliteResult.status),
            };
        }
    }

    // ── Phase 3: persist the vision result + recompute trust ─────────────────
    if (satelliteResult && satelliteResult.status === 'complete') {
        const writeClient = await pool.connect();
        try {
            await writeClient.query('BEGIN');
            satelliteResult = await verification.persistSatelliteVisionResult(
                writeClient,
                verificationId,
                satelliteResult
            );
            trust = await verification.computeTrustScore(writeClient, verificationId);
            await writeClient.query('COMMIT');
        } catch (e) {
            try { await writeClient.query('ROLLBACK'); } catch { /* ignore */ }
            console.warn('[recheck] Satellite vision persist failed (non-fatal):', e.message);
        } finally {
            writeClient.release();
        }
    }

    // Soft AI auto-notify lister when checks raise clear blocks (never blocks recheck).
    let autoWhatsapp = null;
    try {
        const listingIdForNotify = await resolveListingIdForVerificationParam(
            pool,
            req.params.listingId,
        );
        if (listingIdForNotify && verificationId) {
            const ops = require('../services/intakeSellerOps');
            autoWhatsapp = await ops.maybeAutoNotifyVerificationProblems({
                listingId: listingIdForNotify,
                verificationId,
                trigger: 'recheck',
            });
        }
    } catch (waErr) {
        console.warn('[recheck] auto WhatsApp soft-fail:', waErr.message);
        autoWhatsapp = { ok: false, skipped: false, error: waErr.message };
    }

    res.json({
        findings,
        footprint_check: footprintResult,
        satellite_check: satelliteResult,
        sentinel_check: sentinelResult,
        trust,
        auto_whatsapp: autoWhatsapp,
    });
});

// ── POST /admin/verifications/:listingId/geo-checks ───────────────────────────
// Idempotent Queue auto-run for Satellite-Detected Structures + AI Vision.
// - force=false (default): return cached satellite_vision_result / footprint
//   stats when fresh; only spend Gemini/Maps when missing or stale.
// - force=true: re-run both and overwrite the verification cache.
// Footprint map geometries are always refreshed (cheap PostGIS) when include_geometries.
const GEO_CHECKS_FRESH_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

router.post('/verifications/:listingId/geo-checks', verifyAdminRole, async (req, res) => {
    const force = !!(req.body && req.body.force);
    const includeGeometries = req.body?.include_geometries !== false;

    let verificationId = null;
    let listingId = null;

    try {
        listingId = await resolveListingIdForVerificationParam(pool, req.params.listingId);
        if (!listingId) return res.status(404).json({ error: 'Property not found' });

        const ensureClient = await pool.connect();
        try {
            await ensureClient.query('BEGIN');
            verificationId = await verification.ensureVerificationRow(ensureClient, listingId);
            if (!verificationId) {
                await ensureClient.query('ROLLBACK');
                return res.status(404).json({ error: 'Property not found' });
            }
            await ensureClient.query('COMMIT');
        } catch (e) {
            try { await ensureClient.query('ROLLBACK'); } catch { /* ignore */ }
            throw e;
        } finally {
            ensureClient.release();
        }

        // Load cache + listing geometry for map overlays.
        const { rows: cacheRows } = await pool.query(
            `SELECT lv.satellite_vision_result, lv.satellite_vision_at,
                    lv.footprint_check_result, lv.footprint_check_at,
                    lv.sentinel_temporal_result, lv.sentinel_temporal_at,
                    lv.detected_built_footprint_sqm, lv.model_confidence,
                    p.latitude, p.longitude, p.polygon_geojson, p.property_type
             FROM listing_verifications lv
             LEFT JOIN properties p ON p.property_id = lv.listing_id OR p.id::text = lv.listing_id::text
             WHERE lv.id = $1`,
            [verificationId]
        );
        const cache = cacheRows[0] || {};
        const now = Date.now();
        const satFresh = !force
            && cache.satellite_vision_result
            && cache.satellite_vision_at
            && (now - new Date(cache.satellite_vision_at).getTime()) < GEO_CHECKS_FRESH_MS;
        const fpFresh = !force
            && cache.footprint_check_result
            && cache.footprint_check_at
            && (now - new Date(cache.footprint_check_at).getTime()) < GEO_CHECKS_FRESH_MS;

        // ── Footprint (persist when stale) ───────────────────────────────────
        let footprintResult = null;
        let footprintCached = false;
        if (fpFresh) {
            footprintCached = true;
            footprintResult = {
                available: true,
                ...(typeof cache.footprint_check_result === 'object'
                    ? cache.footprint_check_result
                    : {}),
                status: 'complete',
                cached: true,
                checked_at: cache.footprint_check_at,
            };
        } else {
            const fpClient = await pool.connect();
            try {
                await fpClient.query('BEGIN');
                footprintResult = await withSavepoint(fpClient, 'sp_geo_checks_fp', () =>
                    verification.runOpenBuildingsCheck(fpClient, verificationId)
                );
                await fpClient.query('COMMIT');
            } catch (e) {
                try { await fpClient.query('ROLLBACK'); } catch { /* ignore */ }
                console.warn('[geo-checks] footprint failed (non-fatal):', e.message);
                footprintResult = { status: 'error', note: e.message, available: false };
            } finally {
                fpClient.release();
            }
            if (footprintResult?.status === 'complete') {
                footprintResult = {
                    available: true,
                    buildings_inside_count: footprintResult.buildings_inside_count,
                    total_footprint_area_m2: footprintResult.total_footprint_area_m2,
                    polygon_area_m2: footprintResult.polygon_area_m2,
                    coverage_ratio: footprintResult.coverage_ratio,
                    findings: [], // filled below from live query / DB
                    status: 'complete',
                    cached: false,
                };
            } else if (footprintResult?.status === 'dataset_not_loaded') {
                footprintResult = { available: false, status: 'dataset_not_loaded', note: footprintResult.note };
            }
        }

        // Always attach live geometries for the map (cheap PostGIS + optional live OSM).
        // Root cause of "only Google Buildings": features lacked properties.source so the
        // Queue map styled every polygon orange; OSM/both legend never got tags.
        if (includeGeometries && footprintResult && footprintResult.status !== 'dataset_not_loaded') {
            try {
                const poly = cache.polygon_geojson;
                const lat = cache.latitude != null ? Number(cache.latitude) : null;
                const lng = cache.longitude != null ? Number(cache.longitude) : null;
                let spatialSql;
                let params;
                if (poly) {
                    spatialSql = `
                        WITH search_geog AS (
                          SELECT ST_GeogFromText('SRID=4326;' || ST_AsText(ST_GeomFromGeoJSON($1::text))) AS geog
                        )
                        SELECT
                          ST_Area((SELECT geog FROM search_geog))::numeric AS polygon_area_m2,
                          json_agg(
                            json_build_object(
                              'type', 'Feature',
                              'geometry', ST_AsGeoJSON(bf.geom::geometry)::json,
                              'properties', json_build_object(
                                'confidence', bf.confidence,
                                'area_in_meters', bf.area_in_meters,
                                'source_version', bf.source_version
                              )
                            ) ORDER BY bf.confidence DESC
                          ) FILTER (WHERE bf.id IS NOT NULL) AS building_features
                        FROM (
                          SELECT bf.id, bf.geom, bf.confidence, bf.area_in_meters, bf.source_version
                          FROM building_footprints_abuja bf, search_geog
                          WHERE ST_Intersects(bf.geom, search_geog.geog) AND bf.confidence >= 0.7
                          LIMIT 400
                        ) bf, search_geog`;
                    params = [poly];
                } else if (lat != null && lng != null) {
                    spatialSql = `
                        WITH search_geog AS (
                          SELECT ST_Buffer(ST_GeogFromText('SRID=4326;POINT(' || $1 || ' ' || $2 || ')'), 40) AS geog
                        )
                        SELECT
                          ST_Area((SELECT geog FROM search_geog))::numeric AS polygon_area_m2,
                          json_agg(
                            json_build_object(
                              'type', 'Feature',
                              'geometry', ST_AsGeoJSON(bf.geom::geometry)::json,
                              'properties', json_build_object(
                                'confidence', bf.confidence,
                                'area_in_meters', bf.area_in_meters,
                                'source_version', bf.source_version
                              )
                            ) ORDER BY bf.confidence DESC
                          ) FILTER (WHERE bf.id IS NOT NULL) AS building_features
                        FROM (
                          SELECT bf.id, bf.geom, bf.confidence, bf.area_in_meters, bf.source_version
                          FROM building_footprints_abuja bf, search_geog
                          WHERE ST_Intersects(bf.geom, search_geog.geog) AND bf.confidence >= 0.7
                          LIMIT 400
                        ) bf, search_geog`;
                    params = [lng, lat];
                }
                if (spatialSql) {
                    const { rows: geoRows } = await pool.query(spatialSql, params);
                    const g = geoRows[0] || {};
                    const rawFeatures = (g.building_features || []).map((f) => {
                        const sv = f?.properties?.source_version;
                        const source = verification.mapFootprintSourceVersion(sv);
                        return {
                            ...f,
                            properties: {
                                ...(f.properties || {}),
                                source,
                                source_version: sv || null,
                            },
                            source,
                            source_version: sv || null,
                            confidence: f?.properties?.confidence,
                            geom: f.geometry,
                        };
                    });

                    // Split PostGIS rows: Google OB as primary; OSM/MS as extras for merge.
                    const primary = rawFeatures.filter((f) => f.properties.source === 'open_buildings');
                    const storedExtras = rawFeatures
                        .filter((f) => f.properties.source !== 'open_buildings')
                        .map((f) => ({
                            type: 'Feature',
                            geometry: f.geometry,
                            properties: { ...f.properties },
                        }));

                    let liveOsm = [];
                    if (lat != null && lng != null) {
                        try {
                            liveOsm = await fetchOsmBuildings(lat, lng, 80);
                        } catch (osmErr) {
                            console.warn('[geo-checks] live OSM skipped:', osmErr.message);
                        }
                    }

                    const mergePrimary = primary.length
                        ? primary
                        : rawFeatures.map((f) => ({
                            ...f,
                            source: f.properties?.source || 'open_buildings',
                        }));
                    const { merged, stats: mergeStats } = mergeFootprints(
                        mergePrimary,
                        [...storedExtras, ...(liveOsm || [])],
                    );
                    // If DB had only OSM rows and no OB primary, still show them.
                    const features = (merged && merged.length)
                        ? merged
                        : rawFeatures.map((f) => ({
                            type: 'Feature',
                            geometry: f.geometry,
                            properties: f.properties,
                        }));

                    const buildingsInside = features.length
                        || Number(footprintResult.buildings_inside_count)
                        || 0;
                    const footprintArea = features.reduce(
                        (sum, f) => sum + (Number(f.properties?.area_in_meters) || 0),
                        0,
                    ) || Number(footprintResult.total_footprint_area_m2) || 0;
                    const polygonArea = g.polygon_area_m2 != null
                        ? Number(g.polygon_area_m2)
                        : (footprintResult.polygon_area_m2 ?? null);
                    const coverageRatio = polygonArea && polygonArea > 0 ? footprintArea / polygonArea : null;
                    const propType = (cache.property_type || '').toLowerCase();
                    const isLand = ['land', 'plots'].includes(propType);
                    const findings = [];
                    if (!isLand && buildingsInside === 0) {
                        findings.push({
                            code: 'footprint.no_buildings_detected',
                            severity: 'block',
                            state: 'fail',
                            message: `No building footprints detected in reference datasets for a "${propType || 'property'}" listing.`,
                        });
                    } else if (buildingsInside > 0) {
                        findings.push({
                            code: 'footprint.buildings_detected',
                            severity: 'info',
                            state: 'pass',
                            message: `${buildingsInside} building footprint(s) detected. Total footprint: ${footprintArea.toFixed(0)} m².`,
                        });
                    }
                    footprintResult = {
                        ...footprintResult,
                        available: true,
                        buildings_inside_count: buildingsInside,
                        total_footprint_area_m2: Number(Number(footprintArea).toFixed(2)),
                        polygon_area_m2: polygonArea != null ? Number(Number(polygonArea).toFixed(2)) : null,
                        coverage_ratio: coverageRatio != null ? Number(coverageRatio.toFixed(4)) : null,
                        findings: footprintResult.findings?.length ? footprintResult.findings : findings,
                        listing_polygon: poly ? (typeof poly === 'string' ? JSON.parse(poly) : poly) : null,
                        building_footprints: {
                            type: 'FeatureCollection',
                            features,
                        },
                        source_stats: mergeStats || null,
                    };
                }
            } catch (e) {
                console.warn('[geo-checks] geometry attach skipped:', e.message);
            }
        }

        // ── Satellite vision (persist when stale) ────────────────────────────
        let satelliteResult = null;
        let satelliteCached = false;
        if (satFresh) {
            satelliteCached = true;
            const analysis = cache.satellite_vision_result;
            const { rows: satFindings } = await pool.query(
                `SELECT code, severity, state, message, payload
                 FROM verification_findings
                 WHERE verification_id = $1 AND code LIKE 'satellite.%'
                 ORDER BY severity DESC, created_at DESC`,
                [verificationId]
            );
            satelliteResult = {
                status: 'complete',
                cached: true,
                checked_at: cache.satellite_vision_at,
                analysis,
                findings: (satFindings || []).map((f) => ({
                    code: f.code,
                    severity: f.severity,
                    state: f.state === 'open' ? (f.severity === 'info' ? 'pass' : 'fail') : f.state,
                    message: f.message,
                })),
                center: {
                    lat: cache.latitude != null ? Number(cache.latitude) : null,
                    lng: cache.longitude != null ? Number(cache.longitude) : null,
                },
            };
        } else {
            try {
                satelliteResult = await verification.analyzeSatelliteVision(pool, verificationId);
            } catch (e) {
                console.warn('[geo-checks] satellite vision failed (non-fatal):', e.message);
                satelliteResult = { status: 'error', note: e.message };
            }
            if (satelliteResult && satelliteResult.status === 'complete') {
                const writeClient = await pool.connect();
                try {
                    await writeClient.query('BEGIN');
                    satelliteResult = await verification.persistSatelliteVisionResult(
                        writeClient,
                        verificationId,
                        satelliteResult
                    );
                    await writeClient.query('COMMIT');
                } catch (e) {
                    try { await writeClient.query('ROLLBACK'); } catch { /* ignore */ }
                    console.warn('[geo-checks] satellite persist failed (non-fatal):', e.message);
                } finally {
                    writeClient.release();
                }
                const analysis = satelliteResult.analysis || {};
                const derived = [];
                if (analysis.property_type_match === 'mismatch') {
                    derived.push({ code: 'satellite.type_mismatch', severity: 'block', state: 'fail', message: analysis.ai_summary || 'Type mismatch' });
                }
                if (Number(analysis.structures_visible) > 0 && analysis.property_type_match !== 'mismatch') {
                    derived.push({
                        code: 'satellite.structures_confirmed',
                        severity: 'info',
                        state: 'pass',
                        message: `AI confirms ${analysis.structures_visible} structure(s) on live imagery.`,
                    });
                }
                if ((analysis.anomalies || []).length > 0) {
                    derived.push({
                        code: 'satellite.anomalies_detected',
                        severity: 'info',
                        state: 'pass',
                        message: `AI observed: ${analysis.anomalies.join('; ')}`,
                    });
                }
                satelliteResult = {
                    status: 'complete',
                    cached: false,
                    analysis,
                    findings: derived,
                    center: {
                        lat: cache.latitude != null ? Number(cache.latitude) : null,
                        lng: cache.longitude != null ? Number(cache.longitude) : null,
                    },
                };
            }
        }

        // Anomaly + location ladder + capture content QA BEFORE trust.
        // Without this, geo-only coverage stamped trust 100 / Looks solid on junk.
        try {
            const anomalyClient = await pool.connect();
            try {
                await anomalyClient.query('BEGIN');
                await withSavepoint(anomalyClient, 'sp_geo_checks_anomaly', () =>
                    verification.runAnomalyChecks(anomalyClient, verificationId)
                );
                await anomalyClient.query('COMMIT');
            } catch (e) {
                try { await anomalyClient.query('ROLLBACK'); } catch { /* ignore */ }
                console.warn('[geo-checks] anomaly checks failed (non-fatal):', e.message);
            } finally {
                anomalyClient.release();
            }
        } catch (e) {
            console.warn('[geo-checks] anomaly connect failed (non-fatal):', e.message);
        }

        let trust = null;
        try {
            trust = await verification.computeTrustScore(pool, verificationId);
        } catch { /* non-fatal */ }

        // ── Sentinel temporal (persist when needed / stale) ──────────────────
        let sentinelResult = null;
        let sentinelCached = false;
        try {
            const sentClient = await pool.connect();
            try {
                await sentClient.query('BEGIN');
                sentinelResult = await withSavepoint(sentClient, 'sp_geo_checks_sentinel', () =>
                    verification.runSentinelTemporalCheck(sentClient, verificationId, { force })
                );
                await sentClient.query('COMMIT');
            } catch (e) {
                try { await sentClient.query('ROLLBACK'); } catch { /* ignore */ }
                console.warn('[geo-checks] sentinel failed (non-fatal):', e.message);
                sentinelResult = { status: 'error', note: e.message };
            } finally {
                sentClient.release();
            }
            sentinelCached = !!(sentinelResult && sentinelResult.cached);
            if (sentinelResult && sentinelResult.status === 'complete') {
                try {
                    trust = await verification.computeTrustScore(pool, verificationId);
                } catch { /* non-fatal */ }
            }
        } catch (e) {
            console.warn('[geo-checks] sentinel connect failed (non-fatal):', e.message);
            sentinelResult = { status: 'error', note: e.message };
        }

        // Soft AI auto-notify when geo/AI vision raised clear problems (never blocks).
        let autoWhatsapp = null;
        try {
            if (listingId && verificationId) {
                const ops = require('../services/intakeSellerOps');
                autoWhatsapp = await ops.maybeAutoNotifyVerificationProblems({
                    listingId,
                    verificationId,
                    trigger: force ? 'geo_checks_force' : 'geo_checks',
                });
            }
        } catch (waErr) {
            console.warn('[geo-checks] auto WhatsApp soft-fail:', waErr.message);
            autoWhatsapp = { ok: false, skipped: false, error: waErr.message };
        }

        res.json({
            footprint: footprintResult,
            satellite: satelliteResult,
            sentinel: sentinelResult,
            cached: {
                footprint: footprintCached,
                satellite: satelliteCached,
                sentinel: sentinelCached,
            },
            trust,
            auto_whatsapp: autoWhatsapp,
        });
    } catch (err) {
        console.error('[geo-checks]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// Resolve a single finding. Reviewer says either 'resolved' (the issue was
// fixed) or 'waived' (we accept the risk; mandatory note).
router.patch('/verifications/:id/price-opinion', verifyAdminRole, async (req, res) => {
    try {
        const { low, mid, high } = req.body;
        // Find the most recent price opinion for this verification
        const { rows: po } = await pool.query(
            `SELECT id FROM listing_price_opinions WHERE verification_id = $1 ORDER BY created_at DESC LIMIT 1`,
            [req.params.id]
        );
        if (po.length === 0) return res.status(404).json({ error: 'Price opinion not found' });
        
        await pool.query(
            `UPDATE listing_price_opinions 
             SET low_ngn = $1, mid_ngn = $2, high_ngn = $3 
             WHERE id = $4`,
            [low || null, mid || null, high || null, po[0].id]
        );
        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

router.patch('/findings/:findingId/payload', verifyAdminRole, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `UPDATE verification_findings 
             SET payload = payload || $1::jsonb, updated_at = NOW() 
             WHERE id::text = $2 RETURNING *`,
            [JSON.stringify(req.body.payload), req.params.findingId]
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Finding not found' });
        res.json(rows[0]);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

router.patch('/findings/:findingId', verifyAdminRole, async (req, res) => {
    const body = req.body || {};
    // Accept `status` as a legacy alias — some clients sent {"status":"waived"}.
    const state = body.state || body.status;
    const note = body.note;
    if (!['resolved', 'waived', 'acknowledged'].includes(state)) {
        return res.status(400).json({ error: "state must be one of 'resolved','waived','acknowledged'" });
    }
    if (state === 'waived' && !(note && String(note).trim())) {
        return res.status(400).json({ error: 'A note is required when waiving a finding.' });
    }
    const findingId = String(req.params.findingId || '').trim();
    try {
        // Idempotent: already in the requested state → success.
        const { rows: current } = await pool.query(
            `SELECT * FROM verification_findings WHERE id::text = $1 LIMIT 1`,
            [findingId]
        );
        if (current.length === 0) {
            return res.status(404).json({
                error: 'Finding not found',
                hint: 'It may have been cleared by a recheck — refresh the verification detail.',
            });
        }
        if (current[0].state === state) {
            let trust = null;
            try {
                trust = await verification.computeTrustScore(pool, current[0].verification_id);
            } catch (e) {
                console.warn('[findings] trust recompute failed (non-fatal):', e.message);
            }
            return res.json({ ...current[0], trust });
        }

        const { rows } = await pool.query(
            `UPDATE verification_findings
             SET state = $1, resolution_note = $2, resolved_at = NOW()
             WHERE id::text = $3
             RETURNING *`,
            [state, note || null, findingId]
        );
        if (rows.length === 0) {
            return res.status(404).json({
                error: 'Finding not found',
                hint: 'It may have been cleared by a recheck — refresh the verification detail.',
            });
        }
        // Resolving/waiving a finding changes the trust math — recompute.
        let trust = null;
        try {
            trust = await verification.computeTrustScore(pool, rows[0].verification_id);
        } catch (e) {
            console.warn('[findings] trust recompute failed (non-fatal):', e.message);
        }
        res.json({ ...rows[0], trust });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// The decision endpoint. The single function that flips a listing from
// 'submitted' to 'verified' (or 'rejected' / 'needs_info'). Refuses to verify
// while any 'block' finding is still open — the rule lives here, not in the UI.
// Needs info / Rejected soft-notify the lister on WhatsApp (never blocks status).
router.post('/verifications/:listingId/decision', verifyAdminRole, async (req, res) => {
    const { decision, reason, reviewer_user_id, notify_whatsapp } = req.body || {};
    if (!['verified', 'rejected', 'needs_info'].includes(decision)) {
        return res.status(400).json({ error: "decision must be 'verified','rejected', or 'needs_info'" });
    }

    const reasonText = reason == null ? '' : String(reason).trim();
    if ((decision === 'rejected' || decision === 'needs_info') && !reasonText) {
        return res.status(400).json({
            error: decision === 'rejected'
                ? 'A rejection reason is required'
                : 'A needs-info reason is required',
        });
    }

    const client = await pool.connect();
    let listingId = null;
    let listingRow = null;
    let trust = null;
    try {
        await client.query('BEGIN');

        listingId = await resolveListingIdForVerificationParam(client, req.params.listingId);
        if (!listingId) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Property not found' });
        }

        const verificationId = await verification.ensureVerificationRow(client, listingId);
        if (!verificationId) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Property not found' });
        }

        if (decision === 'verified') {
            const { rows: blocks } = await client.query(
                `SELECT id, code, message FROM verification_findings
                 WHERE verification_id = $1 AND state = 'open' AND severity = 'block'`,
                [verificationId]
            );
            if (blocks.length > 0) {
                await client.query('ROLLBACK');
                return res.status(409).json({
                    error: 'Cannot verify — open block-severity findings remain. Resolve or waive them first.',
                    open_blocks: blocks,
                });
            }
            await client.query(
                `UPDATE listing_verifications
                 SET verified_by_user_id = $1, verified_at = NOW(),
                     rejection_reason = NULL, updated_at = NOW()
                 WHERE id = $2`,
                [reviewer_user_id || null, verificationId]
            );

            // Promote to structured property_id PB-string on verification if not already present.
            // Never fail the verify decision if ID generation errors — visibility flip is the priority.
            try {
            const { rows: propData } = await client.query(
                `SELECT property_id, city, location FROM properties WHERE id::text = $1`,
                [listingId]
            );
            if (propData.length > 0 && !propData[0].property_id) {
                    const cityCode = getCityCode(propData[0].city || propData[0].location || '') || 'ABJ';
                    const generatedId = await generatePropertyId(cityCode);
                
                await client.query(
                    `UPDATE properties SET property_id = $1, updated_at = NOW() WHERE id::text = $2`,
                    [generatedId, listingId]
                );
                
                await client.query(
                    `UPDATE listing_verifications SET listing_id = $1, updated_at = NOW() WHERE listing_id::text = $2`,
                    [generatedId, listingId]
                );
                }
            } catch (idErr) {
                console.error('[POST /admin/verifications/:id/decision] property_id promote skipped:', idErr.message);
            }
        } else if (decision === 'rejected' || decision === 'needs_info') {
            // Store ops reason for both rejected and needs_info (agency portal + WA copy).
            await client.query(
                `UPDATE listing_verifications SET rejection_reason = $1, updated_at = NOW()
                 WHERE id = $2`,
                [reasonText, verificationId]
            );
        }

        // Verifying a listing also takes it live: flip status 'pending' → 'active'
        // so it stops showing as pending in the agency view. Other decisions leave
        // the lifecycle status untouched.
        // NOTE: do not RETURNING owner_id — production `properties` has no owner_id
        // column (ownership is agency_id). Referencing it aborts verify with:
        //   column "owner_id" does not exist
        const nextStatus = decision === 'verified' ? 'active' : null;
        const { rows: lrows } = await client.query(
            `UPDATE properties
             SET verification_status = $1,
                 status = COALESCE($2, status),
                 updated_at = NOW()
             WHERE id::text = $3
             RETURNING id, title, status, verification_status, property_id, agency_id`,
            [decision, nextStatus, listingId]
        );

        // Legacy auto-agency-from-owner path removed: properties.owner_id does not
        // exist in production. Agency ownership is set at listing create/edit time.

        trust = await verification.computeTrustScore(client, verificationId);
        listingRow = lrows[0];

        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK');
        return res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }

    // Soft WhatsApp after commit — never roll back status if Twilio fails.
    let whatsapp = null;
    const shouldNotify =
        (decision === 'rejected' || decision === 'needs_info') &&
        notify_whatsapp !== false &&
        notify_whatsapp !== 'false';
    if (shouldNotify && listingId) {
        try {
            const ops = require('../services/intakeSellerOps');
            whatsapp = await ops.notifyListingDecisionWhatsApp({
                listingId,
                decision,
                reason: reasonText,
                source: 'ops',
                // Ops explicitly acted — allow re-send even if AI already messaged.
                skipDedupe: true,
            });
        } catch (waErr) {
            console.warn(
                '[POST /admin/verifications/:id/decision] WhatsApp soft-fail:',
                waErr.message,
            );
            whatsapp = {
                ok: false,
                error: waErr.message || 'WhatsApp failed',
                skipped: false,
            };
        }
    }

    res.json({ listing: listingRow, trust, whatsapp });
});

// ─────────────────────────────────────────────────────────────────────────────
// MoU records (admin-side)
// ─────────────────────────────────────────────────────────────────────────────

router.get('/mous', verifyAdminRole, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT m.*, a.name AS agency_name
             FROM mou_records m JOIN agencies a ON a.id = m.agency_id
             ORDER BY m.created_at DESC`
        );
        res.json({ items: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/mous', verifyAdminRole, async (req, res) => {
    const b = req.body || {};
    if (!b.agency_id || !b.counterparty_legal_name || !b.effective_date) {
        return res.status(400).json({ error: 'agency_id, counterparty_legal_name, and effective_date are required.' });
    }
    try {
        const { rows } = await pool.query(
            `INSERT INTO mou_records (
                agency_id, counterparty_legal_name, counterparty_cac_rc_number,
                commission_pct, attribution_window_months, payout_proportional,
                indemnity_clause, effective_date, expiry_date, status,
                document_url, counter_signed_at, notes
             ) VALUES ($1,$2,$3,
                       COALESCE($4,5.0), COALESCE($5,12), COALESCE($6,TRUE),
                       COALESCE($7,TRUE), $8, $9, COALESCE($10,'draft'),
                       $11, $12, $13)
             RETURNING *`,
            [
                b.agency_id, b.counterparty_legal_name, b.counterparty_cac_rc_number || null,
                b.commission_pct, b.attribution_window_months, b.payout_proportional,
                b.indemnity_clause, b.effective_date, b.expiry_date || null, b.status,
                b.document_url || null, b.counter_signed_at || null, b.notes || null,
            ]
        );
        res.status(201).json(rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.patch('/mous/:id', verifyAdminRole, async (req, res) => {
    const allowed = [
        'counterparty_legal_name', 'counterparty_cac_rc_number',
        'commission_pct', 'attribution_window_months', 'payout_proportional',
        'indemnity_clause', 'expiry_date', 'status',
        'document_url', 'counter_signed_at', 'notes',
    ];
    const sets = [];
    const values = [];
    let i = 1;
    for (const k of allowed) {
        if (req.body[k] !== undefined) {
            sets.push(`${k} = $${i++}`);
            values.push(req.body[k]);
        }
    }
    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update' });
    sets.push('updated_at = NOW()');
    values.push(req.params.id);
    try {
        const { rows } = await pool.query(
            `UPDATE mou_records SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`,
            values
        );
        if (rows.length === 0) return res.status(404).json({ error: 'MoU not found' });
        res.json(rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Orphan GCS objects under agency-listings/{agency_id}/…
// ─────────────────────────────────────────────────────────────────────────────

/** @returns {Promise<boolean>} */
async function bucketObjectUrlLinked(url) {
    const { rows: pm } = await pool.query(
        `SELECT 1 FROM property_media WHERE url = $1 LIMIT 1`,
        [url]
    );
    if (pm.length > 0) return true;

    const { rows: p } = await pool.query(
        `SELECT 1 FROM properties WHERE cover_image_url = $1 LIMIT 1`,
        [url]
    );
    return p.length > 0;
}

/** Scan agency-listings/** ; orphans = objects not referenced on any property row or property_images.url */
async function scanAgencyListingOrphans(maxScan) {
    const bucketName = listingsBucket();
    const prefix = 'agency-listings/';
    const files = await listKeys(prefix, maxScan);

    const orphans = [];
    let scanned = 0;
    for (const name of files) {
        const parts = name.split('/');
        if (parts[0] !== 'agency-listings' || parts.length < 3) continue;
        if (scanned >= maxScan) break;
        scanned += 1;

        const url = publicUrlForKey(name);
        const linked = await bucketObjectUrlLinked(url);
        if (!linked) {
            orphans.push({ url, path: name, agency_id: parts[1] });
        }
    }
    return { orphans, scanned, bucketName };
}

/** Normalize JSONB images column to URL strings */
function imageUrlsFromRow(images) {
    const arr = Array.isArray(images) ? images : [];
    return arr.map((x) => (typeof x === 'string' ? x : x && x.url)).filter(Boolean);
}

// GET /admin/orphan-bucket-images — scan agency-listings/** not referenced on any property
router.get('/orphan-bucket-images', verifyAdminRole, async (req, res) => {
    const maxScan = Math.min(parseInt(req.query.max, 10) || 5000, 15000);

    try {
        const { orphans, scanned, bucketName } = await scanAgencyListingOrphans(maxScan);
        res.json({ orphans, scanned, bucket: bucketName, max_scan: maxScan });
    } catch (err) {
        console.error('[orphan-bucket-images GET]', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /admin/orphan-bucket-images/delete — remove orphan GCS objects (same orphan logic as GET).
// Requires confirm=DELETE_ORPHANS (query or body) unless dryRun is true.
router.post('/orphan-bucket-images/delete', verifyAdminRole, express.json(), async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const dryRun = Boolean(body.dryRun);
    const maxScan = Math.min(
        parseInt(body.max, 10) || parseInt(req.query.max, 10) || 5000,
        15000
    );
    const confirm =
        req.query.confirm === 'DELETE_ORPHANS' || body.confirm === 'DELETE_ORPHANS';

    if (!dryRun && !confirm) {
        return res.status(400).json({
            error: 'Confirmation required for orphan delete',
            hint: 'Pass confirm=DELETE_ORPHANS (query or body) or dryRun: true',
        });
    }

    try {
        const { orphans, scanned, bucketName } = await scanAgencyListingOrphans(maxScan);
        const failed = [];

        if (dryRun) {
            return res.json({
                deleted: 0,
                failed: [],
                dryRun: true,
                scanned,
                orphans_found: orphans.length,
                bucket: bucketName,
            });
        }

        let deleted = 0;
        for (const o of orphans) {
            try {
                await deleteObject(o.path);
                deleted += 1;
            } catch (e) {
                failed.push({ path: o.path, error: e.message || String(e) });
            }
        }

        res.json({
            deleted,
            failed,
            dryRun: false,
            scanned,
            orphans_found: orphans.length,
            bucket: bucketName,
        });
    } catch (err) {
        console.error('[orphan-bucket-images delete]', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /admin/orphan-bucket-images/attach — body: { path, propertyId }
router.post('/orphan-bucket-images/attach', verifyAdminRole, express.json(), async (req, res) => {
    const bucketName = listingsBucket();
    const PUBLIC = `https://${CDN_DOMAIN}/`;

    const objectPath = req.body && req.body.path;
    const propertyId = req.body && req.body.propertyId;
    if (!objectPath || typeof objectPath !== 'string' || !propertyId) {
        return res.status(400).json({ error: 'path and propertyId are required' });
    }
    if (!objectPath.startsWith('agency-listings/') || objectPath.includes('..')) {
        return res.status(400).json({ error: 'Invalid path' });
    }

    const url = `${PUBLIC}${objectPath.replace(/^\/+/, '')}`;

    try {
        const { rows } = await pool.query(
            `SELECT id::text AS id FROM properties
             WHERE id::text = $1 OR details->>'external_property_id' = $1
             LIMIT 1`,
            [String(propertyId)]
        );
        if (rows.length === 0) {
            return res.status(404).json({ error: 'Property not found' });
        }

        const pid = rows[0].id;
        
        // Sync to relational media (source of truth)
        const { rows: existingMedia } = await pool.query(
            `SELECT url FROM property_media WHERE property_id::text = $1 ORDER BY position ASC`,
            [pid]
        );
        const urls = existingMedia.map(m => m.url);
        if (!urls.includes(url)) {
            await pool.query(
                `INSERT INTO property_media (property_id, url, position)
                 VALUES ($1, $2, (SELECT COALESCE(MAX(position)+1, 0) FROM property_media WHERE property_id::text = $1))`,
                [pid, url]
            );
        }

        await pool.query(
            `UPDATE properties
             SET cover_image_url = COALESCE(cover_image_url, $1),
                 updated_at = NOW()
             WHERE id::text = $2`,
            [url, pid]
        );

        // (Legacy property_images sync removed as it is superseded by property_media)

        res.json({ ok: true, url, path: objectPath, propertyId: pid });
    } catch (err) {
        console.error('[orphan-bucket-images attach]', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// One-shot bucket image import
// ─────────────────────────────────────────────────────────────────────────────
// POST /admin/import-bucket-images
//
// Walks listings-bucket {admin-listings,agency-listings}/** and:
//   - if the URL is already referenced by a properties row (in images JSONB
//     or cover_image_url), counts it as already_linked and ensures a
//     property_images row exists.
//   - otherwise reports it as orphaned (the bucket layout doesn't encode
//     listing_id in the path, only agency_id, so per-listing attribution
//     isn't possible from the path alone).
//
// Idempotent — safe to re-run.

router.post('/import-bucket-images', verifyAdminRole, async (req, res) => {
    const bucketName = listingsBucket();
    const prefixes   = ['admin-listings/', 'agency-listings/'];

    const stats = {
        total_objects: 0,
        already_linked: 0,
        newly_inserted: 0,
        skipped_duplicate_image_row: 0,
        orphaned: 0,
    };
    const orphans     = [];
    const sample_rows = [];

    try {
        for (const prefix of prefixes) {
            const files = await listKeys(prefix, 15000);
            for (const name of files) {
                stats.total_objects += 1;
                const url = publicUrlForKey(name);

                // Try to find a properties row that already references this URL.
                // Priority 1: property_media (the source of truth)
                const { rows: mediaMatches } = await pool.query(
                    `SELECT property_id::text AS id FROM property_media WHERE url = $1 LIMIT 1`,
                    [url]
                );

                let listingId = null;
                if (mediaMatches.length > 0) {
                    listingId = mediaMatches.rows[0]?.id || mediaMatches[0].id;
                } else {
                    // Priority 2: cover_image_url
                    const { rows: coverMatches } = await pool.query(
                        `SELECT id::text AS id FROM properties WHERE cover_image_url = $1 LIMIT 1`,
                        [url]
                    );
                    if (coverMatches.length > 0) {
                        listingId = coverMatches[0].id;
                    }
                }

                if (!listingId) {
                    stats.orphaned += 1;
                    if (orphans.length < 25) orphans.push(url);
                    continue;
                }

                stats.already_linked += 1;

                // Make sure property_media has a row too. 
                const { rows: existing } = await pool.query(
                    `SELECT 1 FROM property_media
                     WHERE property_id::text = $1 AND url = $2 LIMIT 1`,
                    [listingId, url]
                );
                if (existing.length > 0) {
                    stats.skipped_duplicate_image_row += 1;
                    continue;
                }

                const { rows: countRows } = await pool.query(
                    `SELECT COUNT(*)::int AS n FROM property_media WHERE property_id::text = $1`,
                    [listingId]
                );

                let inserted = null;
                try {
                    const { rows: ins } = await pool.query(
                        `INSERT INTO property_media (property_id, url, position)
                         VALUES ($1, $2, $3)
                         RETURNING id, property_id, url, position`,
                        [listingId, url, countRows[0].n]
                    );
                    inserted = ins[0];
                    stats.newly_inserted += 1;
                    if (sample_rows.length < 5) sample_rows.push(inserted);
                } catch (e) {
                    stats.skipped_duplicate_image_row += 1;
                }
            }
        }

        res.json({ success: true, bucket: bucketName, stats, sample_rows, orphans });
    } catch (err) {
        console.error('[import-bucket-images]', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * POST /admin/properties/:id/embed
 * Legacy path from older dashboards (/api/admin/be/admin/properties/…/embed).
 * Same behavior as POST /properties/:id/embed — no-op until embeddings ship.
 */
router.post('/properties/:id/embed', verifyAdminRole, async (req, res) => {
    try {
        const id = req.params.id == null ? '' : String(req.params.id).trim();
        if (!id) return res.status(400).json({ success: false, error: 'Property id required' });

        const { rows } = await pool.query(
            `SELECT id FROM properties WHERE id::text = $1 LIMIT 1`,
            [id],
        );
        if (rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Listing not found' });
        }

        return res.status(200).json({
            success: true,
            message: 'Embedding refresh acknowledged (vector index not configured).',
            skipped: true,
        });
    } catch (err) {
        console.error('[POST /admin/properties/:id/embed]', err);
        return res.status(500).json({ success: false, error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Manual (ad-hoc) footprint check — no listing required.
// ─────────────────────────────────────────────────────────────────────────────
// POST /admin/manual-footprint-check
// Body: { latitude, longitude, polygon_geojson, property_type }
//
// Same spatial logic as GET /listings/:id/footprint-check, but works with
// raw coordinates supplied by the admin from the Manual Verification panel.
router.post('/manual-footprint-check', verifyAdminRole, async (req, res) => {
    try {
        const { latitude, longitude, polygon_geojson, property_type } = req.body || {};

        // Build a geography to intersect against.
        let searchGeogSql;
        const params = [];
        let latN = null, lngN = null;

        if (polygon_geojson) {
            let polyStr = typeof polygon_geojson === 'string'
                ? polygon_geojson.trim()
                : JSON.stringify(polygon_geojson);
            try {
                JSON.parse(polyStr);
            } catch {
                return res.status(400).json({ error: 'polygon_geojson is not valid JSON.' });
            }
            params.push(polyStr);
            searchGeogSql = `ST_GeogFromText('SRID=4326;' || ST_AsText(ST_GeomFromGeoJSON($1::text)))`;
            // Derive centroid for OSM query
            try {
                const geom = JSON.parse(polyStr);
                const coords = geom.type === 'Feature' ? geom.geometry?.coordinates?.[0] : geom.coordinates?.[0];
                if (coords && coords.length > 0) {
                    lngN = coords.reduce((s, c) => s + c[0], 0) / coords.length;
                    latN = coords.reduce((s, c) => s + c[1], 0) / coords.length;
                }
            } catch { /* fallback to lat/lng params */ }
        } else if (latitude != null && longitude != null) {
            latN = parseFloat(latitude);
            lngN = parseFloat(longitude);
            if (isNaN(latN) || isNaN(lngN)) {
                return res.status(400).json({ error: 'latitude and longitude must be valid numbers.' });
            }
            params.push(lngN, latN);
            searchGeogSql = `ST_Buffer(ST_GeogFromText('SRID=4326;POINT(' || $1 || ' ' || $2 || ')'), 25)`;
        } else {
            return res.status(400).json({
                error: 'Provide either polygon_geojson or latitude + longitude.',
            });
        }

        // Fallback lat/lng from body if polygon centroid failed
        if (latN == null && latitude != null) latN = parseFloat(latitude);
        if (lngN == null && longitude != null) lngN = parseFloat(longitude);

        // Run Open Buildings PostGIS query + OSM Overpass query in parallel
        const obQueryPromise = (async () => {
            try {
                const { rows: cnt } = await pool.query(
                    `SELECT COUNT(*)::int AS n FROM building_footprints_abuja LIMIT 1`
                ).catch(() => ({ rows: [{ n: 0 }] }));
                if (!cnt[0] || cnt[0].n === 0) return { available: false, features: [], stats: {} };

                const spatialSql = `
                    WITH search_geog AS (SELECT ${searchGeogSql} AS geog)
                    SELECT
                      COUNT(*)::int AS buildings_inside_count,
                      COALESCE(SUM(bf.area_in_meters), 0)::numeric AS total_footprint_area_m2,
                      ST_Area((SELECT geog FROM search_geog))::numeric AS polygon_area_m2,
                      json_agg(
                          json_build_object(
                            'type', 'Feature',
                            'geometry', ST_AsGeoJSON(bf.geom::geometry)::json,
                            'properties', json_build_object(
                              'source', 'open_buildings',
                              'confidence', bf.confidence,
                              'area_in_meters', bf.area_in_meters
                            )
                          ) ORDER BY bf.confidence DESC
                      ) FILTER (WHERE bf.id IS NOT NULL) AS building_features
                    FROM (
                      SELECT bf.id, bf.geom, bf.confidence, bf.area_in_meters
                      FROM building_footprints_abuja bf, search_geog
                      WHERE ST_Intersects(bf.geom, search_geog.geog)
                        AND bf.confidence >= 0.7
                      LIMIT 200
                    ) bf, search_geog`;
                const { rows } = await pool.query(spatialSql, params);
                const r = rows[0] || {};
                return {
                    available: true,
                    features: r.building_features || [],
                    stats: {
                        buildings_inside_count: Number(r.buildings_inside_count) || 0,
                        total_footprint_area_m2: Number(r.total_footprint_area_m2) || 0,
                        polygon_area_m2: Number(r.polygon_area_m2) || null,
                    },
                };
            } catch (e) {
                console.warn('[footprint-check] OB query failed:', e.message);
                return { available: false, features: [], stats: {} };
            }
        })();

        const osmQueryPromise = (latN != null && lngN != null)
            ? fetchOsmBuildings(latN, lngN, 80)
            : Promise.resolve([]);

        const [obResult, osmFeatures] = await Promise.all([obQueryPromise, osmQueryPromise]);

        // Merge and deduplicate
        const obForMerge = (obResult.features || []).map(f => ({
            geom: f.geometry,
            confidence: f.properties?.confidence || 0,
        }));
        const { merged, stats: mergeStats } = mergeFootprints(obForMerge, osmFeatures);

        const totalBuildings = merged.length;
        const buildingsInside = obResult.stats?.buildings_inside_count || 0;
        const footprintArea = Number(obResult.stats?.total_footprint_area_m2) || 0;
        const polygonArea = obResult.stats?.polygon_area_m2 || null;
        const coverageRatio = polygonArea && polygonArea > 0 ? footprintArea / polygonArea : null;

        // Derive findings
        const findings = [];
        const propType = (property_type || '').toLowerCase();
        const isLand = ['land', 'plots', 'plot'].includes(propType);

        if (!isLand && totalBuildings === 0) {
            findings.push({
                code: 'footprint.no_buildings_detected',
                severity: 'block',
                state: 'fail',
                message: `No building footprints detected in reference datasets (Google Open Buildings + OpenStreetMap)${propType ? ` for a "${propType}" property` : ''}. The coordinates may be mislocated or no structures are present.`,
                details: { total_buildings: totalBuildings, polygon_area_m2: polygonArea },
            });
        } else if (isLand && totalBuildings > 0) {
            findings.push({
                code: 'footprint.buildings_on_land_plot',
                severity: 'flag',
                state: 'fail',
                message: `${totalBuildings} building(s) detected on what is declared as vacant land. Verify whether structures are present.`,
                details: { total_buildings: totalBuildings },
            });
        } else if (totalBuildings > 0) {
            const sourceParts = [];
            if (mergeStats.open_buildings > 0) sourceParts.push(`${mergeStats.open_buildings} from Google Open Buildings`);
            if (mergeStats.osm_only > 0) sourceParts.push(`${mergeStats.osm_only} from OpenStreetMap`);
            if (mergeStats.both > 0) sourceParts.push(`${mergeStats.both} confirmed by both`);
            findings.push({
                code: 'footprint.buildings_detected',
                severity: 'info',
                state: 'pass',
                message: `${totalBuildings} building footprint(s) detected — ${sourceParts.join(', ')}. Total footprint: ${footprintArea.toFixed(0)} m².`,
                details: { total_buildings: totalBuildings, total_footprint_area_m2: footprintArea, sources: mergeStats },
            });
        }

        if (coverageRatio !== null && !isLand && totalBuildings > 0) {
            if (coverageRatio < 0.01) {
                findings.push({
                    code: 'footprint.coverage_very_low', severity: 'flag', state: 'fail',
                    message: `Footprint coverage is only ${(coverageRatio * 100).toFixed(1)}% of the drawn polygon — unusually low for a developed property.`,
                    details: { coverage_ratio: coverageRatio, polygon_area_m2: polygonArea, footprint_area_m2: footprintArea },
                });
            } else if (coverageRatio > 0.95) {
                findings.push({
                    code: 'footprint.coverage_very_high', severity: 'flag', state: 'fail',
                    message: `Footprint covers ${(coverageRatio * 100).toFixed(1)}% of the polygon — the polygon may be drawn too tightly around the building.`,
                    details: { coverage_ratio: coverageRatio },
                });
            }
        }

        res.json({
            available: obResult.available,
            polygon_area_m2: polygonArea ? Number(Number(polygonArea).toFixed(2)) : null,
            buildings_inside_count: totalBuildings,
            total_footprint_area_m2: Number(footprintArea.toFixed(2)),
            coverage_ratio: coverageRatio !== null ? Number(coverageRatio.toFixed(4)) : null,
            findings,
            listing_polygon: polygon_geojson ? (typeof polygon_geojson === 'string' ? JSON.parse(polygon_geojson) : polygon_geojson) : null,
            building_footprints: {
                type: 'FeatureCollection',
                features: merged,
            },
            data_sources: {
                open_buildings: { count: mergeStats.open_buildings + mergeStats.both, available: obResult.available },
                osm: { count: mergeStats.osm_only + mergeStats.both, available: true },
                confirmed_by_both: mergeStats.both,
            },
        });
    } catch (err) {
        console.error('[manual-footprint-check]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── POST /admin/manual-satellite-analysis ────────────────────────────────────
// Runs Amazon Nova Pro Vision on the satellite image of raw coordinates. Nova is the
// LIVE GROUND TRUTH — what it sees on current satellite imagery is the primary
// verification. Open Buildings (2023 snapshot) + OSM (live community-edited)
// serve as corroborating reference datasets, not the source of truth.
router.post('/manual-satellite-analysis', verifyAdminRole, async (req, res) => {
    const { latitude, longitude, property_type, polygon_geojson } = req.body || {};
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    if (!lat || !lng || isNaN(lat) || isNaN(lng)) {
        return res.status(400).json({ error: 'Valid latitude and longitude are required.' });
    }

    const googleKey = process.env.GOOGLE_MAPS_KEY || process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_CLOUD_API_KEY || '';
    if (!googleKey) return res.status(503).json({ error: 'No Google API key configured for Maps Static API.' });

    const { bedrockConfigured, converseJson } = require('../services/bedrock');
    if (!bedrockConfigured()) {
        return res.status(503).json({ error: 'Propa AI Vision is not configured.' });
    }

    try {
        // Parse declared polygon if provided
        let declaredPolygon = null;
        let declaredPolygonWkt = null;
        if (polygon_geojson) {
            try {
                const parsed = typeof polygon_geojson === 'string' ? JSON.parse(polygon_geojson) : polygon_geojson;
                const geom = parsed.type === 'Feature' ? parsed.geometry : parsed;
                if (geom?.type === 'Polygon' && Array.isArray(geom.coordinates?.[0])) {
                    declaredPolygon = geom;
                    declaredPolygonWkt = JSON.stringify(geom);
                }
            } catch {/* ignore malformed */ }
        }

        // 1. Fetch Open Buildings (PostGIS) + OSM Overpass buildings in parallel
        const obPromise = (async () => {
            try {
                const sql = declaredPolygonWkt
                    ? `SELECT ST_AsGeoJSON(bf.geom::geometry) AS geom, bf.confidence
                       FROM building_footprints_abuja bf
                       WHERE ST_Intersects(
                           bf.geom,
                           ST_GeogFromText('SRID=4326;' || ST_AsText(ST_GeomFromGeoJSON($1::text)))
                       )
                       ORDER BY bf.confidence DESC
                       LIMIT 20`
                    : `SELECT ST_AsGeoJSON(bf.geom::geometry) AS geom, bf.confidence
                       FROM building_footprints_abuja bf
                       WHERE ST_DWithin(
                           bf.geom,
                           ST_GeogFromText('SRID=4326;POINT(${lng} ${lat})'),
                           40
                       )
                       ORDER BY bf.confidence DESC
                       LIMIT 20`;
                const { rows } = await pool.query(sql, declaredPolygonWkt ? [declaredPolygonWkt] : []);
                return rows.map(r => ({ geom: JSON.parse(r.geom), confidence: Number(r.confidence) }));
            } catch (e) {
                console.warn('[manual-satellite-analysis] OB query failed (non-fatal):', e.message);
                return [];
            }
        })();

        const osmPromise = fetchOsmBuildings(lat, lng, 80);

        const [obFootprints, osmFootprints] = await Promise.all([obPromise, osmPromise]);

        // Merge and deduplicate
        const { merged: allFootprints, stats: sourceStats } = mergeFootprints(obFootprints, osmFootprints);

        // Helper: fetch and parse JSON from a URL (non-fatal)
        async function fetchJson(url) {
            return new Promise((resolve) => {
                const request = https.get(url, (r) => {
                    const chunks = [];
                    r.on('data', c => chunks.push(c));
                    r.on('end', () => {
                        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
                        catch { resolve(null); }
                    });
                    r.on('error', () => resolve(null));
                });
                request.on('error', () => resolve(null));
                request.setTimeout(10000, () => { request.destroy(); resolve(null); });
            });
        }

        // 2. Build Static Maps URL with multi-source overlays
        //    Orange = Open Buildings, Cyan = OSM-only, Green = Confirmed by both
        //    Blue outline = declared plot boundary
        //    Limit to 10 footprints total to keep URL under Google's ~8KB cap.
        const obForOverlay = allFootprints.filter(f => f.properties?.source === 'open_buildings').slice(0, 5);
        const osmForOverlay = allFootprints.filter(f => f.properties?.source === 'osm').slice(0, 3);
        const bothForOverlay = allFootprints.filter(f => f.properties?.source === 'both').slice(0, 3);

        const makePathParam = (features, color) => features.map(f => {
            const coords = f.geometry?.coordinates?.[0] || [];
            if (coords.length < 3) return null;
            const points = coords.map(([x, y]) => `${y.toFixed(6)},${x.toFixed(6)}`).join('|');
            return `path=color:${color}|weight:2|fillcolor:${color.slice(0, 7)}80|${points}`;
        }).filter(Boolean);

        const overlayPaths = [
            ...makePathParam(obForOverlay, '0xf97316ff'),   // orange
            ...makePathParam(osmForOverlay, '0x06b6d4ff'),  // cyan
            ...makePathParam(bothForOverlay, '0x22c55eff'), // green
        ];

        let declaredPolygonPath = '';
        if (declaredPolygon) {
            const coords = declaredPolygon.coordinates[0] || [];
            const points = coords.map(([x, y]) => `${y.toFixed(6)},${x.toFixed(6)}`).join('|');
            declaredPolygonPath = `&path=color:0x2563ebff|weight:4|fillcolor:0x2563eb20|${points}`;
        }

        const staticUrlBase = `https://maps.googleapis.com/maps/api/staticmap?center=${lat},${lng}&zoom=18&size=640x640&maptype=satellite&key=${googleKey}`;
        const staticUrl = `${staticUrlBase}${overlayPaths.length > 0 ? '&' + overlayPaths.join('&') : ''}${declaredPolygonPath}`;

        // 3. Fetch satellite image + Street View in parallel
        const streetViewUrl = `https://maps.googleapis.com/maps/api/streetview?size=640x400&location=${lat},${lng}&fov=90&pitch=10&key=${googleKey}`;
        const streetViewMetaUrl = `https://maps.googleapis.com/maps/api/streetview/metadata?location=${lat},${lng}&key=${googleKey}`;

        const [imageBuffer, streetViewBuffer, streetViewMeta] = await Promise.all([
            new Promise((resolve, reject) => {
                const request = https.get(staticUrl, (imgRes) => {
                    const chunks = [];
                    imgRes.on('data', c => chunks.push(c));
                    imgRes.on('end', () => {
                        if (imgRes.statusCode !== 200) {
                            return reject(new Error(`Google Maps Static API returned status ${imgRes.statusCode}: ${Buffer.concat(chunks).toString('utf8')}`));
                        }
                        resolve(Buffer.concat(chunks));
                    });
                    imgRes.on('error', reject);
                });
                request.on('error', reject);
                request.setTimeout(15000, () => { request.destroy(); reject(new Error('Static Maps timeout')); });
            }),
            new Promise((resolve) => {
                const request = https.get(streetViewUrl, (r) => {
                    const chunks = [];
                    r.on('data', c => chunks.push(c));
                    r.on('end', () => {
                        if (r.statusCode !== 200) return resolve(null);
                        resolve(Buffer.concat(chunks));
                    });
                    r.on('error', () => resolve(null));
                });
                request.on('error', () => resolve(null));
                request.setTimeout(10000, () => { request.destroy(); resolve(null); });
            }),
            fetchJson(streetViewMetaUrl).catch(() => null),
        ]);

        const streetViewAvailable = streetViewMeta?.status === 'OK';
        const propType = property_type || 'property';
        const propTypeLower = propType.toLowerCase();

        // ── Property-type aware language ──────────────────────────────────────
        function scopeNoun() {
            if (['apartment', 'flat', 'studio', 'penthouse'].includes(propTypeLower)) return 'apartment building';
            if (['land', 'plots', 'plot'].includes(propTypeLower)) return 'plot';
            if (['commercial', 'office', 'shop', 'warehouse'].includes(propTypeLower)) return 'commercial property';
            if (['villa', 'duplex', 'house', 'bungalow', 'terrace', 'detached', 'semi-detached'].includes(propTypeLower)) return 'house';
            return 'property';
        }
        const noun = scopeNoun();

        // ── Google Places location intelligence ───────────────────────────────
        const [geocodeResp, placesResp] = await Promise.all([
            fetchJson(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${googleKey}`),
            fetchJson(`https://maps.googleapis.com/maps/api/place/nearbysearch/json?location=${lat},${lng}&radius=300&key=${googleKey}`),
        ]);

        const locationContext = {
            formatted_address: null,
            neighborhood: null,
            district: null,
            route: null,
            nearby_landmarks: [],
        };

        if (geocodeResp?.results?.length > 0) {
            locationContext.formatted_address = geocodeResp.results[0].formatted_address;
            for (const result of geocodeResp.results) {
                for (const comp of result.address_components || []) {
                    if (comp.types.includes('neighborhood') && !locationContext.neighborhood) locationContext.neighborhood = comp.long_name;
                    if ((comp.types.includes('sublocality') || comp.types.includes('sublocality_level_1')) && !locationContext.district) locationContext.district = comp.long_name;
                    if (comp.types.includes('route') && !locationContext.route) locationContext.route = comp.long_name;
                }
            }
        }
        if (placesResp?.results?.length > 0) {
            locationContext.nearby_landmarks = placesResp.results
                .filter(p => !p.types?.includes('political'))
                .slice(0, 8)
                .map(p => ({ name: p.name, types: (p.types || []).slice(0, 2), vicinity: p.vicinity }));
        }

        // 4. Amazon Nova Pro — live ground truth prompt
        const totalOverlays = overlayPaths.length;
        const hasDeclared = !!declaredPolygon;

        const scopeInstruction = hasDeclared
            ? `CRITICAL SCOPE: The BRIGHT BLUE OUTLINE in the image is the DECLARED BOUNDARY of the ${noun} for this listing. You must analyse ONLY what is INSIDE that blue boundary. Ignore everything outside it.`
            : `No declared boundary was provided. Focus your analysis on the area within roughly 40m of the centre of the image only — not the wider neighbourhood.`;

        // Multi-source overlay description
        let overlayContext = '';
        if (totalOverlays > 0) {
            const parts = [];
            if (obForOverlay.length > 0) parts.push(`${obForOverlay.length} ORANGE polygon(s) from Google Open Buildings (2023 historical snapshot)`);
            if (osmForOverlay.length > 0) parts.push(`${osmForOverlay.length} CYAN polygon(s) from OpenStreetMap (community-edited, frequently updated)`);
            if (bothForOverlay.length > 0) parts.push(`${bothForOverlay.length} GREEN polygon(s) confirmed by both datasets`);
            overlayContext = `The image has building footprint overlays from multiple reference datasets: ${parts.join('; ')}. These are REFERENCE DATA — your visual analysis of the current satellite imagery is the PRIMARY verification method. Assess whether each overlay sits on a real building, is offset, or sits on open ground.`;
        } else {
            overlayContext = `No building footprint polygons are overlaid (none found in either reference dataset for this ${noun}). Your live satellite analysis is the sole verification source.`;
        }

        // ── Property-type-specific guidance ────────────────────────────────────
        let typeGuidance = '';
        if (['apartment', 'flat', 'studio', 'penthouse'].includes(propTypeLower)) {
            typeGuidance = `IMPORTANT: This listing is for an INDIVIDUAL UNIT inside an apartment building, NOT the whole plot of land. The blue outline shows the apartment building's footprint. Expect ONE multi-storey building. "structures_visible" should typically be 1 (the apartment block itself).`;
        } else if (['land', 'plots', 'plot'].includes(propTypeLower)) {
            typeGuidance = `IMPORTANT: This listing is for VACANT LAND. The blue outline shows the plot boundary. You should NOT expect completed buildings inside. If you see permanent structures, that's a mismatch.`;
        } else if (['commercial', 'office', 'shop', 'warehouse'].includes(propTypeLower)) {
            typeGuidance = `IMPORTANT: This listing is a commercial property. Expect commercial-style structures (office blocks, retail, warehouses) — not residential dwellings.`;
        } else if (['villa', 'duplex', 'house', 'bungalow', 'terrace', 'detached', 'semi-detached'].includes(propTypeLower)) {
            typeGuidance = `IMPORTANT: This listing is a standalone house. Expect ONE (or a small cluster of related) residential structure(s) inside the blue boundary, typically with compound walls / private grounds.`;
        }

        // ── Location intelligence ─────────────────────────────────────────────
        const locationSummary = [
            locationContext.formatted_address ? `Address: ${locationContext.formatted_address}` : null,
            locationContext.neighborhood ? `Neighbourhood: ${locationContext.neighborhood}` : null,
            locationContext.district ? `District: ${locationContext.district}` : null,
            locationContext.route ? `Street: ${locationContext.route}` : null,
        ].filter(Boolean).join('\n');

        const landmarksSummary = locationContext.nearby_landmarks.length > 0
            ? `\nNearby landmarks (within 300m, from Google Places):\n` + locationContext.nearby_landmarks
                .map(p => `  - ${p.name}${p.types?.length ? ` (${p.types.join(', ')})` : ''}${p.vicinity ? ` — ${p.vicinity}` : ''}`)
                .join('\n')
            : '';

        const totalRefFootprints = allFootprints.length;

        const prompt = `You are a senior satellite imagery analyst for Propabridge, Nigeria's verification-first real estate platform. Your visual analysis of the CURRENT satellite imagery is the PRIMARY verification method — you are the live ground truth.

Listing type: ${propType}
Coordinates: ${lat.toFixed(6)}, ${lng.toFixed(6)}
${locationSummary || ''}${landmarksSummary}

${typeGuidance}

${scopeInstruction}

${overlayContext}

Use (a) the top-down satellite view, (b) the ground-level Street View photo if provided, and (c) the address/landmark context above to judge whether this location supports a genuine ${propType} listing.${streetViewAvailable ? ' The second image is a Google Street View photo taken near the property entrance — use it to verify building type, facade quality, road access, and street character.' : ''}

Return ONLY valid JSON in this exact shape — all counts refer to ONLY what's inside the declared blue boundary:
{
  "structures_visible": <integer — buildings INSIDE the blue boundary, as seen on CURRENT satellite imagery>,
  "footprints_overlaid": ${totalRefFootprints},
  "footprints_correctly_aligned": <integer — reference footprints that match real buildings>,
  "footprints_misaligned": <integer — reference footprints that are offset from actual buildings>,
  "footprints_no_building": <integer — reference footprints on open ground with no building>,
  "buildings_confirmed_live_only": <integer — buildings YOU can see on current satellite that have NO reference dataset overlay. These are structures confirmed by your live analysis.>,
  "estimated_plot_size": "<small/medium/large/very large>",
  "land_use": "<residential/commercial/mixed/industrial/vacant/under_construction>",
  "construction_stage": "<completed/under_construction/foundation_only/vacant_land>",
  "vegetation_coverage": "<none/sparse/moderate/dense>",
  "road_access": "<direct/indirect/none>",
  "road_quality": "<paved/unpaved/gated/none — from Street View if available, otherwise 'unknown'>",
  "street_view_available": ${streetViewAvailable},
  "street_view_observation": "<1–2 sentences describing what the Street View photo shows, or 'No Street View imagery available for this location' if not available>",
  "neighbouring_density": "<low/medium/high — describes the area, not the boundary itself>",
  "area_character": "<eg. 'upscale residential estate', 'mixed-use commercial strip', 'developing suburb', 'informal settlement' — based on imagery + landmarks>",
  "location_supports_listing": "<yes/no/uncertain — does the address + landmarks + visible context support a \"${propType}\" listing here?>",
  "anomalies": [<notable observations specific to inside the boundary>],
  "property_type_match": "<match/mismatch/uncertain — does what's INSIDE the boundary match the declared \"${propType}\" type?>",
  "dataset_accuracy": "<high/medium/low — how well do the reference overlays match reality at this location>",
  "data_sources_summary": "<1 sentence summarising which data sources corroborate your findings>",
  "confidence": <0.0–1.0>,
  "ai_summary": "<4–5 sentences: (1) what's visible inside the boundary from current satellite imagery, (2) what Street View shows at ground level, (3) the area character based on address/landmarks, (4) how well the reference dataset overlays match reality, (5) whether the location supports a genuine ${propType} listing>"
}

${verification.VISION_OUTPUT_DISCIPLINE}`;

        const images = [{ bytes: imageBuffer, mimeType: 'image/png' }];
        if (streetViewAvailable && streetViewBuffer) {
            images.push({ bytes: streetViewBuffer, mimeType: 'image/jpeg' });
        }

        let analysis;
        try {
            analysis = await converseJson({
                prompt,
                images,
                tier: 'vision',
                temperature: 0.1,
                maxTokens: 2048,
            });
        } catch (e) {
            return res.status(502).json({
                error: 'AI Vision analysis failed. Try again shortly.',
                detail: String(e.message || e).slice(0, 280),
            });
        }

        // Model output is untrusted input. Strip watermark readings ("Imagery date
        // displays as '©2026'") and prompt narration before anything becomes a
        // finding — both were observed in production, each costing the listing −10.
        const anomalyHygiene = verification.sanitizeVisionAnomalies(analysis.anomalies);
        analysis.anomalies = anomalyHygiene.kept;
        analysis.anomalies_dropped = anomalyHygiene.dropped;

        // 5. Derive findings — live ground truth framing
        const findings = [];
        if (analysis.property_type_match === 'mismatch') {
            findings.push({ code: 'satellite.type_mismatch', severity: 'block', state: 'fail',
                message: `Live satellite analysis does not match declared type "${propType}". ${analysis.ai_summary}` });
        }
        if (analysis.construction_stage === 'vacant_land' && !['land', 'plots', 'plot'].includes(propType.toLowerCase())) {
            findings.push({ code: 'satellite.vacant_land', severity: 'block', state: 'fail',
                message: `Live satellite shows vacant land but listing is declared as "${propType}".` });
        }
        if (analysis.construction_stage === 'foundation_only') {
            findings.push({ code: 'satellite.foundation_only', severity: 'flag', state: 'fail',
                message: 'Live satellite shows only foundation/slab — no completed structure visible.' });
        }
        // Reference dataset reconciliation findings
        if (analysis.footprints_no_building > 0) {
            findings.push({ code: 'satellite.dataset_phantom_buildings', severity: 'flag', state: 'fail',
                message: `${analysis.footprints_no_building} reference dataset footprint(s) sit on open ground — outdated or low-confidence detections.` });
        }
        if (analysis.footprints_misaligned > 0) {
            findings.push({ code: 'satellite.dataset_drift', severity: 'flag', state: 'fail',
                message: `${analysis.footprints_misaligned} reference dataset footprint(s) appear offset from actual buildings — positional drift detected.` });
        }
        // Reframed: live-only buildings are a POSITIVE finding, not a dataset gap
        if (analysis.buildings_confirmed_live_only > 0) {
            findings.push({ code: 'satellite.live_confirmed_structures', severity: 'info', state: 'pass',
                message: `${analysis.buildings_confirmed_live_only} structure(s) confirmed by live satellite analysis — not yet indexed in reference datasets. This is normal for recent construction.` });
        }
        // Free-text model observations are reviewer-visible but score nothing. We
        // have no labelled evidence that an arbitrary vision sentence predicts a bad
        // outcome, and −10 per sentence was an uncalibrated guess.
        if ((analysis.anomalies || []).length > 0) {
            findings.push({ code: 'satellite.anomalies_detected', severity: 'info', state: 'pass',
                message: `AI observed: ${analysis.anomalies.join('; ')}` });
        }
        if (analysis.structures_visible > 0 && analysis.property_type_match !== 'mismatch') {
            const accNote = analysis.dataset_accuracy
                ? ` Reference dataset accuracy at this location: ${analysis.dataset_accuracy}.`
                : '';
            findings.push({ code: 'satellite.structures_confirmed', severity: 'info', state: 'pass',
                message: `Live satellite confirms ${analysis.structures_visible} structure(s) at this location, consistent with a "${propType}" listing.${accNote}` });
        }

        return res.json({
            analysis,
            findings,
            anomalies_dropped: anomalyHygiene.dropped,
            overlay_count: totalRefFootprints,
            location: locationContext,
            street_view_available: streetViewAvailable,
            street_view_url: streetViewAvailable
                ? `https://maps.googleapis.com/maps/api/streetview?size=640x400&location=${lat},${lng}&fov=90&pitch=10&key=REDACTED`
                : null,
            data_sources: {
                open_buildings: sourceStats.open_buildings + sourceStats.both,
                osm: sourceStats.osm_only + sourceStats.both,
                confirmed_by_both: sourceStats.both,
                live_satellite_only: analysis.buildings_confirmed_live_only || 0,
            },
        });
    } catch (err) {
        console.error('[manual-satellite-analysis]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Listing history — snapshots before material edits for admin diff view
// ─────────────────────────────────────────────────────────────────────────────
router.get('/listings/:id/history', verifyAdminRole, async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit) || 10, 50);
        const { rows } = await pool.query(
            `SELECT id, listing_id, agency_id::text AS agency_id, edited_by_user::text AS edited_by_user,
                    edit_source, snapshot, changed_fields, created_at
             FROM listing_history
             WHERE listing_id::text = $1
             ORDER BY created_at DESC
             LIMIT $2`,
            [req.params.id, limit]
        );
        res.json(rows);
    } catch (err) {
        // Table might not exist yet
        if (err.code === '42P01') return res.json([]);
        res.status(500).json({ error: err.message });
    }
});

// Diff between two snapshots, or between a snapshot and the current listing
router.get('/listings/:id/diff', verifyAdminRole, async (req, res) => {
    try {
        const { history_id, compare_to } = req.query; // history_id = the older snapshot; compare_to = 'current' or another history_id
        if (!history_id) return res.status(400).json({ error: 'history_id query param required' });

        const { rows: histRows } = await pool.query(
            `SELECT snapshot, changed_fields, created_at FROM listing_history WHERE id = $1 AND listing_id::text = $2`,
            [history_id, req.params.id]
        );
        if (histRows.length === 0) return res.status(404).json({ error: 'History entry not found' });

        const oldSnap = histRows[0].snapshot;
        const oldChangedFields = histRows[0].changed_fields;

        let newSnap;
        if (!compare_to || compare_to === 'current') {
            const { rows: curRows } = await pool.query(
                `SELECT * FROM properties WHERE id::text = $1`, [req.params.id]
            );
            if (curRows.length === 0) return res.status(404).json({ error: 'Listing not found' });
            newSnap = curRows[0];
        } else {
            const { rows: otherRows } = await pool.query(
                `SELECT snapshot FROM listing_history WHERE id = $1 AND listing_id::text = $2`,
                [compare_to, req.params.id]
            );
            if (otherRows.length === 0) return res.status(404).json({ error: 'Comparison history entry not found' });
            newSnap = otherRows[0].snapshot;
        }

        // Build diff: only fields that actually changed
        const diff = [];
        const allKeys = new Set([...Object.keys(oldSnap), ...Object.keys(newSnap)]);
        const skip = new Set(['updated_at', 'created_at', 'id']);
        for (const key of allKeys) {
            if (skip.has(key)) continue;
            const oldVal = oldSnap[key];
            const newVal = newSnap[key];
            if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
                diff.push({ field: key, from: oldVal, to: newVal });
            }
        }

        res.json({
            history_id,
            snapshot_created_at: histRows[0].created_at,
            changed_fields: oldChangedFields,
            diff,
            snapshot: oldSnap,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/sync-media', verifyAdminRole, async (req, res) => {
    try {
        const { migrate } = require('../../scripts/migrate-images-to-cdn.js');
        if (typeof migrate !== 'function') {
            return res.status(500).json({ error: 'migrate() not exported from migrate-images-to-cdn.js' });
        }
        // Run migration without awaiting so we don't block the response for too long
        migrate().catch((err) => console.error('[sync-media]', err.message || err));
        res.json({ message: 'Migration triggered in background' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Stream Twilio / private-prefix GCS media for admin Queue & VOS <img> tags.
 * GET /admin/media/proxy?url=
 */
router.get('/media/proxy', verifyAdminRole, async (req, res) => {
    const mediaUrl = String(req.query.url || '').trim();
    if (!mediaUrl) {
        return res.status(400).json({ error: 'url query required' });
    }
    try {
        const { fetchProxiedMedia } = require('../services/media/mediaProxy');
        const { buffer, contentType } = await fetchProxiedMedia(mediaUrl);
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'private, max-age=300');
        res.setHeader('Content-Length', String(buffer.length));
        return res.status(200).send(buffer);
    } catch (err) {
        const status = err.status || 500;
        console.error('[admin/media/proxy]', err.message);
        return res.status(status).json({ error: err.message || 'Proxy failed' });
    }
});

/**
 * Heal Twilio Media URLs still on cover / images / property_media → GCS.
 * POST /admin/media/heal-twilio  body: { limit?: number }
 */
router.post('/media/heal-twilio', verifyAdminRole, async (req, res) => {
    try {
        const { healTwilioMediaUrls } = require('../services/media/healTwilioMedia');
        const result = await healTwilioMediaUrls({
            limit: req.body?.limit || req.query.limit || 40,
        });
        res.json({ success: true, ...result });
    } catch (err) {
        console.error('[admin/media/heal-twilio]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── Admin notification center (in-dashboard only) ────────────────────────────
const adminNotifications = require('../services/adminNotifications');

router.get('/notifications', verifyAdminRole, async (req, res) => {
    try {
        const sync = String(req.query.sync || '1') !== '0';
        let syncResult = null;
        if (sync) {
            syncResult = await adminNotifications.syncFromSources({
                lookbackHours: parseInt(String(req.query.lookback_hours || '168'), 10) || 168,
            });
        }
        const data = await adminNotifications.listNotifications({
            since: req.query.since || null,
            limit: parseInt(String(req.query.limit || '40'), 10) || 40,
            unreadOnly: String(req.query.unread || '') === '1',
        });
        res.json({ success: true, ...data, sync: syncResult });
    } catch (err) {
        console.error('[admin/notifications] GET', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/notifications/mark-read', verifyAdminRole, async (req, res) => {
    try {
        const body = req.body || {};
        const result = await adminNotifications.markRead({
            ids: Array.isArray(body.ids) ? body.ids : body.id ? [body.id] : [],
            all: Boolean(body.all),
        });
        res.json({ success: true, ...result });
    } catch (err) {
        console.error('[admin/notifications] mark-read', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/notifications/dismiss', verifyAdminRole, async (req, res) => {
    try {
        const result = await adminNotifications.dismiss({ id: req.body?.id });
        res.json({ success: true, ...result });
    } catch (err) {
        console.error('[admin/notifications] dismiss', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/notifications/ingest', verifyAdminRole, async (req, res) => {
    try {
        const candidates = Array.isArray(req.body?.items)
            ? req.body.items
            : Array.isArray(req.body)
              ? req.body
              : [];
        const result = await adminNotifications.ingestCandidates(candidates);
        res.json({ success: true, ...result });
    } catch (err) {
        console.error('[admin/notifications] ingest', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * Re-run the capture → gallery backfill without a redeploy. It also runs on
 * every boot; this route exists so ops can trigger it after a late capture.
 */
router.post('/maintenance/backfill-capture-media', verifyAdminRole, async (req, res) => {
    try {
        const { backfillCaptureMedia } = require('../db/backfill-capture-media');
        const result = await backfillCaptureMedia();
        res.json(result);
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

module.exports = router;
