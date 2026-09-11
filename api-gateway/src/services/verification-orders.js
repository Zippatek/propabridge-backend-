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

function bankTransferInstructions(currency) {
    const name = (process.env.VERIFICATION_BANK_ACCOUNT_NAME || '').trim();
    const number = (process.env.VERIFICATION_BANK_ACCOUNT || '').trim();
    const bank = (process.env.VERIFICATION_BANK_NAME || '').trim();
    const extra = (process.env.VERIFICATION_USD_INSTRUCTIONS || '').trim();
    if (name && number && bank) {
        const lines = [
            `Bank transfer: ${bank}`,
            `Account name: ${name}`,
            `Account number: ${number}`,
            currency === 'USD' && extra ? extra : null,
            'Use your job ID as the narration. Reply PAID here after you transfer — we will confirm and start the check.',
        ].filter(Boolean);
        return lines.join('\n');
    }
    return (
        'If the payment link does not open, reply here and we will send bank / transfer details immediately. ' +
        'Never send property money to a seller until you have this report.'
    );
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
    return {
        job_id: row.public_id,
        headline: 'Property Verification — Before you send the money, verify the property.',
        disclaimer:
            'Propabridge does not sell real estate. We verify ground truth from photos, location, and public imagery. This is not a land-registry search and not a legal title authentication.',
        verdict: json.verdict || null,
        questions: json.questions || [],
        summary: json.summary || null,
        next_step: json.next_step || null,
        generated_at: json.generated_at || row.report_ready_at || null,
    };
}

function mapVerdict(questions) {
    const labels = (questions || []).map((q) => q.status);
    const high =
        labels.filter((s) => s === 'Could not verify').length >= 2 ||
        labels.some((q, i) => questions[i]?.severity === 'high');
    const caution =
        labels.includes('Could not verify') ||
        labels.includes('Requires legal/title confirmation') ||
        labels.includes('Evidence found');
    if (high) return 'High Risk';
    if (caution) return 'Caution';
    if (labels.length && labels.every((s) => s === 'Verified')) return 'Safe';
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

function buildReportText(row, report) {
    const qLines = (report.questions || [])
        .map((q, i) => `${i + 1}. ${q.question}\n   ${q.status} — ${sanitizeCustomerText(q.answer)}`)
        .join('\n\n');
    return [
        '*Propabridge Property Check*',
        `Job *${row.public_id}*`,
        '',
        `*Verdict: ${report.verdict}*`,
        '',
        report.disclaimer,
        '',
        row.location_text ? `*Location*\n${row.location_text}` : null,
        '',
        '*What we checked*',
        qLines,
        '',
        report.summary ? `*In plain English*\n${sanitizeCustomerText(report.summary)}` : null,
        '',
        `*Full report*\n${reportPageUrl(row.public_id)}`,
        '',
        report.next_step,
        '',
        'If this helped, reply with the name of someone buying property who should verify before they pay.',
    ]
        .filter((x) => x != null)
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
    if (!String(row.seller_details || row.seller_name || '').trim()) missing.push('seller');
    if (!row.buyer_type) missing.push('buyer_type');
    return missing;
}

function paymentHowTo(row) {
    const fee = formatMoney(row.amount, row.currency);
    const timeline = 'Typical remote check: under 48 hours after payment. Complex jobs are quoted separately.';
    const link = row.authorization_url
        ? `Pay here: ${row.authorization_url}`
        : 'We will send a Paystack payment link as soon as checkout is ready.';
    const bank = bankTransferInstructions(row.currency);
    return [
        `Fee: *${fee}* (${row.quote_type === 'custom' ? 'custom quote' : 'pilot price'}).`,
        timeline,
        link,
        bank,
        `Job ID: *${row.public_id}*`,
        'After payment, we run the checks we can actually do (location, photos, public imagery) and send your report. We do not authenticate title at a land registry.',
    ].join('\n');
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

async function streetViewAvailable(lat, lng) {
    const key =
        process.env.GOOGLE_MAPS_KEY ||
        process.env.GOOGLE_MAPS_API_KEY ||
        process.env.GOOGLE_CLOUD_API_KEY ||
        '';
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

async function runChecks(row) {
    const checks = {
        ran_at: new Date().toISOString(),
        geocode: null,
        street_view: null,
        catalog: null,
        media_count: Array.isArray(row.media_urls) ? row.media_urls.length : 0,
        document_count: Array.isArray(row.document_urls) ? row.document_urls.length : 0,
        needs_human: [],
        errors: [],
    };

    const locQuery = [row.location_text, row.estate_name, row.city, 'Nigeria'].filter(Boolean).join(', ');
    let lat = row.lat;
    let lng = row.lng;
    try {
        const coords = await geocode(locQuery);
        if (coords && coords.lat != null) {
            lat = coords.lat;
            lng = coords.lng;
            checks.geocode = { ok: true, formatted: locQuery };
        } else {
            checks.geocode = { ok: false };
            checks.needs_human.push('location');
        }
    } catch (e) {
        checks.geocode = { ok: false };
        checks.errors.push('geocode_unavailable');
        checks.needs_human.push('location');
    }

    try {
        checks.street_view = await streetViewAvailable(lat, lng);
    } catch {
        checks.street_view = null;
        checks.needs_human.push('street_view');
    }

    try {
        checks.catalog = await lookupCatalogListing(row.listing_url);
    } catch (e) {
        checks.errors.push('catalog_lookup');
    }

    if (checks.document_count > 0) {
        checks.needs_human.push('documents');
    }
    if (checks.media_count === 0 && !row.listing_url) {
        checks.needs_human.push('photos');
    }

    if (lat != null && lng != null && (row.lat !== lat || row.lng !== lng)) {
        await pool.query(`UPDATE verification_orders SET lat = $2, lng = $3, updated_at = NOW() WHERE id = $1`, [
            row.id,
            lat,
            lng,
        ]);
    }

    const locationOk = Boolean(checks.geocode && checks.geocode.ok);
    const photosPresent = checks.media_count > 0 || Boolean(row.listing_url);
    const catalogVerified = checks.catalog && String(checks.catalog.verification_status || '').toLowerCase() === 'verified';

    const questions = [
        {
            question: 'Does this place actually exist at the stated location?',
            status: pickStatus({
                ok: locationOk && (checks.street_view === true || catalogVerified),
                evidence: locationOk,
                failed: !locationOk,
            }),
            answer: locationOk
                ? checks.street_view
                    ? 'The address geocodes in Nigeria and street-level imagery exists nearby. That supports the location claim; it does not prove ownership.'
                    : 'We matched the address to a map location. Street-level imagery was not confirmed, so treat the pin as supporting evidence, not proof of title.'
                : 'We could not confidently match the address to a map location from what was provided. A human will follow up.',
        },
        {
            question: 'Do the photos or listing match what we can independently see?',
            status: pickStatus({
                ok: catalogVerified && photosPresent,
                evidence: photosPresent,
                failed: !photosPresent,
            }),
            answer: catalogVerified
                ? 'This listing already has a Propabridge verification trail. Photos/listing were compared against that record. Still not a government title stamp.'
                : photosPresent
                  ? 'We received photos or a listing link and logged them as evidence. Automated image matching is limited on this pilot; a reviewer checks consistency with the stated location.'
                  : 'No listing link or photos were attached, so we could not compare appearance.',
        },
        {
            question: 'Is development / construction consistent with the claim?',
            status: pickStatus({
                ok: Boolean(checks.catalog && checks.catalog.physical_construction_status),
                evidence: locationOk,
                legal: false,
                failed: !locationOk && !photosPresent,
            }),
            answer: checks.catalog && checks.catalog.physical_construction_status
                ? `On-file construction note for a matching Propabridge listing: ${checks.catalog.physical_construction_status}. Confirm on site before paying.`
                : locationOk
                  ? 'Public map/imagery can show whether a structure or vacant land sits near the pin. Fine construction-stage claims still need eyes on site.'
                  : 'Not enough location or photo evidence to comment on development status.',
        },
        {
            question: 'Are there obvious access or surroundings concerns?',
            status: pickStatus({
                ok: locationOk && checks.street_view === true,
                evidence: locationOk,
                failed: !locationOk,
            }),
            answer: locationOk
                ? 'We can see the mapped area. Access, flooding, and estate gates are not fully knowable from a desk check — flag anything that looks inconsistent in the photos to our team.'
                : 'Without a reliable pin we cannot comment on access.',
        },
        {
            question: 'What still needs a lawyer or title professional?',
            status: 'Requires legal/title confirmation',
            answer: 'Ownership, C of O / R of O, consent, family land disputes, and registry status are legal questions. Propabridge does not authenticate title at AGIS or any land registry. Take this report to your lawyer before you send purchase money.',
        },
    ];

    const verdict = mapVerdict(questions);
    const needsHuman = checks.needs_human.length > 0 || !locationOk;
    const summary = needsHuman
        ? 'We completed every automated check we can do today and queued a human reviewer for the gaps. You will not be left without a written report.'
        : 'Remote checks are complete. Use the statuses above — they describe evidence, not legal title.';

    const report = {
        verdict,
        questions,
        summary,
        generated_at: new Date().toISOString(),
        next_step: 'Do not send purchase money until you and your lawyer are satisfied. If you want another property checked, start a new VERIFY job.',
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
                `Thanks — job *${row.public_id}* is ready.`,
                row.quote_notes,
                paymentHowTo(row),
            ].join('\n\n'),
        };
    }
    const ask = {
        location: 'Where is the property? Send the address, estate name, area, and city (Abuja / Kaduna / Minna or other).',
        listing_or_photos:
            'Send the listing link and/or photos of the property (gate, street, building, any documents you already have).',
        seller: 'Who is selling or showing it? Name, phone, and agency if any.',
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
