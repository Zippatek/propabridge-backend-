/**
 * PROPABRIDGE — Media Validation Gate
 * Enforces the strict CDN-only contract for all property objects.
 */

const { GCS_PUBLIC_BASE, CDN_DOMAIN } = require('./publicMediaUrl');

/**
 * Validates that all images in a list of properties (or a single property)
 * are absolute HTTPS URLs suitable for browsers (post publicMediaUrl resolution).
 *
 * @param {Object|Object[]} input - Property or array of properties
 * @throws {Error} - If any image violates the contract
 */
function validateImages(input) {
    const items = Array.isArray(input) ? input : [input];

    for (const p of items) {
        if (!p) continue;

        if (!Array.isArray(p.images)) {
            throw new Error(`Invalid images format for property ${p.id || p.property_id}: expected array.`);
        }

        for (const img of p.images) {
            if (typeof img !== 'string' || !img.startsWith('https://')) {
                throw new Error(`Invalid image URL for property ${p.id || p.property_id}: ${img}`);
            }
            const allowed =
                img.startsWith(`${GCS_PUBLIC_BASE}/`) ||
                img.startsWith('https://storage.googleapis.com/') ||
                img.startsWith('https://images.unsplash.com/') ||
                img.startsWith(`https://${CDN_DOMAIN}/`);
            if (!allowed) {
                throw new Error(`Non-public media URL for property ${p.id || p.property_id}: ${img}`);
            }
        }
    }
}
/**
 * Asserts that a given URL is a valid absolute HTTPS URL matching the public CDN domain.
 * @param {string} url
 * @throws {Error}
 */
function assertCDN(url) {
    if (typeof url !== 'string' || !url.startsWith('https://')) {
        throw new Error(`Invalid image URL: ${url}`);
    }
    const allowed =
        url.startsWith(`${GCS_PUBLIC_BASE}/`) ||
        url.startsWith('https://storage.googleapis.com/') ||
        url.startsWith('https://images.unsplash.com/') ||
        url.startsWith(`https://${CDN_DOMAIN}/`);
    if (!allowed) {
        throw new Error(`Non-public media URL: ${url}`);
    }
}

module.exports = {
    validateImages,
    assertCDN
};
