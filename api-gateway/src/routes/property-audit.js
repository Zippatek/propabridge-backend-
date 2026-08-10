/**
 * AI Data-Quality Auditor.
 *
 * Three endpoints, all admin-only:
 *
 *   GET  /admin/property-audit?limit=200          → live scan, returns issues
 *   POST /admin/property-audit/dispatch           → run + persist into property_audits
 *   GET  /admin/property-audit/results?...        → read recent audits from table
 *   POST /admin/property-audit/autofix            → Gemini infers gaps, optional PATCH + audit refresh
 *   POST /admin/property-audit/autofix-batch      → same for up to N recent audited rows
 *
 * Findings come from two layers:
 *
 *   • Rule-based  — exact, cheap; field-level checks (missing required, absurd
 *                   values, slug duplicates, etc).
 *   • AI-based    — Gemini Flash (gemini-3.5-flash) called in batches of 5,
 *                   strictly told to never fabricate facts.

 *
 * The AI batch scan layer is best-effort: if GOOGLE_API_KEY / GEMINI_API_KEY is not
 * set or the call fails, we still return rule findings.
 *
 * The AI-assisted Autofix suggestion layer uses Anthropic Claude (claude-3-5-sonnet-20241022)
 * and requires ANTHROPIC_API_KEY.
 */

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { pool } = require('../config/database');
const { getProperties, getProperty } = require('../services/db');
const quality = require('../services/quality');
const { normalizeListingType } = require('../utils/normalizeListingType');

/**
 * @param {string} propertyId
 * @param {string} field
 * @param {string} issueType
 * @returns {string}
 */
function getFindingHash(propertyId, field, issueType) {
    // SHA-256 is more robust than MD5 and satisfies security scanners.
    return crypto.createHash('sha256').update(`${propertyId}|${field}|${issueType}`).digest('hex');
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

/** Combined marketing copy for per-sqm / rent-sale heuristics */
function listingTextBlob(p) {
    return [
        typeof p.description === 'string' ? p.description : '',
        typeof p.overview === 'string' ? p.overview : '',
        typeof p.summary === 'string' ? p.summary : '',
        typeof p.title === 'string' ? p.title : '',
    ]
        .join('\n')
        .toLowerCase();
}

const _PER_SQM_DOC_RE = /\b(per\s*sqm|per\s*sq\s*m|\/sqm|psqm|per\s*annum\s*per\s*sqm|per\s*m\s*2|m²|sqm)\b/i;

function hasPerSqmDocumentation(p) {
    return _PER_SQM_DOC_RE.test(listingTextBlob(p));
}

/**
 * Optional analyst note for API consumers (no extra DB column).
 * @param {Record<string, unknown>} p
 * @returns {string|null}
 */
function inferPricingModelNotes(p) {
    const parts = [];
    const lt = normalizeListingType(p.listing_type);
    const intent = String(p.intent || '')
        .trim()
        .toLowerCase();
    if (lt && intent) {
        const rentLike = lt === 'rent';
        const intentRent = /\b(rent|let|lease)\b/.test(intent) || intent === 'rent';
        const intentSale = /\b(buy|sale|purchase|invest)\b/.test(intent) || intent === 'buy' || intent === 'sale';
        if (rentLike && intentSale) {
            parts.push('Intent suggests buy/sale but listing_type is rent — confirm annual rent vs total sale semantics');
        }
        if (!rentLike && intentRent) {
            parts.push('Intent suggests rent but listing_type is sale — verify price is full purchase not rent');
        }
    }
    if (lt === 'rent' && hasPerSqmDocumentation(p)) {
        parts.push('Copy references per sqm — headline price may be rate/area/month not total annual (NGN context)');
    }
    const pt = String(p.property_type || '').toLowerCase();
    const isLand = pt === 'land' || /\b(plot|plots|acre)\b/.test(pt);
    if (isLand && hasPerSqmDocumentation(p)) {
        parts.push('Land/plot: price may be per-sqm while built/plot fields are absolute areas');
    }
    return parts.length ? parts.join(' · ') : null;
}

/**
 * Babban-style: tiny built vs large plot with per-sqm language → avoid treating headline as full parcel price.
 */
function landPerSqmHeuristic(p) {
    const blob = listingTextBlob(p);
    if (!_PER_SQM_DOC_RE.test(blob) && !/\b(per\s*plot|per\s*acre)\b/i.test(blob)) return null;
    const plot = Number(p.declared_plot_size_sqm);
    const built = Number(p.built_up_area_sqm);
    const size = Number(p.size_sqm);
    const pt = String(p.property_type || '').toLowerCase();
    const isLand = pt === 'land' || /\b(plot|plots|acre)\b/.test(pt);
    if (!Number.isFinite(plot) || plot <= 0) return null;
    if (Number.isFinite(built) && built > 0 && plot / built >= 25) {
        return { active: true, reason: 'Large declared plot vs small built-up area with per-area phrasing — verify price unit' };
    }
    if (Number.isFinite(size) && size > 0 && plot / size >= 25) {
        return { active: true, reason: 'Declared plot much larger than size_sqm with per-area phrasing — headline may be partial/rate' };
    }
    const cs = String(p.construction_status || '').toLowerCase();
    if ((cs === 'plots' || isLand) && plot > 500) {
        return { active: true, reason: 'Plot/land listing with per-area language — price may be rate not full parcel' };
    }
    return null;
}

/**
 * @param {Record<string, unknown>} p
 * @param {Set<string>} duplicateSlugs
 * @returns {{field: string, severity: 'high'|'medium'|'low', message: string, suggestion?: string, issueType?: string}[]}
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
    const ltNorm = normalizeListingType(p.listing_type);
    const currency = String(p.currency || '').toUpperCase();
    const sizeSqm = Number(p.size_sqm);

    if (Number.isFinite(price) && price <= 0) {
        const rentDoc = ltNorm === 'rent' && currency === 'NGN' && hasPerSqmDocumentation(p);
        if (rentDoc) {
            issues.push({
                field: 'price',
                severity: 'low',
                message: 'Price is zero or unset while copy documents per-sqm or per-period pricing — confirm stored total vs rate',
                issue_type: 'informational_price_per_sqm',
            });
        } else {
            issues.push({ field: 'price', severity: 'high', message: 'Price is zero or negative', issue_type: 'invalid_price' });
        }
    } else if (
        Number.isFinite(price) &&
        price > 0 &&
        ltNorm === 'rent' &&
        currency === 'NGN' &&
        hasPerSqmDocumentation(p) &&
        Number.isFinite(sizeSqm) &&
        sizeSqm > 0
    ) {
        const impliedAnnualPsqm = (price * 12) / sizeSqm;
        if (impliedAnnualPsqm < 500 && price < sizeSqm * 800) {
            issues.push({
                field: 'price',
                severity: 'low',
                message:
                    'Rent listing: headline price is small vs size — may be per-sqm/month rate in the price field (check description for per-sqm / per annum per sqm)',
                issue_type: 'informational_price_per_sqm',
            });
        }
    }

    const landHint = landPerSqmHeuristic(p);
    if (landHint && Number.isFinite(price) && price > 0 && price < 500000 && hasPerSqmDocumentation(p)) {
        issues.push({
            field: 'price',
            severity: 'low',
            message: `${landHint.reason}; low headline vs plot context — not treating as missing total price`,
            issue_type: 'informational_price_per_sqm',
        });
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

// ─── AI batch check (Google Gemini REST) ───────────────────────────────────

const GEMINI_REST_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

function getGeminiApiKey() {
    return String(process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || '').trim();
}

function geminiPropertyAuditModel() {
    return String(process.env.GEMINI_PROPERTY_AUDIT_MODEL || '').trim() || 'gemini-3.5-flash';
}

function geminiPropertyAutofixModel() {
    const alt = String(process.env.GEMINI_PROPERTY_AUTOFIX_MODEL || '').trim();
    return alt || geminiPropertyAuditModel();
}

/**
 * Strip common ``` / ```json fences around model output before JSON.parse.
 */
function stripModelJsonFences(raw) {
    let t = String(raw || '').trim();
    if (!t.startsWith('```')) return t;
    t = t.replace(/^```(?:json|JSON)?\s*\r?\n?/, '');
    const close = t.lastIndexOf('```');
    if (close !== -1) t = t.slice(0, close);
    return t.trim();
}

/**
 * Pull first top-level `{ ... }` block from normalized text (handles minor fence noise).
 */
function extractJsonObjectString(text) {
    const cleaned = stripModelJsonFences(text);
    const m = cleaned.match(/\{[\s\S]*\}/);
    return m ? m[0] : null;
}

function geminiResponseText(respJson) {
    const parts = respJson?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return '';
    return parts.map(p => (p && typeof p.text === 'string' ? p.text : '')).join('').trim();
}

/**
 * @param {{ model: string, systemInstruction: string, userText: string, maxOutputTokens: number }} p
 */
async function geminiGenerateContent({ model, systemInstruction, userText, maxOutputTokens }) {
    const apiKey = getGeminiApiKey();
    if (!apiKey) {
        return { ok: false, status: 0, bodyText: '', error: 'no_api_key' };
    }
    const url = `${GEMINI_REST_BASE}/${encodeURIComponent(model)}:generateContent`;
    const body = {
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: 'user', parts: [{ text: userText }] }],
        generationConfig: {
            maxOutputTokens,
            responseMimeType: 'application/json',
        },
    };
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-goog-api-key': apiKey,
            },
            body: JSON.stringify(body),
        });
        const bodyText = await res.text().catch(() => '');
        if (!res.ok) {
            return { ok: false, status: res.status, bodyText };
        }
        let json;
        try {
            json = JSON.parse(bodyText);
        } catch {
            return { ok: false, status: res.status, bodyText: 'Invalid JSON from Gemini' };
        }
        const text = geminiResponseText(json);
        if (!text) {
            return { ok: false, status: res.status, bodyText: bodyText.slice(0, 400) };
        }
        return { ok: true, status: res.status, text };
    } catch (e) {
        return { ok: false, status: 0, bodyText: e.message || String(e) };
    }
}

const CANONICAL_AI_ISSUE_TYPES = new Set([
    'contradiction',
    'suspicious_value',
    'formatting_issue',
    'inconsistent_metadata'
]);

const AI_SYSTEM = `You are an expert data-quality auditor for Nigerian real-estate listings.
You will receive a JSON array of property rows. For each row you must report any anomalies, contradictions, or suspect values.

SEMANTICS — BEFORE FLAGGING PRICE OR INTENT:
- listing_type "rent" implies recurring rent (often annual for residential); "sale" is one-time purchase. Align with intent when present (buy/rent/invest).
- When description/overview mentions per sqm, psqm, "/sqm", "per annum per sqm", the headline price may be a rate per unit area or per month per sqm — do NOT flag as "invalid" or "<=0" solely because the numeric value looks small vs total area; say it may be a unit rate if the text supports that.
- Land/plot rows may carry per-sqm or per-plot pricing while declared_plot_size_sqm / built_up_area_sqm differ — prefer an informational note rather than a harsh contradiction.

HARD RULES — NEVER VIOLATE:
- Only flag issues based on the data supplied. Never invent facts, prices, or context.
- If a field is plausible given the other fields, do not flag it.
- Do NOT comment on missing fields — those are handled by the rule checker.
- Be concise and specific. Each message must reference an actual value from the row.
- You MUST provide a stable issueType for each finding. Choose strictly from: 'contradiction', 'suspicious_value', 'formatting_issue', 'inconsistent_metadata'.

Respond with ONLY a JSON object of shape:
{"results":[{"propertyId":"<id>","issues":[{"field":"<col>","severity":"low|medium|high","message":"<short>","suggestion":"<optional>","issueType":"'contradiction'|'suspicious_value'|'formatting_issue'|'inconsistent_metadata'"}]}]}
If a row has no issues, return an empty issues array for it. Do not wrap in markdown.`;

function compactRow(p) {
    return {
        id: String(p.id),
        title: p.title,
        city: p.city,
        neighborhood: p.neighborhood,
        listing_type: p.listing_type,
        intent: p.intent,
        property_type: p.property_type,
        bedrooms: p.bedrooms,
        bathrooms: p.bathrooms,
        size_sqm: p.size_sqm,
        declared_plot_size_sqm: p.declared_plot_size_sqm,
        built_up_area_sqm: p.built_up_area_sqm,
        price: p.price,
        currency: p.currency,
        construction_status: p.construction_status,
        condition: p.condition,
        description: typeof p.description === 'string' ? p.description.slice(0, 600) : null,
        overview: typeof p.overview === 'string' ? p.overview.slice(0, 400) : null,
        amenities: Array.isArray(p.amenities) ? p.amenities.slice(0, 20) : null,
    };
}

async function aiBatchCheck(batch) {
    if (!getGeminiApiKey()) return null;
    const model = geminiPropertyAuditModel();
    const userText = `Return ONLY raw JSON (no markdown). Rows:\n${JSON.stringify(batch.map(compactRow))}`;
    try {
        const out = await geminiGenerateContent({
            model,
            systemInstruction: `${AI_SYSTEM}\n\nYou must return ONLY raw JSON with no markdown fences.`,
            userText,
            maxOutputTokens: 8192,
        });
        if (!out.ok) {
            console.warn(
                '[property-audit ai] Gemini batch unavailable; continuing with rules only.',
                out.status,
                String(out.bodyText || '').slice(0, 200)
            );
            return null;
        }
        const jsonStr = extractJsonObjectString(out.text);
        if (!jsonStr) return null;
        const parsed = JSON.parse(jsonStr);
        return Array.isArray(parsed.results) ? parsed.results : null;
    } catch (e) {
        console.warn('[property-audit ai] Gemini batch failed; continuing with rules only:', e.message);
        return null;
    }
}

// ─── Core scan ───────────────────────────────────────────────────────────────

async function fetchProperties(limit) {
    return await getProperties({ limit });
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

                    // Priority 5: Deduplicate Rules vs AI findings
                    const hasRuleViolation = slot.issues.some(ruleIssue => ruleIssue.field === String(issue.field));
                    if (hasRuleViolation) continue;

                    // Priority 2: Canonicalize AI issue types
                    const rawType = String(issue.issueType || '').toLowerCase().trim();
                    const validatedType = CANONICAL_AI_ISSUE_TYPES.has(rawType)
                        ? rawType
                        : 'inconsistent_metadata';

                    slot.issues.push({
                        field: String(issue.field),
                        severity: ['low', 'medium', 'high'].includes(issue.severity) ? issue.severity : 'low',
                        message: String(issue.message),
                        suggestion: issue.suggestion ? String(issue.suggestion) : undefined,
                        issue_type: validatedType,
                        source: 'ai',
                    });
                }
            }
        }
    }
    const items = Array.from(byId.values()).filter(x => x.issues.length > 0);
    const scannedPropertyIds = props.map(p => String(p.id));
    return { items, scanned: props.length, flagged: items.length, scannedPropertyIds };
}

// ─── AI auto-fill (deterministic whitelist, no verification_status) ──────────
//
// Developers: before extending, read recent `git log` on api-gateway and match
// patterns in this file + `routes/listings.js` admin PATCH. Do not invent new
// auth or ad-hoc Gemini wiring.

const AUTOFIX_FIELDS = [
    'city',
    'property_type',
    'listing_type',
    'description',
    'summary',
    'search_keywords',
    'slug',
    'neighborhood',
];
const AUTOFIX_FIELD_SET = new Set(AUTOFIX_FIELDS);

const AI_AUTOFIX_SYSTEM = `You infer MISSING or weak text metadata for one Nigerian real-estate listing row.
You will receive JSON: { "row": { ... }, "targetFields": string[], "user_context"?: string }.

When "user_context" is present: use it only as operator guidance (tone, disambiguation, what to prioritize). Never contradict explicit structured row data (price, currency, bedroom counts, city in row) unless user_context only resolves ambiguity already present in row text fields. Never invent new numeric facts from user_context alone.

ABSOLUTE RULES:
- Output ONLY values justified by explicit text already present in row (title, description, overview, summary, neighborhood, address, etc.).
- NEVER invent prices, addresses, amenities, bedroom counts, or neighborhood names not clearly supported by the row text.
- NEVER output verification_status or alter price/currency.
- If you cannot justify a field from the row text with a short citation, return for that key: { "skipped": true, "reason": "<why>" }.
- For listing_type output only "sale" or "rent" when the row text clearly implies it; otherwise skip.
- For slug: produce a URL-safe slug from title/city only when those strings exist; lowercase, hyphen-separated ASCII. If slug would be duplicate or base text is missing, skip with reason.
- For search_keywords: up to 15 short strings justified by row text (city, area, property type words present in title/description).
- For description/summary: only extend or fill when you can compose from explicit row text; do not invent property facts.
- For neighborhood: only a short locality or estate label from row text — never paste long marketing copy here.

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
    return await getProperty(propertyId);
}

function rowJsonForAutofixAi(p) {
    return {
        id: String(p.id),
        title: p.title,
        slug: p.slug,
        city: p.city,
        neighborhood: p.neighborhood,
        estate_name: p.estate_name,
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

const DESC_RULE_MAX_CHARS = 8000;

/** @returns {unknown} */
function truncateProviderDetail(t) {
    const s = String(t || '').trim();
    return s.length > 480 ? `${s.slice(0, 480)}…` : s || undefined;
}

/**
 * @param {string} raw
 * @returns {string}
 */
function humanGeminiFailureMessage(status, raw) {
    const low = String(raw || '').toLowerCase();
    if (
        low.includes('quota') ||
        low.includes('resource exhausted') ||
        low.includes('billing') ||
        low.includes('credit')
    ) {
        return 'Gemini declined the request due to quota or billing limits on your API project.';
    }
    if (status === 429) return 'Gemini rate limit exceeded; try again later.';
    if (status === 401 || status === 403) return 'Gemini API rejected the credentials for this gateway.';
    return status ? `Gemini API error (${status}).` : 'Gemini API request failed.';
}

/**
 * Deterministic autofills from existing row fields when Gemini is unavailable.
 *
 * @param {string} propertyId
 * @param {Record<string, unknown>} row
 * @param {string[]} targetFields
 */
async function applyRuleBasedFixes(propertyId, row, targetFields) {
    /** @type {Record<string, unknown>} */
    const values = {};
    /** @type {{ field: string, reason: string }[]} */
    const skipped = [];
    /** @type {string[]} */
    const extraFields = [];
    const want = new Set(targetFields.map(String));

    const title = typeof row.title === 'string' ? row.title.trim() : '';
    const hay = [row.title, row.address, row.neighborhood, row.city].filter(Boolean).join(' \n ');
    const titleLow = title.toLowerCase();

    /** @returns {boolean} */
    const textEmpty = v =>
        v === null || v === undefined || String(v).trim() === '';

    if (want.has('description') && textEmpty(row.description)) {
        const ov = typeof row.overview === 'string' ? row.overview.trim() : '';
        if (ov.length > 0) {
            values.description = ov.slice(0, DESC_RULE_MAX_CHARS);
        } else {
            skipped.push({ field: 'description', reason: 'No overview text to copy; cannot infer safely.' });
        }
    }

    if (want.has('summary') && textEmpty(row.summary)) {
        const ov = typeof row.overview === 'string' ? row.overview.trim() : '';
        const desc = typeof row.description === 'string' ? row.description.trim() : '';
        const basis = ov || desc;
        if (basis.length > 0) {
            const oneLine = basis.replace(/\s+/g, ' ').trim().slice(0, 380);
            if (oneLine.length >= 40) values.summary = oneLine;
            else skipped.push({ field: 'summary', reason: 'Source text too short to derive a summary safely.' });
        } else {
            skipped.push({ field: 'summary', reason: 'No overview or description to derive summary.' });
        }
    }

    if (want.has('city') && textEmpty(row.city)) {
        const CITY_SPECS = [
            { canon: 'Lagos', alt: [/\blagos\b/i, /\blekki\b/i, /\bvictoria island\b/i, /\bvi\s*,\s*lagos\b/i, /\bikoyi\b/i, /\bajah\b/i] },
            { canon: 'Abuja', alt: [/\babuja\b/i, /\bfct\b/i, /\bgwarinpa\b/i, /\bmaitama\b/i] },
            { canon: 'Kano', alt: [/\bkano\b/i] },
            { canon: 'Port Harcourt', alt: [/\bport harcourt\b/i] },
            { canon: 'Ibadan', alt: [/\bibadan\b/i] },
            { canon: 'Enugu', alt: [/\benugu\b/i] },
            { canon: 'Kaduna', alt: [/\bkaduna\b/i] },
            { canon: 'Uyo', alt: [/\buyo\b/i] },
            { canon: 'Owerri', alt: [/\bowerri\b/i] },
            { canon: 'Calabar', alt: [/\bcalabar\b/i] },
            { canon: 'Benin City', alt: [/\bbenin city\b/i] },
            { canon: 'Jos', alt: [/\bjos\b/i] },
            { canon: 'Ilorin', alt: [/\bilorin\b/i] },
            { canon: 'Abeokuta', alt: [/\babeokuta\b/i] },
        ];
        const hits = [];
        for (const { canon, alt } of CITY_SPECS) {
            if (alt.some(re => re.test(hay))) hits.push(canon);
        }
        const uniq = [...new Set(hits)];
        if (uniq.length === 1) values.city = uniq[0];
        else if (uniq.length > 1) {
            skipped.push({ field: 'city', reason: `Cannot infer safely (ambiguous signals: ${uniq.join(', ')}).` });
        } else {
            skipped.push({
                field: 'city',
                reason: 'No well-known Nigerian city token found in title, address, or neighborhood.',
            });
        }
    }

    if (want.has('property_type') && textEmpty(row.property_type) && title) {
        const RULES = [
            { t: 'semi-detached', re: /\bsemi[\s-]?detached\b/i },
            { t: 'terraced', re: /\bterraced\b|\bterrace\b/i },
            { t: 'duplex', re: /\bduplex\b/i },
            { t: 'bungalow', re: /\bbungalow\b/i },
            { t: 'penthouse', re: /\bpenthouse\b/i },
            { t: 'flat', re: /\bapartment\b|\bflat(s)?\b/i },
            { t: 'villa', re: /\bvilla\b|\bmansion\b/i },
            { t: 'land', re: /\b(plot|plots|acre|acres|hectare|hectares|parcel)\b|\bland\s+(for sale|parcel)\b|\bcommercial land\b/i },
            { t: 'land', re: /\bfenced\s+[^.]{0,40}\b(plot|parcel)\b/i },
            { t: 'shop', re: /\bshop(s)?\b|\bretail\b|\bstore\b|\bmarket stall\b/i },
            { t: 'office', re: /\boffice(\s+space)?\b|\bworkspace\b/i },
            { t: 'commercial', re: /\bcommercial\b|\bplaza\b|\bmall\b/i },
            { t: 'detached', re: /\bdetached\s+(duplex|house|home)\b|\bstandalone\s+duplex\b/i },
            { t: 'detached', re: /\bfreestanding\b|\bstandalone\s+building\b/i },
        ];
        const hits = [];
        for (const { t, re } of RULES) if (re.test(titleLow)) hits.push(t);
        const uniq = [...new Set(hits)];
        if (uniq.length === 1) values.property_type = uniq[0];
        else if (uniq.length > 1) skipped.push({ field: 'property_type', reason: `Ambiguous keywords (${uniq.join(', ')}); cannot infer safely.` });
        else skipped.push({ field: 'property_type', reason: 'No conservative property-type keyword match in title.' });
    }

    if (want.has('slug') && textEmpty(row.slug)) {
        if (!title) {
            skipped.push({ field: 'slug', reason: 'Missing title; cannot slugify safely.' });
        } else {
            const base = slugifyBase(row.title, row.city);
            values.slug = await uniqueSlug(propertyId, base);
        }
    }

    if (want.has('neighborhood')) {
        const nbRaw = row.neighborhood;
        const nb = typeof nbRaw === 'string' ? nbRaw.trim() : '';
        const looksBlob = nb.length > 100 || nb.split(/\s+/).length > 22 || (nb.match(/\./g) || []).length > 2;

        /** @returns {string|null} */
        const estateFromTitle = () => {
            const m = title.match(/[—\-–]\s*([^,—\-–]{3,80}(?:Estate|estate|Homes|Heights|Villa|Villas))\b/);
            if (m) return m[1].replace(/\s+/g, ' ').trim();
            const m2 = title.match(/\b(?:in|at)\s+([A-Za-z0-9][\w\s]{2,60}(?:Estate|estate|Phase|Extension))\b/);
            if (m2) return m2[1].replace(/\s+/g, ' ').trim();
            const m3 = title.match(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s+(North|South|East|West)\b/);
            if (m3) return `${m3[1]} ${m3[2]}`;
            return null;
        };

        if (looksBlob && nb) {
            const est = (typeof row.estate_name === 'string' && row.estate_name.trim()) || estateFromTitle();
            if (est) {
                const fromRules = values.description != null ? String(values.description).trim() : '';
                const fromRow = typeof row.description === 'string' ? row.description.trim() : '';
                const curDesc = fromRules || fromRow;
                const chunk = nb.length > DESC_RULE_MAX_CHARS - 200 ? nb.slice(0, DESC_RULE_MAX_CHARS - 200) : nb;
                const merged = curDesc
                    ? `${curDesc}\n\n[Neighborhood note moved from field]\n${chunk}`.slice(0, DESC_RULE_MAX_CHARS)
                    : chunk.slice(0, DESC_RULE_MAX_CHARS);
                values.neighborhood = est;
                values.description = merged;
                extraFields.push('description');
            } else {
                skipped.push({
                    field: 'neighborhood',
                    reason: 'Neighborhood looks like prose but no short estate label could be extracted from title or estate_name.',
                });
            }
        } else if (!looksBlob && textEmpty(row.neighborhood) && title) {
            const est = (typeof row.estate_name === 'string' && row.estate_name.trim()) || estateFromTitle();
            if (est) values.neighborhood = est;
            else skipped.push({ field: 'neighborhood', reason: 'Cannot infer a short neighborhood label from existing row data.' });
        }
    }

    return { values, skipped, extraFields };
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
    const s = String(ref || '').trim();
    if (!/^[0-9a-f]{32}$/i.test(s)) return null;
    return { auditId: s };
}

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_MODEL = 'claude-3-5-sonnet-20241022';

async function aiAutofixSuggest(row, targetFields, userContext) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
        return {
            ok: false,
            message: 'ANTHROPIC_API_KEY not configured',
            provider_detail: undefined
        };
    }

    const uc = userContext && String(userContext).trim() ? String(userContext).trim().slice(0, 2000) : '';
    const payload = {
        row: rowJsonForAutofixAi(row),
        targetFields,
    };
    if (uc) payload.user_context = uc;

    const body = {
        model: ANTHROPIC_MODEL,
        max_tokens: 2500,
        system: AI_AUTOFIX_SYSTEM,
        messages: [
            {
                role: 'user',
                content: JSON.stringify(payload),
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
            return {
                ok: false,
                message: `Anthropic error (${res.status})`,
                provider_detail: truncateProviderDetail(t)
            };
        }
        const json = await res.json();
        const text = (json.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
        const m = text.match(/\{[\s\S]*\}/);
        if (!m) {
            return {
                ok: false,
                message: 'AI returned no JSON object',
                provider_detail: truncateProviderDetail(text)
            };
        }
        const parsed = JSON.parse(m[0]);
        return { ok: true, parsed };
    } catch (e) {
        console.error('[property-audit autofix ai] failed:', e.message);
        return {
            ok: false,
            message: e.message || 'Anthropic request failed',
            provider_detail: undefined
        };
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

                    // Priority 5: Deduplicate Rules vs AI findings
                    const hasRuleViolation = issues.some(ruleIssue => ruleIssue.field === String(issue.field));
                    if (hasRuleViolation) continue;

                    // Priority 2: Canonicalize AI issue types
                    const rawType = String(issue.issueType || '').toLowerCase().trim();
                    const validatedType = CANONICAL_AI_ISSUE_TYPES.has(rawType)
                        ? rawType
                        : 'inconsistent_metadata';

                    issues.push({
                        field: String(issue.field),
                        severity: ['low', 'medium', 'high'].includes(issue.severity) ? issue.severity : 'low',
                        message: String(issue.message),
                        suggestion: issue.suggestion ? String(issue.suggestion) : undefined,
                        issue_type: validatedType,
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
                 SET fix_log = COALESCE(fix_log, '[]'::jsonb) || $1::jsonb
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
    userContext = null,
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

    const ai = await aiAutofixSuggest(row, targetFields, userContext);
    /** @type {Record<string, unknown>} */
    let values = {};
    /** @type {{ field: string, reason: string }[]} */
    let ruleSkipped = [];
    /** @type {string[]} */
    let ruleExtraFields = [];
    /** @type {{ message: string, provider_detail?: unknown } | null} */
    let geminiFallbackMeta = null;

    if (ai.ok) {
        values = ai.parsed?.values || {};
    } else {
        geminiFallbackMeta = { message: ai.message, provider_detail: ai.provider_detail };
        const rule = await applyRuleBasedFixes(pid, row, targetFields);
        values = rule.values;
        ruleSkipped = rule.skipped;
        ruleExtraFields = rule.extraFields || [];
    }

    const fieldOrder = [...new Set([...targetFields, ...ruleExtraFields])];

    /** @type {Record<string, unknown>} */
    const proposed = {};
    /** @type {{ field: string, reason: string }[]} */
    const skipped = [...ruleSkipped];
    /** @type {Record<string, unknown>} */
    const before = {};

    for (const field of fieldOrder) {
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
            const trimmed = raw.trim();
            let finalSlug;
            if (ai.ok) {
                let base = slugifyBase(trimmed, null);
                if (!base) base = slugifyBase(row.title, row.city);
                finalSlug = await uniqueSlug(pid, base);
            } else {
                finalSlug = trimmed;
            }
            if (finalSlug === row.slug) continue;
            proposed[field] = finalSlug;
            before[field] = row.slug;
            continue;
        }
        if (
            field === 'description' ||
            field === 'summary' ||
            field === 'city' ||
            field === 'property_type' ||
            field === 'neighborhood'
        ) {
            if (typeof raw !== 'string' || !raw.trim()) {
                skipped.push({ field, reason: 'Empty value' });
                continue;
            }
            let v = raw.trim();
            if (field === 'city') {
                // Priority 3: Title-case city names and normalize spacing
                v = v.split(/\s+/).map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
            } else if (field === 'property_type') {
                // Priority 3: Lowercase and slugify property type
                v = v.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
            }
            if (row[field] === v) continue;
            proposed[field] = v;
            before[field] = row[field];
        }
    }

    const geminiUnavailableNote = 'gemini_unavailable; rule_fallback_applied_partially';
    /** @type {Record<string, unknown>} */
    const geminiFallbackPayload =
        geminiFallbackMeta !== null
            ? {
                error: 'gemini_unavailable',
                message: geminiFallbackMeta.message,
                ...(geminiFallbackMeta.provider_detail != null
                    ? { provider_detail: geminiFallbackMeta.provider_detail }
                    : {}),
                note: geminiUnavailableNote,
            }
            : {};

    // Guard: never replace a rich description/overview with a shorter autofix stub.
    // A prior batch wrote short `description` values while leaving `overview` intact —
    // that wiped buyer-facing copy because the API preferred `description`.
    if (typeof proposed.description === 'string') {
        const existingDesc = typeof row.description === 'string' ? row.description.trim() : '';
        const existingOverview = typeof row.overview === 'string' ? row.overview.trim() : '';
        const existingBest = existingOverview.length > existingDesc.length ? existingOverview : existingDesc;
        const nextDesc = proposed.description.trim();
        if (existingBest.length >= 200 && nextDesc.length < Math.floor(existingBest.length * 0.7)) {
            skipped.push({
                field: 'description',
                reason: `Refusing to shorten rich copy (${existingBest.length} → ${nextDesc.length} chars). Use AI Rewrite with admin confirm instead.`,
            });
            delete proposed.description;
        }
    }

    const finalKeys = Object.keys(proposed);
    if (finalKeys.length === 0) {
        return {
            proposed,
            before,
            applied: false,
            patchedFields: [],
            skipped,
            dryRun: !!dryRun,
            ...geminiFallbackPayload,
            __httpStatus: geminiFallbackMeta ? 422 : 200,
        };
    }
    if (dryRun) {
        return {
            proposed,
            before,
            applied: false,
            patchedFields: finalKeys,
            skipped,
            dryRun: true,
            ...geminiFallbackPayload,
            __httpStatus: 200,
        };
    }

    const sets = [];
    const vals = [];
    let i = 1;
    for (const k of finalKeys) {
        const v = proposed[k];
        if (k === 'search_keywords') {
            sets.push(`search_keywords = $${i++}::text[]`);
            vals.push(Array.isArray(v) ? v : []);
        } else {
            sets.push(`${k} = $${i++}`);
            vals.push(v);
        }
    }
    // Keep legacy overview in sync when description is patched (mirrors /listings PATCH).
    if (proposed.description !== undefined && proposed.overview === undefined) {
        sets.push(`overview = $${i++}`);
        vals.push(proposed.description);
    }
    sets.push('updated_at = NOW()');
    vals.push(pid);

    // Best-effort history snapshot before destructive autofix writes.
    try {
        const { rows: snapRows } = await pool.query(
            `SELECT * FROM properties WHERE id::text = $1`,
            [pid],
        );
        if (snapRows.length > 0) {
            await pool.query(
                `INSERT INTO listing_history (listing_id, edit_source, snapshot, changed_fields)
                 VALUES ($1, 'autofix', $2, $3)`,
                [pid, JSON.stringify(snapRows[0]), finalKeys],
            );
        }
    } catch (histErr) {
        console.error('[property-audit autofix] listing_history capture failed (non-fatal):', histErr.message);
    }

    await pool.query(
        `UPDATE properties SET ${sets.join(', ')} WHERE id::text = $${i}`,
        vals
    );

    const fixEntry = {
        at: new Date().toISOString(),
        dryRun: false,
        patchedFields: finalKeys,
        proposed,
        skipped,
        ...(geminiFallbackMeta ? { rule_fallback: true, gemini_unavailable: true } : {}),
    };

    const refreshed = await runScanSingleProperty(pid, { useAi: true });
    if (refreshed) {
        await replaceAuditsForProperty(pid, refreshed, [fixEntry]);
    }

    return {
        proposed,
        before,
        applied: true,
        patchedFields: finalKeys,
        skipped,
        dryRun: false,
        ...geminiFallbackPayload,
        __httpStatus: 200,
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
            const scannedPropertyIds = result.scannedPropertyIds || [];

            for (const item of result.items) {
                for (const issue of item.issues) {
                    await upsertIssue(client, item.propertyId, issue, scanId);
                    persisted += 1;
                }
            }

            // Reconciliation Pass: Resolve issues that were NOT seen in this scan for these scanned properties
            if (scannedPropertyIds.length > 0) {
                resolvedCount = await resolveStaleIssues(client, scannedPropertyIds, scanId);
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
 * Body: { propertyId, issueIds?: string[], dryRun?: boolean, user_context?: string }
 * issueIds format: "<auditRowUuid>:<issueIndex>" (index in stored issues array)
 *
 * Contributors: read recent `git log` and match the property-audit + listings
 * admin PATCH patterns before adding fields or changing Gemini JSON contracts.
 */
router.post('/autofix', verifyAdminRole, express.json(), async (req, res) => {
    try {
        const body = req.body || {};
        const raw = await runPropertyAutofixJob({
            propertyId: body.propertyId,
            issueIds: Array.isArray(body.issueIds) ? body.issueIds : null,
            dryRun: Boolean(body.dryRun),
            userContext: typeof body.user_context === 'string' ? body.user_context : null,
        });
        const code = raw.__httpStatus ?? 200;
        delete raw.__httpStatus;
        res.status(code).json(raw);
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
            `SELECT property_id, MAX(last_seen_at) as ca
             FROM property_audits
             WHERE status = 'OPEN'
             GROUP BY property_id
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
                delete out.__httpStatus;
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
                CASE MAX(CASE pa.severity WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END)
                    WHEN 3 THEN 'high'
                    WHEN 2 THEN 'medium'
                    ELSE 'low'
                END as severity,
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

module.exports = router;
