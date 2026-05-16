/**
 * Test Image Normalization
 */
require('dotenv').config();
const { normalizeImage } = require('../src/services/media/normalizeImage');

async function test() {
    const testUrl = 'https://images.unsplash.com/photo-1613490493576-7fde63acd811?auto=format&fit=crop&q=80&w=800';
    console.log('Testing normalization for:', testUrl);
    
    try {
        const cdnUrl = await normalizeImage(testUrl);
        console.log('Resulting CDN URL:', cdnUrl);
    } catch (err) {
        console.error('Normalization failed:', err.message);
    }
}

test();
