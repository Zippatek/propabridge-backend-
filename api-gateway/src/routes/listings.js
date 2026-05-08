<<<<<<< HEAD
const express = require('express');
const router = express.Router();
const axios = require('axios');
const { pool } = require('../config/database');
const { verifyFirebaseToken } = require('../middleware/auth');
const { emitFraudAlert } = require('../utils/socket');

// Route: POST /listings
// Description: Submits a new property listing. Cross-references the Postgres listings table 
// remotely using the fraud-service and emits socket alerts.
router.post('/', verifyFirebaseToken, async (req, res) => {
    const listingPayload = req.body;
    const { uid } = req.user;

    // Default validation fields (based on OpenAPI summary)
    const { title, description, price, property_type, bedrooms, bathrooms } = listingPayload;

    if (!title || !description || price == null || !property_type || bedrooms == null || bathrooms == null) {
        return res.status(400).json({ success: false, message: 'Missing required listing fields.' });
    }

    const client = await pool.connect();

    try {
        // 1. Get the real user ID from our DB (since owner_id references users.id, not firebase UUID)
        const userQuery = await client.query('SELECT id, role FROM users WHERE firebase_uid = $1', [uid]);
        if (userQuery.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'User DB Record not found. Please register first.' });
        }

        const dbUserId = userQuery.rows[0].id;

        // 2. Call the Fraud Service
        const fraudServiceUrl = process.env.FRAUD_SERVICE_URL || 'http://localhost:8000';
        const evaluationResponse = await axios.post(`${fraudServiceUrl}/fraud/evaluate-listing`, {
            user_id: dbUserId,
            action_type: 'create_listing',
            metadata: listingPayload
        }, {
            headers: {
                'X-Internal-API-Key': process.env.INTERNAL_API_KEY
            }
        });

        const { fraud_score, risk_level, flags } = evaluationResponse.data;

        // 3. Determine status based on logic
        const FRAUD_THRESHOLD = 60.0;
        const finalStatus = fraud_score >= FRAUD_THRESHOLD ? 'pending_review' : 'approved';

        // 4. Insert the new listing
        await client.query('BEGIN');

        const listingQuery = `
            INSERT INTO listings 
            (title, description, price, property_type, bedrooms, bathrooms, location, owner_id, status, fraud_score, fraud_flags, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
            RETURNING id, title, status, fraud_score
        `;

        // Handling nested schemas like 'location' as JSONB
        const locationJson = JSON.stringify(listingPayload.location || {});
        const flagsJson = JSON.stringify(flags || []);

        const insertResult = await client.query(listingQuery, [
            title, description, price, property_type, bedrooms, bathrooms,
            locationJson, dbUserId, finalStatus, fraud_score, flagsJson
        ]);

        const newListing = insertResult.rows[0];

        // 5. If High Risk, generate an Admin Fraud Alert and emit real-time WebSocket Alert!
        if (finalStatus === 'pending_review') {
            const alertQuery = `
                INSERT INTO admin_fraud_alerts
                (listing_id, listing_title, fraud_score, flags, status, detected_at)
                VALUES ($1, $2, $3, $4, 'pending_review', NOW())
                RETURNING id, fraud_score, detected_at
            `;
            const alertResult = await client.query(alertQuery, [
                newListing.id, title, fraud_score, flagsJson
            ]);

            const alertData = {
                alert_id: alertResult.rows[0].id,
                listing_id: newListing.id,
                listing_title: title,
                fraud_score: fraud_score,
                flags: flags,
                detected_at: alertResult.rows[0].detected_at
            };

            // Emit to connected admins instantly!
            emitFraudAlert(alertData);
        }

        await client.query('COMMIT');

        res.status(201).json({
            success: true,
            message: finalStatus === 'approved' ? 'Listing created successfully' : 'Listing flagged for admin review',
            listing: newListing,
            risk_level: risk_level
        });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Listings POST Error:', error.message);
        res.status(500).json({ success: false, error: 'Internal Server Error' });
    } finally {
        client.release();
    }
});

module.exports = router;
=======
const express = require('express');
const router = express.Router();
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const { Storage } = require('@google-cloud/storage');
const { pool } = require('../config/database');
const { emitFraudAlert } = require('../utils/socket');
const { getProperties, getProperty } = require('../services/db');
const { parseSearchQuery } = require('../services/gemini');
const vertex = require('../services/vertex');
const { normalizeListingType } = require('../utils/normalizeListingType');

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
            // Extra structured fields land in dedicated columns (see migration 011)
            // so the consumer site, search, and verification pipeline can read them
            // without having to dig into the description string.
            const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
            const str = (v) => (v === undefined || v === null || v === '' ? null : String(v));
            const images = Array.isArray(b.images) ? b.images : [];
            const amenities = Array.isArray(b.amenities) ? b.amenities : [];
            const { rows } = await pool.query(
                `INSERT INTO properties (
                    title, slug, overview, description,
                    price, property_type, listing_type, intent,
                    bedrooms, bathrooms, size_sqm,
                    city, neighborhood, address,
                    featured, verification_status, status,
                    agency_id, images, amenities, cover_image_url,
                    currency, payment_plan, service_charge_ngn_per_year,
                    propabridge_commission_pct, attribution_window_months,
                    selling_entity_type, selling_entity_legal_name, cac_rc_number,
                    power_supply, water_supply, sewage, road_access,
                    is_estate_unit, estate_name, construction_status, condition,
                    title_type, title_file_no, title_holder_name,
                    title_issued_date, title_issuing_authority,
                    cadastral_zone, plot_number, polygon_geojson,
                    latitude, longitude, built_up_area_sqm, declared_plot_size_sqm,
                    units_available,
                    created_at, updated_at
                 ) VALUES (
                    $1, $2, $3, $4,
                    $5, $6, $7, $8,
                    $9, $10, $11,
                    $12, $13, $14,
                    COALESCE($15, FALSE), COALESCE($16, 'draft'), 'pending',
                    $17, $18, $19, $20,
                    COALESCE($21,'NGN'), $22, $23,
                    $24, $25,
                    $26, $27, $28,
                    $29, $30, $31, $32,
                    COALESCE($33, FALSE), $34, $35, $36,
                    $37, $38, $39,
                    $40, $41,
                    $42, $43, $44,
                    $45, $46, $47, $48,
                    $49,
                    NOW(), NOW()
                 ) RETURNING *`,
                [
                    title,
                    b.slug || null,
                    description || null,
                    description || null,
                    price != null ? String(price) : (b.asking_price_ngn != null ? String(b.asking_price_ngn) : null),
                    property_type,
                    normalizeListingType(b.listing_type || b.transaction_type),
                    b.intent || null,
                    str(bedrooms),
                    str(bathrooms),
                    str(b.size_sqm),
                    b.city || null,
                    b.neighborhood || b.neighbourhood || null,
                    b.address || b.address_line || null,
                    b.featured,
                    b.verification_status,
                    b.agency_id || null,
                    JSON.stringify(images),
                    JSON.stringify(amenities),
                    b.cover_image_url || images[0] || null,
                    b.currency,
                    b.payment_plan || null,
                    num(b.service_charge_ngn_per_year),
                    num(b.propabridge_commission_pct),
                    num(b.attribution_window_months),
                    b.selling_entity_type || null,
                    b.selling_entity_legal_name || null,
                    b.cac_rc_number || null,
                    b.power_supply || null,
                    b.water_supply || null,
                    b.sewage || null,
                    b.road_access || null,
                    b.is_estate_unit,
                    b.estate_name || null,
                    b.construction_status || null,
                    b.condition || null,
                    b.title_type || null,
                    b.title_file_no || null,
                    b.title_holder_name || null,
                    b.title_issued_date || null,
                    b.title_issuing_authority || null,
                    b.cadastral_zone || null,
                    b.plot_number || null,
                    b.polygon_geojson || null,
                    num(b.latitude),
                    num(b.longitude),
                    num(b.built_up_area_sqm),
                    num(b.declared_plot_size_sqm),
                    b.units_available != null ? parseInt(b.units_available, 10) : null,
                ]
            );
            const created = rows[0];
            // Mirror images into property_images so the normalised table stays
            // populated. JSONB images column remains the fast read path.
            if (images.length > 0) {
                const values = images.map((_, i) => `($1, $${i + 2}, ${i}, ${i === 0})`).join(',');
                await pool.query(
                    `INSERT INTO property_images (listing_id, url, sort_order, is_cover) VALUES ${values}`,
                    [created.id, ...images]
                ).catch(err => console.error('[admin POST /listings] property_images insert failed:', err.message));
            }
            return res.status(201).json({ success: true, listing: created });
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

// ─────────────────────────────────────────────────────────────────────────────
// Admin image upload — same GCS bucket as the agency-scoped endpoint.
// ─────────────────────────────────────────────────────────────────────────────
// Mirrors POST /agency/uploads/listing-image but gated by x-admin-token so the
// admin AI Listing Creator drawer can attach photos to a listing it just
// created. Files land under admin-listings/{uuid}.{ext} so we can tell admin-
// originated uploads apart from agency-originated ones.

const GCS_BUCKET = process.env.GCS_BUCKET || 'propabridge-listings-us';

let _gcsClient = null;
function _getGcsBucket() {
    if (!_gcsClient) _gcsClient = new Storage();
    return _gcsClient.bucket(GCS_BUCKET);
}

const _adminImageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (!/^image\/(jpeg|png|webp|gif)$/.test(file.mimetype)) {
            return cb(new Error('Only JPEG, PNG, WebP, or GIF images are allowed.'));
        }
        cb(null, true);
    },
});

router.post('/uploads/image', (req, res) => {
    if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
        return res.status(401).json({ error: 'Unauthorized — admin token required' });
    }
    _adminImageUpload.single('file')(req, res, async (err) => {
        if (err) return res.status(400).json({ error: err.message });
        if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
        try {
            const ext = (req.file.originalname.split('.').pop() || 'jpg').toLowerCase();
            const objectName = `admin-listings/${uuidv4()}.${ext}`;
            const bucket = _getGcsBucket();
            const file = bucket.file(objectName);
            await file.save(req.file.buffer, {
                metadata: { contentType: req.file.mimetype },
                resumable: false,
                public: true,
            });
            const url = `https://storage.googleapis.com/${GCS_BUCKET}/${objectName}`;
            return res.status(201).json({ url, path: objectName });
        } catch (e) {
            console.error('[admin upload]', e.message);
            const detail = process.env.NODE_ENV === 'production' ? 'Upload failed' : e.message;
            return res.status(500).json({ error: detail });
        }
    });
});

// Attach images to an existing listing (admin only).
router.post('/:id/images', express.json(), async (req, res) => {
    if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
        return res.status(401).json({ error: 'Unauthorized — admin token required' });
    }
    const urls = Array.isArray(req.body && req.body.urls) ? req.body.urls.filter(u => typeof u === 'string' && u) : [];
    if (urls.length === 0) return res.status(400).json({ error: 'urls[] required' });
    try {
        const { rows } = await pool.query(
            `SELECT images FROM properties WHERE id::text = $1`,
            [req.params.id]
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Listing not found' });
        const existing = Array.isArray(rows[0].images) ? rows[0].images : [];
        const merged = [...existing, ...urls];
        await pool.query(
            `UPDATE properties
             SET images = $1::jsonb,
                 cover_image_url = COALESCE(cover_image_url, $2),
                 updated_at = NOW()
             WHERE id::text = $3`,
            [JSON.stringify(merged), merged[0] || null, req.params.id]
        );
        const startSort = existing.length;
        const values = urls.map((_, i) => `($1, $${i + 2}, ${startSort + i}, ${startSort + i === 0})`).join(',');
        await pool.query(
            `INSERT INTO property_images (listing_id, url, sort_order, is_cover) VALUES ${values}`,
            [req.params.id, ...urls]
        ).catch(err => console.error('[admin POST /listings/:id/images] property_images insert failed:', err.message));
        return res.status(201).json({ success: true, images: merged });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Admin: reorder, edit, delete, image management
// ─────────────────────────────────────────────────────────────────────────────
// All admin-gated. PATCH /listings/order MUST be declared before PATCH
// /listings/:id so the literal route wins.

const requireAdmin = (req, res, next) => {
    if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
        return res.status(401).json({ error: 'Unauthorized — admin token required' });
    }
    next();
};

// PATCH /listings/order — body: { ids: [uuid, ...] } (top-first ordering)
router.patch('/order', express.json(), requireAdmin, async (req, res) => {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
    if (ids.length === 0) return res.status(400).json({ error: 'ids[] required' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        // Higher sort_order = appears first. So reverse-index gives the right order.
        for (let i = 0; i < ids.length; i++) {
            const sortOrder = ids.length - i;
            await client.query(
                `UPDATE properties SET sort_order = $1, updated_at = NOW() WHERE id::text = $2`,
                [sortOrder, ids[i]]
            );
        }
        await client.query('COMMIT');
        res.json({ ok: true, count: ids.length });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// PATCH /listings/:id — admin edit. Accepts any of the structured fields
// from the AddListingDrawer / EditDrawer. Whitelisted to keep arbitrary
// columns out of reach.
const ADMIN_PATCH_FIELDS = [
    'title', 'slug', 'description', 'overview',
    'price', 'previous_price', 'currency',
    'listing_type', 'property_type', 'intent',
    'bedrooms', 'bathrooms', 'size_sqm',
    'city', 'neighborhood', 'address',
    'featured', 'verification_status', 'status',
    'cover_image_url',
    'payment_plan', 'service_charge_ngn_per_year',
    'propabridge_commission_pct', 'attribution_window_months',
    'selling_entity_type', 'selling_entity_legal_name', 'cac_rc_number',
    'power_supply', 'water_supply', 'sewage', 'road_access',
    'is_estate_unit', 'estate_name', 'construction_status', 'condition',
    'title_type', 'title_file_no', 'title_holder_name',
    'title_issued_date', 'title_issuing_authority',
    'cadastral_zone', 'plot_number', 'polygon_geojson',
    'latitude', 'longitude',
    'built_up_area_sqm', 'declared_plot_size_sqm',
    'agency_id',
    'summary',
    'units_available',
];
const ADMIN_PATCH_JSON_FIELDS = new Set(['amenities', 'images']);
const ADMIN_PATCH_TEXT_ARRAY_FIELDS = new Set(['search_keywords']);

router.patch('/:id', express.json(), requireAdmin, async (req, res) => {
    const b = req.body || {};
    const sets = [];
    const values = [];
    let i = 1;

    for (const k of ADMIN_PATCH_FIELDS) {
        if (b[k] !== undefined) {
            sets.push(`${k} = $${i++}`);
            values.push(k === 'listing_type' ? normalizeListingType(b[k]) : b[k]);
        }
    }
    for (const k of ADMIN_PATCH_JSON_FIELDS) {
        if (b[k] !== undefined) {
            sets.push(`${k} = $${i++}::jsonb`);
            values.push(JSON.stringify(b[k]));
        }
    }
    for (const k of ADMIN_PATCH_TEXT_ARRAY_FIELDS) {
        if (b[k] !== undefined) {
            sets.push(`${k} = $${i++}::text[]`);
            values.push(Array.isArray(b[k]) ? b[k] : []);
        }
    }
    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update' });
    sets.push('updated_at = NOW()');
    values.push(req.params.id);

    try {
        const { rows } = await pool.query(
            `UPDATE properties SET ${sets.join(', ')}
             WHERE id::text = $${i}
             RETURNING *`,
            values
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Listing not found' });
        res.json(rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DELETE /listings/:id — soft-delete if deleted_at column exists, else hard.
router.delete('/:id', requireAdmin, async (req, res) => {
    try {
        // Try soft-delete first.
        const soft = await pool.query(
            `UPDATE properties SET deleted_at = NOW(), updated_at = NOW()
             WHERE id::text = $1 AND deleted_at IS NULL
             RETURNING id`,
            [req.params.id]
        ).catch(() => null);

        if (soft && soft.rowCount > 0) {
            return res.json({ ok: true, mode: 'soft' });
        }

        // Fallback: hard delete (column missing, or already soft-deleted).
        await pool.query(`DELETE FROM property_images WHERE listing_id::text = $1`, [req.params.id]).catch(() => {});
        const hard = await pool.query(`DELETE FROM properties WHERE id::text = $1`, [req.params.id]);
        if (hard.rowCount === 0) return res.status(404).json({ error: 'Listing not found' });
        res.json({ ok: true, mode: 'hard' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// PUT /listings/:id/images — replace the entire ordered image list.
// Body: { images: [{ url, is_cover? }, ...] }  (order = display order)
router.put('/:id/images', express.json(), requireAdmin, async (req, res) => {
    const items = Array.isArray(req.body && req.body.images) ? req.body.images : [];
    const norm = items
        .map((it) => (typeof it === 'string' ? { url: it, is_cover: false } : it))
        .filter((it) => it && typeof it.url === 'string' && it.url);
    const coverIdx = norm.findIndex((it) => it.is_cover);
    const cover = coverIdx >= 0 ? norm[coverIdx].url : (norm[0] && norm[0].url) || null;

    try {
        const { rowCount } = await pool.query(
            `UPDATE properties
             SET images = $1::jsonb, cover_image_url = $2, updated_at = NOW()
             WHERE id::text = $3`,
            [JSON.stringify(norm.map((it) => it.url)), cover, req.params.id]
        );
        if (rowCount === 0) return res.status(404).json({ error: 'Listing not found' });

        await pool.query(`DELETE FROM property_images WHERE listing_id::text = $1`, [req.params.id]).catch(() => {});
        if (norm.length > 0) {
            const placeholders = norm.map((_, i) => `($1, $${i + 2}, ${i}, ${i === (coverIdx >= 0 ? coverIdx : 0)})`).join(',');
            await pool.query(
                `INSERT INTO property_images (listing_id, url, sort_order, is_cover) VALUES ${placeholders}`,
                [req.params.id, ...norm.map((it) => it.url)]
            ).catch((err) => console.error('[admin PUT /listings/:id/images] insert failed:', err.message));
        }
        res.json({ ok: true, images: norm.map((it) => it.url), cover_image_url: cover });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
>>>>>>> 5f34aa1256d753a50aae57bb9a1b434882c3885e
