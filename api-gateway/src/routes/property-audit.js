/**
 * AI Data-Quality Auditor.
 *
 * Three endpoints, all admin-only:
 *
 *   GET  /admin/property-audit?limit=200          → live scan, returns issues
 *   POST /admin/property-audit/dispatch           → run + persist into property_audits
 *   GET  /admin/property-audit/results?...        → read recent audits from table
 *
 * Findings come from two layers:
 *
 *   • Rule-based  — exact, cheap; field-level checks (missing required, absurd
 *                   values, slug duplicates, etc).
 *   • AI-based    — Gemini Flash (gemini-2.5-flash) called in batches of 5,
 *                   strictly told to never fabricate facts.

 *
 * The AI layer is best-effort: if ANTHROPIC_API_KEY is not set or the call
 * fails, we still return rule findings.
 */

const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';
function verifyAdminRole(req, res, next) {
    const t = req.headers['x-admin-token'];
    if (!t || t !== ADMIN_TOKEN) {
        return res.status(403).json({ success: false, message: 'Forbidden. Admin role required.' });
    }
    next();
}

// ─── Rule checks ─────────────────────────────────────────────────────────────

const REQUIRED_FIELDS = [
    'title', 'city', 'price', 'listing_type', 'property_type', 'cover_image_url', 'description',
];

/**
 * @param {Record<string, unknown>} p
 * @param {Set<string>} duplicateSlugs
 * @returns {{field: string, severity: 'high'|'medium'|'low', message: string, suggestion?: string}[]}
 */
function ruleCheck(p, duplicateSlugs) {
    const issues = [];
    for (const f of REQUIRED_FIELDS) {
        const v = p[f];
        if (v === null || v === undefined || v === '' || (typeof v === 'number' && Number.isNaN(v))) {
            issues.push({ field: f, severity: 'high', message: `Missing required field: ${f}` });
        }
    }
    if (typeof p.description === 'string' && p.description.trim().length > 0 && p.description.trim().length < 60) {
        issues.push({ field: 'description', severity: 'medium', message: `Description too short (${p.description.trim().length} chars; min 60)` });
    }
    const price = Number(p.price);
    if (Number.isFinite(price) && price <= 0) {
        issues.push({ field: 'price', severity: 'high', message: 'Price is zero or negative' });
    }
    const beds = Number(p.bedrooms);
    if (Number.isFinite(beds) && beds > 15) {
        issues.push({ field: 'bedrooms', severity: 'medium', message: `Bedrooms count looks absurd (${beds})` });
    }
    const baths = Number(p.bathrooms);
    if (Number.isFinite(baths) && baths > 15) {
        issues.push({ field: 'bathrooms', severity: 'medium', message: `Bathrooms count looks absurd (${baths})` });
    }
    const imgs = Array.isArray(p.images) ? p.images : [];
    if (imgs.length === 0 && !p.cover_image_url) {
        issues.push({ field: 'images', severity: 'high', message: 'No images on listing' });
    }
    if (!p.slug || String(p.slug).trim() === '') {
        issues.push({ field: 'slug', severity: 'medium', message: 'Slug is missing' });
    } else if (duplicateSlugs.has(String(p.slug))) {
        issues.push({ field: 'slug', severity: 'high', message: `Slug "${p.slug}" is duplicated across multiple listings` });
    }
    if (p.currency && !['NGN', 'USD'].includes(String(p.currency).toUpperCase())) {
        issues.push({ field: 'currency', severity: 'low', message: `Unusual currency: ${p.currency}` });
    }
    if (p.construction_status) {
        const VALID = ['finished', 'semi_finished', 'under_construction', 'off_plan', 'plots'];
        if (!VALID.includes(String(p.construction_status))) {
            issues.push({ field: 'construction_status', severity: 'low', message: `Invalid construction_status: ${p.construction_status}` });
        }
    }
    const size = Number(p.size_sqm);
    if (Number.isFinite(size) && size > 0 && size < 10) {
        issues.push({ field: 'size_sqm', severity: 'medium', message: `size_sqm suspiciously small (${size})` });
    }
    return issues;
}

function highestSeverity(issues) {
    if (issues.some(i => i.severity === 'high')) return 'high';
    if (issues.some(i => i.severity === 'medium')) return 'medium';
    if (issues.length > 0) return 'low';
    return 'none';
}

const { GoogleGenerativeAI } = require('@google/generative-ai');
const GEMINI_MODEL = 'gemini-2.5-flash';

const AI_SYSTEM = `You are an expert data-quality auditor for Nigerian real-estate listings.
You will receive a JSON array of property rows. For each row you must report any anomalies, contradictions, or suspect values.

HARD RULES — NEVER VIOLATE:
- Only flag issues based on the data supplied. Never invent facts, prices, or context.
- If a field is plausible given the other fields, do not flag it.
- Do NOT comment on missing fields — those are handled by the rule checker.
- Be concise and specific. Each message must reference an actual value from the row.

Respond with ONLY a JSON object of shape:
{"results":[{"propertyId":"<id>","issues":[{"field":"<col>","severity":"low|medium|high","message":"<short>","suggestion":"<optional>"}]}]}
If a row has no issues, return an empty issues array for it. Do not wrap in markdown.`;

async function aiBatchCheck(batch) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return null;
    
    try {
        const genAI = new GoogleGenerativeAI(apiKey);
        const model = genAI.getGenerativeModel({ model: GEMINI_MODEL, systemInstruction: AI_SYSTEM });

        const prompt = `Review these property rows for data quality issues:\n${JSON.stringify(batch.map(compactRow))}`;
        const result = await model.generateContent(prompt);
        const response = await result.response;
        const text = response.text().trim();
        
        const m = text.match(/\{[\s\S]*\}/);
        if (!m) return null;
        const parsed = JSON.parse(m[0]);
        return Array.isArray(parsed.results) ? parsed.results : null;
    } catch (e) {
        console.error('[property-audit ai-gemini] failed:', e.message);
        return null;
    }
}

// ─── Core scan ───────────────────────────────────────────────────────────────

async function fetchProperties(limit) {
    const { rows } = await pool.query(
        `SELECT id::text AS id, title, slug, city, neighborhood, address,
                listing_type, property_type, bedrooms, bathrooms, size_sqm,
                price, currency, cover_image_url, description, amenities,
                construction_status, condition, images
         FROM properties
         WHERE COALESCE(deleted_at::text, '') = ''
            OR deleted_at IS NULL
         ORDER BY created_at DESC NULLS LAST
         LIMIT $1`,
        [limit]
    );
    return rows;
}

async function findDuplicateSlugs() {
    const { rows } = await pool.query(
        `SELECT slug FROM properties
         WHERE slug IS NOT NULL AND slug <> ''
         GROUP BY slug HAVING COUNT(*) > 1`
    );
    return new Set(rows.map(r => r.slug));
}

async function runScan(limit, { useAi = true } = {}) {
    const props = await fetchProperties(limit);
    const dupes = await findDuplicateSlugs();
    /** @type {Map<string, {propertyId: string, propertyTitle: string, issues: any[]}>} */
    const byId = new Map();
    for (const p of props) {
        const issues = ruleCheck(p, dupes);
        byId.set(String(p.id), { propertyId: String(p.id), propertyTitle: p.title || '(untitled)', issues });
    }
    if (useAi && props.length > 0) {
        const BATCH = 5;
        for (let i = 0; i < props.length; i += BATCH) {
            const batch = props.slice(i, i + BATCH);
            const results = await aiBatchCheck(batch);
            if (!results) continue;
            for (const r of results) {
                const slot = byId.get(String(r.propertyId));
                if (!slot || !Array.isArray(r.issues)) continue;
                for (const issue of r.issues) {
                    if (!issue || !issue.field || !issue.message) continue;
                    slot.issues.push({
                        field: String(issue.field),
                        severity: ['low', 'medium', 'high'].includes(issue.severity) ? issue.severity : 'low',
                        message: String(issue.message),
                        suggestion: issue.suggestion ? String(issue.suggestion) : undefined,
                        source: 'ai',
                    });
                }
            }
        }
    }
    const items = Array.from(byId.values()).filter(x => x.issues.length > 0);
    return { items, scanned: props.length, flagged: items.length };
}

// ─── Routes ──────────────────────────────────────────────────────────────────

router.get('/', verifyAdminRole, async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit) || 200, 500);
        const useAi = req.query.ai !== '0';
        const result = await runScan(limit, { useAi });
        res.json(result);
    } catch (err) {
        console.error('[property-audit GET]', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/dispatch', verifyAdminRole, express.json(), async (req, res) => {
    try {
        const limit = Math.min(parseInt((req.body && req.body.limit) || req.query.limit) || 500, 2000);
        const useAi = (req.body && req.body.ai) !== false && req.query.ai !== '0';
        const result = await runScan(limit, { useAi });

        let persisted = 0;
        for (const item of result.items) {
            const sev = highestSeverity(item.issues);
            try {
                await pool.query(
                    `INSERT INTO property_audits (property_id, issues, severity)
                     VALUES ($1, $2::jsonb, $3)`,
                    [item.propertyId, JSON.stringify(item.issues), sev]
                );
                persisted += 1;
            } catch (e) {
                console.error('[property-audit dispatch] insert failed:', e.message);
            }
        }
        res.json({ scanned: result.scanned, flagged: result.flagged, persisted });
    } catch (err) {
        console.error('[property-audit dispatch]', err);
        res.status(500).json({ error: err.message });
    }
});

router.get('/results', verifyAdminRole, async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit) || 100, 500);
        const severity = req.query.severity || null;
        const params = [limit];
        let where = '';
        if (severity) {
            where = 'WHERE pa.severity = $2';
            params.push(severity);
        }
        const { rows } = await pool.query(
            `SELECT pa.id, pa.property_id, pa.issues, pa.severity, pa.created_at,
                    p.title AS property_title
             FROM property_audits pa
             LEFT JOIN properties p ON p.id::text = pa.property_id
             ${where}
             ORDER BY pa.created_at DESC
             LIMIT $1`,
            params
        );
        res.json({ items: rows, count: rows.length });
    } catch (err) {
        console.error('[property-audit results]', err);
        res.status(500).json({ error: err.message });
    }
});

function compactRow(p) {
    return {
        id: String(p.id),
        title: p.title,
        city: p.city,
        neighborhood: p.neighborhood,
        listing_type: p.listing_type,
        property_type: p.property_type,
        bedrooms: p.bedrooms,
        bathrooms: p.bathrooms,
        size_sqm: p.size_sqm,
        price: p.price,
        currency: p.currency,
        construction_status: p.construction_status,
        condition: p.condition,
        description: typeof p.description === 'string' ? p.description.slice(0, 600) : null,
        amenities: Array.isArray(p.amenities) ? p.amenities.slice(0, 20) : null,
    };
}

// ─── AI Auto-Fix ─────────────────────────────────────────────────────────────
async function generateAiFix(property, issues) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error('GEMINI_API_KEY not set');

    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({ model: GEMINI_MODEL });

    const prompt = `You are a data-quality bot. Fix this Nigerian real estate listing.
Property Data: ${JSON.stringify(compactRow(property))}
Issues Detected: ${JSON.stringify(issues)}

RULES:
1. Return ONLY a JSON object of fields to update in the 'properties' table.
2. If listing_type is 'rent' but price > 10,000,000, it's likely 'sale'.
3. For neighborhood sentences, extract the actual location name.
4. If property_type is empty but title says 'Terrace', set to 'terrace'.
5. NEVER recommend or change a price if the current price is '0'.
6. Do NOT invent new descriptions; only fix structural metadata.

Example response: {"property_type": "terrace", "listing_type": "sale"}`;

    const result = await model.generateContent(prompt);
    const response = await result.response;
    const text = response.text().trim();
    
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('AI returned invalid fix format');
    return JSON.parse(m[0]);
}

router.post('/autofix', verifyAdminRole, express.json(), async (req, res) => {
    const { propertyId, issueIds, dryRun = false } = req.body;
    if (!propertyId) return res.status(400).json({ error: 'propertyId required' });

    const client = await pool.connect();
    try {
        // 1. Get current property and audit data
        const { rows: pRows } = await client.query('SELECT * FROM properties WHERE id::text = $1', [propertyId]);
        if (pRows.length === 0) return res.status(404).json({ error: 'Property not found' });
        const property = pRows[0];

        const { rows: aRows } = await client.query('SELECT * FROM property_audits WHERE property_id = $1', [propertyId]);
        let issues = aRows.length > 0 ? (aRows[0].issues || []) : [];
        
        // Filter issues if specific IDs provided (format: auditRowId:index)
        if (Array.isArray(issueIds)) {
            issues = issues.filter((_, idx) => issueIds.includes(`${aRows[0].id}:${idx}`));
        }

        // 2. Generate fix via AI
        const proposed = await generateAiFix(property, issues);
        
        // Whitelist allowed fields for safety
        const ALLOWED = ['city', 'neighborhood', 'property_type', 'listing_type', 'bedrooms', 'bathrooms', 'size_sqm'];
        const filteredProposed = {};
        const patchedFields = [];
        const skipped = [];

        for (const [key, val] of Object.entries(proposed)) {
            if (ALLOWED.includes(key)) {
                filteredProposed[key] = val;
                patchedFields.push(key);
            } else {
                skipped.push({ field: key, reason: 'Field not in autofix whitelist' });
            }
        }

        if (dryRun) {
            return res.json({
                proposed: filteredProposed,
                before: property,
                patchedFields,
                skipped,
                dryRun: true
            });
        }

        // 3. Apply fix
        if (patchedFields.length > 0) {
            const sets = [];
            const params = [];
            for (const [key, val] of Object.entries(filteredProposed)) {
                sets.push(`${key} = $${params.length + 1}`);
                params.push(typeof val === 'object' ? JSON.stringify(val) : val);
            }
            params.push(propertyId);
            await client.query(`UPDATE properties SET ${sets.join(', ')} WHERE id::text = $${params.length}`, params);
        }

        // 4. Cleanup audit if fully resolved (or just delete for now to refresh)
        await client.query('DELETE FROM property_audits WHERE property_id = $1', [propertyId]);

        res.json({ success: true, applied: true, patchedFields });
    } catch (err) {
        console.error('[property-audit autofix]', err);
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

module.exports = router;
