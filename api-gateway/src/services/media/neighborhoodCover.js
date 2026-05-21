/**
 * Neighborhood cover URLs — DB may reference GCS paths that were never uploaded.
 * Map to static paths served by the consumer site (public/images/neighborhoods/).
 */

const NEIGHBORHOOD_COVERS = {
    'kasuwan-bacci-kaduna': '/images/neighborhoods/kasuwan-bacci-kaduna.png',
    'apo-abuja': '/images/neighborhoods/apo-abuja.png',
    'asokoro-abuja': '/images/neighborhoods/asokoro-abuja.png',
    asokoro: '/images/neighborhoods/asokoro-abuja.png',
    'garki-abuja': '/images/neighborhoods/garki-abuja.png',
    garki: '/images/neighborhoods/garki-abuja.png',
    'katampe-extension-lokogoma-abuja': '/images/neighborhoods/katampe-extension-lokogoma-abuja.png',
    'katampe-extension-abuja': '/images/neighborhoods/katampe-extension-lokogoma-abuja.png',
    'katampe-extension-lokogoma': '/images/neighborhoods/katampe-extension-lokogoma-abuja.png',
    'katampe-lokogoma': '/images/neighborhoods/katampe-extension-lokogoma-abuja.png',
    'kubwa-abuja': '/images/neighborhoods/kubwa-abuja.png',
    'lokogoma-abuja': '/images/neighborhoods/lokogoma-abuja.png',
    lokogoma: '/images/neighborhoods/lokogoma-abuja.png',
    'guzape-abuja': '/images/neighborhoods/guzape-abuja.png',
    'gwarimpa-abuja': '/images/neighborhoods/gwarimpa-abuja.png',
    'gwarinpa-abuja': '/images/neighborhoods/gwarinpa-abuja.png',
    gwarinpa: '/images/neighborhoods/gwarinpa-abuja.png',
    'maitama-abuja': '/images/neighborhoods/maitama-abuja.png',
    maitama: '/images/neighborhoods/maitama-abuja.png',
    'jabi-abuja': '/images/neighborhoods/jabi-abuja.png',
    'wuse-2-abuja': '/images/neighborhoods/wuse-2-abuja.png',
    'barnawa-gra-kaduna': '/images/neighborhoods/barnawa-gra-kaduna.png',
    'barnawa-kaduna': '/images/neighborhoods/barnawa-gra-kaduna.png',
    'chanchaga-minna': '/images/neighborhoods/chanchaga-minna.png',
    'millenium-city': '/images/neighborhoods/millenium-city-kaduna.png',
    'millenium-city-kaduna': '/images/neighborhoods/millenium-city-kaduna.png',
    'fountain-view-residences': '/images/neighborhoods/fountain-view-residences.png',
};

function slugify(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

function isMissingGcsNeighborhoodAsset(url) {
    if (!url || typeof url !== 'string') return false;
    const t = url.trim();
    return t.includes('storage.googleapis.com') && t.includes('/neighborhoods/');
}

/**
 * @param {string} slug
 * @param {string} name
 * @param {string} [city]
 * @param {string|null|undefined} coverImage
 * @returns {string}
 */
function resolveNeighborhoodCoverUrl(slug, name, city, coverImage) {
    const candidates = [slug || '', [name, city].filter(Boolean).join('-'), name || '']
        .map(slugify)
        .filter(Boolean);

    for (const key of candidates) {
        if (NEIGHBORHOOD_COVERS[key]) return NEIGHBORHOOD_COVERS[key];
    }

    const cover = typeof coverImage === 'string' ? coverImage.trim() : '';
    if (cover.startsWith('/') && !cover.startsWith('//')) return cover;
    if (cover && !isMissingGcsNeighborhoodAsset(cover)) return cover;

    for (const key of Object.keys(NEIGHBORHOOD_COVERS)) {
        if (candidates.some((c) => c.includes(key) || key.includes(c))) {
            return NEIGHBORHOOD_COVERS[key];
        }
    }

    return '/images/locations/placeholder.jpg';
}

module.exports = {
    NEIGHBORHOOD_COVERS,
    resolveNeighborhoodCoverUrl,
};
