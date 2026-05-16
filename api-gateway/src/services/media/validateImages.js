/**
 * PROPABRIDGE — Global Image Guard
 * Shared service to enforce the CDN-only law.
 */

const CDN_DOMAIN = process.env.CDN_DOMAIN || 'cdn.propabridge.com';
const CDN_PREFIX = `https://${CDN_DOMAIN}/`;

/**
 * Asserts that a URL is a valid CDN URL.
 * Throws an error if it's a violation.
 */
function assertCDN(url) {
    if (!url) return null;
    if (!url.startsWith(CDN_PREFIX)) {
        throw new Error(`[IMAGE_VIOLATION] Non-CDN image blocked: ${url}`);
    }
    return url;
}

/**
 * Filters an array of images to only include valid CDN URLs.
 * Use at "Read Time" (DEX/DTO layer).
 */
function sanitizeImages(images) {
    if (!Array.isArray(images)) return [];
    return images
        .filter(Boolean)
        .map(img => typeof img === 'string' ? img : (img.url || ''))
        .filter(url => url.startsWith(CDN_PREFIX));
}

/**
 * Legacy validation function (preserved for compatibility).
 */
function validateImages(input) {
    const list = Array.isArray(input) ? input : [input];
    for (const item of list) {
        if (!item) continue;
        const imgs = item.images || [];
        const cover = item.cover_image_url || item.image;
        
        if (cover && !cover.startsWith(CDN_PREFIX)) {
            throw new Error(`[CDN_VIOLATION] Cover image leaked: ${cover}`);
        }
        
        for (const img of imgs) {
            if (typeof img === 'string' && !img.startsWith(CDN_PREFIX)) {
                throw new Error(`[CDN_VIOLATION] Media image leaked: ${img}`);
            }
        }
    }
}

module.exports = {
    assertCDN,
    sanitizeImages,
    validateImages,
    CDN_PREFIX,
    CDN_DOMAIN
};
