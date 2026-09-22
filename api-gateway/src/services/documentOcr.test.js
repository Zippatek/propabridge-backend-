/**
 * Run: node api-gateway/src/services/documentOcr.test.js
 */
'use strict';

const assert = require('assert');
const { novaOcrInput, isPdfBuffer, namesLooselyMatch } = require('./documentOcr');

{
    const pdf = Buffer.from('%PDF-1.4 junk');
    assert.strictEqual(isPdfBuffer(pdf), true);
    const routed = novaOcrInput(pdf, 'image/jpeg', 'https://cdn.example/verify/doc.webp');
    assert.strictEqual(routed.images.length, 0);
    assert.strictEqual(routed.documents.length, 1);
    assert.strictEqual(routed.documents[0].mimeType, 'application/pdf');
    assert.strictEqual(routed.documents[0].name, 'title-document');
}

{
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    assert.strictEqual(isPdfBuffer(jpeg), false);
    const routed = novaOcrInput(jpeg, 'image/jpeg', 'https://cdn.example/verify/page.jpg');
    assert.strictEqual(routed.documents.length, 0);
    assert.strictEqual(routed.images.length, 1);
}

{
    const routed = novaOcrInput(Buffer.from('not-pdf'), 'application/pdf', 'https://cdn.example/a.pdf');
    assert.strictEqual(routed.documents.length, 1);
    assert.strictEqual(routed.images.length, 0);
}

{
    assert.strictEqual(namesLooselyMatch('Muhammad Muhammad Tukur', 'Muhammad'), true);
    assert.strictEqual(namesLooselyMatch('Ada Musa', 'Chinedu Okeke'), false);
}

console.log('documentOcr.test.js ok');
