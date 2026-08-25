require('dotenv').config();
const { uploadToCDN } = require('./src/services/media/uploadToCDN');

async function run() {
    try {
        // Create a tiny valid 1x1 PNG image buffer
        const buffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
        console.log('Uploading test image to S3...');
        const url = await uploadToCDN(buffer, 'image/png', 'test-uploads/');
        console.log('Upload successful! URL:', url);
    } catch (e) {
        console.error('Upload failed:', e);
    }
}
run();
