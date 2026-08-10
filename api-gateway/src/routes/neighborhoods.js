const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');
const { rowToNeighborhood } = require('../services/neighborhoodDto');
const { normalizeName, slugify, upsertPending } = require('../services/neighborhoodCatalog');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

const verifyAdmin = (req, res, next) => {
    const t = req.headers['x-admin-token'];
    if (!t || t !== ADMIN_TOKEN) {
        return res.status(403).json({ success: false, message: 'Admin token required' });
    }
    next();
};

function isAdminRequest(req) {
    const t = req.headers['x-admin-token'];
    return Boolean(t && t === ADMIN_TOKEN);
}

async function adminStatusCounts() {
    const { rows } = await pool.query(
        `SELECT COALESCE(NULLIF(TRIM(status), ''), 'verified') AS status,
                COUNT(*)::int AS count
         FROM neighborhoods
         GROUP BY 1`,
    );
    const counts = { verified: 0, pending: 0, rejected: 0 };
    for (const row of rows) {
        if (Object.prototype.hasOwnProperty.call(counts, row.status)) {
            counts[row.status] = row.count;
        }
    }
    return counts;
}

// GET /neighborhoods
router.get('/', async (req, res) => {
    try {
        const { city, minSafetyScore } = req.query;
        const limit = Math.min(parseInt(req.query.limit, 10) || 1000, 5000);
        const where = [];
        const vals = [];
        let i = 1;

        const isAdmin = isAdminRequest(req);
        const statusParam = req.query.status;
        if (isAdmin && statusParam === 'all') {
            // no status filter
        } else if (isAdmin && statusParam && ['verified', 'pending', 'rejected'].includes(statusParam)) {
            where.push(`status = $${i++}`);
            vals.push(statusParam);
        } else {
            where.push(`status = $${i++}`);
            vals.push('verified');
        }

        if (city) { where.push(`city ILIKE $${i++}`); vals.push(`%${city}%`); }
        if (minSafetyScore) { where.push(`safety_score >= $${i++}`); vals.push(parseFloat(minSafetyScore)); }
        vals.push(limit);
        const { rows } = await pool.query(
            `SELECT * FROM neighborhoods ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY name ASC LIMIT $${i}`,
            vals
        );
        const neighborhoods = await Promise.all(rows.map(rowToNeighborhood));
        const payload = { success: true, neighborhoods, total: neighborhoods.length };
        if (isAdmin) {
            payload.counts = await adminStatusCounts();
        }
        res.json(payload);
    } catch (err) {
        console.error('GET /neighborhoods error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// GET /neighborhoods/status-counts — admin status totals (must be before /:id)
router.get('/status-counts', verifyAdmin, async (req, res) => {
    try {
        const counts = await adminStatusCounts();
        res.json({ success: true, counts });
    } catch (err) {
        console.error('GET /neighborhoods/status-counts error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// GET /neighborhoods/:id/listings — properties in this neighborhood
router.get('/:id/listings', async (req, res) => {
    try {
        const { id } = req.params;
        const { getProperties } = require('../services/db');
        const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
        const isUuid = /^[0-9a-f-]{36}$/i.test(id);
        const { rows } = await pool.query(
            isUuid
                ? `SELECT name, slug FROM neighborhoods WHERE id = $1 LIMIT 1`
                : `SELECT name, slug FROM neighborhoods WHERE slug = $1 OR LOWER(REPLACE(name, ' ', '-')) = LOWER($1) LIMIT 1`,
            [id],
        );
        if (!rows.length) return res.status(404).json({ success: false, error: 'Neighborhood not found' });
        const listings = await getProperties({
            neighbourhood: rows[0].name,
            neighborhood_slug: rows[0].slug || id,
            limit,
        });
        res.json({ success: true, count: listings.length, data: listings });
    } catch (err) {
        console.error('GET /neighborhoods/:id/listings error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// GET /neighborhoods/:id (UUID or slug)
router.get('/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const isUuid = /^[0-9a-f-]{36}$/i.test(id);
        const { rows } = await pool.query(
            isUuid
                ? `SELECT * FROM neighborhoods WHERE id = $1 LIMIT 1`
                : `SELECT * FROM neighborhoods WHERE slug = $1 OR LOWER(REPLACE(name, ' ', '-')) = LOWER($1) LIMIT 1`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ success: false, error: 'Neighborhood not found' });
        if (!isAdminRequest(req) && rows[0].status !== 'verified') {
            return res.status(404).json({ success: false, error: 'Neighborhood not found' });
        }
        res.json({ success: true, data: await rowToNeighborhood(rows[0]) });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /neighborhoods — admin (instant verified)
router.post('/', verifyAdmin, async (req, res) => {
    try {
        const {
            slug, name, city, center, safety_score, amenities,
            average_price, listing_count, population, demographics, reviews,
            cover_image, description,
        } = req.body || {};
        if (!name || !city) return res.status(400).json({ success: false, error: 'name and city required' });
        const finalSlug = slug || slugify(name, city);
        const norm = normalizeName(name);
        const { rows } = await pool.query(
            `INSERT INTO neighborhoods (
                slug, name, city, normalized_name, center, safety_score, amenities,
                average_price, listing_count, population, demographics, reviews,
                cover_image, description, status, source, verified_at, verified_by,
                created_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'verified','admin',NOW(),$15,NOW(),NOW())
             RETURNING *`,
            [
                finalSlug, name, city, norm, center, safety_score, amenities,
                average_price, listing_count, population, demographics, reviews,
                cover_image, description,
                req.headers['x-admin-user'] || 'admin',
            ]
        );
        res.status(201).json({ success: true, data: await rowToNeighborhood(rows[0]) });
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ success: false, error: 'Slug already exists' });
        res.status(500).json({ success: false, error: err.message });
    }
});

// PATCH /neighborhoods/:id/verify — admin approve/reject pending proposals
router.patch('/:id/verify', verifyAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
        const { id } = req.params;
        const { decision, rejection_reason: rejectionReason } = req.body || {};
        if (!['verified', 'rejected'].includes(decision)) {
            return res.status(400).json({ success: false, error: 'decision must be verified or rejected' });
        }

        await client.query('BEGIN');

        const { rows: existing } = await client.query(
            `SELECT * FROM neighborhoods WHERE id::text = $1 OR slug = $1 LIMIT 1`,
            [id]
        );
        if (!existing.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, error: 'Not found' });
        }

        const verifiedBy = req.headers['x-admin-user'] || 'admin';
        const neighborhoodId = existing[0].id;
        let row;
        if (decision === 'verified') {
            const n = existing[0];
            const norm = n.normalized_name || normalizeName(n.name);
            const { rows } = await client.query(
                `UPDATE neighborhoods
                 SET status = 'verified',
                     source = 'admin',
                     normalized_name = $1,
                     verified_at = NOW(),
                     verified_by = $2,
                     rejection_reason = NULL,
                     updated_at = NOW()
                 WHERE id = $3
                 RETURNING *`,
                [norm, verifiedBy, n.id]
            );
            row = rows[0];
        } else {
            const { rows } = await client.query(
                `UPDATE neighborhoods
                 SET status = 'rejected',
                     rejection_reason = $1,
                     updated_at = NOW()
                 WHERE id = $2
                 RETURNING *`,
                [rejectionReason || 'Rejected by admin', neighborhoodId]
            );
            row = rows[0];
        }

        const resolutionNote =
            decision === 'verified'
                ? 'Neighborhood approved in catalog'
                : (rejectionReason || 'Neighborhood rejected');
        await client.query(
            `UPDATE verification_findings
             SET state = 'resolved',
                 resolution_note = $1,
                 resolved_at = NOW()
             WHERE state = 'open'
               AND code = 'neighborhood.pending_verification'
               AND payload->>'neighborhood_id' = $2`,
            [resolutionNote, String(neighborhoodId)]
        );

        await client.query('COMMIT');
        res.json({ success: true, data: await rowToNeighborhood(row) });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        res.status(500).json({ success: false, error: err.message });
    } finally {
        client.release();
    }
});

// PATCH /neighborhoods/:id — admin
router.patch('/:id', verifyAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const fields = [
            'slug', 'name', 'city', 'center', 'safety_score', 'amenities',
            'average_price', 'listing_count', 'population', 'demographics',
            'reviews', 'cover_image', 'description',
        ];
        const sets = [];
        const vals = [];
        let i = 1;
        for (const f of fields) {
            if (f in req.body) { sets.push(`${f} = $${i++}`); vals.push(req.body[f]); }
        }
        if (req.body.name) {
            sets.push(`normalized_name = $${i++}`);
            vals.push(normalizeName(req.body.name));
        }
        if (!sets.length) return res.status(400).json({ success: false, error: 'No fields to update' });
        sets.push('updated_at = NOW()');
        vals.push(id);
        const { rows } = await pool.query(
            `UPDATE neighborhoods SET ${sets.join(', ')} WHERE id::text = $${i} OR slug = $${i} RETURNING *`,
            vals
        );
        if (!rows.length) return res.status(404).json({ success: false, error: 'Not found' });
        res.json({ success: true, data: await rowToNeighborhood(rows[0]) });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;
