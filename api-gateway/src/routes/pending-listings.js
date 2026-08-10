/**
 * /pending-listings — Admin API for WhatsApp listing intake submissions.
 *
 * POST   /pending-listings           — create (called by ADK tool)
 * GET    /pending-listings           — list (admin dashboard)
 * GET    /pending-listings/:id       — single detail
 * PATCH  /pending-listings/:id       — approve / reject
 * DELETE /pending-listings/:id       — hard delete (admin only)
 */

const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');
const { normalizePropertyType } = require('../utils/normalizePropertyType');
const {
    normalizePricingUnit,
    buildListingPriceLabel,
    syncPricingDetails,
} = require('../utils/listingPricing');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';
const ADK_SECRET  = process.env.ADK_INTERNAL_SECRET  || process.env.CRON_SECRET || 'propa_cron_secret_v1';

function requireAdmin(req, res, next) {
    if (req.headers['x-admin-token'] === ADMIN_TOKEN) return next();
    res.status(401).json({ error: 'Unauthorized' });
}

function requireAdkOrAdmin(req, res, next) {
    const tok = req.headers['x-admin-token'] || req.headers['x-adk-secret'];
    if (tok === ADMIN_TOKEN || tok === ADK_SECRET) return next();
    res.status(401).json({ error: 'Unauthorized' });
}

// ── CREATE (ADK internal) ─────────────────────────────────────────────────────
router.post('/', requireAdkOrAdmin, async (req, res) => {
    const b = req.body || {};
    const {
        submitter_phone, submitter_name,
        property_type, intent, location,
        bedrooms, bathrooms, price, title_type,
        description, photos, raw_session,
        construction_status, pricing_unit, price_label,
    } = b;

    if (!submitter_phone) {
        return res.status(400).json({ error: 'submitter_phone is required' });
    }

    const priceNum = price ? parseInt(String(price).replace(/\D/g, ''), 10) : null;
    const unit = pricing_unit != null && pricing_unit !== ''
        ? normalizePricingUnit(pricing_unit)
        : null;
    const listingTypeHint = intent === 'rent_out' ? 'rent' : 'sale';
    const label = price_label
        || (priceNum && unit ? buildListingPriceLabel(priceNum, unit, listingTypeHint) : null);
    const details = {
        ...(b.details && typeof b.details === 'object' ? b.details : {}),
        ...(unit ? { pricing_unit: unit } : {}),
        ...(label ? { price_label: label } : {}),
        ...(submitter_name ? { submitter_name } : {}),
        ...(b.submitter_type ? { submitter_type: b.submitter_type } : {}),
    };

    try {
        const { rows } = await pool.query(
            `INSERT INTO pending_listings
               (submitter_phone, submitter_name, property_type, intent, location,
                bedrooms, bathrooms, price, title_type, description, photos, raw_session,
                construction_status, pricing_unit, details)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14,$15::jsonb)
             RETURNING *`,
            [
                submitter_phone,
                submitter_name || null,
                property_type || null,
                intent || null,
                location || null,
                bedrooms ? parseInt(bedrooms, 10) : null,
                bathrooms ? parseInt(bathrooms, 10) : null,
                Number.isFinite(priceNum) ? priceNum : null,
                title_type || null,
                description || null,
                JSON.stringify(Array.isArray(photos) ? photos : []),
                JSON.stringify(raw_session || {}),
                construction_status || null,
                unit,
                JSON.stringify(details),
            ]
        );
        res.status(201).json({ success: true, data: rows[0] });
    } catch (err) {
        // Backward-compatible fallback if migration 058 has not run yet.
        if (err.code === '42703') {
            try {
                const { rows } = await pool.query(
                    `INSERT INTO pending_listings
                       (submitter_phone, submitter_name, property_type, intent, location,
                        bedrooms, bathrooms, price, title_type, description, photos, raw_session)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb)
                     RETURNING *`,
                    [
                        submitter_phone,
                        submitter_name || null,
                        property_type || null,
                        intent || null,
                        location || null,
                        bedrooms ? parseInt(bedrooms, 10) : null,
                        bathrooms ? parseInt(bathrooms, 10) : null,
                        Number.isFinite(priceNum) ? priceNum : null,
                        title_type || null,
                        description || null,
                        JSON.stringify(Array.isArray(photos) ? photos : []),
                        JSON.stringify({
                            ...(raw_session || {}),
                            construction_status: construction_status || null,
                            pricing_unit: unit,
                            price_label: label,
                        }),
                    ]
                );
                return res.status(201).json({ success: true, data: rows[0], migration_pending: true });
            } catch (fallbackErr) {
                console.error('[pending-listings POST fallback]', fallbackErr.message);
                return res.status(500).json({ error: fallbackErr.message });
            }
        }
        console.error('[pending-listings POST]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── LIST (admin) ──────────────────────────────────────────────────────────────
router.get('/', requireAdmin, async (req, res) => {
    const { status = 'pending', limit = 50, offset = 0 } = req.query;
    try {
        const { rows } = await pool.query(
            `SELECT * FROM pending_listings
             WHERE ($1::text = 'all' OR status = $1)
             ORDER BY created_at DESC
             LIMIT $2 OFFSET $3`,
            [status, parseInt(limit), parseInt(offset)]
        );
        const { rows: [{ count }] } = await pool.query(
            `SELECT COUNT(*)::int AS count FROM pending_listings
             WHERE ($1::text = 'all' OR status = $1)`,
            [status]
        );

        // Enrich with last outreach + reply cues (best-effort; never blocks list)
        let data = rows;
        try {
            const outreach = require('../services/intakeOutreach');
            const byId = await outreach.summarizeOutreachForPending(rows);
            data = rows.map((row) => {
                const summary = byId.get(String(row.id));
                return summary ? { ...row, outreach: summary } : { ...row, outreach: null };
            });
        } catch (enrichErr) {
            console.warn('[pending-listings] outreach enrich skipped:', enrichErr.message);
        }

        // Enrich with L2 capture progress (property-linked via enqueued_listing_id).
        // Capture shots live on authenticated_captures — not pending_listings.photos.
        try {
            const captures = require('../services/authenticatedCaptures');
            const listingIds = data
                .map((row) => row.enqueued_listing_id)
                .filter(Boolean)
                .map(String);
            const byListing = await captures.summarizeCapturesForListingIds(listingIds);
            data = data.map((row) => {
                const lid = row.enqueued_listing_id ? String(row.enqueued_listing_id) : null;
                const capture = lid ? byListing.get(lid) || null : null;
                return { ...row, capture };
            });
        } catch (capErr) {
            console.warn('[pending-listings] capture enrich skipped:', capErr.message);
            data = data.map((row) => ({ ...row, capture: row.capture || null }));
        }

        res.json({ success: true, data, total: count });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── FETCH TWILIO MEDIA (Base64) ────────────────────────────────────────────────
router.get('/media/twilio', requireAdmin, async (req, res) => {
    const mediaUrl = req.query.url;
    if (!mediaUrl || !mediaUrl.startsWith('https://api.twilio.com/')) {
        return res.status(400).json({ error: 'Valid Twilio Media URL required' });
    }
    try {
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const token = process.env.TWILIO_AUTH_TOKEN;
        if (!sid || !token) throw new Error('Twilio credentials not configured');
        
        const auth = Buffer.from(`${sid}:${token}`).toString('base64');
        const response = await fetch(mediaUrl, {
            headers: { 'Authorization': `Basic ${auth}` }
        });
        
        if (!response.ok) {
            return res.status(response.status).json({ error: 'Failed to fetch media from Twilio' });
        }
        
        const arrayBuffer = await response.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        const contentType = response.headers.get('content-type') || 'image/jpeg';
        
        res.json({
            success: true,
            contentType,
            data: `data:${contentType};base64,${buffer.toString('base64')}`
        });
    } catch (err) {
        console.error('[twilio-media]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── DETAIL ────────────────────────────────────────────────────────────────────
router.get('/:id', requireAdmin, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT * FROM pending_listings WHERE id = $1`,
            [req.params.id]
        );
        if (!rows.length) return res.status(404).json({ error: 'Not found' });
        res.json({ success: true, data: rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── APPROVE / REJECT ──────────────────────────────────────────────────────────
router.patch('/:id', requireAdmin, async (req, res) => {
    // create_property: false when Verification OS intake-bridge owns listing creation
    // (avoids duplicate published+verified rows alongside VOS enqueue).
    const { status, review_note, reviewed_by, create_property = true } = req.body || {};
    if (!['approved', 'rejected'].includes(status)) {
        return res.status(400).json({ error: 'status must be approved or rejected' });
    }
    try {
        const { rows } = await pool.query(
            `UPDATE pending_listings
             SET status = $1, review_note = $2, reviewed_by = $3,
                 reviewed_at = NOW(), updated_at = NOW()
             WHERE id = $4
             RETURNING *`,
            [status, review_note || null, reviewed_by || 'admin', req.params.id]
        );
        if (!rows.length) return res.status(404).json({ error: 'Not found' });
        const pending = rows[0];

        let createdPropertyId = null;
        if (status === 'approved' && pending && create_property !== false) {
            try {
                const title = `${pending.bedrooms ? pending.bedrooms + ' Bed ' : ''}${pending.property_type || 'Property'} for ${pending.intent === 'sell' ? 'Sale' : 'Rent'}`;
                const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Date.now().toString(36);
                const ops = require('../services/intakeSellerOps');
                const normalizedPhotos = await ops.normalizeIntakePhotos(pending.photos);
                const coverImage = normalizedPhotos[0] || null;

                let titleTypeStr = (pending.title_type || '').toLowerCase();
                let normalizedTitle = null;
                if (titleTypeStr.includes('c_of_o') || titleTypeStr.includes('certificate')) normalizedTitle = 'c_of_o';
                else if (titleTypeStr.includes('allocation')) normalizedTitle = 'allocation_letter';
                else if (titleTypeStr.includes('deed')) normalizedTitle = 'deed_of_assignment';
                else if (titleTypeStr.includes('governors') || titleTypeStr.includes('consent')) normalizedTitle = 'governors_consent';
                else if (titleTypeStr.includes('customary')) normalizedTitle = 'customary';
                else if (titleTypeStr.includes('r_of_o') || titleTypeStr.includes('right of')) normalizedTitle = 'r_of_o';
                
                // Normalize Propa/WhatsApp raw answers (e.g. terrace) to CHECK-safe slugs.
                const normalizedPropertyType = normalizePropertyType(pending.property_type);

                const listingType = (pending.intent === 'rent' || pending.intent === 'rent_out')
                    ? 'rent'
                    : 'sale';
                const constructionStatus = pending.construction_status
                    || (pending.details && pending.details.construction_status)
                    || null;
                const pricingUnit = pending.pricing_unit
                    || (pending.details && pending.details.pricing_unit)
                    || null;

                // Trust Fabric: enter verification queue — never skip to live+verified on intake approve.
                const { rows: propRows } = await pool.query(
                    `INSERT INTO properties (
                        title, slug, description, price, property_type, intent, listing_type,
                        bedrooms, bathrooms, location, address, city, neighborhood,
                        status, verification_status, cover_image_url,
                        title_type, construction_status, created_at, updated_at
                    ) VALUES (
                        $1, $2, $3, $4, $5, $6, $7,
                        $8, $9, $10, $11, $12, $13,
                        'pending', 'submitted', $14,
                        $15, $16, NOW(), NOW()
                    ) ON CONFLICT DO NOTHING RETURNING id`,
                    [
                        title,
                        slug,
                        pending.description || '',
                        (pending.price || 0).toString(),
                        normalizedPropertyType,
                        pending.intent || 'sell',
                        listingType,
                        pending.bedrooms ? pending.bedrooms.toString() : null,
                        pending.bathrooms ? pending.bathrooms.toString() : null,
                        pending.location || '',
                        pending.location || '',
                        'Abuja',
                        pending.location || '',
                        coverImage,
                        normalizedTitle,
                        constructionStatus,
                    ]
                );

                if (propRows.length > 0) {
                    createdPropertyId = propRows[0].id;
                    await syncPricingDetails(pool, createdPropertyId, {
                        price: pending.price,
                        pricing_unit: pricingUnit || 'total',
                        price_label: pending.details && pending.details.price_label,
                        listing_type: listingType,
                    });
                    await pool.query(
                        `UPDATE pending_listings
                         SET enqueued_listing_id = $2, updated_at = NOW()
                         WHERE id::text = $1 AND enqueued_listing_id IS NULL`,
                        [String(pending.id), String(createdPropertyId)],
                    );
                    for (let i = 0; i < normalizedPhotos.length; i++) {
                        try {
                            await pool.query(
                                `INSERT INTO property_media (property_id, url, position, type, created_at)
                                 VALUES ($1, $2, $3, 'image', NOW())`,
                                [createdPropertyId, normalizedPhotos[i], i]
                            );
                        } catch (mediaErr) {
                            console.error('[pending-listings] property_media insert failed:', mediaErr.message);
                        }
                    }
                    // Agency promote / link when phone volume or agency submitter type warrants it
                    try {
                        await ops.maybePromoteAgency(
                            { ...pending, enqueued_listing_id: String(createdPropertyId) },
                            req.body?.publicBaseUrl,
                        );
                    } catch (agencyErr) {
                        console.warn('[pending-listings] agency promote failed:', agencyErr.message);
                    }
                }
            } catch (insertErr) {
                console.error('[pending-listings] Error auto-creating property:', insertErr);
                // Return immediately so the admin UI shows an error!
                return res.status(500).json({ error: 'Failed to create live property. ' + insertErr.message });
            }
        }

        res.json({ success: true, data: pending, created_property_id: createdPropertyId });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── DELETE ────────────────────────────────────────────────────────────────────
router.delete('/:id', requireAdmin, async (req, res) => {
    try {
        const { rowCount } = await pool.query(
            `DELETE FROM pending_listings WHERE id = $1`,
            [req.params.id]
        );
        if (!rowCount) return res.status(404).json({ error: 'Not found' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Soft-enqueue into verification queue without approving.
 * Also mounted at /admin/pending-listings/:id/enqueue-verification
 */
async function enqueueVerificationHandler(req, res) {
    try {
        const ops = require('../services/intakeSellerOps');
        const pending = await pool.query(`SELECT * FROM pending_listings WHERE id::text = $1`, [
            req.params.id,
        ]);
        if (!pending.rows[0]) return res.status(404).json({ error: 'Not found' });
        const { listingId, reused } = await ops.enqueuePendingForCapture(pending.rows[0]);
        // Optional agency promote when volume warrants it
        let agency = null;
        try {
            agency = await ops.maybePromoteAgency(
                { ...pending.rows[0], enqueued_listing_id: listingId },
                req.body?.publicBaseUrl,
            );
        } catch (e) {
            agency = { error: e.message };
        }
        res.json({ success: true, listing_id: listingId, id: listingId, reused, agency });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
}

router.post('/:id/enqueue-verification', requireAdmin, enqueueVerificationHandler);

module.exports = router;
module.exports.enqueueVerificationHandler = enqueueVerificationHandler;
