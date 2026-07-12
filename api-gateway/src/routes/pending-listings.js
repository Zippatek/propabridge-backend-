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
    } = b;

    if (!submitter_phone) {
        return res.status(400).json({ error: 'submitter_phone is required' });
    }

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
                bedrooms ? parseInt(bedrooms) : null,
                bathrooms ? parseInt(bathrooms) : null,
                price ? parseInt(String(price).replace(/\D/g, '')) : null,
                title_type || null,
                description || null,
                JSON.stringify(Array.isArray(photos) ? photos : []),
                JSON.stringify(raw_session || {}),
            ]
        );
        res.status(201).json({ success: true, data: rows[0] });
    } catch (err) {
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
        res.json({ success: true, data: rows, total: count });
    } catch (err) {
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
    const { status, review_note, reviewed_by } = req.body || {};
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

        if (status === 'approved' && pending) {
            try {
                const title = `${pending.bedrooms ? pending.bedrooms + ' Bed ' : ''}${pending.property_type || 'Property'} for ${pending.intent === 'sell' ? 'Sale' : 'Rent'}`;
                const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Date.now().toString(36);
                const coverImage = Array.isArray(pending.photos) && pending.photos.length > 0 ? pending.photos[0] : null;
                
                await pool.query(
                    `INSERT INTO properties (
                        title, slug, description, price, property_type, intent, listing_type,
                        bedrooms, bathrooms, location, address, city, neighborhood,
                        status, verification_status, cover_image_url,
                        title_type, created_at, updated_at
                    ) VALUES (
                        $1, $2, $3, $4, $5, $6, $7,
                        $8, $9, $10, $11, $12, $13,
                        'published', 'verified', $14,
                        $15, NOW(), NOW()
                    ) ON CONFLICT DO NOTHING`,
                    [
                        title, 
                        slug, 
                        pending.description || '', 
                        pending.price || 0, 
                        pending.property_type || 'other', 
                        pending.intent || 'sell', 
                        pending.intent === 'rent' ? 'rent' : 'sale',
                        pending.bedrooms || null, 
                        pending.bathrooms || null, 
                        pending.location || '', 
                        pending.location || '', 
                        'Abuja', 
                        pending.location || '',
                        coverImage, 
                        pending.title_type || ''
                    ]
                );
            } catch (insertErr) {
                console.error('[pending-listings] Error auto-creating property:', insertErr.message);
                // We don't fail the request, just log it, or you might prefer to fail it:
                // return res.status(500).json({ error: 'Failed to create live property: ' + insertErr.message });
            }
        }

        res.json({ success: true, data: pending });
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

module.exports = router;
