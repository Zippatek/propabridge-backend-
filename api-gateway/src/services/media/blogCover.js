/**
 * Blog cover URLs — DB seeds reference GCS blogs/*.jpg files that may not exist.
 * Map to site static paths (consumer serves /images/blogs/*.png).
 */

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
};

function isMissingGcsBlogAsset(url) {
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

/**
 * @param {string} slug
 * @param {string|null|undefined} coverImage
 * @returns {string}
 */
function resolveBlogCoverUrl(slug, coverImage) {
    const id = (slug || '').trim();
    const cover = typeof coverImage === 'string' ? coverImage.trim() : '';

    if (cover.startsWith('/') && !cover.startsWith('//')) {
        return cover;
    }

    const aliasKey = SLUG_TO_COVER_KEY[id] ?? id;
    if (BLOG_COVERS[aliasKey]) {
        return BLOG_COVERS[aliasKey];
    }

    if (cover && !isMissingGcsBlogAsset(cover)) {
        return cover;
    }

    if (cover && isMissingGcsBlogAsset(cover)) {
        const base = basenameFromUrl(cover);
        if (base) {
            const key = GCS_BASENAME_TO_COVER_KEY[base] ?? base;
            if (BLOG_COVERS[key]) return BLOG_COVERS[key];
        }
    }

    for (const key of Object.keys(BLOG_COVERS)) {
        if (id.startsWith(key)) return BLOG_COVERS[key];
    }

    return '/images/blogs/placeholder.jpg';
}

module.exports = {
    resolveBlogCoverUrl,
    BLOG_COVERS,
};
