/**
 * Searched context for a verification report: environmental risk, infrastructure,
 * and seller / estate reputation.
 *
 * Rules this module exists to enforce:
 *  - Every claim carries a source link and a date. Nothing is asserted unsourced.
 *  - We report what was *reported*. We never issue a flood-zone determination, a
 *    fraud finding, or a security rating of our own.
 *  - Searches are budgeted, because a ₦50,000 job has to stay profitable.
 */

'use strict';

const { search, newsOnly, searchConfigured } = require('./webSearch');

/**
 * Electricity distribution company by state. This is public franchise
 * information, not a supply guarantee — we have no metering or billing API.
 */
const DISCO_BY_STATE = {
    abuja: 'Abuja Electricity Distribution Company (AEDC)',
    fct: 'Abuja Electricity Distribution Company (AEDC)',
    nasarawa: 'Abuja Electricity Distribution Company (AEDC)',
    niger: 'Abuja Electricity Distribution Company (AEDC)',
    kogi: 'Abuja Electricity Distribution Company (AEDC)',
    kaduna: 'Kaduna Electric',
    kebbi: 'Kaduna Electric',
    sokoto: 'Kaduna Electric',
    zamfara: 'Kaduna Electric',
    lagos: 'Eko or Ikeja Electric, depending on the exact address',
    kano: 'Kano Electricity Distribution Company (KEDCO)',
    rivers: 'Port Harcourt Electricity Distribution (PHED)',
    oyo: 'Ibadan Electricity Distribution Company (IBEDC)',
    ogun: 'Ibadan Electricity Distribution Company (IBEDC)',
};

const MINNA_HINT = /minna/i;

function discoForLocation({ city, area, address }) {
    const blob = `${city || ''} ${area || ''} ${address || ''}`.toLowerCase();
    if (MINNA_HINT.test(blob)) return DISCO_BY_STATE.niger;
    for (const [state, disco] of Object.entries(DISCO_BY_STATE)) {
        if (new RegExp(`\\b${state}\\b`).test(blob)) return disco;
    }
    return null;
}

/** Trim a place string to something Google will actually match on. */
function placeQuery(area, city) {
    const a = String(area || '')
        .replace(/\b(district|abuja|fct|federal capital territory|nigeria)\b/gi, '')
        .replace(/[^\w\s'-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const c = String(city || '').trim();
    if (!a) return c || null;
    return c && !new RegExp(c, 'i').test(a) ? `${a} ${c}` : a;
}

/**
 * Ask Nova whether each headline is genuinely about this place/subject.
 * Falls back to a keyword test — never blocks the report.
 */
async function filterRelevant(subject, results) {
    const items = (results || []).slice(0, 10);
    if (!items.length) return [];
    const { bedrockConfigured, converseJson } = require('./bedrock');
    if (!bedrockConfigured()) return keywordFilter(subject, items);
    try {
        const listed = items.map((r, i) => `${i}. ${r.title} — ${r.snippet}`).join('\n');
        const out = await converseJson({
            prompt: `Subject: "${subject}" (a place, estate, person, or company in Nigeria).

Headlines:
${listed}

Which headlines are genuinely about this exact subject, rather than a coincidental name match or an unrelated place?

Return ONLY JSON: {"relevant":[<indexes>]}
Be strict. If a headline is about a different town, a different estate, or a different person with a similar name, exclude it.`,
            tier: 'text',
            temperature: 0,
            maxTokens: 200,
        });
        const idx = Array.isArray(out.relevant) ? out.relevant : [];
        const picked = idx.map((i) => items[Number(i)]).filter(Boolean);
        return picked.length ? picked : [];
    } catch {
        return keywordFilter(subject, items);
    }
}

function keywordFilter(subject, items) {
    const tokens = String(subject || '')
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => t.length > 3);
    if (!tokens.length) return [];
    return items.filter((r) => {
        const blob = `${r.title} ${r.snippet}`.toLowerCase();
        return tokens.some((t) => blob.includes(t));
    });
}

function citation(r) {
    return { title: r.title, url: r.link, source: r.source, date: r.date || null };
}

/**
 * Flooding, erosion and demolition reporting for this specific area.
 * Demolition on drainage or setback is an Abuja-specific buyer risk.
 */
async function areaRiskNews({ area, city, budget }) {
    if (!searchConfigured()) return { status: 'not_run', note: 'search not configured' };
    const place = placeQuery(area, city);
    if (!place) return { status: 'not_run', note: 'no area supplied' };

    const [flood, demolition] = await Promise.all([
        search(`"${place}" flood OR flooding OR erosion`, { budget, num: 6 }),
        search(`"${place}" demolition OR demolished OR "building approval" FCTA OR government`, {
            budget,
            num: 6,
        }),
    ]);

    const floodHits = await filterRelevant(place, newsOnly(flood.results));
    const demoHits = await filterRelevant(place, newsOnly(demolition.results));

    return {
        status: 'complete',
        place,
        flood: { count: floodHits.length, sources: floodHits.slice(0, 3).map(citation) },
        demolition: { count: demoHits.length, sources: demoHits.slice(0, 3).map(citation) },
        searched: [flood.query, demolition.query],
    };
}

/**
 * Reputation search on whoever is collecting the money, and on the estate or
 * developer behind it.
 */
async function sellerRiskNews({ seller, agency, estate, city, budget }) {
    if (!searchConfigured()) return { status: 'not_run', note: 'search not configured' };
    const person = [seller, agency].filter(Boolean).join(' ').trim();
    const place = placeQuery(estate, city);
    if (!person && !place) return { status: 'not_run', note: 'no seller or estate supplied' };

    const jobs = [];
    if (person) {
        jobs.push(
            search(
                `"${person}" property fraud OR scam OR EFCC OR "court case" OR petition OR "sold twice" OR "double allocation"`,
                {
                    budget,
                    num: 6,
                }
            )
        );
    }
    if (place) {
        jobs.push(
            search(
                `"${place}" estate abandoned OR petition OR revoked OR sealed OR "land dispute" OR "sold twice" OR "double sale"`,
                {
                    budget,
                    num: 6,
                }
            )
        );
    }
    const done = await Promise.all(jobs);

    let personHits = [];
    let estateHits = [];
    let i = 0;
    if (person) {
        personHits = await filterRelevant(person, newsOnly(done[i].results));
        i += 1;
    }
    if (place) {
        estateHits = await filterRelevant(place, newsOnly(done[i].results));
    }

    return {
        status: 'complete',
        seller_subject: person || null,
        estate_subject: place || null,
        seller: { count: personHits.length, sources: personHits.slice(0, 3).map(citation) },
        estate: { count: estateHits.length, sources: estateHits.slice(0, 3).map(citation) },
        searched: done.map((d) => d.query),
    };
}

/**
 * Is the same property advertised elsewhere, by another agent or at another price?
 * This is the closest honest signal we can produce toward the double-selling fear —
 * it evidences duplicate advertising, never a duplicate sale.
 */
function looksLikeListingDetail(url) {
    const u = String(url || '');
    if (/showtype|\/property-for-rent\/house\/in\/|\/for-rent\/houses\/[^/]+\/[^/]+\/showtype/i.test(u)) {
        return false;
    }
    if (/\/for-rent\/houses\/?(\?|$)/i.test(u)) return false;
    return true;
}

async function duplicateListingSearch({ listing, area, city, budget, sourceHost }) {
    if (!searchConfigured()) return { status: 'not_run', note: 'search not configured' };
    const beds = listing && listing.bedrooms;
    const type = (listing && listing.property_type) || null;
    const intent =
        listing && listing.listing_type === 'sale'
            ? 'for sale'
            : listing && listing.listing_type === 'rent'
              ? 'for rent'
              : null;
    const place = placeQuery(area, city);
    if (!place || (!beds && !type)) return { status: 'not_run', note: 'not enough listing detail' };

    const q = [beds ? `${beds} bedroom` : null, type, intent, place, 'site:propertypro.ng OR site:nigeriapropertycentre.com OR site:jiji.ng']
        .filter(Boolean)
        .join(' ');
    const res = await search(q, { budget, num: 8 });
    const others = (res.results || []).filter((r) => {
        if (sourceHost && r.source === sourceHost) return false;
        return looksLikeListingDetail(r.url || r.link);
    });

    return {
        status: 'complete',
        count: others.length,
        listings: others.slice(0, 4).map(citation),
        searched: [res.query],
    };
}

/**
 * Live public asking prices for the same kind of property in the same area.
 * Only used to widen a thin internal comparable set — labelled as asking prices.
 */
const RENT_WORDING = /\bfor rent\b|\brent(al|ing)?\b|\bto let\b|\bletting\b|\bper\s*(annum|year|month)\b|\/\s*(year|yr|annum|month|mo)\b|\bp\.?a\.?\b|\bannually\b|\byearly\b|\bmonthly\b/i;
const SALE_WORDING = /\bfor sale\b|\boutright\b|\bsale price\b|\bbuy\b|\bselling\b/i;

/** 'rent' | 'sale' | null, read off a search result's own wording. */
function resultKind(blob) {
    const rent = RENT_WORDING.test(blob);
    const sale = SALE_WORDING.test(blob);
    if (rent && !sale) return 'rent';
    if (sale && !rent) return 'sale';
    return null;
}

/**
 * Live public asking prices for the same kind of property in the same area.
 * Only used to widen a thin internal comparable set — labelled as asking prices.
 *
 * A rent figure and a sale figure are different units. Mixing them once produced
 * a "95% below the market" scam warning on a ₦15m/year rental, so every sample
 * must state its own transaction type and match the subject listing. When the
 * subject's own type is unknown we refuse to build a band rather than assume
 * sale.
 */
async function publicCompsSearch({ listing, area, city, budget }) {
    if (!searchConfigured()) return { status: 'not_run', note: 'search not configured' };
    const place = placeQuery(area, city);
    const beds = listing && listing.bedrooms;
    const type = (listing && listing.property_type) || 'house';
    const wanted =
        listing && listing.listing_type === 'sale'
            ? 'sale'
            : listing && listing.listing_type === 'rent'
              ? 'rent'
              : null;
    if (!place) return { status: 'not_run', note: 'no area supplied' };
    if (!wanted) {
        return {
            status: 'not_run',
            intent: null,
            type_match: false,
            note: 'advert does not state whether it is a sale or a rental, so no price band was built',
        };
    }

    const intent = wanted === 'rent' ? 'for rent' : 'for sale';
    const period = wanted === 'rent' ? (listing.price_period === 'month' ? 'per month' : 'per annum') : '';
    const q = `${beds ? `${beds} bedroom ` : ''}${type} ${intent} ${period} ${place} price propertypro OR nigeriapropertycentre`
        .replace(/\s+/g, ' ')
        .trim();
    const res = await search(q, { budget, num: 8 });

    const prices = [];
    let discardedWrongType = 0;
    for (const r of res.results || []) {
        const blob = `${r.title} ${r.snippet}`;
        const kind = resultKind(blob);
        // Unknown-type results are dropped too: an untyped naira figure is what
        // caused the rent-vs-sale mix-up in the first place.
        if (kind !== wanted) {
            discardedWrongType += 1;
            continue;
        }
        const m = blob.match(/(?:₦|N|NGN)\s?([\d,]{5,})/i);
        if (!m) continue;
        const n = Number(m[1].replace(/,/g, ''));
        if (Number.isFinite(n) && n >= 100000) {
            prices.push({ price_ngn: n, transaction_type: kind, ...citation(r) });
        }
    }
    prices.sort((a, b) => a.price_ngn - b.price_ngn);

    return {
        status: 'complete',
        intent: wanted,
        type_match: prices.length > 0,
        count: prices.length,
        discarded_wrong_type: discardedWrongType,
        median_ngn: prices.length ? prices[Math.floor(prices.length / 2)].price_ngn : null,
        low_ngn: prices.length ? prices[0].price_ngn : null,
        high_ngn: prices.length ? prices[prices.length - 1].price_ngn : null,
        samples: prices.slice(0, 5),
        searched: [res.query],
        note:
            wanted === 'rent'
                ? 'Public rental asking prices, not sold prices. Rent only — sale adverts were discarded.'
                : 'Public sale asking prices, not sold prices. Sale only — rental adverts were discarded.',
    };
}

module.exports = {
    DISCO_BY_STATE,
    discoForLocation,
    placeQuery,
    areaRiskNews,
    sellerRiskNews,
    duplicateListingSearch,
    publicCompsSearch,
    filterRelevant,
};
