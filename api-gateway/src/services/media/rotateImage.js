/**
 * PROPABRIDGE — Image Rotation Service
 *
 * Rotates an image by specified degrees (default 90° clockwise),
 * optimizes to WebP, and uploads it to storage.
 */

const sharp = require('sharp');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const { uploadToCDN } = require('./uploadToCDN');
const { getObject } = require('./objectStore');

/**
 * Extracts the storage object key or local path from an image URL.
 */
function extractPathFromUrl(imageUrl) {
    if (!imageUrl) return null;
    try {
        const u = new URL(imageUrl);
        return u.pathname.replace(/^\/+/, '');
    } catch {
        return imageUrl.replace(/^\/+/, '');
    }
}

/**
 * Loads an image buffer from local disk, S3 object store, or remote URL.
 */
async function getImageBuffer(imageUrl) {
    if (!imageUrl) throw new Error('imageUrl is required for rotation.');

    const cleanPath = extractPathFromUrl(imageUrl);

    // 1. Check local public/uploads directory first
    if (cleanPath.startsWith('uploads/')) {
        const relativeUpload = cleanPath.replace(/^uploads\//, '');
        const localPath = path.resolve(__dirname, '../../../public/uploads', relativeUpload);
        if (fs.existsSync(localPath)) {
            return await fs.promises.readFile(localPath);
        }
    }

    // 2. Try fetching from object store (S3 or GCS) if it looks like a bucket key
    if (cleanPath && !cleanPath.startsWith('http') && !cleanPath.includes('://')) {
        try {
            const result = await getObject(cleanPath);
            if (result && result.buffer) return result.buffer;
        } catch (err) {
            // Fall through to remote fetch
        }
    }

    // 3. Remote URL fetch via axios
    const targetUrl = imageUrl.startsWith('http') 
        ? imageUrl 
        : `http://localhost:${process.env.PORT || 5001}/${cleanPath}`;

    const response = await axios.get(targetUrl, {
        responseType: 'arraybuffer',
        timeout: 15000,
        headers: { 'User-Agent': 'Propabridge-Image-Rotator' },
    });

    return Buffer.from(response.data);
}

/**
 * Rotates an image and uploads the rotated version.
 *
 * @param {Object} options
 * @param {string} options.imageUrl - Existing URL or key of the image
 * @param {number} [options.degrees=90] - Degrees to rotate clockwise (default: 90)
 * @param {string} [options.prefix='properties/'] - Storage prefix folder
 * @returns {Promise<{ url: string, path: string }>}
 */
async function rotateImage({ imageUrl, degrees = 90, prefix = 'properties/' }) {
    if (!imageUrl) {
        throw new Error('imageUrl is required.');
    }

    const buffer = await getImageBuffer(imageUrl);

    // Rotate and normalize to high quality WebP
    const rotatedBuffer = await sharp(buffer)
        .rotate(Number(degrees) || 90)
        .webp({ quality: 85 })
        .toBuffer();

    const normalizedPrefix = prefix.replace(/\/?$/, '/');
    const newUrl = await uploadToCDN(rotatedBuffer, 'image/webp', normalizedPrefix);

    let objectName = newUrl;
    try {
        const u = new URL(newUrl);
        objectName = u.pathname.replace(/^\/+/, '');
    } catch {
        objectName = newUrl.split('/').slice(3).join('/');
    }

    return {
        url: newUrl,
        path: objectName,
    };
}

module.exports = {
    rotateImage,
    getImageBuffer,
};
