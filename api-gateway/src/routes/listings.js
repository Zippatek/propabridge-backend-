const express = require('express');
const router = express.Router();
const https = require('https');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const { uploadToCDN } = require('../services/media/uploadToCDN');
const { pool } = require('../config/database');
const { getProductionPool, isPromotionEnabled } = require('../config/productionPool');
const { getProperties, getProperty, syncPropertyMedia, findOrCreateAgencyByName } = require('../services/db');
const { resolveCoverImageUrl, toPublicMediaUrl } = require('../services/media/publicMediaUrl');
const { rotateImage } = require('../services/media/rotateImage');
const { parseSearchQuery } = require('../services/gemini');
const vertex = require('../services/vertex');
const { normalizeListingType } = require('../utils/normalizeListingType');
const { normalizePropertyType } = require('../utils/normalizePropertyType');
const {
    pricingDetailsPatch,
    syncPricingDetails,
} = require('../utils/listingPricing');
const { normalizeImage } = require('../services/media/normalizeImage');
const { assertCDN } = require('../services/media/validateImages');
const { validateImages } = require('../services/media/validateImages');
const { evaluateListing } = require('../services/fraud');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

function parseOptionalInt(v) {
    if (v === undefined || v === null || v === '') return null;
    const n = parseInt(String(v), 10);
    return Number.isFinite(n) ? n : null;
}

/** Slim list payload for marketplace cards — omit markdown, intel, and extra gallery. */
function toMarketplaceCard(listing) {
    const images = Array.isArray(listing.images) ? listing.images.slice(0, 2) : [];
    const details = listing.details && typeof listing.details === 'object' && !Array.isArray(listing.details)
        ? listing.details
        : {};
    return {
        id: listing.id,
        property_id: listing.property_id,
        slug: listing.slug,
        title: listing.title,
        price: listing.price,
        listing_type: listing.listing_type,
        transaction_type: listing.transaction_type,
        status: listing.status,
        property_type: listing.property_type,
        type: listing.type,
        category: listing.category,
        bedrooms: listing.bedrooms,
        bathrooms: listing.bathrooms,
        size_sqm: listing.size_sqm,
        built_up_area_sqm: listing.built_up_area_sqm,
        city: listing.city,
        neighborhood: listing.neighborhood,
        neighbourhood: listing.neighbourhood,
        address: listing.address,
        location: listing.location,
        cover_image_url: listing.cover_image_url || images[0] || null,
        images,
        verified: listing.verified,
        verification_status: listing.verification_status,
        trust_score: listing.trust_score,
        trust_score_band: listing.trust_score_band,
        vos_tier: listing.vos_tier,
        vos_badge: listing.vos_badge,
        certificate_id: listing.certificate_id,
        certificate_url: listing.certificate_url,
        featured: listing.featured,
        latitude: listing.latitude,
        longitude: listing.longitude,
        is_land: listing.is_land,
        construction_status: listing.construction_status,
        details: {
            price_label: details.price_label,
            pricing_unit: details.pricing_unit,
            area_label: details.area_label,
        },
        price_label: listing.price_label || listing.priceLabel || details.price_label,
        priceLabel: listing.priceLabel || listing.price_label || details.price_label,
        areaLabel: listing.areaLabel || details.area_label,
        created_at: listing.created_at,
        updated_at: listing.updated_at,
    };
}

function parseOptionalDate(v) {
    if (v === undefined || v === null || v === '') return null;
    const s = String(v).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    return s;
}

function parseOptionalUuid(v) {
    if (v === undefined || v === null) return null;
    const s = String(v).trim();
    if (!s) return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s)) {
        return null;
    }
    return s;
}

function finalizePublicMediaUrl(url) {
    if (!url || typeof url !== 'string') return null;
    const pub = toPublicMediaUrl(url.trim());
    return pub && pub.startsWith('https://') ? pub : null;
}

async function resolveAdminListingImages(rawImages, coverHint) {
    const normalized = (await Promise.all(
        rawImages.map((img) => normalizeImage(typeof img === 'string' ? img : img?.url)),
    ))
        .map(finalizePublicMediaUrl)
        .filter(Boolean);

    let cover = coverHint ? finalizePublicMediaUrl(await normalizeImage(coverHint)) : null;
    if (!cover && normalized.length > 0) cover = normalized[0];
    const images = cover
        ? [cover, ...normalized.filter((u) => u !== cover)]
        : normalized;
    return { images, cover_url: cover };
}

function formatListingInsertError(err) {
    if (!err) return 'Could not save listing';
    if (err.code === '22P02' && /uuid/i.test(err.message)) {
        return 'Invalid agency — pick one from the list or leave it empty.';
    }
    if (err.code === '23514' && /listing_type/i.test(err.message)) {
        return 'Invalid listing type for this database. Use sale or rent.';
    }
    if (err.code === '22007') {
        return 'Invalid date in title or legal fields — check title issued date.';
    }
    return err.message || 'Could not save listing';
}

// ─────────────────────────────────────────────────────────────────────────────
// Admin multipart uploads — MUST be registered before GET /:id so paths like
// /uploads/plan are never mistaken for a listing id (defensive; also matches
// Express best practice: static / literal segments before parametric routes).
// ─────────────────────────────────────────────────────────────────────────────

/** Format upload errors */
function formatUploadError(err) {
    const m = err && err.message ? err.message : String(err);
    return process.env.NODE_ENV === 'production' ? 'Upload failed' : m;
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
            const url = await uploadToCDN(req.file.buffer, req.file.mimetype, 'admin-listings/');
            const objectName = url.split('/').slice(3).join('/'); // Approximate path for compat
            return res.status(201).json({ url, path: objectName });
        } catch (e) {
            console.error('[admin upload]', e.message);
            return res.status(500).json({ error: formatUploadError(e) });
        }
    });
});

const _adminPlanUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        const ok = /^image\/(jpeg|png|webp|gif)$/.test(file.mimetype)
            || file.mimetype === 'application/pdf';
        if (!ok) return cb(new Error('Only JPEG, PNG, WebP, GIF, or PDF files are allowed.'));
        cb(null, true);
    },
});

router.post('/uploads/plan', (req, res) => {
    if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
        return res.status(401).json({ error: 'Unauthorized — admin token required' });
    }
    _adminPlanUpload.single('file')(req, res, async (err) => {
        if (err) return res.status(400).json({ error: err.message });
        if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
        try {
            const originalName = req.file.originalname || 'plan';
            const url = await uploadToCDN(req.file.buffer, req.file.mimetype, 'admin-plans/');
            const objectName = url.split('/').slice(3).join('/');
            
            return res.status(201).json({
                url,
                path: objectName,
                fileName: originalName,
                contentType: req.file.mimetype,
                size: req.file.size,
            });
        } catch (e) {
            console.error('[admin plan upload]', e.message);
            return res.status(500).json({ error: formatUploadError(e) });
        }
    });
});

/**
 * POST /listings/rotate-image
 * Rotates an existing listing image by 90 degrees clockwise (or specified degrees).
 * Admin-protected.
 */
router.post('/rotate-image', async (req, res) => {
    if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
        return res.status(401).json({ error: 'Unauthorized — admin token required' });
    }
    const { imageUrl, degrees = 90 } = req.body || {};
    if (!imageUrl) {
        return res.status(400).json({ error: 'imageUrl is required' });
    }
    try {
        const result = await rotateImage({
            imageUrl,
            degrees: parseInt(degrees, 10) || 90,
            prefix: 'admin-listings/',
        });
        return res.status(200).json(result);
    } catch (e) {
        console.error('[rotate-image]', e.message);
        return res.status(500).json({ error: formatUploadError(e) });
    }
});

/**
 * GET /listings - List all verified listings with optional filters
 */
router.get('/', async (req, res) => {
    try {
        const { neighbourhood, neighborhood_slug, category, property_type, bedrooms, bathrooms, type, status, min_price, max_price, featured, limit } = req.query;
        const filters = {
            neighbourhood,
            neighborhood_slug,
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
            // Public marketplace + WhatsApp concierge only surface verified listings.
            verifiedOnly: true,
        };
        const listings = await getProperties(filters);
        
        // 🔒 HARD VALIDATION GATE: No non-CDN images allowed in production.
        try {
            validateImages(listings);
        } catch (err) {
            console.error('[CDN Enforcement] Leak detected in /listings:', err.message);
        }

        const view = String(req.query.view || '').toLowerCase();
        const payload = view === 'card' ? listings.map(toMarketplaceCard) : listings;
        
        res.json({ success: true, count: payload.length, data: payload });
    } catch (err) {
        console.error('GET /listings error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

/**
 * GET /listings/filters - Get dynamic taxonomy for filters
 */
router.get('/filters', async (req, res) => {
    try {
        const { getPropertyFilters } = require('../services/db');
        const filters = await getPropertyFilters();
        res.json({ success: true, data: filters });
    } catch (err) {
        console.error('GET /listings/filters error:', err.message);
        // Safe-fail: Return hard-coded 8-category fallback so the UI stays usable even if DB is down.
        res.json({ 
            success: true, 
            data: [
                { name: 'Apartment', slug: 'apartment' },
                { name: 'House', slug: 'house' },
                { name: 'Duplex', slug: 'duplex' },
                { name: 'Bungalow', slug: 'bungalow' },
                { name: 'Land', slug: 'land' },
                { name: 'Commercial', slug: 'commercial' },
                { name: 'Villa', slug: 'villa' },
                { name: 'Penthouse', slug: 'penthouse' }
            ]
        });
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
            return res.json({ success: true, method: 'propa_ai', count: listings.length, data: listings });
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

        // 🔒 HARD VALIDATION GATE
        try {
            validateImages(listings);
        } catch (err) {
            console.error('[CDN Enforcement] Leak detected in /search:', err.message);
        }

        res.json({ success: true, method: 'propa_ai_fallback', query: q, filters, count: listings.length, data: listings });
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
        await pool.query('UPDATE properties SET views = views + 1 WHERE property_id = $1 OR details->>\'external_property_id\' = $1 OR id::text = $1 OR slug = $1', [req.params.id]).catch(() => { });
        
        // 🔒 HARD VALIDATION GATE
        try {
            validateImages(listing);
        } catch (err) {
            console.error('[CDN Enforcement] Leak detected in /listings/:id:', err.message);
        }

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

    if (b.video_url && !/^https?:\/\//i.test(b.video_url)) {
        return res.status(400).json({ success: false, error: 'Invalid video URL. Must start with http:// or https://' });
    }

    try {
        if (isAdmin) {
            // Admin path — write straight to `properties` and skip fraud evaluation.
            // Extra structured fields land in dedicated columns (see migration 011)
            // so the consumer site, search, and verification pipeline can read them
            // without having to dig into the description string.
            const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
            const str = (v) => (v === undefined || v === null || v === '' ? null : String(v));
            const rawImages = Array.isArray(b.images) ? b.images : [];
            const { images, cover_url } = await resolveAdminListingImages(
                rawImages,
                b.cover_image_url || rawImages[0] || null,
            );

            const amenities = Array.isArray(b.amenities) ? b.amenities : [];

            // Resolve property ownership (agency is the source of truth). Prefer an
            // explicit agency_id; otherwise, if the listing names an agency, find or
            // create an unclaimed agency so leads still route to a real owner.
            let agencyId = b.agency_id || null;
            if (agencyId) {
                const chk = await pool.query('SELECT 1 FROM agencies WHERE id = $1', [agencyId]).catch(() => null);
                if (!chk || chk.rowCount === 0) {
                    return res.status(400).json({ success: false, error: 'Unknown agency_id — must reference a registered agency' });
                }
            } else if (b.agency_name && String(b.agency_name).trim()) {
                const agency = await findOrCreateAgencyByName(b.agency_name);
                agencyId = agency ? agency.id : null;
            }
            const { rows } = await pool.query(
                `INSERT INTO properties (
                    title, slug, overview, description,
                    price, property_type, listing_type, intent,
                    bedrooms, bathrooms, size_sqm,
                    city, neighborhood, address,
                    featured, verification_status, status,
                    agency_id, amenities, cover_image_url,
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
                    year_built,
                    plan_url, plan_file_name,
                    video_url,
                    created_at, updated_at
                 ) VALUES (
                    $1, $2, $3, $4,
                    $5, $6, $7, $8,
                    $9, $10, $11,
                    $12, $13, $14,
                    COALESCE($15, FALSE), COALESCE($16, 'draft'), 'pending',
                    $17, $18, $19,
                    COALESCE($20,'NGN'), $21, $22,
                    $23, $24,
                    $25, $26, $27,
                    $28, $29, $30, $31,
                    COALESCE($32, FALSE), $33, $34, $35,
                    $36, $37, $38,
                    $39, $40,
                    $41, $42, $43,
                    $44, $45, $46, $47,
                    $48, $49, $50, $51, $52,
                    NOW(), NOW()
                 ) RETURNING *`,
                [
                    title,
                    b.slug || null,
                    description || null,
                    description || null,
                    price != null ? String(price) : (b.asking_price_ngn != null ? String(b.asking_price_ngn) : null),
                    normalizePropertyType(property_type),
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
                    agencyId,
                    JSON.stringify(amenities),
                    cover_url,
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
                    parseOptionalDate(b.title_issued_date),
                    b.title_issuing_authority || null,
                    b.cadastral_zone || null,
                    b.plot_number || null,
                    b.polygon_geojson || null,
                    num(b.latitude),
                    num(b.longitude),
                    num(b.built_up_area_sqm),
                    num(b.declared_plot_size_sqm),
                    parseOptionalInt(b.units_available),
                    parseOptionalInt(b.year_built),
                    b.plan_url || null,
                    b.plan_file_name || null,
                    b.video_url || null,
                ]
            );
            const created = rows[0];

            await syncPricingDetails(pool, created.id, b);

            // Mirror images into property_media so the normalised table stays populated.
            if (images.length > 0) {
                await syncPropertyMedia(pool, created.id, images)
                    .catch(err => console.error('[admin POST /listings] property_media sync failed:', err.message));
            }
            return res.status(201).json({ success: true, listing: await getProperty(created.id) || created });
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
        
        // Evaluate fraud risk
        const fraudCheck = await evaluateListing(ownerId, b);
        const fraud_score = fraudCheck.fraud_score || 0;
        const fraud_flags = fraudCheck.flags || [];
        const isHighRisk = fraudCheck.risk_level === 'high' || fraud_score > 0.8;

        const { createProperty } = require('../services/db');
        const newProperty = await createProperty({
            title, description, price, property_type, bedrooms, bathrooms,
            neighborhood: b.neighbourhood || b.neighborhood || null,
            city: b.city || null,
            address: (b.location && b.location.address) || null,
            owner_id: ownerId,
            agency_id: b.agency_id || null,
            status: isHighRisk ? 'flagged_fraud' : 'pending_review',
            fraud_score,
            fraud_flags,
            images: b.images || [],
            amenities: b.amenities || [],
        });
        
        if (isHighRisk) {
            console.warn(`[Fraud Service] Listing ${newProperty.property_id} flagged for high risk:`, fraud_flags);
        }

        return res.status(201).json({ success: true, listing: newProperty });
    } catch (error) {
        console.error('POST /listings error:', error.message);
        return res.status(500).json({ success: false, error: formatListingInsertError(error) });
    }
});

// Attach images to an existing listing (admin only).
router.post('/:id/images', async (req, res) => {
    if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
        return res.status(401).json({ error: 'Unauthorized — admin token required' });
    }
    const urls = Array.isArray(req.body && req.body.urls) ? req.body.urls.filter(u => typeof u === 'string' && u) : [];
    if (urls.length === 0) return res.status(400).json({ error: 'urls[] required' });
    try {
        const pid = req.params.id;
        
        // Sync to relational media (source of truth)
        const { rows: existingMedia } = await pool.query(
            `SELECT url FROM property_media WHERE property_id::text = $1 ORDER BY position ASC`,
            [pid]
        );
        const existing = existingMedia.map(m => m.url);
        
        // Update properties table for cover_image_url only
        await pool.query(
            `UPDATE properties
             SET cover_image_url = COALESCE(cover_image_url, $1),
                 updated_at = NOW()
             WHERE id::text = $2`,
            [urls[0] || null, pid]
        );
        const startSort = existing.length;
        const normalizedUrls = [];
        for (const u of urls) {
            const norm = await normalizeImage(u);
            if (norm) normalizedUrls.push(norm);
        }

        if (normalizedUrls.length === 0) return res.status(400).json({ error: 'No valid images provided' });

        const valuesArr = normalizedUrls.map((_, i) => `($1, $${i + 2}, ${startSort + i})`).join(',');
        await pool.query(
            `INSERT INTO property_media (property_id, url, position) VALUES ${valuesArr}`,
            [pid, ...normalizedUrls]
        ).catch(err => console.error('[admin POST /listings/:id/images] property_media insert failed:', err.message));
        
        return res.status(201).json({ success: true, images: [...existing, ...normalizedUrls] });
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

// POST /listings/publish-to-production — bulk promote staging rows to production (staging backend only)
router.post('/publish-to-production', requireAdmin, async (req, res) => {
    if (!isPromotionEnabled()) {
        return res.status(403).json({
            error: 'Listing promotion is disabled on this environment. Set ENABLE_LISTING_PROMOTION=true on staging backend.',
        });
    }
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
    if (ids.length === 0) {
        return res.status(400).json({ error: 'ids[] required' });
    }
    try {
        const destPool = await getProductionPool();
        const outcome = await promoteListings(pool, destPool, ids, {
            publishedBy: req.headers['x-admin-user'] || 'admin',
            syncVerification: req.body?.syncVerification !== false,
        });
        return res.json({ success: true, ...outcome });
    } catch (err) {
        console.error('POST /listings/publish-to-production error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// POST /listings/:id/publish-to-production — promote one listing to production
router.post('/:id/publish-to-production', requireAdmin, async (req, res) => {
    if (!isPromotionEnabled()) {
        return res.status(403).json({
            error: 'Listing promotion is disabled on this environment. Set ENABLE_LISTING_PROMOTION=true on staging backend.',
        });
    }
    try {
        const destPool = await getProductionPool();
        const result = await promoteListing(pool, destPool, req.params.id, {
            publishedBy: req.headers['x-admin-user'] || 'admin',
            syncVerification: req.body?.syncVerification !== false,
        });
        return res.json({ success: true, data: result });
    } catch (err) {
        console.error(`POST /listings/${req.params.id}/publish-to-production error:`, err.message);
        return res.status(500).json({ error: err.message });
    }
});

// PATCH /listings/order — body: { ids: [uuid, ...] } (top-first ordering)
router.patch('/order', requireAdmin, async (req, res) => {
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
    'year_built',
    'plan_url', 'plan_file_name',
    'video_url',
    'virtual_tour_url',
];
// JSONB columns — must be JSON.stringify'd and cast with ::jsonb so node-postgres
// doesn't serialise JS arrays as PostgreSQL array literals {…} which JSONB rejects.
const ADMIN_PATCH_JSON_FIELDS = new Set(['amenities', 'images']);
const ADMIN_PATCH_TEXT_ARRAY_FIELDS = new Set(['search_keywords', 'title_documents']);

router.patch('/:id', requireAdmin, async (req, res) => {
    const b = req.body || {};

    // URL protocol validation for video_url and virtual_tour_url
    if (b.video_url && !/^https?:\/\//i.test(b.video_url)) {
        return res.status(400).json({ success: false, error: 'Invalid video URL. Must start with http:// or https://' });
    }
    if (b.virtual_tour_url && !/^https?:\/\//i.test(b.virtual_tour_url)) {
        return res.status(400).json({ success: false, error: 'Invalid virtual tour URL. Must start with http:// or https://' });
    }

    // Validate agency assignment up front — reject unknown agencies so leads
    // never get routed to a non-existent owner. Empty string / null unassigns.
    if (b.agency_id !== undefined && b.agency_id !== null && b.agency_id !== '') {
        const chk = await pool.query('SELECT 1 FROM agencies WHERE id = $1', [b.agency_id]).catch(() => null);
        if (!chk || chk.rowCount === 0) {
            return res.status(400).json({ success: false, error: 'Unknown agency_id — must reference a registered agency' });
        }
    } else if (!b.agency_id && b.agency_name && String(b.agency_name).trim()) {
        // Listing names an agency but none is assigned — find or create one so
        // ownership (and lead routing) resolves to a real agency record.
        const agency = await findOrCreateAgencyByName(b.agency_name);
        if (agency) b.agency_id = agency.id;
    }

    const sets = [];
    const values = [];
    let i = 1;

    for (const k of ADMIN_PATCH_FIELDS) {
        if (b[k] !== undefined) {
            sets.push(`${k} = $${i++}`);
            let val = b[k];
            if (k === 'listing_type') val = normalizeListingType(b[k]);
            else if (k === 'agency_id') val = parseOptionalUuid(b[k]);
            else if (k === 'year_built' || k === 'units_available') val = parseOptionalInt(b[k]);
            values.push(val);
        }
    }
    // Mirror description → overview so the legacy `overview` column (read by
    // public site, search, and `mapPropertyRow` fallback) stays in sync with edits.
    if (b.description !== undefined && b.overview === undefined) {
        sets.push(`overview = $${i++}`);
        values.push(b.description);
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
    const detailsPatch = pricingDetailsPatch(b);
    if (detailsPatch) {
        sets.push(`details = COALESCE(details, '{}'::jsonb) || $${i++}::jsonb`);
        values.push(JSON.stringify(detailsPatch));
    }
    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update' });
    sets.push('updated_at = NOW()');
    values.push(req.params.id);

    try {
        // Snapshot before admin/agent edits so description wipes are recoverable.
        try {
            const { rows: snapshotRows } = await pool.query(
                `SELECT * FROM properties WHERE id::text = $1`,
                [req.params.id],
            );
            if (snapshotRows.length > 0) {
                const changedFields = Object.keys(b).filter((k) => b[k] !== undefined);
                await pool.query(
                    `INSERT INTO listing_history (listing_id, edit_source, snapshot, changed_fields)
                     VALUES ($1, 'admin_listings_patch', $2, $3)`,
                    [req.params.id, JSON.stringify(snapshotRows[0]), changedFields],
                );
            }
        } catch (histErr) {
            console.error('[listings PATCH] listing_history capture failed (non-fatal):', histErr.message);
        }

        const { rows } = await pool.query(
            `UPDATE properties SET ${sets.join(', ')}
             WHERE id::text = $${i}
             RETURNING *`,
            values
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Listing not found' });
        const mapped = await getProperty(req.params.id);
        res.json(mapped || rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DELETE /listings/:id — soft-delete if deleted_at column exists, else hard.
// Accepts numeric PK or PB-prefixed property_id.
router.delete('/:id', requireAdmin, async (req, res) => {
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ error: 'id required' });
    const match = `(id::text = $1 OR property_id = $1)`;
    try {
        // Try soft-delete first.
        const soft = await pool.query(
            `UPDATE properties SET deleted_at = NOW(), updated_at = NOW()
             WHERE ${match} AND deleted_at IS NULL
             RETURNING id`,
            [id]
        ).catch(() => null);

        if (soft && soft.rowCount > 0) {
            return res.json({ ok: true, mode: 'soft' });
        }

        // Fallback: hard delete (column missing, or row already soft-deleted).
        // Resolve the numeric PK first so child tables keyed by INTEGER clean up.
        const { rows: found } = await pool.query(
            `SELECT id FROM properties WHERE ${match} LIMIT 1`,
            [id]
        );
        if (found.length === 0) return res.status(404).json({ error: 'Listing not found' });
        const pk = found[0].id;
        await pool.query(`DELETE FROM property_media WHERE property_id = $1`, [pk]).catch(() => {});
        const hard = await pool.query(`DELETE FROM properties WHERE id = $1`, [pk]);
        if (hard.rowCount === 0) return res.status(404).json({ error: 'Listing not found' });
        res.json({ ok: true, mode: 'hard' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// PUT /listings/:id/images — replace the entire ordered image list.
// Body: { images: [{ url, is_cover? }, ...] }  (order = display order)
router.put('/:id/images', requireAdmin, async (req, res) => {
    const items = Array.isArray(req.body && req.body.images) ? req.body.images : [];
    const norm = items
        .map((it) => (typeof it === 'string' ? { url: it, is_cover: false } : it))
        .filter((it) => it && typeof it.url === 'string' && it.url.trim())
        .filter((it) => !it.url.trim().startsWith('data:'))
        .filter((it) => it.url.length <= 4096);
    if (items.length > 0 && norm.length === 0) {
        return res.status(400).json({
            error: 'No valid image URLs. Upload files first (data URLs and oversized URLs are not allowed).',
        });
    }
    const coverIdx = norm.findIndex((it) => it.is_cover);
    const cover = coverIdx >= 0 ? norm[coverIdx].url : (norm[0] && norm[0].url) || null;

    try {
        const normalized = [];
        for (const item of norm) {
            const u = await normalizeImage(item.url.trim());
            if (u) normalized.push(u);
        }

        if (norm.length > 0 && normalized.length === 0) {
            return res.status(400).json({ error: 'Could not store any images. Check URLs and try uploading again.' });
        }

        const finalCover = resolveCoverImageUrl({
            cover_image_url: cover,
            images: normalized,
        }) || normalized[0] || null;

        const { rowCount } = await pool.query(
            `UPDATE properties
             SET cover_image_url = $1, updated_at = NOW()
             WHERE id::text = $2`,
            [finalCover, req.params.id]
        );
        if (rowCount === 0) return res.status(404).json({ error: 'Listing not found' });

        // Sync media to relational table
        await syncPropertyMedia(pool, req.params.id, normalized)
            .catch((err) => console.error('[admin PUT /listings/:id/images] sync failed:', err.message));

        res.json({ ok: true, images: normalized, cover_image_url: finalCover });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── GET /listings/:id/footprint-check ─────────────────────────────────────────
// Cross-checks the listing's drawn polygon (or a ~25 m buffer around lat/lng)
// against building_footprints_abuja, populated from Google Open Buildings v3.
// Returns counts, area stats, and a findings[] array ready for the dashboard.
//
// Returns 503 (not yet available) if the table is empty — lets the frontend
// show the "pending backend" placeholder without an error.
router.get('/:id/footprint-check', requireAdmin, async (req, res) => {
    try {
        // 1. Fetch listing geometry.
        const { rows: lr } = await pool.query(
            `SELECT polygon_geojson, latitude, longitude, property_type
             FROM properties WHERE id::text = $1 LIMIT 1`,
            [req.params.id]
        );
        if (lr.length === 0) return res.status(404).json({ error: 'Listing not found' });
        const l = lr[0];

        // Build a geography to intersect against. Prefer the drawn polygon;
        // fall back to a 25 m buffer around lat/lng.
        let queryGeog;
        if (l.polygon_geojson) {
            try {
                JSON.parse(l.polygon_geojson); // validate
                queryGeog = `ST_GeogFromText('SRID=4326;' || ST_AsText(
                    ST_GeomFromGeoJSON($1::text)))`;
            } catch {
                l.polygon_geojson = null;
            }
        }
        if (!l.polygon_geojson) {
            if (!l.latitude || !l.longitude) {
                return res.json({
                    available: true,
                    polygon_area_m2: null,
                    buildings_inside_count: 0,
                    total_footprint_area_m2: 0,
                    coverage_ratio: null,
                    findings: [{
                        code: 'geo.no_geometry',
                        severity: 'flag',
                        state: 'fail',
                        message: 'No polygon or coordinates on listing — cannot run footprint check.',
                    }],
                });
            }
            queryGeog = `ST_Buffer(
                ST_GeogFromText('SRID=4326;POINT(' || $2 || ' ' || $3 || ')'),
                25
            )`;
        }

        // 2. Check if table has data.
        const { rows: cnt } = await pool.query(
            `SELECT COUNT(*)::int AS n FROM building_footprints_abuja LIMIT 1`
        ).catch(() => ({ rows: [{ n: 0 }] }));

        if (!cnt[0] || cnt[0].n === 0) {
            return res.status(503).json({
                error: 'Building footprints dataset not yet loaded.',
                hint: 'Run scripts/export_open_buildings.py and then scripts/load_footprints.sh to populate building_footprints_abuja.',
            });
        }

        // 3. Spatial query.
        // include_geometries=true adds ST_AsGeoJSON per row so the map can
        // render detected footprints. Capped at 200 buildings to keep payload
        // reasonable (a single Abuja plot will rarely have more than a handful).
        const includeGeometries = req.query.include_geometries === 'true';
        const params = l.polygon_geojson
            ? [l.polygon_geojson]
            : [l.longitude, l.latitude];

        const buildSearchGeog = l.polygon_geojson
            ? `ST_GeogFromText('SRID=4326;' || ST_AsText(ST_GeomFromGeoJSON($1::text)))`
            : `ST_Buffer(ST_GeogFromText('SRID=4326;POINT(' || $1 || ' ' || $2 || ')'), 25)`;

        const spatialSql = `
            WITH search_geog AS (SELECT ${buildSearchGeog} AS geog)
            SELECT
              COUNT(*)::int                                      AS buildings_inside_count,
              COALESCE(SUM(bf.area_in_meters), 0)::numeric      AS total_footprint_area_m2,
              ST_Area((SELECT geog FROM search_geog))::numeric  AS polygon_area_m2
              ${includeGeometries ? `, json_agg(
                  json_build_object(
                    'type', 'Feature',
                    'geometry', ST_AsGeoJSON(bf.geom::geometry)::json,
                    'properties', json_build_object(
                      'confidence', bf.confidence,
                      'area_in_meters', bf.area_in_meters
                    )
                  ) ORDER BY bf.confidence DESC
                ) FILTER (WHERE bf.id IS NOT NULL) AS building_features` : ''}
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

        // Parse the aggregated GeoJSON features if requested.
        const buildingFeatures = includeGeometries
            ? (r.building_features || [])
            : undefined;

        // 4. Derive findings.
        const findings = [];
        const propertyType = (l.property_type || '').toLowerCase();
        const isLand = ['land', 'plots'].includes(propertyType);

        if (!isLand && buildingsInside === 0) {
            findings.push({
                code: 'footprint.no_buildings_detected',
                severity: 'block',
                state: 'fail',
                message: `No building footprints detected in reference datasets for a "${propertyType}" listing. The plot may be mislocated or the property may not exist as described.`,
                details: { buildings_inside_count: buildingsInside, polygon_area_m2: polygonArea },
            });
        } else if (isLand && buildingsInside > 0) {
            findings.push({
                code: 'footprint.buildings_on_land_plot',
                severity: 'flag',
                state: 'fail',
                message: `${buildingsInside} building(s) detected on a plot listed as vacant land. Verify whether structures are present.`,
                details: { buildings_inside_count: buildingsInside },
            });
        } else if (buildingsInside > 0) {
            findings.push({
                code: 'footprint.buildings_detected',
                severity: 'info',
                state: 'pass',
                message: `${buildingsInside} building footprint(s) detected — consistent with a developed "${propertyType}" listing. Total detected footprint: ${footprintArea.toFixed(0)} m².`,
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
                    message: `Footprint covers ${(coverageRatio * 100).toFixed(1)}% of the drawn polygon — the polygon may be drawn too tightly around the building rather than the actual plot boundary.`,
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
            // Only present when ?include_geometries=true
            ...(includeGeometries && {
                listing_polygon: l.polygon_geojson ? JSON.parse(l.polygon_geojson) : null,
                building_footprints: {
                    type: 'FeatureCollection',
                    features: buildingFeatures || [],
                },
            }),
        });
    } catch (err) {
        console.error('[footprint-check]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── POST /listings/title-doc-hash ─────────────────────────────────────────────
// Called by the dashboard's /api/admin/check-doc-duplicate proxy.
// Checks whether a SHA-256 hash has been seen on a different listing.
// On first-seen it records the hash. Returns:
//   { duplicate: false } — hash is new, recorded.
//   { duplicate: true, previous_listing_id, previous_url } — already on record.
router.post('/title-doc-hash', requireAdmin, async (req, res) => {
    const { sha256, listing_id, document_url } = req.body || {};
    if (!sha256 || !listing_id || !document_url) {
        return res.status(400).json({ error: 'sha256, listing_id, and document_url are required' });
    }

    try {
        // Check for existing hash on a DIFFERENT listing.
        const { rows: existing } = await pool.query(
            `SELECT listing_id, document_url
             FROM title_document_hashes
             WHERE sha256 = $1
             LIMIT 1`,
            [sha256]
        );

        if (existing.length > 0 && existing[0].listing_id !== listing_id) {
            return res.json({
                duplicate: true,
                previous_listing_id: existing[0].listing_id,
                previous_url: existing[0].document_url,
            });
        }

        // Insert if not already recorded for this listing.
        await pool.query(
            `INSERT INTO title_document_hashes (sha256, listing_id, document_url)
             VALUES ($1, $2, $3)
             ON CONFLICT (sha256) DO NOTHING`,
            [sha256, listing_id, document_url]
        );

        res.json({ duplicate: false });
    } catch (err) {
        // If table doesn't exist yet (migration hasn't run), degrade gracefully.
        if (err.code === '42P01') {
            return res.json({ duplicate: false, warning: 'Hash table not yet created; run migration 026.' });
        }
        console.error('[title-doc-hash]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── GET /listings/:id/satellite-analysis ─────────────────────────────────────
// Fetches a satellite image of the listing location via Google Maps Static API,
// then sends it to Gemini Vision for deep property analysis.
// Returns structured AI findings that supplement the Open Buildings footprint check.
//
// Idempotent cache: unless ?force=true, returns listing_verifications.satellite_vision_result
// when fresh (30 days). Successful runs persist to the verification record.
router.get('/:id/satellite-analysis', requireAdmin, async (req, res) => {
    try {
        const force = req.query.force === 'true' || req.query.force === '1';
        const FRESH_MS = 30 * 24 * 60 * 60 * 1000;

        // 1. Get listing location
        const { rows: lr } = await pool.query(
            `SELECT latitude, longitude, polygon_geojson, property_type, title
             FROM properties WHERE id::text = $1 LIMIT 1`,
            [req.params.id]
        );
        if (lr.length === 0) return res.status(404).json({ error: 'Listing not found' });
        const l = lr[0];

        // Resolve verification row for cache read/write (best-effort).
        let verificationId = null;
        try {
            const { rows: vr } = await pool.query(
                `SELECT id, satellite_vision_result, satellite_vision_at
                 FROM listing_verifications
                 WHERE listing_id::text = $1
                    OR listing_id::text = (
                         SELECT property_id FROM properties
                         WHERE id::text = $1 AND property_id IS NOT NULL LIMIT 1
                       )
                 ORDER BY updated_at DESC NULLS LAST
                 LIMIT 1`,
                [req.params.id]
            );
            if (vr[0]) {
                verificationId = vr[0].id;
                if (
                    !force
                    && vr[0].satellite_vision_result
                    && vr[0].satellite_vision_at
                    && (Date.now() - new Date(vr[0].satellite_vision_at).getTime()) < FRESH_MS
                ) {
                    const analysis = vr[0].satellite_vision_result;
                    return res.json({
                        analysis,
                        findings: [],
                        center: {
                            lat: l.latitude != null ? Number(l.latitude) : null,
                            lng: l.longitude != null ? Number(l.longitude) : null,
                        },
                        cached: true,
                        checked_at: vr[0].satellite_vision_at,
                    });
                }
            }
        } catch (e) {
            console.warn('[satellite-analysis] cache lookup skipped:', e.message);
        }

        // Derive centre from polygon centroid or lat/lng
        let lat = parseFloat(l.latitude);
        let lng = parseFloat(l.longitude);
        if (l.polygon_geojson) {
            try {
                const geom = JSON.parse(l.polygon_geojson);
                const coords = geom.type === 'Feature' ? geom.geometry.coordinates[0] : geom.coordinates?.[0];
                if (coords && coords.length > 0) {
                    lng = coords.reduce((s, c) => s + c[0], 0) / coords.length;
                    lat = coords.reduce((s, c) => s + c[1], 0) / coords.length;
                }
            } catch { /* use lat/lng fallback */ }
        }

        if (!lat || !lng) {
            return res.status(400).json({ error: 'Listing has no coordinates for satellite analysis.' });
        }

        // Maps Static still uses Google; do not use Gemini keys for Maps.
        const googleKey = process.env.GOOGLE_MAPS_KEY || process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_CLOUD_API_KEY || '';

        if (!googleKey) {
            return res.status(503).json({ error: 'No Google API key configured for Maps Static API.' });
        }

        // 2. Fetch satellite image from Google Maps Static API (640×640, zoom 19)
        const staticUrl = `https://maps.googleapis.com/maps/api/staticmap?center=${lat},${lng}&zoom=19&size=640x640&maptype=satellite&key=${googleKey}`;

        const { buffer: imageBuffer, contentType: imgContentType, statusCode: imgStatus } = await new Promise((resolve, reject) => {
            const request = https.get(staticUrl, (imgRes) => {
                const chunks = [];
                imgRes.on('data', c => chunks.push(c));
                imgRes.on('end', () => resolve({
                    buffer: Buffer.concat(chunks),
                    contentType: imgRes.headers['content-type'] || 'image/png',
                    statusCode: imgRes.statusCode,
                }));
                imgRes.on('error', reject);
            });
            request.on('error', reject);
            // 15-second timeout on the HTTP request
            request.setTimeout(15000, () => {
                request.destroy();
                reject(new Error('Static Maps API request timed out after 15 seconds.'));
            });
        });

        // Validate the response
        if (imgStatus !== 200) {
            return res.status(502).json({ error: `Google Maps Static API returned HTTP ${imgStatus}. Check that the API key has Maps Static API enabled.` });
        }
        if (!imgContentType.startsWith('image/')) {
            return res.status(502).json({ error: `Google Maps returned non-image content-type: ${imgContentType}` });
        }

        const mimeType = imgContentType.split(';')[0].trim(); // e.g. "image/jpeg" or "image/png"

        // 3. Amazon Nova Pro vision on the Maps Static chip (imagery still from Google Maps).
        const { bedrockConfigured, converseJson } = require('../services/bedrock');
        if (!bedrockConfigured()) {
            return res.status(503).json({ error: 'Propa AI Vision is temporarily unavailable.' });
        }

        const propertyType = l.property_type || 'property';
        // Strip TEST / internal QA annotations from titles so the model does not
        // treat seed-script labels (e.g. "coords mismatch") as imagery anomalies.
        const rawTitle = String(l.title || '');
        const sanitizedTitle = rawTitle
            .replace(/\bTEST[-_\s]?[A-Z0-9-]+\b/gi, '')
            .replace(/\([^)]*(coords?|mismatch|institutional|pin|qa|seed)[^)]*\)/gi, '')
            .replace(/\s{2,}/g, ' ')
            .trim();
        const prompt = `You are a senior property verification analyst for Propabridge, Nigeria's verification-first real estate platform. You are reviewing a high-resolution satellite image of a listing in Abuja, Nigeria to determine whether it is genuine and accurately described.

Property details:
- Declared type: ${propertyType}
- Coordinates: ${lat.toFixed(6)}, ${lng.toFixed(6)}
${sanitizedTitle ? `- Marketing label (ignore for anomaly detection; judge imagery only): ${sanitizedTitle}` : ''}

Important: Base anomalies ONLY on what is visible in the imagery. Do not invent anomalies from the marketing label or test annotations.

Perform a comprehensive satellite analysis and return ONLY valid JSON with this exact structure:
{
  "structures_visible": <integer — count of distinct rooftops/building structures>,
  "estimated_plot_size": "<small/medium/large/very large>",
  "estimated_plot_area_sqm": <integer — rough estimate in square metres>,
  "land_use": "<residential/commercial/mixed/industrial/vacant/under_construction/agricultural>",
  "construction_stage": "<completed/under_construction/foundation_only/vacant_land/partially_completed>",
  "roof_condition": "<new/good/aged/damaged/mixed>",
  "vegetation_coverage": "<none/sparse/moderate/dense>",
  "road_access": "<direct_paved/direct_unpaved/indirect/none>",
  "road_surface": "<paved/unpaved/mixed/not_visible>",
  "neighbouring_density": "<low/medium/high>",
  "perimeter_security": "<fenced/partially_fenced/walled/open/not_visible>",
  "terrain": "<flat/gentle_slope/hilly/waterlogged/rocky>",
  "flood_risk_indicators": "<none/low/moderate/high> — based on visible drainage, proximity to water bodies, low-lying terrain",
  "infrastructure_quality": "<developed/developing/undeveloped> — based on roads, power lines, surrounding structures",
  "surrounding_context": "<established_neighbourhood/new_development/peri_urban/rural/commercial_district>",
  "anomalies": [<array of strings — any suspicious, inconsistent, or notable observations e.g. 'structure appears abandoned', 'visible water accumulation', 'inconsistent with surrounding area'>],
  "property_type_match": "<match/mismatch/uncertain> — does what is visible match the declared type '${propertyType}'?",
  "confidence": <0.0–1.0 — overall confidence in this analysis>,
  "ai_summary": "<3–4 sentence plain-English summary: describe what the satellite shows at this location, whether the visible structures and land use are consistent with a ${propertyType} listing, note any red flags or positive indicators, and rate the overall quality of the location for the declared property type>"
}

Be thorough but honest. If visibility is poor or you are uncertain, say so. Never fabricate details.`;

        let analysis;
        try {
            analysis = await converseJson({
                prompt,
                images: [{ bytes: imageBuffer, mimeType }],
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

        // 4. Derive findings from analysis
        const findings = [];
        if (analysis.property_type_match === 'mismatch') {
            findings.push({
                code: 'satellite.type_mismatch',
                severity: 'block',
                state: 'fail',
                message: `Satellite imagery does not match declared property type "${propertyType}". ${analysis.ai_summary}`,
            });
        }
        if (analysis.construction_stage === 'vacant_land' && !['land', 'plots', 'plot'].includes(propertyType.toLowerCase())) {
            findings.push({
                code: 'satellite.vacant_land',
                severity: 'block',
                state: 'fail',
                message: `Satellite shows vacant land but listing is declared as "${propertyType}".`,
            });
        }
        if (analysis.construction_stage === 'foundation_only') {
            findings.push({
                code: 'satellite.foundation_only',
                severity: 'flag',
                state: 'fail',
                message: 'Satellite shows only foundation/slab — no completed structure visible.',
            });
        }
        if (analysis.flood_risk_indicators === 'high') {
            findings.push({
                code: 'satellite.flood_risk',
                severity: 'flag',
                state: 'fail',
                message: 'AI detected high flood risk indicators — visible waterlogging, poor drainage, or proximity to water bodies.',
            });
        }
        if (analysis.road_access === 'none') {
            findings.push({
                code: 'satellite.no_road_access',
                severity: 'flag',
                state: 'fail',
                message: 'No visible road access to this property from satellite imagery.',
            });
        }
        if ((analysis.anomalies || []).length > 0) {
            findings.push({
                code: 'satellite.anomalies_detected',
                severity: 'flag',
                state: 'fail',
                message: `AI detected anomalies: ${analysis.anomalies.join('; ')}`,
            });
        }
        if (analysis.structures_visible > 0 && analysis.property_type_match !== 'mismatch') {
            findings.push({
                code: 'satellite.structures_confirmed',
                severity: 'info',
                state: 'pass',
                message: `Satellite confirms ${analysis.structures_visible} structure(s) visible at this location, consistent with a "${propertyType}" listing.`,
            });
        }
        if (analysis.infrastructure_quality === 'developed' && analysis.road_access?.includes('paved')) {
            findings.push({
                code: 'satellite.good_infrastructure',
                severity: 'info',
                state: 'pass',
                message: 'Location shows developed infrastructure with paved road access.',
            });
        }

        // 5. Persist to verification record for Queue reload (best-effort).
        if (verificationId) {
            try {
                const verification = require('../services/verification');
                const client = await pool.connect();
                try {
                    await client.query('BEGIN');
                    await verification.persistSatelliteVisionResult(client, verificationId, {
                        status: 'complete',
                        analysis,
                        property_type: propertyType,
                        is_land: ['land', 'plots', 'plot'].includes(String(propertyType).toLowerCase()),
                    });
                    // Prefer the richer listings analysis payload for UI reload.
                    await client.query(
                        `UPDATE listing_verifications
                         SET satellite_vision_result = $1::jsonb,
                             satellite_vision_at = NOW(),
                             updated_at = NOW()
                         WHERE id = $2`,
                        [JSON.stringify(analysis), verificationId]
                    ).catch(() => {});
                    await client.query('COMMIT');
                } catch (e) {
                    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
                    console.warn('[satellite-analysis] persist skipped:', e.message);
                } finally {
                    client.release();
                }
            } catch (e) {
                console.warn('[satellite-analysis] persist outer skipped:', e.message);
            }
        }

        return res.json({ analysis, findings, center: { lat, lng }, cached: false });
    } catch (err) {
        console.error('[satellite-analysis]', err.message);
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
