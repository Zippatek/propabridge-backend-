/**
 * PROPABRIDGE — Public media URL resolver
 *
 * DB rows may store https://cdn.propabridge.com/... (canonical) while the CDN
 * hostname is not yet wired to the GCS bucket. Until DNS is fixed, API responses
 * expose working https://storage.googleapis.com/<bucket>/... URLs with the same
 * object path.
 *
 * Env:
 *   MEDIA_PUBLIC_MODE=gcs   serve via GCS public URL (bucket deleted in AWS cutover)
 *   MEDIA_PUBLIC_MODE=cdn   serve via CDN_DOMAIN (AWS prod)
 *   MEDIA_PUBLIC_MODE=s3    serve via S3_PUBLIC_BASE or CloudFront
 *   MEDIA_STORAGE=s3        writes go to S3 (required in prod)
 *   GCS_BUCKET, CDN_DOMAIN, GCS_PUBLIC_BASE, S3_PUBLIC_BASE
 */

const CDN_DOMAIN = process.env.CDN_DOMAIN || 'cdn.propabridge.com';
const MEDIA_PUBLIC_MODE = (process.env.MEDIA_PUBLIC_MODE || 's3').toLowerCase();
const S3_PUBLIC_BASE = (process.env.S3_PUBLIC_BASE || `https://${process.env.S3_BUCKET || 'propabridge-listings-099623381267'}.s3.amazonaws.com`).replace(/\/+$/, '');
const GCS_BUCKET = process.env.GCS_BUCKET || 'propabridge-listings-us';
const GCS_PUBLIC_BASE = (process.env.GCS_PUBLIC_BASE || `https://storage.googleapis.com/${GCS_BUCKET}`).replace(/\/+$/, '');
const LISTINGS_CLOUDFRONT_HOST = process.env.CLOUDFRONT_LISTINGS_HOST || 'd1gp8s6tkqu5j3.cloudfront.net';
const LISTINGS_CLOUDFRONT_BASE = `https://${LISTINGS_CLOUDFRONT_HOST}`;

function gcsPublicUrl(objectPath) {
    return cloudfrontPublicUrl(objectPath);
}

function cloudfrontPublicUrl(objectPath) {
    return `${LISTINGS_CLOUDFRONT_BASE}/${String(objectPath).replace(/^\/+/, '')}`;
}

/** Legacy hosts that must never be returned to clients or next/image. */
const BLOCKED_MEDIA_HOSTS = new Set([
    'framerusercontent.com',
    'www.framerusercontent.com',
]);

/** Prefixes used in the listings bucket (keep in sync with upload routes). */
const OBJECT_PREFIXES = [
    'properties/',
    'admin-listings/',
    'normalized/',
    'admin-plans/',
    'agency-listings/',
    'agency-plans/',
    'blogs/',
    'authenticated-captures/',
    'field-jobs/',
    'geo/',
    'verify/',
    'neighborhoods/',
    'kyc/',
    'documents/',
    'avatars/',
    'agents/',
    'marketing/',
    'campaigns/',
    'proposals/',
];

function isBlockedMediaUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
        const host = new URL(url.trim()).hostname.toLowerCase();
        return BLOCKED_MEDIA_HOSTS.has(host) || host.endsWith('.framerusercontent.com');
    } catch {
        return false;
    }
}

/**
 * Extract bucket object path from a CDN URL, GCS URL, or bare object path.
 * @returns {string|null}
 */
function objectPathFromUrl(url) {
    if (!url || typeof url !== 'string') return null;
    const trimmed = url.trim();
    if (!trimmed) return null;

    if (!trimmed.includes('://')) {
        const bare = trimmed.replace(/^\/+/, '');
        if (OBJECT_PREFIXES.some((p) => bare.startsWith(p))) return bare;
        return null;
    }

    try {
        const u = new URL(trimmed);
        if (u.hostname === CDN_DOMAIN || u.hostname.endsWith('.cloudfront.net')) {
            return u.pathname.replace(/^\/+/, '');
        }
        
        // Virtual-hosted bucket URL: https://<bucket>.s3.amazonaws.com/<object>
        if (u.hostname.endsWith('.s3.amazonaws.com')) {
            const bucket = process.env.S3_BUCKET || 'propabridge-listings-099623381267';
            if (u.hostname === `${bucket}.s3.amazonaws.com`) {
                return u.pathname.replace(/^\/+/, '');
            }
        }
        if (u.hostname.includes('.s3.') && u.hostname.endsWith('.amazonaws.com')) {
            return u.pathname.replace(/^\/+/, '');
        }
        
        // GCS URLs: https://storage.googleapis.com/<bucket>/<object>
        if (u.hostname === 'storage.googleapis.com') {
            const bare = u.pathname.replace(/^\/+/, '');
            // If it already starts with a known prefix, assume bucket is missing
            if (OBJECT_PREFIXES.some(p => bare.startsWith(p))) return bare;
            // Otherwise, strip the bucket name (first segment)
            const parts = bare.split('/');
            if (parts.length > 1) {
                return parts.slice(1).join('/');
            }
            return bare;
        }
        // GCS Virtual Hosted: https://<bucket>.storage.googleapis.com/<object>
        if (u.hostname.endsWith('.storage.googleapis.com')) {
            return u.pathname.replace(/^\/+/, '');
        }

        try {
            const s3host = new URL(S3_PUBLIC_BASE).hostname;
            if (u.hostname === s3host) return u.pathname.replace(/^\/+/, '');
        } catch {
            /* ignore */
        }
    } catch {
        return null;
    }
    return null;
}



function s3PublicUrl(objectPath) {
    return listingsPublicUrl(objectPath);
}

function cdnPublicUrl(objectPath) {
    return listingsPublicUrl(objectPath);
}

/**
 * Browser-loadable listings URL. Prefer live CloudFront. Never GCS
 * (bucket deleted). Never unsigned S3 (403). cdn.propabridge.com is not wired.
 */
function listingsPublicUrl(objectPath) {
    const p = String(objectPath).replace(/^\/+/, '');
    if (!p) return null;
    if (MEDIA_PUBLIC_MODE === 'cdn' && CDN_DOMAIN && !/^cdn\.propabridge\.com$/i.test(CDN_DOMAIN)) {
        return `https://${CDN_DOMAIN.replace(/^https?:\/\//, '').replace(/\/+$/, '')}/${p}`;
    }
    try {
        const host = new URL(S3_PUBLIC_BASE).hostname.toLowerCase();
        if (host.endsWith('.cloudfront.net') || host === 'cdn.propabridge.com') {
            return `${S3_PUBLIC_BASE.replace(/\/+$/, '')}/${p}`;
        }
    } catch {
        /* ignore */
    }
    return cloudfrontPublicUrl(p);
}

/**
 * Resolve a stored media reference to a browser-loadable absolute URL.
 * @param {string|null|undefined} url
 * @returns {string|null}
 */
function toPublicMediaUrl(url) {
    if (!url || typeof url !== 'string') return null;
    const trimmed = url.trim();
    if (!trimmed) return null;
    if (isBlockedMediaUrl(trimmed)) return null;

    let path = objectPathFromUrl(trimmed);

    // Bare filename (legacy cover_image_url) — try common bucket folders
    if (!path && !trimmed.includes('://')) {
        const name = trimmed.replace(/^\/+/, '');
        if (name) path = `properties/${name}`;
    }

    if (path) {
        return listingsPublicUrl(path);
    }

    // Already a public HTTPS URL we recognise. Never return deleted GCS.
    try {
        const u = new URL(trimmed);
        const host = u.hostname.toLowerCase();
        if (host === 'storage.googleapis.com' || host.endsWith('.storage.googleapis.com')) {
            return null;
        }
        if (host.endsWith('.s3.amazonaws.com') || host.includes('.s3.')) {
            const objectPath = u.pathname.replace(/^\/+/, '');
            return listingsPublicUrl(objectPath) || trimmed;
        }
        if (
            host === CDN_DOMAIN ||
            host.endsWith('.cloudfront.net') ||
            host.endsWith('.googleusercontent.com') ||
            host === 'images.unsplash.com'
        ) {
            return trimmed;
        }
    } catch {
        /* fall through */
    }

    return null;
}

/**
 * @param {(string|null|undefined)[]} urls
 * @returns {string[]}
 */
function toPublicMediaUrls(urls) {
    if (!Array.isArray(urls)) return [];
    return urls.map(toPublicMediaUrl).filter(Boolean);
}

/**
 * Pick cover URL: canonical bucket/CDN cover, else first gallery image (skips Framer etc.).
 */
function resolveCoverImageUrl(property) {
    if (!property) return null;
    const imgs = toPublicMediaUrls(property.images || []);
    const fromCover = toPublicMediaUrl(property.cover_image_url);
    if (fromCover) return fromCover;
    return imgs[0] || null;
}

/**
 * Ensure images[] includes cover (first) when property_media is empty but cover_image_url is set.
 */
function applyGalleryAndCover(property) {
    if (!property) return property;
    let images = toPublicMediaUrls(property.images || []);
    const cover = resolveCoverImageUrl({
        cover_image_url: property.cover_image_url,
        images,
    });
    property.cover_image_url = cover;
    if (cover) {
        images = [cover, ...images.filter((u) => u !== cover)];
    }
    property.images = images;
    return property;
}

/**
 * Apply public URLs on a listing-shaped object (mutates in place).
 */
function applyPublicMediaToProperty(property) {
    return applyGalleryAndCover(property);
}

function isCanonicalMediaUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return (
        url.startsWith(`https://${CDN_DOMAIN}/`) ||
        url.startsWith(`${S3_PUBLIC_BASE}/`) ||
        url.startsWith(`${LISTINGS_CLOUDFRONT_BASE}/`)
    );
}

module.exports = {
    CDN_DOMAIN,
    GCS_BUCKET,
    GCS_PUBLIC_BASE,
    S3_PUBLIC_BASE,
    LISTINGS_CLOUDFRONT_HOST,
    LISTINGS_CLOUDFRONT_BASE,
    MEDIA_PUBLIC_MODE,
    cloudfrontPublicUrl,
    listingsPublicUrl,
    BLOCKED_MEDIA_HOSTS,
    isBlockedMediaUrl,
    objectPathFromUrl,
    s3PublicUrl,
    cdnPublicUrl,
    gcsPublicUrl,
    toPublicMediaUrl,
    toPublicMediaUrls,
    resolveCoverImageUrl,
    applyPublicMediaToProperty,
    applyGalleryAndCover,
    isCanonicalMediaUrl,
};
