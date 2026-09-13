/**
 * Run: node api-gateway/src/services/listingFetch.test.js
 */
'use strict';

const assert = require('assert');
const { parseListingUrl, mergeListingFacts, hostLabel } = require('./listingFetch');

{
    const u =
        'https://propertypro.ng/property/5-bedroom-house-for-rent-maitama-district-abuja-diplomatic-zone-maitama-abuja-7PMNM';
    const p = parseListingUrl(u);
    assert.strictEqual(p.source, 'PropertyPro');
    assert.strictEqual(p.bedrooms, 5);
    assert.strictEqual(p.intent, 'rent');
    assert.strictEqual(p.property_type, 'house');
    assert.ok(/maitama/i.test(p.area), p.area);
    assert.ok(/abuja/i.test(p.area), p.area);
    assert.ok(!/7PMNM/i.test(p.area), p.area);
    assert.ok(/5-bed/.test(p.claimed));
    assert.ok(/rent/i.test(p.claimed));
}

{
    const p = parseListingUrl('https://nigeriapropertycentre.com/for-sale/3-bedroom-duplex-gwarinpa-abuja');
    assert.strictEqual(p.source, 'Nigeria Property Centre');
    assert.strictEqual(p.bedrooms, 3);
    assert.strictEqual(p.intent, 'sale');
    assert.strictEqual(p.property_type, 'duplex');
}

{
    assert.strictEqual(hostLabel('www.jiji.ng'), 'Jiji');
    const merged = mergeListingFacts(
        parseListingUrl('https://propertypro.ng/property/5-bedroom-house-for-rent-maitama-abuja-abc12'),
        { title: '5 Bedroom House', price_ngn: 15000000, images: ['https://cdn.example/a.jpg'], bedrooms: 5 }
    );
    assert.strictEqual(merged.price_ngn, 15000000);
    assert.strictEqual(merged.images.length, 1);
    assert.strictEqual(merged.fetched, true);
}

{
    const { extractFromHtml } = require('./listingFetch');
    const html =
        '<meta property="og:title" content="Houses Block of Flats Abuja Katampe District Main 3461777">' +
        '<meta property="og:description" content="Pay into my personal account. Another buyer is ready in 48 hours.">';
    const facts = extractFromHtml(html, 'https://nigeriapropertycentre.com/x');
    assert.ok(facts.payment_signals.personal_account);
    assert.ok(facts.payment_signals.urgency_48h);
}

{
    const { extractFromHtml } = require('./listingFetch');
    const html =
        '<script type="application/ld+json">{"@type":"Product","name":"House","seller":{"name":"Katampe Homes Ltd"}}</script>';
    const facts = extractFromHtml(html, 'https://nigeriapropertycentre.com/x');
    assert.strictEqual(facts.agent_name, 'Katampe Homes Ltd');
}

{
    const { extractFromHtml } = require('./listingFetch');
    const html =
        '<h2>Marketed by</h2><img alt="Yoma Diru Nigeria Limited" src="https://img.example/a.jpg" />' +
        '<a href="/agents/yoma-diru-nigeria-limited">Agency</a>';
    const facts = extractFromHtml(html, 'https://nigeriapropertycentre.com/x');
    assert.strictEqual(facts.agent_name, 'Yoma Diru Nigeria Limited');
}

console.log('listingFetch.test.js ok');
