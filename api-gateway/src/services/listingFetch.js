/**
 * Public listing URL → claimed facts for paid Property Verification.
 * Best-effort HTML fetch; slug parsing always runs so a PropertyPro link
 * still yields beds / rent / area when the host is slow or blocked.
 */

'use strict';

const https = require('https');
const http = require('http');

const TYPE_WORDS = [
    'penthouse',
    'maisonette',
    'townhouse',
    'bungalow',
    'terrace',
    'duplex',
    'apartment',
    'self-contain',
    'selfcontain',
    'flat',
    'house',
    'land',
    'plot',
    'office',
    'shop',
    'warehouse',
];

const INTENT_MAP = {
    'for-rent': 'rent',
    'to-let': 'rent',
    'for-let': 'rent',
    'short-let': 'rent',
    'shortlet': 'rent',
    'for-sale': 'sale',
    'for-sell': 'sale',
};

function hostLabel(host) {
    const h = String(host || '')
        .replace(/^www\./, '')
        .toLowerCase();
    if (h.includes('propertypro')) return 'PropertyPro';
    if (h.includes('nigeriapropertycentre') || h === 'npc.ng') return 'Nigeria Property Centre';
    if (h.includes('jiji')) return 'Jiji';
    if (h.includes('propabridge')) return 'Propabridge';
    if (h.includes('privateproperty')) return 'Private Property';
    return h || 'Listing';
}

function titleCase(s) {
    return String(s || '')
        .split(/\s+/)
        .filter(Boolean)
        .map((w) => (w.length <= 2 && /^(of|in|at|on)$/i.test(w) ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
        .join(' ');
}

function uniqueTokens(tokens) {
    const seen = new Set();
    const out = [];
    for (const t of tokens) {
        const k = String(t || '').toLowerCase();
        if (!k || seen.has(k)) continue;
        seen.add(k);
        out.push(t);
    }
    return out;
}

const SKIP_SLUG_WORDS = new Set([
    'bedroom',
    'bedrooms',
    'bathroom',
    'bathrooms',
    'property',
    'properties',
    'listing',
    'listings',
    'brand',
    'new',
    'at',
    'in',
    'the',
    'and',
    'for',
    'with',
    'near',
]);

function parseListingUrl(rawUrl) {
    if (!rawUrl || !/^https?:\/\//i.test(String(rawUrl))) return null;
    let u;
    try {
        u = new URL(String(rawUrl).trim());
    } catch {
        return null;
    }
    const host = u.hostname.replace(/^www\./, '');
    const parts = u.pathname.split('/').filter(Boolean);
    const slugRaw = decodeURIComponent(parts[parts.length - 1] || '');
    const slug = slugRaw.replace(/\.[a-z0-9]+$/i, '');
    const tokens = slug.split(/[-_]+/).filter(Boolean);
    const last = tokens[tokens.length - 1] || '';
    if (/^[a-z0-9]{4,10}$/i.test(last) && /\d/.test(last) && /[a-z]/i.test(last)) {
        tokens.pop();
    }
    // WordPress duplicate slugs end in -2, -3, -4. That is not a district name.
    if (/^\d{1,2}$/.test(tokens[tokens.length - 1] || '')) {
        tokens.pop();
    }

    let bedrooms = null;
    let bathrooms = null;
    let intent = null;
    let propertyType = null;
    const locationTokens = [];

    for (const part of parts) {
        const t = decodeURIComponent(part).toLowerCase();
        if (INTENT_MAP[t]) intent = INTENT_MAP[t];
    }

    for (let i = 0; i < tokens.length; i += 1) {
        const t = tokens[i].toLowerCase();
        const next = (tokens[i + 1] || '').toLowerCase();
        if (/^\d+$/.test(t) && /^bedrooms?$/.test(next)) {
            bedrooms = Number(t);
            i += 1;
            continue;
        }
        if (/^\d+$/.test(t) && /^bathrooms?$/.test(next)) {
            bathrooms = Number(t);
            i += 1;
            continue;
        }
        const pair = `${t}-${next}`;
        if (INTENT_MAP[pair]) {
            intent = INTENT_MAP[pair];
            i += 1;
            continue;
        }
        if (INTENT_MAP[t]) {
            intent = INTENT_MAP[t];
            continue;
        }
        if (TYPE_WORDS.includes(t) && !propertyType) {
            propertyType = t === 'selfcontain' ? 'self-contain' : t;
            continue;
        }
        if (SKIP_SLUG_WORDS.has(t)) continue;
        locationTokens.push(tokens[i]);
    }

    const area = titleCase(uniqueTokens(locationTokens).join(' '));
    const claimedBits = [
        bedrooms != null ? `${bedrooms}-bed` : null,
        propertyType,
        intent === 'rent' ? 'to rent' : intent === 'sale' ? 'for sale' : null,
        area ? `in ${area}` : null,
    ].filter(Boolean);

    return {
        url: u.toString(),
        host,
        source: hostLabel(host),
        slug,
        bedrooms,
        bathrooms,
        intent,
        property_type: propertyType,
        area: area || null,
        claimed: claimedBits.join(' ') || null,
    };
}

function decodeHtml(s) {
    return String(s || '')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
        .replace(/\s+/g, ' ')
        .trim();
}

function metaContent(html, key) {
    const re = new RegExp(
        `<meta[^>]+(?:property|name)=["']${key}["'][^>]*content=["']([^"']+)["']|<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${key}["']`,
        'i'
    );
    const m = String(html || '').match(re);
    return m ? decodeHtml(m[1] || m[2]) : null;
}

function extractJsonLd(html) {
    const blocks = String(html || '').match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi) || [];
    const out = [];
    for (const block of blocks) {
        const inner = block.replace(/^[\s\S]*?>/, '').replace(/<\/script>$/i, '');
        try {
            const parsed = JSON.parse(inner);
            if (Array.isArray(parsed)) out.push(...parsed);
            else if (parsed) out.push(parsed);
        } catch {
            /* ignore */
        }
    }
    return out;
}

function pickPrice(text) {
    const m = String(text || '').match(/(?:₦|NGN\s*)\s*([\d,]+(?:\.\d+)?)/i);
    if (!m) return null;
    const n = Number(m[1].replace(/,/g, ''));
    return Number.isFinite(n) && n > 0 ? n : null;
}

const SKIP_IMAGE = /logo|icon|avatar|placeholder|sprite|favicon|gravatar|css-images|\/poi\/|fullsizerender/i;
const RELATED_SOCIAL = /pinterest\.com|facebook\.com|twitter\.com|wa\.me/i;
const SIZE_SUFFIX = /-\d{2,4}x\d{2,4}(?=\.[a-z]+$)/i;

function absolutizeUrl(raw, baseUrl) {
    let u = decodeHtml(raw).replace(/&amp;/g, '&').trim();
    if (!u || RELATED_SOCIAL.test(u)) return null;
    if (u.startsWith('//')) u = `https:${u}`;
    if (!/^https?:\/\//i.test(u)) {
        try {
            u = new URL(u, baseUrl).toString();
        } catch {
            return null;
        }
    }
    return u;
}

function isListingPhotoUrl(u) {
    if (!u || !/^https?:\/\//i.test(u)) return false;
    if (SKIP_IMAGE.test(u) || RELATED_SOCIAL.test(u)) return false;
    if (!/\.(jpe?g|png|webp)(\?|$)/i.test(u.split('?')[0])) return false;
    if (/\/themes\/|\/sass\/|\/cache\//i.test(u)) return false;
    return true;
}

function canonicalPhotoUrl(u) {
    return String(u || '').replace(SIZE_SUFFIX, '');
}

function pushPhoto(images, raw, baseUrl) {
    const abs = absolutizeUrl(raw, baseUrl);
    if (!isListingPhotoUrl(abs)) return;
    const full = canonicalPhotoUrl(abs);
    if (!images.includes(full)) images.push(full);
}

function extractGalleryImages(html, baseUrl) {
    const gallery = [];
    const blob = String(html || '');
    // WP Residence / prettyPhoto: <a href=https://... rel=prettyPhoto class=prettygalery>
    const galleryRe =
        /<a\b[^>]*href=["']?([^"'\s>]+)["']?[^>]*(?:prettyPhoto|prettygalery|lightbox_trigger)|<a\b[^>]*(?:prettyPhoto|prettygalery|lightbox_trigger)[^>]*href=["']?([^"'\s>]+)/gi;
    for (const m of blob.matchAll(galleryRe)) {
        pushPhoto(gallery, m[1] || m[2], baseUrl);
    }
    if (gallery.length) return gallery.slice(0, 8);

    const fallback = [];
    const og = metaContent(blob, 'og:image') || metaContent(blob, 'twitter:image');
    if (og) pushPhoto(fallback, og, baseUrl);
    for (const m of blob.matchAll(/<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)["']/gi)) {
        pushPhoto(fallback, m[1], baseUrl);
    }
    for (const m of blob.matchAll(/<img\b[^>]*\bsrc=["']?([^"'\s>]+)/gi)) {
        pushPhoto(fallback, m[1], baseUrl);
    }
    return fallback.slice(0, 8);
}

function stripTags(s) {
    return decodeHtml(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function extractPropertyAddress(html) {
    const blob = String(html || '');
    const area =
        (blob.match(/Area:\s*(?:<[^>]+>\s*)*([A-Za-z][A-Za-z-]{1,40})/i) || [])[1] || null;
    const city =
        (blob.match(/City:\s*(?:<[^>]+>\s*)*([A-Za-z][A-Za-z-]{1,40})/i) || [])[1] || null;
    const bits = [area && decodeHtml(area).trim(), city && decodeHtml(city).trim()].filter(Boolean);
    return bits.length ? bits.join(', ') : null;
}

function inferIntentFromText(text) {
    const blob = String(text || '');
    if (/\b(for\s+sale|available for sale|buying properties|houses in sales|house[s]? in sales)\b/i.test(blob)) {
        return 'sale';
    }
    if (/\b(for\s+rent|to let|short[- ]?let)\b/i.test(blob)) return 'rent';
    return null;
}

function extractFromHtml(html, baseUrl) {
    const title =
        metaContent(html, 'og:title') ||
        metaContent(html, 'twitter:title') ||
        stripTags((String(html || '').match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1]);
    const description = metaContent(html, 'og:description') || metaContent(html, 'twitter:description');
    const images = extractGalleryImages(html, baseUrl);

    let jsonTitle = null;
    let jsonPrice = null;
    let jsonAddress = null;
    let jsonAgent = null;
    for (const node of extractJsonLd(html)) {
        const t = node['@type'] || node.type;
        const types = Array.isArray(t) ? t.map(String) : [String(t || '')];
        const isListing = types.some((x) => /product|residence|house|apartment|place|offer|realestate/i.test(x));
        if (!isListing && !node.offers && !node.name) continue;
        if (node.name) jsonTitle = String(node.name);
        const addr = node.address;
        if (typeof addr === 'string') jsonAddress = addr;
        else if (addr && typeof addr === 'object') {
            jsonAddress = [addr.streetAddress, addr.addressLocality, addr.addressRegion].filter(Boolean).join(', ');
        }
        const offers = node.offers || node;
        const price = offers.price || offers.lowPrice || node.price;
        if (price) {
            const n = Number(String(price).replace(/[^\d.]/g, ''));
            if (Number.isFinite(n) && n > 0) jsonPrice = n;
        }
        const sellerNode = node.seller || node.brand || node.offeredBy || offers.seller;
        if (sellerNode && !jsonAgent) {
            const name = typeof sellerNode === 'string' ? sellerNode : sellerNode.name;
            if (name && String(name).trim().length > 2) jsonAgent = String(name).trim();
        }
    }
    const marketedAlt = String(html || '').match(
        /Marketed\s+by[\s\S]{0,500}?<img[^>]+alt=["']([^"']{3,80})["']/i
    );
    const marketedHref = String(html || '').match(
        /Marketed\s+by[\s\S]{0,800}?<a[^>]+href=["']\/agents\/([^"'/?#]+)["']/i
    );
    const marketedText =
        String(html || '').match(/Marketed\s+by[:\s]+<[^>]+>([^<]{3,80})/i) ||
        String(html || '').match(/Marketed\s+by[:\s]+([^<\n]{3,80})/i);
    const fromHref = marketedHref
        ? titleCase(decodeURIComponent(marketedHref[1]).replace(/-\d+$/, '').replace(/-/g, ' '))
        : null;
    const agentName =
        jsonAgent ||
        (marketedAlt && decodeHtml(marketedAlt[1]).replace(/\s+/g, ' ').trim()) ||
        (marketedText && decodeHtml(marketedText[1]).replace(/\s+/g, ' ').trim()) ||
        fromHref ||
        null;

    const pageText = stripTags(String(html || '').slice(0, 20000));
    const blob = `${title || ''} ${description || ''} ${jsonTitle || ''} ${pageText}`;
    const bedM = blob.match(/(\d+)\s*(?:bed|beds|bedroom|bedrooms)\b/i);
    const bathM = blob.match(/(\d+)\s*(?:bath|baths|bathroom|bathrooms)\b/i);
    const price = jsonPrice || pickPrice(title) || pickPrice(description) || pickPrice(String(html).slice(0, 80000));
    const { extractPaymentSignals } = require('./l1ReportBlocks');
    const address = jsonAddress || extractPropertyAddress(html);

    return {
        title: decodeHtml(jsonTitle || title),
        description: decodeHtml(description),
        address,
        images: images.slice(0, 8),
        bedrooms: bedM ? Number(bedM[1]) : null,
        bathrooms: bathM ? Number(bathM[1]) : null,
        price_ngn: price,
        intent: inferIntentFromText(blob),
        payment_signals: extractPaymentSignals(blob),
        agent_name: agentName,
    };
}

function fetchHtml(url, { timeoutMs = 8000 } = {}) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (v) => {
            if (settled) return;
            settled = true;
            resolve(v);
        };
        let parsed;
        try {
            parsed = new URL(url);
        } catch {
            return done(null);
        }
        const lib = parsed.protocol === 'https:' ? https : http;
        const req = lib.get(
            url,
            {
                timeout: timeoutMs,
                headers: {
                    'User-Agent':
                        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
                    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Accept-Language': 'en-NG,en;q=0.9',
                },
            },
            (res) => {
                if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.resume();
                    return fetchHtml(new URL(res.headers.location, url).toString(), { timeoutMs }).then(done);
                }
                if (res.statusCode !== 200) {
                    res.resume();
                    return done(null);
                }
                const chunks = [];
                let size = 0;
                res.on('data', (d) => {
                    size += d.length;
                    if (size > 1_200_000) {
                        req.destroy();
                        return done(Buffer.concat(chunks).toString('utf8'));
                    }
                    chunks.push(d);
                });
                res.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
                res.on('error', () => done(null));
            }
        );
        req.on('error', () => done(null));
        req.on('timeout', () => {
            req.destroy();
            done(null);
        });
    });
}

function mergeListingFacts(urlFacts, htmlFacts) {
    const a = urlFacts || {};
    const b = htmlFacts || {};
    const bedrooms = b.bedrooms || a.bedrooms || null;
    const bathrooms = b.bathrooms || a.bathrooms || null;
    const { tidyAdvertArea } = require('./l1ReportBlocks');
    const htmlArea = tidyAdvertArea(b.address || null);
    const slugArea = tidyAdvertArea(a.area || null);
    // A fetched page address beats a URL-slug parse ("properties at guzape 4").
    const area = htmlArea || slugArea;
    const intent = a.intent || b.intent || null;
    const propertyType = a.property_type || null;
    const claimedBits = [
        bedrooms != null ? `${bedrooms}-bed` : null,
        propertyType,
        intent === 'rent' ? 'to rent' : intent === 'sale' ? 'for sale' : null,
        area ? `in ${area}` : null,
    ].filter(Boolean);
    return {
        url: a.url || null,
        source: a.source || null,
        host: a.host || null,
        title: b.title || a.claimed || null,
        description: b.description || null,
        area,
        address: b.address || area,
        bedrooms,
        bathrooms,
        intent,
        listing_type: intent === 'sale' ? 'sale' : intent === 'rent' ? 'rent' : null,
        property_type: propertyType,
        price_ngn: b.price_ngn || null,
        images: b.images || [],
        claimed: claimedBits.join(' ') || a.claimed || b.title || null,
        fetched: Boolean(b.title || (b.images && b.images.length)),
        payment_signals: b.payment_signals || null,
        agent_name: b.agent_name || null,
        pin_precision: /\b(plot|street|road|crescent|avenue|close|drive)\b/i.test(String(b.address || ''))
            ? 'address'
            : area
              ? 'area'
              : 'unknown',
    };
}

async function fetchPublicListing(rawUrl) {
    const urlFacts = parseListingUrl(rawUrl);
    if (!urlFacts) return null;
    let htmlFacts = {};
    try {
        const html = await fetchHtml(urlFacts.url);
        if (html) htmlFacts = extractFromHtml(html, urlFacts.url);
    } catch (e) {
        console.warn('[listingFetch] html skipped:', e.message);
    }
    return mergeListingFacts(urlFacts, htmlFacts);
}

module.exports = {
    hostLabel,
    parseListingUrl,
    extractFromHtml,
    extractGalleryImages,
    mergeListingFacts,
    fetchPublicListing,
};
