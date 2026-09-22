/**
 * Serper.dev Google Search for verification reports (the same key Radar uses).
 *
 * Every searched claim on a paid report has to carry a source link, so this
 * returns titles, dates and URLs and nothing invented. There is a hard per-order
 * budget: a ₦50,000 job must not be able to spend an unbounded number of credits.
 *
 * Do not gate this module on radar_prospecting_enabled. That flag is for
 * scheduled Radar lead-finding only. Paid L1 report search must keep working.
 */

'use strict';

/** Serper bills one credit per query. Keep a paid report's search cost trivial. */
const DEFAULT_BUDGET = 6;

function serperKey() {
    return (process.env.SERPER_API_KEY || process.env.RADAR_SERPER_API_KEY || '').trim();
}

function searchConfigured() {
    return Boolean(serperKey());
}

/**
 * A budget shared across every search a single order performs.
 * @param {number} [max]
 */
function createSearchBudget(max = DEFAULT_BUDGET) {
    return { max, used: 0, queries: [] };
}

/**
 * One Google query via Serper.
 *
 * @param {string} query
 * @param {{ budget?: object, num?: number, timeoutMs?: number, recentOnly?: boolean }} [opts]
 * @returns {Promise<{ query: string, results: {title,link,snippet,date,source}[], status: string }>}
 */
async function search(query, { budget, num = 5, timeoutMs = 12000 } = {}) {
    const q = String(query || '').trim();
    if (!q) return { query: q, results: [], status: 'skipped' };
    const key = serperKey();
    if (!key) return { query: q, results: [], status: 'not_configured' };
    if (budget) {
        if (budget.used >= budget.max) return { query: q, results: [], status: 'budget_exhausted' };
        budget.used += 1;
        budget.queries.push(q);
    }

    try {
        const res = await fetch('https://google.serper.dev/search', {
            method: 'POST',
            headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
            body: JSON.stringify({ q, num, gl: 'ng', hl: 'en' }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return { query: q, results: [], status: `http_${res.status}` };
        const data = await res.json();
        const results = (data.organic || []).slice(0, num).map((r) => ({
            title: String(r.title || '').slice(0, 200),
            link: String(r.link || ''),
            snippet: String(r.snippet || '').slice(0, 320),
            date: r.date || null,
            source: hostOf(r.link),
        }));
        return { query: q, results, status: 'ok' };
    } catch (e) {
        return { query: q, results: [], status: `error:${String(e.message).slice(0, 80)}` };
    }
}

function hostOf(link) {
    try {
        return new URL(String(link)).hostname.replace(/^www\./, '');
    } catch {
        return null;
    }
}

/** Domains we are willing to cite as reporting on a Nigerian place or person. */
const CREDIBLE_NEWS = [
    'premiumtimesng.com',
    'punchng.com',
    'thecable.ng',
    'thenationonlineng.net',
    'vanguardngr.com',
    'dailytrust.com',
    'thisdaylive.com',
    'channelstv.com',
    'guardian.ng',
    'leadership.ng',
    'businessday.ng',
    'sunnewsonline.com',
    'tribuneonlineng.com',
    'nairametrics.com',
    'legit.ng',
    'saharareporters.com',
    'dailypost.ng',
    'efcc.gov.ng',
    'nan.ng',
];

function isCredibleNews(result) {
    const h = String(result.source || '');
    return CREDIBLE_NEWS.some((d) => h === d || h.endsWith(`.${d}`));
}

/** Keep social/video noise out of a paid report's risk section. */
function newsOnly(results) {
    return (results || []).filter(isCredibleNews);
}

module.exports = {
    DEFAULT_BUDGET,
    searchConfigured,
    createSearchBudget,
    search,
    newsOnly,
    isCredibleNews,
    hostOf,
};

async function lensSearch(imageUrl, { budget, timeoutMs = 12000 } = {}) {
    if (!imageUrl) return { results: [], status: 'skipped' };
    const key = serperKey();
    if (!key) return { results: [], status: 'not_configured' };
    if (budget) {
        if (budget.used >= budget.max) return { results: [], status: 'budget_exhausted' };
        budget.used += 1;
        budget.queries.push(`[Lens] ${imageUrl}`);
    }

    try {
        const res = await fetch('https://image.serper.dev/lens', {
            method: 'POST',
            headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: imageUrl, hl: 'en' }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return { results: [], status: `http_${res.status}` };
        const data = await res.json();
        const results = (data.visualMatches || []).slice(0, 5).map((r) => ({
            title: String(r.title || '').slice(0, 200),
            link: String(r.link || ''),
            source: hostOf(r.link),
        }));
        return { results, status: 'ok' };
    } catch (e) {
        return { results: [], status: `error:${String(e.message).slice(0, 80)}` };
    }
}

async function placesSearch(query, { budget, num = 3, timeoutMs = 12000 } = {}) {
    const q = String(query || '').trim();
    if (!q) return { query: q, results: [], status: 'skipped' };
    const key = serperKey();
    if (!key) return { query: q, results: [], status: 'not_configured' };
    if (budget) {
        if (budget.used >= budget.max) return { query: q, results: [], status: 'budget_exhausted' };
        budget.used += 1;
        budget.queries.push(`[Places] ${q}`);
    }

    try {
        const res = await fetch('https://google.serper.dev/places', {
            method: 'POST',
            headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
            body: JSON.stringify({ q, gl: 'ng', hl: 'en' }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return { query: q, results: [], status: `http_${res.status}` };
        const data = await res.json();
        const results = (data.places || []).slice(0, num).map((r) => ({
            title: String(r.title || '').slice(0, 200),
            address: String(r.address || ''),
            latitude: r.latitude || null,
            longitude: r.longitude || null,
        }));
        return { query: q, results, status: 'ok' };
    } catch (e) {
        return { query: q, results: [], status: `error:${String(e.message).slice(0, 80)}` };
    }
}

module.exports.lensSearch = lensSearch;
module.exports.placesSearch = placesSearch;
