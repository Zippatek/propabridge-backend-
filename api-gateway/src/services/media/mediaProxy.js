/**
 * Authenticated media proxy for admin UI.
 * Streams Twilio Media (Basic auth) and listings-bucket objects (S3 / GCS).
 */

const { objectPathFromUrl } = require('./publicMediaUrl');
const { getObject } = require('./objectStore');

function isTwilioMediaUrl(url) {
    try {
        const u = new URL(String(url || ''));
        return u.hostname === 'api.twilio.com' && u.pathname.includes('/Media/');
    } catch {
        return false;
    }
}

function isOurMediaUrl(url) {
    return Boolean(objectPathFromUrl(url));
}

/**
 * @param {string} url
 * @returns {Promise<{ buffer: Buffer, contentType: string }>}
 */
async function fetchProxiedMedia(url) {
    const trimmed = String(url || '').trim();
    if (!trimmed.startsWith('https://')) {
        const err = new Error('Only https URLs are allowed');
        err.status = 400;
        throw err;
    }

    if (isTwilioMediaUrl(trimmed)) {
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const token = process.env.TWILIO_AUTH_TOKEN;
        if (!sid || !token) {
            const err = new Error('Twilio credentials not configured');
            err.status = 503;
            throw err;
        }
        const auth = Buffer.from(`${sid}:${token}`).toString('base64');
        const response = await fetch(trimmed, {
            headers: { Authorization: `Basic ${auth}` },
            redirect: 'follow',
        });
        if (!response.ok) {
            const err = new Error(`Twilio media fetch failed (${response.status})`);
            err.status = response.status === 404 ? 404 : 502;
            throw err;
        }
        const arrayBuffer = await response.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        if (buffer.length < 32) {
            const err = new Error('Twilio media payload too small');
            err.status = 502;
            throw err;
        }
        const contentType = response.headers.get('content-type') || 'image/jpeg';
        return { buffer, contentType };
    }

    if (isOurMediaUrl(trimmed)) {
        const objectPath = objectPathFromUrl(trimmed);
        const { buffer, contentType } = await getObject(objectPath);
        if (!buffer || buffer.length < 32) {
            const err = new Error('Media object too small or corrupt');
            err.status = 502;
            throw err;
        }
        return { buffer, contentType: contentType || 'image/jpeg' };
    }

    const err = new Error('URL host not allowed for media proxy');
    err.status = 400;
    throw err;
}

function needsAdminMediaProxy(url) {
    const trimmed = String(url || '').trim();
    if (!trimmed) return false;
    if (isTwilioMediaUrl(trimmed)) return true;
    const path = objectPathFromUrl(trimmed);
    if (!path) return false;
    return (
        path.startsWith('authenticated-captures/') ||
        path.startsWith('field-jobs/') ||
        path.startsWith('kyc/') ||
        path.startsWith('documents/')
    );
}

module.exports = {
    fetchProxiedMedia,
    needsAdminMediaProxy,
    isTwilioMediaUrl,
    isOurGcsUrl: isOurMediaUrl,
    isOurMediaUrl,
};
