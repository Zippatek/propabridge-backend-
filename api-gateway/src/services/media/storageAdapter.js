/**
 * PROPABRIDGE — Unified Media Storage Adapter
 *
 * Provides resilient picture upload handling across GCS and local development:
 * 1. Automatic GCS credential detection (Firebase SA key, GOOGLE_APPLICATION_CREDENTIALS, ADC).
 * 2. Automatic local filesystem fallback when running in development without cloud bucket keys.
 * 3. Safe GCS write handling without Uniform Bucket-Level Access ACL errors.
 * 4. Image compression and WebP normalization via Sharp (auto-orient EXIF, resize, 82% quality).
 */

const { Storage } = require('@google-cloud/storage');
const { v4: uuidv4 } = require('uuid');
const sharp = require('sharp');
const path = require('path');
const fs = require('fs');
const { gcsPublicUrl, cdnPublicUrl } = require('./publicMediaUrl');

const GCS_BUCKET = process.env.GCS_BUCKET || 'propabridge-listings-us';
const MEDIA_PUBLIC_MODE = (process.env.MEDIA_PUBLIC_MODE || 'gcs').toLowerCase();
const LOCAL_UPLOADS_DIR = path.resolve(__dirname, '../../../public/uploads');

let _gcsClient = null;
let _gcsAvailable = null;

function getGcsClient() {
    if (_gcsClient) return _gcsClient;

    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    const privateKey = process.env.FIREBASE_PRIVATE_KEY ? process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n') : null;
    const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT;

    if (clientEmail && privateKey) {
        _gcsClient = new Storage({
            projectId,
            credentials: { client_email: clientEmail, private_key: privateKey },
        });
        _gcsAvailable = true;
        return _gcsClient;
    }

    if (process.env.GOOGLE_APPLICATION_CREDENTIALS && fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
        _gcsClient = new Storage();
        _gcsAvailable = true;
        return _gcsClient;
    }

    // On GCP (Cloud Run / App Engine / GKE), ADC is ambient
    if (process.env.K_SERVICE || process.env.GAE_SERVICE) {
        _gcsClient = new Storage();
        _gcsAvailable = true;
        return _gcsClient;
    }

    // Attempt default initialization; if credentials missing in local dev, fallback flag activates
    try {
        _gcsClient = new Storage();
        return _gcsClient;
    } catch (err) {
        console.warn('[storageAdapter] GCS credentials not found, will use local storage fallback:', err.message);
        _gcsAvailable = false;
        return null;
    }
}

function ensureLocalDir(subfolder) {
    const target = path.join(LOCAL_UPLOADS_DIR, subfolder);
    if (!fs.existsSync(target)) {
        fs.mkdirSync(target, { recursive: true });
    }
    return target;
}

async function optimizeImage(buffer, originalMimetype, maxDimension = 2560) {
    if (!originalMimetype || !originalMimetype.startsWith('image/')) {
        return { buffer, mimetype: originalMimetype, ext: 'bin' };
    }

    if (originalMimetype === 'image/gif' || originalMimetype === 'image/svg+xml') {
        const ext = originalMimetype === 'image/gif' ? 'gif' : 'svg';
        return { buffer, mimetype: originalMimetype, ext };
    }

    try {
        const processed = await sharp(buffer)
            .rotate()
            .resize({
                width: maxDimension,
                height: maxDimension,
                fit: 'inside',
                withoutEnlargement: true,
            })
            .webp({ quality: 82 })
            .toBuffer();

        return {
            buffer: processed,
            mimetype: 'image/webp',
            ext: 'webp',
        };
    } catch (err) {
        console.warn('[storageAdapter] Sharp optimization failed, using original buffer:', err.message);
        const ext = (originalMimetype.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
        return { buffer, mimetype: originalMimetype, ext };
    }
}

async function uploadMediaFile({
    buffer,
    mimetype,
    originalname = 'image',
    folder = 'properties',
    optimize = true,
    maxDimension = 2560,
}) {
    if (!buffer || !Buffer.isBuffer(buffer)) {
        throw new Error('Valid buffer is required for upload.');
    }

    const cleanFolder = folder.replace(/^\/+|\/+$/g, '');

    let finalBuffer = buffer;
    let finalMimetype = mimetype || 'application/octet-stream';
    let ext = (originalname.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '');

    if (optimize && finalMimetype.startsWith('image/')) {
        const result = await optimizeImage(buffer, finalMimetype, maxDimension);
        finalBuffer = result.buffer;
        finalMimetype = result.mimetype;
        ext = result.ext;
    }

    const filename = `${uuidv4()}.${ext}`;
    const objectPath = `${cleanFolder}/${filename}`;

    const client = getGcsClient();

    if (client && _gcsAvailable !== false) {
        try {
            const bucket = client.bucket(GCS_BUCKET);
            const file = bucket.file(objectPath);

            await file.save(finalBuffer, {
                metadata: {
                    contentType: finalMimetype,
                    cacheControl: 'public, max-age=31536000, immutable',
                },
                resumable: false,
            });

            try {
                await file.makePublic();
            } catch (aclErr) {
                if (!/uniform bucket-level access/i.test(aclErr.message)) {
                    console.debug('[storageAdapter] makePublic skipped/note:', aclErr.message);
                }
            }

            const url = MEDIA_PUBLIC_MODE === 'cdn' ? cdnPublicUrl(objectPath) : gcsPublicUrl(objectPath);
            return {
                url,
                path: objectPath,
                size: finalBuffer.length,
                mimetype: finalMimetype,
            };
        } catch (gcsErr) {
            console.error('[storageAdapter] GCS upload error:', gcsErr.message);

            if (!process.env.K_SERVICE && !process.env.GAE_SERVICE) {
                console.warn('[storageAdapter] Falling back to local disk storage for development...');
                _gcsAvailable = false;
            } else {
                throw gcsErr;
            }
        }
    }

    const localDir = ensureLocalDir(cleanFolder);
    const localFilePath = path.join(localDir, filename);
    await fs.promises.writeFile(localFilePath, finalBuffer);

    const port = process.env.PORT || 3000;
    const baseHost = process.env.BACKEND_PUBLIC_BASE || `http://localhost:${port}`;
    const localUrl = `${baseHost}/uploads/${cleanFolder}/${filename}`;

    return {
        url: localUrl,
        path: objectPath,
        size: finalBuffer.length,
        mimetype: finalMimetype,
    };
}

module.exports = {
    uploadMediaFile,
    optimizeImage,
    getGcsClient,
};
