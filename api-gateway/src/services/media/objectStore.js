/**
 * Listings media writes. Production is S3 after the AWS cutover deleted
 * gs://propabridge-listings-us. Set MEDIA_STORAGE=gcs only for local GCS.
 */

let S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command;
try {
    const aws = require('@aws-sdk/client-s3');
    S3Client = aws.S3Client;
    PutObjectCommand = aws.PutObjectCommand;
    GetObjectCommand = aws.GetObjectCommand;
    DeleteObjectCommand = aws.DeleteObjectCommand;
    ListObjectsV2Command = aws.ListObjectsV2Command;
} catch (e) {
    // Optional in local dev when aws-sdk is not installed
}

let getSignedUrl;
try {
    getSignedUrl = require('@aws-sdk/s3-request-presigner').getSignedUrl;
} catch (e) {
    // Optional in local dev
}
const { Storage } = require('@google-cloud/storage');
const {
    GCS_BUCKET,
    gcsPublicUrl,
    toPublicMediaUrl,
    cdnPublicUrl,
} = require('./publicMediaUrl');

const AWS_REGION = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1';
const S3_BUCKET = process.env.S3_BUCKET || 'propabridge-listings-099623381267';

let _s3 = null;
let _gcs = null;
let _loggedBackend = false;

function usesS3() {
    const storage = String(process.env.MEDIA_STORAGE || '').toLowerCase();
    if (storage === 'gcs') return false;
    if (storage === 's3' || storage === 'dual') return true;
    const pub = String(process.env.MEDIA_PUBLIC_MODE || '').toLowerCase();
    if (pub === 's3' || pub === 'cdn') return true;
    return true;
}

function listingsBucket() {
    return usesS3() ? S3_BUCKET : GCS_BUCKET;
}

function s3() {
    if (!_s3) _s3 = new S3Client({ region: AWS_REGION });
    return _s3;
}

function gcsBucket() {
    if (!_gcs) _gcs = new Storage();
    return _gcs.bucket(GCS_BUCKET);
}

function logBackendOnce() {
    if (_loggedBackend) return;
    _loggedBackend = true;
    console.log(
        `[objectStore] backend=${usesS3() ? 's3' : 'gcs'} bucket=${listingsBucket()} region=${AWS_REGION}`,
    );
}

function publicUrlForKey(key) {
    const path = String(key || '').replace(/^\/+/, '');
    return toPublicMediaUrl(path) || cdnPublicUrl(path) || gcsPublicUrl(path);
}

/**
 * @param {{ key: string, buffer: Buffer, contentType?: string, cacheControl?: string, isPublic?: boolean }} opts
 * @returns {Promise<string>} browser-loadable HTTPS URL
 */
async function putObject({ key, buffer, contentType, cacheControl, isPublic = true }) {
    if (!key || !Buffer.isBuffer(buffer)) {
        throw new Error('putObject requires key and a Buffer');
    }
    const objectKey = String(key).replace(/^\/+/, '');
    const type = contentType || 'application/octet-stream';
    const cache =
        cacheControl ||
        (isPublic ? 'public, max-age=31536000, immutable' : 'private, max-age=0');
    logBackendOnce();

    if (usesS3()) {
        try {
            await s3().send(
                new PutObjectCommand({
                    Bucket: S3_BUCKET,
                    Key: objectKey,
                    Body: buffer,
                    ContentType: type,
                    CacheControl: cache,
                }),
            );
            return publicUrlForKey(objectKey);
        } catch (s3Err) {
            if (process.env.NODE_ENV !== 'production') {
                console.warn('[objectStore] S3 upload failed in development, saving to local disk:', s3Err.message);
                const fs = require('fs');
                const path = require('path');
                const localDir = path.resolve(__dirname, '../../../public/uploads', path.dirname(objectKey));
                if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });
                const localPath = path.join(localDir, path.basename(objectKey));
                await fs.promises.writeFile(localPath, buffer);
                const port = process.env.PORT || 5001;
                const baseHost = process.env.BACKEND_PUBLIC_BASE || `http://localhost:${port}`;
                return `${baseHost}/uploads/${objectKey}`;
            }
            throw s3Err;
        }
    }

    const file = gcsBucket().file(objectKey);
    await file.save(buffer, {
        metadata: { contentType: type, cacheControl: cache },
        resumable: false,
        public: !!isPublic,
    });
    return publicUrlForKey(objectKey);
}

/**
 * @param {string} key
 * @returns {Promise<{ buffer: Buffer, contentType: string }>}
 */
async function getObject(key) {
    const objectKey = String(key || '').replace(/^\/+/, '');
    if (!objectKey) {
        const err = new Error('Object key required');
        err.status = 400;
        throw err;
    }
    logBackendOnce();

    if (usesS3()) {
        try {
            const res = await s3().send(
                new GetObjectCommand({ Bucket: S3_BUCKET, Key: objectKey }),
            );
            const bytes = await res.Body.transformToByteArray();
            const buffer = Buffer.from(bytes);
            return {
                buffer,
                contentType: res.ContentType || 'application/octet-stream',
            };
        } catch (err) {
            const name = err && (err.name || err.Code);
            if (name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) {
                const missing = new Error('Object not found');
                missing.status = 404;
                throw missing;
            }
            throw err;
        }
    }

    const file = gcsBucket().file(objectKey);
    const [exists] = await file.exists();
    if (!exists) {
        const missing = new Error('GCS object not found');
        missing.status = 404;
        throw missing;
    }
    const [metadata] = await file.getMetadata();
    const [buffer] = await file.download();
    return {
        buffer,
        contentType: metadata.contentType || 'application/octet-stream',
    };
}

/**
 * @param {string} prefix
 * @param {number} [max]
 * @returns {Promise<string[]>}
 */
async function listKeys(prefix, max = 5000) {
    const keys = [];
    const cap = Math.max(1, Number(max) || 5000);
    logBackendOnce();
    if (usesS3()) {
        let token;
        do {
            const res = await s3().send(
                new ListObjectsV2Command({
                    Bucket: S3_BUCKET,
                    Prefix: String(prefix || ''),
                    ContinuationToken: token,
                    MaxKeys: Math.min(1000, cap - keys.length),
                }),
            );
            for (const obj of res.Contents || []) {
                if (obj.Key && !obj.Key.endsWith('/')) keys.push(obj.Key);
                if (keys.length >= cap) return keys;
            }
            token = res.IsTruncated ? res.NextContinuationToken : undefined;
        } while (token);
        return keys;
    }
    const [files] = await gcsBucket().getFiles({ prefix: String(prefix || '') });
    for (const f of files) {
        if (f.name.endsWith('/')) continue;
        keys.push(f.name);
        if (keys.length >= cap) break;
    }
    return keys;
}

/**
 * @param {string} key
 */
async function deleteObject(key) {
    const objectKey = String(key || '').replace(/^\/+/, '');
    if (!objectKey) return;
    logBackendOnce();
    if (usesS3()) {
        await s3().send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key: objectKey }));
        return;
    }
    await gcsBucket().file(objectKey).delete();
}

/**
 * @param {string} key
 * @param {number} [expiresInSeconds]
 * @returns {Promise<string>}
 */
async function signedGetUrl(key, expiresInSeconds = 7 * 24 * 60 * 60) {
    const objectKey = String(key || '').replace(/^\/+/, '');
    logBackendOnce();
    if (usesS3()) {
        try {
            return await getSignedUrl(
                s3(),
                new GetObjectCommand({ Bucket: S3_BUCKET, Key: objectKey }),
                { expiresIn: expiresInSeconds },
            );
        } catch (err) {
            if (process.env.NODE_ENV !== 'production') {
                const port = process.env.PORT || 5001;
                const baseHost = process.env.BACKEND_PUBLIC_BASE || `http://localhost:${port}`;
                return `${baseHost}/uploads/${objectKey}`;
            }
            throw err;
        }
    }
    const file = gcsBucket().file(objectKey);
    const [url] = await file.getSignedUrl({
        action: 'read',
        expires: Date.now() + expiresInSeconds * 1000,
        version: 'v4',
    });
    return url;
}

module.exports = {
    usesS3,
    listingsBucket,
    publicUrlForKey,
    putObject,
    getObject,
    listKeys,
    deleteObject,
    signedGetUrl,
    S3_BUCKET,
};
