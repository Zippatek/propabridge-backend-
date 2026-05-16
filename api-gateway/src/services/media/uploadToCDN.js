/**
 * PROPABRIDGE — CDN Upload Layer
 * Handles physical persistence to Google Cloud Storage.
 */

const { Storage } = require('@google-cloud/storage');
const { v4: uuidv4 } = require('uuid');

// Use the same credential logic as firebase.js to ensure we can connect in the sandbox/prod
const storageConfig = {
    projectId: process.env.FIREBASE_PROJECT_ID,
    credentials: {
        client_email: process.env.FIREBASE_CLIENT_EMAIL,
        private_key: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    }
};

const storage = (storageConfig.projectId && storageConfig.credentials.client_email) 
    ? new Storage(storageConfig)
    : new Storage(); // Fallback to default credentials if env vars are missing

const bucketName = process.env.GCS_BUCKET || 'propabridge-listings-us';
const bucket = storage.bucket(bucketName);

// The custom domain for production media
const CDN_DOMAIN = process.env.CDN_DOMAIN || 'cdn.propabridge.com';

/**
 * Uploads a buffer to the CDN bucket and returns the public URL.
 * 
 * @param {Buffer} buffer - The image data to upload
 * @param {string} contentType - Mime type (default: image/jpeg)
 * @returns {Promise<string>} - The absolute CDN URL
 */
async function uploadToCDN(buffer, contentType = 'image/jpeg') {
    const fileName = `properties/${uuidv4()}.jpg`;
    const file = bucket.file(fileName);

    await file.save(buffer, {
        metadata: { contentType },
        resumable: false,
        public: true,
    });

    return `https://${CDN_DOMAIN}/${fileName}`;
}

module.exports = {
    uploadToCDN,
    CDN_DOMAIN
};
