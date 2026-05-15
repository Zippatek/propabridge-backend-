/**
 * AI Data-Quality Auditor.
 *
 * Three endpoints, all admin-only:
 *
 *   GET  /admin/property-audit?limit=200          → live scan, returns issues
 *   POST /admin/property-audit/dispatch           → run + persist into property_audits
 *   GET  /admin/property-audit/results?...        → read recent audits from table
 *   POST /admin/property-audit/autofix            → Claude infer gaps, optional PATCH + audit refresh
 *   POST /admin/property-audit/autofix-batch      → same for up to N recent audited rows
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
const crypto = require('crypto');
const { pool } = require('../config/database');
const quality = require('../services/quality');
const { normalizeListingType } = require('../utils/normalizeListingType');

/**
 * @param {string} propertyId
 * @param {string} field
 * @param {string} issueType
 * @returns {string}
 */
function getFindingHash(propertyId, field, issueType) {
    return crypto.createHash('md5').update(`${propertyId}|${field}|${issueType}`).digest('hex');
}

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
            issues.push({ field: f, severity: 'high', message: `Missing required field: ${f}`, issue_type: 'missing_field' });
        }
    }
    if (typeof p.description === 'string' && p.description.trim().length > 0 && p.description.trim().length < 60) {
        issues.push({ field: 'description', severity: 'medium', message: `Description too short (${p.description.trim().length} chars; min 60)`, issue_type: 'too_short' });
    }
    const price = Number(p.price);
    if (Number.isFinite(price) && price <= 0) {
        issues.push({ field: 'price', severity: 'high', message: 'Price is zero or negative', issue_type: 'invalid_price' });
    }
    const beds = Number(p.bedrooms);
    if (Number.isFinite(beds) && beds > 15) {
        issues.push({ field: 'bedrooms', severity: 'medium', message: `Bedrooms count looks absurd (${beds})`, issue_type: 'absurd_value' });
    }
    const baths = Number(p.bathrooms);
    if (Number.isFinite(baths) && baths > 15) {
        issues.push({ field: 'bathrooms', severity: 'medium', message: `Bathrooms count looks absurd (${baths})`, issue_type: 'absurd_value' });
    }
    const imgs = Array.isArray(p.images) ? p.images : [];
    if (imgs.length === 0 && !p.cover_image_url) {
        issues.push({ field: 'images', severity: 'high', message: 'No images on listing', issue_type: 'missing_images' });
    }
    if (!p.slug || String(p.slug).trim() === '') {
        issues.push({ field: 'slug', severity: 'medium', message: 'Slug is missing', issue_type: 'missing_slug' });
    } else if (duplicateSlugs.has(String(p.slug))) {
        issues.push({ field: 'slug', severity: 'high', message: `Slug "${p.slug}" is duplicated across multiple listings`, issue_type: 'duplicate_slug' });
    }
    if (p.currency && !['NGN', 'USD'].includes(String(p.currency).toUpperCase())) {
        issues.push({ field: 'currency', severity: 'low', message: `Unusual currency: ${p.currency}`, issue_type: 'unusual_currency' });
    }
    if (p.construction_status) {
        const VALID = ['finished', 'semi_finished', 'under_construction', 'off_plan', 'plots'];
        if (!VALID.includes(String(p.construction_status))) {
            issues.push({ field: 'construction_status', severity: 'low', message: `Invalid construction_status: ${p.construction_status}`, issue_type: 'invalid_value' });
        }
    }
    const size = Number(p.size_sqm);
    if (Number.isFinite(size) && size > 0 && size < 10) {
        issues.push({ field: 'size_sqm', severity: 'medium', message: `size_sqm suspiciously small (${size})`, issue_type: 'suspicious_value' });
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
- You MUST provide a stable issueType for each finding (e.g., 'contradiction', 'suspicious_value', 'formatting_issue').

Respond with ONLY a JSON object of shape:
{"results":[{"propertyId":"<id>","issues":[{"field":"<col>","severity":"low|medium|high","message":"<short>","suggestion":"<optional>","issueType":"<slug>"}]}]}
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
                        issue_type: issue.issueType ? String(issue.issueType) : 'ai_anomaly',
                        source: 'ai',
                    });
                }
            }
        }
    }
    const items = Array.from(byId.values()).filter(x => x.issues.length > 0);
    return { items, scanned: props.length, flagged: items.length };
}

// ─── AI auto-fill (deterministic whitelist, no verification_status) ──────────
//
// Developers: before extending, read recent `git log` on api-gateway and match
// patterns in this file + `routes/listings.js` admin PATCH. Do not invent new
// auth or ad-hoc Anthropic wiring.

const AUTOFIX_FIELDS = [
    'city', 'property_type', 'listing_type', 'description', 'summary', 'search_keywords', 'slug',
];
const AUTOFIX_FIELD_SET = new Set(AUTOFIX_FIELDS);

const AI_AUTOFIX_SYSTEM = `You infer MISSING or weak text metadata for one Nigerian real-estate listing row.
You will receive JSON: { "row": { ... }, "targetFields": string[] }.

ABSOLUTE RULES:
- Output ONLY values justified by explicit text already present in row (title, description, overview, summary, neighborhood, address, etc.).
- NEVER invent prices, addresses, amenities, bedroom counts, or neighborhood names not clearly supported by the row text.
- NEVER output verification_status or alter price/currency.
- If you cannot justify a field from the row text with a short citation, return for that key: { "skipped": true, "reason": "<why>" }.
- For listing_type output only "sale" or "rent" when the row text clearly implies it; otherwise skip.
- For slug: produce a URL-safe slug from title/city only when those strings exist; lowercase, hyphen-separated ASCII. If slug would be duplicate or base text is missing, skip with reason.
- For search_keywords: up to 15 short strings justified by row text (city, area, property type words present in title/description).
- For description/summary: only extend or fill when you can compose from explicit row text; do not invent property facts.

Respond with ONLY valid JSON (no markdown), shape:
{"values":{"<field>": <string | string[] | {"skipped":true,"reason":string}> },"citations":{"<field>":"<brief quote from row>"}}`;

function slugifyBase(title, city) {
    const parts = [title, city].filter(Boolean).join(' ');
    let s = String(parts).toLowerCase();
    s = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    s = s.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').replace(/-{2,}/g, '-');
    return s.slice(0, 120) || 'listing';
}

/**
 * @param {string} propertyId
 */
async function fetchFullPropertyRow(propertyId) {
    const { rows } = await pool.query(
        `SELECT id::text AS id, title, slug, city, neighborhood, address,
                listing_type, property_type, bedrooms, bathrooms, size_sqm,
                price, currency, cover_image_url, description, overview, summary, search_keywords,
                amenities, construction_status, condition, images
         FROM properties
         WHERE id::text = $1 AND (deleted_at IS NULL)`,
        [propertyId]
    );
    return rows[0] || null;
}

function rowJsonForAutofixAi(p) {
    return {
        id: String(p.id),
        title: p.title,
        slug: p.slug,
        city: p.city,
        neighborhood: p.neighborhood,
        address: p.address,
        listing_type: p.listing_type,
        property_type: p.property_type,
        description: typeof p.description === 'string' ? p.description.slice(0, 4000) : null,
        overview: typeof p.overview === 'string' ? p.overview.slice(0, 2000) : null,
        summary: typeof p.summary === 'string' ? p.summary.slice(0, 1500) : null,
        search_keywords: p.search_keywords,
        bedrooms: p.bedrooms,
        bathrooms: p.bathrooms,
        size_sqm: p.size_sqm,
        price: p.price,
        currency: p.currency,
        amenities: Array.isArray(p.amenities) ? p.amenities.slice(0, 30) : null,
    };
}

/** @returns {Promise<string>} */
async function uniqueSlug(propertyId, base) {
    let candidate = base;
    let n = 0;
    while (n < 80) {
        const { rows } = await pool.query(
            `SELECT id::text FROM properties WHERE lower(slug) = lower($1) AND id::text <> $2 LIMIT 1`,
            [candidate, propertyId]
        );
        if (rows.length === 0) return candidate;
        n += 1;
        candidate = `${base}-${n + 1}`;
    }
    return `${base}-${Date.now().toString(36)}`;
}

/**
 * @param {{ field: string, message?: string }[]} issues
 */
function targetFieldsFromIssues(issues) {
    const out = new Set();
    for (const iss of issues) {
        if (!iss || !iss.field) continue;
        const f = String(iss.field);
        if (AUTOFIX_FIELD_SET.has(f)) out.add(f);
        if (f === 'images' || f === 'cover_image_url') {
            /* not autofixable — skip */
        }
    }
    return Array.from(out);
}

function parseIssueRef(ref) {
    const s = String(ref);
    const idx = s.lastIndexOf(':');
    if (idx <= 0) return null;
    const auditId = s.slice(0, idx);
    const index = parseInt(s.slice(idx + 1), 10);
    if (!/^[0-9a-f-]{36}$/i.test(auditId) || !Number.isFinite(index)) return null;
    return { auditId, index };
}

async function aiAutofixSuggest(row, targetFields) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return { error: 'ANTHROPIC_API_KEY not configured' };
    const body = {
        model: ANTHROPIC_MODEL,
        max_tokens: 2500,
        system: AI_AUTOFIX_SYSTEM,
        messages: [
            {
                role: 'user',
                content: JSON.stringify({
                    row: rowJsonForAutofixAi(row),
                    targetFields,
                }),
            },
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
            const t = await res.text().catch(() => '');
            console.error('[property-audit autofix ai]', res.status, t);
            return { error: `Anthropic error (${res.status})` };
        }
        const json = await res.json();
        const text = (json.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
        const m = text.match(/\{[\s\S]*\}/);
        if (!m) return { error: 'AI returned no JSON object' };
        const parsed = JSON.parse(m[0]);
        return { parsed };
    } catch (e) {
        console.error('[property-audit autofix ai] failed:', e.message);
        return { error: e.message };
    }
}

async function runScanSingleProperty(propertyId, { useAi = true } = {}) {
    const row = await fetchFullPropertyRow(propertyId);
    if (!row) return null;
    const dupes = await findDuplicateSlugs();
    const issues = ruleCheck(row, dupes);
    if (useAi) {
        const results = await aiBatchCheck([row]);
        if (results) {
            for (const r of results) {
                if (String(r.propertyId) !== String(row.id)) continue;
                if (!Array.isArray(r.issues)) continue;
                for (const issue of r.issues) {
                    if (!issue || !issue.field || !issue.message) continue;
                    issues.push({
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
    return {
        propertyId: String(row.id),
        propertyTitle: row.title || '(untitled)',
        issues,
    };
}

async function upsertIssue(client, propertyId, issue, scanId) {
    const hash = getFindingHash(propertyId, issue.field, issue.issue_type);
    await client.query(
        `INSERT INTO property_audits (
            finding_hash, property_id, field, issue_type, severity, message, suggestion, status, scan_id, last_seen_at, source
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'OPEN', $8, NOW(), $9)
        ON CONFLICT (finding_hash)
        DO UPDATE SET
            severity = EXCLUDED.severity,
            message = EXCLUDED.message,
            suggestion = EXCLUDED.suggestion,
            status = 'OPEN',
            scan_id = EXCLUDED.scan_id,
            last_seen_at = NOW(),
            source = EXCLUDED.source,
            occurrence_count = property_audits.occurrence_count + 1`,
        [hash, propertyId, issue.field, issue.issue_type, issue.severity, issue.message, issue.suggestion, scanId, issue.source || 'rule']
    );
}

async function resolveStaleIssues(client, propertyIds, scanId) {
    // Mark as RESOLVED any 'OPEN' issues for the scanned properties that were NOT seen in this scan
    const result = await client.query(
        `UPDATE property_audits
         SET status = 'RESOLVED', resolved_at = NOW()
         WHERE property_id = ANY($1)
           AND status = 'OPEN'
           AND scan_id <> $2`,
        [propertyIds, scanId]
    );
    return result.rowCount || 0;
}

async function replaceAuditsForProperty(propertyId, scanItem, fixLogAppend) {
    const client = await pool.connect();
    try {
        const scanId = crypto.randomUUID();
        await client.query('BEGIN');
        
        // 1. Upsert new findings
        if (scanItem.issues && scanItem.issues.length > 0) {
            for (const issue of scanItem.issues) {
                await upsertIssue(client, propertyId, issue, scanId);
            }
        }

        // 2. Resolve missing findings for this property
        await resolveStaleIssues(client, [propertyId], scanId);

        // 3. Append to fix log if provided
        if (fixLogAppend && fixLogAppend.length > 0) {
            await client.query(
                `UPDATE property_audits 
                 SET fix_log = fix_log || $1::jsonb
                 WHERE property_id = $2`,
                [JSON.stringify(fixLogAppend), propertyId]
            );
        }

        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK');
        console.error('[property-audit replaceAudits] failed:', e.message);
        throw e;
    } finally {
        client.release();
    }
}

/**
 * @returns {Promise<object>}
 */
async function runPropertyAutofixJob({
    propertyId,
    issueIds = null,
    dryRun = false,
}) {
    const pid = String(propertyId || '').trim();
    if (!pid) {
        const err = new Error('propertyId required');
        err.statusCode = 400;
        throw err;
    }

    const row = await fetchFullPropertyRow(pid);
    if (!row) {
        const err = new Error('Property not found');
        err.statusCode = 404;
        throw err;
    }

    /** @type {{ field: string, severity: string, message: string, suggestion?: string, source?: string }[]} */
    let scopedIssues = [];

    if (Array.isArray(issueIds) && issueIds.length > 0) {
        const refs = issueIds.map(parseIssueRef).filter(Boolean);
        if (refs.length === 0) {
            const err = new Error('issueIds must be like "<auditUuid>:<index>"');
            err.statusCode = 400;
            throw err;
        }
        const auditId = refs[0].auditId;
        const { rows: arows } = await pool.query(
            `SELECT finding_hash as id, property_id, field, issue_type, message, severity, suggestion FROM property_audits WHERE finding_hash = $1`,
            [auditId]
        );
        if (arows.length === 0 || String(arows[0].property_id) !== pid) {
            const err = new Error('Audit record not found for this property');
            err.statusCode = 400;
            throw err;
        }
        scopedIssues = [arows[0]];
    } else {
        const { rows } = await pool.query(
            `SELECT field, issue_type, message, severity, suggestion FROM property_audits
             WHERE property_id = $1 AND status = 'OPEN'`,
            [pid]
        );
        scopedIssues = rows;
    }

    const dupes = await findDuplicateSlugs();
    let targetFields = targetFieldsFromIssues(scopedIssues);
    if (targetFields.length === 0 && (!issueIds || issueIds.length === 0)) {
        scopedIssues = ruleCheck(row, dupes);
        targetFields = targetFieldsFromIssues(scopedIssues);
    }
    if (targetFields.length === 0) {
        return {
            proposed: {},
            before: {},
            applied: false,
            patchedFields: [],
            skipped: [{ field: '_', reason: 'No autofixable fields in selected scope (see city, property_type, … whitelist).' }],
            dryRun,
        };
    }

    const ai = await aiAutofixSuggest(row, targetFields);
    if (ai.error) {
        const err = new Error(ai.error);
        err.statusCode = 503;
        throw err;
    }
    const { values = {} } = ai.parsed || {};

    /** @type {Record<string, unknown>} */
    const proposed = {};
    /** @type {{ field: string, reason: string }[]} */
    const skipped = [];
    /** @type {Record<string, unknown>} */
    const before = {};

    for (const field of targetFields) {
        const raw = values[field];
        if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.skipped) {
            skipped.push({ field, reason: String(raw.reason || 'skipped') });
            continue;
        }
        if (field === 'listing_type') {
            const n = normalizeListingType(raw);
            if (n === null || n === undefined) {
                skipped.push({ field, reason: 'Could not normalize listing_type' });
                continue;
            }
            if (n === row.listing_type) continue;
            proposed[field] = n;
            before[field] = row.listing_type;
            continue;
        }
        if (field === 'search_keywords') {
            const arr = Array.isArray(raw) ? raw.map(x => String(x).trim()).filter(Boolean).slice(0, 15) : [];
            if (arr.length === 0) {
                skipped.push({ field, reason: 'No keywords inferred' });
                continue;
            }
            proposed[field] = arr;
            before[field] = row.search_keywords;
            continue;
        }
        if (field === 'slug') {
            if (typeof raw !== 'string' || !raw.trim()) {
                skipped.push({ field, reason: 'No slug string from model' });
                continue;
            }
            let base = slugifyBase(raw, null);
            if (!base) base = slugifyBase(row.title, row.city);
            const finalSlug = await uniqueSlug(pid, base);
            if (finalSlug === row.slug) continue;
            proposed[field] = finalSlug;
            before[field] = row.slug;
            continue;
        }
        if (field === 'description' || field === 'summary' || field === 'city' || field === 'property_type') {
            if (typeof raw !== 'string' || !raw.trim()) {
                skipped.push({ field, reason: 'Empty value' });
                continue;
            }
            const v = raw.trim();
            if (row[field] === v) continue;
            proposed[field] = v;
            before[field] = row[field];
        }
    }

    const patchedKeys = Object.keys(proposed);
    if (patchedKeys.length === 0) {
        return {
            proposed,
            before,
            applied: false,
            patchedFields: [],
            skipped,
            dryRun: !!dryRun,
        };
    }
    if (dryRun) {
        return {
            proposed,
            before,
            applied: false,
            patchedFields: patchedKeys,
            skipped,
            dryRun: true,
        };
    }

    const sets = [];
    const vals = [];
    let i = 1;
    for (const k of patchedKeys) {
        const v = proposed[k];
        if (k === 'search_keywords') {
            sets.push(`search_keywords = $${i++}::text[]`);
            vals.push(Array.isArray(v) ? v : []);
        } else {
            sets.push(`${k} = $${i++}`);
            vals.push(v);
        }
    }
    sets.push('updated_at = NOW()');
    vals.push(pid);

    await pool.query(
        `UPDATE properties SET ${sets.join(', ')} WHERE id::text = $${i}`,
        vals
    );

    const fixEntry = {
        at: new Date().toISOString(),
        dryRun: false,
        patchedFields: patchedKeys,
        proposed,
        skipped,
    };

    const refreshed = await runScanSingleProperty(pid, { useAi: true });
    if (refreshed) {
        await replaceAuditsForProperty(pid, refreshed, [fixEntry]);
    }

    return {
        proposed,
        before,
        applied: true,
        patchedFields: patchedKeys,
        skipped,
        dryRun: false,
    };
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

        const scanId = crypto.randomUUID();
        const client = await pool.connect();
        let persisted = 0;
        let resolvedCount = 0;

        try {
            await client.query('BEGIN');
            const propertyIds = result.items.map(it => it.propertyId);

            for (const item of result.items) {
                for (const issue of item.issues) {
                    await upsertIssue(client, item.propertyId, issue, scanId);
                    persisted += 1;
                }
            }

            // Reconciliation Pass: Resolve issues that were NOT seen in this scan for these properties
            if (propertyIds.length > 0) {
                resolvedCount = await resolveStaleIssues(client, propertyIds, scanId);
            }

            await client.query('COMMIT');
            res.json({ 
                scanned: result.scanned, 
                flagged: result.flagged, 
                persisted, 
                resolved: resolvedCount 
            });
        } catch (e) {
            await client.query('ROLLBACK');
            throw e;
        } finally {
            client.release();
        }
    } catch (err) {
        console.error('[property-audit dispatch]', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /admin/property-audit/autofix
 * Body: { propertyId, issueIds?: string[], dryRun?: boolean }
 * issueIds format: "<auditRowUuid>:<issueIndex>" (index in stored issues array)
 *
 * Contributors: read recent `git log` and match the property-audit + listings
 * admin PATCH patterns before adding fields or changing Anthropic contracts.
 */
router.post('/autofix', verifyAdminRole, express.json(), async (req, res) => {
    try {
        const body = req.body || {};
        const out = await runPropertyAutofixJob({
            propertyId: body.propertyId,
            issueIds: Array.isArray(body.issueIds) ? body.issueIds : null,
            dryRun: Boolean(body.dryRun),
        });
        res.json(out);
    } catch (err) {
        const code = err.statusCode || 500;
        console.error('[property-audit autofix]', err.message);
        res.status(code).json({ error: err.message });
    }
});

/**
 * POST /admin/property-audit/autofix-batch
 * Body: { limit?: number } — processes distinct properties from recent non-empty audits
 */
router.post('/autofix-batch', verifyAdminRole, express.json(), async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt((req.body && req.body.limit) || 10, 10) || 10, 1), 50);
        const { rows } = await pool.query(
            `SELECT property_id FROM (
                 SELECT DISTINCT ON (property_id) property_id, created_at AS ca
                 FROM property_audits
                 WHERE jsonb_array_length(COALESCE(issues, '[]'::jsonb)) > 0
                 ORDER BY property_id, created_at DESC
             ) x
             ORDER BY ca DESC
             LIMIT $1`,
            [limit]
        );
        const props = rows;
        const results = [];
        for (const r of props) {
            try {
                const out = await runPropertyAutofixJob({
                    propertyId: r.property_id,
                    issueIds: null,
                    dryRun: false,
                });
                results.push({ propertyId: r.property_id, ...out });
            } catch (e) {
                results.push({ propertyId: r.property_id, error: e.message });
            }
        }
        res.json({ limit, processed: results.length, results });
    } catch (err) {
        console.error('[property-audit autofix-batch]', err);
        res.status(500).json({ error: err.message });
    }
});

router.get('/results', verifyAdminRole, async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit) || 100, 500);
        const severity = req.query.severity || null;
        const status = req.query.status || 'OPEN'; // Default to OPEN issues
        
        const params = [limit];
        let whereClauses = [];
        
        if (severity) {
            whereClauses.push(`pa.severity = $${params.length + 1}`);
            params.push(severity);
        }
        
        if (status && status !== 'all') {
            whereClauses.push(`pa.status = $${params.length + 1}`);
            params.push(status.toUpperCase());
        }

        const where = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
        
        const { rows } = await pool.query(
            `SELECT 
                pa.property_id,
                p.title AS property_title,
                pa.property_id as id, -- For React key if needed
                JSON_AGG(JSON_BUILD_OBJECT(
                    'id', pa.finding_hash,
                    'field', pa.field,
                    'message', pa.message,
                    'severity', pa.severity,
                    'suggestion', pa.suggestion,
                    'issueType', pa.issue_type,
                    'status', pa.status,
                    'source', pa.source,
                    'last_seen_at', pa.last_seen_at,
                    'created_at', pa.first_seen_at
                )) AS issues,
                MAX(pa.severity) as severity,
                MAX(pa.last_seen_at) as created_at
             FROM property_audits pa
             LEFT JOIN properties p ON p.id::text = pa.property_id
             ${where}
             GROUP BY pa.property_id, p.title
             ORDER BY created_at DESC
             LIMIT $1`,
            params
        );

        // Attach health scores
        const pids = rows.map(r => r.property_id);
        const scores = await quality.getBatchHealthScores(pids);
        const items = rows.map(r => ({
            ...r,
            health_score: scores[r.property_id] || 100
        }));

        res.json({ items, count: items.length });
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

module.exports = router;
