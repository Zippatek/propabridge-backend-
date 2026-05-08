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
 *   • AI-based    — Claude Sonnet (claude-sonnet-4-5) called in batches of 5,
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

// ─── AI batch check ──────────────────────────────────────────────────────────

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_MODEL = 'claude-sonnet-4-5';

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

async function aiBatchCheck(batch) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return null;
    const body = {
        model: ANTHROPIC_MODEL,
        max_tokens: 1500,
        system: AI_SYSTEM,
        messages: [
            { role: 'user', content: `Rows:\n${JSON.stringify(batch.map(compactRow))}` },
        ],
    };
    try {
        const res = await fetch(ANTHROPIC_URL, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-api-key': apiKey,
                'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            console.error('[property-audit ai] anthropic', res.status, await res.text().catch(() => ''));
            return null;
        }
        const json = await res.json();
        const text = (json.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
        const m = text.match(/\{[\s\S]*\}/);
        if (!m) return null;
        const parsed = JSON.parse(m[0]);
        return Array.isArray(parsed.results) ? parsed.results : null;
    } catch (e) {
        console.error('[property-audit ai] failed:', e.message);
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

module.exports = router;
