/**
 * Authenticated media proxy for admin UI.
 * Streams Twilio Media (Basic auth) and private/public GCS objects from our listings bucket.
 */

const { Storage } = require('@google-cloud/storage');
const { objectPathFromUrl, GCS_BUCKET } = require('./publicMediaUrl');

const storageConfig = {
    projectId: process.env.FIREBASE_PROJECT_ID,
    credentials: {
        client_email: process.env.FIREBASE_CLIENT_EMAIL,
        private_key: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    },
};

const storage =
    storageConfig.projectId && storageConfig.credentials.client_email
        ? new Storage(storageConfig)
        : new Storage();

function isTwilioMediaUrl(url) {
    try {
        const u = new URL(String(url || ''));
        return u.hostname === 'api.twilio.com' && u.pathname.includes('/Media/');
    } catch {
        return false;
    }
}

function isOurGcsUrl(url) {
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

    if (isOurGcsUrl(trimmed)) {
        const objectPath = objectPathFromUrl(trimmed);
        const file = storage.bucket(GCS_BUCKET).file(objectPath);
        const [exists] = await file.exists();
        if (!exists) {
            const err = new Error('GCS object not found');
            err.status = 404;
            throw err;
        }
        const [metadata] = await file.getMetadata();
        const [buffer] = await file.download();
        if (!buffer || buffer.length < 32) {
            const err = new Error('GCS object too small or corrupt');
            err.status = 502;
            throw err;
        }
        const contentType = metadata.contentType || 'image/jpeg';
        return { buffer, contentType };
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
    // Private-ish prefixes — always proxy so ACL changes don't break Queue.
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
    isOurGcsUrl,
};
