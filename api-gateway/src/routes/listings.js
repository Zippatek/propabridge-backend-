const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');
const { emitFraudAlert } = require('../utils/socket');
const { getProperties, getProperty } = require('../services/db');
const { parseSearchQuery } = require('../services/gemini');
const vertex = require('../services/vertex');

/**
 * GET /listings - List all verified listings with optional filters
 */
router.get('/', async (req, res) => {
    try {
        const { neighbourhood, category, property_type, bedrooms, bathrooms, type, status, min_price, max_price, featured, limit } = req.query;
        const filters = {
            neighbourhood,
            category,
            property_type,
            bedrooms,
            bathrooms,
            type,
            status,
            min_price,
            max_price,
            featured: featured === 'true' || featured === '1',
            limit: parseInt(limit) || 50,
        };
        const listings = await getProperties(filters);
        res.json({ success: true, count: listings.length, data: listings });
    } catch (err) {
        console.error('GET /listings error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

/**
 * GET /listings/search - Semantic search powered by Vertex AI & Gemini
 */
router.get('/search', async (req, res) => {

    try {
        const { q, limit } = req.query;
        if (!q) return res.status(400).json({ error: 'Query parameter q is required' });

        // 1. Try Vertex AI Matching Engine (Semantic Search)
        const semanticResults = await vertex.semanticSearch(q, { limit: parseInt(limit) || 50 });
        
        if (semanticResults && semanticResults.length > 0) {
            // If Vertex AI returns property IDs, fetch them from DB (properties table)
            const listings = [];
            for (const resId of semanticResults.map(r => r.id)) {
                const prop = await getProperty(resId);
                if (prop) listings.push(prop);
            }
            return res.json({ success: true, method: 'vertex_ai', count: listings.length, data: listings });
        }

        // 2. Fallback: Parse query with Gemini and search DB
        const filters = await parseSearchQuery(q).catch(() => ({}));
        const listings = await getProperties({
            neighbourhood: filters.neighbourhood,
            bedrooms: filters.bedrooms,
            type: filters.type,
            category: filters.property_type,
            limit: parseInt(limit) || 12,
        });
        res.json({ success: true, method: 'gemini_fallback', query: q, filters, count: listings.length, data: listings });
    } catch (err) {
        console.error('GET /listings/search error:', err.message);
        res.status(500).json({ error: err.message });
    }
});


/**
 * GET /listings/:id - Get single listing by property_id or UUID
 */
router.get('/:id', async (req, res) => {
    try {
        const listing = await getProperty(req.params.id);
        if (!listing) return res.status(404).json({ error: 'Listing not found' });
        
        // Update views in properties table
        await pool.query('UPDATE properties SET views = views + 1 WHERE details->>\'external_property_id\' = $1 OR id::text = $1', [req.params.id]).catch(() => { });
        
        res.json({ success: true, data: listing });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


// Route: POST /listings
// Description: Create a new listing.
//
// Two callers supported:
//   1. Admin dashboard via x-admin-token — bypasses the user-session lookup
//      and writes directly to `properties`. agency_id is optional (may come
//      from the request body); owner_id is null for admin-created rows.
//   2. Authenticated end-user via req.user.uid (legacy path) — kept for
//      future re-introduction of session-based JWTs. Currently no middleware
//      mounts /listings, so this branch only runs if some upstream layer
//      decorates the request.
const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

router.post('/', async (req, res) => {
    const b = req.body || {};
    const isAdmin = req.headers['x-admin-token'] === ADMIN_TOKEN;
    const uid = req.user && req.user.uid;

    if (!isAdmin && !uid) {
        return res.status(401).json({ success: false, error: 'Unauthorized — admin token or user session required' });
    }

    const { title, description, price, property_type, bedrooms, bathrooms } = b;
    if (!title || !property_type) {
        return res.status(400).json({ success: false, error: 'title and property_type are required' });
    }

    try {
        if (isAdmin) {
            // Admin path — write straight to `properties` and skip fraud evaluation.
            const { rows } = await pool.query(
                `INSERT INTO properties (
                    title, slug, overview, price, property_type, listing_type,
                    bedrooms, bathrooms, size_sqm, city, neighborhood,
                    featured, verification_status, status,
                    agency_id, images, amenities,
                    created_at, updated_at
                 ) VALUES (
                    $1, $2, $3, $4, $5, $6,
                    $7, $8, $9, $10, $11,
                    COALESCE($12, FALSE), COALESCE($13, 'draft'), 'pending',
                    $14, $15, $16,
                    NOW(), NOW()
                 ) RETURNING *`,
                [
                    title,
                    b.slug || null,
                    description || null,
                    price != null ? String(price) : null,
                    property_type,
                    b.listing_type || b.transaction_type || null,
                    bedrooms != null ? String(bedrooms) : null,
                    bathrooms != null ? String(bathrooms) : null,
                    b.size_sqm != null ? String(b.size_sqm) : null,
                    b.city || null,
                    b.neighborhood || b.neighbourhood || null,
                    b.featured,
                    b.verification_status,
                    b.agency_id || null,
                    JSON.stringify(b.images || []),
                    JSON.stringify(b.amenities || []),
                ]
            );
            return res.status(201).json({ success: true, listing: rows[0] });
        }

        // Legacy user-session path — preserved minimally. Requires owner mapping.
        const { rows: userRows } = await pool.query(
            'SELECT id FROM users WHERE firebase_uid = $1',
            [uid]
        );
        if (userRows.length === 0) {
            return res.status(404).json({ success: false, error: 'User record not found' });
        }
        const ownerId = userRows[0].id;
        const { createProperty } = require('../services/db');
        const newProperty = await createProperty({
            title, description, price, property_type, bedrooms, bathrooms,
            neighborhood: b.neighbourhood || b.neighborhood || null,
            city: b.city || null,
            address: (b.location && b.location.address) || null,
            owner_id: ownerId,
            agency_id: b.agency_id || null,
            status: 'pending_review',
            fraud_score: 0,
            fraud_flags: [],
            images: b.images || [],
            amenities: b.amenities || [],
        });
        return res.status(201).json({ success: true, listing: newProperty });
    } catch (error) {
        console.error('POST /listings error:', error.message);
        return res.status(500).json({ success: false, error: error.message });
    }
});

module.exports = router;
