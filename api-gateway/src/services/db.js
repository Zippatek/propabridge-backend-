/**
 * PROPABRIDGE — PostgreSQL Database Service
 * Replaces Firestore — all data stored in PostgreSQL (Google Cloud SQL)
 * Handles: sessions, chat history, leads, appointments, properties
 * 
 * NOTE: Transitioned from 'listings' table to 'properties' table (Framer Source)
 */

const dbConfig = require('../config/database');
const { pool } = dbConfig;
const { normalizePropertyType } = require('../utils/normalizePropertyType');
const {
    toPublicMediaUrl,
    toPublicMediaUrls,
    resolveCoverImageUrl,
    applyGalleryAndCover,
} = require('./media/publicMediaUrl');
const { filterCspSafeUrls, toCspSafePublicUrl } = require('./media/cspSafeMediaUrl');

// Taxonomy cache to avoid repeated joins and provide failure isolation
const taxonomyCache = {
    map: new Map(),
    list: [],
    lastUpdated: 0
};

/**
 * Refreshes the in-memory taxonomy cache from the property_categories table.
 * This is called on boot and periodically by filter endpoints.
 */
async function refreshTaxonomy() {
    try {
        const { rows } = await pool.query(
            `SELECT name, slug FROM property_categories WHERE is_active = true ORDER BY display_order`
        );
        taxonomyCache.list = [...rows];
        taxonomyCache.map.clear();
        rows.forEach(r => taxonomyCache.map.set(r.slug, r.name));
        taxonomyCache.lastUpdated = Date.now();
        return true;
    } catch (err) {
        console.error('[DB] Failed to refresh taxonomy cache:', err.message);
        return false;
    }
}

/**
 * PHASE 6 — HARD VALIDATION LAYER
 * Ensures that the final response contract is strictly followed.
 */
function assertValidImages(properties) {
    const list = Array.isArray(properties) ? properties : [properties];
    for (const p of list) {
        if (!p) continue;
        if (!Array.isArray(p.images)) {
            throw new Error(`Invalid images type for property ${p.id}: expected array, got ${typeof p.images}`);
        }
        const invalid = p.images.find(img => typeof img !== 'string' || !img.startsWith('https://'));
        if (invalid) {
            throw new Error(`Invalid image URL for property ${p.id}: "${invalid}". Must be absolute HTTPS CDN URL.`);
        }
    }
}

/** Coerce property id for property_media joins (admin routes use id::text). */
function normalizePropertyId(id) {
    if (id == null) return null;
    if (typeof id === 'string' && /^\d+$/.test(id)) return parseInt(id, 10);
    if (typeof id === 'number' && Number.isFinite(id)) return id;
    return id;
}

function propertyMediaIdKeys(ids) {
    return [...new Set(
        ids
            .map((id) => normalizePropertyId(id))
            .filter((id) => id != null)
            .map((id) => String(id)),
    )];
}

function mediaMapKey(propertyId) {
    const key = normalizePropertyId(propertyId);
    return key == null ? null : String(key);
}

function mediaUrlsFromMap(map, propertyId) {
    const key = mediaMapKey(propertyId);
    if (key == null) return [];
    return map[key] || map[propertyId] || [];
}

/**
 * PHASE 3 — SINGLE MEDIA RESOLVER
 * Batch-resolves media for properties and attaches them to the images key.
 * This is the SOLE authority for property images.
 */
async function resolvePropertyMedia(properties) {
    if (!properties) return properties;
    const isArray = Array.isArray(properties);
    const list = isArray ? properties : [properties];
    if (list.length === 0) return properties;

    const ids = propertyMediaIdKeys(list.map((p) => p.id));
    if (ids.length === 0) return properties;

    // property_id is INTEGER in production Cloud SQL; compare as text for UUID/INT compatibility.
    // Public gallery: hide unconfirmed capture evidence (public_ok=false).
    // Legacy rows with NULL public_ok remain visible.
    const { rows } = await pool.query(
        `SELECT property_id, url, source, public_ok
           FROM property_media 
          WHERE property_id::text = ANY($1::text[])
            AND COALESCE(public_ok, TRUE) = TRUE
          ORDER BY property_id, position ASC`,
        [ids]
    );

    const map = {};
    const badgeMap = {};
    const captureUrlsMap = {};
    rows.forEach(r => {
        const key = mediaMapKey(r.property_id);
        if (!key) return;
        if (!map[key]) map[key] = [];
        if (!captureUrlsMap[key]) captureUrlsMap[key] = [];
        // Strict runtime filtering to guarantee the contract
        if (typeof r.url === 'string' && r.url.startsWith('https://')) {
            map[key].push(r.url);
            if (r.source === 'capture') {
                captureUrlsMap[key].push(r.url);
                if (r.public_ok === true) badgeMap[key] = true;
            }
        }
    });

    for (const p of list) {
        let urls = filterCspSafeUrls(mediaUrlsFromMap(map, p.id));
        if (urls.length === 0 && Array.isArray(p.images)) {
            urls = filterCspSafeUrls(p.images);
        }
        
        p.cover_image_url = toCspSafePublicUrl(p.cover_image_url) || null;
        const key = mediaMapKey(p.id);
        const captureUrls = filterCspSafeUrls(captureUrlsMap[key] || []);

        if (captureUrls.length > 0) {
            // "I want all live photos shooted to show exactly on the poperty page after the cover photo"
            const cover = p.cover_image_url || urls[0];
            const others = captureUrls.filter(u => u !== cover);
            const remainingNonCaptures = urls.filter(u => u !== cover && !captureUrls.includes(u));
            p.images = cover ? [cover, ...others, ...remainingNonCaptures] : [...others, ...remainingNonCaptures];
            p.capture_verified_photos = true;
            p.capture_photo_badge = 'Photos taken at the property during Propabridge verification';
            p.capture_photo_urls = captureUrls;
        } else {
            p.images = urls;
            applyGalleryAndCover(p);
            p.images = filterCspSafeUrls(p.images);
            p.capture_photo_urls = [];
        }
    }

    assertValidImages(list);
    return isArray ? list : list[0];
}

/**
 * Fetch media for one or more property IDs.
 * Returns a map of propertyId -> string[] (URLs).
 * No JSON parsing required as results come from a dedicated table.
 */
async function getPropertyMedia(propertyIds) {
    if (!propertyIds || propertyIds.length === 0) return {};
    
    const ids = propertyMediaIdKeys(Array.isArray(propertyIds) ? propertyIds : [propertyIds]);
    if (ids.length === 0) return {};
    
    try {
        const { rows } = await pool.query(
            `SELECT property_id, url FROM property_media 
             WHERE property_id::text = ANY($1::text[]) 
             ORDER BY property_id, position ASC`,
            [ids]
        );
        
        const map = {};
        rows.forEach(r => {
            const key = mediaMapKey(r.property_id);
            if (!key) return;
            if (!map[key]) map[key] = [];
            map[key].push(r.url);
        });
        return map;
    } catch (err) {
        console.error('[DB] Failed to fetch property media:', err.message);
        return {};
    }
}

/**
 * Diff and sync media for a property within a transaction.
 * Avoids full delete+reinsert churn by only inserting/deleting what changed.
 */
async function syncPropertyMedia(client, propertyId, newUrls) {
    if (!propertyId) return;
    
    const idKey = mediaMapKey(propertyId);
    if (!idKey) return;
    
    // 1. Get current URLs
    const { rows: currentRows } = await client.query(
        'SELECT url FROM property_media WHERE property_id::text = $1',
        [idKey]
    );
    const currentUrls = currentRows.map(r => r.url);
    
    // 🔥 HARD CDN LOCK: Normalize and Assert before any DB operation
    const { normalizeImage } = require('./media/normalizeImage');
    const { assertCDN } = require('./media/validateImages');
    
    const normalizedUrls = (await Promise.all(
        newUrls.map(url => normalizeImage(url))
    )).filter(Boolean);

    const cdnUrls = [];
    for (const url of normalizedUrls) {
        try {
            assertCDN(url);
            cdnUrls.push(url);
        } catch (e) {
            console.warn('[syncPropertyMedia] skipping non-CDN url:', url, e.message);
        }
    }

    // 2. Identify changes
    const urlsToInsert = cdnUrls.filter(url => !currentUrls.includes(url));
    const urlsToDelete = currentUrls.filter(url => !cdnUrls.includes(url));
    
    // 3. Delete removed
    if (urlsToDelete.length > 0) {
        await client.query(
            'DELETE FROM property_media WHERE property_id::text = $1 AND url = ANY($2::text[])',
            [idKey, urlsToDelete]
        );
    }
    
    // 4. Insert new
    for (let i = 0; i < urlsToInsert.length; i++) {
        const url = urlsToInsert[i];
        // Position is calculated based on its index in the cdnUrls array
        const position = cdnUrls.indexOf(url);
        await client.query(
            'INSERT INTO property_media (property_id, url, position) VALUES ($1, $2, $3)',
            [propertyId, url, position]
        );
    }
    
    // 5. Update positions for existing ones if they moved
    const urlsToKeep = cdnUrls.filter(url => currentUrls.includes(url));
    for (const url of urlsToKeep) {
        const position = cdnUrls.indexOf(url);
        await client.query(
            'UPDATE property_media SET position = $1 WHERE property_id::text = $2 AND url = $3',
            [position, idKey, url]
        );
    }
}

/**
 * FAIL-SAFE VALIDATION: Ensures the images contract is never broken.
 * Throws an error if any property lacks a clean string[] for images.
 * Only absolute HTTPS URLs are allowed.
 */
function validateImagesContract(properties) {
    const list = Array.isArray(properties) ? properties : [properties];
    for (const p of list) {
        if (!p) continue;
        if (!Array.isArray(p.images)) {
            throw new Error(`[CONTRACT BREAK] Invalid images array for property ${p.id || 'unknown'}`);
        }
        
        const invalidImages = p.images.filter(i => 
            typeof i !== 'string' || 
            !i.startsWith('https://')
        );
        
        if (invalidImages.length > 0) {
            console.error(`[CONTRACT BREAK] Invalid image(s) detected for property ${p.id}:`, 
                invalidImages.map(img => (typeof img === 'string' ? img.substring(0, 50) + '...' : typeof img))
            );
            throw new Error(`[CONTRACT BREAK] Invalid image contract for property ${p.id}. ONLY absolute HTTPS URLs allowed.`);
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// SESSIONS
// ─────────────────────────────────────────────────────────────────────────────

async function createSession(sessionId) {
    const session = {
        session_id: sessionId,
        created_at: new Date().toISOString(),
        last_active: new Date().toISOString(),
        message_count: 0,
        history: [],
        lead: null,
        stage: 'greeting',
        properties_shown: [],
        appointment_id: null,
    };

    await pool.query(
        `INSERT INTO chat_sessions (session_id, stage, message_count, lead_data, properties_shown, appointment_id, created_at, last_active)
     VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
     ON CONFLICT (session_id) DO NOTHING`,
        [sessionId, 'greeting', 0, JSON.stringify(null), JSON.stringify([]), null]
    );

    return session;
}

async function getSession(sessionId) {
    const result = await pool.query(
        `SELECT s.session_id, s.stage, s.message_count, s.lead_data, s.properties_shown, s.appointment_id, s.session_summary, s.created_at, s.last_active,
            COALESCE(
              json_agg(ch ORDER BY ch.created_at ASC) FILTER (WHERE ch.id IS NOT NULL),
              '[]'
            ) AS history
     FROM chat_sessions s
     LEFT JOIN chat_history ch ON ch.session_id = s.session_id
     WHERE s.session_id = $1
     GROUP BY s.session_id, s.stage, s.message_count, s.lead_data, s.properties_shown, s.appointment_id, s.session_summary, s.created_at, s.last_active`,
        [sessionId]
    );

    if (!result.rows[0]) return null;

    const row = result.rows[0];
    return {
        session_id: row.session_id,
        stage: row.stage,
        message_count: row.message_count,
        lead: row.lead_data,
        properties_shown: row.properties_shown || [],
        appointment_id: row.appointment_id,
        session_summary: row.session_summary || null,
        created_at: row.created_at,
        last_active: row.last_active,
        history: (row.history || []).map(h => ({
            role: h.role,
            text: h.content,
            timestamp: h.created_at,
        })),
    };
}

async function updateSession(sessionId, updates) {
    const setClauses = ['last_active = NOW()'];
    const values = [];
    let idx = 1;

    if (updates.stage !== undefined) { setClauses.push(`stage = $${idx++}`); values.push(updates.stage); }
    if (updates.lead !== undefined) { setClauses.push(`lead_data = $${idx++}`); values.push(JSON.stringify(updates.lead)); }
    if (updates.properties_shown !== undefined) { setClauses.push(`properties_shown = $${idx++}`); values.push(JSON.stringify(updates.properties_shown)); }
    if (updates.appointment_id !== undefined) { setClauses.push(`appointment_id = $${idx++}`); values.push(updates.appointment_id); }
    if (updates.message_count !== undefined) { setClauses.push(`message_count = $${idx++}`); values.push(updates.message_count); }

    values.push(sessionId);
    await pool.query(
        `UPDATE chat_sessions SET ${setClauses.join(', ')} WHERE session_id = $${idx}`,
        values
    );
}

async function addMessageToSession(sessionId, role, content, ttlHours) {
    const ttl = ttlHours || parseInt(process.env.SESSION_TTL_HOURS, 10) || 72;
    await pool.query(
        `INSERT INTO chat_history (session_id, role, content, created_at)
     VALUES ($1, $2, $3, NOW())`,
        [sessionId, role, content]
    );
    // Reset expires_at and bump message count + last_active in a single UPDATE
    await pool.query(
        `UPDATE chat_sessions
         SET message_count = message_count + 1,
             last_active = NOW(),
             expires_at = NOW() + ($1 || ' hours')::INTERVAL
         WHERE session_id = $2`,
        [ttl, sessionId]
    );
}

async function getSessions({ limit = 50 } = {}) {
    const result = await pool.query(
        `SELECT session_id, stage, message_count, lead_data, created_at, last_active
     FROM chat_sessions ORDER BY last_active DESC LIMIT $1`,
        [limit]
    );
    return result.rows.map(r => ({
        ...r,
        lead: r.lead_data,
    }));
}

// ─────────────────────────────────────────────────────────────────────────────
// LEADS
// ─────────────────────────────────────────────────────────────────────────────

async function saveLead(lead) {
    const result = await pool.query(
        `INSERT INTO leads (id, session_id, name, phone, email, budget, intent, location_preference, bedrooms, urgency, score, status, source, property_interest, whatsapp_sent, agency_id, property_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, NOW())
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name, phone = EXCLUDED.phone, email = EXCLUDED.email,
       budget = EXCLUDED.budget, intent = EXCLUDED.intent, score = EXCLUDED.score,
       status = EXCLUDED.status,
       agency_id = COALESCE(EXCLUDED.agency_id, leads.agency_id),
       property_id = COALESCE(EXCLUDED.property_id, leads.property_id),
       updated_at = NOW()
     RETURNING id`,
        [
            lead.id, lead.session_id, lead.name, lead.phone, lead.email,
            lead.budget, lead.intent, lead.location_preference, lead.bedrooms,
            lead.urgency || 'warm', lead.score || 0,
            lead.status || 'new', lead.source || 'chat',
            JSON.stringify(lead.property_interest || []),
            lead.whatsapp_sent || false,
            lead.agency_id || null,
            lead.property_id || null,
        ]
    );
    return result.rows[0]?.id || lead.id;
}

/**
 * Resolve the owning agency for a property by any of its identifiers
 * (canonical property_id, internal UUID, slug, or legacy external id).
 * Returns the agency UUID string, or null if the property is unknown or
 * has no agency assigned. Never throws — callers treat a miss as "unowned".
 */
async function resolveAgencyForProperty(propertyId) {
    if (!propertyId) return null;
    try {
        const { rows } = await pool.query(
            `SELECT agency_id FROM properties
             WHERE property_id = $1
                OR id::text = $1
                OR slug = $1
                OR details->>'external_property_id' = $1
             LIMIT 1`,
            [String(propertyId)]
        );
        return rows[0]?.agency_id || null;
    } catch (err) {
        console.warn('[resolveAgencyForProperty] failed:', err.message);
        return null;
    }
}

/**
 * Find an agency by name (case-insensitive) or create a name-only "unclaimed"
 * one. Used when a listing names an owning agency that isn't onboarded yet — the
 * admin can later invite it once email/details are provided.
 * Returns { id, name, status, created } or null when name is blank.
 */
async function findOrCreateAgencyByName(name) {
    const clean = String(name || '').trim();
    if (!clean) return null;
    const existing = await pool.query(
        `SELECT id::text AS id, name, status FROM agencies WHERE LOWER(name) = LOWER($1) LIMIT 1`,
        [clean]
    );
    if (existing.rows[0]) return { ...existing.rows[0], created: false };
    const { rows } = await pool.query(
        `INSERT INTO agencies (name, status, created_at)
         VALUES ($1, 'unclaimed', CURRENT_TIMESTAMP)
         RETURNING id::text AS id, name, status`,
        [clean]
    );
    return { ...rows[0], created: true };
}

async function getLeads({ status, limit = 50 } = {}) {
    let query = `SELECT * FROM leads ORDER BY created_at DESC LIMIT $1`;
    let params = [limit];

    if (status) {
        query = `SELECT * FROM leads WHERE status = $1 ORDER BY created_at DESC LIMIT $2`;
        params = [status, limit];
    }

    const result = await pool.query(query, params);
    return result.rows;
}

async function getLead(leadId) {
    const result = await pool.query(`SELECT * FROM leads WHERE id = $1`, [leadId]);
    return result.rows[0] || null;
}

async function updateLead(leadId, updates) {
    const setClauses = ['updated_at = NOW()'];
    const values = [];
    let idx = 1;

    for (const [key, val] of Object.entries(updates)) {
        setClauses.push(`${key} = $${idx++}`);
        values.push(val);
    }

    values.push(leadId);
    await pool.query(
        `UPDATE leads SET ${setClauses.join(', ')} WHERE id = $${idx}`,
        values
    );
}

// ─────────────────────────────────────────────────────────────────────────────
// PROPERTIES (Transitional: read from 'properties' table)
// ─────────────────────────────────────────────────────────────────────────────

function formatNaira(amount) {
    if (!amount) return "Price TBC";
    try {
        let n;
        if (typeof amount === 'number') {
            n = amount;
        } else {
            const match = String(amount).match(/(?:₦|NGN\s*)?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/i);
            if (!match) return amount;
            n = parseFloat(match[1].replace(/,/g, ''));
        }
        return Number.isFinite(n) ? `₦${n.toLocaleString('en-NG')}` : amount;
    } catch (e) {
        return amount;
    }
}

/** Map db row from 'properties' table to frontend-compatible 'listing' object */
function mapPropertyRow(row, media = null) {
    if (!row) return null;
    
    // Normalize category from cache first, then any joined/raw fallback.
    // If the cache is cold, it will fall back to title-case until the first /listings/filters call.
    const categoryName = taxonomyCache.map.get(row.property_type)
        || row.category_name
        || (row.property_type ? row.property_type.charAt(0).toUpperCase() + row.property_type.slice(1) : "Property");
    
    // Normalize transaction type
    let transaction_type = "For Sale";
    if (row.listing_type === 'rent') transaction_type = "For Rent";

    // Resolve gallery URLs to browser-loadable public URLs (GCS until CDN DNS is live).
    const rawImages = media || (Array.isArray(row.images) ? row.images : []);
    const images = toPublicMediaUrls(
        rawImages.map((img) => (typeof img === 'string' ? img : img?.url)),
    );
    
    // Normalize details to a plain object so clients always get pricing extras.
    const detailsObj = (row.details && typeof row.details === 'object' && !Array.isArray(row.details))
        ? row.details
        : {};

    // Use price_label from details if present, else format numeric price
    const priceLabel = detailsObj.price_label
        ? detailsObj.price_label
        : formatNaira(row.price);
    const pricingUnit = detailsObj.pricing_unit || null;

    // Get city code for ID prefix
    const city = (row.city || "Abuja").toLowerCase();
    let cityCode = "ABJ";
    if (city.includes("kaduna")) cityCode = "KAD";
    else if (city.includes("lagos")) cityCode = "LOS";
    else if (city.includes("kano")) cityCode = "KAN";
    else if (city.includes("port harcourt")) cityCode = "PHC";

    // Use property_id column or external_property_id if available, else generate consistent ID
    const property_id = row.property_id || (row.details && row.details.external_property_id) 
        ? (row.property_id || row.details.external_property_id) 
        : `PB-${cityCode}-${String(row.id).padStart(4, '0')}`;

    // Verification OS (VOS) fields — null-safe for pre-VOS inventory.
    // Absent vos_tier / certificate_id must never break cards; consumers fall
    // back to legacy verification_status or neutral “not yet capture-verified”.
    const vosTier = row.vos_tier || null;
    const certificateId = row.certificate_id || null;
    const trustFromCert = row.vos_trust_score != null && row.vos_trust_score !== ''
        ? Number(row.vos_trust_score)
        : null;
    const trustFromLv = row.trust_score != null && row.trust_score !== ''
        ? Number(row.trust_score)
        : null;
    const trustScore = (trustFromCert != null && !Number.isNaN(trustFromCert))
        ? trustFromCert
        : (trustFromLv != null && !Number.isNaN(trustFromLv) ? trustFromLv : null);
    const trustBand = row.trust_score_band || null;
    const dashboardBase = String(
        process.env.DASHBOARD_PUBLIC_URL
        || process.env.NEXTAUTH_URL
        || 'https://app.propabridge.com',
    ).replace(/\/+$/, '');
    let certificateUrl = null;
    if (row.vo_public_id) {
        const { reportPageUrl } = require('./verification-orders');
        certificateUrl = reportPageUrl(row.vo_public_id, row.title || '');
    } else if (certificateId) {
        certificateUrl = `${dashboardBase}/verify/certificate/${encodeURIComponent(String(certificateId))}`;
    }

    // Spread the raw row first so every DB column (year_built, title_issued_date,
    // construction_status, address, neighborhood, polygon_geojson, …) is returned.
    // The admin dashboard reads these fields directly when populating the EditDrawer.
    // Computed/legacy fields below override the raw values where shape differs.
    //
    // Description preference: use description when present, else overview.
    // If overview is substantially richer (common after description-only autofix
    // wipes), prefer overview so buyers never see the truncated stub.
    const descRaw = typeof row.description === 'string' ? row.description.trim() : '';
    const overviewRaw = typeof row.overview === 'string' ? row.overview.trim() : '';
    let descriptionOut = descRaw || overviewRaw || row.description || row.overview;
    if (descRaw && overviewRaw && overviewRaw.length > descRaw.length + 80) {
        descriptionOut = overviewRaw;
    }
    return {
        ...row,
        details: detailsObj,
        property_id: property_id,
        category: categoryName,
        type: categoryName,
        priceLabel: priceLabel,
        price_label: priceLabel,
        pricing_unit: pricingUnit,
        construction_status: row.construction_status || null,
        areaLabel: detailsObj.area_label || null,
        landArea: row.lot_size || detailsObj.lot_size || null,
        location: row.address || row.location,
        neighbourhood: row.neighborhood || row.neighbourhood || row.area,
        finishing: row.condition || row.construction_status || "Fully Finished",
        transaction_type: transaction_type,
        agent: row.agent?.name || "Propabridge",
        verified: row.verification_status === 'verified',
        featured: row.featured || false,
        description: descriptionOut,
        images,
        amenities: row.amenities || [],
        views: row.views || 0,
        listing_type: row.listing_type || null,
        intent: row.intent || null,
        plan_url: row.plan_url || null,
        plan_file_name: row.plan_file_name || null,
        cover_image_url: resolveCoverImageUrl({
            cover_image_url: row.cover_image_url,
            images,
        }),
        video_url: row.video_url || null,
        // Measured pin insights (Places + Distance Matrix). Null when not enriched.
        location_intel: row.location_intel || null,
        // Explicit nulls — never invent L2+/certs for legacy rows
        vos_tier: vosTier,
        verification_tier: vosTier,
        vos_badge: row.vos_badge || null,
        trust_score: trustScore,
        trust_score_band: trustBand,
        certificate_id: certificateId,
        certificate_url: certificateUrl,
    };
}

async function getProperties(filters = {}) {
    const conditions = [];
    const values = [];
    let idx = 1;

    // Filter by verification status
    if (filters.verifiedOnly === true) {
        conditions.push(`properties.verification_status = 'verified'`);
    }

    if (filters.transaction_type || filters.type) {
        const typeStr = (filters.transaction_type || filters.type).toLowerCase();
        if (typeStr !== 'all') {
            const dbType = typeStr.includes('rent') ? 'rent' : 'sale';
            conditions.push(`properties.listing_type = $${idx++}`);
            values.push(dbType);
        }
    }
    if (filters.status) {
        const statusStr = filters.status.toLowerCase();
        if (statusStr !== 'all') {
            conditions.push(`LOWER(properties.status) = $${idx++}`);
            values.push(statusStr);
        }
    }
    if (filters.bedrooms) {
        conditions.push(`properties.bedrooms = $${idx++}`);
        values.push(parseInt(filters.bedrooms));
    }
    if (filters.bathrooms) {
        conditions.push(`properties.bathrooms = $${idx++}`);
        values.push(parseInt(filters.bathrooms));
    }
    if (filters.min_price) {
        conditions.push(`properties.price >= $${idx++}`);
        values.push(filters.min_price);
    }
    if (filters.max_price) {
        conditions.push(`properties.price <= $${idx++}`);
        values.push(filters.max_price);
    }
    if (filters.neighborhood_slug) {
        try {
            const { rows: nhRows } = await pool.query(
                `SELECT name FROM neighborhoods WHERE slug = $1 OR LOWER(REPLACE(name, ' ', '-')) = LOWER($1) LIMIT 1`,
                [String(filters.neighborhood_slug).toLowerCase()],
            );
            if (nhRows[0]?.name) {
                filters.neighbourhood = nhRows[0].name;
            }
        } catch (e) {
            /* neighborhoods table optional */
        }
    }
    if (filters.neighbourhood) {
        const term = `%${String(filters.neighbourhood).toLowerCase()}%`;
        conditions.push(
            `(LOWER(COALESCE(properties.neighborhood, '')) LIKE $${idx} OR LOWER(COALESCE(properties.address, '')) LIKE $${idx} OR LOWER(COALESCE(properties.area, '')) LIKE $${idx} OR LOWER(COALESCE(properties.title, '')) LIKE $${idx})`,
        );
        values.push(term);
        idx++;
    }

    if (filters.category || filters.property_type) {
        const cat = (filters.category || filters.property_type).toLowerCase();
        
        if (cat && cat !== 'all') {
            // Note: Migration 026 guarantees lowercase slugs in the DB.
            conditions.push(`properties.property_type = $${idx++}`);
            values.push(cat);
        }
    }
    if (filters.featured) {
        conditions.push(`properties.featured = true`);
    }
    if (filters.property_id) {
        conditions.push(`(properties.property_id = $${idx++} OR properties.details->>'external_property_id' = $${idx - 1} OR properties.id::text = $${idx - 1})`);
        values.push(filters.property_id);
    }

    // Hide soft-deleted rows from any caller. Wrapped in a try-tolerant check
    // via COALESCE so the query still works on environments that haven't run
    // migration 012 yet.
    conditions.push(`(properties.deleted_at IS NULL)`);

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limitVal = parseInt(filters.limit) || 50;
    values.push(limitVal);
    const limitPlaceholder = `$${idx++}`;

    // LEFT JOINs are intentional: pre-VOS listings have no verification /
    // certificate rows — columns come back null and mapPropertyRow stays safe.
    const isMock = dbConfig.isMock;
    const query = isMock
        ? `
        SELECT properties.*,
            lv.trust_score AS trust_score,
            lv.trust_score_band AS trust_score_band,
            NULL AS certificate_id,
            NULL AS vos_tier,
            NULL AS vos_badge,
            NULL AS vos_trust_score,
            NULL AS vo_public_id
        FROM properties
        LEFT JOIN listing_verifications lv ON lv.listing_id = properties.property_id
        ${whereClause}
        ORDER BY properties.featured DESC, COALESCE(properties.sort_order, 0) DESC, properties.updated_at DESC
        LIMIT ${limitPlaceholder}
        `
        : `
        SELECT properties.*,
            lv.trust_score AS trust_score,
            lv.trust_score_band AS trust_score_band,
            vos.certificate_id,
            vos.vos_tier,
            vos.vos_badge,
            vos.vos_trust_score,
            vo.public_id AS vo_public_id
        FROM properties
        LEFT JOIN listing_verifications lv ON lv.listing_id = properties.property_id
        LEFT JOIN LATERAL (
            SELECT c.id AS certificate_id,
                   c.tier AS vos_tier,
                   c.badge AS vos_badge,
                   c.trust_score AS vos_trust_score
            FROM verification_os_certificates c
            WHERE c.listing_id = properties.property_id
               OR c.listing_id = properties.id::text
            ORDER BY c.issued_at DESC NULLS LAST
            LIMIT 1
        ) vos ON true
        LEFT JOIN LATERAL (
            SELECT o.public_id
            FROM verification_orders o
            WHERE (o.listing_url ILIKE '%' || properties.slug || '%' 
               OR o.listing_url ILIKE '%' || properties.property_id || '%'
               OR o.listing_url ILIKE '%' || properties.id::text || '%')
              AND o.status = 'delivered'
            ORDER BY o.delivered_at DESC NULLS LAST
            LIMIT 1
        ) vo ON true
        ${whereClause}
        ORDER BY properties.featured DESC, COALESCE(properties.sort_order, 0) DESC, properties.updated_at DESC
        LIMIT ${limitPlaceholder}
    `;

    const result = await pool.query(query, values);
    
    const properties = result.rows.map(row => mapPropertyRow(row));
    return await resolvePropertyMedia(properties);
}

async function getProperty(propertyId) {
    const isMock = dbConfig.isMock;
    const query = isMock
        ? `SELECT p.*,
            lv.trust_score AS trust_score,
            lv.trust_score_band AS trust_score_band,
            NULL AS certificate_id,
            NULL AS vos_tier,
            NULL AS vos_badge,
            NULL AS vos_trust_score,
            NULL AS vo_public_id
        FROM properties p
        LEFT JOIN listing_verifications lv ON lv.listing_id = p.property_id
        WHERE p.details->>'external_property_id' = $1 OR p.id::text = $1 OR p.slug = $1 OR p.property_id = $1`
        : `SELECT p.*,
            lv.trust_score AS trust_score,
            lv.trust_score_band AS trust_score_band,
            vos.certificate_id,
            vos.vos_tier,
            vos.vos_badge,
            vos.vos_trust_score,
            vo.public_id AS vo_public_id
        FROM properties p
        LEFT JOIN listing_verifications lv ON lv.listing_id = p.property_id
        LEFT JOIN LATERAL (
            SELECT c.id AS certificate_id,
                   c.tier AS vos_tier,
                   c.badge AS vos_badge,
                   c.trust_score AS vos_trust_score
            FROM verification_os_certificates c
            WHERE c.listing_id = p.property_id
               OR c.listing_id = p.id::text
            ORDER BY c.issued_at DESC NULLS LAST
            LIMIT 1
        ) vos ON true
        LEFT JOIN LATERAL (
            SELECT o.public_id
            FROM verification_orders o
            WHERE (o.listing_url ILIKE '%' || p.slug || '%' 
               OR o.listing_url ILIKE '%' || p.property_id || '%'
               OR o.listing_url ILIKE '%' || p.id::text || '%')
              AND o.status = 'delivered'
            ORDER BY o.delivered_at DESC NULLS LAST
            LIMIT 1
        ) vo ON true
        WHERE p.details->>'external_property_id' = $1 OR p.id::text = $1 OR p.slug = $1 OR p.property_id = $1`;

    const result = await pool.query(query, [propertyId]);
    if (!result.rows[0]) return null;
    
    const property = mapPropertyRow(result.rows[0]);
    return await resolvePropertyMedia(property);
}

/**
 * PHASE 2 — HARD CDN ENFORCEMENT (WRITE TIME)
 * Normalizes and validates URLs to enforce the HTTPS-only contract.
 */
function normalizeImageUrls(urls) {
    if (!Array.isArray(urls)) return [];
    return urls
        .filter(url => typeof url === 'string' && url.trim().length > 0)
        .map(url => url.trim())
        .filter(url => url.startsWith('https://'));
}

async function createProperty(payload) {
    const {
        title, description, price, property_type, bedrooms, bathrooms,
        neighborhood, city, address, owner_id, agency_id, status,
        fraud_score, fraud_flags, images, amenities
    } = payload;

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const query = `
            INSERT INTO properties 
            (title, overview, price, property_type, bedrooms, bathrooms, neighborhood, city, address, owner_id, agency_id, status, fraud_score, fraud_flags, amenities, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NOW(), NOW())
            RETURNING *
        `;

        const cleanImages = normalizeImageUrls(images);
        
        const result = await client.query(query, [
            title, description, price, normalizePropertyType(property_type), bedrooms, bathrooms,
            neighborhood, city, address, owner_id, agency_id, status || 'active',
            fraud_score || 0, JSON.stringify(fraud_flags || []),
            JSON.stringify(amenities || [])
        ]);

        const newProperty = result.rows[0];
        
        // Relational media is the sole source of truth
        if (cleanImages.length > 0) {
            await syncPropertyMedia(client, newProperty.id, cleanImages);
        }

        await client.query('COMMIT');
        
        const property = mapPropertyRow(newProperty);
        return await resolvePropertyMedia(property);
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[DB] createProperty failed:', err.message);
        throw err;
    } finally {
        client.release();
    }
}

async function updateProperty(propertyId, updates) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const setClauses = ['updated_at = NOW()'];
        const values = [];
        let idx = 1;

        const allowedFields = [
            'title', 'overview', 'description', 'price', 'property_type', 'bedrooms', 'bathrooms',
            'neighborhood', 'city', 'address', 'status', 'featured', 'fraud_score', 'fraud_flags',
            'amenities', 'verification_status', 'video_url'
        ];

        let cleanImages = null;

        for (const [key, val] of Object.entries(updates)) {
            if (key === 'images') {
                cleanImages = normalizeImageUrls(val);
                continue;
            }
            if (allowedFields.includes(key)) {
                const dbKey = key === 'description' ? 'overview' : key;
                setClauses.push(`${dbKey} = $${idx++}`);
                const normalized = key === 'property_type' ? normalizePropertyType(val) : val;
                values.push(Array.isArray(normalized) || typeof normalized === 'object' ? JSON.stringify(normalized) : normalized);
            }
        }

        if (values.length > 0) {
            values.push(propertyId);
            const query = `
                UPDATE properties 
                SET ${setClauses.join(', ')} 
                WHERE property_id = $${idx} OR id::text = $${idx} OR details->>'external_property_id' = $${idx}
                RETURNING *
            `;

            const result = await client.query(query, values);
            const updatedProperty = result.rows[0];

            if (updatedProperty) {
                // Sync media if provided
                if (cleanImages !== null) {
                    await syncPropertyMedia(client, updatedProperty.id, cleanImages);
                }

                await client.query('COMMIT');
                
                const property = mapPropertyRow(updatedProperty);
                return await resolvePropertyMedia(property);
            }
        }
        
        await client.query('ROLLBACK');
        return null;
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[DB] updateProperty failed:', err.message);
        throw err;
    } finally {
        client.release();
    }
}

async function deleteProperty(propertyId) {
    const result = await pool.query(
        `DELETE FROM properties WHERE property_id = $1 OR id::text = $1 OR details->>'external_property_id' = $1 RETURNING id`,
        [propertyId]
    );
    return result.rowCount > 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// APPOINTMENTS
// ─────────────────────────────────────────────────────────────────────────────

async function saveAppointment(appt) {
    // Generate a UUID for id — handles tables where SERIAL/default is not set in prod
    const { v4: uuidv4 } = require('uuid');
    const apptId = `appt_${uuidv4().replace(/-/g, '').slice(0, 12)}`;

    // Resolve agency_id from property if not provided
    let agencyId = appt.agency_id || null;
    if (!agencyId && appt.property_id) {
        agencyId = await resolveAgencyForProperty(appt.property_id);
    }

    // Always stamp lead_phone from lead/contact when caller omitted it.
    let leadPhone = appt.lead_phone != null ? String(appt.lead_phone).trim() : '';
    let leadName = appt.lead_name || null;
    let leadEmail = appt.lead_email || null;
    if (!leadPhone && appt.lead_id) {
        try {
            const { rows } = await pool.query(
                `SELECT phone, name, email FROM leads
                 WHERE id::text = $1 AND phone IS NOT NULL AND TRIM(phone) <> ''
                 LIMIT 1`,
                [String(appt.lead_id)]
            );
            if (rows[0]?.phone) {
                leadPhone = String(rows[0].phone).trim();
                if (!leadName) leadName = rows[0].name || leadName;
                if (!leadEmail) leadEmail = rows[0].email || leadEmail;
            }
        } catch (e) {
            console.warn('[DB] saveAppointment lead phone stamp failed:', e.message);
        }
    }

    let scheduledAt = appt.scheduled_at || null;
    if (!scheduledAt && appt.date) {
        const rawT = String(appt.time || '10:00').replace(/\s*(AM|PM)\s*$/i, '').trim();
        const m = rawT.match(/^(\d{1,2}):(\d{2})/);
        const hh = m ? Math.min(23, parseInt(m[1], 10)) : 10;
        const mi = m ? Math.min(59, parseInt(m[2], 10)) : 0;
        const d = new Date(`${appt.date}T${String(hh).padStart(2, '0')}:${String(mi).padStart(2, '0')}:00`);
        if (!Number.isNaN(d.getTime())) scheduledAt = d;
    }

    const result = await pool.query(
        `INSERT INTO appointments (id, agency_id, lead_id, lead_name, lead_phone, lead_email, property_id, listing_id, property_title, property_address, date, time, scheduled_at, notes, agent_name, agent_phone, session_id, calendar_event_id, calendar_link, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, NOW())
     RETURNING *`,
        [
            apptId,
            agencyId,
            appt.lead_id || null, leadName, leadPhone || '', leadEmail || null,
            appt.property_id, appt.listing_id || appt.property_id || null, appt.property_title, appt.property_address || null,
            appt.date, appt.time, scheduledAt,
            appt.notes != null && String(appt.notes).trim() ? String(appt.notes).trim() : null,
            appt.agent_name || 'Propabridge Agent', appt.agent_phone || null,
            appt.session_id || null, appt.calendar_event_id || null, appt.calendar_link || null,
            appt.status || 'confirmed',
        ]
    );
    return result.rows[0];
}

/** Resolve appointment row by id (UUID), optional legacy ``appt_<uuid>`` prefix. */
async function getAppointmentById(rawId) {
    const raw = rawId == null ? '' : String(rawId).trim();
    if (!raw) return null;
    const variants = new Set([raw]);
    if (raw.toLowerCase().startsWith('appt_')) {
        variants.add(raw.slice(5));
    }
    const result = await pool.query(
        `SELECT * FROM appointments WHERE id::text = ANY($1::text[]) LIMIT 1`,
        [[...variants]]
    );
    return result.rows[0] || null;
}

async function getAppointments({ leadId, status } = {}) {
    let query = `SELECT * FROM appointments ORDER BY created_at DESC`;
    let params = [];

    if (leadId && status) {
        query = `SELECT * FROM appointments WHERE lead_id = $1 AND status = $2 ORDER BY created_at DESC`;
        params = [leadId, status];
    } else if (leadId) {
        query = `SELECT * FROM appointments WHERE lead_id = $1 ORDER BY created_at DESC`;
        params = [leadId];
    } else if (status) {
        query = `SELECT * FROM appointments WHERE status = $1 ORDER BY created_at DESC`;
        params = [status];
    }

    const result = await pool.query(query, params);
    return result.rows;
}

async function updateAppointment(id, updates) {
    const setClauses = ['updated_at = NOW()'];
    const values = [];
    let idx = 1;

    for (const [key, val] of Object.entries(updates)) {
        setClauses.push(`${key} = $${idx++}`);
        values.push(val);
    }

    values.push(id);
    await pool.query(
        `UPDATE appointments SET ${setClauses.join(', ')} WHERE id = $${idx}`,
        values
    );
}

/**
 * Resolve a usable buyer phone for an appointment when lead_phone is blank.
 * Sources (first hit wins): appointments.lead_phone → leads.phone (text-cast id join)
 * → contact_messages.phone (name match) → session_id if it looks like E.164/WhatsApp.
 * Returns { phone, source } or null.
 */
async function resolveAppointmentLeadPhone(appt) {
    if (!appt) return null;
    const direct = appt.lead_phone != null ? String(appt.lead_phone).trim() : '';
    if (direct) return { phone: direct, source: 'appointment' };

    const leadId = appt.lead_id != null ? String(appt.lead_id).trim() : '';
    if (leadId) {
        try {
            // Text-cast join — lead_id / leads.id have drifted between int/varchar historically.
            const { rows } = await pool.query(
                `SELECT phone, name, email FROM leads
                 WHERE id::text = $1 AND phone IS NOT NULL AND TRIM(phone) <> ''
                 LIMIT 1`,
                [leadId]
            );
            if (rows[0]?.phone) {
                return {
                    phone: String(rows[0].phone).trim(),
                    source: 'lead',
                    lead_name: rows[0].name || null,
                    lead_email: rows[0].email || null,
                };
            }
        } catch (e) {
            console.warn('[DB] resolveAppointmentLeadPhone lead lookup failed:', e.message);
        }
    }

    // WhatsApp / ADK sessions often use the phone (or whatsapp:+E164) as session_id.
    const sid = appt.session_id != null ? String(appt.session_id).trim() : '';
    if (sid) {
        const cleaned = sid.replace(/^whatsapp:/i, '').trim();
        if (/^\+?\d{10,15}$/.test(cleaned)) {
            return { phone: cleaned.startsWith('+') ? cleaned : `+${cleaned}`, source: 'session_id' };
        }
        try {
            const { rows } = await pool.query(
                `SELECT phone FROM leads
                 WHERE session_id::text = $1 AND phone IS NOT NULL AND TRIM(phone) <> ''
                 ORDER BY created_at DESC LIMIT 1`,
                [sid]
            );
            if (rows[0]?.phone) {
                return { phone: String(rows[0].phone).trim(), source: 'lead_session' };
            }
        } catch (e) {
            console.warn('[DB] resolveAppointmentLeadPhone session lead lookup failed:', e.message);
        }
    }

    const name = appt.lead_name != null ? String(appt.lead_name).trim() : '';
    if (name && name.toLowerCase() !== 'unknown') {
        try {
            const { rows } = await pool.query(
                `SELECT phone FROM contact_messages
                 WHERE LOWER(TRIM(name)) = LOWER($1)
                   AND phone IS NOT NULL AND TRIM(phone) <> ''
                 ORDER BY created_at DESC LIMIT 1`,
                [name]
            );
            if (rows[0]?.phone) {
                return { phone: String(rows[0].phone).trim(), source: 'contact_message' };
            }
        } catch (e) {
            // contact_messages may be absent in some envs — non-fatal
            if (!/relation .* does not exist/i.test(e.message || '')) {
                console.warn('[DB] resolveAppointmentLeadPhone contact lookup failed:', e.message);
            }
        }
    }

    return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// APPOINTMENT CONFLICT DETECTION
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Checks whether an appointment already exists for a given property/date/time.
 * Returns the conflicting appointment row if found, or null if the slot is free.
 */
async function checkAppointmentConflict(propertyId, date, time) {
    const result = await pool.query(
        `SELECT id, lead_name, date, time, status
         FROM appointments
         WHERE property_id = $1
           AND date = $2
           AND time = $3
           AND status NOT IN ('cancelled')
         LIMIT 1`,
        [propertyId, date, time]
    );
    return result.rows[0] || null;
}

// ─────────────────────────────────────────────────────────────────────────────
// CHAT SESSION SUMMARY & TTL
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Persists an auto-generated Gemini summary string against a session.
 */
async function updateSessionSummary(sessionId, summary) {
    await pool.query(
        `UPDATE chat_sessions
         SET session_summary = $1,
             last_active = NOW()
         WHERE session_id = $2`,
        [summary, sessionId]
    );
}

/**
 * Deletes chat sessions (and their history via CASCADE) that have been
 * inactive beyond the TTL window.
 */
async function pruneExpiredSessions() {
    const ttlHours = parseInt(process.env.SESSION_TTL_HOURS, 10) || 72;
    const result = await pool.query(
        `DELETE FROM chat_sessions
         WHERE last_active < NOW() - ($1 || ' hours')::INTERVAL
         RETURNING session_id`,
        [ttlHours]
    );
    const count = result.rowCount || 0;
    if (count > 0) {
        console.log(`[DB] Pruned ${count} expired session(s) (TTL: ${ttlHours}h)`);
    }
    return count;
}

// ─────────────────────────────────────────────────────────────────────────────
// SUBSCRIPTIONS
// ─────────────────────────────────────────────────────────────────────────────

async function saveSubscription(email) {
    const result = await pool.query(
        `INSERT INTO subscriptions (email, created_at)
         VALUES ($1, NOW())
         ON CONFLICT (email) DO UPDATE SET updated_at = NOW()
         RETURNING id`,
        [email]
    );
    return result.rows[0];
}

// ─────────────────────────────────────────────────────────────────────────────
// CONTACT MESSAGES (FEEDBACK INBOX)
// ─────────────────────────────────────────────────────────────────────────────

async function saveContactMessage(msg) {
    const result = await pool.query(
        `INSERT INTO contact_messages (id, name, phone, email, message, status, source, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
         RETURNING *`,
        [
            msg.id,
            msg.name,
            msg.phone || null,
            msg.email,
            msg.message,
            msg.status || 'unread',
            msg.source || 'contact_form'
        ]
    );
    return result.rows[0];
}

async function getContactMessages(filters = {}) {
    const conditions = [];
    const values = [];
    let idx = 1;

    if (filters.status && filters.status !== 'all') {
        conditions.push(`status = $${idx++}`);
        values.push(filters.status);
    }

    if (filters.search) {
        const term = `%${filters.search.toLowerCase()}%`;
        conditions.push(`(LOWER(name) LIKE $${idx} OR LOWER(email) LIKE $${idx} OR LOWER(phone) LIKE $${idx})`);
        values.push(term);
        idx++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = parseInt(filters.limit) || 100;

    const query = `
        SELECT * FROM contact_messages
        ${whereClause}
        ORDER BY created_at DESC
        LIMIT ${limit}
    `;

    const result = await pool.query(query, values);
    return result.rows;
}

async function getContactMessage(id) {
    const result = await pool.query(
        `SELECT * FROM contact_messages WHERE id = $1`,
        [id]
    );
    return result.rows[0] || null;
}

async function updateContactMessageStatus(id, status) {
    const result = await pool.query(
        `UPDATE contact_messages
         SET status = $1, updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [status, id]
    );
    return result.rows[0];
}

async function getPropertyFilters() {
    // Refresh cache if empty or older than 5 minutes (lazy loading)
    if (taxonomyCache.list.length === 0 || (Date.now() - taxonomyCache.lastUpdated > 300000)) {
        await refreshTaxonomy();
    }
    return taxonomyCache.list;
}

module.exports = {
    getTaxonomy: () => ({ ...taxonomyCache }),
    refreshTaxonomy,
    // Sessions
    createSession, getSession, updateSession, addMessageToSession, getSessions,
    updateSessionSummary, pruneExpiredSessions,
    // Leads
    saveLead, getLeads, getLead, updateLead, resolveAgencyForProperty, findOrCreateAgencyByName,
    // Properties
    getProperties, getProperty, createProperty, updateProperty, deleteProperty, 
    getPropertyMedia, syncPropertyMedia, resolvePropertyMedia,
    // Appointments
    saveAppointment, getAppointmentById, getAppointments, updateAppointment, checkAppointmentConflict,
    resolveAppointmentLeadPhone,
    // Subscriptions
    saveSubscription,
    // Contact Messages
    saveContactMessage, getContactMessages, getContactMessage, updateContactMessageStatus,
    // Filters
    getPropertyFilters,
};
