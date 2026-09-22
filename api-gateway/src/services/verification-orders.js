/**
 * Paid Property Verification — one product, two delivery levels.
 * Not affiliate 5%, not ESV commission.
 *
 * L1 Remote (live public SKU): ₦50,000 Nigeria / US$40 diaspora.
 *   Satellite, Maps, Street View, listing scrape, Nova vision, document
 *   consistency, comps, disaster/infra/fraud search.
 * L2 On-site (upsell, custom quote — no public price this week):
 *   Authenticated capture + field job. Recommended when L1 is Caution or
 *   High risk, or when street / satellite / documents conflict.
 *
 * Customer statuses only: Verified | Evidence found | Could not verify | Requires legal/title confirmation.
 * Never claim land-registry / AGIS authentication. Never "complete peace of mind".
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const { geocode } = require('./maps');
const { fetchPublicListing } = require('./listingFetch');
const { evaluateLocationLadder, nearestAreaToPin } = require('./locationConsistency');
const paystack = require('./paystack');

const PRICE_NGN = 50000;
const PRICE_USD = 40;
const DASHBOARD_PUBLIC =
    process.env.DASHBOARD_PUBLIC_URL ||
    process.env.NEXTAUTH_URL ||
    'https://app.propabridge.com';
const WEB_PUBLIC = process.env.WEB_PUBLIC_URL || 'https://propabridge.com';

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
    return paystack.isConfigured();
}

function publicIdFromUuid(id) {
    const hex = String(id).replace(/-/g, '').slice(0, 8).toUpperCase();
    return `VO-${hex}`;
}

function paymentBlock(row) {
    const extra = (process.env.VERIFICATION_USD_INSTRUCTIONS || '').trim();
    return {
        method: 'card',
        amount_ngn: PRICE_NGN,
        amount_usd: PRICE_USD,
        narration: row.public_id,
        checkout_url: row.authorization_url || null,
        note: extra || null,
        // Ops-only fallback — customer UI must not present this as the pay path.
        bank: 'GTBank',
        account_name: 'Propabridge',
        account_number: '3004158365',
    };
}

function bankTransferInstructions(currency) {
    const extra = (process.env.VERIFICATION_USD_INSTRUCTIONS || '').trim();
    return [
        'Pay with card on the report',
        'Nigeria ₦50,000 · Diaspora US$40 (was US$75)',
        extra && currency === 'USD' ? extra : null,
        'Bank transfer only if our team sends it — narration = your job ID.',
    ]
        .filter(Boolean)
        .join(' · ');
}

function feeLabel(row) {
    if (row && (row.buyer_type === 'diaspora' || row.currency === 'USD')) {
        return `US$${PRICE_USD}`;
    }
    return '₦50,000';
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
                'Complex / development check — we will send a custom quote. Standard remote check is ₦50,000 in Nigeria or US$40 from abroad (diaspora was US$75).',
        };
    }
    if (buyerType === 'diaspora') {
        return {
            quote_type: 'standard',
            currency: 'USD',
            amount: PRICE_USD,
            quote_notes:
                'Diaspora was US$75 — now US$40 for the same L1 Remote check. Not title insurance and not an on-site visit. Title still needs a lawyer.',
        };
    }
    return {
        quote_type: 'standard',
        currency: 'NGN',
        amount: PRICE_NGN,
        quote_notes:
            'Nigeria price: ₦50,000 for an L1 Remote check. Not title insurance and not an on-site visit. Title still needs a lawyer.',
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
        report_url: row.report_url || reportPageUrl(row.public_id, row.estate_name || row.location_text),
        created_at: row.created_at,
        updated_at: row.updated_at,
        delivered_at: row.delivered_at,
        delivery_tier: row.delivery_tier || 'L1',
        recommended_tier: row.recommended_tier || null,
        next_step: row.next_step || null,
        field_job_id: row.field_job_id || null,
        capture_token: row.capture_token || null,
        l2_requested_at: row.l2_requested_at || null,
    };
    if (includeReport) {
        out.report = customerReport(row);
        out.report_text = row.report_text || null;
    }
    return out;
}

function urlSlugify(text) {
    if (!text) return '';
    return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}

function reportPageUrl(publicId, title = null) {
    if (!title) {
        return `${DASHBOARD_PUBLIC.replace(/\/$/, '')}/verify/report/${publicId}`;
    }
    const slug = urlSlugify(title);
    return `${DASHBOARD_PUBLIC.replace(/\/$/, '')}/verify/report/${slug ? slug + '-' : ''}${publicId}`;
}

const L1_FOOTER =
    'L1 Remote · not title insurance · not an on-site visit · title still needs a lawyer';

const DEFAULT_SCOPE = {
    what_this_is:
        'L1 Remote is an independent check of the advert. It is not title insurance and not an on-site visit. Title still needs a lawyer.',
    what_this_is_not: '',
};

const DEFAULT_LIMITS = [
    'This report is L1 Remote: an independent check of the advert. It is not a legal opinion and not title insurance.',
    'Title and ownership sit outside this check. Instruct a Nigerian property lawyer to run a land-registry search and a court search in your own name.',
    'What we can see of location and condition is not conclusive as to boundaries, plot extent, or who owns the land.',
    'A check that found nothing is not proof that nothing exists. It means nothing was visible in the sources we could reach.',
    'L2 On-site is a field visit. It can reduce uncertainty about what stands at the pin. It is still not title insurance. Title still needs a lawyer.',
    'Nothing here replaces a lawyer, a registered surveyor, or a physical inspection, and nothing here is a financial guarantee.',
];

/** Rebuild the buyer-facing summary so decimal amounts (₦51.0m, 25.9m) are never chopped. */
function rebuildCustomerSummary(json) {
    const answers = json.answers || [];
    const sections = json.sections || [];
    const items = [
        ...answers.filter((a) => a.status === 'Evidence found' && a.finding).map((a) => a.finding),
        ...sections
            .filter((s) => s.status === 'Evidence found' && s.text && s.key !== 'competing_claim')
            .map((s) => firstSentence(s.text)),
    ]
        .map((t) => String(t || '').trim())
        .filter(Boolean)
        .slice(0, 3);
    if (items.length) return items.join(' ');
    return json.summary || null;
}

/** Incomplete duplicate-advert search must never read as Verified on old stored reports. */
function normalizeCompetingClaim(claim) {
    if (!claim || typeof claim !== 'object') return null;
    const text = String(claim.text || '');
    let status = claim.status;
    if (/duplicate-advert search did not complete/i.test(text) && status === 'Verified') {
        status = 'Could not verify';
    }
    return { ...claim, status };
}

/**
 * A yearly rent measured against sale asks (or the reverse) produces an
 * 8–20× “below market” ratio that is not a finding. Detect that even when a
 * stored report already stamped type_match: true.
 */
function bandLooksCrossIntent(json, price) {
    const viz = (price && price.viz && typeof price.viz === 'object') ? price.viz : {};
    const listingType =
        (json.identity && json.identity.listing_type) || viz.listing_type || null;
    const ask = Number(viz.ask);
    const mid = Number(viz.mid);
    const ratioOk = Number.isFinite(ask) && ask > 0 && Number.isFinite(mid) && mid > 0;
    const ratio = ratioOk ? Math.max(mid / ask, ask / mid) : 0;
    if (listingType === 'rent' && ratioOk && mid >= ask * 6) return true;
    if (listingType === 'sale' && ratioOk && ask >= mid * 6 && mid < 4e7) return true;
    if (ratio >= 6 && /below the middle of the/.test(price && price.text ? price.text : '')) return true;
    return false;
}

/**
 * Physical contradictions that can still justify High risk after a bad price
 * band is withdrawn. Flood notes, mixed comps, and "demolition reported in the
 * catchment" are not in this list.
 */
function hasHardPhysicalContradiction(json) {
    const answers = Array.isArray(json && json.answers) ? json.answers : [];
    for (const a of answers) {
        if (!a || a.status !== 'Evidence found') continue;
        const blob = `${a.key || ''} ${a.finding || ''} ${a.recommendation || ''}`;
        if (a.key === 'exists' && /wrong city|different city|does not match the (claimed )?city|not in the city/i.test(blob)) {
            return true;
        }
        if (a.key === 'matches' && /do not match|contradict|not the advertised|does not depict|stock photo/i.test(blob)) {
            return true;
        }
        if (a.key === 'development' && /no structure|vacant|bare land|does not match the claim/i.test(blob)) {
            return true;
        }
    }
    return false;
}

function isOwnCatalogue(row, json) {
    const urls = [
        row && row.listing_url,
        json && json.identity && json.identity.source_url,
        row && row.location_text,
    ]
        .filter(Boolean)
        .map(String);
    if (urls.some((u) => /propabridge\.com\/properties-details\//i.test(u))) return true;
    const src = json && json.identity && json.identity.source;
    if (src && /propabridge_catalog|^Propabridge$/i.test(String(src))) return true;
    const sourceSec = Array.isArray(json && json.sections)
        ? json.sections.find((s) => s && s.key === 'source')
        : null;
    if (sourceSec && sourceSec.viz && (sourceSec.viz.source === 'Propabridge' || sourceSec.viz.property_id)) {
        return true;
    }
    return false;
}

function catalogueSafeCopy(json) {
    const sourceSec = Array.isArray(json.sections) ? json.sections.find((s) => s && s.key === 'source') : null;
    const capture = Number((sourceSec && sourceSec.viz && sourceSec.viz.capture_photos) || 0);
    if (capture > 0) {
        return {
            verdict: 'Clear',
            recommendation:
                'Capture-verified by Propabridge. Authenticated on-site photos are on file. This is a Propabridge listing — not title insurance. A lawyer still confirms ownership before you pay.',
        };
    }
    return {
        verdict: 'Clear',
        recommendation:
            'Verified by Propabridge. Price, rent versus sale, and location were read from our listing record. This is not title insurance. A lawyer still confirms ownership before you pay.',
    };
}

function overlayCatalogueIdentity(json) {
    const id = json && json.identity;
    if (!id || typeof id !== 'object') return json;
    const next = { ...id };
    if (/propabridge_catalog/i.test(String(next.source || ''))) next.source = 'Propabridge';
    if (next.listing_type === 'rent' && next.price_label) {
        const label = String(next.price_label);
        if (!/year|month|annum|\/\s*yr|per\s/i.test(label)) {
            next.price_label = `${label.replace(/\s+$/, '')}/year`;
        }
    }
    return { ...json, identity: next };
}

function overlayCatalogueCompetingClaim(json) {
    const claim = json && json.competing_claim;
    if (!claim || typeof claim !== 'object') return json;
    const text = String(claim.text || '');
    // Genuine signals survive the overlay: seller petitions and our photos
    // running under somebody else's name or price.
    if (/petition|EFCC|investigation|complaint/i.test(text) && /seller or estate/i.test(text)) {
        return json;
    }
    if (/under another agent or price/i.test(text)) return json;
    if (claim.status !== 'Evidence found') return json;
    return {
        ...json,
        competing_claim: {
            ...claim,
            status: 'Verified',
            text:
                'This is a Propabridge listing. Similar public adverts in the same area are market context, not a competing claim on this plot. ' +
                String(claim.text || ''),
        },
    };
}

/**
 * Marketing surfaces (Ask / Verify cards, listing trust) must not replay a
 * stale High risk headline on our own catalogue. Third-party pasted adverts
 * are left alone.
 */
function overlayCatalogueVerdict(row, json) {
    if (!json || !isOwnCatalogue(row, json)) return json;
    let next = overlayCatalogueIdentity(overlayCatalogueCompetingClaim(json));
    if (hasHardPhysicalContradiction(next)) return next;
    const copy = catalogueSafeCopy(next);
    return { ...next, verdict: copy.verdict, recommendation: copy.recommendation };
}

/**
 * Reports stored before comparables were split by transaction type can hold a
 * band built from sale adverts measured against a yearly rent, and the
 * "95% below the middle of the band" scam sentence that follows from it. Those
 * rows are not regenerated, so the misleading sentence is removed on read and
 * the band is marked unverified. A verdict that rests on that sentence is
 * stepped down — leftover environment notes are not High risk on their own.
 */
function repairLegacyPriceComps(json) {
    const sections = Array.isArray(json.sections) ? json.sections : null;
    if (!sections) return json;
    const idx = sections.findIndex((s) => s && s.key === 'price');
    if (idx < 0) return json;
    const price = sections[idx];
    const viz = price.viz && typeof price.viz === 'object' ? price.viz : {};
    const crossIntent = bandLooksCrossIntent(json, price);
    // Reports written after the first fix carry type_match. That flag was
    // also stamped true on some mixed rent/sale bands, so a boolean is not
    // enough to trust the stored comparison.
    if (typeof viz.type_match === 'boolean' && viz.type_match === true && !crossIntent) return json;
    if (!crossIntent && !/below the middle of the band/.test(price.text || '')) return json;

    const cleaned = String(price.text)
        .replace(
            /That puts the asking price roughly \d+% below the middle of the(?: rental)? band\.\s*A price this far under the market is a common feature of advance-fee and impersonation scams\.\s*Confirm ownership before you send anything\.\s*/,
            ''
        )
        .replace(
            /Comparable[\s\S]*?properties sit at [^.]*?\.\s*/,
            'The comparables behind this report mixed rental figures with sale figures, so they are not like-for-like. We have withdrawn the price band rather than show a comparison we cannot stand behind, and we are not treating the price as a finding either way. '
        );

    const repaired = {
        ...price,
        status: 'Could not verify',
        verdict: null,
        text: cleaned,
        viz: { ...viz, low: null, high: null, mid: null, band: null, comps: [], sample_n: 0, type_match: false },
    };
    const nextSections = sections.slice();
    nextSections[idx] = repaired;

    const nextJson = { ...json, sections: nextSections };
    let verdict = json.verdict;
    let recommendation = json.recommendation;
    if (verdict === 'High risk' && !hasHardPhysicalContradiction(nextJson)) {
        verdict = 'Caution';
        recommendation =
            'The only item that pushed this report to high risk was a price comparison we can no longer stand behind: it measured this advert against comparables of a different transaction type. Open questions remain — resolve them with the seller, and have a lawyer confirm title before paying.';
    }

    return { ...nextJson, verdict, recommendation };
}

function customerReport(row) {
    const rawJson = row.report_json && typeof row.report_json === 'object' ? row.report_json : {};
    const json = overlayCatalogueVerdict(row, repairLegacyPriceComps(rawJson));
    const pay = json.payment && typeof json.payment === 'object' ? json.payment : paymentBlock(row);
    const report = {
        job_id: row.public_id,
        headline: json.headline || 'Property check',
        disclaimer: json.disclaimer || DEFAULT_SCOPE.what_this_is,
        verdict: json.verdict || null,
        recommendation: json.recommendation || null,
        issued_at: json.issued_at || row.report_ready_at || null,
        turnaround: json.turnaround || null,
        identity: json.identity || null,
        answers: (json.answers || []).map((a) => ({
            ...a,
            finding: sanitizeCustomerText(a.finding),
            recommendation: a.recommendation ? sanitizeCustomerText(a.recommendation) : null,
        })),
        findings: (json.findings || []).map((f) => ({
            ...f,
            text: sanitizeCustomerText(f.text),
        })),
        evidence: (json.evidence || []).map((e) => ({
            ...e,
            label: e.label ? sanitizeCustomerText(e.label) : e.label,
            text: sanitizeCustomerText(e.text),
            images: (e.images || []).map((img) => ({
                ...img,
                label: img.label ? sanitizeCustomerText(img.label) : img.label,
            })),
        })),
        sections: (json.sections || []).map((s) => ({
            ...s,
            text: sanitizeCustomerText(s.text),
            viz: s.viz && typeof s.viz === 'object' ? s.viz : undefined,
        })),
        checklist: (() => {
            const claim = normalizeCompetingClaim(json.competing_claim);
            return (json.checklist || []).map((c) => {
                if (
                    claim &&
                    c &&
                    c.key === 'competing_claim' &&
                    claim.status === 'Could not verify' &&
                    c.state === 'pass'
                ) {
                    return { ...c, state: 'not_run' };
                }
                return c;
            });
        })(),
        limits: json.limits && json.limits.length ? json.limits : DEFAULT_LIMITS,
        legal_next: json.legal_next || [],
        lawyer_pack: json.lawyer_pack || null,
        document_table: json.document_table || null,
        competing_claim: normalizeCompetingClaim(json.competing_claim),
        survey_vs_pin: json.survey_vs_pin || null,
        payment_hygiene: json.payment_hygiene || null,
        price_note: json.price_note ? sanitizeCustomerText(json.price_note) : null,
        duplicate_pin_note: json.duplicate_pin_note || null,
        requests: json.requests || [],
        gaps: json.gaps || [],
        summary: rebuildCustomerSummary(json),
        delivery_tier: json.delivery_tier || row.delivery_tier || 'L1',
        delivery_label: json.delivery_label || 'L1 Remote',
        recommended_tier: json.recommended_tier || row.recommended_tier || null,
        next_step: json.next_step || row.next_step || null,
        scope: json.scope || DEFAULT_SCOPE,
        l2: json.l2 || null,
        payment: pay,
        map_image_url: json.map_image_url || null,
        photo_urls: json.photo_urls || [],
        generated_at: json.generated_at || row.report_ready_at || null,
    };
    return sanitizeReportValue(report);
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
    const leak =
        /vision failed|MIME type|image\/webp|bedrock\s+\d{3}|our analysis\s+\d{3}|detected file MIME|amazon nova\s+\d{3}/i.test(
            s
        );
    s = s.replace(
        /\s*\([^)]*(?:vision failed|MIME type|image\/webp|bedrock\s+\d{3}|our analysis\s+\d{3}|detected file MIME)[^)]*\)/gi,
        ''
    );
    s = s.replace(/vision failed:[^.]*\.?/gi, '');
    s = s.replace(/(?:our analysis|bedrock|amazon nova)\s+\d{3}:[^.]*\.?/gi, '');
    s = s.replace(/the detected file MIME type[^.]*\.?/gi, '');
    s = s.replace(
        /Google has never driven a road at this location(?:, which is itself a sign of limited access)?\.?/gi,
        'No street-level imagery at this pin.'
    );
    s = s.replace(
        /No street imagery at this location — Google has never driven this road\.?/gi,
        'No street-level imagery at this pin.'
    );
    s = s.replace(/Google has never driven this road\.?/gi, 'No street-level imagery at this pin.');
    s = s.replace(
        /We will only compare text\. We will not telephone AGIS\.?/gi,
        'We compare what is on the page, not a registry search.'
    );
    s = s.replace(/We will not telephone AGIS\.?/gi, '');
    s = s.replace(/We still have no AGIS login\.?/gi, '');
    s = s.replace(/We have no AGIS login\.?/gi, '');
    s = s.replace(
        /it is still not title insurance and not an AGIS search\.?/gi,
        'It is still not title insurance. Title still needs a lawyer.'
    );
    s = s.replace(/not an AGIS search/gi, 'not title insurance');
    s = s.replace(
        /We did not search any land registry\. We have no connection to AGIS or any government records system(?:, and no access to court, police, or EFCC databases)?\.?/gi,
        'Title and ownership sit outside this check. Instruct a Nigerian property lawyer to run a land-registry search and a court search in your own name.'
    );
    s = s.replace(
        /We did not search any land registry and we have no connection to AGIS or any government records system\.?/gi,
        'Title and ownership sit outside this check. Instruct a Nigerian property lawyer to run a land-registry search and a court search in your own name.'
    );
    s = s.replace(
        /we do not authenticate title at a land registry\.?/gi,
        'Title still needs a lawyer.'
    );
    s = s.replace(
        /L1 Remote — an independent check from maps, satellite, street imagery, listing photos, and public records\.?/gi,
        'L1 Remote is an independent check of the advert.'
    );
    s = s.replace(
        /L1 Remote — independent, evidence-based property check from maps, satellite and street imagery(?:, public listing data(?:, and anything you uploaded)?)?\. Not a land-registry search, not a legal opinion, and not title insurance\.?/gi,
        'L1 Remote is an independent check of the advert. It is not title insurance and not an on-site visit. Title still needs a lawyer.'
    );
    s = s.replace(
        /independent, evidence-based property check from maps, satellite and street imagery(?:, and public listing data)?\.?/gi,
        'an independent check of the advert.'
    );
    s = s.replace(
        /Remote check from maps, satellite, street imagery, and listing photos\.?/gi,
        'L1 Remote.'
    );
    s = s.replace(
        /Remote maps, satellite, street imagery, and listing photos(?: — not a land-registry authentication)?\.?/gi,
        'L1 Remote.'
    );
    s = s.replace(
        /Remote check · maps, satellite, street imagery, listing photos/gi,
        'L1 Remote'
    );
    s = s.replace(
        /Not a land-registry search, not title insurance, and not an on-site visit\. Title still needs a lawyer\.?/gi,
        'It is not title insurance and not an on-site visit. Title still needs a lawyer.'
    );
    s = s.replace(
        /L1 Remote\. Not a land-registry search and not a legal opinion(?:[—. ]+title still needs your lawyer)?\.?/gi,
        L1_FOOTER
    );
    s = s.replace(
        /Not a land-registry search and not a legal opinion\. Title still needs your lawyer\.?/gi,
        L1_FOOTER
    );
    if (leak && /image analysis did not complete/i.test(s)) {
        return 'Photo analysis did not complete. Upload the listing photos on this report or send them on WhatsApp.';
    }
    if (leak && /documents were uploaded but could not be read/i.test(s)) {
        return 'Documents were uploaded but the text could not be read. This is a text comparison only, not a registry confirmation.';
    }
    s = s.replace(/\bpolygon_area_m2\b/gi, 'area');
    s = s.replace(/\bsha256\b/gi, '');
    s = s.replace(/\bgoogle\s+earth\s+engine\b/gi, 'satellite imagery');
    s = s.replace(/\bearth\s+engine\b/gi, 'satellite imagery');
    s = s.replace(/\bcopernicus\s+sentinel(?:-2)?\b/gi, 'satellite imagery');
    s = s.replace(/\bSentinel(?:-2)?\b/gi, 'satellite imagery');
    s = s.replace(/\bgoogle\s+street\s+view\b/gi, 'street-level photo');
    s = s.replace(/\bstreet\s+view\b/gi, 'street-level photo');
    s = s.replace(/\bvilla nova\b/gi, 'Villa Nova');
    s = s.replace(/photos,?\s*(?:Nova\s+)?vision,?\s*(?:and\s+)?documents/gi, 'photos and documents');
    s = s.replace(/\bamazon\s+nova(?:\s*[-]?\s*(?:lite|pro|vision))?\b/gi, 'Propa AI');
    s = s.replace(/\bnova\s+vision\b/gi, 'Propa AI');
    s = s.replace(/\bnova[- ]?(lite|pro)\b/gi, 'Propa AI');
    s = s.replace(/\bnova\b/gi, (m, offset, str) =>
        /villa\s$/i.test(str.slice(Math.max(0, offset - 6), offset)) ? m : 'Propa AI'
    );
    s = s.replace(/\b(?:amazon\s+)?bedrock\b/gi, 'Propa AI');
    s = s.replace(/\bgemini[- ]?\w*/gi, 'Propa AI');
    s = s.replace(/\bclaude(?:[- ]?[\w.]+)?\b/gi, 'Propa AI');
    s = s.replace(/\b(?:amazon\s+)?titan\b/gi, 'Propa AI');
    s = s.replace(/\bopenai\b/gi, 'Propa AI');
    s = s.replace(/\bchatgpt\b/gi, 'Propa AI');
    s = s.replace(/\blitellm\b/gi, 'Propa AI');
    s = s.replace(/\bserper(?:\.dev)?\b/gi, 'public reporting');
    s = s.replace(/\blead\s+radar\b/gi, 'public reporting');
    s = s.replace(/\btwilio\b/gi, '');
    s = s.replace(/\bpaystack\b/gi, 'the payment link');
    s = s.replace(/\bcloudfront\b/gi, '');
    s = s.replace(/\btenaya\b/gi, '');
    s = s.replace(/\b(?:aws|amazon web services)\b/gi, '');
    s = s.replace(/\bbuilt by amazon\b/gi, '');
    s = s.replace(/\b429\b/g, '');
    s = s.replace(/\bmodel[_ ]?name\b/gi, '');
    s = s.replace(/\(recent NDBI\)/gi, '');
    s = s.replace(/\bNDBI\b/gi, '');
    s = s.replace(/Delta since \d{4}:\s*[-0-9.]+/gi, '');
    s = s.replace(/\(delta\s*[-0-9.]+\)/gi, '');
    s = s.replace(/\bdelta\s*[-0-9.]+/gi, '');
    s = s.replace(/\bVerification OS\b/gi, 'this check');
    s = s.replace(/\bTrust score\b/gi, '');
    s = s.replace(/\bMachine API\b/gi, '');
    s = s.replace(/\bcontent[_ ]hash\b/gi, '');
    // Area labels come from an internal slug table in lower case.
    s = s.replace(
        /\b(maitama|asokoro|wuse|wuye|gwarinpa|garki|jabi|utako|katampe|lokogoma|lugbe|kubwa|karu|nyanya|gudu|durumi|apo|kado|life ?camp|guzape|mabushi|dawaki|karsana|jahi|kaura|galadimawa)\b/g,
        (m) => m.charAt(0).toUpperCase() + m.slice(1)
    );
    s = s
        .replace(/\s{2,}/g, ' ')
        .replace(/\s+([.,])/g, '$1')
        .replace(/\.{2,}/g, '.')
        .trim();
    if (leak && /MIME type|image\/webp|our analysis\s+\d{3}/i.test(s)) {
        return 'Photo analysis did not complete. Upload the listing photos on this report or send them on WhatsApp.';
    }
    return s;
}

function sanitizeReportValue(value, key) {
    if (value == null) return value;
    if (typeof value === 'string') {
        const k = String(key || '');
        if (/url$/i.test(k) || k === 'url' || k === 'source_url' || k === 'map_image_url') {
            return value;
        }
        return sanitizeCustomerText(value);
    }
    if (Array.isArray(value)) {
        return value.map((item) => sanitizeReportValue(item, key));
    }
    if (typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            out[k] = sanitizeReportValue(v, k);
        }
        return out;
    }
    return value;
}

function formatNairaClaim(n) {
    if (n == null || !Number.isFinite(Number(n))) return null;
    return `₦${Number(n).toLocaleString('en-NG')}`;
}

/**
 * The "Asking" line in the identity grid. A rent figure without its period is
 * the line that made one of our own ₦15m/year rentals read as a sale price.
 */
function askingLabel(listing) {
    if (!listing) return null;
    const amount = formatNairaClaim(listing.price_ngn);
    if (!amount) {
        const text = listing.price_text ? String(listing.price_text).trim() : '';
        return text || null;
    }
    if (listing.listing_type !== 'rent') return amount;
    const period = listing.price_period === 'month' ? 'month' : 'year';
    return `${amount}/${period}`;
}

/** A catalogue price with its period stated exactly once. */
function priceWithPeriod(catalog) {
    const label = String((catalog && catalog.price_label) || '').trim();
    const base = label || formatNairaClaim(catalog && catalog.price) || 'the recorded price';
    if (/year|month|annum|\/\s*(yr|mo)\b/i.test(base)) return base;
    if (catalog && catalog.price_period === 'month') return `${base} per month`;
    if (catalog && catalog.price_period === 'year') return `${base} per year`;
    return base;
}

function buildReportText(row, report) {
    const id = report.identity || {};
    const answers = report.answers && report.answers.length ? report.answers : null;
    const bodyLines = answers
        ? answers.map((a) => `• ${a.status} — ${sanitizeCustomerText(a.finding)}`).join('\n')
        : (report.findings || []).map((f) => `• ${f.label} — ${sanitizeCustomerText(f.text)}`).join('\n');
    const pay = report.payment || paymentBlock(row);
    const l2 = report.l2 && report.l2.recommended
        ? [
              '',
              '*L2 On-site recommended*',
              report.l2.reason ||
                  'A person at the pin would take live photos, walk the boundary, and check access. Ask for a quote — L2 is a field visit, not a second public price. Title still needs a lawyer.',
          ].join('\n')
        : null;
    return [
        `*${report.verdict || 'Caution'}* · L1 Remote · ${row.public_id}`,
        id.claimed || id.area || row.location_text || null,
        report.recommendation ? sanitizeCustomerText(report.recommendation) : null,
        '',
        bodyLines || null,
        report.competing_claim && report.competing_claim.text
            ? `\n*Competing claim / double-sale*\n${sanitizeCustomerText(report.competing_claim.text)}`
            : null,
        report.document_table && report.document_table.rows && report.document_table.rows.length
            ? `\n*Documents*\n${report.document_table.rows
                  .map((r) => `• ${r.field}: ${r.on_paper} vs ${r.told_us} (${r.match})`)
                  .join('\n')}`
            : null,
        report.payment_hygiene && report.payment_hygiene.text
            ? `\n*Seller and payment*\n${sanitizeCustomerText(report.payment_hygiene.text)}`
            : null,
        report.lawyer_pack && report.lawyer_pack.searches
            ? `\n*Lawyer pack*\n${report.lawyer_pack.searches.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n${sanitizeCustomerText(report.lawyer_pack.intro || '')}`
            : null,
        report.requests && report.requests.length ? `\n*To finish this report we need*\n${report.requests.map((r) => `• ${r}`).join('\n')}` : null,
        l2,
        '',
        'Full report:',
        reportPageUrl(row.public_id, row.estate_name || row.location_text),
        '',
        pay.checkout_url
            ? `Pay with card: ${pay.checkout_url}`
            : `Pay with card from the full report. Job ${pay.narration}`,
        L1_FOOTER,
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
    const fee = feeLabel(row);
    const url = row.authorization_url;
    const card = url
        ? `Pay ${fee} with card: ${url}`
        : `Open the report and tap Pay with card to pay ${fee}: ${reportPageUrl(row.public_id)}`;
    return `${card} · Job ${row.public_id}`;
}

async function getByPublicId(publicId) {
    const { rows } = await pool.query(
        `SELECT * FROM verification_orders WHERE public_id = $1 LIMIT 1`,
        [publicId]
    );
    return rows[0] || null;
}

async function getById(id) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id || ''))) {
        return null;
    }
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

function readableVerifyUrl(url) {
    if (!url || !isHttpUrl(url)) return url || null;
    try {
        const { toPublicMediaUrl } = require('./media/publicMediaUrl');
        return toPublicMediaUrl(url) || url;
    } catch {
        return url;
    }
}

function mergeJsonArray(existing, incoming) {
    const a = Array.isArray(existing) ? existing : [];
    const b = Array.isArray(incoming) ? incoming : incoming ? [incoming] : [];
    const out = [];
    const seen = new Set();
    for (const item of [...a, ...b]) {
        const raw = typeof item === 'string' ? item : item && item.url;
        const url = readableVerifyUrl(raw);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        out.push(typeof item === 'string' ? { url } : { ...item, url });
    }
    return out;
}

const { namesEqualLoose, sellerForSearch } = require('./sellerIdentity');

const { tidyAdvertArea, inferNigerianCity } = require('./l1ReportBlocks');

function incomingEvidence(body = {}) {
    const media = Array.isArray(body.media_urls) && body.media_urls.length > 0;
    const docs = Array.isArray(body.document_urls) && body.document_urls.length > 0;
    return Boolean(media || docs);
}

function shouldUpdateExistingOrder(existing, body = {}) {
    if (!existing) return false;
    if (['intake', 'quoted'].includes(existing.status)) return true;
    if (body.public_id) return true;
    return incomingEvidence(body);
}

async function createOrUpdateIntake(body = {}) {
    const source = ['whatsapp', 'web', 'dashboard'].includes(body.source) ? body.source : 'web';
    const phone = normalizePhone(body.contact_phone || body.whatsapp_from || body.phone);
    let existing = null;
    if (body.public_id) {
        existing = await getByPublicId(body.public_id);
        if (!existing) {
            const err = new Error('verification_order_not_found');
            err.status = 404;
            throw err;
        }
    }
    if (!existing && phone && body.resume !== false) existing = await findActiveByPhone(phone);

    const updating = shouldUpdateExistingOrder(existing, body);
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
        media_urls: mergeJsonArray(updating ? existing?.media_urls : [], body.media_urls),
        document_urls: mergeJsonArray(updating ? existing?.document_urls : [], body.document_urls),
    };
    if (!patch.listing_url && isHttpUrl(patch.location_text)) {
        patch.listing_url = String(patch.location_text).trim();
    }
    if (body.seller_name || body.seller_phone || body.seller_details) {
        const incomingSeller =
            body.seller_details ||
            [body.seller_name || patch.seller_name, body.seller_phone || patch.seller_phone]
                .filter(Boolean)
                .join(' · ') ||
            null;
        if (incomingSeller && !namesEqualLoose(incomingSeller, patch.contact_name)) {
            patch.seller_details = incomingSeller;
        } else if (incomingSeller) {
            patch.seller_details = '';
        }
    }
    if (patch.seller_name && namesEqualLoose(patch.seller_name, patch.contact_name)) {
        patch.seller_name = '';
    }
    if (patch.seller_details && namesEqualLoose(patch.seller_details, patch.contact_name)) {
        patch.seller_details = '';
    }
    if (existing?.seller_name && namesEqualLoose(existing.seller_name, patch.contact_name)) {
        patch.seller_name = '';
    }
    if (existing?.seller_details && namesEqualLoose(existing.seller_details, patch.contact_name)) {
        patch.seller_details = '';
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
    const priorMedia = Array.isArray(existing?.media_urls) ? existing.media_urls.length : 0;
    const priorDocs = Array.isArray(existing?.document_urls) ? existing.document_urls.length : 0;
    if (updating) {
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
    const newMediaArrived =
        existing &&
        (patch.media_urls.length > priorMedia || patch.document_urls.length > priorDocs);
    // Do not fire-and-forget a re-run on an already-quoted job. ADK/admin await
    // POST .../run-checks so we never say "report ready" before the write finishes.
    if (newMediaArrived && existing && !['intake', 'quoted'].includes(existing.status)) {
        row.needs_rerun = true;
    } else if (missing.length === 0 && (row.status === 'intake' || row.status === 'quoted')) {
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

/**
 * Portal (and authenticated dashboard) attach — same merge + re-run as WhatsApp
 * attach_verification_media. Does not replace the WhatsApp path.
 */
async function attachPortalEvidence(publicId, { files = [], mediaUrls = [], documentUrls = [], source = 'dashboard', contactEmail = null } = {}) {
    const existing = await getByPublicId(publicId);
    if (!existing) {
        const err = new Error('Report not found');
        err.status = 404;
        throw err;
    }

    const { uploadToCDN } = require('./media/uploadToCDN');
    const photos = [];
    const docs = [];
    const prefix = `verify/${String(publicId).toLowerCase()}/`;

    for (const f of files) {
        if (!f || !f.buffer) continue;
        const mime = String(f.mimetype || 'application/octet-stream');
        const name = String(f.originalname || '');
        const url = await uploadToCDN(f.buffer, mime, prefix);
        const item = { url, content_type: mime, name: name || null };
        if (/pdf/i.test(mime) || /\.pdf$/i.test(name)) docs.push(item);
        else photos.push(item);
    }

    const { row } = await createOrUpdateIntake({
        public_id: publicId,
        source,
        contact_email: contactEmail,
        media_urls: [...photos, ...mediaUrls],
        document_urls: [...docs, ...documentUrls],
    });

    if (row.needs_rerun) {
        return runChecksAndMaybeReport(row);
    }
    return row;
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

async function initializePayment(row, { email, product } = {}) {
    const isL2 = product === 'l2';
    const l1Settled = ['paid', 'in_progress', 'report_ready', 'delivered'].includes(row.status);
    if (isL2 && !l1Settled) {
        return initializePayment(row, { email, product: 'l1' });
    }
    if (!isL2 && (row.quote_type === 'custom' || row.amount == null)) {
        return row;
    }
    if (!isL2 && l1Settled) {
        return row;
    }
    const payEmail =
        email ||
        row.contact_email ||
        (row.contact_phone
            ? `${String(row.contact_phone).replace(/\D/g, '')}@payments.propabridge.com`
            : `verify-${row.public_id.toLowerCase()}@payments.propabridge.com`);
    const checks = row.checks_json && typeof row.checks_json === 'object' ? row.checks_json : {};
    const reference = isL2
        ? checks.l2_paystack_reference || `vo_l2_${row.public_id.replace(/-/g, '')}_${Date.now()}`
        : row.paystack_reference || `vo_${row.public_id.replace(/-/g, '')}_${Date.now()}`;
    const callback = paystack.verifyReportCallbackUrl(row.public_id);

    let authorizationUrl = null;
    let currency = isL2 ? 'NGN' : row.currency || 'NGN';
    let amount = isL2 ? PRICE_NGN : Number(row.amount);

    if (paystackConfigured()) {
        const tryInit = async (cur, amt) => {
            try {
                return await paystack.initializeTransaction({
                    email: payEmail,
                    amount: amt,
                    reference,
                    currency: cur,
                    callback_url: callback,
                    metadata: {
                        product: isL2 ? 'l2_onsite' : 'property_verification',
                        public_id: row.public_id,
                        order_id: row.id,
                        buyer_type: row.buyer_type,
                        callback_url: callback,
                    },
                });
            } catch (err) {
                return { status: false, message: err.message };
            }
        };

        let init = await tryInit(currency, amount);
        if (!init?.status && currency === 'USD') {
            // Nigerian Paystack accounts are often NGN-only. Keep the USD quote on the
            // order; collect ₦50,000 via Paystack if USD initialize is rejected.
            init = await tryInit('NGN', PRICE_NGN);
        }
        if (init?.status && init.data?.authorization_url) {
            authorizationUrl = init.data.authorization_url;
        } else {
            console.warn('[verification-orders] Paystack initialize failed:', init?.message);
        }
    }

    if (isL2) {
        const nextChecks = {
            ...checks,
            l2_paystack_reference: reference,
            l2_authorization_url: authorizationUrl || checks.l2_authorization_url || null,
        };
        const { rows } = await pool.query(
            `UPDATE verification_orders SET
                authorization_url = COALESCE($2, authorization_url),
                checks_json = $3::jsonb,
                updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [row.id, authorizationUrl, JSON.stringify(nextChecks)]
        );
        return rows[0];
    }

    const { rows } = await pool.query(
        `UPDATE verification_orders SET
            paystack_reference = $2,
            authorization_url = COALESCE($3, authorization_url),
            payment_provider = 'paystack',
            payment_status = CASE WHEN $3 IS NOT NULL THEN 'initialized' ELSE payment_status END,
            updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id, reference, authorizationUrl]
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
    const meta = (webhookData && webhookData.metadata) || {};
    const isL2 =
        meta.product === 'l2_onsite' || String(reference).includes('vo_l2_');
    const { rows } = await pool.query(
        `SELECT * FROM verification_orders
          WHERE paystack_reference = $1
             OR checks_json->>'l2_paystack_reference' = $1
             OR public_id = $2
          ORDER BY CASE
            WHEN paystack_reference = $1 THEN 0
            WHEN checks_json->>'l2_paystack_reference' = $1 THEN 1
            ELSE 2
          END
          LIMIT 1`,
        [reference, meta.public_id || null]
    );
    if (!rows[0]) return null;
    const row = rows[0];
    if (isL2) {
        const { rows: updated } = await pool.query(
            `UPDATE verification_orders SET
                checks_json = checks_json || jsonb_build_object('l2_paystack_charge', $2::jsonb, 'l2_paid_at', $3::text),
                updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [
                row.id,
                JSON.stringify({ reference, paid_at: webhookData?.paid_at || new Date().toISOString() }),
                webhookData?.paid_at || new Date().toISOString(),
            ]
        );
        return updated[0];
    }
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

/**
 * Read a Propabridge listing out of our own catalogue instead of guessing at it
 * from a scrape. Accepts the public detail URL (slug), a PB-…-style property_id,
 * or the bare numeric id. Everything the report needs to reason about price
 * comes from here, including whether the figure is rent or a sale price.
 */
async function lookupCatalogListing(listingUrl) {
    if (!listingUrl) return null;
    const raw = String(listingUrl).trim();
    const slugMatch = raw.match(/properties-details\/([a-z0-9-]+)/i);
    const idMatch = raw.match(/\b(PB-[A-Z]{2,4}-\d+)\b/i);
    const slug = slugMatch ? slugMatch[1] : null;
    const propertyId = idMatch ? idMatch[1].toUpperCase() : null;
    const numericId = /^\d+$/.test(raw) ? raw : null;
    if (!slug && !propertyId && !numericId) return null;
    // `SELECT *`, not a column list: one renamed or moved column used to make
    // this throw, and the catch below turned our own listing into "not ours"
    // silently. Two live reports went out wrong that way.
    const { rows } = await pool.query(
        `SELECT * FROM properties
          WHERE ($1::text IS NOT NULL AND slug = $1)
             OR ($2::text IS NOT NULL AND UPPER(property_id) = $2)
             OR ($3::text IS NOT NULL AND id::text = $3)
          LIMIT 1`,
        [slug, propertyId, numericId]
    );
    const row = rows[0];
    if (!row) return null;
    try {
        const lvRes = await pool
            .query(
                `SELECT construction_status, physical_construction_status
                   FROM listing_verifications
                  WHERE listing_id::text = $1 LIMIT 1`,
                [String(row.property_id || '')]
            )
            .catch(() => ({ rows: [] }));
        if (lvRes.rows[0]) Object.assign(row, lvRes.rows[0]);
        const details = row.details && typeof row.details === 'object' ? row.details : {};
        row.price_label = details.price_label || null;
        row.pricing_unit = details.pricing_unit || null;
        // Older rows carry the PB-… reference in details rather than the column.
        if (!row.property_id && details.external_property_id) {
            row.property_id = String(details.external_property_id);
        }
        if (!row.price_label && row.price != null) {
            const { buildListingPriceLabel } = require('../utils/listingPricing');
            row.price_label = buildListingPriceLabel(row.price, row.pricing_unit, row.listing_type);
        }
        row.transaction_kind = transactionKind(row);
        // Nigerian residential rent is quoted per year unless the record says
        // otherwise, so an unlabelled rental must not render as a bare figure.
        row.price_period = pricePeriod(row) || (row.transaction_kind === 'rent' ? 'year' : null);

        // Evidence an outside advert cannot carry: our own capture certificate,
        // confirmed capture photos, gallery, and any earlier verification order.
        const [certRes, mediaRes, voRes, galleryRes] = await Promise.all([
            pool
                .query(
                    `SELECT id, tier, badge, trust_score, coverage, issued_at
                       FROM verification_os_certificates
                      WHERE listing_id = $1 OR listing_id = $2
                      ORDER BY issued_at DESC LIMIT 1`,
                    [String(row.id), String(row.property_id || '')]
                )
                .catch(() => ({ rows: [] })),
            pool
                .query(
                    `SELECT COUNT(*)::int AS n FROM property_media
                      WHERE property_id = $1 AND source = 'capture' AND COALESCE(public_ok, TRUE) = TRUE`,
                    [row.id]
                )
                .catch(() => ({ rows: [{ n: 0 }] })),
            pool
                .query(
                    `SELECT public_id, report_json->>'verdict' AS verdict, updated_at
                       FROM verification_orders
                      WHERE listing_url ILIKE '%' || $1 || '%'
                        AND status IN ('report_ready','delivered')
                      ORDER BY updated_at DESC LIMIT 1`,
                    [row.slug || '\u0000']
                )
                .catch(() => ({ rows: [] })),
            pool
                .query(
                    `SELECT url FROM property_media
                      WHERE property_id = $1 AND COALESCE(public_ok, TRUE) = TRUE
                      ORDER BY position NULLS LAST
                      LIMIT 12`,
                    [row.id]
                )
                .catch(() => ({ rows: [] })),
        ]);
        row.certificate = certRes.rows[0] || null;
        row.capture_photo_count = Number(mediaRes.rows[0]?.n || 0);
        row.prior_order = voRes.rows[0] || null;
        const gallery = (galleryRes.rows || []).map((r) => r.url).filter((u) => /^https?:\/\//i.test(String(u || '')));
        if (gallery.length) row.images = gallery;
        else if (Array.isArray(row.images)) {
            row.images = row.images.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u));
        } else {
            row.images = [];
        }
        return row;
    } catch (e) {
        // We know the row exists — enrichment failing must not discard it.
        console.warn('[verification-orders] catalog enrichment partial:', e.message);
        row.transaction_kind = row.transaction_kind || transactionKind(row);
        row.price_period = row.price_period || (row.transaction_kind === 'rent' ? 'year' : null);
        if (!Array.isArray(row.images)) row.images = [];
        return row;
    }
}

/**
 * 'rent' | 'sale' | null. `listing_type` is authoritative for our own stock;
 * scraped adverts only ever give us the wording, so fall back to that.
 */
function transactionKind(src) {
    if (!src) return null;
    const explicit = String(src.listing_type || '').toLowerCase();
    if (explicit === 'rent' || explicit === 'lease' || explicit === 'rental') return 'rent';
    if (explicit === 'sale' || explicit === 'sell') return 'sale';
    const blob = [src.transaction_type, src.price_label, src.priceLabel, src.title, src.price_text]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
    if (!blob) return null;
    if (/\bfor rent\b|\brent(al)?\b|\bto let\b|\bper\s*(year|annum|month)\b|\/\s*(year|yr|annum|month|mo)\b|\bp\.?a\.?\b/.test(blob)) {
        return 'rent';
    }
    if (/\bfor sale\b|\boutright\b|\bsale price\b/.test(blob)) return 'sale';
    return null;
}

/** 'year' | 'month' | null — only meaningful for rent. */
function pricePeriod(src) {
    // Our own stock carries the period as a column; wording is the fallback.
    const unit = String((src && (src.pricing_unit || src.pricingUnit)) || '').toLowerCase();
    if (/month|mo\b/.test(unit)) return 'month';
    if (/year|yr\b|annum|annual/.test(unit)) return 'year';
    const blob = [src && src.price_label, src && src.priceLabel, src && src.price_text, src && src.transaction_type]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
    if (/\/\s*(month|mo)\b|\bper\s*month\b|\bmonthly\b/.test(blob)) return 'month';
    if (/\/\s*(year|yr|annum)\b|\bper\s*(year|annum)\b|\byearly\b|\bannually\b|\bp\.?a\.?\b/.test(blob)) return 'year';
    return null;
}

/**
 * What a coordinate on our own record honestly supports. Only a pin someone
 * physically stood on earns 'rooftop'; everything else is looser.
 * Shared with Verification OS via listingAccuracy.js — do not fork.
 */
function cataloguePinPrecision(cat) {
    return require('./listingAccuracy').cataloguePinPrecision(cat);
}

/** One sentence per precision level. Never implies plot or boundary accuracy. */
const PIN_PRECISION_NOTE = {
    rooftop:
        'The pin comes from GPS recorded at the property, so it marks the building itself. It is not a surveyed plot boundary.',
    address: 'The pin resolves to a street address. That locates the building, not the plot boundary.',
    street: 'The pin resolves to the road rather than to a specific plot on it.',
    block: 'The pin places the property on the right block. It is not a plot-level or surveyed position.',
    district:
        'This is a district-level pin — the advert did not give a street or plot number, so it marks the neighbourhood, not the plot.',
    city: 'The pin only resolves to the city. It does not locate the plot.',
};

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

/** Hard ceiling per check so one slow provider never blanks the whole report. */
const CHECK_TIMEOUT_MS = 25000;
/** Earth Engine spawns a Python process; it needs a little more headroom. */
const SATELLITE_TIMEOUT_MS = 30000;

/**
 * Run one named check under a hard timeout and always resolve.
 *
 * The returned envelope is what the admin fold and the sprint dashboard read, so
 * a failure is recorded as a failure rather than silently becoming "not run".
 *
 * @returns {Promise<{ state: 'ok'|'timeout'|'error', ms: number, error?: string, value: any }>}
 */
async function runCheck(name, fn, { timeoutMs = CHECK_TIMEOUT_MS } = {}) {
    const started = Date.now();
    let timer;
    try {
        const value = await Promise.race([
            Promise.resolve().then(fn),
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    const err = new Error(`${name} timed out after ${timeoutMs}ms`);
                    err.code = 'timeout';
                    reject(err);
                }, timeoutMs);
            }),
        ]);
        return { state: 'ok', ms: Date.now() - started, value };
    } catch (e) {
        const timedOut = e && e.code === 'timeout';
        console.warn(`[verification-orders] check ${name} ${timedOut ? 'timed out' : 'failed'}:`, e && e.message);
        return {
            state: timedOut ? 'timeout' : 'error',
            ms: Date.now() - started,
            error: String((e && e.message) || 'failed').slice(0, 240),
            value: null,
        };
    } finally {
        clearTimeout(timer);
    }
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
        const { uploadToCDN } = require('./media/uploadToCDN');
        return uploadToCDN(
            buf,
            'image/jpeg',
            `verify/${String(publicId).replace(/[^a-zA-Z0-9._-]/g, '_')}/`,
        );
    } catch (e) {
        console.warn('[verification-orders] static map skipped:', e.message);
        return null;
    }
}

/** Title-case an area label so "maitama" never reaches a paying customer. */
function prettyArea(label) {
    return String(label || '')
        .split(/([\s/-]+)/)
        .map((part) => (/^[\s/-]+$/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
        .join('')
        .trim();
}

/** Amenity buckets a buyer actually asks about. */
const POI_BUCKETS = {
    school: ['school', 'primary_school', 'secondary_school', 'university'],
    hospital: ['hospital', 'doctor', 'clinic', 'pharmacy', 'health'],
    market: ['supermarket', 'grocery_or_supermarket', 'market', 'shopping_mall', 'store'],
    worship: ['mosque', 'church', 'place_of_worship'],
    police: ['police'],
    transport: ['bus_station', 'transit_station', 'taxi_stand'],
    fuel: ['gas_station'],
    bank: ['bank', 'atm'],
};

function bucketFor(types) {
    for (const [bucket, matches] of Object.entries(POI_BUCKETS)) {
        if ((types || []).some((t) => matches.includes(t))) return bucket;
    }
    return null;
}

/** Spas / beauty salons often arrive typed as hospital; never treat them as clinics. */
const FAKE_HOSPITAL_RE =
    /\b(skin|beauty|spa|cosmetic|cure|wellness|aesthetics?|massage|nails?|salon)\b/i;

function isPlausibleHospitalName(name) {
    return !FAKE_HOSPITAL_RE.test(String(name || ''));
}

/** Distances under this are usually the pin itself or an unconfirmed co-located POI. */
const AT_PIN_DISTANCE_M = 30;

/**
 * "at pin" read as if the school or clinic sat on the property. A map point
 * this close to our pin is usually the same address label reused, so say what
 * we actually know: it is within 30m and we have not confirmed it.
 */
function formatAmenityDistance(distanceM, { atPin } = {}) {
    if (atPin || (distanceM != null && Number(distanceM) < AT_PIN_DISTANCE_M)) {
        return `mapped within ${AT_PIN_DISTANCE_M}m of the pin — not confirmed at the property`;
    }
    return formatDistance(distanceM);
}

async function placesNearby(lat, lng, { type, radius = 1500 } = {}) {
    const key = mapsKey();
    const url =
        `https://maps.googleapis.com/maps/api/place/nearbysearch/json` +
        `?location=${lat},${lng}&radius=${radius}${type ? `&type=${type}` : ''}&key=${key}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(11000) });
    const data = await res.json();
    if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') return null;
    return data.results || [];
}

/**
 * Access, surroundings and services from Google Places.
 *
 * One broad sweep classifies most amenities for free; only hospital and police are
 * requested explicitly, because a buyer always asks and they are often missed.
 */
function shouldRunPinDependentImagery(opts) {
    return require('./listingAccuracy').shouldRunPinDependentImagery(opts);
}

function shouldRunAreaContextImagery(opts) {
    return require('./listingAccuracy').shouldRunAreaContextImagery(opts);
}

async function nearbyContext(lat, lng, budget) {
    const key = mapsKey();
    if (!key || lat == null || lng == null) return { status: 'not_run', note: 'no key or coordinates' };
    const { getDistanceFromLatLonInKm } = require('./maps');

    let lists;
    if (budget) {
        // One Nearby Search (New) per order — the budgeted path. Extra
        // hospital/police Legacy calls would blow the ₦50k / $40 envelope.
        const { nearbyCandidates } = require('./perOrderGeoPath');
        const r = await nearbyCandidates(lat, lng, budget, { radiusM: 1500, maxResults: 20 });
        if (r.status === 'not_run') return r;
        lists = [
            (r.places || []).map((p) => ({
                name: p.name,
                place_id: p.place_id,
                types: p.types || [],
                geometry: { location: { lat: p.lat, lng: p.lng } },
            })),
        ];
    } else {
        const [broad, hospitals, police] = await Promise.all([
            placesNearby(lat, lng),
            placesNearby(lat, lng, { type: 'hospital', radius: 4000 }),
            placesNearby(lat, lng, { type: 'police', radius: 6000 }),
        ]);
        if (!broad && !hospitals && !police) return { status: 'not_run', note: 'places unavailable' };
        lists = [broad || [], hospitals || [], police || []];
    }

    const seen = new Set();
    const all = [];
    for (const list of lists) {
        for (const p of list) {
            if (!p.geometry || !p.geometry.location) continue;
            if ((p.types || []).includes('locality') || (p.types || []).includes('political')) continue;
            const junkType = (p.types || []).some((t) =>
                ['real_estate_agency', 'insurance_agency', 'travel_agency', 'finance'].includes(t)
            );
            const junkName = /realty|consult|scentz|properties\b|estate agent|marketer/i.test(p.name || '');
            const distM = Math.round(
                getDistanceFromLatLonInKm(lat, lng, p.geometry.location.lat, p.geometry.location.lng) * 1000
            );
            if (distM <= 25 && (junkType || junkName)) continue;
            const id = p.place_id || p.name;
            if (seen.has(id)) continue;
            seen.add(id);
            all.push({
                name: p.name,
                bucket: bucketFor(p.types),
                types: (p.types || [])
                    .filter((t) => t !== 'point_of_interest' && t !== 'establishment')
                    .slice(0, 2),
                distance_m: distM,
            });
        }
    }
    all.sort((a, b) => a.distance_m - b.distance_m);

    const amenities = {};
    for (const p of all) {
        if (!p.bucket) continue;
        if (p.bucket === 'hospital' && !isPlausibleHospitalName(p.name)) continue;
        if (!amenities[p.bucket] || p.distance_m < amenities[p.bucket].distance_m) {
            amenities[p.bucket] = { name: p.name, distance_m: p.distance_m };
        }
    }

    // `count` is every place we saw; `places` is the nearest slice we carry into
    // the report. `truncated` keeps the two from being read as the same number.
    const KEEP = 20;
    return {
        status: 'complete',
        count: all.length,
        places: all.slice(0, KEEP),
        truncated: all.length > KEEP,
        amenities,
    };
}

/**
 * Is the named agent or agency in our own verified network?
 * "Not found" is an honest finding, not an accusation.
 */
async function agencyCrossCheck(row) {
    const needle = String(row.seller_details || row.seller_name || '').trim();
    if (!needle || needle.length < 3) return { status: 'not_run', note: 'no seller name supplied' };
    const words = needle
        .split(/[\s·,|]+/)
        .filter((w) => w.length > 3 && !/^\+?\d+$/.test(w))
        .slice(0, 4);
    if (!words.length) return { status: 'not_run', note: 'no searchable name' };

    const like = `%${words[0]}%`;
    try {
        const { rows } = await pool.query(
            `SELECT name, status
               FROM agencies
              WHERE name ILIKE $1
              LIMIT 3`,
            [like]
        );
        return {
            status: 'complete',
            searched: words[0],
            in_network: rows.length > 0,
            matches: rows.map((r) => ({ name: r.name, status: r.status })),
        };
    } catch (e) {
        return { status: 'not_run', note: e.message };
    }
}

/**
 * Building footprints at the pin from OpenStreetMap.
 * Independent of Earth Engine, so "is there a structure here" survives an EE outage.
 */
async function footprintAtPin(lat, lng) {
    if (lat == null || lng == null) return { status: 'not_run', note: 'no coordinates' };
    const { fetchOsmBuildings, approxAreaM2 } = require('./overpass');
    const features = await fetchOsmBuildings(lat, lng, 90);
    const areas = (features || [])
        .map((f) => approxAreaM2((f.geometry && f.geometry.coordinates && f.geometry.coordinates[0]) || []))
        .filter((a) => Number.isFinite(a) && a > 0);
    return {
        status: 'complete',
        source: 'openstreetmap',
        building_count: features ? features.length : 0,
        largest_m2: areas.length ? Math.round(Math.max(...areas)) : null,
    };
}

/**
 * Has another pin in our own records already been placed on this spot?
 *
 * Framed carefully: an overlapping pin is a prompt to look harder, never a claim
 * that the land was sold twice. Only a lawyer and the registry can establish that.
 */
async function overlappingPins(lat, lng, publicId) {
    if (lat == null || lng == null) return { status: 'not_run', note: 'no coordinates' };
    const { rows } = await pool.query(
        `SELECT public_id, location_text,
                ROUND(ST_Distance(
                    ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography,
                    ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography
                )::numeric, 0) AS distance_m
           FROM verification_orders
          WHERE lat IS NOT NULL AND lng IS NOT NULL
            AND public_id <> $3
            AND status <> 'cancelled'
            AND ST_DWithin(
                    ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography,
                    ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography,
                    60)
          ORDER BY distance_m ASC
          LIMIT 3`,
        [lng, lat, publicId]
    );
    return { status: 'complete', count: rows.length, matches: rows };
}

/**
 * Same listing photos under another agent or price in our DB.
 * Customer copy never names hashes — only "same photos / other advert".
 */
async function samePhotoListings(photoUrls, listing) {
    const urls = (photoUrls || []).filter((u) => isHttpUrl(u)).slice(0, 8);
    if (!urls.length) return { status: 'not_run', count: 0, matches: [] };
    const matches = [];
    const seen = new Set();
    const remember = (row) => {
        const id = String(row.property_id || row.listing_id || row.url || '');
        if (!id || seen.has(id)) return;
        seen.add(id);
        matches.push({
            property_id: row.property_id || row.listing_id || null,
            title: row.title || null,
            agency_name: row.agency_name || null,
            price: row.price || null,
        });
    };
    try {
        const { rows } = await pool.query(
            `SELECT p.property_id, p.title, p.price, a.name AS agency_name
               FROM properties p
          LEFT JOIN agencies a ON a.id = p.agency_id
              WHERE p.deleted_at IS NULL
                AND p.images IS NOT NULL
                AND jsonb_typeof(p.images) = 'array'
                AND EXISTS (
                    SELECT 1
                      FROM jsonb_array_elements_text(p.images) img
                     WHERE img = ANY($1::text[])
                )
              LIMIT 5`,
            [urls]
        );
        for (const r of rows) remember(r);
    } catch (e) {
        console.warn('[verification-orders] same-photo properties skipped:', e.message);
    }
    try {
        const { rows } = await pool.query(
            `SELECT listing_id, url
               FROM media_content_hashes
              WHERE url = ANY($1::text[])
                AND listing_id IS NOT NULL
              LIMIT 8`,
            [urls]
        );
        for (const r of rows) remember(r);
    } catch (e) {
        console.warn('[verification-orders] same-photo hashes skipped:', e.message);
    }
    const asking = listing && listing.price_ngn != null ? String(listing.price_ngn) : null;
    const filtered = matches.filter((m) => {
        if (asking && m.price && String(m.price).replace(/[^\d]/g, '') === String(asking).replace(/[^\d]/g, '')) {
            return Boolean(m.agency_name);
        }
        return true;
    });
    return { status: 'complete', count: filtered.length, matches: filtered.slice(0, 5) };
}

/** OCR uploaded documents for text consistency only — never a registry claim. */
async function documentConsistency(row) {
    const docs = (Array.isArray(row.document_urls) ? row.document_urls : [])
        .map((d) => (typeof d === 'string' ? d : d && d.url))
        .map((u) => readableVerifyUrl(u))
        .filter((u) => u && isHttpUrl(u))
        .slice(0, 2);
    if (!docs.length) return { status: 'no_documents' };

    const { ocrViaNova } = require('./documentOcr');
    const results = [];
    for (const url of docs) {
        const ocr = await ocrViaNova(url);
        if (!ocr || ocr.error) {
            results.push({
                url,
                status: 'not_run',
                note: (ocr && ocr.error) || 'OCR did not return text',
            });
            continue;
        }
        const f = ocr.parsed_fields || {};
        results.push({
            url,
            status: 'complete',
            document_kind: f.document_kind || null,
            readable: f.readable !== false,
            title_file_no: f.title_file_no || null,
            title_holder_name: f.title_holder_name || null,
            plot_number: f.plot_number || null,
            plot_description: f.plot_description || null,
            address_text: f.address_text || null,
            coordinates: f.coordinates || null,
            coordinate_text: (f.coordinates && f.coordinates.raw) || null,
        });
    }
    const done = results.filter((r) => r.status === 'complete');
    const failNote = results.map((r) => r.note).filter(Boolean)[0] || null;
    return {
        status: done.length ? 'complete' : 'failed',
        fail_reason: done.length ? null : failNote,
        documents: results,
        missing_file_number: done.length ? done.every((r) => !r.title_file_no) : null,
        unreadable: done.length ? done.every((r) => r.readable === false) : null,
    };
}

function listingGeocodeQuery(row, listing) {
    const typed = String(row.location_text || '').trim();
    const typedIsUrl = isHttpUrl(typed);
    const typedLooksLikeTitle = /\b(bedroom|duplex|apartment|bungalow|terrace|penthouse|maisonette)\b/i.test(
        typed
    );
    const { inferNigerianCity } = require('./l1ReportBlocks');
    const city = row.city || inferNigerianCity((listing && (listing.address || listing.area)) || typed);
    const parts = [
        !typedIsUrl && !typedLooksLikeTitle ? typed : null,
        listing && listing.address,
        listing && listing.area,
        row.estate_name,
        city,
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

/**
 * Report engine v2.
 *
 * Every check runs in parallel behind a hard per-check timeout and records its own
 * state, so one dead provider degrades a single line instead of blanking the report.
 *
 * Structure follows consumer report craft that already works: an executive verdict
 * and recommendation first (vehicle-history reports), observation → significance →
 * recommendation per finding plus an explicit scope-and-limits section (home
 * inspection standards), and a named check list so the buyer can see exactly what
 * was and was not looked at (Nigerian land-verification competitors sell this as a
 * "20-point checklist"). Absence of a red flag is never presented as proof.
 */
async function runChecks(row) {
    const checks = {
        ran_at: new Date().toISOString(),
        engine_version: 3,
        status: {},
        geocode: null,
        street_view: null,
        catalog: null,
        listing: null,
        satellite: null,
        sentinel: null,
        footprint: null,
        places: null,
        photos: null,
        documents: null,
        dup_pins: null,
        price: null,
        map_image_url: null,
        media_count: Array.isArray(row.media_urls) ? row.media_urls.length : 0,
        document_count: Array.isArray(row.document_urls) ? row.document_urls.length : 0,
        needs_human: [],
        errors: [],
    };

    const record = (name, envelope) => {
        checks.status[name] = { state: envelope.state, ms: envelope.ms, error: envelope.error || null };
        if (envelope.state !== 'ok') checks.errors.push(`${name}:${envelope.state}`);
        return envelope.value;
    };

    // ── Stage 1: what does the seller actually claim? ────────────────────────
    const listingUrl = String(
        row.listing_url || (isHttpUrl(row.location_text) ? row.location_text : '') || ''
    ).trim();

    const [listingEnv, catalogEnv] = await Promise.all([
        runCheck('listing', () => (listingUrl ? fetchPublicListing(listingUrl) : null), { timeoutMs: 14000 }),
        runCheck('catalog', () => lookupCatalogListing(listingUrl || row.listing_url), { timeoutMs: 8000 }),
    ]);
    let listing = record('listing', listingEnv);
    checks.catalog = record('catalog', catalogEnv);
    
    // Our own catalogue outranks a scrape of our own page: we hold the real
    // transaction type, the period behind the price, and the specs.
    if (checks.catalog) {
        const cat = checks.catalog;
        const { isUsableCoordinate: usableNgCoord } = require('./pinProvenance');
        listing = listing || {};
        listing.source = 'propabridge_catalog';
        listing.propabridge_listing = true;
        if (cat.transaction_kind) listing.listing_type = cat.transaction_kind;
        if (cat.price_period) listing.price_period = cat.price_period;
        if (usableNgCoord(cat.latitude, cat.longitude)) {
            listing.lat = Number(cat.latitude);
            listing.lng = Number(cat.longitude);
            listing.pin_precision = cataloguePinPrecision(cat);
        }
        if (plausibleNaira(cat.price)) listing.price_ngn = Number(cat.price);
        if (cat.price_label) listing.price_text = cat.price_label;
        if (cat.title) listing.title = cat.title;
        if (cat.neighbourhood || cat.area) listing.area = cat.neighbourhood || cat.area;
        if (cat.address && !listing.address) listing.address = cat.address;
        if (cat.city && !listing.city) listing.city = cat.city;
        if (cat.bedrooms != null && !listing.bedrooms) listing.bedrooms = Number(cat.bedrooms) || null;
        if (cat.bathrooms != null && !listing.bathrooms) listing.bathrooms = Number(cat.bathrooms) || null;
        if (cat.property_type && !listing.property_type) listing.property_type = cat.property_type;
        if (cat.size_sqm && !listing.size_sqm) listing.size_sqm = cat.size_sqm;
        // Our own gallery first: a scrape of propabridge.com returns theme
        // chrome as often as it returns the real photos. The scraped set stays
        // on as fallback candidates, because a property_media row can point at
        // a CDN object that no longer exists and that must not blank the
        // photo check entirely.
        if (Array.isArray(cat.images) && cat.images.length) {
            const scraped = Array.isArray(listing.images) ? listing.images : [];
            listing.images = [...cat.images, ...scraped.filter((u) => !cat.images.includes(u))];
        }
    }

    // Outside adverts: fall back to reading the transaction type off the page.
    if (listing) {
        if (!listing.listing_type) {
            const inferred = transactionKind(listing);
            if (inferred) listing.listing_type = inferred;
        }
        if (listing.listing_type === 'rent' && !listing.price_period) {
            listing.price_period = pricePeriod(listing) || (checks.catalog ? 'year' : null);
        }
    }

    if (listing) {
        checks.listing = {
            source: listing.source,
            fetched: listing.fetched,
            area: listing.area,
            title: listing.title,
            price_ngn: listing.price_ngn,
            property_type: listing.property_type,
            listing_type: listing.listing_type,
            bedrooms: listing.bedrooms,
            image_count: Array.isArray(listing.images) ? listing.images.length : 0,
            payment_signals: listing.payment_signals || null,
            agent_name: listing.agent_name || null,
        };
    }

    // ── Stage 2: where is it? Everything downstream needs the pin. ───────────
    const locQuery = listingGeocodeQuery(row, listing);
    const { isUsableCoordinate } = require('./pinProvenance');
    let lat = row.lat;
    let lng = row.lng;
    let formatted = null;
    if (listing && isUsableCoordinate(listing.lat, listing.lng)) {
        lat = Number(listing.lat);
        lng = Number(listing.lng);
        formatted = (listing.address || locQuery);
    }

    const listingPin = listing && isUsableCoordinate(listing.lat, listing.lng);
    const { createGeoBudget } = require('./perOrderGeoPath');
    const geoBudget = createGeoBudget();

    let coords = null;
    if (!listingPin) {
        if (geoBudget.spend('geocode', locQuery)) {
            const geoEnv = await runCheck('geocode', () => geocode(locQuery), { timeoutMs: 12000 });
            coords = record('geocode', geoEnv);
        }
    }
    const geoHit = coords && coords.usable !== false && isUsableCoordinate(coords.lat, coords.lng);
    if (listingPin) {
        // A coordinate we already hold beats a geocode of the district name.
        // Never trade a known pin for a neighbourhood centroid.
        formatted = formatted || (coords && coords.formatted) || locQuery;
        checks.geocode = { ok: true, formatted, lat, lng, query: locQuery };
    } else if (geoHit) {
        lat = coords.lat;
        lng = coords.lng;
        formatted = coords.formatted || locQuery;
        checks.geocode = { ok: true, formatted, lat, lng, query: locQuery, types: coords.types || [] };
    } else if (coords && coords.usable === false) {
        lat = null;
        lng = null;
        formatted = null;
        checks.geocode = { ok: false, query: locQuery, formatted: coords.formatted || null };
        checks.needs_human.push('location');
    } else if (isUsableCoordinate(lat, lng)) {
        formatted = formatted || locQuery;
        checks.geocode = { ok: true, formatted, lat, lng, query: locQuery };
    } else {
        lat = null;
        lng = null;
        checks.geocode = { ok: false, query: locQuery };
        checks.needs_human.push('location');
    }

    // How tight is the pin, honestly? A district centroid must never be
    // presented with the same confidence as a coordinate taken on the plot.
    if (checks.geocode && checks.geocode.ok) {
        const { geocodePrecision } = require('./maps');
        checks.geocode.precision = listingPin
            ? (listing && listing.pin_precision) || 'block'
            : geoHit
              ? geocodePrecision(coords)
              : 'unknown';
        checks.geocode.pin_origin = listingPin
            ? checks.catalog
                ? 'propabridge_record'
                : 'advert'
            : geoHit
              ? 'geocode'
              : 'supplied';
        if (checks.catalog && checks.catalog.pin_source) {
            checks.geocode.pin_source = checks.catalog.pin_source;
        }
    }

    const havePin = isUsableCoordinate(lat, lng);
    const runPinImagery = shouldRunPinDependentImagery({
        havePin,
        pinSource: checks.geocode && checks.geocode.pin_source,
        geocodePrecision: checks.geocode && checks.geocode.precision,
    });
    const runAreaImagery = shouldRunAreaContextImagery({ havePin });

    const uploadedPhotoUrls = [];
    for (const m of Array.isArray(row.media_urls) ? row.media_urls : []) {
        const u = readableVerifyUrl(typeof m === 'string' ? m : m && m.url);
        if (u && isHttpUrl(u) && !/\.pdf(\?|$)/i.test(u)) uploadedPhotoUrls.push(u);
    }
    const listingPhotoUrls = [];
    if (listing && Array.isArray(listing.images)) {
        for (const u of listing.images) {
            if (u && isHttpUrl(u) && !listingPhotoUrls.includes(u)) listingPhotoUrls.push(u);
        }
    }
    // Listing gallery first. Never treat a previous job's WhatsApp ID / dashboard
    // screenshot as this advert's photos.
    const photoUrls = listingPhotoUrls.length ? listingPhotoUrls : uploadedPhotoUrls;
    const customerPhotoCount = uploadedPhotoUrls.length;
    const photoSource = listingPhotoUrls.length ? 'listing' : uploadedPhotoUrls.length ? 'upload' : 'none';

    const claim = {
        property_type: listing && listing.property_type,
        bedrooms: listing && listing.bedrooms,
        listing_type: listing && listing.listing_type,
        area: tidyAdvertArea((listing && listing.area) || row.estate_name || row.location_text),
    };

    // Shared search budget: a ₦50,000 job cannot spend unbounded search credits.
    const { createSearchBudget } = require('./webSearch');
    const searchBudget = createSearchBudget(6);
    if (row.contact_name) {
        const wipeSeller =
            (row.seller_details && namesEqualLoose(row.seller_details, row.contact_name)) ||
            (row.seller_name && namesEqualLoose(row.seller_name, row.contact_name));
        if (row.seller_details && namesEqualLoose(row.seller_details, row.contact_name)) {
            row.seller_details = null;
        }
        if (row.seller_name && namesEqualLoose(row.seller_name, row.contact_name)) {
            row.seller_name = null;
        }
        if (wipeSeller) {
            await pool
                .query(
                    `UPDATE verification_orders
                        SET seller_details = NULL,
                            seller_name = CASE
                                WHEN seller_name IS NOT NULL AND lower(seller_name) = lower($2) THEN NULL
                                ELSE seller_name
                            END,
                            updated_at = NOW()
                      WHERE id = $1`,
                    [row.id, row.contact_name]
                )
                .catch((e) => console.warn('[verification-orders] buyer-as-seller wipe skipped:', e.message));
        }
    }

    const areaForSearch = tidyAdvertArea(
        (listing && listing.area) || row.estate_name || (!isHttpUrl(row.location_text) ? row.location_text : null)
    );
    const cityForSearch =
        row.city || inferNigerianCity((listing && (listing.address || listing.area)) || areaForSearch);

    // ── Stage 3: every evidence check at once, each on its own leash. ────────
    const [
        streetEnv,
        mapEnv,
        satelliteEnv,
        footprintEnv,
        placesEnv,
        photosEnv,
        priceEnv,
        dupEnv,
        docsEnv,
        areaRiskEnv,
        sellerRiskEnv,
        dupListingEnv,
        publicCompsEnv,
        agencyEnv,
        samePhotosEnv,
        lensEnv,
        placesSearchEnv,
        photoProvenanceEnv,
    ] = await Promise.all([
        runCheck('street_view', () => {
            if (!havePin) return { status: 'not_run', note: 'no map pin', images: [] };
            const { captureStreetView } = require('./streetView');
            return captureStreetView(row.public_id, lat, lng, { budget: geoBudget });
        }),
        runCheck('map_image', () => (havePin ? persistStaticMapChip(row.public_id, lat, lng) : null), {
            timeoutMs: 15000,
        }),
        runCheck(
            'satellite',
            () => {
                if (!havePin) return { status: 'not_run', note: 'no map pin' };
                if (!runAreaImagery) {
                    return { status: 'not_run', note: 'gated_by_pin_tier', images: [] };
                }
                const { runSentinelAtCoords } = require('./verification');
                return runSentinelAtCoords(lat, lng, row.public_id, { timeoutMs: SATELLITE_TIMEOUT_MS - 2000 });
            },
            { timeoutMs: SATELLITE_TIMEOUT_MS }
        ),
        runCheck('footprint', () => {
            if (!havePin) return { status: 'not_run', note: 'no map pin' };
            if (!runAreaImagery) return { status: 'not_run', note: 'gated_by_pin_tier' };
            return footprintAtPin(lat, lng);
        }, {
            timeoutMs: 18000,
        }),
        runCheck(
            'places',
            () => (havePin ? nearbyContext(lat, lng, geoBudget) : { status: 'not_run', note: 'no map pin' }),
            { timeoutMs: 14000 }
        ),
        runCheck(
            'photos',
            () => {
                const { analyzeListingPhotos } = require('./photoAuthenticity');
                return analyzeListingPhotos(photoUrls, claim);
            },
            { timeoutMs: 55000 }
        ),
        runCheck(
            'price',
            async () => {
                const asking = listing && listing.price_ngn;
                const city =
                    row.city ||
                    inferNigerianCity((listing && (listing.address || listing.area)) || areaForSearch);
                if (!asking && !city) return { status: 'not_run', note: 'no price or city' };
                const client = await pool.connect();
                try {
                    const { computePriceOpinion } = require('./priceIntelligence');
                    const opinion = await computePriceOpinion(client, {
                        asking_price_ngn: asking,
                        city,
                        neighborhood: listing && listing.area,
                        property_type: (listing && listing.property_type) || 'house',
                        bedrooms: listing && listing.bedrooms,
                        listing_type: (listing && listing.listing_type) || null,
                        latitude: havePin ? lat : null,
                        longitude: havePin ? lng : null,
                    });
                    return { status: 'complete', opinion };
                } finally {
                    client.release();
                }
            },
            { timeoutMs: 12000 }
        ),
        runCheck(
            'dup_pins',
            () => (havePin ? overlappingPins(lat, lng, row.public_id) : { status: 'not_run', note: 'no map pin' }),
            { timeoutMs: 10000 }
        ),
        runCheck('documents', () => documentConsistency(row)),
        runCheck('area_risk', () => {
            const { areaRiskNews } = require('./areaIntel');
            return areaRiskNews({ area: areaForSearch, city: cityForSearch, budget: searchBudget });
        }),
        runCheck('seller_risk', () => {
            const { sellerRiskNews } = require('./areaIntel');
            return sellerRiskNews({
                seller: sellerForSearch(row, listing),
                agency: null,
                estate: row.estate_name || areaForSearch,
                city: cityForSearch,
                budget: searchBudget,
            });
        }),
        runCheck('duplicate_listing', () => {
            const { duplicateListingSearch } = require('./areaIntel');
            return duplicateListingSearch({
                listing,
                area: areaForSearch,
                city: cityForSearch,
                budget: searchBudget,
                sourceHost: listing && listing.host,
            });
        }),
        runCheck('public_comps', () => {
            if (!havePin && !listing) return { status: 'not_run', note: 'place not verified' };
            const { publicCompsSearch } = require('./areaIntel');
            return publicCompsSearch({ listing, area: areaForSearch, city: cityForSearch, budget: searchBudget });
        }),
        runCheck('agency', () => agencyCrossCheck(row), { timeoutMs: 8000 }),
        runCheck('same_photos', () => samePhotoListings(photoUrls, listing), { timeoutMs: 10000 }),
        runCheck('lens_search', () => {
            if (!photoUrls || !photoUrls[0]) return { status: 'not_run', note: 'no photo available' };
            const { lensSearch } = require('./webSearch');
            return lensSearch(photoUrls[0], { budget: searchBudget });
        }, { timeoutMs: 15000 }),
        runCheck('places_search', () => {
            const query = [row.estate_name || listing?.area, cityForSearch].filter(Boolean).join(', ');
            if (!query) return { status: 'not_run', note: 'no search query' };
            const { placesSearch } = require('./webSearch');
            return placesSearch(query, { budget: searchBudget });
        }, { timeoutMs: 15000 }),
        // Perceptual hash against our own records plus a reverse image search.
        // Runs at every precision tier: whether the pictures belong to this
        // property has nothing to do with whether we placed the pin.
        runCheck('photo_provenance', () => {
            const { analyzeAdvertPhotoProvenance } = require('./advertPhotoProvenance');
            return analyzeAdvertPhotoProvenance({
                db: pool,
                photoUrls,
                // Our own stock matching our own records is a duplicate-listing
                // note. Never stamp a pasted third-party advert as safe
                // because our catalogue is.
                ownCatalogue: Boolean(checks.catalog),
                budget: searchBudget,
                listingId: row.listing_id || row.property_id || null,
            });
        }, { timeoutMs: 25000 }),
    ]);

    const street = record('street_view', streetEnv) || { status: 'not_run', images: [] };
    checks.street_view = street;
    checks.map_image_url = record('map_image', mapEnv);
    const satellite = record('satellite', satelliteEnv) || { status: 'not_run' };
    checks.satellite = satellite;
    checks.sentinel = satellite; // legacy key for existing admin views
    const footprint = record('footprint', footprintEnv) || { status: 'not_run' };
    checks.footprint = footprint;
    const places = record('places', placesEnv) || { status: 'not_run' };
    checks.places = places;
    const photos =
        record('photos', photosEnv) ||
        {
            status: 'not_run',
            photos: [],
            note: (photosEnv && photosEnv.error) || 'image analysis did not complete',
        };
    if (photos.status === 'not_run' && photosEnv && photosEnv.error && !photos.note) {
        photos.note = photosEnv.error;
    }
    checks.photos = photos;
    checks.vision = photos; // legacy key
    checks.price = record('price', priceEnv) || { status: 'not_run' };
    const dupPins = record('dup_pins', dupEnv) || { status: 'not_run' };
    checks.dup_pins = dupPins;
    const documents = record('documents', docsEnv) || { status: 'no_documents' };
    checks.documents = documents;
    const areaRisk = record('area_risk', areaRiskEnv) || { status: 'not_run' };
    checks.area_risk = areaRisk;
    const sellerRisk = record('seller_risk', sellerRiskEnv) || { status: 'not_run' };
    checks.seller_risk = sellerRisk;
    const dupListing = record('duplicate_listing', dupListingEnv) || { status: 'not_run' };
    checks.duplicate_listing = dupListing;
    const publicComps = record('public_comps', publicCompsEnv) || { status: 'not_run' };
    checks.public_comps = publicComps;
    const agency = record('agency', agencyEnv) || { status: 'not_run' };
    checks.agency = agency;
    const samePhotos = record('same_photos', samePhotosEnv) || { status: 'not_run', count: 0, matches: [] };
    checks.same_photos = samePhotos;
    checks.photo_provenance = record('photo_provenance', photoProvenanceEnv) || {
        status: 'Could not verify',
        independent_of_pin: true,
        text: 'The advert photo check did not complete for this order.',
        rows: [],
        web_hits: [],
    };
    const lensSearch = record('lens_search', lensEnv) || { status: 'not_run' };
    checks.lens_search = lensSearch;
    const placesSearch = record('places_search', placesSearchEnv) || { status: 'not_run' };
    checks.places_search = placesSearch;
    checks.search_budget = { max: searchBudget.max, used: searchBudget.used, queries: searchBudget.queries };

    // ── Stage 3b: landmark-relative resolution and the precision tier. ──────
    //
    // Nigerian adverts say "along the American International School" rather
    // than giving a street number, and a geocode of that returns a district
    // centroid. Resolving the landmark and the relation word tells us how much
    // of the district the property could actually be in — and the tier that
    // comes out of it gates everything the report is allowed to say about
    // structures, roofs, frontage and amenity distances.
    //
    // Runs after the evidence sweep because it reads the street-view distance.
    // Never throws: a missing district, landmark, model or building store all
    // lower the tier and print a reason instead of failing the job.
    try {
        const { resolveLandmarkPin } = require('./landmark');
        const advertText = [
            row.location_text && !isHttpUrl(row.location_text) ? row.location_text : null,
            row.estate_name,
            listing && listing.address,
            listing && listing.area,
            listing && listing.title,
            listing && listing.description,
        ]
            .filter(Boolean)
            .join(', ')
            .slice(0, 4000);

        const resolved = await resolveLandmarkPin(
            {
                text: advertText,
                db: pool,
                pinSource: (checks.geocode && checks.geocode.pin_source) || (checks.catalog ? checks.catalog.pin_source : null),
                geocodePrecision: (checks.geocode && checks.geocode.precision) || null,
                streetView: street && street.status === 'ok'
                    ? { found: true, lat: lat, lng: lng, distance_m: street.distance_m }
                    : null,
            },
            { candidateLimit: 400, budget: geoBudget },
        );

        checks.landmark = {
            status: 'complete',
            district: resolved.district ? resolved.district.name : null,
            district_source: resolved.district ? resolved.district.source : null,
            anchor_name: resolved.anchor_landmark ? resolved.anchor_landmark.name : null,
            anchor_place_id: resolved.anchor_landmark ? resolved.anchor_landmark.place_id : null,
            anchor_relation: resolved.anchor_landmark ? resolved.anchor_landmark.relation : null,
            region: resolved.region,
            candidate_count: resolved.ranking ? resolved.ranking.count : null,
            decisive: resolved.ranking ? resolved.ranking.decisive : null,
            refusal_sentence: resolved.refusal_sentence || null,
            wording: resolved.wording,
            stopped_at: resolved.stopped_at,
            attributions: resolved.attributions,
            coverage_caveat: resolved.coverage_caveat,
            unresolved_landmarks: (resolved.landmarks.unresolved || []).map((l) => ({
                query: l.query,
                reason: l.reason,
            })),
        };
        checks.pin_precision_tier = resolved.tier;
        checks.location_footer = resolved.footer;
        checks.street_view_caption = resolved.street_view_caption || null;

        const persistId = (checks.catalog && checks.catalog.id) || row.property_id;
        if (persistId && resolved.tier && resolved.tier.tier) {
            const { stampPinPrecisionTier } = require('./pinProvenance');
            await stampPinPrecisionTier(pool, persistId, resolved.tier).catch(() => {});
        }

        // Only show street frames the camera was close enough to be about this
        // property. The capture layer already labels distance honestly; this
        // stops a far-away frame being presented as evidence at all.
        if (street && street.status === 'ok' && street.show_as_evidence === false) {
            street.images = [];
            street.suppressed_reason = 'pano_too_far_to_be_evidence';
        }
    } catch (e) {
        console.warn('[verification-orders] landmark resolution skipped:', e.message);
        checks.landmark = { status: 'not_run', note: e.message };
        checks.pin_precision_tier = null;
    }

    // NIPOST AVS. Off by default and it calls nothing: there is no partner
    // agreement, so there is no address-verification claim to make. Ops can
    // see the integration state; buyers see nothing until it returns data.
    try {
        const nipost = require('./nipostAvs');
        checks.nipost_avs_internal = nipost.integrationState();
        if (nipost.shouldAttempt()) {
            const result = await nipost.lookup({
                address: formatted || row.address,
                state: row.state,
                lga: row.lga,
            });
            checks.nipost_avs_internal = { ...checks.nipost_avs_internal, result };
            const note = nipost.customerFacingNote(result);
            // Null means print nothing at all, not print an empty section.
            if (note) checks.nipost_avs_note = note;
        }
    } catch (e) {
        console.warn('[verification-orders] NIPOST AVS state unavailable:', e.message);
    }

    // What the geo path actually cost this order. Ops-facing: it is how we
    // know a ₦50,000 job stayed inside its API budget.
    try {
        const { plannedSequence, configured: geoConfigured } = require('./perOrderGeoPath');
        checks.geo_api_path_internal = {
            maps_key_present: geoConfigured(),
            planned: plannedSequence(),
            spent: geoBudget.summary(),
        };
    } catch {
        /* ops metadata only */
    }

    if (row.lat !== lat || row.lng !== lng) {
        await pool
            .query(`UPDATE verification_orders SET lat = $2, lng = $3, updated_at = NOW() WHERE id = $1`, [
                row.id,
                lat,
                lng,
            ])
            .catch(() => {});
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

    return assembleReport(row, {
        checks,
        listing,
        listingUrl,
        lat,
        lng,
        formatted,
        photoUrls,
        photoSource,
        customerPhotoCount,
        street,
        satellite,
        footprint,
        places,
        photos,
        documents,
        dupPins,
        areaRisk,
        sellerRisk,
        dupListing,
        publicComps,
        agency,
        samePhotos,
        photoProvenance: checks.photo_provenance,
    });
}

/** Turn raw check output into the customer report. Pure — no I/O. */
function assembleReport(row, ctx) {
    const {
        checks,
        listing,
        listingUrl,
        lat,
        lng,
        formatted,
        photoUrls,
        photoSource = 'none',
        customerPhotoCount,
        street,
        satellite,
        footprint,
        places,
        photos,
        documents,
        dupPins,
        areaRisk = { status: 'not_run' },
        sellerRisk = { status: 'not_run' },
        dupListing = { status: 'not_run' },
        publicComps = { status: 'not_run' },
        agency = { status: 'not_run' },
        samePhotos = { status: 'not_run', count: 0, matches: [] },
        photoProvenance = { status: 'Could not verify', independent_of_pin: true, text: null, rows: [], web_hits: [] },
    } = ctx;

    // One gate for every location-dependent claim in this report. The tier
    // says how tight the pin is; this asks whether a given sentence is
    // entitled to exist at that tier. With no tier resolved we fall back to
    // the old behaviour rather than silently blanking a working report.
    const precisionTier = checks.pin_precision_tier || null;
    const { mayClaim: tierMayClaim, claimGrain, streetViewCaption: captionStreetView } = require('./landmark/pinPrecisionTier');
    const tierAllows = (claimKey) => (precisionTier ? tierMayClaim(precisionTier, claimKey) : true);
    const grain = precisionTier ? claimGrain(precisionTier) : 'plot';

    const locationOk = Boolean(checks.geocode && checks.geocode.ok);
    const claimedArea = tidyAdvertArea(
        (listing && (listing.area || listing.address)) ||
            row.estate_name ||
            (!isHttpUrl(row.location_text) ? row.location_text : null)
    );
    const claimedCity =
        row.city || inferNigerianCity(claimedArea || (listing && (listing.address || listing.area)));
    const isLandClaim = /land|plot/i.test(String((listing && listing.property_type) || ''));
    const areaOrigin =
        (checks.landmark && (checks.landmark.anchor_name || checks.landmark.district)) ||
        claimedArea ||
        claimedCity ||
        'this area';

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
    const rawPinArea = locationOk && claimedCity ? nearestAreaToPin(claimedCity, lat, lng) : null;
    const pinArea = rawPinArea ? { ...rawPinArea, label: prettyArea(rawPinArea.label) } : null;

    // ── Q1 · Does this place exist where the seller says? ────────────────────
    const q1 = {};
    if (!locationOk) {
        q1.status = 'Could not verify';
        q1.finding = 'The location provided is too vague to resolve to a verified map pin.';
        q1.recommendation =
            'Request the precise estate name, street, and a nearby landmark from the seller to lock the location.';
    } else if (cityBlock) {
        q1.status = 'Could not verify';
        q1.finding = sanitizeCustomerText(cityBlock.message);
        q1.recommendation = 'Ask the seller to confirm the town in writing before any payment.';
    } else if (pinArea && pinArea.distance_m < 2500 && claimedArea && new RegExp(pinArea.label, 'i').test(claimedArea)) {
        q1.status = 'Verified';
        q1.finding = `The address resolves to ${pinArea.label}${claimedCity ? `, ${claimedCity}` : ''}, matching the advert.`;
        q1.recommendation = null;
    } else if (areaFlag) {
        q1.status = 'Evidence found';
        q1.finding = `The pin sits closer to ${pinArea ? pinArea.label : 'a different district'} than to the advertised area. Same city, different neighbourhood.`;
        q1.recommendation = 'Ask the seller for the exact plot number and cadastral zone.';
    } else {
        q1.status = 'Verified';
        q1.finding = formatted
            ? `The address resolves to ${formatted.replace(/, Nigeria$/i, '')}.`
            : 'The address resolves inside Nigeria.';
        q1.recommendation = null;
    }
    // The landmark resolver already states tightness in metres when it runs.
    // Only fall back to a geocode-derived note when it did not, so the report
    // never carries two different answers to "how tight is this pin".
    const pinPrecision = precisionTier ? null : (checks.geocode && checks.geocode.precision) || null;
    const areaOnlyPin =
        (listing && listing.pin_precision === 'area') ||
        (listing &&
            listing.area &&
            !/\b(plot|street|road|crescent)\b/i.test(String(listing.address || '')));
    const precisionNote = precisionTier
        ? null
        : PIN_PRECISION_NOTE[pinPrecision] || (areaOnlyPin ? PIN_PRECISION_NOTE.district : null);
    if (locationOk && q1.status === 'Verified' && precisionNote) {
        q1.finding += ` ${precisionNote}`;
    }
    if (locationOk && street.status === 'ok') {
        q1.finding += ` ${streetViewTextFor(street)}`;
    } else if (locationOk && street.status === 'no_coverage') {
        q1.finding += ' No street imagery exists at this location, so we could not put a camera on the road.';
    }

    // ── Q2 · Does the physical reality match the claim and photos? ───────────
    const { photoText } = require('./photoAuthenticity');
    const q2 = {};
    const photoLine = photoText(photos, (photoUrls && photoUrls.length) || customerPhotoCount, {
        source: photoSource,
    });
    if (photos.status === 'no_photos' || photos.not_property_media) {
        q2.status = 'Could not verify';
        q2.finding = photoLine;
        q2.recommendation =
            photoSource === 'upload'
                ? 'Upload property photos (gate, building exterior, and street) to unlock this section.'
                : 'Upload photos of the gate, the building, and the street on this report to unlock this analysis module.';
    } else if (photos.contradicts_claim) {
        q2.status = 'Evidence found';
        q2.finding = photoLine;
        q2.recommendation = 'Ask the seller to explain the difference, and do not pay on the strength of these photos.';
    } else if (photos.suspect) {
        q2.status = 'Evidence found';
        q2.finding = photoLine;
        q2.recommendation = 'Ask for fresh photos taken today with the gate and house number visible.';
    } else if (photos.status === 'complete') {
        q2.status = 'Verified';
        q2.finding = photoLine;
        q2.recommendation = null;
    } else {
        q2.status = 'Could not verify';
        q2.finding = photoLine;
        q2.recommendation = 'Please upload property photos for analysis.';
    }
    if (street.status === 'ok' && street.images.length) {
        q2.finding += ' Street-level imagery attached below.';
    }

    // ── Q3 · Is development consistent with the claim? ───────────────────────
    const analysis = (satellite && satellite.analysis) || null;
    const builtPresent = analysis ? analysis.structure_present : null;
    const osmBuildings = footprint.status === 'complete' ? footprint.building_count : null;
    const q3 = {};
    if (!locationOk) {
        q3.status = 'Could not verify';
        q3.finding = 'We could not place this on a map, so we did not read satellite imagery for that estate.';
        q3.recommendation =
            'Send the estate name, the street, and a nearby landmark, or drop a pin — upload on this report or send it on WhatsApp.';
    } else if (tierAllows('satellite_structure_description')) {
        if (satellite.status === 'complete' && analysis) {
        if (builtPresent === true && osmBuildings === 0) {
            // A coverage hole in OpenStreetMap is not a finding against the seller.
            q3.status = 'Verified';
            q3.finding =
                'Satellite imagery shows a built structure at this pin. Mapping data has no outline here, which is a coverage gap rather than a problem with the advert.';
            q3.recommendation = null;
        } else if (builtPresent === true) {
            q3.status = 'Verified';
            q3.finding = 'Satellite imagery shows a built structure at this pin.';
            q3.recommendation = null;
        } else if (builtPresent === false && !isLandClaim && listing && listing.property_type) {
            q3.status = 'Evidence found';
            q3.finding = `Satellite imagery does not show a completed building at this pin, but the advert describes a ${listing.property_type}.`;
            q3.recommendation = 'Do not pay until someone you trust stands on the plot and confirms what is built.';
        } else if (builtPresent === false) {
            q3.status = 'Verified';
            q3.finding = 'Satellite imagery shows open or lightly built land at this pin, consistent with a land listing.';
            q3.recommendation = null;
        } else {
            q3.status = 'Evidence found';
            q3.finding = 'Satellite imagery was read at this pin but the built signal is not clear enough to call.';
            q3.recommendation = 'A short on-site visit would settle this.';
        }
        if (analysis.change_detected) {
            q3.finding += ' The site has visibly changed over the comparison period — see the before and after images.';
        }
        } else if (satellite.status === 'no_coverage') {
            q3.status = 'Could not verify';
            q3.finding = 'Cloud cover meant there were no clear satellite scenes for this pin.';
            q3.recommendation = 'We can retry in the next clear-sky window.';
        } else {
            q3.status = 'Could not verify';
            q3.finding = 'Satellite change analysis did not complete for this pin.';
            q3.recommendation = null;
        }
        if (locationOk && tierAllows('footprint_area') && osmBuildings != null && osmBuildings > 0) {
            q3.finding += ` Mapping data records ${osmBuildings} building outline${osmBuildings === 1 ? '' : 's'} within 90m.`;
        }
    } else if (tierAllows('area_satellite_context')) {
        q3.status = 'Verified';
        q3.recommendation = null;
        if (satellite.status === 'complete') {
            q3.finding = `Satellite scenes below are of the ${areaOrigin} area, not this plot. We are not describing a structure at this listing’s pin.`;
            if (analysis && analysis.change_detected) {
                q3.finding += ' The area has visibly changed over the comparison period.';
            }
        } else if (satellite.status === 'no_coverage') {
            q3.finding = `No clear satellite scenes for the ${areaOrigin} area in this pass.`;
        } else {
            q3.finding = `We did not get a usable satellite scene for the ${areaOrigin} area.`;
        }
        if (osmBuildings != null && osmBuildings > 0) {
            q3.finding += ` Open mapping shows buildings in ${areaOrigin}; we cannot say which is this advert.`;
        } else if (footprint.status === 'complete') {
            q3.finding += ` Independent building-outline coverage for ${areaOrigin} is empty in our store, so we are not counting roofs.`;
        }
    } else {
        q3.status = 'Could not verify';
        q3.finding =
            'The pin is not tight enough to describe a structure at this coordinate. Satellite scenes of the district are not evidence about this property.';
        q3.recommendation = null;
    }

    // ── Q4 · Access and surroundings ────────────────────────────────────────
    const q4 = {};
    const amenityPolicy = precisionTier
        ? require('./landmark/pinPrecisionTier').amenityDistancePolicy(precisionTier, areaOrigin)
        : { mode: 'from_pin', note: null };
    const formatQ4Amenity = (p) => {
        const dist =
            grain === 'plot' && p.distance_m != null && Number(p.distance_m) < AT_PIN_DISTANCE_M
                ? `within ${AT_PIN_DISTANCE_M}m of the pin — not confirmed at the property`
                : `${p.distance_m}m from the ${areaOrigin} centroid`;
        return `${p.name} (${dist})`;
    };
    if (!locationOk) {
        q4.status = 'Could not verify';
        q4.finding = 'We could not place this on a map, so we did not check nearby amenities.';
        q4.recommendation = null;
    } else if (places.status === 'complete' && places.places.length) {
        const near = places.places
            .filter((p) => p && p.name)
            .filter((p) => !(p.bucket === 'hospital' && !isPlausibleHospitalName(p.name)))
            .slice(0, 3)
            .map(formatQ4Amenity);
        const nearTotal = places.count != null ? Number(places.count) : places.places.length;
        q4.status = 'Verified';
        q4.finding = near.length
            ? grain === 'plot'
                ? `The pin sits in a built-up, serviced area. Three nearest of ${nearTotal} recorded landmark${nearTotal === 1 ? '' : 's'}: ${near.join(', ')}.`
                : `From ${areaOrigin}, three nearest of ${nearTotal} recorded landmark${nearTotal === 1 ? '' : 's'}: ${near.join(', ')}. These are not distances from this property’s gate.`
            : grain === 'plot'
              ? 'The pin sits in a built-up area, but nearby landmark labels were unconfirmed.'
              : `${areaOrigin} is a named place; nearby landmark labels were unconfirmed.`;
        q4.recommendation = null;
        if (amenityPolicy.note && grain !== 'plot') q4.finding += ` ${amenityPolicy.note}`;
    } else if (places.status === 'complete') {
        q4.status = 'Evidence found';
        q4.finding =
            grain === 'plot'
                ? 'No mapped landmarks, businesses, or services were found within 1.5km of the pin. This looks like an undeveloped or outlying location.'
                : `No mapped landmarks, businesses, or services were found within 1.5km of the ${areaOrigin} centroid. That describes the neighbourhood pin, not a plot.`;
        q4.recommendation = 'Confirm road access, power, and water before you commit.';
    } else {
        q4.status = 'Could not verify';
        q4.finding = 'Surroundings data did not load for this pin.';
        q4.recommendation = null;
    }
    if (street.status === 'ok' && street.distance_m != null) {
        q4.finding +=
            grain !== 'plot'
                ? ` Neighbourhood street imagery is about ${street.distance_m}m from the ${areaOrigin} pin — not a camera at this property.`
                : street.distance_m > 200
                  ? ` The nearest road with street imagery is about ${street.distance_m}m away, so road access to the plot itself is unconfirmed.`
                  : ' A public road runs within sight of the pin.';
    } else if (street.status === 'no_coverage') {
        q4.finding +=
            grain !== 'plot'
                ? ` No street-level imagery at the ${areaOrigin} pin.`
                : ' No street-level imagery at this pin, which can be a sign of limited access.';
    }

    // ── Q5 · What still needs a lawyer ──────────────────────────────────────
    const {
        LAWYER_SEARCHES,
        NO_DOCS_ASK,
        buildDocumentTable,
        buildSurveyVsPin,
        buildPaymentHygiene,
        buildCompetingClaim,
        buildLawyerPack,
    } = require('./l1ReportBlocks');

    const documentTable = buildDocumentTable({
        documents,
        row,
        listing,
        sellerName: sellerForSearch(row, listing),
    });
    const surveyVsPin = buildSurveyVsPin({ documents, lat, lng });
    // Our own stock: similar area adverts and earlier jobs at the same pin are
    // market context. Reused photos under another agent and seller petitions
    // still count, here as anywhere else.
    const ownCatalogue = Boolean(checks.catalog);
    const competingClaim = buildCompetingClaim({ dupListing, dupPins, samePhotos, sellerRisk, ownCatalogue });
    const paymentHygiene = buildPaymentHygiene({
        row,
        listing,
        sellerName: sellerForSearch(row, listing),
    });

    const q5 = {
        status: 'Requires legal/title confirmation',
        finding: documentTable.holder_mismatch
            ? documentTable.text
            : `${documentTable.text} Title and ownership sit outside this check.`,
        recommendation:
            'A lawyer is required to confirm title.',
    };

    // ── Extra sections. Each shows one line if it has nothing to add. ────────
    const terrain = (analysis && analysis.terrain) || null;
    const sections = [];

    sections.push(competingClaim);

    // Where the advert data came from. A Propabridge listing is read straight
    // out of our own record, so the price, transaction type and specs are not
    // guesses — but that is provenance, not a title check.
    const sourceSection = buildSourceSection({ catalog: checks.catalog, listing, listingUrl: row.listing_url });
    if (sourceSection) sections.push(sourceSection);

    // Price against the area. We are not a valuer — this is a market signal.
    const priceSection = buildPriceSection({
        asking: listing && listing.price_ngn,
        internal: checks.price,
        publicComps,
        area: claimedArea,
        listingType: listing && listing.listing_type,
        pricePeriod: listing && listing.price_period,
    });
    if (priceSection) sections.push(priceSection);

    // Environment: terrain proxies plus what has actually been reported locally.
    const envSection = buildEnvironmentSection({
        terrain,
        areaRisk,
        isLandClaim,
        grain,
        areaName: areaOrigin,
    });
    sections.push(envSection);

    // Infrastructure: observed amenities plus honest area context.
    const { discoForLocation } = require('./areaIntel');
    const infraSection = buildInfrastructureSection({
        places,
        street,
        terrain,
        disco: discoForLocation({ city: claimedCity, area: claimedArea, address: formatted }),
        footprint,
        tier: checks.pin_precision_tier || null,
        anchorLandmark: areaOrigin,
        grain,
    });
    sections.push(infraSection);

    // Seller, agency — duplicate-advert / pin collision now live in competing_claim.
    const securitySection = buildSecuritySection({
        sellerRisk,
        agency,
        dupListing: null,
        dupPins: null,
        row,
        listing,
    });
    sections.push(securitySection);

    sections.push(paymentHygiene);
    if (surveyVsPin.checklist_state !== 'not_run' || documents.status === 'complete') {
        sections.push({
            key: surveyVsPin.key,
            label: surveyVsPin.label,
            status: surveyVsPin.status,
            text: surveyVsPin.text,
            sources: [],
        });
    }

    // ── Named check list — explicit scope, pass / attention / not run ────────
    const stateOf = (s) => (s === 'Verified' ? 'pass' : s === 'Could not verify' ? 'not_run' : 'attention');
    const checklist = [
        { key: 'geocode', label: 'Address resolves to a real location', state: locationOk ? 'pass' : 'not_run' },
        { key: 'pin_area', label: 'Pin matches the advertised neighbourhood', state: cityBlock || areaFlag ? 'attention' : locationOk ? 'pass' : 'not_run' },
        { key: 'map', label: 'Map and aerial view of the pin', state: checks.map_image_url ? 'pass' : 'not_run' },
        {
            key: 'street',
            label: 'Street-level imagery at or near the pin',
            state: street.status === 'ok' ? 'pass' : 'not_run',
            note: street.status === 'no_coverage' ? 'No street imagery at this location' : null,
        },
        {
            key: 'satellite',
            label: 'Satellite imagery, before and after',
            state: satellite.status === 'complete' ? 'pass' : 'not_run',
            note: satellite.status === 'no_coverage' ? 'No cloud-free scenes' : null,
        },
        { key: 'footprint', label: 'Independent building-outline data', state: footprint.status === 'complete' ? 'pass' : 'not_run' },
        {
            key: 'photos',
            label: 'Advert photo authenticity',
            state:
                photos.status === 'complete'
                    ? photos.suspect || photos.contradicts_claim
                        ? 'attention'
                        : 'pass'
                    : photos.status === 'no_photos'
                      ? 'not_run'
                      : 'attention',
            note:
                photos.status === 'no_photos'
                    ? 'No photos available to check'
                    : photos.status !== 'complete'
                      ? 'Photo analysis did not complete'
                      : null,
        },
        {
            // Deliberately listed regardless of precision tier. A stolen photo
            // set is worth knowing about even when we could not place the pin.
            key: 'photo_provenance',
            label: 'Do these photos appear anywhere else?',
            state:
                photoProvenance.status === 'Evidence found'
                    ? 'attention'
                    : photoProvenance.status === 'Verified'
                      ? 'pass'
                      : 'not_run',
            note: photoProvenance.status === 'Could not verify' ? 'Photo comparison did not complete' : null,
        },
        { key: 'surroundings', label: 'Access and surroundings', state: places.status === 'complete' ? (places.places.length ? 'pass' : 'attention') : 'not_run' },
        { key: 'price', label: 'Asking price against area comparables', state: sectionState(sections, 'price') },
        { key: 'environment', label: 'Flood, erosion and demolition exposure', state: sectionState(sections, 'environment') },
        { key: 'infrastructure', label: 'Roads, amenities and utility context', state: sectionState(sections, 'infrastructure') },
        { key: 'seller_search', label: 'Seller and developer public-record search', state: sectionState(sections, 'security') },
        {
            key: 'agency',
            label: 'Agent against our verified network',
            state: agency.status === 'complete' ? (agency.in_network ? 'pass' : 'attention') : 'not_run',
        },
        {
            key: 'competing_claim',
            label: 'Competing claim / double-sale (adverts, pins, reused photos)',
            state: competingClaim.status === 'Evidence found' ? 'attention' : competingClaim.status === 'Verified' ? 'pass' : 'not_run',
        },
        {
            key: 'duplicate_listing',
            label: 'Other public adverts of similar beds/type/area',
            state: dupListing.status === 'complete' ? 'pass' : 'not_run',
            note:
                dupListing.status === 'complete' && dupListing.count > 0
                    ? 'Similar adverts are not proof of the same plot'
                    : null,
        },
        { key: 'duplicate_pin', label: 'Other checks recorded at this same spot', state: dupPins.status === 'complete' ? (dupPins.count > 0 ? 'attention' : 'pass') : 'not_run' },
        {
            key: 'same_photos',
            label: 'Same photos under another agent or price',
            state: samePhotos.status === 'complete' ? (samePhotos.count > 0 ? 'attention' : 'pass') : 'not_run',
        },
        {
            key: 'payment_hygiene',
            label: 'Seller and payment hygiene',
            state: sectionState(sections, 'payment_hygiene'),
        },
        {
            key: 'documents',
            label: 'Document text consistency',
            state:
                documents.status === 'no_documents'
                    ? 'not_run'
                    : documentTable.status === 'Verified'
                      ? 'pass'
                      : 'attention',
            note:
                documents.status === 'no_documents'
                    ? 'No documents uploaded'
                    : documents.fail_reason
                      ? 'Document text could not be read'
                      : documentTable.missing_file_number
                        ? 'File number missing'
                        : null,
        },
        {
            key: 'survey_chart',
            label: 'Survey coordinates vs map pin',
            state: surveyVsPin.checklist_state,
            note: surveyVsPin.checklist_note,
        },
        { key: 'title_search', label: 'Land-registry title search', state: 'not_run', note: 'Requires a lawyer — outside this report' },
        { key: 'court_search', label: 'Court and encumbrance search', state: 'not_run', note: 'Requires a lawyer — outside this report' },
        { key: 'site_visit', label: 'L2 On-site visit', state: 'not_run', note: 'Custom quote — live photos, boundary walk, access check' },
    ];

    // ── Scope and limits — what this report does not establish ───────────────
    const limits = [
        'This report is L1 Remote: an independent check of the advert. It is not a legal opinion and not title insurance.',
        'Title and ownership sit outside this check. Instruct a Nigerian property lawyer to run a land-registry search and a court search in your own name.',
        'What we can see of location and condition is not conclusive as to boundaries, plot extent, or who owns the land.',
        'Flood and terrain figures are proxies from open elevation and satellite water data. They are not a flood-zone determination and no such determination is available to us.',
        'Price figures are a market signal from listing prices. They are not a valuation; a formal valuation must be signed by a registered estate surveyor and valuer.',
        'Search results are what third parties have published. We report the source and the date; we do not vouch for it.',
        'A check that found nothing is not proof that nothing exists. It means nothing was visible in the sources we could reach.',
        'L2 On-site is a field visit. It can reduce uncertainty about what stands at the pin. It is still not title insurance. Title still needs a lawyer.',
        'Nothing here replaces a lawyer, a registered surveyor, or a physical inspection, and nothing here is a financial guarantee.',
    ];

    const answers = [
        { key: 'exists', question: 'Does this place exist where the seller says?', ...q1 },
        { key: 'matches', question: 'Does the physical reality match the claim and photos?', ...q2 },
        { key: 'development', question: 'Is development consistent with the claim?', ...q3 },
        { key: 'surroundings', question: 'Are there access or surroundings concerns?', ...q4 },
        { key: 'legal', question: 'What still needs a lawyer or formal title confirmation?', ...q5 },
    ].map((a) => ({
        ...a,
        finding: sanitizeCustomerText(a.finding),
        recommendation: a.recommendation ? sanitizeCustomerText(a.recommendation) : null,
    }));

    // ── Verdict + the one line the buyer actually acts on ────────────────────
    const photosJunk =
        photoSource === 'listing' &&
        Boolean(photos.suspect || photos.contradicts_claim) &&
        !photos.not_property_media;
    const vacantVsHouse =
        grain === 'plot' &&
        satellite.status === 'complete' &&
        analysis &&
        analysis.structure_present === false &&
        !isLandClaim &&
        listing &&
        listing.property_type;
    // A price far under the band only counts when the band was built from
    // comparables of the same transaction type and period. Comparing a yearly
    // rent against sale adverts once produced a "95% below market" scam warning
    // on our own listing, so the unit has to line up before this can bite.
    const priceSec = sections.find((s) => s.key === 'price');
    const priceTypeMatched = Boolean(priceSec && priceSec.viz && priceSec.viz.type_match);
    const priceFarUnder =
        priceTypeMatched && /below the middle of the/.test((priceSec && priceSec.text) || '');
    // Price is a market signal, never physical evidence. On its own it escalates
    // to Caution; High risk needs a second, non-price finding.
    const nonPriceAttention =
        answers.filter((a) => a.status === 'Evidence found').length +
        sections.filter((s) => s.status === 'Evidence found' && s.key !== 'price').length;
    const hardEvidence = Boolean(cityBlock) || Boolean(vacantVsHouse) || (!locationOk && !listing);
    // Own stock: High risk is reserved for a physical contradiction. A mixed
    // rent/sale band must never brand a Propabridge listing as a scam.
    const highRisk = ownCatalogue
        ? hardEvidence
        : hardEvidence || (priceFarUnder && nonPriceAttention > 0);
    const sectionAttention = sections.filter((s) => s.status === 'Evidence found').length;
    const attention = answers.filter((a) => a.status === 'Evidence found').length + sectionAttention;
    const unverified = answers.filter((a) => a.status === 'Could not verify').length;

    // Being our own listing is provenance, not a title search. It still never
    // overwrites a real physical finding.
    let verdict;
    if (highRisk) verdict = 'High risk';
    else if (ownCatalogue && !hardEvidence) verdict = 'Clear';
    else if (attention > 0 || unverified > 1) verdict = 'Caution';
    else if (unverified === 1) verdict = 'Caution';
    else verdict = 'Clear';

    const catalogueCopy = ownCatalogue && verdict === 'Clear' ? catalogueSafeCopy({
        sections: sourceSection ? [sourceSection] : [],
    }) : null;
    const recommendation =
        verdict === 'High risk'
            ? 'Critical discrepancies detected between the seller’s claims and the physical/digital reality. A formal legal review is required before proceeding.'
            : catalogueCopy
              ? catalogueCopy.recommendation
              : verdict === 'Caution'
                ? 'Open questions detected. Resolve with the seller or request an L2 On-site inspection before paying.'
                : 'Physical and digital records align with the advert. Proceed with standard legal title verification before closing.';

    // Executive summary: the two or three lines a buyer forwards to family.
    const headlineItems = [
        ...answers.filter((a) => a.status === 'Evidence found').map((a) => a.finding),
        ...sections.filter((s) => s.status === 'Evidence found').map((s) => firstSentence(s.text)),
    ].slice(0, 3);
    if (!headlineItems.length) {
        headlineItems.push(answers[0].finding);
    }

    // ── Evidence, with images attached ───────────────────────────────────────
    const chips = (analysis && analysis.chip_urls) || {};
    const evidence = [];
    if (checks.map_image_url) {
        evidence.push({
            kind: 'map',
            label: 'Location',
            status: 'ok',
            text: formatted || 'Map pin for the address supplied.',
            images: [{ url: checks.map_image_url, label: 'Map and aerial view of the pin' }],
        });
    }
    if (street.status === 'ok' && street.images.length && street.show_as_evidence !== false) {
        const svCap = captionStreetView(street.distance_m, precisionTier, areaOrigin);
        const canFace = svCap.caption === 'Facing the property';
        evidence.push({
            kind: 'street',
            label: grain === 'plot' ? 'Street level' : 'Neighbourhood street imagery',
            status: 'ok',
            text: canFace
                ? streetViewTextFor(street)
                : svCap.caption || streetViewTextFor(street),
            images: street.images.map((im) => ({
                url: im.url,
                label: canFace ? im.label : svCap.caption || im.label,
            })),
        });
    } else {
        evidence.push({
            kind: 'street',
            label: 'Street level',
            status: 'not_run',
            text:
                street.status === 'no_coverage'
                    ? 'No street imagery at this location.'
                    : 'Street imagery was not available for this check.',
            images: [],
        });
    }
    // Satellite structure description is a claim about a specific building. At
    // block tier and below the pin is not that building, so the imagery would
    // be describing whatever happens to sit under a district centroid.
    if ((chips.t0 || chips.t1) && (tierAllows('satellite_structure_description') || tierAllows('area_satellite_context'))) {
        const timeline = [];
        if (chips.t0) timeline.push({ url: chips.t0, label: labelForChip(analysis, 't0') });
        if (chips.t1) timeline.push({ url: chips.t1, label: labelForChip(analysis, 't1') });
        const areaSat = !tierAllows('satellite_structure_description');
        evidence.push({
            kind: 'satellite',
            label: 'Change over time',
            status: 'ok',
            text: sanitizeCustomerText(
                areaSat
                    ? `Area context for ${areaOrigin} — not this plot. We cannot say which building is this advert.`
                    : satelliteText(satellite, isLandClaim)
            ),
            images: timeline,
        });
    } else if (chips.t0 || chips.t1) {
        evidence.push({
            kind: 'satellite',
            label: 'Change over time',
            status: 'withheld',
            text: `We did not place this property precisely enough to describe what is standing on it. ${(checks.landmark && checks.landmark.wording) || ''}`.trim(),
            images: [],
        });
    }
    if (photoProvenance && photoProvenance.text) {
        evidence.push({
            kind: 'photo_provenance',
            label: photoProvenance.label || 'Do these photos appear anywhere else?',
            status: photoProvenance.status === 'Could not verify' ? 'not_run' : 'ok',
            text: sanitizeCustomerText(photoProvenance.text),
            images: [],
            sources: photoProvenance.sources || [],
        });
    }
    if (photos.status === 'complete' && photos.photos.length && !photos.not_property_media) {
        const photoNoun = photoSource === 'listing' ? 'Listing photos' : photoSource === 'upload' ? 'Photos you sent' : 'Advert photos';
        evidence.push({
            kind: 'photos',
            label: photoNoun,
            status: photos.suspect || photos.contradicts_claim ? 'caution' : 'ok',
            text: sanitizeCustomerText(
                photoText(photos, (photoUrls && photoUrls.length) || customerPhotoCount, { source: photoSource })
            ),
            images: photos.photos
                .filter((p) => p.status === 'complete')
                .map((p) => ({
                    url: p.url,
                    label: require('./photoAuthenticity').photoCaption(p),
                })),
        });
    }

    // ── What we still need from the customer ────────────────────────────────
    const requests = [];
    if (photos.status === 'no_photos') {
        requests.push('Photos of the gate, the building, and the street — upload them on this report or send them on WhatsApp.');
    }
    if (checks.document_count === 0) {
        requests.push(NO_DOCS_ASK);
    }
    if (!locationOk) {
        requests.push('A dropped pin, or the estate name plus street and a nearby landmark — upload on this report or send on WhatsApp.');
    }

    const identity = {
        title: (listing && listing.title) || (listing && listing.claimed) || null,
        claimed: (listing && listing.claimed) || claimedArea || row.location_text || null,
        area: claimedArea || null,
        city: claimedCity || null,
        source: checks.catalog
            ? 'Propabridge'
            : (listing && listing.source) || (listingUrl ? 'Listing URL' : 'Supplied by buyer'),
        source_url: listingUrl || null,
        listing_type: (listing && listing.listing_type) || null,
        bedrooms: listing && listing.bedrooms,
        bathrooms: listing && listing.bathrooms,
        property_type: listing && listing.property_type,
        price_ngn: listing && listing.price_ngn,
        price_label: askingLabel(listing),
        price_period: (listing && listing.price_period) || null,
        formatted_address: formatted,
        pin_precision: pinPrecision,
        pin_precision_note: precisionNote,
        // How tight the pin is, as distinct from where it came from. This is
        // what the report copy is gated on.
        pin_precision_tier: checks.pin_precision_tier ? checks.pin_precision_tier.tier : null,
        pin_precision_tier_label: checks.pin_precision_tier ? checks.pin_precision_tier.label : null,
        pin_precision_accuracy: checks.pin_precision_tier ? checks.pin_precision_tier.accuracy : null,
        location_wording: (checks.landmark && checks.landmark.wording) || null,
        location_anchor: (checks.landmark && checks.landmark.anchor_name) || null,
        location_anchor_relation: (checks.landmark && checks.landmark.anchor_relation) || null,
        location_candidate_count: (checks.landmark && checks.landmark.candidate_count) ?? null,
        location_candidate_note: (checks.landmark && checks.landmark.refusal_sentence) || null,
        // Printed at every tier, without exception.
        location_footer: checks.location_footer || null,
        data_attributions: (checks.landmark && checks.landmark.attributions) || [],
        seller: sellerForSearch(row, listing),
    };

    // Legacy shape so older report readers and the WhatsApp text keep working.
    const findings = answers.map((a) =>
        finding(a.key, legacyLabel(a.key), legacyStatus(a.status), a.finding)
    );

    const priceLine = priceSentence(checks.price);
    const gaps = [
        'Title and Certificate of Occupancy are not part of this remote check. Instruct a lawyer before you pay.',
    ];

    const needsHuman =
        !locationOk || Boolean(cityBlock) || photosJunk || Boolean(vacantVsHouse) || dupPins.count > 0;

    const streetSatConflict =
        (street && street.status === 'no_coverage' && satellite && satellite.status === 'complete') ||
        Boolean(vacantVsHouse) ||
        Boolean(photosJunk);
    const docsConflict = Boolean(
        documents && (documents.missing_file_number || documents.unreadable || documentTable.holder_mismatch)
    );
    const recommendL2 =
        verdict === 'Caution' || verdict === 'High risk' || streetSatConflict || docsConflict;

    const lawyerPack = buildLawyerPack({ recommendL2 });

    const l2 = recommendL2
        ? {
              recommended: true,
              label: 'L2 On-site recommended',
              reason:
                  verdict === 'High risk'
                      ? 'A person standing at the pin is required.'
                  : streetSatConflict
                    ? photoSource === 'listing' && photosJunk
                      ? 'Listing photos do not agree with the pin. A field visit would settle what actually stands there.'
                      : 'What we can see from here does not agree. A field visit would settle what actually stands at the pin.'
                        : 'This L1 Remote check left open questions. A field visit would add evidence we cannot collect from here.',
              adds: [
                  'Live photos taken at the pin, GPS-stamped, not recycled from the advert.',
                  'A walk of the visible boundary and the road that actually reaches the plot.',
                  'A neighbour and access check — who is on site, and how you get in.',
              ],
              quote:
                  'Ask for a quote here or on WhatsApp. L2 On-site is a field visit, not a second public price. It reduces physical uncertainty. Title still needs a lawyer.',
          }
        : {
              recommended: false,
              label: 'L2 On-site',
              reason: null,
              adds: [],
              quote: null,
          };

    const report = {
        job_id: row.public_id,
        verdict,
        headline: verdict,
        recommendation,
        delivery_tier: 'L1',
        delivery_label: 'L1 Remote',
        recommended_tier: recommendL2 ? 'L2' : null,
        next_step: recommendL2 ? 'l2' : null,
        scope: DEFAULT_SCOPE,
        l2,
        issued_at: new Date().toISOString(),
        turnaround: 'L1 Remote checks run immediately. An L2 On-site visit is a custom quote. Anything needing a person is back within 48 hours.',
        identity,
        summary: headlineItems.map((t) => sanitizeCustomerText(t)).join(' '),
        answers,
        sections: sections.map((s) => ({ ...s, text: sanitizeCustomerText(s.text) })),
        findings,
        evidence,
        checklist,
        limits,
        legal_next: LAWYER_SEARCHES,
        lawyer_pack: lawyerPack,
        document_table: documentTable,
        competing_claim: competingClaim,
        survey_vs_pin: surveyVsPin,
        payment_hygiene: paymentHygiene,
        price_note: priceLine,
        duplicate_pin_note:
            dupPins.status === 'complete' && dupPins.count > 0
                ? `We have already run a check on ${dupPins.count} other job${dupPins.count === 1 ? '' : 's'} at this same spot. That is not evidence of a double sale, but it is a reason to have your lawyer search the title carefully.`
                : null,
        requests,
        gaps,
        disclaimer: DEFAULT_SCOPE.what_this_is,
        payment: paymentBlock(row),
        map_image_url: checks.map_image_url || null,
        photo_urls: photoUrls.slice(0, 4),
        generated_at: new Date().toISOString(),
        evidence_statuses_allowed: EVIDENCE_STATUSES,
    };

    return { checks, report, needsHuman, lat, lng, recommendL2 };
}

function naira(n) {
    if (n == null || !Number.isFinite(Number(n))) return null;
    const v = Number(n);
    if (v >= 1e9) return `₦${(v / 1e9).toFixed(v >= 1e10 ? 0 : 1)}bn`;
    if (v >= 1e6) return `₦${(v / 1e6).toFixed(v >= 1e8 ? 0 : 1)}m`;
    if (v >= 1e3) return `₦${Math.round(v / 1e3)}k`;
    return `₦${v.toLocaleString('en-NG')}`;
}

/** Asking/comp prices below a cheap annual rent are almost always parse errors (₦3 from "3 bedroom"). */
const MIN_PLAUSIBLE_NGN = 50_000;
const MAX_PLAUSIBLE_NGN = 50_000_000_000;

function plausibleNaira(n) {
    const v = Number(n);
    return Number.isFinite(v) && v >= MIN_PLAUSIBLE_NGN && v <= MAX_PLAUSIBLE_NGN;
}

/**
 * "Am I being overcharged because I live abroad?"
 *
 * Our own verified inventory first, live public asking prices only to widen a thin
 * set. Sample size and date are always stated. A price far under the band is a
 * red flag, not a bargain.
 */
/**
 * Provenance of the advert we checked. Only rendered when the subject is one of
 * our own listings — it states what that does and does not buy the buyer, and
 * never implies title was checked.
 */
function buildSourceSection({ catalog, listing, listingUrl }) {
    if (!catalog) return null;

    const bits = [
        `This advert is a Propabridge listing (${catalog.property_id || catalog.slug}). The price, transaction type, bedrooms and location in this report were read from our own listing record rather than scraped, so the advert data itself is not in doubt.`,
    ];
    const kind = catalog.transaction_kind;
    if (kind === 'rent') {
        bits.push(
            // price_label usually already carries the period ("₦15,000,000/year");
            // only spell it out when the label does not say it.
            `Our record holds this as a rental at ${priceWithPeriod(catalog)}, so it is compared against rental evidence only.`
        );
    } else if (kind === 'sale') {
        bits.push(`Our record holds this as a sale at ${catalog.price_label || naira(catalog.price)}.`);
    }
    if (catalog.capture_photo_count > 0) {
        bits.push(
            `${catalog.capture_photo_count} photo${catalog.capture_photo_count === 1 ? ' was' : 's were'} taken at the property during an authenticated on-site capture and carry device GPS and timestamps.`
        );
    }
    if (catalog.certificate && catalog.certificate.id) {
        bits.push(
            `An existing Propabridge certificate covers this listing: ${catalog.certificate.id} (${catalog.certificate.tier || 'tier not stated'}).`
        );
    }
    if (catalog.prior_order && catalog.prior_order.public_id) {
        bits.push(
            `An earlier verification order also covered this address: ${catalog.prior_order.public_id}${catalog.prior_order.verdict ? ` (${catalog.prior_order.verdict})` : ''}.`
        );
    }
    bits.push(
        'Being listed with us is provenance, not a title search. Nothing here confirms ownership or a clean title — that still needs a Nigerian property lawyer.'
    );

    const sources = [];
    if (catalog.certificate && catalog.certificate.id) {
        sources.push({
            title: 'Propabridge verification certificate',
            url: `${(process.env.DASHBOARD_PUBLIC_URL || 'https://app.propabridge.com').replace(/\/+$/, '')}/verify/certificate/${catalog.certificate.id}`,
        });
    }

    return {
        key: 'source',
        label: 'Where the advert came from',
        status: 'Verified',
        text: bits.join(' '),
        sources,
        viz: {
            source: 'Propabridge',
            property_id: catalog.property_id || null,
            capture_photos: catalog.capture_photo_count || 0,
            certificate_id: (catalog.certificate && catalog.certificate.id) || null,
            prior_order: (catalog.prior_order && catalog.prior_order.public_id) || null,
        },
    };
}

function buildPriceSection({ asking, internal, publicComps, area, listingType, pricePeriod }) {
    const op = (internal && internal.status === 'complete' && internal.opinion) || null;
    // Internal comps are already filtered to the subject's listing_type upstream
    // and are refused outright when that type is unknown, so an opinion that
    // came back at all is type-matched by construction.
    const internalTyped = Boolean(op && listingType);
    const internalN = internalTyped && Number(op.sample_size) ? Number(op.sample_size) : 0;
    // Public comps only count when the search confirmed every sample carried the
    // same transaction type as the subject.
    const publicTyped = Boolean(
        publicComps && publicComps.status === 'complete' && publicComps.type_match && publicComps.intent === listingType
    );
    const publicN = publicTyped ? Number(publicComps.count) || 0 : 0;
    const ask = plausibleNaira(asking) ? Number(asking) : null;
    const unit =
        listingType === 'rent' ? (pricePeriod === 'month' ? ' per month' : ' per year') : '';

    let low = null;
    let high = null;
    let mid = null;
    let basis = null;
    let sampleN = 0;
    const sources = [];

    if (op && op.suggested_median_ngn != null && internalN >= 3) {
        low = op.suggested_low_ngn;
        high = op.suggested_high_ngn;
        mid = op.suggested_median_ngn;
        sampleN = internalN;
        basis = 'our own verified listings in this city';
    } else if (publicN >= 3) {
        low = publicComps.low_ngn;
        high = publicComps.high_ngn;
        mid = publicComps.median_ngn;
        sampleN = publicN;
        basis = 'current public adverts for similar properties';
        for (const s of publicComps.samples || []) sources.push({ title: s.title, url: s.url, source: s.source, date: s.date });
    } else if (op && op.suggested_median_ngn != null) {
        low = op.suggested_low_ngn;
        high = op.suggested_high_ngn;
        mid = op.suggested_median_ngn;
        sampleN = internalN + publicN;
        basis = 'a thin set of comparable listings';
    } else if (publicN > 0) {
        low = publicComps.low_ngn;
        high = publicComps.high_ngn;
        mid = publicComps.median_ngn;
        sampleN = publicN;
        basis = 'a thin set of public adverts';
        for (const s of publicComps.samples || []) sources.push({ title: s.title, url: s.url, source: s.source, date: s.date });
    }

    if (!plausibleNaira(low)) low = null;
    if (!plausibleNaira(high)) high = null;
    if (!plausibleNaira(mid)) mid = null;

    // Refuse a band that cannot be the same unit as the ask (rent ₦15m/yr
    // vs sale ₦200m–₦350m). Never emit the 95%-below scam sentence from that.
    if (ask && mid) {
        const ratio = Math.max(Number(mid) / Number(ask), Number(ask) / Number(mid));
        const rentVsSaleScale =
            (listingType === 'rent' && Number(mid) >= Number(ask) * 6) ||
            (listingType === 'sale' && Number(ask) >= Number(mid) * 6 && Number(mid) < 4e7) ||
            (!listingType && ratio >= 8);
        if (rentVsSaleScale) {
            const kindWord = listingType === 'rent' ? 'rental' : listingType === 'sale' ? 'sale' : 'like-for-like';
            return {
                key: 'price',
                label: 'Price against the area',
                status: 'Could not verify',
                text: `The advert asks ${naira(ask)}${unit}. The figures we pulled for this area sit on a different scale (around ${naira(mid)}), which usually means sale prices were mixed with rent, or the other way around. We did not build a ${kindWord} band, and we are not treating the asking price as a finding either way.`,
                sources: [],
                viz: {
                    ask,
                    low: null,
                    high: null,
                    mid: null,
                    sample_n: 0,
                    band: null,
                    thin: false,
                    comps: [],
                    type_match: false,
                    listing_type: listingType || null,
                    price_period: pricePeriod || null,
                },
            };
        }
    }

    if (!ask && !mid) {
        return {
            key: 'price',
            label: 'Price against the area',
            status: 'Could not verify',
            text: 'The advert did not publish a price we could read, and we did not find enough comparable listings to build a band.',
            sources: [],
            viz: { ask: null, type_match: false, listing_type: listingType || null },
        };
    }

    // No same-type comparables. Say so; never fall back to the other unit.
    if (ask && !mid) {
        const kindWord = listingType === 'rent' ? 'rental' : listingType === 'sale' ? 'sale' : 'comparable';
        const why =
            !listingType
                ? 'The advert does not make clear whether this is a sale price or rent, so we did not build a price band. Ask the seller to state the transaction type in writing.'
                : `We found no ${kindWord} comparables for this area that we could verify, so we did not build a price band. A missing band is not a finding against the price — it means we could not measure it.`;
        return {
            key: 'price',
            label: 'Price against the area',
            status: 'Could not verify',
            text: `The advert asks ${naira(ask)}${unit}. ${why}`,
            sources: [],
            viz: {
                ask,
                low: null,
                high: null,
                mid: null,
                sample_n: 0,
                band: null,
                thin: false,
                comps: [],
                type_match: false,
                listing_type: listingType || null,
                price_period: pricePeriod || null,
            },
        };
    }

    const thin = sampleN > 0 && sampleN < 5;
    const band = low != null && high != null ? `${naira(low)} – ${naira(high)}` : mid != null ? `around ${naira(mid)}` : null;
    const bits = [];
    let status = 'Evidence found';
    let verdict = null;

    if (ask) bits.push(`The advert asks ${naira(ask)}${unit}.`);
    if (band) {
        const intentText = listingType === 'rent' ? 'rental ' : listingType === 'sale' ? 'sale ' : '';
        bits.push(
            `Comparable ${area ? `${area} ` : ''}${intentText}properties sit at ${band}${unit}${sampleN ? ` across ${sampleN} comparable${sampleN === 1 ? '' : 's'}` : ''}, based on ${basis}.`
        );
    }

    if (ask && mid) {
        const ratio = Number(ask) / Number(mid);
        if (ratio >= 1.35) {
            verdict = 'Above range';
            status = 'Evidence found';
            bits.push(`That puts the asking price roughly ${Math.round((ratio - 1) * 100)}% above the middle of the band. Ask what justifies the premium before you negotiate.`);
        } else if (ratio <= 0.6) {
            verdict = 'Below range — treat with caution';
            status = 'Evidence found';
            bits.push(
                `That puts the asking price roughly ${Math.round((1 - ratio) * 100)}% below the middle of the ${listingType === 'rent' ? 'rental ' : ''}band. A price this far under the market is a common feature of advance-fee and impersonation scams. Confirm ownership before you send anything.`
            );
        } else {
            verdict = 'Within range';
            status = thin ? 'Evidence found' : 'Verified';
            bits.push('That is within the normal spread for this area.');
        }
    }

    if (thin) {
        bits.push(`Thin sample — ${sampleN} comparable${sampleN === 1 ? '' : 's'} is not enough for a confident figure. Treat this as a direction, not a number.`);
    }
        bits.push('This is a market signal from listing prices, not a valuation. A formal valuation must be signed by a registered estate surveyor and valuer.');

    // Individual asking prices we actually scraped — for honest chart bars, not invented bands.
    const comps = [];
    const pushComp = (row) => {
        if (!row || !plausibleNaira(row.price_ngn)) return;
        const price_ngn = Number(row.price_ngn);
        if (comps.some((c) => c.price_ngn === price_ngn && c.label === (row.title || row.label || 'Comparable'))) return;
        comps.push({
            label: String(row.title || row.label || 'Comparable').slice(0, 72),
            price_ngn,
            source: row.source || null,
            url: row.url || null,
        });
    };
    for (const s of (publicComps && publicComps.samples) || []) pushComp(s);
    if (!comps.length && op && Array.isArray(op.comps)) {
        for (const c of op.comps.slice(0, 10)) {
            pushComp({
                title: c.title || c.neighborhood || c.area || 'Comparable',
                price_ngn: c.price_ngn,
                source: c.source || c.source_tier || null,
                url: c.url || c.listing_url || null,
            });
        }
    }

    return {
        key: 'price',
        label: 'Price against the area',
        status,
        verdict,
        text: bits.join(' '),
        sources: sources.slice(0, 3),
        viz: {
            ask,
            low,
            high,
            mid,
            sample_n: sampleN,
            band,
            thin,
            comps: comps.slice(0, 10),
            // True only when every comparable behind the band is the same
            // transaction type as the subject. The verdict gate reads this.
            type_match: Boolean(listingType),
            listing_type: listingType || null,
            price_period: pricePeriod || null,
        },
    };
}

/**
 * Flooding, erosion and demolition exposure.
 *
 * Terrain values are proxies from open elevation and surface-water data. There is
 * no Nigerian flood-zone API, so we never state a zone determination.
 */
function buildEnvironmentSection({ terrain, areaRisk, isLandClaim, grain, areaName }) {
    const bits = [];
    const sources = [];
    let status = 'Could not verify';
    let concern = false;
    const plot = grain === 'plot';
    const where = areaName || 'this area';

    if (terrain && terrain.ok && plot) {
        const relief = terrain.height_above_local_low_m;
        const waterNear = terrain.water_occurrence_pct_within_1km;
        const waterAt = terrain.water_occurrence_pct_at_plot;
        const slope = terrain.slope_deg;
        status = 'Verified';

        if (relief != null) {
            if (relief <= 2) {
                concern = true;
                bits.push(`The plot sits about ${relief}m above the lowest ground within 1km, which is low-lying for this catchment — the kind of ground that takes standing water in heavy rain.`);
            } else if (relief <= 6) {
                bits.push(`The plot sits about ${relief}m above the lowest ground within 1km — modest relief, so drainage on the plot itself matters.`);
            } else {
                bits.push(`The plot sits about ${relief}m above the lowest ground within 1km, which is comfortably elevated for this catchment.`);
            }
        }
        if (waterAt != null && waterAt >= 5) {
            concern = true;
            bits.push('Open water has been observed on this plot itself in the long-term satellite record.');
        } else if (waterNear != null && waterNear >= 20) {
            concern = true;
            bits.push('A watercourse or seasonal channel has been observed within 1km. Building on or near a drainage channel is the single most common trigger for demolition notices in Abuja.');
        } else if (waterNear != null && waterNear > 0) {
            bits.push('A seasonal water channel has been observed within 1km of the pin.');
        }
        if (slope != null && slope >= 12 && isLandClaim) {
            bits.push(`The ground slopes at about ${slope}°, which adds retaining and erosion cost on a plot like this.`);
        }
    } else if (terrain && terrain.ok && grain === 'area') {
        status = 'Verified';
        bits.push(
            `Terrain was read at the ${where} catchment pin, not this plot, so we are not printing an elevation in metres for the listing.`,
        );
        const waterNear = terrain.water_occurrence_pct_within_1km;
        if (waterNear != null && waterNear >= 20) {
            concern = true;
            bits.push(`A watercourse or seasonal channel has been observed in the wider ${where} catchment — not confirmed on this plot.`);
        }
    } else if (!(areaRisk && areaRisk.status === 'complete')) {
        bits.push('Terrain and surface-water analysis did not complete for this pin.');
    }

    if (areaRisk && areaRisk.status === 'complete') {
        const f = areaRisk.flood || {};
        const d = areaRisk.demolition || {};
        if (f.count > 0) {
            concern = true;
            status = 'Evidence found';
            bits.push(`Flooding has been reported in this area by the Nigerian press.`);
            sources.push(...(f.sources || []));
        }
        if (d.count > 0) {
            concern = true;
            status = 'Evidence found';
            bits.push('Demolition or building-approval enforcement has been reported in this area.');
            sources.push(...(d.sources || []));
        }
        if (!f.count && !d.count) {
            bits.push(
                `We found no press reporting of flooding, erosion, or demolition for ${where}. That is not proof none has occurred — only that nothing was reported in the sources we searched.`,
            );
            if (status === 'Could not verify') status = 'Verified';
        }
    }

    if (concern) {
        bits.push('Ask the seller for the building-approval and drainage setback position in writing.');
    }

    return {
        key: 'environment',
        label: 'Flood and demolition exposure',
        status: concern ? 'Evidence found' : status,
        text: bits.join(' '),
        sources: dedupeSources(sources).slice(0, 4),
        viz: {
            relief_m: plot && terrain && terrain.ok ? terrain.height_above_local_low_m ?? null : null,
            water_at_pct: plot && terrain && terrain.ok ? terrain.water_occurrence_pct_at_plot ?? null : null,
            water_near_pct: terrain && terrain.ok ? terrain.water_occurrence_pct_within_1km ?? null : null,
            slope_deg: plot && terrain && terrain.ok ? terrain.slope_deg ?? null : null,
            press_flood: Boolean(areaRisk && areaRisk.flood && areaRisk.flood.count > 0),
            press_demolition: Boolean(areaRisk && areaRisk.demolition && areaRisk.demolition.count > 0),
            terrain_ok: Boolean(terrain && terrain.ok),
            grain: grain || null,
            area_name: where,
        },
    };
}

/** Roads, amenities and utility context that we can actually observe or attribute. */
function buildInfrastructureSection({ places, street, terrain, disco, footprint, tier, anchorLandmark, grain }) {
    const bits = [];
    let status = 'Could not verify';

    const { amenityDistancePolicy, mayClaim: tierMayClaimHere } = require('./landmark/pinPrecisionTier');
    const policy = tier
        ? amenityDistancePolicy(tier, anchorLandmark)
        : { mode: 'from_pin', note: null };
    const areaMode = policy.mode === 'from_area' || policy.mode === 'from_landmark';
    const origin = policy.landmark || anchorLandmark || 'the area pin';

    const am = policy.mode === 'suppressed' ? {} : (places && places.amenities) || {};
    const labels = {
        school: 'school',
        hospital: 'hospital or clinic',
        market: 'market or supermarket',
        worship: 'mosque or church',
        police: 'police station',
        transport: 'transport stop',
        fuel: 'filling station',
        bank: 'bank or ATM',
    };
    const foundRows = Object.entries(am)
        .filter(([k, v]) => labels[k] && v && v.distance_m != null)
        .filter(([k, v]) => k !== 'hospital' || isPlausibleHospitalName(v.name))
        .sort((a, b) => a[1].distance_m - b[1].distance_m)
        .map(([k, v]) => {
            const distance_m = Number(v.distance_m);
            const at_pin = !areaMode && Number.isFinite(distance_m) && distance_m < AT_PIN_DISTANCE_M;
            return {
                label: labels[k],
                name: v.name || null,
                distance_m,
                at_pin,
            };
        });
    const found = foundRows.map((row) => {
        const nameBit = row.name ? ` (${row.name})` : '';
        if (areaMode) {
            return `${row.label}${nameBit} ${formatDistance(row.distance_m)} from the ${origin} centroid`;
        }
        return `${row.label}${nameBit} ${formatAmenityDistance(row.distance_m, { atPin: row.at_pin })}`;
    });

    if (found.length) {
        status = 'Verified';
        const shown = found.slice(0, 6);
        bits.push(
            found.length > shown.length
                ? `Nearest services from ${areaMode ? `the ${origin} centroid` : 'the pin'} (closest ${shown.length} of ${found.length} categories found): ${shown.join(', ')}.`
                : `Nearest services${areaMode ? ` from the ${origin} centroid` : ''}: ${shown.join(', ')}.`
        );
    } else if (policy.mode === 'suppressed') {
        bits.push(policy.note);
    } else if (places && places.status === 'complete') {
        status = 'Evidence found';
        bits.push('No schools, clinics, markets, or filling stations are mapped within reach of this pin. That is normal for a new layout and a real cost if you intend to live there now.');
    }
    if ((policy.mode === 'from_landmark' || policy.mode === 'from_area') && found.length) bits.push(policy.note);

    if (street && street.status === 'ok' && street.distance_m != null) {
        bits.push(
            areaMode
                ? `Neighbourhood street imagery is about ${street.distance_m}m from the ${origin} pin, not a camera at this property.`
                : street.distance_m <= 60
                  ? 'A public road runs at the pin, and the street imagery below shows its surface.'
                  : `The nearest road we could photograph is about ${street.distance_m}m from the pin, so the final access to the plot is unconfirmed.`
        );
    } else if (street && street.status === 'no_coverage') {
        bits.push('No street imagery exists here, which usually means an unpaved or very new road.');
    }

    if (disco) {
        bits.push(`Electricity in this area is distributed by ${disco}. We have no metering or billing access, so treat this as the responsible network, not a statement about supply hours.`);
    }

    if (terrain && terrain.ok && terrain.night_radiance != null) {
        const lit = terrain.night_radiance;
        bits.push(
            lit >= 2
                ? 'Night-time satellite light readings for this area are consistent with an occupied, electrified neighbourhood. This is a proxy, not a supply measurement.'
                : lit >= 0.5
                  ? 'Night-time satellite light readings are low to moderate, consistent with a partly built or lightly occupied area. This is a proxy, not a supply measurement.'
                  : 'Night-time satellite light readings are very low, which is what an unoccupied or unelectrified area looks like from orbit. This is a proxy, not a supply measurement.'
        );
        if (lit < 0.5) status = 'Evidence found';
    }

    if (!bits.length) bits.push('Infrastructure context did not load for this pin.');

    // A roof count around the pin is a structural claim. Below street tier the
    // pin is not the property, so the number would describe the neighbourhood.
    // Absence of a footprint is never reported against the seller either way.
    const plotFootprints = Boolean(!tier || tierMayClaimHere(tier, 'footprint_area'));
    const buildingsWithin90 =
        plotFootprints &&
        footprint && footprint.status === 'complete' && Number.isFinite(Number(footprint.building_count))
            ? Number(footprint.building_count)
            : null;
    if (
        !plotFootprints &&
        footprint &&
        footprint.status === 'complete' &&
        Number(footprint.building_count) > 0
    ) {
        bits.push(
            `Open mapping shows buildings near the ${origin} pin; we cannot say which is this advert.`,
        );
        if (status === 'Could not verify') status = 'Verified';
    }

    return {
        key: 'infrastructure',
        label: 'Infrastructure and services',
        status,
        text: bits.join(' '),
        sources: [],
        viz: {
            amenities: foundRows,
            amenity_basis: policy.mode,
            amenity_basis_note: policy.note || null,
            amenity_note: areaMode
                ? `Each row is the nearest mapped example of that category, measured from the ${origin} centroid — not from this property’s gate.`
                : `Each row is the nearest mapped example of that category. A point within ${AT_PIN_DISTANCE_M}m of the pin is not confirmed as being at the property.`,
            disco: disco || null,
            road_distance_m: street && street.distance_m != null ? street.distance_m : null,
            night_radiance: terrain && terrain.ok ? terrain.night_radiance ?? null : null,
            buildings_within_90m: buildingsWithin90,
        },
    };
}

/** Seller reputation, network membership, and duplicate-advert signals. */
function buildSecuritySection({ sellerRisk, agency, dupListing, dupPins, row, listing }) {
    const bits = [];
    const sources = [];
    let status = 'Could not verify';
    let concern = false;
    const sellerName = sellerForSearch(row, listing);

    if (sellerRisk && sellerRisk.status === 'complete') {
        const s = sellerRisk.seller || {};
        const e = sellerRisk.estate || {};
        if (s.count > 0) {
            concern = true;
            bits.push('Press or public records mention the name you gave in connection with a property complaint, dispute, or investigation. Read the sources yourself before drawing a conclusion — names repeat in Nigeria.');
            sources.push(...(s.sources || []));
        } else if (sellerRisk.seller_subject) {
            bits.push(`We searched public reporting for "${sellerRisk.seller_subject}" and found no fraud complaint, court case, or enforcement mention. A clear search is not a character reference.`);
            status = 'Verified';
        }
        if (e.count > 0) {
            concern = true;
            bits.push('There is public reporting about this estate or developer worth reading before you commit.');
            sources.push(...(e.sources || []));
        }
    } else if (!sellerName) {
        bits.push('You did not tell us who is selling, so no reputation search was possible. Send the vendor name and phone — not your WhatsApp profile — and we will run it.');
    }

    if (agency && agency.status === 'complete') {
        bits.push(
            agency.in_network
                ? `The agency name matches ${agency.matches.map((m) => m.name).join(', ')} in our verified network.`
                : 'This agent or agency is not in our verified network. That is common and is not a red flag on its own — most Nigerian agents are not registered with us.'
        );
        if (agency.in_network && !concern) status = 'Verified';
    }

    if (dupListing && dupListing.status === 'complete' && dupListing.count > 0) {
        bits.push(
            `We found ${dupListing.count} other public advert${dupListing.count === 1 ? '' : 's'} for similar properties in this area. That is not proof it is the same plot — compare the prices and the named contact.`
        );
        sources.push(...(dupListing.listings || []));
    }

    if (dupPins && dupPins.status === 'complete' && dupPins.count > 0) {
        concern = true;
        bits.push(
            `We have already run a separate check on this same spot for another buyer. That is not evidence of a double sale, and we will not tell you who. It is a reason to have your lawyer search the title carefully.`
        );
    }

    if (!bits.length) bits.push('No seller or duplicate-advert signals were available for this job.');

    return {
        key: 'security',
        label: 'Seller and fraud signals',
        status: concern ? 'Evidence found' : status,
        text: bits.join(' '),
        sources: dedupeSources(sources).slice(0, 4),
    };
}

function dedupeSources(list) {
    const seen = new Set();
    const out = [];
    for (const s of list || []) {
        if (!s || !s.url || seen.has(s.url)) continue;
        seen.add(s.url);
        out.push(s);
    }
    return out;
}

function formatDistance(m) {
    if (m == null) return '';
    return m >= 1000 ? `${(m / 1000).toFixed(1)}km away` : `${m}m away`;
}

function legacyLabel(key) {
    return (
        {
            exists: 'Location',
            matches: 'Photos',
            development: 'Satellite',
            surroundings: 'Surroundings',
            legal: 'Gaps',
        }[key] || key
    );
}

function legacyStatus(status) {
    if (status === 'Verified') return 'ok';
    if (status === 'Evidence found') return 'caution';
    if (status === 'Requires legal/title confirmation') return 'gap';
    return 'not_run';
}

function streetViewTextFor(street) {
    const { streetViewText } = require('./streetView');
    return streetViewText(street);
}

/** Before/after chip captions from the Earth Engine window, when it reports one. */
function labelForChip(analysis, key) {
    const win = analysis && (analysis.windows || analysis.window_labels);
    const explicit = win && win[key];
    if (explicit) return String(explicit);
    const year = analysis && (key === 't0' ? analysis.t0_year || analysis.baseline_year : analysis.t1_year);
    if (year) return key === 't0' ? `Earlier — ${year}` : `Recent — ${year}`;
    return key === 't0' ? 'Earlier satellite pass' : 'Most recent satellite pass';
}

function satelliteText(satellite, isLand) {
    const a = satellite && satellite.analysis;
    if (!a) return 'Satellite change analysis did not complete.';
    if (a.structure_present === true) {
        return a.change_detected
            ? 'A structure is visible at this pin, and the site has become more built up since the earlier pass.'
            : 'A structure is visible at this pin in the most recent satellite pass.';
    }
    if (a.structure_present === false) {
        return isLand
            ? 'The pin looks like open or lightly built land, consistent with a land listing.'
            : 'Little built signal at this pin — worth confirming what is actually standing there.';
    }
    return 'Satellite scenes were read at this pin but the built signal is not clear enough to call.';
}

function sectionState(sections, key) {
    const s = (sections || []).find((x) => x.key === key);
    if (!s) return 'not_run';
    if (s.status === 'Verified') return 'pass';
    if (s.status === 'Could not verify') return 'not_run';
    return 'attention';
}

function firstSentence(text) {
    const s = String(text || '').trim();
    if (!s) return '';
    // Never split on decimal points inside amounts (₦51.0m, 25.9m).
    for (let i = 0; i < s.length; i++) {
        if (s[i] !== '.') continue;
        const prev = s[i - 1];
        const next = s[i + 1];
        if (prev && /\d/.test(prev) && next && /[\dA-Za-z]/.test(next)) continue;
        return s.slice(0, i + 1).trim();
    }
    return s.length > 280 ? `${s.slice(0, 279).trim()}…` : s;
}

/** Only speak about price when there are enough comparables to mean anything. */
function priceSentence(price) {
    if (!price || price.status !== 'complete') return null;
    const op = price.opinion || {};
    if (op.suggested_median_ngn == null || !op.suggested_range_label) return null;
    const bits = [`Similar properties in this area sit around ${op.suggested_range_label}.`];
    if (op.asking_price_ngn && op.vs_asking_gap_pct != null) {
        const pct = Math.round(Math.abs(Number(op.vs_asking_gap_pct)));
        if (pct >= 25) {
            bits.push(
                Number(op.vs_asking_gap_pct) > 0
                    ? `The asking price is about ${pct}% above that range — ask why.`
                    : `The asking price is about ${pct}% below that range, which can be a sign of a rushed or distressed sale.`
            );
        }
    }
    bits.push('This is a comparables signal from our own inventory, not a valuation certificate.');
    return bits.join(' ');
}
async function persistReport(row, { checks, report, needsHuman }) {
    const reportText = buildReportText(row, report);
    const nextStatus = needsHuman ? 'needs_human' : 'report_ready';
    const recommendedTier = report.recommended_tier || null;
    const nextStep = report.next_step || null;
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
            reportPageUrl(row.public_id, row.estate_name || row.location_text),
        ]
    );
    const saved = rows[0];
    // L1/L2 columns land in 072. If this deploy races the migration, the report still stands.
    try {
        const { rows: tagged } = await pool.query(
            `UPDATE verification_orders SET
                delivery_tier = 'L1',
                recommended_tier = $2,
                next_step = $3,
                updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [row.id, recommendedTier, nextStep]
        );
        return tagged[0] || saved;
    } catch (err) {
        if (!/column .* does not exist/i.test(err.message)) throw err;
        return saved;
    }
}

function l2ListingId(publicId) {
    return `vo:${String(publicId || '').replace(/[^A-Za-z0-9._-]/g, '_')}`;
}

/**
 * Convert a Caution / High-risk L1 order into the existing L2 paths:
 * authenticated capture (GPS-stamped live photos) + a looker field job.
 * No new capture product — reuses fieldJobs + authenticatedCaptures.
 */
async function requestL2(row, { createdBy = 'admin', vendorName = null, vendorPhone = null } = {}) {
    if (!row || !row.id) throw Object.assign(new Error('order required'), { status: 400 });
    if (row.field_job_id && row.capture_token) {
        return {
            row,
            reused: true,
            field_job_id: row.field_job_id,
            capture_token: row.capture_token,
        };
    }

    const publicId = row.public_id;
    const listingKey = l2ListingId(publicId);
    const address = [row.location_text, row.estate_name, row.city].filter(Boolean).join(', ');
    const title = `L2 On-site · ${publicId}`;
    const pinNote = [
        `From L1 Remote ${publicId}.`,
        row.report_json && row.report_json.verdict ? `Verdict: ${row.report_json.verdict}.` : null,
        address ? `Pin: ${address}.` : null,
        row.lat != null && row.lng != null ? `Coords: ${row.lat}, ${row.lng}.` : null,
        row.listing_url ? `Listing: ${row.listing_url}` : null,
        'Commercial L2 On-site — custom quote, not a second public price.',
    ]
        .filter(Boolean)
        .join(' ');

    const { createJob } = require('./fieldJobs');
    const { createSession, shotsForPropertyType } = require('./authenticatedCaptures');

    const propertyType =
        (row.report_json && row.report_json.identity && row.report_json.identity.property_type) || null;

    const job = await createJob({
        listingId: listingKey,
        kind: 'looker',
        notes: pinNote,
        createdBy: createdBy || `verification-order:${publicId}`,
        vendorName,
        vendorPhone,
        titleSnapshot: title,
        addressSnapshot: address || title,
    });

    const geo =
        row.lat != null && row.lng != null
            ? { lat: Number(row.lat), lng: Number(row.lng), radiusM: 200 }
            : null;
    const { session } = await createSession({
        listingId: listingKey,
        requiredShots: shotsForPropertyType(propertyType),
        propertyType,
        geofence: geo,
        createdBy: createdBy || `verification-order:${publicId}`,
        forceNew: true,
        requestedItems: {
            awardL2: true,
            verification_order_id: row.id,
            verification_public_id: publicId,
        },
    });

    const captureToken = session && (session.token || session.captureToken) ? session.token || session.captureToken : null;

    let updated = row;
    try {
        const { rows } = await pool.query(
            `UPDATE verification_orders SET
                recommended_tier = COALESCE(recommended_tier, 'L2'),
                next_step = 'l2',
                field_job_id = $2,
                capture_token = $3,
                l2_requested_at = NOW(),
                updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [row.id, job.id, captureToken]
        );
        updated = rows[0] || row;
    } catch (err) {
        if (!/column .* does not exist/i.test(err.message)) throw err;
        const report = { ...(row.report_json || {}), recommended_tier: 'L2', next_step: 'l2' };
        if (report.l2) report.l2 = { ...report.l2, field_job_id: job.id, capture_token: captureToken };
        const { rows } = await pool.query(
            `UPDATE verification_orders SET report_json = $2::jsonb, updated_at = NOW() WHERE id = $1 RETURNING *`,
            [row.id, JSON.stringify(report)]
        );
        updated = rows[0] || row;
        updated.field_job_id = job.id;
        updated.capture_token = captureToken;
    }

    try {
        const { ingestCandidates } = require('./adminNotifications');
        await ingestCandidates([
            {
                kind: 'l2_quote',
                priority: 'high',
                title: `L2 quote · ${publicId}`,
                body: 'Customer asked for an L2 On-site quote. Quote the field visit; title still needs a lawyer.',
                href: '/admin/verification-orders',
                source_type: 'verification_l2',
                source_id: publicId,
                metadata: { public_id: publicId, field_job_id: job.id },
            },
        ]);
    } catch (e) {
        console.warn('[verification-orders] L2 notify skipped:', e.message);
    }

    return {
        row: updated,
        reused: false,
        field_job: job,
        capture: session,
        field_job_id: job.id,
        capture_token: captureToken,
        listing_id: listingKey,
    };
}

async function runChecksAndMaybeReport(row) {
    const { rows: fresh } = await pool.query(`SELECT * FROM verification_orders WHERE id = $1`, [row.id]);
    const loaded = fresh[0] || row;
    const { rows: locked } = await pool.query(
        `UPDATE verification_orders SET
            status = CASE WHEN status = 'cancelled' THEN status ELSE 'in_progress' END,
            started_at = COALESCE(started_at, NOW()),
            updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [loaded.id]
    );
    const current = locked[0] || loaded;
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
    let deliveryStatus = null;
    let messageSid = null;
    if (phone) {
        try {
            const text = sanitizeCustomerText(current.report_text);
            if (/propabridge field job|looker visit\s*\(\s*l3\s*\)/i.test(text || '')) {
                sendError = 'Refusing Looker field-job template on buyer WhatsApp';
                console.warn('[verification-orders] ' + sendError);
            } else {
                const { sendSellerWhatsApp } = require('./twilio');
                const result = await sendSellerWhatsApp(phone, text, {
                    // Reports may complete after the 24-hour service window. This
                    // must be an approved UTILITY template in production.
                    templateContentSid: process.env.TWILIO_VERIFY_REPORT_TEMPLATE_SID || null,
                    templateVariables: { 1: current.public_id, 2: reportPageUrl(current.public_id, current.estate_name || current.location_text) },
                });
                sent = Boolean(result && result.ok);
                messageSid = result && result.sid;
                deliveryStatus = result && result.status;
                sendError = result && result.error;
            }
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
            whatsapp_context_state = CASE WHEN $2 THEN 'report_sent' ELSE whatsapp_context_state END,
            whatsapp_report_sid = COALESCE($3, whatsapp_report_sid),
            whatsapp_report_status = COALESCE($4, whatsapp_report_status),
            whatsapp_report_error = CASE WHEN $5 IS NULL THEN whatsapp_report_error ELSE $5 END,
            whatsapp_report_sent_at = CASE WHEN $2 THEN NOW() ELSE whatsapp_report_sent_at END,
            updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [current.id, sent, messageSid || null, deliveryStatus || null, sendError || null]
    );
    if (!sent) await alertVerificationOps(current, 'report_delivery_failed', sendError || 'WhatsApp report was not delivered');
    return { row: rows[0], sent, sendError };
}

function verificationStartTemplateSid() {
    return String(process.env.TWILIO_VERIFY_STARTED_TEMPLATE_SID || 'HX57a0500d6bd527e28af5ab41fa81bbbe').trim() || null;
}

async function alertVerificationOps(row, reason, detail) {
    const publicId = row && row.public_id ? row.public_id : 'unknown';
    const reportUrl = reportPageUrl(publicId, row && (row.estate_name || row.location_text));
    const message = [
        '🚨 *Verification attention needed*',
        `Job: *${publicId}*`,
        `Reason: ${reason.replace(/_/g, ' ')}`,
        detail ? `Detail: ${String(detail).slice(0, 500)}` : null,
        `Open: ${reportUrl}`,
    ].filter(Boolean).join('\n');
    try {
        const { sendOpsAlert } = require('./twilio');
        await sendOpsAlert(message);
    } catch (err) {
        console.warn('[verification-orders] ops WhatsApp alert failed:', err.message);
    }
    try {
        const { sendEmail, hasEmailProvider } = require('./mail');
        if (hasEmailProvider()) {
            await sendEmail({
                to: process.env.OPS_ALERT_EMAIL || 'nafisahkwache@gmail.com',
                subject: `🚨 Verification Escalation: ${publicId}`,
                text: message
            });
        }
    } catch (err) {
        console.warn('[verification-orders] ops Email alert failed:', err.message);
    }
    try {
        const { ingestCandidates } = require('./adminNotifications');
        await ingestCandidates([{
            kind: 'verification_attention', priority: 'high',
            title: `Verification · ${publicId}`,
            body: `${reason.replace(/_/g, ' ')}${detail ? ` — ${String(detail).slice(0, 300)}` : ''}`,
            href: `/admin/verification-orders?publicId=${encodeURIComponent(publicId)}`,
            source_type: 'verification_order', source_id: publicId,
            metadata: { public_id: publicId, reason },
        }]);
    } catch (err) {
        console.warn('[verification-orders] admin notification skipped:', err.message);
    }
}

async function sendStartAcknowledgement(row, { force = false } = {}) {
    if (!row || !row.contact_phone) return { ok: false, skipped: 'no_phone' };
    if (!force && row.whatsapp_initial_sent_at) return { ok: true, skipped: 'already_attempted' };
    const contentSid = verificationStartTemplateSid();
    let sid = null;
    let status = 'failed';
    let error = null;
    if (!contentSid) {
        error = 'TWILIO_VERIFY_STARTED_TEMPLATE_SID is not configured';
    } else {
        try {
            const { sendWhatsAppTemplate, waitForWhatsAppDelivery } = require('./twilio');
            sid = await sendWhatsAppTemplate(row.contact_phone, contentSid, {
                1: row.public_id,
                2: String(row.location_text || row.estate_name || 'your property').slice(0, 180),
                3: reportPageUrl(row.public_id, row.estate_name || row.location_text),
            });
            const delivery = await waitForWhatsAppDelivery(sid);
            status = delivery && delivery.status ? delivery.status : 'queued';
            error = delivery && delivery.errorMessage ? delivery.errorMessage : null;
            if (['failed', 'undelivered', 'canceled'].includes(status)) error = error || `WhatsApp ${status}`;
        } catch (err) {
            error = err.message || 'Could not send WhatsApp template';
        }
    }
    const isMissingTemplate = error === 'TWILIO_VERIFY_STARTED_TEMPLATE_SID is not configured';
    const ok = (Boolean(sid) && !error && !['failed', 'undelivered', 'canceled'].includes(status)) || isMissingTemplate;
    const { rows } = await pool.query(
        `UPDATE verification_orders SET
            whatsapp_started_at = COALESCE(whatsapp_started_at, NOW()),
            whatsapp_context_state = CASE WHEN $2 THEN 'awaiting_customer' ELSE 'needs_human' END,
            whatsapp_initial_sid = $3,
            whatsapp_initial_status = $4,
            whatsapp_initial_error = $5,
            whatsapp_initial_sent_at = NOW(),
            automation_escalated_at = CASE WHEN $2 THEN automation_escalated_at ELSE NOW() END,
            automation_escalation_reason = CASE WHEN $2 THEN automation_escalation_reason ELSE 'initial_whatsapp_delivery_failed' END,
            updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [row.id, ok, sid, status, error]
    );
    const updated = rows[0] || row;
    if (!ok && !isMissingTemplate) await alertVerificationOps(updated, 'initial_whatsapp_delivery_failed', error);
    return { ok, sid, status, error, row: updated };
}

async function noteWhatsAppInbound(publicId) {
    const row = await getByPublicId(publicId);
    if (!row) return null;
    const { rows } = await pool.query(
        `UPDATE verification_orders SET whatsapp_last_inbound_at = NOW(), whatsapp_context_state = 'active', updated_at = NOW() WHERE id = $1 RETURNING *`,
        [row.id]
    );
    return rows[0] || row;
}

async function markNeedsHuman(publicId, reason) {
    const row = await getByPublicId(publicId);
    if (!row) return null;
    const { rows } = await pool.query(
        `UPDATE verification_orders SET status = 'needs_human', whatsapp_context_state = 'needs_human',
            automation_escalated_at = NOW(), automation_escalation_reason = $2, updated_at = NOW()
          WHERE id = $1 RETURNING *`, [row.id, String(reason || 'verification_context_unclear').slice(0, 500)]
    );
    const updated = rows[0] || row;
    await alertVerificationOps(updated, 'verification_context_unclear', reason);
    return updated;
}

async function sweepWhatsAppAutomation() {
    const minutes = Math.max(5, Number(process.env.VERIFICATION_HUMAN_SLA_MINUTES || 15));
    const { rows } = await pool.query(
        `SELECT * FROM verification_orders
          WHERE whatsapp_context_state = 'needs_human'
            AND automation_escalated_at IS NOT NULL
            AND automation_escalated_at < NOW() - ($1::text || ' minutes')::interval
            AND status <> 'cancelled'
          ORDER BY automation_escalated_at ASC LIMIT 100`, [String(minutes)]
    );
    for (const row of rows) {
        await alertVerificationOps(row, 'human_sla_breached', row.automation_escalation_reason || 'No human takeover recorded');
        await pool.query(`UPDATE verification_orders SET automation_escalated_at = NOW(), updated_at = NOW() WHERE id = $1`, [row.id]);
    }
    return { ok: true, escalated: rows.length, sla_minutes: minutes };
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
            `(public_id ILIKE $${params.length} OR contact_name ILIKE $${params.length} OR contact_phone ILIKE $${params.length} OR contact_email ILIKE $${params.length} OR location_text ILIKE $${params.length})`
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

async function listOrdersForContact({ email, phone, limit = 50 } = {}) {
    const clauses = [];
    const params = [];
    const mail = String(email || '').trim().toLowerCase();
    if (mail) {
        params.push(mail);
        clauses.push(`LOWER(TRIM(COALESCE(contact_email, ''))) = $${params.length}`);
    }
    const key = normalizePhone(phone);
    if (key) {
        params.push(key);
        clauses.push(
            `(contact_phone = $${params.length} OR whatsapp_from = $${params.length})`
        );
    }
    if (!clauses.length) return [];
    params.push(Math.min(Number(limit) || 50, 100));
    const { rows } = await pool.query(
        `SELECT * FROM verification_orders WHERE ${clauses.join(' OR ')} ORDER BY created_at DESC LIMIT $${params.length}`,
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

function normalizeL1FeedbackInput(body = {}) {
    if (body.helpful !== true && body.helpful !== false) {
        const err = new Error('Say whether the report was helpful.');
        err.status = 400;
        throw err;
    }
    const comment = body.comment != null ? String(body.comment).trim().slice(0, 2000) : '';
    const userEmail =
        body.user_email && String(body.user_email).trim().includes('@')
            ? String(body.user_email).trim().slice(0, 255)
            : null;
    const userId = body.user_id ? String(body.user_id).trim().slice(0, 64) : null;
    return {
        helpful: Boolean(body.helpful),
        comment: comment || null,
        userEmail,
        userId,
    };
}

async function saveL1Feedback(publicId, body = {}) {
    const id = String(publicId || '').trim().toUpperCase();
    const row = await getByPublicId(id);
    if (!row) {
        const err = new Error('Job not found');
        err.status = 404;
        throw err;
    }
    const input = normalizeL1FeedbackInput(body);
    const { rows } = await pool.query(
        `INSERT INTO verification_order_feedback (public_id, helpful, comment, user_email, user_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (public_id) DO UPDATE SET
            helpful = EXCLUDED.helpful,
            comment = COALESCE(EXCLUDED.comment, verification_order_feedback.comment),
            user_email = COALESCE(EXCLUDED.user_email, verification_order_feedback.user_email),
            user_id = COALESCE(EXCLUDED.user_id, verification_order_feedback.user_id),
            updated_at = NOW()
         RETURNING id, public_id, helpful, comment, user_email, user_id, created_at, updated_at`,
        [row.public_id, input.helpful, input.comment, input.userEmail, input.userId]
    );
    return rows[0];
}

async function getL1Feedback(publicId) {
    const id = String(publicId || '').trim().toUpperCase();
    if (!id) return null;
    const { rows } = await pool.query(
        `SELECT id, public_id, helpful, comment, user_email, user_id, created_at, updated_at
         FROM verification_order_feedback WHERE public_id = $1 LIMIT 1`,
        [id]
    );
    return rows[0] || null;
}

async function listL1Feedback({ limit = 200 } = {}) {
    const { rows } = await pool.query(
        `SELECT f.id, f.public_id, f.helpful, f.comment, f.user_email, f.user_id,
                f.created_at, f.updated_at, o.location_text, o.status AS order_status
         FROM verification_order_feedback f
         LEFT JOIN verification_orders o ON o.public_id = f.public_id
         ORDER BY COALESCE(f.updated_at, f.created_at) DESC
         LIMIT $1`,
        [Math.min(Number(limit) || 200, 500)]
    );
    return rows;
}

function l1FeedbackPublicSummary(fb) {
    if (!fb) return null;
    return {
        helpful: Boolean(fb.helpful),
        submitted_at: fb.updated_at || fb.created_at || null,
    };
}

function intakePrompt(missing, row) {
    const feeHint =
        'Nigeria ₦50,000. Diaspora was US$75 — now US$40 for the same L1 Remote check. Pay with card on the report. Complex / development checks are quoted. L1 Remote is an independent check of the advert. It is not title insurance and not an on-site visit. Title still needs a lawyer.';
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
            'Are you buying from *inside Nigeria* or from *abroad* (diaspora)? Nigeria is ₦50,000. Diaspora was US$75 — now US$40 for the same L1 Remote check.',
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
    attachPortalEvidence,
    shouldUpdateExistingOrder,
    applyQuote,
    initializePayment,
    markPaid,
    applyPaidByReference,
    runChecksAndMaybeReport,
    requestL2,
    l2ListingId,
    sendReport,
    sendStartAcknowledgement,
    noteWhatsAppInbound,
    markNeedsHuman,
    sweepWhatsAppAutomation,
    listOrders,
    listOrdersForContact,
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
    assembleReport,
    buildPriceSection,
    buildEnvironmentSection,
    buildInfrastructureSection,
    repairLegacyPriceComps,
    overlayCatalogueVerdict,
    isOwnCatalogue,
    askingLabel,
    pricePeriod,
    transactionKind,
    cataloguePinPrecision,
    shouldRunPinDependentImagery,
    shouldRunAreaContextImagery,
    PIN_PRECISION_NOTE,
    firstSentence,
    tidyAdvertArea,
    sellerForSearch,
    readableVerifyUrl,
    sanitizeCustomerText,
    L1_FOOTER,
    normalizeL1FeedbackInput,
    saveL1Feedback,
    getL1Feedback,
    listL1Feedback,
    l1FeedbackPublicSummary,
};
