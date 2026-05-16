/**
 * PROPABRIDGE — Image Normalization Service
 * Converts external/base64 images into standardized CDN URLs.
 */

const { uploadToCDN, CDN_DOMAIN } = require('./uploadToCDN');

/**
 * Normalizes an image URL or base64 string by moving it to the CDN.
 * 
 * @param {string} url - The source URL or base64 data
 * @returns {Promise<string>} - The normalized CDN URL
 */
async function normalizeImage(url) {
    if (!url || typeof url !== 'string') return null;

    // 1. Already on the CDN → pass through
    if (url.startsWith(`https://${CDN_DOMAIN}/`)) {
        return url;
    }

    // 2. Handle base64
    if (url.startsWith('data:image')) {
        try {
            const matches = url.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
            if (!matches || matches.length !== 3) throw new Error('Invalid base64 format');
            
            const contentType = matches[1];
            const buffer = Buffer.from(matches[2], 'base64');
            return await uploadToCDN(buffer, contentType);
        } catch (err) {
            console.error('[media] base64 normalization failed:', err.message);
            return null;
        }
    }

    // 3. Block external HTTP(S) URLs to avoid server-side request forgery.
    if (url.startsWith('http')) {
        return null;
    }

    // 4. Block invalid formats
    console.warn(`[media] rejected invalid image source: ${url.slice(0, 50)}...`);
    return null;
}

module.exports = {
    normalizeImage
};
