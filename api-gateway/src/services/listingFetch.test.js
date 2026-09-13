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

{
    const p = parseListingUrl(
        'https://www.abujaproperties.com/properties/brand-new-4-bedroom-duplex-at-guzape-4/'
    );
    assert.strictEqual(p.bedrooms, 4);
    assert.strictEqual(p.property_type, 'duplex');
    assert.ok(/guzape/i.test(p.area), p.area);
    assert.ok(!/properties/i.test(p.area), p.area);
    assert.ok(!/\b4\b/.test(p.area), p.area);
}

{
    const { extractFromHtml, extractGalleryImages } = require('./listingFetch');
    const html =
        '<h1>Brand New 4 Bedroom Duplex at Guzape</h1>' +
        'City: Abuja Area: Guzape State/County: Abuja' +
        'This lovely property is available for sale at Guzape. Price is: ₦800,000,000' +
        '<a href=https://www.abujaproperties.com/wp-content/uploads/2026/09/AG1-1.png title rel=prettyPhoto class=prettygalery>' +
        '<img src=https://www.abujaproperties.com/wp-content/uploads/2026/09/AG1-1-835x467.png>' +
        '<a href=https://www.abujaproperties.com/wp-content/uploads/2026/09/AG2-1.png rel=prettyPhoto class=prettygalery>' +
        '<a href="https://www.abujaproperties.com/properties/other-listing/"><img src="https://www.abujaproperties.com/wp-content/uploads/2026/09/AL1-525x328.png"></a>' +
        '<img src="https://www.abujaproperties.com/wp-content/uploads/2015/11/logo-300x178.png">';
    const facts = extractFromHtml(html, 'https://www.abujaproperties.com/properties/x/');
    assert.ok(/guzape/i.test(facts.title), facts.title);
    assert.ok(/guzape/i.test(facts.address), facts.address);
    assert.ok(!/properties at/i.test(facts.address || ''), facts.address);
    assert.strictEqual(facts.intent, 'sale');
    assert.strictEqual(facts.price_ngn, 800000000);
    const gallery = extractGalleryImages(html, 'https://www.abujaproperties.com/properties/x/');
    assert.ok(gallery.some((u) => /AG1-1\.png$/.test(u)), gallery);
    assert.ok(gallery.some((u) => /AG2-1\.png$/.test(u)), gallery);
    assert.ok(!gallery.some((u) => /AL1/.test(u)), gallery);
    assert.ok(!gallery.some((u) => /logo/.test(u)), gallery);
    assert.ok(!gallery.some((u) => /835x467/.test(u)), gallery);
}

{
    const merged = mergeListingFacts(
        parseListingUrl('https://www.abujaproperties.com/properties/brand-new-4-bedroom-duplex-at-guzape-4/'),
        {
            title: 'Brand New 4 Bedroom Duplex at Guzape',
            address: 'Guzape, Abuja',
            price_ngn: 800000000,
            intent: 'sale',
            images: ['https://www.abujaproperties.com/wp-content/uploads/2026/09/AG1-1.png'],
            bedrooms: 4,
        }
    );
    assert.strictEqual(merged.listing_type, 'sale');
    assert.ok(/guzape/i.test(merged.area), merged.area);
    assert.ok(!/properties/i.test(merged.area), merged.area);
    assert.strictEqual(merged.images.length, 1);
    assert.strictEqual(merged.pin_precision, 'area');
}

console.log('listingFetch.test.js ok');
