/**
 * PROPABRIDGE — Agency Portal Routes
 *
 * Cookie-token auth: dashboard hits POST /agency/auth/login, gets back a
 * session token, then forwards it as `x-agency-token` on subsequent calls.
 *
 *   POST /agency/auth/login
 *   POST /agency/auth/logout
 *   GET  /agency/profile
 *   PATCH /agency/profile
 *   GET  /agency/overview
 *   GET  /agency/listings  / POST / PATCH /:id / DELETE /:id
 *   GET  /agency/leads     / PATCH /:id/status
 *   GET  /agency/inspections / GET /agency/appointments / PATCH /:id
 *   GET  /agency/commissions
 *
 * Admin-only (uses x-admin-token):
 *   POST /agency/admin/agencies      — onboard a new partner agency
 *   GET  /agency/admin/agencies      — list all agencies
 */

const router = require('express').Router();
const bcrypt = require('bcryptjs');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const { v4: uuidv4 } = require('uuid');
const csv = require('csv-parser');
const fs = require('fs');
const csvUpload = multer({ dest: '/tmp/agency-csv-uploads/' });
const { Storage } = require('@google-cloud/storage');
const { pool } = require('../config/database');
const { normalizeListingType } = require('../utils/normalizeListingType');
const { normalizePropertyType } = require('../utils/normalizePropertyType');
const { syncPricingDetails, pricingDetailsPatch } = require('../utils/listingPricing');
const { rowToNeighborhood } = require('../services/neighborhoodDto');
const neighborhoodCatalog = require('../services/neighborhoodCatalog');
const {
    createSession,
    revokeSession,
    verifyAgencyToken,
} = require('../services/agency-auth');
const { sendWhatsApp, templates } = require('../services/twilio');
const { getPropertyMedia, syncPropertyMedia, resolvePropertyMedia } = require('../services/db');
const verification = require('../services/verification');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

const verifyAdminRole = (req, res, next) => {
    if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
        return res.status(403).json({ error: 'Admin token required' });
    }
    next();
};

// Agency username: the human-facing identity that follows an agency's
// properties (lead routing key remains agencies.id). Lowercase, 3–30 chars,
// starts alphanumeric, then alphanumerics / hyphen / underscore.
const USERNAME_RE = /^[a-z0-9][a-z0-9-_]{2,29}$/;

/**
 * Normalize + validate a username. Returns { value } on success (lowercased,
 * trimmed) or { error } with a user-facing message.
 */
function validateUsername(raw) {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return { error: 'Username is required' };
    }
    const value = String(raw).trim().toLowerCase();
    if (!USERNAME_RE.test(value)) {
        return { error: 'Username must be 3–30 characters: lowercase letters, numbers, hyphen or underscore, starting with a letter or number' };
    }
    return { value };
}

/**
 * True if the username is already taken by a different agency.
 * Case-insensitive; optionally excludes a given agency id (for self-updates).
 */
async function usernameTaken(username, excludeAgencyId = null) {
    const { rows } = await pool.query(
        `SELECT 1 FROM agencies
         WHERE LOWER(username) = LOWER($1)
           AND ($2::uuid IS NULL OR id <> $2::uuid)
         LIMIT 1`,
        [username, excludeAgencyId]
    );
    return rows.length > 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Auth
// ─────────────────────────────────────────────────────────────────────────────

// Brute-force protection on login. 5 attempts / 15 min per IP. Failures
// past the limit return 429 — the user-visible message mirrors the bad-
// password message so a bot can't tell whether it's locked or just wrong.
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Invalid email or password' },
});

router.post('/auth/login', loginLimiter, async (req, res) => {
    try {
        const { email, password } = req.body || {};
        if (!email || !password) {
            return res.status(400).json({ error: 'email and password are required' });
        }

        const result = await pool.query(
            `SELECT id, name, username, email, password_hash, status, commission_rate
             FROM agencies WHERE LOWER(email) = LOWER($1) LIMIT 1`,
            [email]
        );
        if (result.rows.length === 0) {
            return res.status(401).json({ error: 'Invalid email or password' });
        }
        const agency = result.rows[0];
        if (agency.status !== 'active') {
            return res.status(403).json({ error: `Account is ${agency.status}` });
        }

        const valid = await bcrypt.compare(password, agency.password_hash);
        if (!valid) {
            return res.status(401).json({ error: 'Invalid email or password' });
        }

        const { token } = await createSession(agency.id, req.headers['user-agent']);
        res.json({
            ok: true,
            token,
            agency: {
                id: agency.id,
                name: agency.name,
                username: agency.username || null,
                email: agency.email,
                commission_rate: Number(agency.commission_rate),
            },
        });
    } catch (err) {
        console.error('[Agency Login]', err);
        const msg = process.env.NODE_ENV === 'production' ? 'Login failed' : (err.message || 'Login failed');
        res.status(500).json({ error: msg });
    }
});

router.post('/auth/logout', verifyAgencyToken, async (req, res) => {
    try {
        await revokeSession(req.headers['x-agency-token']);
        res.json({ ok: true });
    } catch (err) {
        console.error('[Agency Logout]', err.message);
        res.status(500).json({ error: 'Logout failed' });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Profile
// ─────────────────────────────────────────────────────────────────────────────

router.get('/profile', verifyAgencyToken, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, name, username, email, phone, address, logo_url,
                    commission_rate, payout_account_name, payout_account_number,
                    payout_bank, status, created_at
             FROM agencies WHERE id = $1`,
            [req.agency.agency_id]
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Agency not found' });
        const a = rows[0];
        res.json({ ...a, commission_rate: Number(a.commission_rate) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.patch('/profile', verifyAgencyToken, async (req, res) => {
    // Allow editing of profile fields. Commission rate is admin-only — silently
    // dropped here so the dashboard can send the full object back without
    // privilege escalation.
    const allowed = [
        'name',
        'phone',
        'address',
        'logo_url',
        'payout_account_name',
        'payout_account_number',
        'payout_bank',
    ];
    const sets = [];
    const values = [];
    let idx = 1;
    for (const key of allowed) {
        if (req.body[key] !== undefined) {
            sets.push(`${key} = $${idx++}`);
            values.push(req.body[key]);
        }
    }

    // Username is validated + uniqueness-checked separately from the generic
    // allow-list. Omit to leave unchanged.
    if (req.body.username !== undefined) {
        const v = validateUsername(req.body.username);
        if (v.error) return res.status(400).json({ error: v.error });
        try {
            if (await usernameTaken(v.value, req.agency.agency_id)) {
                return res.status(409).json({ error: 'That username is already taken' });
            }
        } catch (err) {
            return res.status(500).json({ error: err.message });
        }
        sets.push(`username = $${idx++}`);
        values.push(v.value);
    }

    if (sets.length === 0) {
        return res.status(400).json({ error: 'No fields to update' });
    }
    sets.push(`updated_at = NOW()`);
    values.push(req.agency.agency_id);

    try {
        const { rows } = await pool.query(
            `UPDATE agencies SET ${sets.join(', ')} WHERE id = $${idx} RETURNING *`,
            values
        );
        const a = rows[0];
        res.json({ ...a, commission_rate: Number(a.commission_rate) });
    } catch (err) {
        // Unique index on LOWER(username) — surface a clean 409 on race.
        if (err.code === '23505') {
            return res.status(409).json({ error: 'That username is already taken' });
        }
        res.status(500).json({ error: err.message });
    }
});

router.post('/profile/reset-password', verifyAgencyToken, async (req, res) => {
    const { newPassword } = req.body || {};
    if (!newPassword || newPassword.length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }
    try {
        const passwordHash = await bcrypt.hash(newPassword, 12);
        await pool.query(
            `UPDATE agencies SET password_hash = $1, updated_at = NOW() WHERE id = $2`,
            [passwordHash, req.agency.agency_id]
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Neighborhood catalog (verified + this agency's pending proposals)
// ─────────────────────────────────────────────────────────────────────────────

router.get('/neighborhoods', verifyAgencyToken, async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit, 10) || 1000, 5000);
        const { rows } = await pool.query(
            `SELECT * FROM neighborhoods
             WHERE status = 'verified'
                OR (status = 'pending' AND submitted_by_agency_id = $1)
             ORDER BY name ASC
             LIMIT $2`,
            [req.agency.agency_id, limit]
        );
        const neighborhoods = await Promise.all(rows.map(rowToNeighborhood));
        res.json({ success: true, neighborhoods, total: neighborhoods.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/neighborhoods', verifyAgencyToken, async (req, res) => {
    const client = await pool.connect();
    try {
        const { name, city } = req.body || {};
        if (!name || !city) {
            return res.status(400).json({ error: 'name and city required' });
        }
        const row = await neighborhoodCatalog.upsertPending(client, {
            name,
            city,
            agencyId: req.agency.agency_id,
        });
        if (!row) return res.status(400).json({ error: 'Could not create neighborhood proposal' });
        res.status(201).json({
            success: true,
            data: await rowToNeighborhood(row),
            pending: row.status === 'pending',
        });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'A neighborhood with this slug already exists' });
        }
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Overview KPIs
// ─────────────────────────────────────────────────────────────────────────────

router.get('/overview', verifyAgencyToken, async (req, res) => {
    const aid = req.agency.agency_id;
    const isRetryableDbError = (err) => {
        if (!err) return false;
        const code = String(err.code || '');
        const message = String(err.message || '').toLowerCase();
        return (
            code === 'ECONNRESET' ||
            code === 'EPIPE' ||
            code === 'ETIMEDOUT' ||
            code === '57P01' ||
            code === '57P02' ||
            message.includes('read econreset') ||
            message.includes('connection terminated unexpectedly') ||
            message.includes('terminating connection due to administrator command')
        );
    };

    const runOverviewQueries = async () => {
        const since = `'7 days'::interval`;
        const queries = [
            pool.query(`SELECT COUNT(*) FROM properties WHERE agency_id = $1 AND COALESCE(status,'active') = 'active'`, [aid]),
            pool.query(`SELECT COUNT(*) FROM properties WHERE agency_id = $1 AND status = 'pending'`, [aid]),
            pool.query(`SELECT COUNT(*) FROM leads WHERE agency_id = $1`, [aid]),
            pool.query(`SELECT COUNT(*) FROM leads WHERE agency_id = $1 AND status = 'new' AND created_at >= NOW() - ${since}`, [aid]),
            pool.query(
                `SELECT COUNT(*) FROM appointments WHERE agency_id = $1
                 AND status IN ('pending','confirmed')
                 AND TO_TIMESTAMP(date || ' ' || COALESCE(time,'00:00'), 'YYYY-MM-DD HH24:MI') >= NOW()`,
                [aid]
            ).catch(() =>
                pool.query(
                    `SELECT COUNT(*) FROM appointments WHERE agency_id = $1 AND status IN ('pending','confirmed')`,
                    [aid]
                )
            ),
            pool.query(`SELECT COUNT(*) FROM appointments WHERE agency_id = $1 AND status = 'completed'`, [aid]),
            pool.query(
                `SELECT COALESCE(SUM(commission_ngn),0) AS s FROM commissions
                 WHERE agency_id = $1 AND status IN ('pending','in_escrow')`,
                [aid]
            ),
            pool.query(
                `SELECT COALESCE(SUM(commission_ngn),0) AS s FROM commissions
                 WHERE agency_id = $1 AND status = 'paid'
                 AND EXTRACT(YEAR FROM COALESCE(paid_at, closing_date)) = EXTRACT(YEAR FROM NOW())`,
                [aid]
            ),
            pool.query(`SELECT COALESCE(SUM(COALESCE(views,0)),0) AS s FROM properties WHERE agency_id = $1`, [aid]),
        ];

        return Promise.all(queries);
    };

    try {
        let results;
        try {
            results = await runOverviewQueries();
        } catch (err) {
            if (!isRetryableDbError(err)) throw err;
            // Transient Cloud SQL proxy/socket reset: retry once on a fresh pooled connection.
            results = await runOverviewQueries();
        }

        const [
            listingsActive, listingsPending,
            leadsTotal, leadsNew,
            apptsUpcoming, apptsCompleted,
            commPending, commPaid,
            viewsTotal,
        ] = results;

        res.json({
            listings_active:        Number(listingsActive.rows[0].count),
            listings_pending:       Number(listingsPending.rows[0].count),
            leads_total:            Number(leadsTotal.rows[0].count),
            leads_new:              Number(leadsNew.rows[0].count),
            inspections_upcoming:   Number(apptsUpcoming.rows[0].count),
            inspections_completed:  Number(apptsCompleted.rows[0].count),
            commission_pending_ngn: Number(commPending.rows[0].s),
            commission_paid_ngn:    Number(commPaid.rows[0].s),
            views_total:            Number(viewsTotal.rows[0].s),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Listings (scoped to authed agency)
// ─────────────────────────────────────────────────────────────────────────────

const AGENCY_LISTING_SELECT = `
    l.id, l.details->>'external_property_id' AS property_id, l.title, l.status,
    l.listing_type AS type, l.listing_type, l.property_type,
    l.price, l.city, l.neighborhood AS neighborhood,
    l.address,
    l.bedrooms, l.bathrooms, l.size_sqm,
    l.built_up_area_sqm, l.declared_plot_size_sqm,
    l.overview AS description,
    l.amenities,
    l.latitude, l.longitude, l.polygon_geojson,
    l.year_built, l.condition, l.floors,
    l.cadastral_zone, l.plot_number,
    l.title_type, l.title_file_no, l.title_holder_name,
    l.title_issued_date, l.title_issuing_authority,
    l.video_url, l.virtual_tour_url,
    l.plan_url, l.plan_file_name, l.title_documents,
    l.intent, l.payment_plan, l.currency,
    l.selling_entity_type, l.selling_entity_legal_name, l.cac_rc_number,
    l.construction_status,
    l.power_supply, l.water_supply, l.sewage, l.road_access,
    l.is_estate_unit, l.estate_name,
    l.verification_status, l.featured,
    l.views, (SELECT COUNT(*)::int FROM leads ll WHERE ll.agency_id = l.agency_id AND (l.details->>'external_property_id' = ANY(SELECT jsonb_array_elements_text(COALESCE(ll.property_interest,'[]'::jsonb))))) AS leads, l.created_at, l.updated_at,
    l.cover_image_url, l.details->'images' AS raw_images,
    l.details->'payment_plans' AS payment_plans_json,
    l.details AS details,
    l.details->>'price_label' AS price_label,
    l.details->>'pricing_unit' AS pricing_unit,
    (SELECT COUNT(*) FROM verification_findings vf
       JOIN listing_verifications lv ON lv.id = vf.verification_id
      WHERE lv.listing_id::text = l.id::text AND vf.state = 'open' AND vf.severity = 'block') AS open_blocks,
    (SELECT COUNT(*) FROM property_audits pa
      WHERE pa.property_id = l.id::text AND pa.status = 'OPEN') AS open_audits,
    (SELECT lv.trust_score FROM listing_verifications lv
      WHERE lv.listing_id = COALESCE(l.property_id, l.id::text)
         OR lv.listing_id = l.id::text
      ORDER BY lv.updated_at DESC NULLS LAST
      LIMIT 1) AS trust_score,
    (SELECT lv.trust_score_band FROM listing_verifications lv
      WHERE lv.listing_id = COALESCE(l.property_id, l.id::text)
         OR lv.listing_id = l.id::text
      ORDER BY lv.updated_at DESC NULLS LAST
      LIMIT 1) AS trust_score_band,
    (SELECT lv.rejection_reason FROM listing_verifications lv
      WHERE lv.listing_id = COALESCE(l.property_id, l.id::text)
         OR lv.listing_id = l.id::text
      ORDER BY lv.updated_at DESC NULLS LAST
      LIMIT 1) AS rejection_reason,
    (SELECT c.tier FROM verification_os_certificates c
      WHERE c.listing_id = COALESCE(l.property_id, l.id::text)
         OR c.listing_id = l.id::text
      ORDER BY c.issued_at DESC NULLS LAST
      LIMIT 1) AS vos_tier,
    (SELECT c.id FROM verification_os_certificates c
      WHERE c.listing_id = COALESCE(l.property_id, l.id::text)
         OR c.listing_id = l.id::text
      ORDER BY c.issued_at DESC NULLS LAST
      LIMIT 1) AS certificate_id,
    (SELECT ac.token FROM authenticated_captures ac
      WHERE (ac.listing_id = COALESCE(l.property_id, l.id::text) OR ac.listing_id = l.id::text)
        AND ac.status IN ('pending', 'in_progress')
      ORDER BY ac.created_at DESC
      LIMIT 1) AS capture_token`;

async function agencyListingRow(clientOrPool, id, agencyId) {
    const { rows } = await clientOrPool.query(
        `SELECT ${AGENCY_LISTING_SELECT}
         FROM properties l
         WHERE l.id::text = $1 AND l.agency_id = $2
         LIMIT 1`,
        [id, agencyId]
    );
    if (!rows.length) return null;
    const [row] = await resolvePropertyMedia([{ ...rows[0], images: [] }]);
    return row;
}

router.get('/listings', verifyAgencyToken, async (req, res) => {
    try {
        const { status } = req.query;
        const limit = Math.min(parseInt(req.query.limit) || 100, 500);
        const params = [req.agency.agency_id, limit];
        let where = `WHERE agency_id = $1`;
        if (status) {
            params.splice(1, 0, status);
            where += ` AND status = $2`;
        }
        const limitIdx = params.length;
        const { rows } = await pool.query(
            `SELECT ${AGENCY_LISTING_SELECT}
             FROM properties l ${where}
             ORDER BY l.created_at DESC
             LIMIT $${limitIdx}`,
            params
        );

        // Use the Single Media Resolver (Phase 3)
        const finalRows = await resolvePropertyMedia(rows.map(r => ({
            ...r,
            images: r.raw_images || []
        })));

        res.json({ items: finalRows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/listings/:id', verifyAgencyToken, async (req, res) => {
    try {
        const row = await agencyListingRow(pool, req.params.id, req.agency.agency_id);
        if (!row) return res.status(404).json({ error: 'Listing not found' });
        res.json(row);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /agency/listings/bulk-upload
router.post('/listings/bulk-upload', verifyAgencyToken, csvUpload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const results = [];
    const errors = [];
    let rowNum = 1;

    fs.createReadStream(req.file.path)
        .pipe(csv())
        .on('data', (data) => {
            rowNum++;
            const row = {};
            for (const key of Object.keys(data)) {
                row[key.trim()] = data[key];
            }
            results.push({ rowNum, data: row });
        })
        .on('end', async () => {
            let successCount = 0;
            const agency_id = req.agency.id;
            
            for (const item of results) {
                const row = item.data;
                const rn = item.rowNum;

                if (!row.title || !row.price || !row.property_type || !row.location) {
                    errors.push(`Row ${rn}: Missing mandatory fields (title, price, property_type, location)`);
                    continue;
                }

                try {
                    const price = parseFloat(row.price.replace(/,/g, ''));
                    const pt = normalizePropertyType(row.property_type);
                    const lt = normalizeListingType(row.intent || 'sale');

                    await pool.query(`
                        INSERT INTO properties (
                            title, description, price, property_type, listing_type,
                            address, city, bedrooms, bathrooms,
                            verification_status, agency_id
                        ) VALUES (
                            $1, $2, $3, $4, $5, $6, $7, $8, $9, 'submitted', $10
                        )
                    `, [
                        row.title,
                        row.description || '',
                        price,
                        pt,
                        lt,
                        row.location,
                        row.city || 'Abuja',
                        parseInt(row.bedrooms) || null,
                        parseInt(row.bathrooms) || null,
                        agency_id
                    ]);
                    successCount++;
                } catch (e) {
                    errors.push(`Row ${rn}: DB Error - ${e.message}`);
                }
            }

            fs.unlink(req.file.path, () => {});

            res.json({
                success: true,
                message: `Successfully queued ${successCount} properties for review.`,
                errors
            });
        });
});

router.post('/listings', verifyAgencyToken, async (req, res) => {
    const b = req.body || {};
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // 1. The listing row — all submissions land in 'submitted' state.
        //    They are invisible to the concierge until a reviewer signs them off.
        const { rows: listingRows } = await client.query(
            `INSERT INTO properties (
                agency_id, title, listing_type, property_type, price, address, neighborhood, city,
                bedrooms, bathrooms, size_sqm, overview, amenities,
                latitude, longitude, year_built, condition, floors,
                video_url, virtual_tour_url,
                plan_url, plan_file_name, title_documents,
                intent, payment_plan, currency,
                cadastral_zone, plot_number, polygon_geojson,
                title_type, title_file_no, title_holder_name, title_issued_date, title_issuing_authority,
                built_up_area_sqm, declared_plot_size_sqm,
                construction_status,
                selling_entity_type, selling_entity_legal_name, cac_rc_number,
                power_supply, water_supply, sewage, road_access,
                is_estate_unit, estate_name,
                status, verification_status, created_at, updated_at
             ) VALUES (
                $1,$2,$3,$4,$5,$6,$7,$8,
                $9,$10,$11,$12,$13,
                $14,$15,$16,$17,$18,
                $19,$20,
                $21,$22,$23::text[],
                $24,$25,'NGN',
                $26,$27,$28,
                $29,$30,$31,$32,$33,
                $34,$35,
                $36,
                $37,$38,$39,
                $40,$41,$42,$43,
                $44,$45,
                'pending','submitted',NOW(),NOW()
             ) RETURNING *`,
            [
                req.agency.agency_id,
                b.title || null,
                normalizeListingType(b.type || b.transaction_type || null),
                b.property_type ? normalizePropertyType(b.property_type) : null,
                b.asking_price_ngn != null ? String(b.asking_price_ngn) : (b.price || null),
                b.address_line || b.location || null,
                b.neighborhood || b.neighbourhood || null,
                b.city || null,
                b.bedrooms != null ? String(b.bedrooms) : null,
                b.bathrooms != null ? String(b.bathrooms) : null,
                b.size_sqm != null ? String(b.size_sqm) : null,
                b.description || null,
                JSON.stringify(b.amenities || []),
                b.latitude != null ? Number(b.latitude) : null,
                b.longitude != null ? Number(b.longitude) : null,
                b.year_built != null ? Number(b.year_built) : null,
                b.condition || null,
                b.floors != null ? String(b.floors) : null,
                b.video_url || null,
                b.virtual_tour_url || null,
                b.plan_url || null,
                b.plan_file_name || null,
                Array.isArray(b.title_documents) ? b.title_documents : [],
                b.intent || null,
                b.payment_plan || null,
                b.cadastral_zone || null,
                b.plot_number || null,
                b.polygon_geojson || null,
                b.title_type || null,
                b.title_file_no || null,
                b.title_holder_name || null,
                b.title_issued_date || null,
                b.title_issuing_authority || null,
                b.built_up_area_sqm != null ? Number(b.built_up_area_sqm) : null,
                b.declared_plot_size_sqm != null ? Number(b.declared_plot_size_sqm) : null,
                b.construction_status || null,
                b.selling_entity_type || null,
                b.selling_entity_legal_name || null,
                b.cac_rc_number || null,
                b.power_supply || null,
                b.water_supply || null,
                b.sewage || null,
                b.road_access || null,
                b.is_estate_unit || false,
                b.estate_name || null,
            ]
        );
        const listing = listingRows[0];

        // Persist pricing_unit / price_label into details (starts_at | per_sqm | …)
        await syncPricingDetails(client, listing.id, {
            ...b,
            price: listing.price,
            listing_type: listing.listing_type,
        });
        if (Array.isArray(b.payment_plans) && b.payment_plans.length > 0) {
            await client.query(
                `UPDATE properties
                 SET details = COALESCE(details, '{}'::jsonb) || $1::jsonb, updated_at = NOW()
                 WHERE id = $2`,
                [JSON.stringify({ payment_plans: b.payment_plans }), listing.id],
            );
        }

        // Sync media to the new relational table
        if (Array.isArray(b.images) && b.images.length > 0) {
            await syncPropertyMedia(client, listing.id, b.images);
        }

        // 2. The verification record + anomaly checks.
        const { verification: ver, findings } = await verification.createSubmission(client, {
            listingId: String(listing.id),
            agencyId: req.agency.agency_id,
            userId: req.agency.user_id || null,
            body: b,
        });

        await client.query('COMMIT');
        res.status(201).json({ listing, verification: ver, findings });
    } catch (err) {
        await client.query('ROLLBACK');
        const clientErr = verification.checkConstraintClientError(err) || err;
        const status = clientErr.status || (err.code === '23514' ? 400 : 500);
        res.status(status).json({
            error: clientErr.message,
            field: clientErr.field,
            constraint: clientErr.constraint || err.constraint,
        });
    } finally {
        client.release();
    }
});

router.post('/listings/bulk', verifyAgencyToken, async (req, res) => {
    const { listings } = req.body || {};
    if (!Array.isArray(listings) || listings.length === 0) {
        return res.status(400).json({ error: 'listings array is required' });
    }
    const maxBulk = 50;
    if (listings.length > maxBulk) {
        return res.status(400).json({ error: `Maximum ${maxBulk} listings per bulk upload` });
    }

    const created = [];
    const errors = [];
    const client = await pool.connect();
    try {
        for (let i = 0; i < listings.length; i++) {
            const b = listings[i] || {};
            try {
                const { rows: listingRows } = await client.query(
                    `INSERT INTO properties (
                        agency_id, title, listing_type, property_type,
                        price, address_line, neighborhood, city,
                        bedrooms, bathrooms, size_sqm,
                        description, amenities,
                        latitude, longitude,
                        year_built, condition, floors,
                        video_url, virtual_tour_url,
                        plan_url, plan_file_name, title_documents,
                        intent, payment_plan,
                        cadastral_zone, plot_number, polygon_geojson,
                        title_type, title_file_no, title_holder_name, title_issued_date, title_issuing_authority,
                        built_up_area_sqm, declared_plot_size_sqm,
                        construction_status,
                        selling_entity_type, selling_entity_legal_name, cac_rc_number,
                        power_supply, water_supply, sewage, road_access,
                        is_estate_unit, estate_name,
                        status, verification_status, created_at, updated_at
                     ) VALUES (
                        $1,$2,$3,$4,$5,$6,$7,$8,
                        $9,$10,$11,
                        $12,$13,
                        $14,$15,
                        $16,$17,$18,
                        $19,$20,
                        $21,$22,$23::text[],
                        $24,$25,
                        $26,$27,$28,
                        $29,$30,$31,$32,$33,
                        $34,$35,
                        $36,
                        $37,$38,$39,
                        $40,$41,$42,$43,
                        $44,$45,
                        'pending','submitted',NOW(),NOW()
                     ) RETURNING id, title`,
                    [
                        req.agency.agency_id,
                        b.title || null,
                        normalizeListingType(b.type || b.listing_type || null),
                        b.property_type || null,
                        b.price != null ? String(b.price) : null,
                        b.address_line || b.location || null,
                        b.neighborhood || null,
                        b.city || null,
                        b.bedrooms != null ? String(b.bedrooms) : null,
                        b.bathrooms != null ? String(b.bathrooms) : null,
                        b.size != null ? String(b.size) : (b.size_sqm != null ? String(b.size_sqm) : null),
                        b.description || null,
                        JSON.stringify(b.amenities || []),
                        b.latitude != null ? Number(b.latitude) : null,
                        b.longitude != null ? Number(b.longitude) : null,
                        b.year_built != null ? Number(b.year_built) : null,
                        b.condition || null,
                        b.floors != null ? String(b.floors) : null,
                        b.video_url || null,
                        b.virtual_tour_url || null,
                        b.plan_url || null,
                        b.plan_file_name || null,
                        Array.isArray(b.title_documents) ? b.title_documents : [],
                        b.intent || null,
                        b.payment_plan || null,
                        b.cadastral_zone || null,
                        b.plot_number || null,
                        b.polygon_geojson || null,
                        b.title_type || null,
                        b.title_file_no || null,
                        b.title_holder_name || null,
                        b.title_issued_date || null,
                        b.title_issuing_authority || null,
                        b.built_up_area_sqm != null ? Number(b.built_up_area_sqm) : null,
                        b.declared_plot_size_sqm != null ? Number(b.declared_plot_size_sqm) : null,
                        b.construction_status || null,
                        b.selling_entity_type || null,
                        b.selling_entity_legal_name || null,
                        b.cac_rc_number || null,
                        b.power_supply || null,
                        b.water_supply || null,
                        b.sewage || null,
                        b.road_access || null,
                        b.is_estate_unit || false,
                        b.estate_name || null,
                    ]
                );
                created.push(listingRows[0]);

                await syncPricingDetails(client, listingRows[0].id, {
                    ...b,
                    price: listingRows[0].price,
                    listing_type: listingRows[0].listing_type,
                });
                // Merge structured payment_plans into details JSONB
                if (Array.isArray(b.payment_plans) && b.payment_plans.length > 0) {
                    await client.query(
                        `UPDATE properties
                         SET details = COALESCE(details, '{}'::jsonb) || $1::jsonb,
                             updated_at = NOW()
                         WHERE id = $2`,
                        [JSON.stringify({ payment_plans: b.payment_plans }), listingRows[0].id]
                    );
                }
            } catch (rowErr) {
                errors.push({ index: i, title: b.title || `Row ${i + 1}`, error: rowErr.message });
            }
        }
        await client.query('COMMIT');
        res.status(201).json({ created: created.length, errors, items: created });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// PATCH /listings/:id — Edit a listing.
//
// The fraud surface: an agency could verify a clean listing then swap its
// title, price, or photos to advertise something else under a "Verified"
// badge. We block that two ways:
//
//   1. "Material" field changes (price, sqm, title, address, plot, seller)
//      reset verification_status to 'submitted' and re-run anomaly checks.
//      The agency sees the listing leave the queue immediately.
//   2. Cosmetic-only changes (description, images, amenities) leave
//      verification_status alone — typo fixes shouldn't force re-review.
//
// "Verified" is a thing the listing did, not a thing it has. Editing
// material content invalidates it.

const COSMETIC_FIELDS = new Set(['description', 'images', 'amenities', 'status']);
const MATERIAL_LISTING_KEYS = [
    'title', 'price', 'location', 'address_line', 'bedrooms', 'bathrooms',
    'neighborhood', 'neighbourhood', 'city', 'type', 'listing_type', 'property_type',
    'intent', 'size_sqm', 'year_built', 'polygon_geojson',
];
const VERIFICATION_FIELDS = [
    'address_line', 'city', 'lga_or_area_council', 'cadastral_zone', 'plot_number',
    'title_type', 'title_file_no', 'title_holder_name', 'title_issued_date',
    'title_issuing_authority',
    'property_type', 'bedrooms', 'bathrooms', 'declared_plot_size_sqm',
    'built_up_area_sqm', 'construction_status', 'condition',
    'asking_price_ngn', 'currency', 'payment_plan',
    'selling_entity_type', 'selling_entity_legal_name', 'cac_rc_number',
    'power_supply', 'water_supply', 'sewage', 'road_access',
    'is_estate_unit', 'estate_name',
];

router.patch('/listings/:id', verifyAgencyToken, async (req, res) => {
    const b = req.body || {};
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Confirm the agency owns this listing.
        const ownerCheck = await client.query(
            `SELECT id, verification_status FROM properties
             WHERE id::text = $1 AND agency_id = $2`,
            [req.params.id, req.agency.agency_id]
        );
        if (ownerCheck.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Listing not found' });
        }
        const wasVerified = ownerCheck.rows[0].verification_status === 'verified';

        // 1. Update the properties row (listing-side fields).
        const sets = [];
        const values = [];
        let idx = 1;
        const push = (col, val) => {
            sets.push(`${col} = $${idx++}`);
            values.push(val);
        };

        if (b.title !== undefined) push('title', b.title);
        if (b.price !== undefined) push('price', b.price);
        const addressVal = b.location ?? b.address_line;
        if (addressVal !== undefined) push('address', addressVal);
        if (b.description !== undefined) push('overview', b.description);
        // Agencies can only archive their own listings; status=active is admin-only
        if (b.status !== undefined && b.status === 'archived') push('status', 'archived');
        if (b.bedrooms !== undefined) push('bedrooms', b.bedrooms);
        if (b.bathrooms !== undefined) push('bathrooms', b.bathrooms);
        if (b.size_sqm !== undefined) push('size_sqm', b.size_sqm != null ? String(b.size_sqm) : null);
        if (b.neighborhood !== undefined) push('neighborhood', b.neighborhood);
        if (b.neighbourhood !== undefined) push('neighborhood', b.neighbourhood);
        if (b.city !== undefined) push('city', b.city);
        if (b.type !== undefined) push('listing_type', normalizeListingType(b.type));
        if (b.listing_type !== undefined) push('listing_type', normalizeListingType(b.listing_type));
        if (b.property_type !== undefined) push('property_type', normalizePropertyType(b.property_type));
        if (b.amenities !== undefined) push('amenities', JSON.stringify(b.amenities));
        if (b.latitude !== undefined) push('latitude', b.latitude != null ? Number(b.latitude) : null);
        if (b.longitude !== undefined) push('longitude', b.longitude != null ? Number(b.longitude) : null);
        if (b.year_built !== undefined) push('year_built', b.year_built != null ? Number(b.year_built) : null);
        if (b.condition !== undefined) push('condition', b.condition || null);
        if (b.floors !== undefined) push('floors', b.floors != null ? String(b.floors) : null);
        if (b.video_url !== undefined) push('video_url', b.video_url || null);
        if (b.virtual_tour_url !== undefined) push('virtual_tour_url', b.virtual_tour_url || null);
        if (b.plan_url !== undefined) push('plan_url', b.plan_url || null);
        if (b.plan_file_name !== undefined) push('plan_file_name', b.plan_file_name || null);
        if (b.title_documents !== undefined) {
            sets.push(`title_documents = $${idx++}::text[]`);
            values.push(Array.isArray(b.title_documents) ? b.title_documents : []);
        }
        if (b.intent !== undefined) push('intent', b.intent || null);
        if (b.payment_plan !== undefined) push('payment_plan', b.payment_plan || null);
        if (b.cadastral_zone !== undefined) push('cadastral_zone', b.cadastral_zone || null);
        if (b.plot_number !== undefined) push('plot_number', b.plot_number || null);
        if (b.polygon_geojson !== undefined) push('polygon_geojson', b.polygon_geojson || null);
        if (b.title_type !== undefined) push('title_type', b.title_type || null);
        if (b.title_file_no !== undefined) push('title_file_no', b.title_file_no || null);
        if (b.title_holder_name !== undefined) push('title_holder_name', b.title_holder_name || null);
        if (b.title_issued_date !== undefined) push('title_issued_date', b.title_issued_date || null);
        if (b.title_issuing_authority !== undefined) push('title_issuing_authority', b.title_issuing_authority || null);
        if (b.built_up_area_sqm !== undefined) push('built_up_area_sqm', b.built_up_area_sqm != null ? Number(b.built_up_area_sqm) : null);
        if (b.declared_plot_size_sqm !== undefined) push('declared_plot_size_sqm', b.declared_plot_size_sqm != null ? Number(b.declared_plot_size_sqm) : null);
        if (b.construction_status !== undefined) push('construction_status', b.construction_status || null);
        if (b.selling_entity_type !== undefined) push('selling_entity_type', b.selling_entity_type || null);
        if (b.selling_entity_legal_name !== undefined) push('selling_entity_legal_name', b.selling_entity_legal_name || null);
        if (b.cac_rc_number !== undefined) push('cac_rc_number', b.cac_rc_number || null);
        if (b.power_supply !== undefined) push('power_supply', b.power_supply || null);
        if (b.water_supply !== undefined) push('water_supply', b.water_supply || null);
        if (b.sewage !== undefined) push('sewage', b.sewage || null);
        if (b.road_access !== undefined) push('road_access', b.road_access || null);
        if (b.is_estate_unit !== undefined) push('is_estate_unit', b.is_estate_unit || false);
        if (b.estate_name !== undefined) push('estate_name', b.estate_name || null);

        // 2. Detect "material" changes — resets verification to submitted.
        const touchedListingMaterial = MATERIAL_LISTING_KEYS.some((k) => b[k] !== undefined);
        const touchedVerificationFields = VERIFICATION_FIELDS.some(
            (k) => b[k] !== undefined
        );
        const isMaterialEdit = touchedListingMaterial || touchedVerificationFields;

        if (isMaterialEdit) {
            sets.push(`verification_status = 'submitted'`);
        }

        // Capture snapshot before material edit for admin diff view
        if (isMaterialEdit && sets.length > 0) {
            try {
                const { rows: snapshotRows } = await client.query(
                    `SELECT * FROM properties WHERE id::text = $1`, [req.params.id]
                );
                if (snapshotRows.length > 0) {
                    const changedFields = Object.keys(b).filter(k => b[k] !== undefined);
                    await client.query(
                        `INSERT INTO listing_history (listing_id, agency_id, edit_source, snapshot, changed_fields)
                         VALUES ($1, $2, 'agency', $3, $4)`,
                        [req.params.id, req.agency.agency_id, JSON.stringify(snapshotRows[0]), changedFields]
                    );
                }
            } catch (histErr) {
                // Non-fatal — don't block the edit if history capture fails
                console.error('[agency PATCH] listing_history capture failed (non-fatal):', histErr.message);
            }
        }

        if (sets.length > 0) {
            sets.push('updated_at = NOW()');
            values.push(req.params.id, req.agency.agency_id);
            await client.query(
                `UPDATE properties SET ${sets.join(', ')}
                 WHERE id::text = $${idx++} AND agency_id = $${idx}`,
                values
            );
        }

        // Merge pricing_unit / price_label + structured payment_plans into details JSONB.
        const detailsMerge = {};
        const pricePatch = pricingDetailsPatch({
            ...b,
            price: b.price !== undefined ? b.price : b.asking_price_ngn,
        });
        if (pricePatch) Object.assign(detailsMerge, pricePatch);
        if (b.payment_plans !== undefined) {
            detailsMerge.payment_plans = Array.isArray(b.payment_plans) && b.payment_plans.length > 0
                ? b.payment_plans
                : [];
        }
        if (Object.keys(detailsMerge).length > 0) {
            await client.query(
                `UPDATE properties
                 SET details = COALESCE(details, '{}'::jsonb) || $1::jsonb,
                     updated_at = NOW()
                 WHERE id::text = $2`,
                [JSON.stringify(detailsMerge), req.params.id]
            );
        }

        // Sync media if provided
        if (Array.isArray(b.images)) {
            await syncPropertyMedia(client, req.params.id, b.images);
        }

        // 3. Update the verification record + re-run anomaly checks if any
        //    verification-spec field changed. Enums are mapped to CHECK-safe
        //    values (UI finished → completed, free-text utilities, etc.).
        let findings = [];
        if (touchedVerificationFields) {
            const { rows: vrows } = await client.query(
                `SELECT id FROM listing_verifications WHERE listing_id::text = $1`,
                [req.params.id]
            );
            if (vrows.length > 0) {
                const vid = vrows[0].id;
                const { fields: sanitized } = verification.sanitizeVerificationPatch(b);
                const ENUM_VERIFICATION_KEYS = new Set([
                    'construction_status', 'condition', 'title_type', 'payment_plan',
                    'selling_entity_type', 'power_supply', 'water_supply', 'sewage',
                    'road_access', 'property_type', 'intent', 'currency',
                ]);
                const vsets = [];
                const vvals = [];
                let vi = 1;
                for (const key of VERIFICATION_FIELDS) {
                    if (b[key] === undefined) continue;
                    if (ENUM_VERIFICATION_KEYS.has(key)) {
                        // Skip unmappable enum junk — never write raw UI values.
                        if (!Object.prototype.hasOwnProperty.call(sanitized, key)) continue;
                        vsets.push(`${key} = $${vi++}`);
                        vvals.push(sanitized[key]);
                        continue;
                    }
                    vsets.push(`${key} = $${vi++}`);
                    vvals.push(b[key]);
                }
                if (vsets.length > 0) {
                    vsets.push('updated_at = NOW()');
                    vvals.push(vid);
                    try {
                        await client.query(
                            `UPDATE listing_verifications SET ${vsets.join(', ')} WHERE id = $${vi}`,
                            vvals
                        );
                    } catch (updErr) {
                        const clientErr = verification.checkConstraintClientError(updErr);
                        if (clientErr) throw clientErr;
                        throw updErr;
                    }
                }
                findings = await verification.runAnomalyChecks(client, vid);
            }
        }

        await client.query('COMMIT');

        const { rows: out } = await pool.query(
            `SELECT * FROM properties WHERE id::text = $1`,
            [req.params.id]
        );
        res.json({
            listing: out[0],
            findings,
            verification_reset: isMaterialEdit && wasVerified,
        });
    } catch (err) {
        await client.query('ROLLBACK');
        const clientErr = verification.checkConstraintClientError(err) || err;
        const status = clientErr.status || (err.code === '23514' ? 400 : 500);
        res.status(status).json({
            error: clientErr.message,
            field: clientErr.field,
            constraint: clientErr.constraint || err.constraint,
        });
    } finally {
        client.release();
    }
});

// One-listing verification detail. Agency can see the status, the open
// findings, and the full verification record they submitted. We deliberately
// only return findings the agency can act on (severity 'flag' or 'block') —
// 'info' findings are reviewer-internal.
router.get('/listings/:id/verification', verifyAgencyToken, async (req, res) => {
    try {
        const { rows: lrows } = await pool.query(
            `SELECT id, title, verification_status, property_id FROM properties
             WHERE id::text = $1 AND agency_id = $2`,
            [req.params.id, req.agency.agency_id]
        );
        if (lrows.length === 0) return res.status(404).json({ error: 'Listing not found' });

        const listing = lrows[0];
        const listingKeys = [listing.property_id, listing.id].filter(Boolean).map(String);

        const { rows: vrows } = await pool.query(
            `SELECT * FROM listing_verifications
             WHERE listing_id::text = ANY($1::text[])
             ORDER BY updated_at DESC NULLS LAST
             LIMIT 1`,
            [listingKeys]
        );
        const verification = vrows[0] || null;

        let findings = [];
        if (verification) {
            const { rows: frows } = await pool.query(
                `SELECT id, section, code, severity, message, payload, state, created_at
                 FROM verification_findings
                 WHERE verification_id = $1 AND severity IN ('flag','block')
                 ORDER BY severity DESC, created_at DESC`,
                [verification.id]
            );
            findings = frows;
        }

        let certificate = null;
        try {
            const { rows: certRows } = await pool.query(
                `SELECT id, listing_id, tier, badge, trust_score, issued_at
                 FROM verification_os_certificates
                 WHERE listing_id::text = ANY($1::text[])
                 ORDER BY issued_at DESC NULLS LAST
                 LIMIT 1`,
                [listingKeys]
            );
            certificate = certRows[0] || null;
        } catch (_) {
            certificate = null;
        }

        let capture = null;
        try {
            const { rows: capRows } = await pool.query(
                `SELECT token, status, created_at
                 FROM authenticated_captures
                 WHERE listing_id::text = ANY($1::text[])
                   AND status IN ('pending', 'in_progress')
                 ORDER BY created_at DESC
                 LIMIT 1`,
                [listingKeys]
            );
            capture = capRows[0] || null;
        } catch (_) {
            capture = null;
        }

        const dashboardBase = String(
            process.env.DASHBOARD_PUBLIC_URL
            || process.env.NEXTAUTH_URL
            || 'https://app.propabridge.com',
        ).replace(/\/+$/, '');

        res.json({
            listing,
            verification,
            findings,
            vos_tier: certificate?.tier || null,
            trust_score: verification?.trust_score ?? certificate?.trust_score ?? null,
            trust_score_band: verification?.trust_score_band || null,
            certificate_id: certificate?.id || null,
            certificate_url: certificate?.id
                ? `${dashboardBase}/verify/certificate/${encodeURIComponent(certificate.id)}`
                : null,
            capture_token: capture?.token || null,
            capture_url: capture?.token
                ? `${dashboardBase}/verify/capture/${encodeURIComponent(capture.token)}`
                : null,
            capture_status: capture?.status || null,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Image upload (agency-scoped) — Google Cloud Storage
// ─────────────────────────────────────────────────────────────────────────────
// One file per request, max 8MB. Stored in the same GCS bucket the ADK
// uses (propabridge-listings-us) under agency-listings/{agency_id}/{uuid}.{ext}
// so the consumer site, ADK, and dashboard all serve images from one place.
//
// Auth: GCS client uses Application Default Credentials. On Cloud Run that
// is the service account attached to the service. Locally, run:
//   gcloud auth application-default login
// Or set GOOGLE_APPLICATION_CREDENTIALS to a service-account key path.
//
// URLs: files are made public on upload so the consumer site can render
// them with a stable URL — no signed-URL expiry to worry about.

const GCS_BUCKET = process.env.GCS_BUCKET || 'propabridge-listings-us';

let gcsClient = null;
function getGcsBucket() {
    if (!gcsClient) gcsClient = new Storage();
    return gcsClient.bucket(GCS_BUCKET);
}

const imageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (!/^image\/(jpeg|png|webp|gif)$/.test(file.mimetype)) {
            return cb(new Error('Only JPEG, PNG, WebP, or GIF images are allowed.'));
        }
        cb(null, true);
    },
});

const uploadLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    validate: { xForwardedForHeader: false, default: true },
    message: { error: 'Too many uploads. Please wait a minute.' },
});

router.post('/uploads/listing-image', verifyAgencyToken, uploadLimiter, (req, res) => {
    imageUpload.single('file')(req, res, async (err) => {
        if (err) return res.status(400).json({ error: err.message });
        if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

        try {
            const ext = (req.file.originalname.split('.').pop() || 'jpg').toLowerCase();
            const objectName = `agency-listings/${req.agency.agency_id}/${uuidv4()}.${ext}`;
            const bucket = getGcsBucket();
            const file = bucket.file(objectName);

            await file.save(req.file.buffer, {
                metadata: { contentType: req.file.mimetype },
                resumable: false,
                public: true,
            });

            // Stable public URL — no expiry. The bucket is treated as a
            // publish-only store; deleting the object is the only revoke.
            const url = `https://storage.googleapis.com/${GCS_BUCKET}/${objectName}`;
            res.status(201).json({ url, path: objectName });
        } catch (e) {
            console.error('[agency upload]', e.message);
            const detail = process.env.NODE_ENV === 'production' ? 'Upload failed' : e.message;
            res.status(500).json({ error: detail });
        }
    });
});

// ── Plan upload (agency-scoped) ─────────────────────────────────────────────
// Same GCS bucket under agency-plans/{agency_id}/{uuid}.{ext}
const planUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (!/^image\/(jpeg|png|webp|gif)$/.test(file.mimetype) && file.mimetype !== 'application/pdf') {
            return cb(new Error('Only JPEG, PNG, WebP, GIF images or PDF files are allowed.'));
        }
        cb(null, true);
    },
});

router.post('/uploads/plan', verifyAgencyToken, uploadLimiter, (req, res) => {
    planUpload.single('file')(req, res, async (err) => {
        if (err) return res.status(400).json({ error: err.message });
        if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

        try {
            const ext = (req.file.originalname.split('.').pop() || 'pdf').toLowerCase();
            const objectName = `agency-plans/${req.agency.agency_id}/${uuidv4()}.${ext}`;
            const bucket = getGcsBucket();
            const file = bucket.file(objectName);

            await file.save(req.file.buffer, {
                metadata: { contentType: req.file.mimetype },
                resumable: false,
                public: true,
            });

            const url = `https://storage.googleapis.com/${GCS_BUCKET}/${objectName}`;
            res.status(201).json({ url, path: objectName, fileName: req.file.originalname });
        } catch (e) {
            console.error('[agency plan upload]', e.message);
            const detail = process.env.NODE_ENV === 'production' ? 'Upload failed' : e.message;
            res.status(500).json({ error: detail });
        }
    });
});

router.delete('/listings/:id', verifyAgencyToken, async (req, res) => {
    try {
        const { rowCount } = await pool.query(
            `DELETE FROM properties WHERE id::text = $1 AND agency_id = $2`,
            [req.params.id, req.agency.agency_id]
        );
        if (rowCount === 0) return res.status(404).json({ error: 'Listing not found' });
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Leads (scoped — only leads matched to this agency's listings)
// ─────────────────────────────────────────────────────────────────────────────

// Agency sees its own MoUs (read-only — admin owns the lifecycle).
router.get('/mous', verifyAgencyToken, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, counterparty_legal_name, commission_pct, attribution_window_months,
                    payout_proportional, indemnity_clause, effective_date, expiry_date,
                    status, document_url, counter_signed_at
             FROM mou_records WHERE agency_id = $1
             ORDER BY effective_date DESC`,
            [req.agency.agency_id]
        );
        res.json({ items: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/leads', verifyAgencyToken, async (req, res) => {
    try {
        const { status } = req.query;
        const limit = Math.min(parseInt(req.query.limit) || 100, 500);
        const params = [req.agency.agency_id, limit];
        let where = `WHERE l.agency_id = $1`;
        if (status) {
            params.splice(1, 0, status);
            where += ` AND l.status = $2`;
        }
        const limitIdx = params.length;
        const { rows } = await pool.query(
            `SELECT l.id, l.name, l.phone, l.email, l.intent, l.budget,
                    l.score, l.status, l.session_id, l.created_at,
                    l.property_interest,
                    li.title AS property_title, li.details->>'external_property_id' as property_id
             FROM leads l
             LEFT JOIN properties li ON li.agency_id = l.agency_id
                AND (li.details->>'external_property_id' = ANY(SELECT jsonb_array_elements_text(COALESCE(l.property_interest,'[]'::jsonb))))
             ${where}
             ORDER BY l.score DESC NULLS LAST, l.created_at DESC
             LIMIT $${limitIdx}`,
            params
        );
        res.json({ items: rows });
    } catch (err) {
        // Fallback if the JSONB join fails (e.g. property_interest is malformed)
        try {
            const { rows } = await pool.query(
                `SELECT id, name, phone, email, intent, budget, score, status,
                        session_id, created_at
                 FROM leads WHERE agency_id = $1
                 ORDER BY score DESC NULLS LAST, created_at DESC
                 LIMIT $2`,
                [req.agency.agency_id, 500]
            );
            return res.json({ items: rows });
        } catch (e2) {
            res.status(500).json({ error: e2.message });
        }
    }
});

router.patch('/leads/:id/status', verifyAgencyToken, async (req, res) => {
    const { status } = req.body || {};
    const valid = ['new', 'contacted', 'viewing_scheduled', 'converted', 'dead'];
    if (!valid.includes(status)) {
        return res.status(400).json({ error: `status must be one of: ${valid.join(', ')}` });
    }
    try {
        const { rowCount } = await pool.query(
            `UPDATE leads SET status = $1, updated_at = NOW()
             WHERE id = $2 AND agency_id = $3`,
            [status, req.params.id, req.agency.agency_id]
        );
        if (rowCount === 0) return res.status(404).json({ error: 'Lead not found' });
        res.json({ ok: true, status });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Inspections (scoped)
// ─────────────────────────────────────────────────────────────────────────────

const APPOINTMENT_SELECT_FIELDS = `
            ap.id, ap.listing_id, ap.lead_name AS buyer_name, ap.lead_phone AS buyer_phone,
            ap.lead_email AS buyer_email, ap.property_id, ap.property_title,
            ap.property_address, ap.date, ap.time, ap.scheduled_at, ap.status, ap.agent_name, ap.agent_phone,
            ap.notes, ap.created_at, ap.updated_at,
            CASE
                WHEN ap.scheduled_at IS NOT NULL THEN ap.scheduled_at
                WHEN ap.date IS NOT NULL THEN
                    TO_TIMESTAMP(
                        ap.date::text || ' ' || COALESCE(
                            regexp_replace(COALESCE(NULLIF(trim(ap.time), ''), '10:00'), '\\s*(AM|PM)\\s*$', '', 'gi'),
                            '10:00'
                        ),
                        'YYYY-MM-DD HH24:MI'
                    )
            END AS scheduled_for`;

router.get('/inspections', verifyAgencyToken, async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit) || 100, 500);
        const { rows } = await pool.query(
            `SELECT ${APPOINTMENT_SELECT_FIELDS}
             FROM appointments ap
             WHERE ap.agency_id = $1
             ORDER BY ap.created_at DESC
             LIMIT $2`,
            [req.agency.agency_id, limit]
        );
        res.json({ items: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/appointments', verifyAgencyToken, async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit) || 100, 500);
        const { rows } = await pool.query(
            `SELECT ${APPOINTMENT_SELECT_FIELDS}
             FROM appointments ap
             WHERE ap.agency_id = $1
             ORDER BY ap.created_at DESC
             LIMIT $2`,
            [req.agency.agency_id, limit]
        );
        res.json({ items: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/inspections', verifyAgencyToken, async (req, res) => {
    try {
        const {
            listing_id, property_id, property_title, property_address,
            buyer_name, lead_name, buyer_phone, lead_phone, buyer_email, lead_email,
            scheduled_at, date, time, agent_name, agent_phone, notes, status,
        } = req.body || {};

        const propertyId = property_id || listing_id;
        const listingId = listing_id || null;
        const leadName = buyer_name || lead_name;
        let leadPhone = String(buyer_phone || lead_phone || '').trim();

        // Stamp phone from an existing lead when the agency form omitted it.
        if (!leadPhone && leadName) {
            try {
                const { rows: leadRows } = await pool.query(
                    `SELECT phone FROM leads
                     WHERE agency_id = $1
                       AND LOWER(TRIM(name)) = LOWER($2)
                       AND phone IS NOT NULL AND TRIM(phone) <> ''
                     ORDER BY created_at DESC LIMIT 1`,
                    [req.agency.agency_id, leadName]
                );
                if (leadRows[0]?.phone) leadPhone = String(leadRows[0].phone).trim();
            } catch (e) {
                console.warn('[agency/inspections] lead phone stamp failed:', e.message);
            }
        }

        let dateStr = date;
        let timeStr = time;
        if (scheduled_at && (!dateStr || !timeStr)) {
            const d = new Date(scheduled_at);
            if (!Number.isNaN(d.getTime())) {
                dateStr = dateStr || d.toISOString().slice(0, 10);
                timeStr = timeStr || d.toISOString().slice(11, 16);
            }
        }

        if (!propertyId || !leadName || !dateStr) {
            return res.status(400).json({ error: 'property_id (or listing_id), buyer_name, and date/scheduled_at are required' });
        }

        let scheduledAt = null;
        if (scheduled_at) {
            const d = new Date(scheduled_at);
            if (!Number.isNaN(d.getTime())) scheduledAt = d;
        }
        if (!scheduledAt && dateStr) {
            const rawT = String(timeStr || '10:00').replace(/\s*(AM|PM)\s*$/i, '').trim();
            const m = rawT.match(/^(\d{1,2}):(\d{2})/);
            const hh = m ? Math.min(23, parseInt(m[1], 10)) : 10;
            const mi = m ? Math.min(59, parseInt(m[2], 10)) : 0;
            const d = new Date(`${dateStr}T${String(hh).padStart(2, '0')}:${String(mi).padStart(2, '0')}:00`);
            if (!Number.isNaN(d.getTime())) scheduledAt = d;
        }

        const { rows } = await pool.query(
            `INSERT INTO appointments
                (agency_id, listing_id, property_id, property_title, property_address,
                 lead_name, lead_phone, lead_email, date, time, scheduled_at, notes,
                 agent_name, agent_phone, status, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,COALESCE($15,'pending'),NOW(),NOW())
             RETURNING *`,
            [
                req.agency.agency_id, listingId, propertyId, property_title || null, property_address || null,
                leadName, leadPhone, buyer_email || lead_email || null,
                dateStr, timeStr || '10:00',
                scheduledAt,
                notes != null ? String(notes) : null,
                agent_name || req.agency.agency_name || req.agency.name || null, agent_phone || null,
                status || null,
            ]
        );
        const saved = rows[0];
        const property = {
            title: property_title || saved.property_title || 'Property Viewing',
            location: property_address || saved.property_address || 'Address on file',
            address: property_address || saved.property_address || 'Address on file',
        };
        const apptDate = dateStr;
        const apptTime = timeStr || '10:00';
        const agentLabel = agent_name || req.agency.agency_name || req.agency.name || 'Propabridge Agent';

        const notification = {
            sent: false,
            channel: null,
            buyer: null,
            agent: null,
            warning: null,
        };

        if (leadPhone) {
            try {
                const buyerResult = await sendWhatsApp(
                    leadPhone,
                    templates.viewingConfirmation(leadName, property, apptDate, apptTime, agentLabel),
                );
                const buyerMock = Boolean(buyerResult?.mock)
                    || (buyerResult?.sid && String(buyerResult.sid).startsWith('mock_'));
                notification.buyer = {
                    ok: !buyerMock,
                    sid: buyerResult?.sid || null,
                    mock: buyerMock,
                    error: buyerMock ? 'WhatsApp mock mode — message not delivered' : null,
                };
                if (!buyerMock) {
                    notification.sent = true;
                    notification.channel = 'whatsapp';
                } else {
                    notification.warning = 'Buyer WhatsApp ran in mock mode — message not delivered';
                }
            } catch (waErr) {
                notification.buyer = { ok: false, sid: null, mock: false, error: waErr.message };
                notification.warning = `Buyer WhatsApp failed: ${waErr.message}`;
                console.warn('[agency/inspections] buyer WhatsApp failed:', waErr.message);
            }
        } else {
            notification.warning = 'Inspection saved; no buyer phone — WhatsApp skipped';
        }

        const agentNotifyPhone = agent_phone || req.agency.phone || null;
        if (agentNotifyPhone) {
            try {
                const agentMsg = [
                    `📅 *New inspection booked*`,
                    ``,
                    `Buyer: ${leadName}${leadPhone ? ` (${leadPhone})` : ''}`,
                    `Property: ${property.title}`,
                    `📍 ${property.location}`,
                    `📅 ${apptDate} at ${apptTime}`,
                    ``,
                    `— Propabridge Agency Portal`,
                ].join('\n');
                const agentResult = await sendWhatsApp(agentNotifyPhone, agentMsg);
                const agentMock = Boolean(agentResult?.mock)
                    || (agentResult?.sid && String(agentResult.sid).startsWith('mock_'));
                notification.agent = {
                    ok: !agentMock,
                    sid: agentResult?.sid || null,
                    mock: agentMock,
                    error: agentMock ? 'WhatsApp mock mode — message not delivered' : null,
                };
                if (!agentMock && !notification.sent) {
                    notification.sent = true;
                    notification.channel = 'whatsapp';
                }
            } catch (waErr) {
                notification.agent = { ok: false, sid: null, mock: false, error: waErr.message };
                console.warn('[agency/inspections] agent WhatsApp failed:', waErr.message);
            }
        }

        // Partner CPA: auto-create pending reward if buyer phone has first-touch attribution.
        // Non-fatal — never blocks inspection booking. Separate from agency fulfillment pay.
        if (leadPhone && process.env.PARTNER_PORTAL_ENABLED !== 'false') {
            try {
                const { creditPartnerReward } = require('../services/partner-attribution');
                const credit = await creditPartnerReward({
                    phone: leadPhone,
                    eventType: 'inspection',
                    entityId: saved.id,
                    notes: 'Auto: inspection booked via agency portal',
                    autoCreate: true,
                });
                if (credit.created) {
                    notification.partner_reward = {
                        created: true,
                        reward_id: credit.reward?.id,
                        partner_code: credit.partner_code,
                    };
                }
            } catch (credErr) {
                console.warn('[agency/inspections] partner credit skipped:', credErr.message);
            }
        }

        res.status(201).json({
            ...saved,
            notification,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.patch('/inspections/:id', verifyAgencyToken, async (req, res) => {
    const allowed = ['status', 'date', 'time', 'agent_name', 'agent_phone', 'notes', 'scheduled_at'];
    const validStatus = ['pending', 'confirmed', 'completed', 'cancelled', 'no_show'];

    const sets = [];
    const values = [];
    let idx = 1;
    for (const key of allowed) {
        if (req.body[key] !== undefined) {
            if (key === 'status' && !validStatus.includes(req.body[key])) {
                return res.status(400).json({ error: `Invalid status: ${req.body[key]}` });
            }
            let val = req.body[key];
            if (key === 'scheduled_at') {
                if (val === null) {
                    /* keep null */
                } else {
                    const d = new Date(val);
                    if (Number.isNaN(d.getTime())) {
                        return res.status(400).json({ error: 'Invalid scheduled_at' });
                    }
                    val = d;
                }
            }
            sets.push(`${key} = $${idx++}`);
            values.push(val);
        }
    }
    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update' });
    sets.push(`updated_at = NOW()`);
    values.push(req.params.id, req.agency.agency_id);

    try {
        const { rows } = await pool.query(
            `UPDATE appointments SET ${sets.join(', ')}
             WHERE id::text = $${idx++} AND agency_id = $${idx}
             RETURNING *`,
            values
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Inspection not found' });

        // Outcome label (Track C): a buyer inspection that reached a terminal
        // attendance state is ground truth about whether the property was real
        // enough to visit. Weaker than a Looker job — nobody photographed
        // anything — hence the lower confidence. Best-effort, never blocks the PATCH.
        const appt = rows[0];
        const listingId = appt.listing_id || appt.property_id;
        if (listingId && (appt.status === 'completed' || appt.status === 'no_show')) {
            try {
                const outcomes = require('../services/verificationOutcomes');
                await outcomes.recordOutcome(pool, {
                    listingId,
                    label: appt.status === 'completed' ? 'inspection_attended' : 'inspection_no_show',
                    source: 'agency',
                    sourceRef: String(appt.id),
                    observedAt: appt.scheduled_at || appt.updated_at || null,
                    confidence: 0.6,
                    note: `Inspection marked ${appt.status} by the agency — no evidence attached.`,
                    recordedBy: 'agency.patch_inspection',
                });
            } catch (e) {
                console.warn('[agency] inspection outcome label not recorded (non-fatal):', e.message);
            }
        }

        res.json(appt);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Commissions
// ─────────────────────────────────────────────────────────────────────────────

router.get('/commissions', verifyAgencyToken, async (req, res) => {
    try {
        const { rows: items } = await pool.query(
            `SELECT id, property_id, property_title, buyer_name,
                    sale_price_ngn, commission_rate, commission_ngn,
                    status, closing_date, paid_at, payout_reference,
                    created_at
             FROM commissions
             WHERE agency_id = $1
             ORDER BY closing_date DESC NULLS LAST, created_at DESC
             LIMIT 500`,
            [req.agency.agency_id]
        );

        const { rows: summaryRows } = await pool.query(
            `SELECT
                COALESCE(SUM(CASE WHEN status = 'paid' THEN commission_ngn END),0) AS paid,
                COALESCE(SUM(CASE WHEN status = 'in_escrow' THEN commission_ngn END),0) AS in_escrow,
                COALESCE(SUM(CASE WHEN status = 'pending' THEN commission_ngn END),0) AS pending,
                COUNT(*) FILTER (WHERE status IN ('paid','in_escrow','pending')) AS closings
             FROM commissions WHERE agency_id = $1`,
            [req.agency.agency_id]
        );
        const s = summaryRows[0];

        res.json({
            items: items.map((c) => ({
                ...c,
                sale_price_ngn:  Number(c.sale_price_ngn),
                commission_rate: Number(c.commission_rate),
                commission_ngn:  Number(c.commission_ngn),
            })),
            summary: {
                total_paid_ngn:      Number(s.paid),
                total_in_escrow_ngn: Number(s.in_escrow),
                total_pending_ngn:   Number(s.pending),
                closings_count:      Number(s.closings),
            },
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Admin-only: onboarding + management
// ─────────────────────────────────────────────────────────────────────────────

router.post('/admin/agencies', verifyAdminRole, async (req, res) => {
    try {
        const { name, email, password, commission_rate, phone, address, invite, username } = req.body || {};
        if (!name) {
            return res.status(400).json({ error: 'name is required' });
        }
        // Name-only agencies are allowed ("unclaimed") — the owner is named on a
        // listing but not yet onboarded. Admin invites them later once an email is
        // available. Email is only required when actually onboarding/inviting.
        const hasEmail = email !== undefined && email !== null && String(email).trim() !== '';
        const rate = commission_rate != null ? Number(commission_rate) : 0.05;
        if (rate < 0 || rate > 1) {
            return res.status(400).json({ error: 'commission_rate must be between 0 and 1' });
        }

        // Username is optional at onboarding (agency typically sets it on
        // invite acceptance) but admins may pre-assign one.
        let usernameValue = null;
        if (username !== undefined && username !== null && String(username).trim() !== '') {
            const v = validateUsername(username);
            if (v.error) return res.status(400).json({ error: v.error });
            if (await usernameTaken(v.value)) {
                return res.status(409).json({ error: 'That username is already taken' });
            }
            usernameValue = v.value;
        }

        let passwordHash = null;
        let status = 'active';
        let inviteToken = null;
        let inviteExpires = null;

        if (!hasEmail) {
            // Name-only placeholder. Becomes invitable once an email is added.
            status = 'unclaimed';
        } else if (invite) {
            // Invite mode: generate a magic-link token, agency sets password later
            const crypto = require('crypto');
            inviteToken = crypto.randomBytes(24).toString('hex');
            inviteExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
            status = 'invited';
        } else {
            // Direct mode: admin sets a temp password
            if (!password) {
                return res.status(400).json({ error: 'password is required (or use invite=true)' });
            }
            if (password.length < 8) {
                return res.status(400).json({ error: 'Password must be ≥ 8 characters' });
            }
            passwordHash = await bcrypt.hash(password, 12);
        }

        const { rows } = await pool.query(
            `INSERT INTO agencies (name, email, password_hash, commission_rate, phone, address, onboarded_by, status, invite_token, invite_expires_at, username)
             VALUES ($1, ${hasEmail ? 'LOWER($2)' : '$2'}, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             RETURNING id, name, username, email, status, commission_rate, created_at`,
            [name, hasEmail ? email : null, passwordHash, rate, phone || null, address || null,
             req.headers['x-onboarded-by'] || 'admin', status, inviteToken, inviteExpires, usernameValue]
        );
        const a = rows[0];
        const resp = { ...a, commission_rate: Number(a.commission_rate) };
        if (inviteToken) resp.invite_token = inviteToken;
        res.status(201).json(resp);
    } catch (err) {
        if (err.code === '23505') {
            // Could be email or username collision; disambiguate on the constraint.
            if (/username/i.test(err.detail || err.constraint || '')) {
                return res.status(409).json({ error: 'That username is already taken' });
            }
            return res.status(409).json({ error: 'Agency with this email already exists' });
        }
        res.status(500).json({ error: err.message });
    }
});

// Agency accepts an invite: sets password and activates account
router.post('/accept-invite', async (req, res) => {
    const { token, password, username } = req.body || {};
    if (!token || !password) {
        return res.status(400).json({ error: 'token and password are required' });
    }
    if (password.length < 8) {
        return res.status(400).json({ error: 'Password must be ≥ 8 characters' });
    }

    // Username is the agency's identity going forward — captured here at
    // activation. Required so every active agency has one for routing/UI.
    const v = validateUsername(username);
    if (v.error) return res.status(400).json({ error: v.error });

    try {
        if (await usernameTaken(v.value)) {
            return res.status(409).json({ error: 'That username is already taken' });
        }

        const { rows } = await pool.query(
            `SELECT id, name, email, status FROM agencies
             WHERE invite_token = $1 AND invite_expires_at > NOW()`,
            [token]
        );
        if (rows.length === 0) {
            return res.status(401).json({ error: 'Invalid or expired invite token' });
        }
        const agency = rows[0];
        if (agency.status !== 'invited') {
            return res.status(400).json({ error: 'Agency account is already activated' });
        }

        const passwordHash = await bcrypt.hash(password, 12);
        const { rows: updated } = await pool.query(
            `UPDATE agencies SET password_hash = $1, username = $2, status = 'active',
                    invite_token = NULL, invite_expires_at = NULL, updated_at = NOW()
             WHERE id = $3
             RETURNING id, name, username, email, status, commission_rate`,
            [passwordHash, v.value, agency.id]
        );
        const a = updated[0];

        // Unified account: create/link buyer user + agency_members ownership
        let linkedUserId = null;
        try {
            const accountCapabilities = require('../services/account-capabilities');
            linkedUserId = await accountCapabilities.linkAgencyOnActivate(a.id, passwordHash);
        } catch (linkErr) {
            console.warn('[AcceptInvite] unified user link skipped:', linkErr.message);
        }

        // Auto-login: create a session
        const { token: sessionToken } = await createSession(a.id, req.headers['user-agent']);
        res.json({
            ok: true,
            token: sessionToken,
            linked_user_id: linkedUserId,
            agency: {
                id: a.id,
                name: a.name,
                username: a.username || null,
                email: a.email,
                commission_rate: Number(a.commission_rate),
            },
        });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'That username is already taken' });
        }
        console.error('[AcceptInvite]', err.message);
        res.status(500).json({ error: err.message });
    }
});

router.get('/admin/agencies', verifyAdminRole, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT a.id, a.name, a.username, a.email, a.phone, a.address, a.status, a.commission_rate,
                    a.created_at,
                    COALESCE(a.inner_circle, FALSE) AS inner_circle,
                    COALESCE(lc.listings_count, 0) AS listings_count,
                    COALESCE(cc.closings_count, 0) AS closings_count
             FROM agencies a
             LEFT JOIN (
                 SELECT agency_id, COUNT(*) AS listings_count
                 FROM properties
                 GROUP BY agency_id
             ) lc ON lc.agency_id = a.id
             LEFT JOIN (
                 SELECT agency_id, COUNT(*) AS closings_count
                 FROM commissions
                 WHERE status = 'paid'
                 GROUP BY agency_id
             ) cc ON cc.agency_id = a.id
             ORDER BY a.created_at DESC`
        );
        res.json({
            items: rows.map((a) => ({
                ...a,
                commission_rate: Number(a.commission_rate),
                listings_count:  Number(a.listings_count),
                closings_count:  Number(a.closings_count),
            })),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** Account-stage Agency upgrade requests (buyer asked to open Agency workspace). */
router.get('/admin/upgrade-requests', verifyAdminRole, async (req, res) => {
    try {
        const status = String(req.query.status || 'pending').toLowerCase();
        const { rows } = await pool.query(
            `SELECT r.id, r.user_id, r.stage, r.status, r.company_name, r.phone, r.email,
                    r.notes, r.created_at, r.reviewed_at, r.agency_id,
                    u.first_name, u.last_name
             FROM account_upgrade_requests r
             LEFT JOIN users u ON u.id = r.user_id
             WHERE r.stage = 'agency'
               AND ($1 = 'all' OR r.status = $1)
             ORDER BY r.created_at DESC
             LIMIT 100`,
            [status],
        );
        res.json({
            items: rows.map((r) => ({
                id: r.id,
                user_id: r.user_id,
                status: r.status,
                company_name: r.company_name,
                phone: r.phone,
                email: r.email,
                notes: r.notes,
                created_at: r.created_at,
                reviewed_at: r.reviewed_at,
                agency_id: r.agency_id,
                user_name: `${r.first_name || ''} ${r.last_name || ''}`.trim() || null,
            })),
        });
    } catch (err) {
        if (/account_upgrade_requests/i.test(err.message)) {
            return res.json({ items: [] });
        }
        res.status(500).json({ error: err.message });
    }
});

/**
 * Approve Agency upgrade request → create invited agency + link user as owner member (invited),
 * return invite token for ops to share.
 */
router.post('/admin/upgrade-requests/:id/approve', verifyAdminRole, async (req, res) => {
    try {
        const { rows: reqs } = await pool.query(
            `SELECT * FROM account_upgrade_requests WHERE id = $1 AND stage = 'agency'`,
            [req.params.id],
        );
        const upgrade = reqs[0];
        if (!upgrade) return res.status(404).json({ error: 'Upgrade request not found' });
        if (upgrade.status === 'approved' && upgrade.agency_id) {
            return res.json({
                already_approved: true,
                request_id: upgrade.id,
                agency_id: upgrade.agency_id,
            });
        }
        if (upgrade.status === 'rejected') {
            return res.status(400).json({ error: 'Request was rejected' });
        }

        const email = upgrade.email || (await pool.query(
            `SELECT email FROM users WHERE id = $1`,
            [upgrade.user_id],
        )).rows[0]?.email;
        if (!email) return res.status(400).json({ error: 'No email on request or user' });

        const crypto = require('crypto');
        const inviteToken = crypto.randomBytes(24).toString('hex');
        const inviteExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        const rate = req.body?.commission_rate != null ? Number(req.body.commission_rate) : 0.05;
        const name = upgrade.company_name || email.split('@')[0];

        // Reuse existing agency with same email if present
        let agencyId = null;
        const { rows: existingAg } = await pool.query(
            `SELECT id, status FROM agencies WHERE LOWER(email) = LOWER($1) LIMIT 1`,
            [email],
        );
        if (existingAg[0]) {
            agencyId = existingAg[0].id;
            await pool.query(
                `UPDATE agencies
                 SET status = CASE WHEN status = 'active' THEN status ELSE 'invited' END,
                     invite_token = COALESCE(invite_token, $1),
                     invite_expires_at = COALESCE(invite_expires_at, $2),
                     phone = COALESCE(phone, $3),
                     owner_user_id = COALESCE(owner_user_id, $4),
                     updated_at = NOW()
                 WHERE id = $5`,
                [inviteToken, inviteExpires, upgrade.phone, upgrade.user_id, agencyId],
            );
        } else {
            const { rows: created } = await pool.query(
                `INSERT INTO agencies
                    (name, email, password_hash, commission_rate, phone, onboarded_by, status,
                     invite_token, invite_expires_at, owner_user_id)
                 VALUES ($1, LOWER($2), NULL, $3, $4, $5, 'invited', $6, $7, $8)
                 RETURNING id`,
                [
                    name,
                    email,
                    rate,
                    upgrade.phone || null,
                    'account-upgrade',
                    inviteToken,
                    inviteExpires,
                    upgrade.user_id,
                ],
            );
            agencyId = created[0].id;
        }

        await pool.query(
            `INSERT INTO agency_members (user_id, agency_id, role, status)
             VALUES ($1, $2, 'owner', 'invited')
             ON CONFLICT (user_id, agency_id) DO UPDATE
               SET status = CASE
                 WHEN agency_members.status = 'active' THEN 'active'
                 ELSE 'invited'
               END,
               updated_at = NOW()`,
            [upgrade.user_id, agencyId],
        );

        await pool.query(
            `UPDATE account_upgrade_requests
             SET status = 'approved', agency_id = $1, reviewed_at = NOW(), updated_at = NOW()
             WHERE id = $2`,
            [agencyId, upgrade.id],
        );

        const { rows: tokRows } = await pool.query(
            `SELECT invite_token FROM agencies WHERE id = $1`,
            [agencyId],
        );
        const token = tokRows[0]?.invite_token || inviteToken;

        res.json({
            ok: true,
            request_id: upgrade.id,
            agency_id: agencyId,
            invite_token: token,
            message: 'Agency invite created. Share the accept-invite link with the agency.',
        });
    } catch (err) {
        console.error('[UpgradeRequest Approve]', err.message);
        res.status(500).json({ error: err.message });
    }
});

router.post('/admin/upgrade-requests/:id/reject', verifyAdminRole, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `UPDATE account_upgrade_requests
             SET status = 'rejected', reviewed_at = NOW(), updated_at = NOW(),
                 notes = CASE
                   WHEN $2::text IS NULL OR $2 = '' THEN notes
                   ELSE COALESCE(notes || E'\n', '') || 'Rejected: ' || $2
                 END
             WHERE id = $1 AND stage = 'agency'
             RETURNING id, status`,
            [req.params.id, req.body?.reason || ''],
        );
        if (!rows[0]) return res.status(404).json({ error: 'Upgrade request not found' });
        res.json({ ok: true, request: rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /admin/leads/:id/assign-agency
 * Body: { agency_id: string }
 * Stamps agency_id on the lead row. WhatsApp notification is sent by the ADK layer.
 */
router.post('/admin/leads/:id/assign-agency', verifyAdminRole, async (req, res) => {
    const { agency_id } = req.body || {};
    if (!agency_id) {
        return res.status(400).json({ error: 'agency_id is required' });
    }
    try {
        // Verify the agency exists
        const { rows: agencyRows } = await pool.query(
            `SELECT id, name, phone FROM agencies WHERE id::text = $1 LIMIT 1`,
            [agency_id]
        );
        if (agencyRows.length === 0) {
            return res.status(404).json({ error: 'Agency not found' });
        }
        // Verify the lead exists
        const { rows: leadRows } = await pool.query(
            `SELECT id FROM leads WHERE id::text = $1 LIMIT 1`,
            [req.params.id]
        );
        if (leadRows.length === 0) {
            return res.status(404).json({ error: 'Lead not found' });
        }
        // Assign
        await pool.query(
            `UPDATE leads SET agency_id = $1, updated_at = NOW() WHERE id::text = $2`,
            [agency_id, req.params.id]
        );
        res.json({
            success: true,
            lead_id: req.params.id,
            agency_id,
            agency_name: agencyRows[0].name,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


router.patch('/admin/agencies/:id', verifyAdminRole, async (req, res) => {
    const allowed = ['name', 'status', 'commission_rate', 'notes', 'phone', 'address', 'email', 'inner_circle'];
    const sets = [];
    const values = [];
    let idx = 1;
    for (const key of allowed) {
        if (req.body[key] !== undefined) {
            if (key === 'status' && !['active', 'paused', 'suspended', 'invited', 'unclaimed'].includes(req.body[key])) {
                return res.status(400).json({ error: `Invalid status: ${req.body[key]}` });
            }
            if (key === 'inner_circle') {
                sets.push(`inner_circle = $${idx++}`);
                values.push(Boolean(req.body[key]));
                continue;
            }
            if (key === 'commission_rate') {
                const rate = Number(req.body[key]);
                if (Number.isNaN(rate) || rate < 0 || rate > 1) {
                    return res.status(400).json({ error: 'commission_rate must be between 0 and 1' });
                }
            }
            if (key === 'email') {
                const e = String(req.body[key] || '').trim();
                sets.push(`email = ${e ? `LOWER($${idx++})` : `$${idx++}`}`);
                values.push(e || null);
                continue;
            }
            sets.push(`${key} = $${idx++}`);
            values.push(req.body[key]);
        }
    }
    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update' });
    sets.push(`updated_at = NOW()`);
    values.push(req.params.id);

    try {
        const { rows } = await pool.query(
            `UPDATE agencies SET ${sets.join(', ')} WHERE id::text = $${idx} RETURNING *`,
            values
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Agency not found' });
        const a = rows[0];
        delete a.password_hash;
        res.json({ ...a, commission_rate: Number(a.commission_rate) });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'Another agency already uses this email' });
        }
        res.status(500).json({ error: err.message });
    }
});

router.delete('/admin/agencies/:id', verifyAdminRole, async (req, res) => {
    try {
        const { rowCount } = await pool.query(
            `DELETE FROM agencies WHERE id::text = $1`,
            [req.params.id]
        );
        if (rowCount === 0) return res.status(404).json({ error: 'Agency not found' });
        res.json({ ok: true });
    } catch (err) {
        // Foreign key constraints might block deletion if they have active properties, leads, etc.
        // PostgreSQL throws 23503 for foreign_key_violation
        if (err.code === '23503') {
            return res.status(409).json({ error: 'Cannot delete agency because they have associated properties or leads.' });
        }
        res.status(500).json({ error: err.message });
    }
});

router.post('/admin/agencies/:id/reset-password', verifyAdminRole, async (req, res) => {
    try {
        const { password } = req.body || {};
        if (!password || password.length < 8) {
            return res.status(400).json({ error: 'Password must be at least 8 characters' });
        }
        
        const bcrypt = require('bcryptjs');
        const passwordHash = await bcrypt.hash(password, 12);
        
        const { rowCount } = await pool.query(
            `UPDATE agencies SET password_hash = $1 WHERE id::text = $2`,
            [passwordHash, req.params.id]
        );
        
        if (rowCount === 0) return res.status(404).json({ error: 'Agency not found' });
        
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /agency/admin/agencies/:id/invite — turn an unclaimed (name-only) agency
// into an invited one: capture email + optional details and mint a magic link.
router.post('/admin/agencies/:id/invite', verifyAdminRole, async (req, res) => {
    const { email, phone, address, commission_rate } = req.body || {};
    const cleanEmail = String(email || '').trim();
    if (!cleanEmail) return res.status(400).json({ error: 'email is required to send an invite' });

    try {
        const { rows: existing } = await pool.query(
            `SELECT id, status FROM agencies WHERE id::text = $1`,
            [req.params.id]
        );
        if (existing.length === 0) return res.status(404).json({ error: 'Agency not found' });
        if (existing[0].status === 'active') {
            return res.status(400).json({ error: 'Agency is already active' });
        }

        const crypto = require('crypto');
        const inviteToken = crypto.randomBytes(24).toString('hex');
        const inviteExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

        const sets = ['email = LOWER($1)', `status = 'invited'`, 'invite_token = $2', 'invite_expires_at = $3', 'updated_at = NOW()'];
        const values = [cleanEmail, inviteToken, inviteExpires];
        let idx = 4;
        if (phone !== undefined) { sets.push(`phone = $${idx++}`); values.push(phone || null); }
        if (address !== undefined) { sets.push(`address = $${idx++}`); values.push(address || null); }
        if (commission_rate !== undefined) {
            const rate = Number(commission_rate);
            if (Number.isNaN(rate) || rate < 0 || rate > 1) {
                return res.status(400).json({ error: 'commission_rate must be between 0 and 1' });
            }
            sets.push(`commission_rate = $${idx++}`); values.push(rate);
        }
        values.push(req.params.id);

        const { rows } = await pool.query(
            `UPDATE agencies SET ${sets.join(', ')} WHERE id::text = $${idx}
             RETURNING id, name, username, email, status, commission_rate, created_at`,
            values
        );
        const a = rows[0];
        res.json({ ...a, commission_rate: Number(a.commission_rate), invite_token: inviteToken });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'Another agency already uses this email' });
        }
        res.status(500).json({ error: err.message });
    }
});

router.post('/admin/commissions', verifyAdminRole, async (req, res) => {
    try {
        const {
            agency_id, lead_id, property_id, property_title, buyer_name,
            sale_price_ngn, commission_rate, status = 'pending',
            closing_date, notes,
        } = req.body || {};
        if (!agency_id || sale_price_ngn == null || commission_rate == null) {
            return res.status(400).json({
                error: 'agency_id, sale_price_ngn and commission_rate are required',
            });
        }
        const sale = Number(sale_price_ngn);
        const rate = Number(commission_rate);
        const commission = Math.round(sale * rate);

        const { rows } = await pool.query(
            `INSERT INTO commissions (
                agency_id, lead_id, property_id, property_title, buyer_name,
                sale_price_ngn, commission_rate, commission_ngn, status,
                closing_date, notes
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             RETURNING *`,
            [
                agency_id, lead_id || null, property_id || null,
                property_title || null, buyer_name || null,
                sale, rate, commission, status,
                closing_date || null, notes || null,
            ]
        );
        const c = rows[0];
        res.status(201).json({
            ...c,
            sale_price_ngn:  Number(c.sale_price_ngn),
            commission_rate: Number(c.commission_rate),
            commission_ngn:  Number(c.commission_ngn),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.patch('/admin/commissions/:id', verifyAdminRole, async (req, res) => {
    const allowed = ['status', 'closing_date', 'paid_at', 'payout_reference', 'notes'];
    const sets = [];
    const values = [];
    let idx = 1;
    for (const key of allowed) {
        if (req.body[key] !== undefined) {
            sets.push(`${key} = $${idx++}`);
            values.push(req.body[key]);
        }
    }
    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update' });
    sets.push(`updated_at = NOW()`);
    values.push(req.params.id);

    try {
        const { rows } = await pool.query(
            `UPDATE commissions SET ${sets.join(', ')} WHERE id::text = $${idx} RETURNING *`,
            values
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Commission not found' });
        const c = rows[0];
        res.json({
            ...c,
            sale_price_ngn:  Number(c.sale_price_ngn),
            commission_rate: Number(c.commission_rate),
            commission_ngn:  Number(c.commission_ngn),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/ai/generate-listing', verifyAgencyToken, async (req, res) => {
    try {
        const { propertyData, lat, lng } = req.body;
        if (!propertyData) {
            return res.status(400).json({ error: 'Property data is required' });
        }

        const mapsService = require('../services/maps');
        const gemini = require('../services/gemini');
        
        let locationIntelligence = null;
        let addressFallback = propertyData.neighborhood ? `${propertyData.neighborhood}, ${propertyData.city || 'Abuja'}, Nigeria` : null;
        locationIntelligence = await mapsService.getLocationIntelligence(lat, lng, addressFallback);

        const description = await gemini.generateListingDescription({ propertyData, locationIntelligence });
        res.json({ description, locationIntelligence });
    } catch (err) {
        // Log the technical detail for the team; show the agency a plain message.
        console.error(`[Agency Generate Listing Error] model=${gemini.ACTIVE_MODEL}`, err);
        if (gemini.isModelUnavailableError(err)) {
            return res.status(502).json({
                error: "We couldn't write the description automatically right now. Please type a short description of the property yourself and continue — your listing will submit as normal.",
                code: 'AI_MODEL_UNAVAILABLE',
            });
        }
        res.status(500).json({
            error: "We couldn't write the description automatically right now. Please type a short description yourself and continue — your listing will submit as normal.",
            code: 'AI_DESCRIPTION_FAILED',
        });
    }
});

module.exports = router;
