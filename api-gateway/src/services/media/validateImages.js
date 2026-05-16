/**
 * PROPABRIDGE — Media Validation Gate
 * Enforces the strict CDN-only contract for all property objects.
 */

const { CDN_DOMAIN } = require('./uploadToCDN');

/**
 * Validates that all images in a list of properties (or a single property)
 * conform to the strict CDN-only contract.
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
            if (!img.startsWith(`https://${CDN_DOMAIN}/`)) {
                throw new Error(`Non-CDN image blocked for property ${p.id || p.property_id}: ${img}. System requires https://${CDN_DOMAIN}/ prefix.`);
            }
        }
    }
}

module.exports = {
    validateImages
};
