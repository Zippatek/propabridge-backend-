/**
 * Sniff image bytes and prepare them for Amazon Nova vision.
 * WordPress/Jetpack often returns WebP for a .jpeg URL when Accept prefers webp.
 * Declaring jpeg while sending webp bytes is what leaks MIME errors to buyers.
 */

'use strict';

function detectImageFormat(buf) {
    if (!buf || !Buffer.isBuffer(buf) || buf.length < 12) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'gif';
    if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') {
        return 'webp';
    }
    return null;
}

function mimeFromFormat(format) {
    if (format === 'jpeg') return 'image/jpeg';
    if (format === 'png') return 'image/png';
    if (format === 'gif') return 'image/gif';
    if (format === 'webp') return 'image/webp';
    return 'image/jpeg';
}

/**
 * Nova accepts jpeg/png/gif/webp, but we convert webp (and unknown) to jpeg so the
 * declared format always matches the bytes.
 */
async function toJpegForVision(buf) {
    const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
    const format = detectImageFormat(raw);
    if (format === 'jpeg' || format === 'png' || format === 'gif') {
        return { bytes: raw, mimeType: mimeFromFormat(format), format };
    }
    const sharp = require('sharp');
    const bytes = await sharp(raw).rotate().jpeg({ quality: 90 }).toBuffer();
    return { bytes, mimeType: 'image/jpeg', format: 'jpeg' };
}

module.exports = {
    detectImageFormat,
    mimeFromFormat,
    toJpegForVision,
};
