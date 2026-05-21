const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');
const { resolveNeighborhoodCoverUrl } = require('../services/media/neighborhoodCover');
const { listingCoverForNeighborhood } = require('../services/media/neighborhoodListingCover');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

const verifyAdmin = (req, res, next) => {
    const t = req.headers['x-admin-token'];
    if (!t || t !== ADMIN_TOKEN) {
        return res.status(403).json({ success: false, message: 'Admin token required' });
    }
    next();
};

async function rowToNeighborhood(r) {
    const slug = r.slug || (r.name ? r.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') : null);
    let coverImage = resolveNeighborhoodCoverUrl(slug, r.name, r.city, r.cover_image);
    const fromListing = await listingCoverForNeighborhood(r.name);
    if (fromListing) coverImage = fromListing;

    return {
        id: r.id,
        slug,
        name: r.name,
        city: r.city,
        center: r.center,
        safetyScore: r.safety_score != null ? Number(r.safety_score) : null,
        amenities: r.amenities,
        averagePrice: r.average_price != null ? Number(r.average_price) : null,
        listingCount: r.listing_count,
        population: r.population,
        demographics: r.demographics,
        reviews: r.reviews,
        coverImage,
        description: r.description,
    };
}

// GET /neighborhoods
router.get('/', async (req, res) => {
    try {
        const { city, minSafetyScore } = req.query;
        const limit = Math.min(parseInt(req.query.limit) || 50, 200);
        const where = [];
        const vals = [];
        let i = 1;
        if (city) { where.push(`city ILIKE $${i++}`); vals.push(`%${city}%`); }
        if (minSafetyScore) { where.push(`safety_score >= $${i++}`); vals.push(parseFloat(minSafetyScore)); }
        vals.push(limit);
        const { rows } = await pool.query(
            `SELECT * FROM neighborhoods ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY name ASC LIMIT $${i}`,
            vals
        );
        const neighborhoods = await Promise.all(rows.map(rowToNeighborhood));
        res.json({ success: true, neighborhoods, total: neighborhoods.length });
    } catch (err) {
        console.error('GET /neighborhoods error:', err.message);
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
        res.json({ success: true, data: await rowToNeighborhood(rows[0]) });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// POST /neighborhoods — admin
router.post('/', verifyAdmin, async (req, res) => {
    try {
        const {
            slug, name, city, center, safety_score, amenities,
            average_price, listing_count, population, demographics, reviews,
            cover_image, description,
        } = req.body || {};
        if (!name || !city) return res.status(400).json({ success: false, error: 'name and city required' });
        const { rows } = await pool.query(
            `INSERT INTO neighborhoods (slug, name, city, center, safety_score, amenities, average_price, listing_count, population, demographics, reviews, cover_image, description)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
            [slug, name, city, center, safety_score, amenities, average_price, listing_count, population, demographics, reviews, cover_image, description]
        );
        res.status(201).json({ success: true, data: await rowToNeighborhood(rows[0]) });
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ success: false, error: 'Slug already exists' });
        res.status(500).json({ success: false, error: err.message });
    }
});

// PATCH /neighborhoods/:id — admin
router.patch('/:id', verifyAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const fields = ['slug','name','city','center','safety_score','amenities','average_price','listing_count','population','demographics','reviews','cover_image','description'];
        const sets = [];
        const vals = [];
        let i = 1;
        for (const f of fields) {
            if (f in req.body) { sets.push(`${f} = $${i++}`); vals.push(req.body[f]); }
        }
        if (!sets.length) return res.status(400).json({ success: false, error: 'No fields to update' });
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
