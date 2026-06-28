/**
 * Blog cover URLs — resolve legacy seed GCS paths and broken placeholders
 * to static PNGs the consumer site serves under /images/blogs/.
 */

const { toPublicMediaUrl } = require('./publicMediaUrl');

const DEFAULT_COVER = '/images/blogs/property-documents.png';

const BLOG_COVERS = {
    'living-in-gwarinpa': '/images/blogs/living-in-gwarinpa.png',
    'renting-abuja': '/images/blogs/renting-abuja.png',
    'spot-fake-listing': '/images/blogs/spot-fake-listing.png',
    'property-documents': '/images/blogs/property-documents.png',
    'gwarinpa-vs-jabi': '/images/blogs/gwarinpa-vs-jabi.png',
    'inspection-fees': '/images/blogs/inspection-fees.png',
    'abuja-prices': '/images/blogs/abuja-prices.png',
    'smart-investors-minna': '/images/blogs/smart-investors-minna.png',
    'first-time-homebuyer': '/images/blogs/property-documents.png',
};

const SLUG_TO_COVER_KEY = {
    'first-time-homebuyer-s-guide-everything-you-need-to-know-before-getting-the-keys': 'first-time-homebuyer',
    'the-7-documents-you-must-see-before-paying-rent-on-any-nigerian-property': 'property-documents',
    'why-inspection-fees-are-exploitative-and-why-we-banned-them': 'inspection-fees',
};

const GCS_BASENAME_TO_COVER_KEY = {
    'no-inspection-fees': 'inspection-fees',
    'first-time-homebuyer': 'first-time-homebuyer',
    'property-documents': 'property-documents',
    'living-in-gwarinpa': 'living-in-gwarinpa',
    'renting-abuja': 'renting-abuja',
};

/** Seed migration URLs pointed at GCS objects that were never uploaded. */
function isLegacySeedGcsUrl(url) {
    if (!url || typeof url !== 'string') return false;
    const t = url.trim();
    return t.includes('storage.googleapis.com') && t.includes('/blogs/');
}

function basenameFromUrl(url) {
    try {
        const file = new URL(url.trim()).pathname.split('/').filter(Boolean).pop();
        return file ? file.replace(/\.[a-z0-9]+$/i, '') : null;
    } catch {
        return null;
    }
}

function coverForSlug(slug) {
    const id = (slug || '').trim();
    const aliasKey = SLUG_TO_COVER_KEY[id] ?? id;
    if (BLOG_COVERS[aliasKey]) return BLOG_COVERS[aliasKey];

    for (const key of Object.keys(BLOG_COVERS)) {
        if (id.startsWith(key)) return BLOG_COVERS[key];
    }
    return null;
}

function normalizeLocalCoverPath(path) {
    if (!path || typeof path !== 'string') return path;
    const trimmed = path.trim();
    if (trimmed.includes('placeholder.jpg')) return DEFAULT_COVER;
    if (trimmed.endsWith('.jpg') && trimmed.startsWith('/images/blogs/')) {
        return trimmed.replace(/\.jpg$/i, '.png');
    }
    return trimmed;
}

/**
 * @param {string} slug
 * @param {string|null|undefined} coverImage
 * @returns {string}
 */
function resolveBlogCoverUrl(slug, coverImage) {
    const cover = typeof coverImage === 'string' ? coverImage.trim() : '';

    if (cover && isLegacySeedGcsUrl(cover)) {
        const fromSlug = coverForSlug(slug);
        if (fromSlug) return fromSlug;

        const base = basenameFromUrl(cover);
        if (base) {
            const key = GCS_BASENAME_TO_COVER_KEY[base] ?? base;
            if (BLOG_COVERS[key]) return BLOG_COVERS[key];
        }
    }

    const publicUrl = toPublicMediaUrl(cover);
    if (publicUrl && cover.includes('://')) return publicUrl;

    if (cover.startsWith('/') && !cover.startsWith('//')) {
        return normalizeLocalCoverPath(cover);
    }

    const fromSlug = coverForSlug(slug);
    if (fromSlug) return fromSlug;

    return DEFAULT_COVER;
}

module.exports = {
    resolveBlogCoverUrl,
    BLOG_COVERS,
    DEFAULT_COVER,
};
