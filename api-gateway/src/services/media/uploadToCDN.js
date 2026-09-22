/**
 * PROPABRIDGE — CDN Upload Layer
 * Handles physical persistence to AWS S3.
 */

let S3Client, PutObjectCommand;
try {
    const aws = require('@aws-sdk/client-s3');
    S3Client = aws.S3Client;
    PutObjectCommand = aws.PutObjectCommand;
} catch (e) {
    // Optional in local dev when aws-sdk is not installed
}
const { v4: uuidv4 } = require('uuid');
const sharp = require('sharp');

// -- S3 SETUP --
let s3Client = null;
if (S3Client) {
    try {
        s3Client = new S3Client({
            region: (process.env.AWS_REGION || 'us-east-1').trim().replace(/['"]/g, '')
        });
    } catch (e) {
        // Ignored in dev
    }
}
const s3BucketName = (process.env.S3_BUCKET || 'propabridge-listings-099623381267').trim().replace(/['"]/g, '');

// The custom domain for production media (canonical path; see publicMediaUrl.js for serving)
const CDN_DOMAIN = process.env.CDN_DOMAIN || 'cdn.propabridge.com';
const { cdnPublicUrl, s3PublicUrl } = require('./publicMediaUrl');

/**
 * Uploads a buffer to the listings bucket and returns a public URL.
 * Default: S3 URL. Set MEDIA_PUBLIC_MODE=cdn when cdn.propabridge.com is wired.
 *
 * @param {Buffer} buffer - The image data to upload
 * @param {string} contentType - Mime type (default: image/jpeg)
 * @param {string} [objectPrefix='properties/'] - S3 object prefix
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

    try {
        const command = new PutObjectCommand({
            Bucket: s3BucketName,
            Key: fileName,
            Body: uploadBuffer,
            ContentType: uploadContentType,
            CacheControl: 'public, max-age=31536000, immutable'
        });
        
        await s3Client.send(command);
        return cdnPublicUrl(fileName) || s3PublicUrl(fileName);
    } catch (err) {
        if (process.env.NODE_ENV !== 'production') {
            console.warn('[uploadToCDN] S3 upload failed in development, saving to local disk:', err.message);
            const fs = require('fs');
            const path = require('path');
            const localDir = path.resolve(__dirname, '../../../public/uploads', objectPrefix.replace(/\/?$/, ''));
            if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });
            const localPath = path.join(localDir, path.basename(fileName));
            await fs.promises.writeFile(localPath, uploadBuffer);
            const port = process.env.PORT || 5001;
            const baseHost = process.env.BACKEND_PUBLIC_BASE || `http://localhost:${port}`;
            return `${baseHost}/uploads/${objectPrefix.replace(/\/?$/, '')}/${path.basename(fileName)}`;
        }
        throw err;
    }
}

module.exports = {
    uploadToCDN,
    CDN_DOMAIN
};
