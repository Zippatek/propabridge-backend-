/**
 * First-class L1 customer-report blocks (complaint-led, Sep 2026).
 *
 * Pure functions. Honesty rules:
 *  - Never claim a double sale, a clean title, AGIS, or title insurance.
 *  - Missing file number = Requires legal/title confirmation.
 *  - Overlapping pins / duplicate adverts are a reason to slow down, not proof.
 *  - No "complete peace of mind". No model names. No hashes in customer copy.
 */

'use strict';

const { namesLooselyMatch } = require('./documentOcr');

const SURVEY_MISMATCH_M = 400;

const LAWYER_SEARCHES = [
    'Land-registry title search in your name — who legally owns this land.',
    'Whether the land is under government acquisition, committed, or in a right-of-way.',
    'Any court case, mortgage, caveat, or family claim attached to the land.',
    'Whether the person collecting your money is the person entitled to sell.',
];

const LAWYER_INTRO =
    'We can introduce an independent Nigerian property lawyer. They do not work for the seller. They are not Propabridge. They will charge their own fee.';

const LAWYER_L2 =
    'A person at the pin reduces physical uncertainty — who is on site, and whether the gate matches. It still does not perfect title.';

const DOUBLE_SALE_LIMIT =
    'We cannot prove the plot was not sold twice. A lawyer must search the registry.';

const NO_DOCS_ASK =
    'No title documents were attached to this order.';

const PERSONAL_ACCOUNT_RE =
    /\b(personal account|pay into my|send to my account|my opay|my palmpay|my moniepoint|pay me directly)\b/i;
const WHATSAPP_ONLY_RE =
    /\b(whatsapp only|only on whatsapp|no office|contact (me )?on whatsapp|wa\.me\/)\b/i;
const URGENCY_48H_RE =
    /\b(48\s*-?\s*hours?|another buyer|price (goes|going|will go) up|pay (today|now|immediately)|last plot|closing (today|tomorrow)|urgent sale|today only)\b/i;
const DOUBLE_SALE_NEWS_RE =
    /\b(sold twice|double sale|double allocation|sold to (two|2|multiple|several|many)|resold|same plot sold)\b/i;

function haversineMeters(lat1, lng1, lat2, lng2) {
    const toRad = (d) => (Number(d) * Math.PI) / 180;
    const R = 6371000;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function dmsToDecimal(d, m, s, hemi) {
    const sign = /[sw]/i.test(String(hemi || '')) ? -1 : 1;
    const deg = Number(d) + Number(m || 0) / 60 + Number(s || 0) / 3600;
    return Number.isFinite(deg) ? sign * deg : null;
}

/**
 * Pull a lat/lng from OCR JSON or free text (decimal or DMS).
 * Nigerian survey sheets often print N/E degrees.
 */
function parseSurveyCoordinates(input) {
    if (!input) return null;
    if (typeof input === 'object') {
        const lat = Number(input.lat ?? input.latitude);
        const lng = Number(input.lng ?? input.longitude ?? input.lon);
        if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
            return { lat, lng, raw: input.raw || `${lat}, ${lng}` };
        }
        if (input.raw) return parseSurveyCoordinates(input.raw);
        return null;
    }
    const text = String(input);
    const dec = text.match(/(-?\d{1,2}\.\d+)\s*[,;\s]\s*(-?\d{1,3}\.\d+)/);
    if (dec) {
        const lat = Number(dec[1]);
        const lng = Number(dec[2]);
        if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return { lat, lng, raw: dec[0] };
    }
    const dms = text.match(
        /(\d{1,2})\s*[°]\s*(\d{1,2})\s*['′]\s*(\d{1,2}(?:\.\d+)?)\s*["″]?\s*([NS])\s*[,;\s]+(\d{1,3})\s*[°]\s*(\d{1,2})\s*['′]\s*(\d{1,2}(?:\.\d+)?)\s*["″]?\s*([EW])/i
    );
    if (dms) {
        const lat = dmsToDecimal(dms[1], dms[2], dms[3], dms[4]);
        const lng = dmsToDecimal(dms[5], dms[6], dms[7], dms[8]);
        if (lat != null && lng != null) return { lat, lng, raw: dms[0] };
    }
    return null;
}

function tidyAdvertArea(raw) {
    let s = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!s) return null;
    s = s.replace(/^(houses?|block of flats|apartments?|flats?|lands?|plots?)\s+/gi, '');
    s = s.replace(/\b\d{5,}\b/g, '');
    s = s.replace(/\b(for sale|for rent|to let|main)\b/gi, '');
    s = s.replace(
        /\b(exquisite|luxury|brand new|newly built|open[- ]plan( kitchen)?|fully detached|semi[- ]detached|with open plan kitchen)\b/gi,
        ''
    );
    s = s.replace(/\s+/g, ' ').trim();
    const district = s.match(/\b([A-Za-z][A-Za-z-]{2,40}\s+District)\b/);
    const city = s.match(/\b(Abuja|Lagos|Port Harcourt|Kano|Ibadan|FCT)\b/i);
    if (district) {
        const d = district[1].replace(/\s+/g, ' ').trim();
        const c = city ? city[1] : null;
        if (c && !new RegExp(c, 'i').test(d)) return `${d}, ${c}`;
        return d;
    }
    return s || String(raw).trim();
}

function inferNigerianCity(text) {
    const s = String(text || '');
    if (!s.trim()) return null;
    if (
        /\b(lekki|ikoyi|ajah|ikeja|yaba|surulere|victoria island|banana island|oniru|osborne|sangotedo|magodo|gbagada|maryland|festac|apapa|lagos island|chevron|lekki phase)\b/i.test(
            s
        ) ||
        /\blagos\b/i.test(s)
    ) {
        return 'Lagos';
    }
    if (
        /\b(maitama|asokoro|gwarinpa|wuse|garki|jabi|katampe|lokogoma|lugbe|kubwa|guzape|mabushi|wuye|jahi|apo|abuja|fct)\b/i.test(
            s
        )
    ) {
        return 'Abuja';
    }
    if (/\b(port harcourt|portharcourt)\b/i.test(s)) return 'Port Harcourt';
    return null;
}

function extractPaymentSignals(text) {
    const blob = String(text || '');
    return {
        personal_account: PERSONAL_ACCOUNT_RE.test(blob),
        whatsapp_only: WHATSAPP_ONLY_RE.test(blob),
        urgency_48h: URGENCY_48H_RE.test(blob),
    };
}

function matchLabel(ok) {
    if (ok === true) return 'yes';
    if (ok === false) return 'no';
    return 'unread';
}

function fileNumberMatch(value) {
    return value ? 'present' : 'missing';
}

function plotMatches(onPaper, advertised) {
    if (!onPaper || !advertised) return 'unread';
    const a = String(onPaper).toLowerCase();
    const b = String(advertised).toLowerCase();
    if (a === b) return 'yes';
    const tokens = a.split(/[\s,/.-]+/).filter((t) => t.length > 2);
    if (tokens.some((t) => b.includes(t))) return 'yes';
    return 'no';
}

function firstCompleteDoc(documents) {
    const list = (documents && documents.documents) || [];
    return list.find((d) => d.status === 'complete') || null;
}

function isSurveyDoc(doc) {
    if (!doc) return false;
    const kind = String(doc.document_kind || '').toLowerCase();
    return /survey/.test(kind);
}

function hasSurveyUpload(documents) {
    const list = (documents && documents.documents) || [];
    return list.some((d) => isSurveyDoc(d) || d.coordinates || d.coordinate_text);
}

/**
 * 3-row OCR table vs seller / advert. Missing file number is a hard legal ask.
 */
function buildDocumentTable({ documents, row, listing, sellerName }) {
    const seller =
        sellerName !== undefined
            ? String(sellerName || '').trim() || '—'
            : String((row && row.seller_name) || (row && row.seller_details) || '').trim() || '—';
    const advertised =
        String(
            (listing && (listing.address || listing.area || listing.title)) ||
                row.estate_name ||
                row.location_text ||
                ''
        ).trim() || '—';

    if (!documents || documents.status === 'no_documents') {
        return {
            key: 'documents',
            label: 'Documents you uploaded',
            status: 'Requires legal/title confirmation',
            uploaded: false,
            ask: NO_DOCS_ASK,
            rows: [],
            holder_mismatch: false,
            missing_file_number: true,
            text: `${NO_DOCS_ASK} Nothing on paper was compared to the advert.`,
        };
    }

    const doc = firstCompleteDoc(documents);
    if (!doc) {
        return {
            key: 'documents',
            label: 'Documents you uploaded',
            status: 'Could not verify',
            uploaded: true,
            ask: null,
            rows: [],
            holder_mismatch: false,
            missing_file_number: Boolean(documents.missing_file_number),
            text: 'Documents were uploaded but the text could not be read in this pass. This is a text comparison only, not a registry confirmation.',
        };
    }

    const holder = doc.title_holder_name || null;
    const fileNo = doc.title_file_no || null;
    const plot = doc.plot_number || doc.plot_description || doc.address_text || null;
    const holderOk = namesLooselyMatch(holder, seller === '—' ? '' : seller);
    const plotOk = plotMatches(plot, advertised === '—' ? '' : advertised);
    const fileState = fileNumberMatch(fileNo);
    const holderMismatch = holderOk === false;

    const rows = [
        {
            field: 'Holder name',
            on_paper: holder || 'unread',
            told_us: seller,
            match: matchLabel(holderOk),
        },
        {
            field: 'File / C of O no.',
            on_paper: fileNo || 'missing',
            told_us: '—',
            match: fileState,
        },
        {
            field: 'Plot no. / description',
            on_paper: plot || 'unread',
            told_us: advertised,
            match: plotOk,
        },
    ];

    const bits = [];
    if (holderMismatch) {
        bits.push(
            `The name on the paper (${holder}) is not the name you gave as the seller. This is a string compare, not a registry confirmation.`
        );
    }
    if (fileState === 'missing') {
        bits.push('No land file number is visible on what you uploaded.');
    }
    if (plotOk === 'no') {
        bits.push('The plot description on the paper does not match the advertised plot or estate.');
    }
    if (!bits.length) {
        bits.push(
            'We read the uploaded document as text and compared it to what you told us. That is not a stamp check and not a registry confirmation.'
        );
    }

    let status = 'Verified';
    if (fileState === 'missing' || holderMismatch) status = 'Requires legal/title confirmation';
    else if (plotOk === 'no' || documents.unreadable) status = 'Evidence found';
    else if (!holder && !fileNo && !plot) status = 'Could not verify';

    return {
        key: 'documents',
        label: 'Documents you uploaded',
        status,
        uploaded: true,
        ask: null,
        rows,
        holder_mismatch: holderMismatch,
        missing_file_number: fileState === 'missing',
        text: bits.join(' '),
    };
}

/**
 * Survey-sheet coordinates vs the geocoded advert pin.
 */
function buildSurveyVsPin({ documents, lat, lng }) {
    const surveyed = hasSurveyUpload(documents);
    const doc = ((documents && documents.documents) || []).find(
        (d) => isSurveyDoc(d) || d.coordinates || d.coordinate_text
    );
    const parsed =
        parseSurveyCoordinates(doc && (doc.coordinates || doc.coordinate_text)) ||
        parseSurveyCoordinates(doc && doc.address_text) ||
        parseSurveyCoordinates(doc && doc.plot_description);

    if (!surveyed && !parsed) {
        return {
            key: 'survey_chart',
            label: 'Survey coordinates vs map pin',
            status: 'Could not verify',
            checklist_state: 'not_run',
            checklist_note: 'No survey uploaded',
            distance_m: null,
            text: 'No survey plan was uploaded, so we did not chart coordinates against the pin. A registered surveyor must still chart this.',
        };
    }

    if (!parsed) {
        return {
            key: 'survey_chart',
            label: 'Survey coordinates vs map pin',
            status: 'Could not verify',
            checklist_state: 'attention',
            checklist_note: 'Survey uploaded — coordinates not readable',
            distance_m: null,
            text: 'A survey was uploaded but we could not read coordinates from the sheet. A registered surveyor must chart this. We did not.',
        };
    }

    if (lat == null || lng == null) {
        return {
            key: 'survey_chart',
            label: 'Survey coordinates vs map pin',
            status: 'Could not verify',
            checklist_state: 'attention',
            checklist_note: 'Survey coordinates read — no advert pin',
            distance_m: null,
            text: 'The survey text has coordinates, but we had no map pin to compare them to.',
        };
    }

    const distance_m = Math.round(haversineMeters(parsed.lat, parsed.lng, lat, lng));
    if (distance_m > SURVEY_MISMATCH_M) {
        return {
            key: 'survey_chart',
            label: 'Survey coordinates vs map pin',
            status: 'Evidence found',
            checklist_state: 'attention',
            checklist_note: `Survey text sits about ${distance_m}m from the pin`,
            distance_m,
            text: `The survey text does not sit on the pin we used (about ${distance_m}m apart). That is a known fraud pattern. A registered surveyor must chart this. We did not.`,
        };
    }

    return {
        key: 'survey_chart',
        label: 'Survey coordinates vs map pin',
        status: 'Verified',
        checklist_state: 'pass',
        checklist_note: `Survey text sits about ${distance_m}m from the pin`,
        distance_m,
        text: `The coordinates on the survey sit about ${distance_m}m from the pin we used. That is a text-to-pin compare, not a charted survey and not a registry confirmation.`,
    };
}

function buildPaymentHygiene({ row, listing, sellerName: resolvedSeller }) {
    const sellerName = String(resolvedSeller || row.seller_name || '').trim();
    const sellerPhone = String(row.seller_phone || '').trim();
    const sellerBlob = [row.seller_details, row.seller_name, row.seller_phone, row.buyer_notes]
        .filter(Boolean)
        .join(' ');
    const listingBlob = [listing && listing.description, listing && listing.title, listing && listing.claimed]
        .filter(Boolean)
        .join(' ');
    const intake = extractPaymentSignals(sellerBlob);
    const scraped = extractPaymentSignals(listingBlob);
    const listingSignals = (listing && listing.payment_signals) || {};

    const personal =
        intake.personal_account || scraped.personal_account || Boolean(listingSignals.personal_account);
    const waOnly = intake.whatsapp_only || scraped.whatsapp_only || Boolean(listingSignals.whatsapp_only);
    const urgency = intake.urgency_48h || scraped.urgency_48h || Boolean(listingSignals.urgency_48h);

    const bits = [];
    let status = 'Verified';
    const evidence = [];

    const displaySeller = sellerName || sellerPhone || (resolvedSeller !== undefined ? '' : row.seller_details);
    if (!displaySeller) {
        bits.push('No seller name or phone was supplied, so we could not check who is collecting the money.');
        status = 'Could not verify';
    } else {
        bits.push(
            sellerName && sellerPhone
                ? `Seller given as ${sellerName}, ${sellerPhone}.`
                : `Seller given as ${sellerName || sellerPhone || String(displaySeller).slice(0, 80)}.`
        );
    }

    if (personal) {
        evidence.push('personal-account ask');
        bits.push('The intake or advert asks for payment into a personal account.');
    }
    if (waOnly) {
        evidence.push('WhatsApp-only seller');
        bits.push('The seller appears WhatsApp-only — no office or company account was given.');
    }
    if (urgency) {
        evidence.push('48-hour pressure');
        bits.push('The intake or advert uses 48-hour / another-buyer pressure.');
    }

    if (evidence.length) status = 'Evidence found';
    else if (status !== 'Could not verify') {
        bits.push('We did not see a personal-account ask, a WhatsApp-only seller, or 48-hour pressure in what was sent.');
    }

    bits.push(
        'Recommend: do not pay the full price to a personal account; do not pay because of 48-hour urgency; do not treat a WhatsApp “verified” label as this check.'
    );

    return {
        key: 'payment_hygiene',
        label: 'Seller and payment hygiene',
        status,
        evidence_tags: evidence,
        text: bits.join(' '),
        sources: [],
    };
}

function doubleSaleNewsHits(sellerRisk) {
    const sources = [];
    const buckets = [sellerRisk && sellerRisk.seller, sellerRisk && sellerRisk.estate];
    for (const b of buckets) {
        for (const s of (b && b.sources) || []) {
            const blob = `${s.title || ''} ${s.snippet || ''}`;
            if (DOUBLE_SALE_NEWS_RE.test(blob) || /\b(EFCC|petition)\b/i.test(blob)) {
                sources.push(s);
            }
        }
    }
    return sources;
}

/**
 * First-class competing-claim / double-sale answer.
 * Hits are a reason to slow down. They are not proof of a second sale.
 */
function buildCompetingClaim({ dupListing, dupPins, samePhotos, sellerRisk, ownCatalogue = false }) {
    const lookedAt = [
        'other public adverts of the same beds/type/area (PropertyPro, NPC, Jiji)',
        'other Propabridge jobs within 60m of this pin',
        'the same listing photos under other agents or prices in our records',
        'seller and estate news for sold twice, petition, or EFCC',
    ];
    const bits = [];
    const sources = [];
    let concern = false;

    const dupCount = dupListing && dupListing.status === 'complete' ? Number(dupListing.count) || 0 : 0;
    if (dupListing && dupListing.status === 'complete' && dupCount > 0) {
        if (ownCatalogue) {
            bits.push(
                `There are ${dupCount} similar public advert${dupCount === 1 ? '' : 's'} in this area. On a Propabridge listing that is market context, not evidence of a double sale on this plot.`
            );
        } else {
            bits.push(
                `We found ${dupCount} other public advert${dupCount === 1 ? '' : 's'} for similar properties in this area. That is not proof it is the same plot — compare the prices and the named contact.`
            );
        }
        sources.push(...(dupListing.listings || []));
    } else if (dupListing && dupListing.status === 'complete') {
        bits.push('We did not find another public advert of this same beds/type/area in the portals we searched.');
    } else {
        bits.push('A duplicate-advert search did not complete.');
    }

    const pinCount = dupPins && dupPins.status === 'complete' ? Number(dupPins.count) || 0 : 0;
    if (dupPins && dupPins.status === 'complete' && pinCount > 0) {
        if (ownCatalogue) {
            bits.push(
                `We have already run ${pinCount} other check${pinCount === 1 ? '' : 's'} at this same pin, typically earlier jobs on this same listing. That is not a competing claim.`
            );
        } else {
            concern = true;
            bits.push(
                `We have already run a check on ${pinCount} other job${pinCount === 1 ? '' : 's'} at this same spot. That is not evidence of a double sale, but it is a reason to have your lawyer search the title carefully.`
            );
        }
    } else if (dupPins && dupPins.status === 'complete') {
        bits.push('No other Propabridge check sits within 60m of this pin.');
    }

    const photoCount = samePhotos && samePhotos.status === 'complete' ? Number(samePhotos.count) || 0 : 0;
    if (samePhotos && samePhotos.status === 'complete' && photoCount > 0) {
        const matches = samePhotos.matches || [];
        const sample = matches[0];
        // Someone else advertising our photos at their own price is a real
        // signal. Our own photos appearing on our own duplicate record is not.
        const underAnotherParty = matches.some((m) => m && (m.agency_name || m.price));
        if (ownCatalogue && !underAnotherParty) {
            bits.push(
                `The listing photos also appear on ${photoCount} other advert${photoCount === 1 ? '' : 's'} in our records. On our own stock that is a duplicate-listing note, not a double-sale finding.`
            );
        } else {
            concern = true;
            const extra = sample && (sample.agency_name || sample.price)
                ? ` One match is listed${sample.agency_name ? ` by ${sample.agency_name}` : ''}${sample.price ? ` at ${sample.price}` : ''}.`
                : '';
            bits.push(
                `The same listing photos appear on ${photoCount} other advert${photoCount === 1 ? '' : 's'} in our records, under another agent or price.${extra} That is a competing-advert signal, not proof of a second sale.`
            );
        }
    } else if (samePhotos && samePhotos.status === 'complete') {
        bits.push('These listing photos did not match another advert in our records.');
    }

    const news = doubleSaleNewsHits(sellerRisk);
    if (news.length) {
        concern = true;
        bits.push('Public reporting on this seller or estate mentions a complaint, petition, or investigation. Read the sources yourself — names repeat in Nigeria.');
        sources.push(...news);
    }

    bits.push(DOUBLE_SALE_LIMIT);
    bits.push(
        'What we did not do: land-registry search, caveat search, court search. What to do next: instruct a lawyer to search the title in your name and ask the seller, in writing, whether anyone else has paid on this plot.'
    );

    let status = 'Verified';
    if (concern) status = 'Evidence found';
    else if (!dupListing || dupListing.status !== 'complete') {
        // "A duplicate-advert search did not complete." must never read as Verified.
        status = 'Could not verify';
    } else if (samePhotos && samePhotos.status && samePhotos.status !== 'complete' && samePhotos.status !== 'not_run') {
        status = 'Could not verify';
    }

    return {
        key: 'competing_claim',
        label: 'Competing claim / double-sale',
        status,
        looked_at: lookedAt,
        cannot_prove: DOUBLE_SALE_LIMIT,
        text: bits.join(' '),
        sources: sources.filter((s) => s && s.url).slice(0, 4),
    };
}

function buildLawyerPack({ recommendL2 }) {
    return {
        title: 'Lawyer pack',
        searches: LAWYER_SEARCHES.slice(),
        intro: LAWYER_INTRO,
        l2_note: recommendL2 ? LAWYER_L2 : null,
        what_we_did_not:
            'Title and ownership sit outside this check. Instruct a Nigerian property lawyer to run a land-registry search and a court search in your own name.',
    };
}

module.exports = {
    SURVEY_MISMATCH_M,
    LAWYER_SEARCHES,
    LAWYER_INTRO,
    LAWYER_L2,
    DOUBLE_SALE_LIMIT,
    NO_DOCS_ASK,
    haversineMeters,
    parseSurveyCoordinates,
    tidyAdvertArea,
    inferNigerianCity,
    extractPaymentSignals,
    buildDocumentTable,
    buildSurveyVsPin,
    buildPaymentHygiene,
    buildCompetingClaim,
    buildLawyerPack,
    namesLooselyMatch,
};
