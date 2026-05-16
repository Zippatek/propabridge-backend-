/**
 * PROPABRIDGE — Image Normalization Service
 * Converts external/base64 images into standardized CDN URLs.
 */

const axios = require('axios');
const { uploadToCDN, CDN_DOMAIN } = require('./uploadToCDN');

function _isPrivateIpv4(hostname) {
    const parts = hostname.split('.');
    if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p))) return false;
    const [a, b] = parts.map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
}

function _isSafeExternalUrl(value) {
    let parsed;
    try {
        parsed = new URL(value);
    } catch (_) {
        return false;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

    const host = (parsed.hostname || '').toLowerCase();
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
    if (host === '[::1]' || host === '::1') return false;
    if (_isPrivateIpv4(host)) return false;
    return true;
}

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

    // 3. Handle external HTTP(S) URLs (Framer, old GCS links, etc.)
    if (url.startsWith('http')) {
        if (!_isSafeExternalUrl(url)) return null;

        try {
            const res = await axios.get(url, {
                responseType: 'arraybuffer',
                timeout: 10000,
                maxRedirects: 0
            });
            const contentType = res.headers['content-type'] || 'image/jpeg';
            const buffer = Buffer.from(res.data);
            
            return await uploadToCDN(buffer, contentType);
        } catch (err) {
            console.error('[media] external fetch failed for URL:', String(url), err.message);
            // If it's a transient failure, we might want to keep the old URL or return null.
            // Per the "Production Grade" plan, we return null to avoid leaking external images.
            return null;
        }
    }

    // 4. Block invalid formats
    console.warn(`[media] rejected invalid image source: ${url.slice(0, 50)}...`);
    return null;
}

module.exports = {
    normalizeImage
};
