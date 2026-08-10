/**
 * PROPABRIDGE — Image Normalization Service
 * Converts external/base64 images into standardized CDN URLs.
 */

const axios = require('axios');
const { uploadToCDN, CDN_DOMAIN } = require('./uploadToCDN');
const { toPublicMediaUrl, isCanonicalMediaUrl } = require('./publicMediaUrl');

/**
 * Normalizes an image URL or base64 string by moving it to the CDN.
 * 
 * @param {string} url - The source URL or base64 data
 * @returns {Promise<string>} - The normalized CDN URL
 */
async function normalizeImage(url) {
    if (!url || typeof url !== 'string') return null;
    const trimmed = url.trim();
    if (trimmed.startsWith('data:')) return null;
    if (trimmed.length > 4096) return null;

    // Already on bucket/CDN — keep URL (no re-download)
    const existing = toPublicMediaUrl(trimmed);
    if (existing && isCanonicalMediaUrl(existing)) {
        return existing;
    }

    // 1. Already on the CDN → pass through
    if (trimmed.startsWith(`https://${CDN_DOMAIN}/`)) {
        return trimmed;
    }

    // 2. Handle base64
    if (trimmed.startsWith('data:image')) {
        try {
            const matches = trimmed.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
            if (!matches || matches.length !== 3) throw new Error('Invalid base64 format');
            
            const contentType = matches[1];
            const buffer = Buffer.from(matches[2], 'base64');
            return await uploadToCDN(buffer, contentType);
        } catch (err) {
            console.error('[media] base64 normalization failed:', err.message);
            return null;
        }
    }

    // 3. Handle external HTTP(S) URLs (Framer, old GCS links, Twilio Media, etc.)
    if (trimmed.startsWith('http')) {
        try {
            const reqConfig = { responseType: 'arraybuffer', timeout: 15000 };
            
            // Inject Twilio Auth for Twilio Media URLs to prevent 401 Unauthorized
            if (trimmed.includes('api.twilio.com')) {
                reqConfig.auth = {
                    username: process.env.TWILIO_ACCOUNT_SID,
                    password: process.env.TWILIO_AUTH_TOKEN
                };
            }

            const res = await axios.get(trimmed, reqConfig);
            const contentType = res.headers['content-type'] || 'image/jpeg';
            const buffer = Buffer.from(res.data);
            
            return await uploadToCDN(buffer, contentType);
        } catch (err) {
            console.error(`[media] external fetch failed for ${url}:`, err.message);
            // If it's a transient failure, we might want to keep the old URL or return null.
            // Per the "Production Grade" plan, we return null to avoid leaking external images.
            return null;
        }
    }

    // 4. Block invalid formats
    console.warn(`[media] rejected invalid image source: ${trimmed.slice(0, 50)}...`);
    return null;
}

module.exports = {
    normalizeImage
};
