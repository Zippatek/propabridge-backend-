/**
 * Paid Property Verification — commercial SKU (not affiliate 5%, not ESV commission).
 *
 * Pilot prices: ₦50,000 Nigeria / US$75 diaspora / custom quote for complex jobs.
 * Customer statuses only: Verified | Evidence found | Could not verify | Requires legal/title confirmation.
 * Never claim land-registry / AGIS authentication.
 */

const crypto = require('crypto');
const https = require('https');
const { pool } = require('../config/database');
const { geocode } = require('./maps');
const { fetchPublicListing } = require('./listingFetch');
const { evaluateLocationLadder, nearestAreaToPin } = require('./locationConsistency');

const PRICE_NGN = 50000;
const PRICE_USD = 75;
const DASHBOARD_PUBLIC =
    process.env.DASHBOARD_PUBLIC_URL ||
    process.env.NEXTAUTH_URL ||
    'https://app.propabridge.com';
const WEB_PUBLIC = process.env.WEB_PUBLIC_URL || 'https://propabridge.com';
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || '';

const STATUSES = [
    'intake',
    'quoted',
    'paid',
    'in_progress',
    'report_ready',
    'delivered',
    'needs_human',
    'cancelled',
];

const EVIDENCE_STATUSES = [
    'Verified',
    'Evidence found',
    'Could not verify',
    'Requires legal/title confirmation',
];

function paystackConfigured() {
    return Boolean(PAYSTACK_SECRET && !PAYSTACK_SECRET.includes('mock'));
}

function publicIdFromUuid(id) {
    const hex = String(id).replace(/-/g, '').slice(0, 8).toUpperCase();
    return `VO-${hex}`;
}

function paymentBlock(row) {
    const extra = (process.env.VERIFICATION_USD_INSTRUCTIONS || '').trim();
    return {
        bank: 'GTBank',
        account_name: 'Propabridge',
        account_number: '3004158365',
        amount_ngn: PRICE_NGN,
        amount_usd: PRICE_USD,
        narration: row.public_id,
        note: extra || null,
    };
}

function bankTransferInstructions(currency) {
    const extra = (process.env.VERIFICATION_USD_INSTRUCTIONS || '').trim();
    return [
        'GTBank 3004158365',
        'Nigeria ₦50,000 · Diaspora US$75',
        extra && currency === 'USD' ? extra : null,
        'Narration = your job ID.',
    ]
        .filter(Boolean)
        .join(' · ');
}

function isComplexRequest(text) {
    const raw = String(text || '').toLowerCase();
    return /\b(estate development|whole estate|multiple plots|master[\s-]?plan|layout of \d+|hectares?|acres?|full due diligence pack|court search)\b/.test(
        raw
    );
}

function quoteForBuyerType(buyerType, notesBlob) {
    if (isComplexRequest(notesBlob)) {
        return {
            quote_type: 'custom',
            currency: buyerType === 'diaspora' ? 'USD' : 'NGN',
            amount: null,
            quote_notes:
                'Complex / development check — we will send a custom quote. Standard remote check is ₦50,000 in Nigeria or US$75 from abroad.',
        };
    }
    if (buyerType === 'diaspora') {
        return {
            quote_type: 'standard',
            currency: 'USD',
            amount: PRICE_USD,
            quote_notes:
                'Diaspora test price: US$75 for a remote property check (photos, location, public imagery). Not a legal title authentication.',
        };
    }
    return {
        quote_type: 'standard',
        currency: 'NGN',
        amount: PRICE_NGN,
        quote_notes:
            'Nigeria test price: ₦50,000 for a remote property check (photos, location, public imagery). Not a legal title authentication.',
    };
}

function formatMoney(amount, currency) {
    if (amount == null) return 'custom quote';
    if (currency === 'USD') return `US$${Number(amount).toLocaleString('en-US')}`;
    return `₦${Number(amount).toLocaleString('en-NG')}`;
}

function customerSafeOrder(row, { includeReport = false } = {}) {
    if (!row) return null;
    const out = {
        public_id: row.public_id,
        status: row.status,
        source: row.source,
        buyer_type: row.buyer_type,
        currency: row.currency,
        amount: row.amount != null ? Number(row.amount) : null,
        quote_type: row.quote_type,
        quote_notes: row.quote_notes,
        location_text: row.location_text,
        estate_name: row.estate_name,
        city: row.city,
        payment_status: row.payment_status,
        authorization_url: row.authorization_url || null,
        report_url: row.report_url || reportPageUrl(row.public_id),
        created_at: row.created_at,
        updated_at: row.updated_at,
        delivered_at: row.delivered_at,
    };
    if (includeReport) {
        out.report = customerReport(row);
        out.report_text = row.report_text || null;
    }
    return out;
}

function reportPageUrl(publicId) {
    return `${DASHBOARD_PUBLIC.replace(/\/$/, '')}/verify/report/${publicId}`;
}

function customerReport(row) {
    const json = row.report_json && typeof row.report_json === 'object' ? row.report_json : {};
    const pay = json.payment && typeof json.payment === 'object' ? json.payment : paymentBlock(row);
    return {
        job_id: row.public_id,
        headline: json.headline || 'Property check',
        disclaimer:
            json.disclaimer ||
            'Remote ground-truth check from the listing, maps, and public imagery. Not a land-registry search and not a legal title authentication.',
        verdict: json.verdict || null,
        identity: json.identity || null,
        findings: json.findings || [],
        evidence: json.evidence || [],
        gaps: json.gaps || [],
        questions: json.questions || [],
        summary: json.summary || null,
        next_step: json.next_step || null,
        payment: pay,
        map_image_url: json.map_image_url || null,
        photo_urls: json.photo_urls || [],
        generated_at: json.generated_at || row.report_ready_at || null,
    };
}

function mapVerdictFromFindings(findings, flags = {}) {
    if (flags.highRisk) return 'High risk';
    const rows = findings || [];
    const location = rows.find((f) => f.key === 'location');
    const hasCaution = rows.some((f) => f.status === 'caution');
    if (flags.highRisk === false && location && location.status === 'ok' && !hasCaution) return 'Clear';
    if (hasCaution || (location && location.status !== 'ok')) return 'Caution';
    return 'Caution';
}

/** @deprecated kept for older report_json that only stored questions */
function mapVerdict(questions) {
    const labels = (questions || []).map((q) => q.status);
    const high = labels.filter((s) => s === 'Could not verify').length >= 2;
    if (high) return 'High risk';
    const caution =
        labels.includes('Could not verify') || labels.includes('Evidence found');
    if (caution) return 'Caution';
    if (labels.length && labels.every((s) => s === 'Verified')) return 'Clear';
    return 'Caution';
}

function pickStatus({ ok, evidence, legal, failed }) {
    if (legal) return 'Requires legal/title confirmation';
    if (ok) return 'Verified';
    if (evidence) return 'Evidence found';
    if (failed) return 'Could not verify';
    return 'Could not verify';
}

function sanitizeCustomerText(text) {
    let s = String(text || '');
    s = s.replace(/\bpolygon_area_m2\b/gi, 'area');
    s = s.replace(/\bsha256\b/gi, '');
    s = s.replace(/\bnova[- ]?(lite|pro)\b/gi, '');
    s = s.replace(/\bgemini[- ]?\w*/gi, '');
    s = s.replace(/\b429\b/g, '');
    s = s.replace(/\bmodel[_ ]?name\b/gi, '');
    return s.replace(/\s{2,}/g, ' ').trim();
}

function formatNairaClaim(n) {
    if (n == null || !Number.isFinite(Number(n))) return null;
    return `₦${Number(n).toLocaleString('en-NG')}`;
}

function buildReportText(row, report) {
    const id = report.identity || {};
    const findingLines = (report.findings || [])
        .map((f) => `• ${f.label} — ${sanitizeCustomerText(f.text)}`)
        .join('\n');
    const evidenceLines = (report.evidence || [])
        .filter((e) => e && e.text)
        .map((e) => `• ${e.label}: ${sanitizeCustomerText(e.text)}`)
        .join('\n');
    const gaps = (report.gaps || []).filter(Boolean);
    const pay = report.payment || paymentBlock(row);
    return [
        `*${report.verdict || 'Caution'}* · ${row.public_id}`,
        id.claimed || id.area || row.location_text || null,
        id.source ? `Source: ${id.source}` : null,
        id.price_label ? `Listed at ${id.price_label}` : null,
        '',
        findingLines ? `*Findings*\n${findingLines}` : null,
        evidenceLines ? `*Evidence*\n${evidenceLines}` : null,
        gaps.length ? `*Gap*\n${gaps[0]}` : null,
        '',
        `GTBank *${pay.account_number}* · ₦50,000 / US$75 · narration ${pay.narration}`,
        reportPageUrl(row.public_id),
    ]
        .filter((x) => x != null && String(x).trim() !== '')
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function missingSlots(row) {
    const missing = [];
    if (!String(row.location_text || '').trim()) missing.push('location');
    const hasMedia = Array.isArray(row.media_urls) && row.media_urls.length > 0;
    const hasListing = Boolean(String(row.listing_url || '').trim());
    const photosIncoming = Boolean(row.slots && row.slots.listing_or_photos);
    if (!hasMedia && !hasListing && !photosIncoming) missing.push('listing_or_photos');
    if (!row.buyer_type) missing.push('buyer_type');
    return missing;
}

function paymentHowTo(row) {
    return `GTBank 3004158365 · Nigeria ₦50,000 · Diaspora US$75 · narration ${row.public_id}`;
}

async function getByPublicId(publicId) {
    const { rows } = await pool.query(
        `SELECT * FROM verification_orders WHERE public_id = $1 LIMIT 1`,
        [publicId]
    );
    return rows[0] || null;
}

async function getById(id) {
    const { rows } = await pool.query(`SELECT * FROM verification_orders WHERE id = $1 LIMIT 1`, [id]);
    return rows[0] || null;
}

async function findActiveByPhone(phone) {
    const key = normalizePhone(phone);
    if (!key) return null;
    const { rows } = await pool.query(
        `SELECT * FROM verification_orders
         WHERE (contact_phone = $1 OR whatsapp_from = $1 OR contact_phone = $2 OR whatsapp_from = $2)
           AND status NOT IN ('delivered','cancelled')
         ORDER BY created_at DESC
         LIMIT 1`,
        [key, phone]
    );
    return rows[0] || null;
}

function normalizePhone(phone) {
    if (!phone) return null;
    let d = String(phone).replace(/[^\d+]/g, '');
    d = d.replace(/^whatsapp:/, '');
    if (d.startsWith('00')) d = '+' + d.slice(2);
    if (d.startsWith('0') && d.length === 11) d = '+234' + d.slice(1);
    if (d.startsWith('234') && !d.startsWith('+')) d = '+' + d;
    return d || null;
}

function mergeJsonArray(existing, incoming) {
    const a = Array.isArray(existing) ? existing : [];
    const b = Array.isArray(incoming) ? incoming : incoming ? [incoming] : [];
    const out = [];
    const seen = new Set();
    for (const item of [...a, ...b]) {
        const url = typeof item === 'string' ? item : item && item.url;
        if (!url || seen.has(url)) continue;
        seen.add(url);
        out.push(typeof item === 'string' ? { url } : item);
    }
    return out;
}

async function createOrUpdateIntake(body = {}) {
    const source = ['whatsapp', 'web', 'dashboard'].includes(body.source) ? body.source : 'web';
    const phone = normalizePhone(body.contact_phone || body.whatsapp_from || body.phone);
    let existing = null;
    if (body.public_id) existing = await getByPublicId(body.public_id);
    if (!existing && phone && body.resume !== false) existing = await findActiveByPhone(phone);

    const patch = {
        source: existing ? existing.source : source,
        contact_name: body.contact_name || body.name || existing?.contact_name || null,
        contact_phone: phone || existing?.contact_phone || null,
        contact_email: body.contact_email || body.email || existing?.contact_email || null,
        whatsapp_from: normalizePhone(body.whatsapp_from) || existing?.whatsapp_from || phone,
        session_id: body.session_id || existing?.session_id || null,
        location_text: body.location_text || body.location || existing?.location_text || null,
        estate_name: body.estate_name || existing?.estate_name || null,
        city: body.city || existing?.city || null,
        listing_url: body.listing_url || existing?.listing_url || null,
        seller_name: body.seller_name || existing?.seller_name || null,
        seller_phone: normalizePhone(body.seller_phone) || existing?.seller_phone || null,
        seller_details: body.seller_details || existing?.seller_details || null,
        buyer_notes: body.buyer_notes || body.notes || existing?.buyer_notes || null,
        buyer_type: ['local', 'diaspora'].includes(body.buyer_type)
            ? body.buyer_type
            : existing?.buyer_type || null,
        media_urls: mergeJsonArray(existing?.media_urls, body.media_urls),
        document_urls: mergeJsonArray(existing?.document_urls, body.document_urls),
    };
    if (!patch.listing_url && isHttpUrl(patch.location_text)) {
        patch.listing_url = String(patch.location_text).trim();
    }
    if (body.seller_name || body.seller_phone || body.seller_details) {
        patch.seller_details =
            body.seller_details ||
            [body.seller_name || patch.seller_name, body.seller_phone || patch.seller_phone]
                .filter(Boolean)
                .join(' · ') ||
            patch.seller_details;
    }

    const slots = {
        ...(existing?.slots || {}),
        ...(body.slots || {}),
    };
    for (const key of ['location', 'listing_or_photos', 'seller', 'documents', 'buyer_type']) {
        if (body.slots && body.slots[key] != null) slots[key] = body.slots[key];
    }
    if (patch.location_text) slots.location = true;
    if (patch.listing_url || patch.media_urls.length) slots.listing_or_photos = true;
    if (patch.seller_details || patch.seller_name) slots.seller = true;
    if (patch.document_urls.length || body.documents_skipped) slots.documents = true;
    if (patch.buyer_type) slots.buyer_type = true;

    let row;
    if (existing && ['intake', 'quoted'].includes(existing.status)) {
        const { rows } = await pool.query(
            `UPDATE verification_orders SET
                contact_name = COALESCE($2, contact_name),
                contact_phone = COALESCE($3, contact_phone),
                contact_email = COALESCE($4, contact_email),
                whatsapp_from = COALESCE($5, whatsapp_from),
                session_id = COALESCE($6, session_id),
                location_text = COALESCE($7, location_text),
                estate_name = COALESCE($8, estate_name),
                city = COALESCE($9, city),
                listing_url = COALESCE($10, listing_url),
                seller_name = COALESCE($11, seller_name),
                seller_phone = COALESCE($12, seller_phone),
                seller_details = COALESCE($13, seller_details),
                buyer_notes = COALESCE($14, buyer_notes),
                buyer_type = COALESCE($15, buyer_type),
                media_urls = $16::jsonb,
                document_urls = $17::jsonb,
                slots = $18::jsonb,
                updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [
                existing.id,
                patch.contact_name,
                patch.contact_phone,
                patch.contact_email,
                patch.whatsapp_from,
                patch.session_id,
                patch.location_text,
                patch.estate_name,
                patch.city,
                patch.listing_url,
                patch.seller_name,
                patch.seller_phone,
                patch.seller_details,
                patch.buyer_notes,
                patch.buyer_type,
                JSON.stringify(patch.media_urls),
                JSON.stringify(patch.document_urls),
                JSON.stringify(slots),
            ]
        );
        row = rows[0];
    } else {
        const id = crypto.randomUUID();
        const publicId = publicIdFromUuid(id);
        const { rows } = await pool.query(
            `INSERT INTO verification_orders (
                id, public_id, status, source,
                contact_name, contact_phone, contact_email, whatsapp_from, session_id,
                location_text, estate_name, city, listing_url,
                seller_name, seller_phone, seller_details, buyer_notes, buyer_type,
                media_urls, document_urls, slots
             ) VALUES (
                $1,$2,'intake',$3,
                $4,$5,$6,$7,$8,
                $9,$10,$11,$12,
                $13,$14,$15,$16,$17,
                $18::jsonb,$19::jsonb,$20::jsonb
             ) RETURNING *`,
            [
                id,
                publicId,
                source,
                patch.contact_name,
                patch.contact_phone,
                patch.contact_email,
                patch.whatsapp_from,
                patch.session_id,
                patch.location_text,
                patch.estate_name,
                patch.city,
                patch.listing_url,
                patch.seller_name,
                patch.seller_phone,
                patch.seller_details,
                patch.buyer_notes,
                patch.buyer_type,
                JSON.stringify(patch.media_urls),
                JSON.stringify(patch.document_urls),
                JSON.stringify(slots),
            ]
        );
        row = rows[0];
    }

    const missing = missingSlots(row);
    if (missing.length === 0 && (row.status === 'intake' || row.status === 'quoted')) {
        row = await applyQuote(row);
        if (row.quote_type === 'standard' && row.amount) {
            row = await initializePayment(row).catch((err) => {
                console.warn('[verification-orders] paystack init skipped:', err.message);
                return row;
            });
        }
        try {
            row = await runChecksAndMaybeReport(row);
        } catch (err) {
            console.warn('[verification-orders] report-first checks skipped:', err.message);
        }
        if (!row.qualified_at) {
            const { rows } = await pool.query(
                `UPDATE verification_orders SET qualified_at = COALESCE(qualified_at, NOW()), updated_at = NOW() WHERE id = $1 RETURNING *`,
                [row.id]
            );
            row = rows[0];
        }
    }
    return { row, missing: missingSlots(row) };
}

async function applyQuote(row) {
    const blob = [row.location_text, row.buyer_notes, row.seller_details, row.estate_name]
        .filter(Boolean)
        .join(' ');
    const q = quoteForBuyerType(row.buyer_type, blob);
    const nextStatus = row.status === 'intake' ? 'quoted' : row.status;
    const { rows } = await pool.query(
        `UPDATE verification_orders SET
            quote_type = $2,
            currency = $3,
            amount = $4,
            quote_notes = $5,
            status = CASE WHEN status IN ('intake') THEN 'quoted' ELSE status END,
            quoted_at = COALESCE(quoted_at, NOW()),
            updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id, q.quote_type, q.currency, q.amount, q.quote_notes]
    );
    return rows[0] || { ...row, ...q, status: nextStatus };
}

function paystackRequest(path, method, payload) {
    return new Promise((resolve, reject) => {
        const data = payload ? JSON.stringify(payload) : null;
        const req = https.request(
            {
                hostname: 'api.paystack.co',
                path,
                method,
                headers: {
                    Authorization: `Bearer ${PAYSTACK_SECRET}`,
                    'Content-Type': 'application/json',
                    ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
                },
            },
            (res) => {
                let buf = '';
                res.on('data', (c) => {
                    buf += c;
                });
                res.on('end', () => {
                    try {
                        resolve(JSON.parse(buf || '{}'));
                    } catch {
                        resolve({ status: false, message: buf });
                    }
                });
            }
        );
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

function paystackAmountMinor(amount, currency) {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.round(n * 100);
}

async function initializePayment(row, { email } = {}) {
    if (row.quote_type === 'custom' || row.amount == null) {
        return row;
    }
    if (['paid', 'in_progress', 'report_ready', 'delivered'].includes(row.status)) {
        return row;
    }
    const payEmail =
        email ||
        row.contact_email ||
        (row.contact_phone
            ? `${String(row.contact_phone).replace(/\D/g, '')}@payments.propabridge.com`
            : `verify-${row.public_id.toLowerCase()}@payments.propabridge.com`);
    const reference = row.paystack_reference || `vo_${row.public_id.replace(/-/g, '')}_${Date.now()}`;
    const callback = `${DASHBOARD_PUBLIC.replace(/\/$/, '')}/verify/report/${row.public_id}`;

    let authorizationUrl = null;
    let currency = row.currency || 'NGN';
    let amount = Number(row.amount);

    if (paystackConfigured()) {
        const tryInit = async (cur, amt) => {
            const minor = paystackAmountMinor(amt, cur);
            const init = await paystackRequest('/transaction/initialize', 'POST', {
                email: payEmail,
                amount: minor,
                reference,
                currency: cur,
                callback_url: callback,
                metadata: {
                    product: 'property_verification',
                    public_id: row.public_id,
                    order_id: row.id,
                    buyer_type: row.buyer_type,
                    callback_url: callback,
                },
            });
            return init;
        };

        let init = await tryInit(currency, amount);
        if (!init?.status && currency === 'USD') {
            // Nigerian Paystack accounts are often NGN-only. Keep the USD quote on the
            // order; collect ₦50,000 via Paystack and note reconciliation for ops.
            init = await tryInit('NGN', PRICE_NGN);
            if (init?.status) {
                currency = 'NGN';
                amount = PRICE_NGN;
            }
        }
        if (init?.status && init.data?.authorization_url) {
            authorizationUrl = init.data.authorization_url;
        } else {
            console.warn('[verification-orders] Paystack initialize failed:', init?.message);
        }
    }

    const { rows } = await pool.query(
        `UPDATE verification_orders SET
            paystack_reference = $2,
            authorization_url = COALESCE($3, authorization_url),
            payment_provider = 'paystack',
            payment_status = CASE WHEN $3 IS NOT NULL THEN 'initialized' ELSE payment_status END,
            currency = $4,
            amount = $5,
            updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id, reference, authorizationUrl, currency, amount]
    );
    return rows[0];
}

async function markPaid(row, { by = 'admin', note = null, provider = 'manual' } = {}) {
    if (['paid', 'in_progress', 'report_ready', 'delivered'].includes(row.status) && row.payment_status === 'success') {
        return row;
    }
    const { rows } = await pool.query(
        `UPDATE verification_orders SET
            status = CASE WHEN status IN ('intake','quoted','needs_human') THEN 'paid' ELSE status END,
            payment_status = CASE WHEN $2 IN ('admin','manual') THEN 'marked_paid' ELSE 'success' END,
            payment_provider = COALESCE(payment_provider, $3),
            paid_at = COALESCE(paid_at, NOW()),
            marked_paid_by = $2,
            payment_note = COALESCE($4, payment_note),
            updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id, by, provider, note]
    );
    return rows[0];
}

async function applyPaidByReference(reference, webhookData) {
    if (!reference) return null;
    const { rows } = await pool.query(
        `SELECT * FROM verification_orders WHERE paystack_reference = $1 LIMIT 1`,
        [reference]
    );
    if (!rows[0]) return null;
    const row = rows[0];
    if (row.payment_status === 'success' || row.payment_status === 'marked_paid') return row;
    const { rows: updated } = await pool.query(
        `UPDATE verification_orders SET
            status = CASE WHEN status IN ('intake','quoted','needs_human') THEN 'paid' ELSE status END,
            payment_status = 'success',
            payment_provider = 'paystack',
            paid_at = COALESCE(paid_at, NOW()),
            checks_json = checks_json || jsonb_build_object('paystack_charge', $2::jsonb),
            updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id, JSON.stringify({ reference, paid_at: webhookData?.paid_at || new Date().toISOString() })]
    );
    const paid = updated[0];
    setImmediate(() => {
        runChecksAndMaybeReport(paid)
            .then((ready) => sendReport(ready))
            .catch((e) =>
                console.error('[verification-orders] post-pay checks failed:', e.message)
            );
    });
    return paid;
}

async function lookupCatalogListing(listingUrl) {
    if (!listingUrl) return null;
    const m = String(listingUrl).match(/properties-details\/([a-z0-9-]+)/i);
    const slug = m ? m[1] : null;
    if (!slug) return null;
    try {
        const { rows } = await pool.query(
            `SELECT p.property_id, p.title, p.location, p.city, p.neighbourhood, p.latitude, p.longitude,
                    p.verification_status, lv.construction_status, lv.physical_construction_status
             FROM properties p
             LEFT JOIN listing_verifications lv ON lv.listing_id::text = p.property_id::text
             WHERE p.slug = $1
             LIMIT 1`,
            [slug]
        );
        return rows[0] || null;
    } catch (e) {
        console.warn('[verification-orders] catalog lookup skipped:', e.message);
        return null;
    }
}

function mapsKey() {
    return (
        process.env.GOOGLE_MAPS_KEY ||
        process.env.GOOGLE_MAPS_API_KEY ||
        process.env.GOOGLE_CLOUD_API_KEY ||
        ''
    ).trim();
}

async function streetViewAvailable(lat, lng) {
    const key = mapsKey();
    if (!key || lat == null || lng == null) return null;
    try {
        const url = `https://maps.googleapis.com/maps/api/streetview/metadata?location=${lat},${lng}&key=${key}`;
        const res = await fetch(url);
        const data = await res.json();
        return data.status === 'OK';
    } catch {
        return null;
    }
}

function withTimeout(promise, ms, fallback) {
    let timer;
    const wrapped = Promise.resolve(promise).catch((e) => {
        console.warn('[verification-orders] check failed:', e && e.message);
        return fallback;
    });
    return Promise.race([
        wrapped,
        new Promise((resolve) => {
            timer = setTimeout(() => resolve(fallback), ms);
        }),
    ]).finally(() => clearTimeout(timer));
}

function isHttpUrl(s) {
    return /^https?:\/\//i.test(String(s || '').trim());
}

async function persistStaticMapChip(publicId, lat, lng) {
    const key = mapsKey();
    if (!key || lat == null || lng == null) return null;
    try {
        const url =
            `https://maps.googleapis.com/maps/api/staticmap?center=${lat},${lng}` +
            `&zoom=16&size=640x360&maptype=hybrid&markers=color:0x001A40%7C${lat},${lng}&key=${key}`;
        const res = await fetch(url);
        if (!res.ok) return null;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 400) return null;
        const { putObject } = require('./media/objectStore');
        return putObject({
            key: `verify/${String(publicId).replace(/[^a-zA-Z0-9._-]/g, '_')}/map.jpg`,
            buffer: buf,
            contentType: 'image/jpeg',
            cacheControl: 'public, max-age=86400',
            isPublic: true,
        });
    } catch (e) {
        console.warn('[verification-orders] static map skipped:', e.message);
        return null;
    }
}

function listingGeocodeQuery(row, listing) {
    const typed = String(row.location_text || '').trim();
    const typedIsUrl = isHttpUrl(typed);
    const parts = [
        !typedIsUrl ? typed : null,
        listing && listing.area,
        listing && listing.address,
        row.estate_name,
        row.city,
        'Nigeria',
    ].filter(Boolean);
    return uniqueJoin(parts);
}

function uniqueJoin(parts) {
    const seen = new Set();
    const out = [];
    for (const p of parts) {
        const k = String(p).trim().toLowerCase();
        if (!k || seen.has(k)) continue;
        seen.add(k);
        out.push(String(p).trim());
    }
    return out.join(', ');
}

function finding(key, label, status, text, extra = {}) {
    return { key, label, status, text, ...extra };
}

function findingsToQuestions(findings, gaps) {
    const statusMap = {
        ok: 'Verified',
        caution: 'Evidence found',
        not_run: 'Could not verify',
        gap: 'Requires legal/title confirmation',
    };
    const qs = (findings || []).map((f) => ({
        question: `${f.label}: ${f.text}`,
        status: statusMap[f.status] || 'Evidence found',
        answer: f.detail || f.text,
    }));
    if (gaps && gaps[0]) {
        qs.push({
            question: 'Title / C of O',
            status: 'Requires legal/title confirmation',
            answer: gaps[0],
        });
    }
    return qs;
}

async function runChecks(row) {
    const checks = {
        ran_at: new Date().toISOString(),
        geocode: null,
        street_view: null,
        catalog: null,
        listing: null,
        sentinel: null,
        vision: null,
        price: null,
        map_image_url: null,
        media_count: Array.isArray(row.media_urls) ? row.media_urls.length : 0,
        document_count: Array.isArray(row.document_urls) ? row.document_urls.length : 0,
        needs_human: [],
        errors: [],
    };

    const listingUrl = String(row.listing_url || (isHttpUrl(row.location_text) ? row.location_text : '') || '').trim();
    let listing = null;
    if (listingUrl) {
        listing = await withTimeout(fetchPublicListing(listingUrl), 10000, null);
        if (listing) checks.listing = { source: listing.source, fetched: listing.fetched, area: listing.area };
    }

    try {
        checks.catalog = await lookupCatalogListing(listingUrl || row.listing_url);
    } catch {
        checks.errors.push('catalog_lookup');
    }

    const locQuery = listingGeocodeQuery(row, listing);
    let lat = row.lat;
    let lng = row.lng;
    let formatted = null;
    try {
        const coords = await geocode(locQuery);
        if (coords && coords.lat != null) {
            lat = coords.lat;
            lng = coords.lng;
            formatted = coords.formatted || locQuery;
            checks.geocode = { ok: true, formatted, lat, lng };
        } else {
            checks.geocode = { ok: false, query: locQuery };
            checks.needs_human.push('location');
        }
    } catch {
        checks.geocode = { ok: false };
        checks.errors.push('geocode_unavailable');
        checks.needs_human.push('location');
    }

    const photoUrls = [];
    for (const m of Array.isArray(row.media_urls) ? row.media_urls : []) {
        const u = typeof m === 'string' ? m : m && m.url;
        if (u && isHttpUrl(u)) photoUrls.push(u);
    }
    if (listing && Array.isArray(listing.images)) {
        for (const u of listing.images) {
            if (u && isHttpUrl(u) && !photoUrls.includes(u)) photoUrls.push(u);
        }
    }

    const parallel = await Promise.all([
        withTimeout(streetViewAvailable(lat, lng), 6000, null),
        withTimeout(persistStaticMapChip(row.public_id, lat, lng), 8000, null),
        withTimeout(
            (async () => {
                if (lat == null || lng == null) return { status: 'not_run', note: 'no coordinates' };
                try {
                    const { runSentinelAtCoords } = require('./verification');
                    return await runSentinelAtCoords(lat, lng, row.public_id, { timeoutMs: 16000 });
                } catch (e) {
                    return { status: 'not_run', note: e.message };
                }
            })(),
            18000,
            { status: 'not_run', note: 'timeout' }
        ),
        withTimeout(
            (async () => {
                const first = photoUrls[0];
                if (!first) return { status: 'not_run', note: 'no photos' };
                try {
                    const { classifyCaptureShotFromUrl } = require('./captureVisionGate');
                    const qa = await classifyCaptureShotFromUrl(first, 'exterior_front');
                    return { status: qa.available === false ? 'not_run' : 'complete', qa };
                } catch (e) {
                    return { status: 'not_run', note: e.message };
                }
            })(),
            12000,
            { status: 'not_run', note: 'timeout' }
        ),
        withTimeout(
            (async () => {
                const asking = listing && listing.price_ngn;
                const city = row.city || (listing && /abuja/i.test(String(listing.area || '')) ? 'Abuja' : null);
                if (!asking && !city) return { status: 'not_run', note: 'no price' };
                const client = await pool.connect();
                try {
                    const { computePriceOpinion } = require('./priceIntelligence');
                    const opinion = await computePriceOpinion(client, {
                        asking_price_ngn: asking,
                        city,
                        neighborhood: listing && listing.area,
                        property_type: (listing && listing.property_type) || 'house',
                        bedrooms: listing && listing.bedrooms,
                        listing_type: (listing && listing.listing_type) || 'rent',
                        latitude: lat,
                        longitude: lng,
                    });
                    return { status: 'complete', opinion };
                } catch (e) {
                    return { status: 'not_run', note: e.message };
                } finally {
                    client.release();
                }
            })(),
            8000,
            { status: 'not_run', note: 'timeout' }
        ),
    ]);

    checks.street_view = parallel[0];
    checks.map_image_url = parallel[1];
    checks.sentinel = parallel[2];
    checks.vision = parallel[3];
    checks.price = parallel[4];

    if (lat != null && lng != null && (row.lat !== lat || row.lng !== lng)) {
        await pool.query(`UPDATE verification_orders SET lat = $2, lng = $3, updated_at = NOW() WHERE id = $1`, [
            row.id,
            lat,
            lng,
        ]);
    }
    if (listing && listing.area && isHttpUrl(row.location_text)) {
        try {
            await pool.query(
                `UPDATE verification_orders SET location_text = $2, city = COALESCE(city, $3), updated_at = NOW() WHERE id = $1`,
                [row.id, listing.area, /abuja/i.test(listing.area) ? 'Abuja' : row.city]
            );
            row.location_text = listing.area;
        } catch {
            /* ignore */
        }
    }

    const locationOk = Boolean(checks.geocode && checks.geocode.ok);
    const claimedArea = (listing && (listing.area || listing.address)) || row.estate_name || (!isHttpUrl(row.location_text) ? row.location_text : null);
    const claimedCity = row.city || (claimedArea && /abuja|fct/i.test(claimedArea) ? 'Abuja' : null);
    let ladder = [];
    if (locationOk) {
        try {
            ladder = evaluateLocationLadder({
                lat,
                lng,
                city: claimedCity,
                neighborhood: claimedArea,
                addressLine: claimedArea,
                title: listing && listing.title,
            });
        } catch {
            ladder = [];
        }
    }
    const cityBlock = ladder.find((f) => f.code === 'geo.city_pin_mismatch');
    const areaFlag = ladder.find((f) => f.code === 'geo.area_pin_mismatch');
    const pinArea = locationOk && claimedCity ? nearestAreaToPin(claimedCity, lat, lng) : null;

    let locationText;
    let locationStatus;
    if (!locationOk) {
        locationStatus = 'caution';
        locationText = 'Could not match the listing to a map pin from what was sent.';
    } else if (cityBlock) {
        locationStatus = 'caution';
        locationText = sanitizeCustomerText(cityBlock.message);
    } else if (pinArea && pinArea.distance_m < 2500 && claimedArea && new RegExp(pinArea.label, 'i').test(claimedArea)) {
        locationStatus = 'ok';
        locationText = `Pin matches ${pinArea.label}${claimedCity ? `, ${claimedCity}` : ''}${/diplomatic/i.test(String(claimedArea)) ? ' (diplomatic zone)' : ''}.`;
    } else if (areaFlag) {
        locationStatus = 'caution';
        locationText = `Pin is nearer ${pinArea ? pinArea.label : 'another district'} than the claimed area — same city, needs a closer look.`;
    } else {
        locationStatus = 'ok';
        locationText = formatted
            ? `Pin matches ${formatted.replace(/, Nigeria$/i, '')}.`
            : 'Address geocodes in Nigeria.';
    }

    const vision = checks.vision && checks.vision.qa;
    let photoStatus = 'not_run';
    let photoText = 'Photo authenticity not run.';
    if (!photoUrls.length) {
        photoStatus = 'caution';
        photoText = 'No listing photos retrieved.';
    } else if (!vision || checks.vision.status === 'not_run') {
        photoStatus = 'not_run';
        photoText = `${photoUrls.length} listing photo${photoUrls.length === 1 ? '' : 's'} retrieved — authenticity not run.`;
    } else if (vision.junk) {
        photoStatus = 'caution';
        photoText = vision.reason || 'Listing photo does not look like a real property shot.';
    } else if (vision.ok) {
        photoStatus = 'ok';
        photoText = vision.reason || 'Listing photos look like a real property, not a screenshot.';
    } else {
        photoStatus = 'caution';
        photoText = vision.reason || 'Photo check was inconclusive.';
    }

    const sentinel = checks.sentinel || {};
    let sentText = 'Change-over-time not run.';
    let sentStatus = 'not_run';
    if (sentinel.status === 'complete' && sentinel.analysis) {
        sentStatus = 'ok';
        sentText = sanitizeCustomerText(sentinel.analysis.plain_english || 'Sentinel ran at this pin.');
        if (sentinel.analysis.structure_present === false && listing && listing.property_type && listing.property_type !== 'land') {
            sentStatus = 'caution';
        }
    } else if (sentinel.status === 'no_coverage') {
        sentStatus = 'not_run';
        sentText = 'Change-over-time: no clear satellite scenes.';
    }

    let buildStatus = locationOk ? 'ok' : 'caution';
    let buildText;
    if (checks.catalog && checks.catalog.physical_construction_status) {
        buildText = `On-file construction note: ${checks.catalog.physical_construction_status}.`;
    } else if (sentinel.status === 'complete' && sentinel.analysis && sentinel.analysis.structure_present === true) {
        buildText = 'Satellite change check shows built signal at the pin.';
    } else if (locationOk) {
        buildText = 'Mapped area is consistent with a built neighbourhood. Construction stage is not certified from this desk check.';
        buildStatus = 'ok';
    } else {
        buildText = 'Not enough pin evidence to comment on construction.';
        buildStatus = 'caution';
    }

    let accessStatus = locationOk ? 'ok' : 'caution';
    let accessText;
    if (!locationOk) {
        accessText = 'No reliable pin — access not assessed.';
    } else if (checks.street_view === true) {
        accessText = `Street-level imagery exists near the pin${pinArea ? ` (${pinArea.label})` : ''}. Gates and flooding are not confirmed from a desk check.`;
    } else if (checks.street_view === false) {
        accessText = 'No street-level imagery at the pin. Access still needs a site visit.';
        accessStatus = 'caution';
    } else {
        accessText = 'Street-level imagery not run.';
        accessStatus = 'not_run';
    }

    const priceOp = checks.price && checks.price.opinion;
    let priceFinding = null;
    if (!listing || listing.price_ngn == null) {
        priceFinding = finding('price', 'Price', 'not_run', 'Listed price not parsed.');
    } else if (!priceOp || checks.price.status === 'not_run' || priceOp.confidence === 'unmeasured') {
        priceFinding = finding('price', 'Price', 'not_run', `Listed ${formatNairaClaim(listing.price_ngn)} — comps not run.`);
    } else {
        const mom = priceOp.mom_summary || priceOp.finding && priceOp.finding.message;
        priceFinding = finding(
            'price',
            'Price',
            priceOp.material_gap ? 'caution' : 'ok',
            sanitizeCustomerText(mom || `Listed ${formatNairaClaim(listing.price_ngn)}.`)
        );
    }

    const findings = [
        finding('location', 'Location', locationStatus, locationText),
        finding('photos', 'Photos', photoStatus, photoText),
        finding('construction', 'Construction', buildStatus, buildText),
        finding('access', 'Access', accessStatus, accessText),
        priceFinding,
    ].filter(Boolean);

    const evidence = [
        {
            kind: 'map',
            label: 'Map / satellite',
            status: checks.map_image_url || locationOk ? 'ok' : 'not_run',
            text: locationOk
                ? formatted || 'Pin geocoded.'
                : 'Map chip not run.',
            image_url: checks.map_image_url || null,
        },
        {
            kind: 'photos',
            label: 'Listing photos',
            status: photoStatus,
            text: photoText,
            count: photoUrls.length,
        },
        {
            kind: 'sentinel',
            label: 'Change over time',
            status: sentStatus,
            text: sentText,
            image_url: sentinel.analysis && sentinel.analysis.chip_urls && sentinel.analysis.chip_urls.t1
                ? sentinel.analysis.chip_urls.t1
                : null,
        },
        {
            kind: 'listing',
            label: 'Listing fields',
            status: listing && listing.fetched ? 'ok' : listing ? 'caution' : 'not_run',
            text: listing
                ? [listing.source, listing.claimed, listing.price_ngn ? formatNairaClaim(listing.price_ngn) : null]
                      .filter(Boolean)
                      .join(' · ')
                : 'Listing page not fetched.',
        },
    ];

    const notRunOnce = findings.some((f) => f.status === 'not_run') || evidence.some((e) => e.status === 'not_run');
    const gaps = ['Title / C of O is not in this remote check — instruct a lawyer before you pay.'];

    const photosJunk = Boolean(vision && vision.junk);
    const vacantVsHouse =
        sentinel.status === 'complete' &&
        sentinel.analysis &&
        sentinel.analysis.structure_present === false &&
        listing &&
        listing.property_type &&
        listing.property_type !== 'land';
    const highRisk = Boolean(cityBlock) || photosJunk || vacantVsHouse || (!locationOk && !listing);
    const verdict = mapVerdictFromFindings(findings, { highRisk });

    const identity = {
        title: (listing && listing.title) || (listing && listing.claimed) || null,
        claimed: (listing && listing.claimed) || claimedArea || row.location_text || null,
        area: claimedArea || null,
        city: claimedCity || null,
        source: (listing && listing.source) || (listingUrl ? 'Listing URL' : null),
        source_url: listingUrl || null,
        listing_type: (listing && listing.listing_type) || null,
        bedrooms: listing && listing.bedrooms,
        bathrooms: listing && listing.bathrooms,
        property_type: listing && listing.property_type,
        price_ngn: listing && listing.price_ngn,
        price_label: listing && listing.price_ngn ? formatNairaClaim(listing.price_ngn) : null,
        formatted_address: formatted,
    };

    const questions = findingsToQuestions(findings, gaps);
    const needsHuman = !locationOk || Boolean(cityBlock) || photosJunk || checks.document_count > 0;
    const summaryParts = [identity.claimed, locationText];
    if (notRunOnce && findings.some((f) => f.status === 'not_run')) {
        summaryParts.push('Some checks were not run.');
    }
    const summary = summaryParts.filter(Boolean).slice(0, 2).join(' ');

    const report = {
        verdict,
        headline: verdict,
        identity,
        findings,
        evidence,
        gaps,
        questions,
        summary,
        disclaimer:
            'Remote ground-truth check from the listing, maps, and public imagery. Not a land-registry search and not a legal title authentication.',
        payment: paymentBlock(row),
        map_image_url: checks.map_image_url || null,
        photo_urls: photoUrls.slice(0, 4),
        generated_at: new Date().toISOString(),
        next_step: null,
        evidence_statuses_allowed: EVIDENCE_STATUSES,
    };

    return { checks, report, needsHuman, lat, lng };
}

async function persistReport(row, { checks, report, needsHuman }) {
    const reportText = buildReportText(row, report);
    const nextStatus = needsHuman ? 'needs_human' : 'report_ready';
    const { rows } = await pool.query(
        `UPDATE verification_orders SET
            status = CASE
                WHEN status IN ('cancelled') THEN status
                WHEN $2 = 'needs_human' THEN 'needs_human'
                ELSE 'report_ready'
            END,
            started_at = COALESCE(started_at, NOW()),
            report_ready_at = NOW(),
            checks_json = $3::jsonb,
            report_json = $4::jsonb,
            report_text = $5,
            report_url = $6,
            updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
            row.id,
            nextStatus,
            JSON.stringify(checks),
            JSON.stringify(report),
            reportText,
            reportPageUrl(row.public_id),
        ]
    );
    return rows[0];
}

async function runChecksAndMaybeReport(row) {
    const { rows: locked } = await pool.query(
        `UPDATE verification_orders SET
            status = CASE WHEN status IN ('paid','quoted','intake') THEN 'in_progress' ELSE status END,
            started_at = COALESCE(started_at, NOW()),
            updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id]
    );
    const current = locked[0] || row;
    const result = await runChecks(current);
    return persistReport(current, result);
}

async function sendReport(row, { force = false } = {}) {
    let current = row;
    if (!current.report_text || force) {
        current = await runChecksAndMaybeReport(current);
    }
    const phone = current.whatsapp_from || current.contact_phone;
    let sent = false;
    let sendError = null;
    if (phone) {
        try {
            const { sendWhatsApp } = require('./twilio');
            await sendWhatsApp(phone, current.report_text);
            sent = true;
        } catch (e) {
            sendError = e.message;
            console.warn('[verification-orders] WhatsApp report send failed:', e.message);
        }
    }
    const { rows } = await pool.query(
        `UPDATE verification_orders SET
            status = CASE WHEN $2 THEN 'delivered' ELSE status END,
            delivered_at = CASE WHEN $2 THEN NOW() ELSE delivered_at END,
            referral_asked_at = CASE WHEN $2 THEN NOW() ELSE referral_asked_at END,
            updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [current.id, sent]
    );
    return { row: rows[0], sent, sendError };
}

async function listOrders({ status, source, q, limit = 100 } = {}) {
    const clauses = [];
    const params = [];
    if (status) {
        params.push(status);
        clauses.push(`status = $${params.length}`);
    }
    if (source) {
        params.push(source);
        clauses.push(`source = $${params.length}`);
    }
    if (q) {
        params.push(`%${q}%`);
        clauses.push(
            `(public_id ILIKE $${params.length} OR contact_name ILIKE $${params.length} OR contact_phone ILIKE $${params.length} OR location_text ILIKE $${params.length})`
        );
    }
    params.push(Math.min(Number(limit) || 100, 500));
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const { rows } = await pool.query(
        `SELECT * FROM verification_orders ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
        params
    );
    return rows;
}

async function adminPatch(id, body = {}) {
    const allowedStatus = STATUSES.includes(body.status) ? body.status : null;
    const { rows } = await pool.query(
        `UPDATE verification_orders SET
            assigned_to = COALESCE($2, assigned_to),
            ops_notes = CASE WHEN $3 IS NULL THEN ops_notes ELSE $3 END,
            status = COALESCE($4, status),
            referral_interest = COALESCE($5, referral_interest),
            updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [id, body.assigned_to || null, body.ops_notes ?? null, allowedStatus, body.referral_interest || null]
    );
    return rows[0] || null;
}

async function getSprintSettings() {
    const { rows } = await pool.query(`SELECT * FROM verification_sprint_settings WHERE id = 1`);
    return (
        rows[0] || {
            sprint_start: '2026-09-11',
            sprint_end: '2026-09-15',
            ad_spend_ngn: 0,
            notes: null,
        }
    );
}

async function updateSprintSettings(body = {}, by = null) {
    await pool.query(
        `INSERT INTO verification_sprint_settings (id, sprint_start, sprint_end, ad_spend_ngn, notes, updated_by, updated_at)
         VALUES (1, COALESCE($1, DATE '2026-09-11'), COALESCE($2, DATE '2026-09-15'), COALESCE($3, 0), $4, $5, NOW())
         ON CONFLICT (id) DO UPDATE SET
            sprint_start = COALESCE($1, verification_sprint_settings.sprint_start),
            sprint_end = COALESCE($2, verification_sprint_settings.sprint_end),
            ad_spend_ngn = COALESCE($3, verification_sprint_settings.ad_spend_ngn),
            notes = COALESCE($4, verification_sprint_settings.notes),
            updated_by = $5,
            updated_at = NOW()`,
        [body.sprint_start || null, body.sprint_end || null, body.ad_spend_ngn ?? null, body.notes ?? null, by]
    );
    return getSprintSettings();
}

function nairaRevenue(row) {
    if (row.payment_status !== 'success' && row.payment_status !== 'marked_paid') return 0;
    const amt = Number(row.amount) || 0;
    if (row.currency === 'USD') return amt * 1500;
    return amt;
}

async function sprintMetrics() {
    const settings = await getSprintSettings();
    const start = settings.sprint_start;
    const end = settings.sprint_end;
    const { rows } = await pool.query(
        `SELECT * FROM verification_orders
         WHERE created_at::date >= $1::date AND created_at::date <= $2::date`,
        [start, end]
    );
    const paidStatuses = new Set(['success', 'marked_paid']);
    const qualified = rows.filter((r) => r.qualified_at || ['quoted', 'paid', 'in_progress', 'report_ready', 'delivered', 'needs_human'].includes(r.status));
    const quotes = rows.filter((r) => r.quoted_at || ['quoted', 'paid', 'in_progress', 'report_ready', 'delivered'].includes(r.status));
    const paid = rows.filter((r) => paidStatuses.has(r.payment_status));
    const conversations = rows.filter((r) => r.source === 'whatsapp' || r.whatsapp_from);
    const revenueNgn = paid.reduce((s, r) => s + nairaRevenue(r), 0);
    const adSpend = Number(settings.ad_spend_ngn) || 0;
    const deliveryTimes = paid
        .filter((r) => r.paid_at && (r.delivered_at || r.report_ready_at))
        .map((r) => {
            const t0 = new Date(r.paid_at).getTime();
            const t1 = new Date(r.delivered_at || r.report_ready_at).getTime();
            return (t1 - t0) / 36e5;
        })
        .filter((h) => Number.isFinite(h) && h >= 0);
    const avgDeliveryH = deliveryTimes.length
        ? deliveryTimes.reduce((a, b) => a + b, 0) / deliveryTimes.length
        : null;
    const avgPriceNgn = paid.length ? revenueNgn / paid.length : null;
    const referral = rows.filter((r) => r.referral_interest && r.referral_interest !== 'no').length;

    const bySource = {};
    for (const src of ['whatsapp', 'web', 'dashboard']) {
        const subset = rows.filter((r) => r.source === src);
        const subsetPaid = subset.filter((r) => paidStatuses.has(r.payment_status));
        bySource[src] = {
            leads: subset.length,
            qualified: subset.filter((r) => r.qualified_at || r.status !== 'intake').length,
            paid: subsetPaid.length,
            revenue_ngn: subsetPaid.reduce((s, r) => s + nairaRevenue(r), 0),
        };
    }

    const stuck = rows.filter((r) =>
        ['intake', 'quoted', 'paid', 'in_progress', 'needs_human'].includes(r.status)
    );
    const failedChecks = rows.filter(
        (r) => r.status === 'needs_human' || (r.checks_json && r.checks_json.needs_human && r.checks_json.needs_human.length)
    );

    const dailyMap = {};
    for (const r of rows) {
        const day = new Date(r.created_at).toISOString().slice(0, 10);
        if (!dailyMap[day]) {
            dailyMap[day] = { date: day, leads: 0, qualified: 0, quotes: 0, paid: 0, revenue_ngn: 0 };
        }
        dailyMap[day].leads += 1;
        if (r.qualified_at || r.status !== 'intake') dailyMap[day].qualified += 1;
        if (r.quoted_at) dailyMap[day].quotes += 1;
        if (paidStatuses.has(r.payment_status)) {
            dailyMap[day].paid += 1;
            dailyMap[day].revenue_ngn += nairaRevenue(r);
        }
    }

    return {
        settings,
        targets: {
            qualified: 50,
            paid: 3,
            revenue_ngn: 150000,
            delivery_hours: 48,
        },
        totals: {
            leads: rows.length,
            qualified: qualified.length,
            conversations: conversations.length,
            quotes: quotes.length,
            payments: paid.length,
            revenue_ngn: revenueNgn,
            ad_spend_ngn: adSpend,
            cost_per_lead: rows.length ? adSpend / rows.length : null,
            cost_per_customer: paid.length ? adSpend / paid.length : null,
            avg_price_ngn: avgPriceNgn,
            avg_delivery_hours: avgDeliveryH,
            referral_interest: referral,
        },
        by_source: bySource,
        daily: Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date)),
        stuck: stuck.map((r) => ({
            public_id: r.public_id,
            status: r.status,
            source: r.source,
            location_text: r.location_text,
            created_at: r.created_at,
            assigned_to: r.assigned_to,
        })),
        failed_checks: failedChecks.map((r) => ({
            public_id: r.public_id,
            status: r.status,
            needs_human: (r.checks_json && r.checks_json.needs_human) || [],
        })),
        working: {
            paid_today: paid.filter((r) => r.paid_at && new Date(r.paid_at).toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10)).length,
            reports_ready: rows.filter((r) => ['report_ready', 'delivered'].includes(r.status)).length,
        },
    };
}

function intakePrompt(missing, row) {
    const feeHint =
        'Nigeria test price ₦50,000. Diaspora test price US$75. Complex / development checks are quoted. We do not sell the property and we do not authenticate title at a land registry.';
    if (!missing.length) {
        return {
            kind: 'quoted',
            text: [
                `Job *${row.public_id}* is ready.`,
                paymentHowTo(row),
            ].join('\n'),
        };
    }
    const ask = {
        location: 'Where is the property? Send the address, estate name, area, and city (Abuja / Kaduna / Minna or other).',
        listing_or_photos:
            'Send the listing link and/or photos of the property (gate, street, building, any documents you already have).',
        seller: 'Who is selling or showing it? Name, phone, and agency if any. (Optional — type skip if you do not have it.)',
        buyer_type:
            'Are you buying from *inside Nigeria* or from *abroad* (diaspora)? This sets the fee: ₦50,000 vs US$75.',
    };
    const first = missing[0];
    const intro =
        row && row.public_id
            ? `Property Verification — before you send the money, verify the property.\nJob *${row.public_id}*`
            : 'Property Verification — before you send the money, verify the property.';
    return {
        kind: 'slot',
        slot: first,
        text: [intro, ask[first], missing.length > 1 ? `Still needed after this: ${missing.slice(1).join(', ')}.` : null, feeHint]
            .filter(Boolean)
            .join('\n\n'),
    };
}

module.exports = {
    PRICE_NGN,
    PRICE_USD,
    EVIDENCE_STATUSES,
    STATUSES,
    createOrUpdateIntake,
    applyQuote,
    initializePayment,
    markPaid,
    applyPaidByReference,
    runChecksAndMaybeReport,
    sendReport,
    listOrders,
    adminPatch,
    getByPublicId,
    getById,
    findActiveByPhone,
    getSprintSettings,
    updateSprintSettings,
    sprintMetrics,
    customerSafeOrder,
    customerReport,
    missingSlots,
    paymentHowTo,
    intakePrompt,
    formatMoney,
    bankTransferInstructions,
    reportPageUrl,
    paystackConfigured,
    normalizePhone,
};
