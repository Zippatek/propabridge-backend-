/**
 * URLs safe to return to the admin dashboard (must match dashboard CSP img-src).
 */
const { toPublicMediaUrl, CDN_DOMAIN, gcsPublicUrl } = require('./publicMediaUrl');

const EXACT_HOSTS = new Set([
    'storage.googleapis.com',
    'cdn.propabridge.com',
    'd1gp8s6tkqu5j3.cloudfront.net',
    'images.unsplash.com',
]);

const HOST_SUFFIXES = [
    '.googleapis.com',
    '.gstatic.com',
    '.google.com',
    '.googleusercontent.com',
    '.ggpht.com',
    '.cloudfront.net',
    '.amazonaws.com',
];

function isCspLoadableUrl(url) {
    if (!url || typeof url !== 'string' || !url.startsWith('https://')) return false;
    try {
        const host = new URL(url).hostname.toLowerCase();
        if (EXACT_HOSTS.has(host)) return true;
        if (host.endsWith('.storage.googleapis.com')) return true;
        return HOST_SUFFIXES.some((s) => host.endsWith(s) || host === s.slice(1));
    } catch {
        return false;
    }
}

/**
 * Resolve stored media to a public URL, then keep only CSP-loadable hosts.
 * Drops legacy Unsplash / Framer / placeholder URLs that break the admin UI.
 */
function toCspSafePublicUrl(url) {
    let resolved = toPublicMediaUrl(url);
    if (!resolved) return null;
    try {
        const host = new URL(resolved).hostname.toLowerCase();
        // Legacy: cdn.propabridge.com was unwired, so rewrite that host to GCS.
        // Do NOT rewrite CloudFront / S3 — GCS listings bucket is deleted.
        if (host === 'cdn.propabridge.com' && host !== 'd1gp8s6tkqu5j3.cloudfront.net') {
            const path = new URL(resolved).pathname.replace(/^\/+/, '');
            if (path) resolved = gcsPublicUrl(path);
        }
    } catch {
        /* keep resolved */
    }
    if (!isCspLoadableUrl(resolved)) return null;
    return resolved;
}

function filterCspSafeUrls(urls) {
    if (!Array.isArray(urls)) return [];
    return urls.map(toCspSafePublicUrl).filter(Boolean);
}

module.exports = {
    isCspLoadableUrl,
    toCspSafePublicUrl,
    filterCspSafeUrls,
};
