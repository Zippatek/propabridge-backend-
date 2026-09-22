/**
 * Run: node api-gateway/src/services/media/imageBytes.test.js
 */
'use strict';

const assert = require('assert');
const sharp = require('sharp');
const { detectImageFormat, toJpegForVision } = require('./imageBytes');

{
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    assert.strictEqual(detectImageFormat(jpeg), 'jpeg');
}

{
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
    assert.strictEqual(detectImageFormat(png), 'png');
}

{
    const header = Buffer.alloc(12);
    header.write('RIFF', 0);
    header.write('WEBP', 8);
    assert.strictEqual(detectImageFormat(header), 'webp');
}

(async () => {
    const webp = await sharp({
        create: { width: 2, height: 2, channels: 3, background: { r: 12, g: 40, b: 80 } },
    })
        .webp()
        .toBuffer();
    assert.strictEqual(detectImageFormat(webp), 'webp');
    const out = await toJpegForVision(webp);
    assert.strictEqual(out.mimeType, 'image/jpeg');
    assert.strictEqual(detectImageFormat(out.bytes), 'jpeg');
    console.log('imageBytes.test.js ok');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
