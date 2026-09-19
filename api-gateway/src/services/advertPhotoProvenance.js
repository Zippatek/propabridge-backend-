/**
 * Are these advert photos actually this property's photos?
 *
 * Deliberately INDEPENDENT of pin accuracy. A stolen photo set is worth
 * knowing about whether or not we managed to place the property, so this check
 * runs and reports at every precision tier — including "unresolved", where it
 * is often the only hard evidence in the report.
 *
 * Two signals, both reusing machinery we already have:
 *
 *   1. PERCEPTUAL HASH against our own records. mediaProvenance computes a
 *      dHash with sharp and findDuplicateMedia does the Hamming lookup, so a
 *      re-uploaded, re-cropped or re-compressed photo still matches. This
 *      catches the same pictures appearing under a different agent or price.
 *
 *   2. REVERSE IMAGE SEARCH on the open web via the existing Serper lens
 *      endpoint. This catches photos lifted from a developer's brochure, a
 *      foreign listing site, or a stock library.
 *
 * Framing rules:
 *   • A match is a reason to ask a question, never proof of fraud. The same
 *     photos legitimately appear when one property is listed by several
 *     agents, or re-advertised a year later.
 *   • Our own catalogue stock matching our own records is a duplicate-listing
 *     note, not a finding against anybody.
 *   • Never stamp a pasted third-party advert as safe because our own stock is.
 *   • No hashes in customer copy.
 */

'use strict';

const MAX_PHOTOS = 6;
/** dHash Hamming distance under which two images are "the same picture". */
const NEAR_DUPLICATE_HAMMING = 8;

/** Sites where a hit means very little — marketplaces echo each other. */
const LOW_SIGNAL_HOSTS = /(pinterest|facebook|instagram|x\.com|twitter|youtube|tiktok)\./i;

/** Sites that indicate the image is stock or a developer brochure. */
const STOCK_HOSTS = /(shutterstock|istockphoto|gettyimages|alamy|dreamstime|freepik|unsplash|pexels|123rf)\./i;

function hostOf(url) {
    try {
        return new URL(String(url)).hostname.replace(/^www\./, '');
    } catch {
        return null;
    }
}

async function fetchImage(url, timeoutMs = 10000) {
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) return null;
        const buf = Buffer.from(await res.arrayBuffer());
        // Guard against an HTML error page arriving with a 200.
        if (buf.length < 1024) return null;
        return buf;
    } catch {
        return null;
    }
}

/**
 * Hash each advert photo and look for the same picture in our own records.
 */
async function hashAndMatch(db, photoUrls, { listingId = null } = {}) {
    const {
        sha256Hex,
        perceptualHashFromImageBuffer,
        findDuplicateMedia,
    } = require('./mediaProvenance');

    const rows = [];
    for (const url of (photoUrls || []).slice(0, MAX_PHOTOS)) {
        const buf = await fetchImage(url);
        if (!buf) {
            rows.push({ url, status: 'unreadable' });
            continue;
        }
        let perceptualHash = null;
        try {
            perceptualHash = await perceptualHashFromImageBuffer(buf);
        } catch {
            /* a photo we cannot hash is a gap, not a finding */
        }
        const contentHash = sha256Hex(buf);

        let matches = [];
        if (db && typeof db.query === 'function') {
            try {
                matches = await findDuplicateMedia(db, {
                    contentHash,
                    perceptualHash,
                    listingId,
                    maxHamming: NEAR_DUPLICATE_HAMMING,
                });
            } catch (err) {
                if (!/relation .* does not exist/i.test(err.message)) {
                    console.warn('[advertPhotoProvenance] duplicate lookup skipped:', err.message);
                }
            }
        }
        rows.push({
            url,
            status: 'hashed',
            // Hashes stay internal. They never reach customer copy.
            _content_hash: contentHash,
            _perceptual_hash: perceptualHash,
            internal_matches: matches.length,
            match_kinds: [...new Set(matches.map((m) => m.kind))],
        });
    }
    return rows;
}

/**
 * Reverse image search the first readable photo. One call, budgeted: a
 * ₦50,000 job cannot spend unbounded search credits, and the first photo is
 * almost always the hero shot that would have been stolen.
 */
async function reverseImageSearch(photoUrls, { budget, timeoutMs = 12000 } = {}) {
    const first = (photoUrls || []).find(Boolean);
    if (!first) return { status: 'not_run', note: 'no photo available', hits: [] };
    let lensSearch;
    try {
        ({ lensSearch } = require('./webSearch'));
    } catch {
        return { status: 'not_run', note: 'search not configured', hits: [] };
    }
    const res = await lensSearch(first, { budget, timeoutMs });
    if (!res || res.status === 'skipped' || !Array.isArray(res.results)) {
        return { status: 'not_run', note: (res && res.status) || 'no result', hits: [] };
    }

    const hits = res.results
        .map((r) => ({
            title: r.title || null,
            url: r.link || r.url || null,
            host: hostOf(r.link || r.url),
        }))
        .filter((h) => h.url && h.host);

    const stock = hits.filter((h) => STOCK_HOSTS.test(h.host));
    const meaningful = hits.filter((h) => !LOW_SIGNAL_HOSTS.test(h.host) && !STOCK_HOSTS.test(h.host));

    return {
        status: 'complete',
        searched_url: first,
        total: hits.length,
        stock_hits: stock.slice(0, 3),
        hits: meaningful.slice(0, 5),
    };
}

/**
 * Build the customer-facing block.
 *
 * @param {object} input
 * @param {object} input.db
 * @param {string[]} input.photoUrls
 * @param {boolean} [input.ownCatalogue] is this our own stock, or a pasted advert?
 * @param {object} [input.budget] shared search budget
 */
async function analyzeAdvertPhotoProvenance({ db, photoUrls, ownCatalogue = false, budget, listingId } = {}) {
    const urls = (photoUrls || []).filter(Boolean);
    if (!urls.length) {
        return {
            key: 'photo_provenance',
            label: 'Are these photos really this property?',
            status: 'Could not verify',
            independent_of_pin: true,
            text: 'No advert photos were available, so we could not check whether the pictures belong to this property.',
            rows: [],
            web_hits: [],
        };
    }

    const [hashed, web] = await Promise.all([
        hashAndMatch(db, urls, { listingId }),
        reverseImageSearch(urls, { budget }),
    ]);

    const internalMatches = hashed.reduce((n, r) => n + (r.internal_matches || 0), 0);
    const unreadable = hashed.filter((r) => r.status === 'unreadable').length;
    const bits = [];
    let status = 'Verified';

    if (internalMatches > 0) {
        if (ownCatalogue) {
            bits.push(
                `These pictures also appear on ${internalMatches} other record of ours. On our own stock that is a duplicate-listing note, not a finding against anyone.`,
            );
        } else {
            status = 'Evidence found';
            bits.push(
                `The same pictures appear on ${internalMatches} other advert in our records. The same property is sometimes listed by several agents, so treat this as a question to ask rather than proof of anything: ask the seller who else is marketing it, and at what price.`,
            );
        }
    } else {
        bits.push('These pictures do not match another advert in our own records.');
    }

    if (web.status === 'complete') {
        if (web.stock_hits.length) {
            status = 'Evidence found';
            bits.push(
                `At least one of these pictures also appears on a stock-photo site. A stock image in a property advert means the photo is not of this building.`,
            );
        } else if (web.hits.length) {
            status = status === 'Verified' ? 'Evidence found' : status;
            bits.push(
                `The lead photo also appears on ${web.hits.length} other page${web.hits.length === 1 ? '' : 's'} on the open web. Open the sources and check whether they describe this same property at this same price.`,
            );
        } else {
            bits.push('A reverse image search of the lead photo did not find it published elsewhere.');
        }
    } else {
        bits.push('A reverse image search did not run for this order.');
        if (status === 'Verified') status = 'Could not verify';
    }

    if (unreadable) {
        bits.push(`${unreadable} advert photo${unreadable === 1 ? '' : 's'} could not be downloaded, so ${unreadable === 1 ? 'it was' : 'they were'} not checked.`);
    }

    bits.push(
        'This check does not depend on where the property is. It compares the pictures themselves, so it holds even when we could not place the address precisely.',
    );

    return {
        key: 'photo_provenance',
        label: 'Are these photos really this property?',
        status,
        independent_of_pin: true,
        own_catalogue: Boolean(ownCatalogue),
        internal_match_count: internalMatches,
        web_match_count: web.status === 'complete' ? web.hits.length : null,
        stock_match_count: web.status === 'complete' ? web.stock_hits.length : null,
        text: bits.join(' '),
        // Hashes deliberately omitted — internal only.
        rows: hashed.map((r) => ({
            url: r.url,
            status: r.status,
            internal_matches: r.internal_matches || 0,
        })),
        web_hits: (web.hits || []).map((h) => ({ title: h.title, url: h.url, host: h.host })),
        sources: (web.hits || []).slice(0, 4).map((h) => ({ title: h.title, url: h.url })),
    };
}

module.exports = {
    MAX_PHOTOS,
    NEAR_DUPLICATE_HAMMING,
    STOCK_HOSTS,
    LOW_SIGNAL_HOSTS,
    hostOf,
    hashAndMatch,
    reverseImageSearch,
    analyzeAdvertPhotoProvenance,
};
