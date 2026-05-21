const express = require('express');
const router = express.Router();
const { Storage } = require('@google-cloud/storage');
const { pool } = require('../config/database');
const { normalizeListingType } = require('../utils/normalizeListingType');
const verification = require('../services/verification');
const { CDN_DOMAIN } = require('../services/media/uploadToCDN');
const { toPublicMediaUrl } = require('../services/media/publicMediaUrl');

/** Accepts property id (including PB- prefixed) or listing_verifications.id UUID in the URL. */
async function resolveListingIdForVerificationParam(db, rawParam) {
    const id = rawParam == null ? '' : String(rawParam).trim();
    if (!id) return null;
    const { rows: byProp } = await db.query(
        `SELECT id::text AS id FROM properties WHERE id::text = $1`,
        [id]
    );
    if (byProp.length > 0) return byProp[0].id;
    const { rows: byVer } = await db.query(
        `SELECT listing_id::text AS listing_id FROM listing_verifications WHERE id::text = $1`,
        [id]
    );
    if (byVer.length > 0 && byVer[0].listing_id) return String(byVer[0].listing_id);
    return null;
}

// Admin auth — token read from ADMIN_BACKEND_TOKEN env var.
// Falls back to 'supersecret-admin-token' so the service still works locally without a .env.
const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

const verifyAdminRole = (req, res, next) => {
    const adminToken = req.headers['x-admin-token'];
    if (!adminToken || adminToken !== ADMIN_TOKEN) {
        return res.status(403).json({ success: false, message: 'Forbidden. Admin role required.' });
    }
    next();
};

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

// GET /admin/listings — paginated list with optional search
router.get('/listings', verifyAdminRole, async (req, res) => {
    try {
        const limit  = Math.min(parseInt(req.query.limit)  || 50, 200);
        const offset = parseInt(req.query.offset) || 0;
        const q      = req.query.q ? `%${req.query.q}%` : null;
        const status = req.query.status || null; // verified | submitted | rejected | draft

        const conditions = [];
        const params     = [];
        let   idx        = 1;

        if (q) {
            conditions.push(`(l.title ILIKE $${idx} OR l.city ILIKE $${idx})`);
            params.push(q); idx++;
        }
        if (status) {
            conditions.push(`l.verification_status = $${idx}`);
            params.push(status); idx++;
        }

        const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
        params.push(limit, offset);

        const { rows } = await pool.query(
            `SELECT
                l.id::text AS id,
                l.title,
                l.slug,
                l.city,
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
                a.id   AS agency_id
             FROM properties l
             LEFT JOIN agencies a ON a.id = l.agency_id
             ${where}
             ORDER BY l.created_at DESC
             LIMIT $${idx} OFFSET $${idx + 1}`,
            params
        );

        const { rows: countRows } = await pool.query(
            `SELECT COUNT(*) FROM properties l ${where}`,
            params.slice(0, -2)
        );

        const items = rows.map((row) => ({
            ...row,
            cover_image_url: toPublicMediaUrl(row.cover_image_url) || row.cover_image_url,
        }));

        res.json({ items, total: parseInt(countRows[0].count) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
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
            values.push(k === 'listing_type' ? normalizeListingType(req.body[k]) : req.body[k]);
        }
    }
    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update' });
    sets.push('updated_at = NOW()');
    values.push(req.params.id);

    try {
        const { rows } = await pool.query(
            `UPDATE properties SET ${sets.join(', ')}
             WHERE id::text = $${i}
             RETURNING id::text AS id, title, price, listing_type, property_type,
                       featured, verification_status, updated_at`,
            values
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Listing not found' });
        res.json(rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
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
                lv.id             AS verification_id,
                lv.cadastral_zone,
                lv.plot_number,
                lv.title_file_no,
                lv.asking_price_ngn,
                COUNT(vf.id) FILTER (WHERE vf.state = 'open' AND vf.severity = 'block') AS open_blocks,
                COUNT(vf.id) FILTER (WHERE vf.state = 'open' AND vf.severity = 'flag')  AS open_flags
             FROM properties l
             LEFT JOIN agencies a ON a.id::text = l.agency_id::text
             LEFT JOIN listing_verifications lv ON lv.listing_id::text = l.id::text
             LEFT JOIN verification_findings vf ON vf.verification_id::text = lv.id::text
             WHERE l.verification_status = ANY($1::varchar[])
             GROUP BY l.id, a.name, lv.id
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
            `SELECT l.*, a.name AS agency_name
             FROM properties l LEFT JOIN agencies a ON a.id = l.agency_id
             WHERE l.id::text = $1`,
            [listingId]
        );
        if (lrows.length === 0) return res.status(404).json({ error: 'Property not found' });

        const { rows: vrows } = await pool.query(
            `SELECT * FROM listing_verifications WHERE listing_id::text = $1`,
            [listingId]
        );
        const verificationRow = vrows[0] || null;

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

        res.json({ listing: lrows[0], verification: verificationRow, findings, documents });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Run the §10 geospatial cross-check (U-Net + Sentinel-2). Returns the model
// output and writes findings. If the model isn't deployed, returns
// {status:'unavailable'} — by design, never fabricated.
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
        const result = await verification.runGeospatialCheck(client, verificationId);
        await client.query('COMMIT');
        res.json(result);
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// Re-run all automated checks for a listing (anomaly + Open Buildings footprint).
router.post('/verifications/:listingId/recheck', verifyAdminRole, async (req, res) => {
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

        // Run existing anomaly checks (price/sqm, title evidence, duplicate plot, etc.).
        const findings = await verification.runAnomalyChecks(client, verificationId);

        // Run Google Open Buildings footprint check and persist findings.
        // This is a best-effort addition — a failure here should not abort the recheck.
        let footprintResult = null;
        try {
            footprintResult = await verification.runOpenBuildingsCheck(client, verificationId);
        } catch (e) {
            console.warn('[recheck] Open Buildings check failed (non-fatal):', e.message);
        }

        await client.query('COMMIT');
        res.json({ findings, footprint_check: footprintResult });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// Resolve a single finding. Reviewer says either 'resolved' (the issue was
// fixed) or 'waived' (we accept the risk; mandatory note).
router.patch('/findings/:findingId', verifyAdminRole, async (req, res) => {
    const { state, note } = req.body || {};
    if (!['resolved', 'waived', 'acknowledged'].includes(state)) {
        return res.status(400).json({ error: "state must be one of 'resolved','waived','acknowledged'" });
    }
    if (state === 'waived' && !note) {
        return res.status(400).json({ error: 'A note is required when waiving a finding.' });
    }
    try {
        const { rows } = await pool.query(
            `UPDATE verification_findings
             SET state = $1, resolution_note = $2, resolved_at = NOW()
             WHERE id = $3
             RETURNING *`,
            [state, note || null, req.params.findingId]
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Finding not found' });
        res.json(rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// The decision endpoint. The single function that flips a listing from
// 'submitted' to 'verified' (or 'rejected'). Refuses to verify while any
// 'block' finding is still open — the rule lives here, not in the UI.
router.post('/verifications/:listingId/decision', verifyAdminRole, async (req, res) => {
    const { decision, reason, reviewer_user_id } = req.body || {};
    if (!['verified', 'rejected', 'needs_info'].includes(decision)) {
        return res.status(400).json({ error: "decision must be 'verified','rejected', or 'needs_info'" });
    }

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
                 SET verified_by_user_id = $1, verified_at = NOW(), updated_at = NOW()
                 WHERE id = $2`,
                [reviewer_user_id || null, verificationId]
            );
        } else if (decision === 'rejected') {
            await client.query(
                `UPDATE listing_verifications SET rejection_reason = $1, updated_at = NOW()
                 WHERE id = $2`,
                [reason || null, verificationId]
            );
        }

        const { rows: lrows } = await client.query(
            `UPDATE properties SET verification_status = $1, updated_at = NOW()
             WHERE id::text = $2
             RETURNING id, title, verification_status`,
            [decision, listingId]
        );

        await client.query('COMMIT');
        res.json({ listing: lrows[0] });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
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
    const bucketName = process.env.GCS_BUCKET || 'propabridge-listings-us';
    const prefix = 'agency-listings/';
    const PUBLIC = `https://${CDN_DOMAIN}/`;
    const storage = new Storage();
    const bucket = storage.bucket(bucketName);
    const [files] = await bucket.getFiles({ prefix });

    const orphans = [];
    let scanned = 0;
    for (const f of files) {
        if (f.name.endsWith('/')) continue;
        const parts = f.name.split('/');
        if (parts[0] !== 'agency-listings' || parts.length < 3) continue;
        if (scanned >= maxScan) break;
        scanned += 1;

        const url = `${PUBLIC}${f.name}`;
        const linked = await bucketObjectUrlLinked(url);
        if (!linked) {
            orphans.push({ url, path: f.name, agency_id: parts[1] });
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
            error: 'Confirmation required for GCS delete',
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

        const storage = new Storage();
        const bucket = storage.bucket(bucketName);
        let deleted = 0;
        for (const o of orphans) {
            try {
                await bucket.file(o.path).delete();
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
    const bucketName = process.env.GCS_BUCKET || 'propabridge-listings-us';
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
// Walks gs://propabridge-listings-us/{admin-listings,agency-listings}/** and:
//   - if the URL is already referenced by a properties row (in images JSONB
//     or cover_image_url), counts it as already_linked and ensures a
//     property_images row exists.
//   - otherwise reports it as orphaned (the bucket layout doesn't encode
//     listing_id in the path, only agency_id, so per-listing attribution
//     isn't possible from the path alone).
//
// Idempotent — safe to re-run.

router.post('/import-bucket-images', verifyAdminRole, async (req, res) => {
    const bucketName = process.env.GCS_BUCKET || 'propabridge-listings-us';
    const prefixes   = ['admin-listings/', 'agency-listings/'];
    const PUBLIC     = `https://storage.googleapis.com/${bucketName}/`;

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
        const storage = new Storage();
        const bucket  = storage.bucket(bucketName);

        for (const prefix of prefixes) {
            const [files] = await bucket.getFiles({ prefix });
            for (const f of files) {
                if (f.name.endsWith('/')) continue;
                stats.total_objects += 1;
                const url = `${PUBLIC}${f.name}`;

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

        if (polygon_geojson) {
            // Accept either a raw JSON string or an already-parsed object.
            let polyStr = typeof polygon_geojson === 'string'
                ? polygon_geojson.trim()
                : JSON.stringify(polygon_geojson);
            try {
                JSON.parse(polyStr); // validate JSON
            } catch {
                return res.status(400).json({ error: 'polygon_geojson is not valid JSON.' });
            }
            params.push(polyStr);
            searchGeogSql = `ST_GeogFromText('SRID=4326;' || ST_AsText(ST_GeomFromGeoJSON($1::text)))`;
        } else if (latitude != null && longitude != null) {
            const lat = parseFloat(latitude);
            const lng = parseFloat(longitude);
            if (isNaN(lat) || isNaN(lng)) {
                return res.status(400).json({ error: 'latitude and longitude must be valid numbers.' });
            }
            params.push(lng, lat);
            searchGeogSql = `ST_Buffer(ST_GeogFromText('SRID=4326;POINT(' || $1 || ' ' || $2 || ')'), 25)`;
        } else {
            return res.status(400).json({
                error: 'Provide either polygon_geojson or latitude + longitude.',
            });
        }

        // Check if table has data.
        const { rows: cnt } = await pool.query(
            `SELECT COUNT(*)::int AS n FROM building_footprints_abuja LIMIT 1`
        ).catch(() => ({ rows: [{ n: 0 }] }));

        if (!cnt[0] || cnt[0].n === 0) {
            return res.status(503).json({
                error: 'Building footprints dataset not yet loaded.',
                hint: 'Run scripts/load_abuja_buildings.py to populate building_footprints_abuja.',
            });
        }

        // Spatial query — always includes geometries for the map.
        const spatialSql = `
            WITH search_geog AS (SELECT ${searchGeogSql} AS geog)
            SELECT
              COUNT(*)::int                                      AS buildings_inside_count,
              COALESCE(SUM(bf.area_in_meters), 0)::numeric      AS total_footprint_area_m2,
              ST_Area((SELECT geog FROM search_geog))::numeric  AS polygon_area_m2,
              json_agg(
                  json_build_object(
                    'type', 'Feature',
                    'geometry', ST_AsGeoJSON(bf.geom::geometry)::json,
                    'properties', json_build_object(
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
        const buildingsInside = Number(r.buildings_inside_count) || 0;
        const footprintArea = Number(r.total_footprint_area_m2) || 0;
        const polygonArea = Number(r.polygon_area_m2) || null;
        const coverageRatio = polygonArea && polygonArea > 0
            ? footprintArea / polygonArea
            : null;

        // Derive findings.
        const findings = [];
        const propType = (property_type || '').toLowerCase();
        const isLand = ['land', 'plots'].includes(propType);

        if (!isLand && buildingsInside === 0) {
            findings.push({
                code: 'footprint.no_buildings_detected',
                severity: 'block',
                state: 'fail',
                message: `No Google Open Buildings footprints detected inside the search area${propType ? ` for a "${propType}" property` : ''}. The coordinates may be mislocated or no structures are present.`,
                details: { buildings_inside_count: buildingsInside, polygon_area_m2: polygonArea },
            });
        } else if (isLand && buildingsInside > 0) {
            findings.push({
                code: 'footprint.buildings_on_land_plot',
                severity: 'flag',
                state: 'fail',
                message: `${buildingsInside} building(s) detected on what is declared as vacant land. Verify whether structures are present.`,
                details: { buildings_inside_count: buildingsInside },
            });
        } else if (buildingsInside > 0) {
            findings.push({
                code: 'footprint.buildings_detected',
                severity: 'info',
                state: 'pass',
                message: `${buildingsInside} building footprint(s) detected — consistent with a developed property. Total detected footprint: ${footprintArea.toFixed(0)} m².`,
                details: { buildings_inside_count: buildingsInside, total_footprint_area_m2: footprintArea },
            });
        }

        if (coverageRatio !== null && !isLand && buildingsInside > 0) {
            if (coverageRatio < 0.01) {
                findings.push({
                    code: 'footprint.coverage_very_low',
                    severity: 'flag',
                    state: 'fail',
                    message: `Footprint coverage is only ${(coverageRatio * 100).toFixed(1)}% of the drawn polygon — unusually low for a developed property.`,
                    details: { coverage_ratio: coverageRatio, polygon_area_m2: polygonArea, footprint_area_m2: footprintArea },
                });
            } else if (coverageRatio > 0.95) {
                findings.push({
                    code: 'footprint.coverage_very_high',
                    severity: 'flag',
                    state: 'fail',
                    message: `Footprint covers ${(coverageRatio * 100).toFixed(1)}% of the polygon — the polygon may be drawn too tightly around the building.`,
                    details: { coverage_ratio: coverageRatio },
                });
            }
        }

        res.json({
            available: true,
            polygon_area_m2: polygonArea ? Number(polygonArea.toFixed(2)) : null,
            buildings_inside_count: buildingsInside,
            total_footprint_area_m2: Number(footprintArea.toFixed(2)),
            coverage_ratio: coverageRatio !== null ? Number(coverageRatio.toFixed(4)) : null,
            findings,
            listing_polygon: polygon_geojson ? (typeof polygon_geojson === 'string' ? JSON.parse(polygon_geojson) : polygon_geojson) : null,
            building_footprints: {
                type: 'FeatureCollection',
                features: r.building_features || [],
            },
        });
    } catch (err) {
        console.error('[manual-footprint-check]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── POST /admin/manual-satellite-analysis ────────────────────────────────────
// Runs Gemini Vision on the satellite image of raw coordinates, RECONCILING what
// the AI sees against the Google Open Buildings footprint dataset. Gemini gets
// the satellite image with the database footprints DRAWN ON TOP, so it can
// directly verify which polygons match real buildings and flag drift / errors.
router.post('/manual-satellite-analysis', verifyAdminRole, async (req, res) => {
    const https = require('https');
    const { GoogleGenerativeAI } = require('@google/generative-ai');

    const { latitude, longitude, property_type, polygon_geojson } = req.body || {};
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    if (!lat || !lng || isNaN(lat) || isNaN(lng)) {
        return res.status(400).json({ error: 'Valid latitude and longitude are required.' });
    }

    const googleKey = process.env.GOOGLE_MAPS_KEY || process.env.GOOGLE_CLOUD_API_KEY || '';
    if (!googleKey) return res.status(503).json({ error: 'GOOGLE_MAPS_KEY not configured.' });

    const geminiKey = process.env.GEMINI_API_KEY;
    if (!geminiKey) return res.status(503).json({ error: 'GEMINI_API_KEY not configured.' });

    try {
        // Parse declared polygon if provided — this is the ground truth for scoping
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

        // 1. Fetch building footprints — scoped to declared polygon if provided,
        //    otherwise a 40m radius fallback (down from 80m to keep things tight)
        let footprints = [];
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
            footprints = rows.map(r => ({ geom: JSON.parse(r.geom), confidence: Number(r.confidence) }));
        } catch (e) {
            console.warn('[manual-satellite-analysis] footprint query failed (non-fatal):', e.message);
        }

        // Helper: fetch and parse JSON from a URL (non-fatal)
        async function fetchJson(url) {
            return new Promise((resolve) => {
                https.get(url, (r) => {
                    const chunks = [];
                    r.on('data', c => chunks.push(c));
                    r.on('end', () => {
                        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
                        catch { resolve(null); }
                    });
                    r.on('error', () => resolve(null));
                }).on('error', () => resolve(null));
            });
        }

        // 2. Build Static Maps URL
        //    - Orange overlays for the building footprints
        //    - Blue outline for the declared plot boundary (so Gemini can SEE the scope)
        //    Limit to 10 footprints to keep the URL under Google's ~8KB cap.
        const footprintPaths = footprints.slice(0, 10).map(fp => {
            const coords = fp.geom.coordinates[0] || [];
            const points = coords.map(([x, y]) => `${y.toFixed(6)},${x.toFixed(6)}`).join('|');
            return `path=color:0xf97316ff|weight:2|fillcolor:0xf9731680|${points}`;
        });

        let declaredPolygonPath = '';
        if (declaredPolygon) {
            const coords = declaredPolygon.coordinates[0] || [];
            const points = coords.map(([x, y]) => `${y.toFixed(6)},${x.toFixed(6)}`).join('|');
            // Bright blue (#2563eb) outline, 4px, semi-transparent fill so it reads as the scope
            declaredPolygonPath = `&path=color:0x2563ebff|weight:4|fillcolor:0x2563eb20|${points}`;
        }

        // Lower zoom (18 instead of 19) widens the view slightly so the polygon edges
        // and surrounding context are visible, but Gemini still has plenty of detail.
        const staticUrlBase = `https://maps.googleapis.com/maps/api/staticmap?center=${lat},${lng}&zoom=18&size=640x640&maptype=satellite&key=${googleKey}`;
        const staticUrl = `${staticUrlBase}${footprintPaths.length > 0 ? '&' + footprintPaths.join('&') : ''}${declaredPolygonPath}`;

        // 3. Fetch satellite image + Street View in parallel
        //    Street View gives Gemini a ground-level perspective to cross-verify
        //    what the top-down satellite shows (building type, signage, road quality, etc.)
        const streetViewUrl = `https://maps.googleapis.com/maps/api/streetview?size=640x400&location=${lat},${lng}&fov=90&pitch=10&key=${googleKey}`;
        const streetViewMetaUrl = `https://maps.googleapis.com/maps/api/streetview/metadata?location=${lat},${lng}&key=${googleKey}`;

        const [imageBuffer, streetViewBuffer, streetViewMeta] = await Promise.all([
            // Satellite with footprint overlays
            new Promise((resolve, reject) => {
                https.get(staticUrl, (imgRes) => {
                    const chunks = [];
                    imgRes.on('data', c => chunks.push(c));
                    imgRes.on('end', () => resolve(Buffer.concat(chunks)));
                    imgRes.on('error', reject);
                }).on('error', reject);
            }),
            // Street View photo (may return a grey "no imagery" placeholder)
            new Promise((resolve) => {
                https.get(streetViewUrl, (r) => {
                    const chunks = [];
                    r.on('data', c => chunks.push(c));
                    r.on('end', () => resolve(Buffer.concat(chunks)));
                    r.on('error', () => resolve(null));
                }).on('error', () => resolve(null));
            }),
            // Street View metadata — tells us if real imagery exists at this location
            fetchJson(streetViewMetaUrl).catch(() => null),
        ]);

        const base64Image = imageBuffer.toString('base64');
        const streetViewAvailable = streetViewMeta?.status === 'OK';
        const base64StreetView = (streetViewAvailable && streetViewBuffer)
            ? streetViewBuffer.toString('base64')
            : null;
        const propType = property_type || 'property';
        const propTypeLower = propType.toLowerCase();

        // ── Property-type aware language ──────────────────────────────────────
        // Avoid calling everything a "plot" — apartments live inside a building,
        // commercial properties sit inside larger compounds, etc.
        function scopeNoun() {
            if (['apartment', 'flat', 'studio', 'penthouse'].includes(propTypeLower)) return 'apartment building';
            if (['land', 'plots', 'plot'].includes(propTypeLower)) return 'plot';
            if (['commercial', 'office', 'shop', 'warehouse'].includes(propTypeLower)) return 'commercial property';
            if (['villa', 'duplex', 'house', 'bungalow', 'terrace', 'detached', 'semi-detached'].includes(propTypeLower)) return 'house';
            return 'property';
        }
        const noun = scopeNoun();

        // ── Google Places location intelligence ───────────────────────────────
        // Reverse geocode + nearby places give Gemini real-world context that
        // satellite imagery alone can't provide (estate names, landmarks, roads).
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

        // 4. Gemini Vision reconciliation prompt
        const genAI = new GoogleGenerativeAI(geminiKey);
        const model = genAI.getGenerativeModel({ model: process.env.GEMINI_VISION_MODEL || 'gemini-2.5-flash' });

        const hasOverlay = footprintPaths.length > 0;
        const hasDeclared = !!declaredPolygon;

        const scopeInstruction = hasDeclared
            ? `CRITICAL SCOPE: The BRIGHT BLUE OUTLINE in the image is the DECLARED BOUNDARY of the ${noun} for this listing. You must analyse ONLY what is INSIDE that blue boundary. Ignore everything outside it.`
            : `No declared boundary was provided. Focus your analysis on the area within roughly 40m of the centre of the image only — not the wider neighbourhood.`;

        const overlayContext = hasOverlay
            ? `The image has ${footprints.length} ORANGE POLYGON(S) overlaid — these are building footprints from our Google Open Buildings v3 dataset (sourced ~2023). Reconcile each: does it sit on a real visible building? Is it offset? On open ground?`
            : `No building footprint polygons are overlaid (none found in the dataset for this ${noun}).`;

        // ── Property-type-specific guidance ────────────────────────────────────
        let typeGuidance = '';
        if (['apartment', 'flat', 'studio', 'penthouse'].includes(propTypeLower)) {
            typeGuidance = `IMPORTANT: This listing is for an INDIVIDUAL UNIT inside an apartment building, NOT the whole plot of land. The blue outline shows the apartment building's footprint (the structure that contains the unit). Expect to see ONE multi-storey building inside the boundary. "structures_visible" should typically be 1 (the apartment block itself) — not the number of units.`;
        } else if (['land', 'plots', 'plot'].includes(propTypeLower)) {
            typeGuidance = `IMPORTANT: This listing is for VACANT LAND. The blue outline shows the plot boundary. You should NOT expect to see completed buildings inside. If you see permanent structures, that's a mismatch.`;
        } else if (['commercial', 'office', 'shop', 'warehouse'].includes(propTypeLower)) {
            typeGuidance = `IMPORTANT: This listing is a commercial property. The blue outline shows the property boundary. Expect commercial-style structures (office blocks, retail, warehouses) — not residential dwellings.`;
        } else if (['villa', 'duplex', 'house', 'bungalow', 'terrace', 'detached', 'semi-detached'].includes(propTypeLower)) {
            typeGuidance = `IMPORTANT: This listing is a standalone house. Expect to see ONE (or a small cluster of related) residential structure(s) inside the blue boundary, typically with compound walls / private grounds.`;
        }

        // ── Inject Google Places location intelligence ─────────────────────────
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

        const prompt = `You are an expert satellite imagery analyst verifying a real estate listing in Abuja, Nigeria.

Listing type: ${propType}
Coordinates: ${lat.toFixed(6)}, ${lng.toFixed(6)}
${locationSummary || ''}${landmarksSummary}

${typeGuidance}

${scopeInstruction}

${overlayContext}

Use (a) the top-down satellite view, (b) the ground-level Street View photo if provided, and (c) the address/landmark context above to judge whether this location supports a genuine ${propType} listing.${streetViewAvailable ? ' The second image is a Google Street View photo taken near the property entrance — use it to verify building type, facade quality, road access, and street character.' : ''}

For example: a "Wuse 2" or "Maitama" address with schools/restaurants nearby strongly supports a residential listing; an industrial-zoned area with warehouses suggests commercial; a remote area with no infrastructure suggests vacant land. Street View showing a finished apartment block confirms a completed residential structure better than satellite alone.

Return ONLY valid JSON in this exact shape — all counts refer to ONLY what's inside the declared blue boundary:
{
  "structures_visible": <integer — buildings INSIDE the blue boundary, NOT the whole image>,
  "footprints_overlaid": ${footprints.length},
  "footprints_correctly_aligned": <integer>,
  "footprints_misaligned": <integer>,
  "footprints_no_building": <integer>,
  "buildings_missed_by_dataset": <integer — real buildings INSIDE the boundary with no orange overlay>,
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
  "location_supports_listing": "<yes/no/uncertain — does the address + landmarks + visible context support a "${propType}" listing here?>",
  "anomalies": [<notable observations specific to inside the boundary>],
  "property_type_match": "<match/mismatch/uncertain — does what's INSIDE the boundary match the declared "${propType}" type?>",
  "dataset_accuracy": "<high/medium/low — within the boundary only>",
  "confidence": <0.0–1.0>,
  "ai_summary": "<4–5 sentences: (1) what's visible inside the boundary from satellite, (2) what Street View shows at ground level, (3) the area character based on address/landmarks, (4) how accurate the overlaid footprints are, (5) whether the location supports a genuine ${propType} listing>"
}`;

        // Build the content parts — satellite always first, street view second if available
        const contentParts = [
            { inlineData: { data: base64Image, mimeType: 'image/png' } },
        ];
        if (base64StreetView) {
            contentParts.push({ inlineData: { data: base64StreetView, mimeType: 'image/jpeg' } });
        }
        contentParts.push({ text: prompt });

        const result = await model.generateContent(contentParts);

        const raw = result.response.text().trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        let analysis;
        try { analysis = JSON.parse(raw); } catch {
            return res.status(500).json({ error: 'Gemini returned non-JSON.', raw });
        }

        // 5. Derive findings — including dataset reconciliation findings
        const findings = [];
        if (analysis.property_type_match === 'mismatch') {
            findings.push({ code: 'satellite.type_mismatch', severity: 'block', state: 'fail',
                message: `Satellite imagery does not match declared type "${propType}". ${analysis.ai_summary}` });
        }
        if (analysis.construction_stage === 'vacant_land' && !['land','plots'].includes(propType.toLowerCase())) {
            findings.push({ code: 'satellite.vacant_land', severity: 'block', state: 'fail',
                message: `Satellite shows vacant land but listing is declared as "${propType}".` });
        }
        if (analysis.construction_stage === 'foundation_only') {
            findings.push({ code: 'satellite.foundation_only', severity: 'flag', state: 'fail',
                message: 'Satellite shows only foundation/slab — no completed structure visible.' });
        }
        // Dataset reconciliation findings
        if (analysis.footprints_no_building > 0) {
            findings.push({ code: 'satellite.dataset_phantom_buildings', severity: 'flag', state: 'fail',
                message: `${analysis.footprints_no_building} overlaid footprint(s) sit on open ground — likely outdated dataset or low-confidence detections.` });
        }
        if (analysis.footprints_misaligned > 0) {
            findings.push({ code: 'satellite.dataset_drift', severity: 'flag', state: 'fail',
                message: `${analysis.footprints_misaligned} overlaid footprint(s) appear offset from actual buildings — dataset has positional drift here.` });
        }
        if (analysis.buildings_missed_by_dataset > 0) {
            findings.push({ code: 'satellite.dataset_missing_buildings', severity: 'flag', state: 'fail',
                message: `${analysis.buildings_missed_by_dataset} visible building(s) are NOT in the dataset — likely new construction post-2023.` });
        }
        if ((analysis.anomalies || []).length > 0) {
            findings.push({ code: 'satellite.anomalies_detected', severity: 'flag', state: 'fail',
                message: `AI flagged: ${analysis.anomalies.join('; ')}` });
        }
        if (analysis.structures_visible > 0 && analysis.property_type_match !== 'mismatch') {
            const accNote = analysis.dataset_accuracy
                ? ` Dataset accuracy at this location: ${analysis.dataset_accuracy}.`
                : '';
            findings.push({ code: 'satellite.structures_confirmed', severity: 'info', state: 'pass',
                message: `AI confirms ${analysis.structures_visible} structure(s) visible at this location, consistent with a "${propType}" listing.${accNote}` });
        }

        return res.json({
            analysis,
            findings,
            overlay_count: footprints.length,
            location: locationContext,
            street_view_available: streetViewAvailable,
            street_view_url: streetViewAvailable
                ? `https://maps.googleapis.com/maps/api/streetview?size=640x400&location=${lat},${lng}&fov=90&pitch=10&key=REDACTED`
                : null,
        });
    } catch (err) {
        console.error('[manual-satellite-analysis]', err.message);
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
