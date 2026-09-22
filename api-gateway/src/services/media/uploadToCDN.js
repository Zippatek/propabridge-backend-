/**
 * PROPABRIDGE — CDN Upload Layer
 * Handles physical persistence to Google Cloud Storage.
 */

const { Storage } = require('@google-cloud/storage');
const { v4: uuidv4 } = require('uuid');
const sharp = require('sharp');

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

// The custom domain for production media (canonical path; see publicMediaUrl.js for serving)
const CDN_DOMAIN = process.env.CDN_DOMAIN || 'cdn.propabridge.com';
const { gcsPublicUrl, cdnPublicUrl } = require('./publicMediaUrl');

/**
 * Uploads a buffer to the listings bucket and returns a public URL.
 * Default: GCS URL (works today). Set MEDIA_PUBLIC_MODE=cdn when cdn.propabridge.com is wired.
 *
 * @param {Buffer} buffer - The image data to upload
 * @param {string} contentType - Mime type (default: image/jpeg)
 * @param {string} [objectPrefix='properties/'] - GCS object prefix
 * @returns {Promise<string>} - Public absolute URL
 */
async function uploadToCDN(buffer, contentType = 'image/jpeg', objectPrefix = 'properties/') {
    let uploadBuffer = buffer;
    let uploadContentType = contentType;

    // Automatically compress and normalize images to WebP
    if (contentType && contentType.startsWith('image/')) {
        try {
            uploadBuffer = await sharp(buffer)
                .rotate() // Auto-orient based on EXIF data
                .webp({ quality: 80 }) // Compress to WebP at 80% quality
                .toBuffer();
            uploadContentType = 'image/webp';
        } catch (err) {
            console.error('[media-compress] sharp compression failed, uploading raw:', err.message);
        }
    }

    const ext = (uploadContentType.split('/')[1] || 'webp').replace('jpeg', 'jpg');
    const fileName = `${objectPrefix.replace(/\/?$/, '/')}${uuidv4()}.${ext === 'jpg' ? 'jpg' : ext}`;
    const file = bucket.file(fileName);

    await file.save(uploadBuffer, {
        metadata: { 
            contentType: uploadContentType,
            cacheControl: 'public, max-age=31536000, immutable'
        },
        resumable: false,
    });

    try {
        await file.makePublic();
    } catch {
        // Uniform bucket-level access or IAM policy handles read permissions
    }

    const mode = (process.env.MEDIA_PUBLIC_MODE || 'gcs').toLowerCase();
    return mode === 'cdn' ? cdnPublicUrl(fileName) : gcsPublicUrl(fileName);
}

module.exports = {
    uploadToCDN,
    CDN_DOMAIN
};
