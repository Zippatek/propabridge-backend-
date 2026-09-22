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
    'semi',
    'detached',
    'premium',
    'living',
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
    } else if (/^[a-z0-9]{12,}$/i.test(last) && /\d/.test(last)) {
        tokens.pop();
    }
    if (/^\d{5,}$/.test(tokens[0] || '')) tokens.shift();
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
        else if (/for-rent|to-let|short-let/.test(t)) intent = 'rent';
        else if (/for-sale|for-sell/.test(t)) intent = 'sale';
        if (/\bland\b|plots?/.test(t) && !propertyType) propertyType = 'land';
        if (/-district$/.test(t)) locationTokens.push(titleCase(t.replace(/-/g, ' ')));
        if (/^(asokoro|lugbe|lekki|gwarinpa|maitama|apo|ikoyi|ajah)$/.test(t)) {
            locationTokens.push(titleCase(t));
        }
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

function nairaMultiplier(suffix) {
    const s = String(suffix || '')
        .trim()
        .toLowerCase();
    if (/^(bn|billion)s?$/.test(s)) return 1_000_000_000;
    if (/^(m|mn|million)s?$/.test(s)) return 1_000_000;
    if (/^(k|thousand)s?$/.test(s)) return 1_000;
    return 1;
}

/** Parse ₦320M / ₦ 320,000,000 / NGN 320 million. First-digit-only match is how ₦320M became ₦320. */
function parseNairaAmounts(text) {
    const blob = String(text || '');
    const out = [];
    const push = (n, suffix, ctx) => {
        if (!Number.isFinite(n) || n <= 0) return;
        const value = n * nairaMultiplier(suffix);
        if (value <= 0) return;
        out.push({ value, ctx: String(ctx || '').toLowerCase() });
    };
    const re =
        /(?:₦|&\#8358;|NGN\s*)\s*([\d,]+(?:\.\d+)?)\s*(bn|billion|mn|million|m|k|thousand)?s?\b/gi;
    let m;
    while ((m = re.exec(blob))) {
        const raw = String(m[1]);
        const n = Number(raw.replace(/,/g, ''));
        const suffix = m[2];
        if (!suffix && !raw.includes(',') && n < 1000) continue;
        push(n, suffix, blob.slice(m.index, m.index + 48));
    }
    const compact = /(?:rent[-:\s]+)?(?:n|ngn)\s*(\d+(?:\.\d+)?)\s*(m|mn|million|k)\b/gi;
    while ((m = compact.exec(blob))) {
        push(Number(m[1]), m[2], blob.slice(m.index, m.index + 40));
    }
    return out;
}

function pickPrice(text, { sale = true } = {}) {
    const hits = parseNairaAmounts(text);
    if (!hits.length) return null;
    const min = sale ? 1_500_000 : 50_000;
    const max = 50_000_000_000;
    const plausible = hits.filter((h) => h.value >= min && h.value <= max);
    if (!plausible.length) return null;
    const annual = plausible.find((h) => /per annum|per year|\/\s*year|\/yr|p\.?\s*a\.?/i.test(h.ctx));
    if (annual) return annual.value;
    const monthly = plausible.find((h) => /per month|\/\s*month|\/mo\b/i.test(h.ctx));
    if (monthly) return monthly.value;
    const outright = plausible.find((h) => /outright|sale price|for sale/i.test(h.ctx));
    if (outright && sale) return outright.value;
    return plausible[0].value;
}

function usablePageCoord(lat, lng) {
    const a = Number(lat);
    const b = Number(lng);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    if (a === 0 && b === 0) return null;
    if (Math.abs(a) > 90 || Math.abs(b) > 180) return null;
    return { lat: a, lng: b };
}

/**
 * Pull a plot pin from third-party listing HTML when present: JSON-LD geo,
 * Google Maps links/embeds, marker fields, data-lat attributes, WhatsApp/maps q=.
 * Does not geocode a district name — only coordinates that were already on the page.
 */
function extractListingPin(html) {
    const blob = String(html || '');
    const take = (lat, lng) => usablePageCoord(lat, lng);

    const patterns = [
        /marker_lat(?:&quot;|")\s*:\s*(?:&quot;|")(-?\d+\.\d+)(?:&quot;|")[\s\S]{0,180}?marker_lng(?:&quot;|")\s*:\s*(?:&quot;|")(-?\d+\.\d+)/i,
        /["']latitude["']\s*[:=]\s*["']?(-?\d+\.\d+)["']?[\s\S]{0,120}["']longitude["']\s*[:=]\s*["']?(-?\d+\.\d+)/i,
        /["']lat["']\s*:\s*["']?(-?\d+\.\d+)["']?[\s\S]{0,80}["']lng["']\s*:\s*["']?(-?\d+\.\d+)/i,
        /data-lat=["'](-?\d+\.\d+)["'][^>]*data-l(?:ng|on)=["'](-?\d+\.\d+)["']/i,
        /data-latitude=["'](-?\d+\.\d+)["'][^>]*data-longitude=["'](-?\d+\.\d+)["']/i,
        /google\.com\/maps\/@(-?\d+\.\d+),(-?\d+\.\d+)/i,
        /google\.com\/maps\?q=(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/i,
        /maps\.google\.com\/(?:maps\?)?(?:.*[?&])?(?:q|ll|query)=(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/i,
        /maps\.app\.goo\.gl[^"'<\s]*[?&]q=(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/i,
        /[?&](?:q|query|ll|center)=(-?\d+\.\d+)%2C(-?\d+\.\d+)/i,
        /q=loc:(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/i,
        /api\.whatsapp\.com\/send[^"'<\s]*[?&]text=[^"'<\s]*(-?\d+\.\d+)%2C(-?\d+\.\d+)/i,
    ];
    for (const re of patterns) {
        const m = blob.match(re);
        if (!m) continue;
        const pin = take(m[1], m[2]);
        if (pin) return pin;
    }
    // Google embed: !2d<lng>!3d<lat>
    const embed = blob.match(/!2d(-?\d+\.\d+)!3d(-?\d+\.\d+)/);
    if (embed) {
        const pin = take(embed[2], embed[1]);
        if (pin) return pin;
    }
    return { lat: null, lng: null };
}

function coordsFromJsonLd(node) {
    if (!node || typeof node !== 'object') return { lat: null, lng: null };
    const geo = node.geo || {};
    const addr = node.address && typeof node.address === 'object' ? node.address : {};
    const lat = Number(geo.latitude ?? geo.lat ?? addr.lat ?? addr.latitude);
    const lng = Number(geo.longitude ?? geo.lng ?? geo.lon ?? addr.lng ?? addr.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
    return { lat: null, lng: null };
}

const SKIP_IMAGE =
    /logo|icon|avatar|placeholder|sprite|favicon|gravatar|css-images|\/poi\/|fullsizerender|marker\.jpg|privacy-by-pro|cropped-aceintel|launcher-icon|\/profiles\/|\/thumbs\/|\/branded\//i;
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
    if (/\/themes\/|\/sass\/|\/cache\/|\/assets\//i.test(u)) return false;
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

function extractNpcGallery(html, baseUrl) {
    const id =
        (String(baseUrl || '').match(/\/(\d{5,})-/) || [])[1] ||
        (String(html || '').match(/properties\/images\/(\d{5,})\//) || [])[1];
    if (!id) return [];
    const names = [];
    const re = /([0-9a-f]{12,}-[a-z0-9-]*for-(?:rent|sale)[a-z0-9-]*)/gi;
    for (const m of String(html || '').matchAll(re)) {
        if (!names.includes(m[1])) names.push(m[1]);
    }
    const out = [];
    for (const name of names) {
        pushPhoto(out, `https://images.nigeriapropertycentre.com/properties/images/${id}/${name}.webp`, baseUrl);
    }
    return out;
}

function extractGalleryImages(html, baseUrl) {
    const gallery = [];
    const blob = String(html || '');
    for (const u of extractNpcGallery(html, baseUrl)) {
        if (!gallery.includes(u)) gallery.push(u);
    }
    const galleryRe =
        /<a\b[^>]*href=["']?([^"'\s>]+)["']?[^>]*(?:prettyPhoto|prettygalery|lightbox_trigger)|<a\b[^>]*(?:prettyPhoto|prettygalery|lightbox_trigger)[^>]*href=["']?([^"'\s>]+)/gi;
    for (const m of blob.matchAll(galleryRe)) {
        pushPhoto(gallery, m[1] || m[2], baseUrl);
    }
    for (const m of blob.matchAll(/(?:data-src|data-lazy|data-lazy-src|srcset|\{data-lazy)=["']([^"'\s>]+\.(?:jpe?g|png|webp))/gi)) {
        pushPhoto(gallery, m[1], baseUrl);
    }
    if (gallery.length) return preferGalleryPhotos(gallery, baseUrl).slice(0, 8);

    const fallback = [];
    const og = metaContent(blob, 'og:image') || metaContent(blob, 'twitter:image');
    if (og) pushPhoto(fallback, og, baseUrl);
    for (const m of blob.matchAll(/<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)["']/gi)) {
        pushPhoto(fallback, m[1], baseUrl);
    }
    for (const m of blob.matchAll(/<img\b[^>]*\bsrc=["']?([^"'\s>]+)/gi)) {
        pushPhoto(fallback, m[1], baseUrl);
    }
    return preferGalleryPhotos(fallback, baseUrl).slice(0, 8);
}

function preferGalleryPhotos(images, baseUrl) {
    const list = images || [];
    const npc = list.filter((u) => /\/properties\/images\/\d+\//i.test(u) && !/\/thumbs\//i.test(u));
    if (npc.length) return npc;
    const aceintel = list.filter((u) => /\/listing-uploads\/gallery\//i.test(u));
    if (aceintel.length) return aceintel;
    const pp = list.filter((u) => /images\.(?:privateproperty\.com\.ng|propertypro\.ng)\/(?:large|medium)\//i.test(u));
    if (pp.length) return pp;
    const jiji = list.filter((u) => /jijistatic\.net\/\d+_/.test(u) && !/_MjAwLTIwMC/i.test(u));
    if (jiji.length) {
        const score = (u) => {
            if (/_MTIwMC|_ODAw|_NjIw|1200|800/i.test(u)) return 3;
            if (/_MzAw|_MjAw/i.test(u)) return 1;
            return 2;
        };
        const byId = new Map();
        for (const u of jiji) {
            const id = (String(u).match(/jijistatic\.net\/(\d+)_/i) || [])[1] || u;
            const prev = byId.get(id);
            if (!prev || score(u) > score(prev)) byId.set(id, u);
        }
        return [...byId.values()];
    }
    
    // Additional Major Nigerian Sites
    const hutbay = list.filter((u) => /(?:hutbay\.blob\.core\.windows\.net|images\.hutbay\.com)\/listings\//i.test(u));
    if (hutbay.length) return hutbay;
    
    const castles = list.filter((u) => /castles\.com\.ng\/wp-content\/uploads\//i.test(u) && !/favicon|logo/i.test(u));
    if (castles.length) return castles;
    
    const buyletlive = list.filter((u) => /(?:buyletlive\.com|buyletlive\.s3)\/(?:properties|listings|uploads)\//i.test(u));
    if (buyletlive.length) return buyletlive;

    const rentsmallsmall = list.filter((u) => /rentsmallsmall.*\/uploads\/properties\//i.test(u));
    if (rentsmallsmall.length) return rentsmallsmall;

    return list.filter((u) => !/\/thumbs\/|og-|logo|favicon|avatar-?|icon/i.test(u) || list.length <= 2);
}

function stripTags(s) {
    return decodeHtml(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function addressSpecificity(s) {
    const t = String(s || '');
    if (!t) return -1;
    let n = t.length;
    if (/\b(estate|villa|hospital|close|crescent|avenue|street|road|phase|district)\b/i.test(t)) n += 80;
    return n;
}

function preferAddress(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    return addressSpecificity(a) >= addressSpecificity(b) ? a : b;
}

function extractPropertyAddress(html, baseUrl) {
    const blob = String(html || '');
    const street = metaContent(blob, 'og:street-address');
    const locality = metaContent(blob, 'og:locality');
    const region = metaContent(blob, 'og:region');
    const country = metaContent(blob, 'og:country-name');
    const ogBits = [street, locality, region, country].filter(Boolean);
    if (ogBits.length >= 2) return uniqueTokens(ogBits).join(', ');
    if (/jiji\.ng/i.test(String(baseUrl || ''))) {
        const title = metaContent(blob, 'og:title') || '';
        const head = title.split(/[.|]/)[0] || '';
        const cleaned = head
            .replace(/\s*[-–]\s*/g, ' ')
            .replace(/[-_]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (cleaned.length > 4) {
            return /nigeria/i.test(cleaned) ? cleaned : `${cleaned}, Nigeria`;
        }
    }
    const mapsAddr = blob.match(/maps\.google\.com\/maps\?daddr=([^"'&]+)/i);
    if (mapsAddr) {
        try {
            const decoded = decodeHtml(decodeURIComponent(mapsAddr[1].replace(/\+/g, ' '))).trim();
            if (decoded.length > 4) return decoded;
        } catch {
            /* ignore */
        }
    }
    const locLine = blob.match(
        /<p>\s*([A-Za-z][^<,]{2,40},\s*[A-Za-z][^<,]{2,40},\s*Nigeria)\s*<\/p>/i
    );
    if (locLine) return decodeHtml(locLine[1]).trim();
    const title = metaContent(blob, 'og:title') || '';
    const titled = title.replace(/\s*[-–|].*$/, '').match(/,\s*([^₦]{6,80}?)(?:\s*$)/);
    if (titled && /lugbe|asokoro|apo|lekki|abuja|lagos/i.test(titled[1])) {
        return decodeHtml(titled[1]).replace(/\s+/g, ' ').trim();
    }
    const area =
        (blob.match(/Area:\s*(?:<[^>]+>\s*)*([A-Za-z][A-Za-z-]{1,40})/i) || [])[1] || null;
    const city =
        (blob.match(/City:\s*(?:<[^>]+>\s*)*([A-Za-z][A-Za-z-]{1,40})/i) || [])[1] || null;
    const bits = [area && decodeHtml(area).trim(), city && decodeHtml(city).trim()].filter(Boolean);
    return bits.length ? bits.join(', ') : null;
}

function inferIntentFromText(text) {
    const blob = String(text || '');
    const shortlet = /\bshort[- ]?let\b/i.test(blob);
    const land = /\b(for sale|plots? for sale|land-and-plots-for-sale)\b/i.test(blob) && /\b(land|plot)\b/i.test(blob);
    const rent = /\b(for\s+rent|to let|to rent|short[- ]?let|per annum|per year|per month|\/\s*year|\/yr|\/\s*month)\b/i.test(
        blob
    );
    const sale = /\b(for\s+sale|available for sale|plots? for sale|outright|land-and-plots-for-sale|sale price)\b/i.test(
        blob
    );
    if (shortlet && !sale) return 'rent';
    if (rent && !sale) return 'rent';
    if (sale && !rent) return land ? 'sale' : 'sale';
    if (rent && sale) {
        const head = blob.slice(0, 320);
        if (/\bfor\s+rent\b|\bto let\b|\bper annum\b|\/\s*year/i.test(head)) return 'rent';
        if (/\bfor\s+sale\b|\boutright\b/i.test(head)) return 'sale';
        return 'rent';
    }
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
    let jsonLat = null;
    let jsonLng = null;
    for (const node of extractJsonLd(html)) {
        const t = node['@type'] || node.type;
        const types = Array.isArray(t) ? t.map(String) : [String(t || '')];
        const isOfferNode = types.some((x) => /product|residence|house|apartment|place|offer|realestate/i.test(x));
        if (!isOfferNode && !node.offers && !node.name && !node.address && !node.geo) continue;
        if (node.name) jsonTitle = String(node.name);
        const addr = node.address;
        if (typeof addr === 'string') jsonAddress = addr;
        else if (addr && typeof addr === 'object') {
            jsonAddress =
                addr.streetAddress ||
                addr.address ||
                [addr.streetAddress, addr.addressLocality, addr.addressRegion].filter(Boolean).join(', ') ||
                jsonAddress;
        }
        const pin = coordsFromJsonLd(node);
        if (pin.lat != null) {
            jsonLat = pin.lat;
            jsonLng = pin.lng;
        }
        if (Array.isArray(node.photos)) {
            for (const p of node.photos) pushPhoto(images, p, baseUrl);
        }
        const imgs = node.image;
        if (typeof imgs === 'string') pushPhoto(images, imgs, baseUrl);
        else if (Array.isArray(imgs)) {
            for (const p of imgs) pushPhoto(images, typeof p === 'string' ? p : p && p.url, baseUrl);
        }
        const offers = node.offers || (isOfferNode ? node : null);
        const price = offers && (offers.price || offers.lowPrice || node.price);
        if (price != null && price !== '') {
            const raw = String(price).trim();
            let n = null;
            if (/^\d+(\.\d+)?e[+-]?\d+$/i.test(raw)) n = Number(raw);
            else n = pickPrice(raw, { sale: false }) || Number(raw.replace(/[^\d.eE+-]/g, ''));
            if (Number.isFinite(n) && n >= 50_000 && n <= 50_000_000_000) jsonPrice = n;
        }
        const sellerNode = node.seller || node.brand || node.offeredBy || (offers && offers.seller);
        if (sellerNode && !jsonAgent) {
            const name = typeof sellerNode === 'string' ? sellerNode : sellerNode.name;
            if (name && String(name).trim().length > 2) jsonAgent = String(name).trim();
        }
    }
    const pagePin = extractListingPin(html);
    const lat = jsonLat != null ? jsonLat : pagePin.lat;
    const lng = jsonLng != null ? jsonLng : pagePin.lng;
    const marketedAlt =
        String(html || '').match(/Marketed\s+by[\s\S]{0,1500}?<img[^>]+alt=["']([^"']{3,80})["']/i) ||
        String(html || '').match(/<img[^>]+alt=["']([^"']{3,80})["'][^>]*>[\s\S]{0,400}?Marketed\s+by/i);
    const marketedHref = String(html || '').match(
        /Marketed\s+by[\s\S]{0,1500}?<a[^>]+href=["']\/(?:agents|estate-agents)\/([^"'/?#]+)["']/i
    );
    const marketedText =
        String(html || '').match(/Marketed\s+by[:\s]+<[^>]+>([^<]{3,80})/i) ||
        String(html || '').match(/Marketed\s+by[:\s]+([^<\n]{3,80})/i);
    const fromHref = marketedHref
        ? titleCase(decodeURIComponent(marketedHref[1]).replace(/-\d+$/, '').replace(/-/g, ' '))
        : null;
    const hostName = String(html || '').match(/class=["']host-name["'][^>]*>\s*([^<]{3,80})/i);
    const docTitle = stripTags((String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]);
    const titleAgent = String(docTitle || title || jsonTitle || '').match(
        /\s[-–]\s([A-Z][A-Za-z0-9&.' ]{2,60}?)\s*[▷>|]/
    );
    const cleanedText = marketedText
        ? decodeHtml(marketedText[1]).replace(/\s+/g, ' ').trim()
        : null;
    const genericAgent = /^(agency|agent|view|contact|see agent|see agency|more)$/i;
    const agentName =
        jsonAgent ||
        (marketedAlt && decodeHtml(marketedAlt[1]).replace(/\s+/g, ' ').trim()) ||
        (cleanedText && !genericAgent.test(cleanedText) ? cleanedText : null) ||
        (hostName && decodeHtml(hostName[1]).replace(/\s+/g, ' ').trim()) ||
        fromHref ||
        (titleAgent && titleAgent[1].trim()) ||
        null;

    const pageText = stripTags(String(html || '').slice(0, 20000));
    const blob = `${title || ''} ${description || ''} ${jsonTitle || ''} ${pageText}`;
    const bedM = blob.match(/(\d+)\s*(?:bed|beds|bedroom|bedrooms)\b/i);
    const bathM = blob.match(/(\d+)\s*(?:bath|baths|bathroom|bathrooms)\b/i);
    const sale = inferIntentFromText(blob) !== 'rent';
    const price =
        jsonPrice ||
        pickPrice(title, { sale }) ||
        pickPrice(description, { sale }) ||
        pickPrice(String(html).slice(0, 80000), { sale });
    const { extractPaymentSignals } = require('./l1ReportBlocks');
    const address = preferAddress(extractPropertyAddress(html, baseUrl), jsonAddress);

    return {
        title: decodeHtml(jsonTitle || title),
        description: decodeHtml(description),
        address,
        images: preferGalleryPhotos(images, baseUrl).slice(0, 8),
        bedrooms: bedM ? Number(bedM[1]) : null,
        bathrooms: bathM ? Number(bathM[1]) : null,
        price_ngn: price,
        intent: inferIntentFromText(blob),
        payment_signals: extractPaymentSignals(blob),
        agent_name: agentName,
        lat,
        lng,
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
        lat: b.lat != null ? Number(b.lat) : null,
        lng: b.lng != null ? Number(b.lng) : null,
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
    parseNairaAmounts,
    pickPrice,
    extractListingPin,
    inferIntentFromText,
};
