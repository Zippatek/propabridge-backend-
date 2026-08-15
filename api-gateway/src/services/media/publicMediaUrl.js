/**
 * PROPABRIDGE — Public media URL resolver
 *
 * DB rows may store https://cdn.propabridge.com/... (canonical) while the CDN
 * hostname is not yet wired to the GCS bucket. Until DNS is fixed, API responses
 * expose working https://storage.googleapis.com/<bucket>/... URLs with the same
 * object path.
 *
 * Env:
 *   MEDIA_PUBLIC_MODE=gcs   serve via GCS public URL (deleted in AWS cutover)
 *   MEDIA_PUBLIC_MODE=cdn   serve via CDN_DOMAIN
 *   MEDIA_PUBLIC_MODE=s3    serve via S3_PUBLIC_BASE or CloudFront (AWS prod)
 *   GCS_BUCKET, CDN_DOMAIN, GCS_PUBLIC_BASE, S3_PUBLIC_BASE
 */

const CDN_DOMAIN = (process.env.CDN_DOMAIN || 'd1gp8s6tkqu5j3.cloudfront.net').replace(/^https?:\/\//, '').replace(/\/+$/, '');
const GCS_BUCKET = process.env.GCS_BUCKET || 'propabridge-listings-us';
const GCS_PUBLIC_BASE = (process.env.GCS_PUBLIC_BASE || `https://storage.googleapis.com/${GCS_BUCKET}`).replace(/\/+$/, '');
const S3_PUBLIC_BASE = (process.env.S3_PUBLIC_BASE || `https://${CDN_DOMAIN}`).replace(/\/+$/, '');
const MEDIA_PUBLIC_MODE = (process.env.MEDIA_PUBLIC_MODE || process.env.MEDIA_STORAGE || 'gcs').toLowerCase();
const USE_S3_PUBLIC = MEDIA_PUBLIC_MODE === 's3' || MEDIA_PUBLIC_MODE === 'cdn' || (process.env.MEDIA_STORAGE || '').toLowerCase() === 's3';

const GCS_HOST = 'storage.googleapis.com';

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
    'blogs/',
    'authenticated-captures/',
    'field-jobs/',
    'geo/',
    'neighborhoods/',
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
        if (u.hostname === GCS_HOST) {
            const parts = u.pathname.split('/').filter(Boolean);
            if (parts[0] === GCS_BUCKET) return parts.slice(1).join('/');
        }
        // Virtual-hosted bucket URL: https://<bucket>.storage.googleapis.com/<object>
        if (u.hostname.endsWith('.storage.googleapis.com')) {
            const bucket = u.hostname.slice(0, -'.storage.googleapis.com'.length);
            if (bucket === GCS_BUCKET) return u.pathname.replace(/^\/+/, '');
        }
        if (u.hostname.includes('.s3.') && u.hostname.endsWith('.amazonaws.com')) {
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

function gcsPublicUrl(objectPath) {
    return `${GCS_PUBLIC_BASE}/${String(objectPath).replace(/^\/+/, '')}`;
}

function cdnPublicUrl(objectPath) {
    return `https://${CDN_DOMAIN}/${String(objectPath).replace(/^\/+/, '')}`;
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
        if (USE_S3_PUBLIC) {
            return MEDIA_PUBLIC_MODE === 'cdn' ? cdnPublicUrl(path) : `${S3_PUBLIC_BASE}/${path}`;
        }
        return MEDIA_PUBLIC_MODE === 'cdn' ? cdnPublicUrl(path) : gcsPublicUrl(path);
    }

    // Already a public HTTPS URL we recognise — return as-is (CSP allows storage.googleapis.com).
    try {
        const u = new URL(trimmed);
        const host = u.hostname.toLowerCase();
        if (
            host === GCS_HOST ||
            host.endsWith('.storage.googleapis.com') ||
            host === CDN_DOMAIN ||
            host.endsWith('.cloudfront.net') ||
            host.includes('.s3.') ||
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
    return url.startsWith(`https://${CDN_DOMAIN}/`) || url.startsWith(`${GCS_PUBLIC_BASE}/`);
}

module.exports = {
    CDN_DOMAIN,
    GCS_BUCKET,
    GCS_PUBLIC_BASE,
    MEDIA_PUBLIC_MODE,
    BLOCKED_MEDIA_HOSTS,
    isBlockedMediaUrl,
    objectPathFromUrl,
    gcsPublicUrl,
    cdnPublicUrl,
    toPublicMediaUrl,
    toPublicMediaUrls,
    resolveCoverImageUrl,
    applyPublicMediaToProperty,
    applyGalleryAndCover,
    isCanonicalMediaUrl,
};
