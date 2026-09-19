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

{
    const { pickPrice, parseListingUrl, extractFromHtml } = require('./listingFetch');
    assert.strictEqual(pickPrice('PRICE STARTING FROM ₦320M PER UNIT'), 320000000);
    assert.strictEqual(pickPrice('₦ 320,000,000'), 320000000);
    assert.strictEqual(pickPrice('For Rent: 2 Bedroom Flat - ₦3,000,000 per annum', { sale: false }), 3000000);
    assert.strictEqual(pickPrice('renting for ₦14,000,000/year', { sale: false }), 14000000);
    assert.strictEqual(
        pickPrice(
            '4-Bedroom Terrace Duplex + Study — Durumi, Abuja. For Rent. Asking ₦15,000,000/year. Physically inspected.',
            { sale: false }
        ),
        15000000
    );
    assert.strictEqual(pickPrice('rent-n3m service charge n150,000', { sale: false }), 3000000);
    assert.strictEqual(pickPrice('₦3', { sale: false }), null);
    assert.strictEqual(pickPrice('₦14', { sale: false }), null);
    assert.strictEqual(pickPrice('Price: ₦ 198,750,000 Outright'), 198750000);
}

{
    const npc = parseListingUrl(
        'https://nigeriapropertycentre.com/for-rent/flats-apartments/abuja/lugbe-district/3666301-2-bedroom-flat'
    );
    assert.strictEqual(npc.intent, 'rent');
    assert.strictEqual(npc.bedrooms, 2);
    assert.ok(/lugbe/i.test(npc.area), npc.area);
    assert.ok(!/3666301/.test(npc.area || ''), npc.area);

    const pp = parseListingUrl(
        'https://privateproperty.ng/listings/4-bedroom-semi-detached-duplex-for-rent-villa-nova-estate-by-ceder-crest-hospital-apo-abuja-phase-2-7PDQJW'
    );
    assert.strictEqual(pp.intent, 'rent');
    assert.strictEqual(pp.bedrooms, 4);
    assert.strictEqual(pp.property_type, 'duplex');
    assert.ok(/villa nova/i.test(pp.area), pp.area);
    assert.ok(/apo/i.test(pp.area), pp.area);

    const jiji = parseListingUrl(
        'https://jiji.ng/asokoro/land-and-plots-for-sale/elite-villas-asokoro-abuja-premium-living-in-abuja-3p705DXblRpJOoaDaUpS3Cvc.html'
    );
    assert.strictEqual(jiji.intent, 'sale');
    assert.strictEqual(jiji.property_type, 'land');
    assert.ok(/asokoro/i.test(jiji.area), jiji.area);
}

{
    const { extractFromHtml } = require('./listingFetch');
    const ace = extractFromHtml(
        '<script type="application/ld+json">{"@type":"LocalBusiness","name":"3 Bedroom Apartment","description":"PRICE STARTING FROM ₦320M PER UNIT","address":{"address":"Lekki Phase 1, Lekki, Nigeria","lat":"6.44781","lng":"3.47235"}}</script>' +
            '<div class="host-name">BIORSE PROJECT LIMITED</div>' +
            '₦ 320,000,000',
        'https://aceintelng.com/x/'
    );
    assert.strictEqual(ace.price_ngn, 320000000);
    assert.ok(/lekki phase 1/i.test(ace.address), ace.address);
    assert.strictEqual(ace.lat, 6.44781);
    assert.ok(/biorse/i.test(ace.agent_name), ace.agent_name);
}

{
    const { extractFromHtml } = require('./listingFetch');
    const npc = extractFromHtml(
        '<meta property="og:title" content="For Rent: 2 Bedroom Flat, Lugbe District, Abuja - ₦3,000,000 per annum">' +
            '<script type="application/ld+json">{"@type":"RealEstateListing","name":"2 Bedroom Flat","offers":{"@type":"Offer","price":"3000000.00","priceCurrency":"NGN"}}</script>' +
            '<img alt="Cole &amp; Co Property Solicitors" src="https://images.nigeriapropertycentre.com/properties/profiles/1280_l.jpg">' +
            'Marketed by <a href="/agents/cole-co-property-solicitors">Agency</a>' +
            '06aa18c6094499-2-bedroom-flat-for-rent-lugbe-district-abuja ' +
            'https://images.nigeriapropertycentre.com/properties/images/thumbs/3668990/other-lugbe.webp',
        'https://nigeriapropertycentre.com/for-rent/flats-apartments/abuja/lugbe-district/3666301-2-bedroom-flat'
    );
    assert.strictEqual(npc.intent, 'rent');
    assert.strictEqual(npc.price_ngn, 3000000);
    assert.ok(npc.images.some((u) => /3666301/.test(u) && /webp/.test(u)), npc.images);
    assert.ok(!npc.images.some((u) => /3668990/.test(u)), npc.images);
    assert.ok(/cole/i.test(npc.agent_name), npc.agent_name);
}

{
    const { extractFromHtml } = require('./listingFetch');
    const pp = extractFromHtml(
        '<meta property="og:title" content="For rent: 4 bedroom Semi detached Duplex Villa Nova Estate">' +
            '<meta property="og:description" content="renting for ₦14,000,000/year">' +
            '<meta property="og:street-address" content="Villa Nova Estate by Ceder Crest Hospital">' +
            '<meta property="og:locality" content="Abuja Phase 2">' +
            '<meta property="og:region" content="Abuja">' +
            '<meta property="og:country-name" content="Nigeria">' +
            '<script type="application/ld+json">{"@type":"Offer","priceCurrency":"NGN","price":"1.4E7"}</script>' +
            '<script type="application/ld+json">{"@type":"SingleFamilyResidence","address":{"streetAddress":"Apo Abuja Phase 2 Abuja"}}</script>' +
            'Marketed By Heaven Justice Realty Limited' +
            '<img src="https://images.privateproperty.com.ng/large/family-standard-furnished-4-bedrooms-semi-detached-aaa.jpg">' +
            '<img src="https://privateproperty.ng/assets/launcher-icon-60.png">',
        'https://privateproperty.ng/listings/4-bedroom-semi-detached-duplex-for-rent-villa-nova-7PDQJW'
    );
    assert.strictEqual(pp.intent, 'rent');
    assert.strictEqual(pp.price_ngn, 14000000);
    assert.ok(/villa nova/i.test(pp.address), pp.address);
    assert.ok(/ceder crest|cedar crest/i.test(pp.address), pp.address);
    assert.ok(/heaven justice/i.test(pp.agent_name), pp.agent_name);
    assert.ok(pp.images.some((u) => /privateproperty\.com\.ng\/large\//.test(u)), pp.images);
    assert.ok(!pp.images.some((u) => /launcher-icon/.test(u)), pp.images);
}

{
    const { extractFromHtml } = require('./listingFetch');
    const jiji = extractFromHtml(
        '<title>Elite-Villas Asokoro -Abuja. Premium Living in Abuja. - Fortview Properties ▷ Price: ₦ 198,750,000 on Jiji.ng [Asokoro]</title>' +
            '<meta property="og:title" content="Elite-Villas Asokoro -Abuja. Premium Living in Abuja.">' +
            '<meta property="og:image" content="https://pictures-nigeria.jijistatic.net/204353125_MzAwLTQwMC0wZDZhODE5YjY1.jpg">' +
            'advert-price-view-value">₦ 198,750,000 Outright' +
            '<img src="https://pictures-nigeria.jijistatic.net/204353125_MTIwMC0xNjAwLTBkNmE4MTliNjU.webp">' +
            '<img src="https://pictures-nigeria.jijistatic.net/204353126_MzAwLTQwMC1mZWQ4MTY3YjEy.webp">',
        'https://jiji.ng/asokoro/land-and-plots-for-sale/elite-villas-asokoro-3p705DXblRpJOoaDaUpS3Cvc.html'
    );
    assert.strictEqual(jiji.price_ngn, 198750000);
    assert.ok(/fortview/i.test(jiji.agent_name), jiji.agent_name);
    assert.ok(/asokoro/i.test(jiji.address), jiji.address);
    assert.ok(/elite/i.test(jiji.address), jiji.address);
    assert.ok(jiji.images.some((u) => /204353125_MTIwMC/.test(u)), jiji.images);
    assert.ok(!jiji.images.some((u) => /204353125_MzAw/.test(u)), jiji.images);
}

{
    const { extractFromHtml, extractListingPin, inferIntentFromText, pickPrice } = require('./listingFetch');
    assert.strictEqual(
        inferIntentFromText('4-Bedroom Terrace Duplex — Durumi, Abuja. ₦15,000,000/year. For Rent.'),
        'rent'
    );
    assert.strictEqual(pickPrice('₦15,000,000/year', { sale: false }), 15000000);

    const mapsQ = extractListingPin(
        '<a href="https://www.google.com/maps?q=9.012345,7.456789">Pin</a>'
    );
    assert.strictEqual(mapsQ.lat, 9.012345);
    assert.strictEqual(mapsQ.lng, 7.456789);

    const embed = extractListingPin(
        '<iframe src="https://www.google.com/maps/embed?pb=!1m14!2d7.491234!3d9.017890!2m3"></iframe>'
    );
    assert.strictEqual(embed.lat, 9.01789);
    assert.strictEqual(embed.lng, 7.491234);

    const jsonld = extractFromHtml(
        '<script type="application/ld+json">{"@type":"Residence","geo":{"@type":"GeoCoordinates","latitude":9.0412,"longitude":7.4911},"name":"House"}</script>',
        'https://nigeriapropertycentre.com/for-rent/x'
    );
    assert.strictEqual(jsonld.lat, 9.0412);
    assert.strictEqual(jsonld.lng, 7.4911);

    const dataAttr = extractListingPin('<div data-lat="9.0501" data-lng="7.4899"></div>');
    assert.strictEqual(dataAttr.lat, 9.0501);

    const noPin = extractListingPin('<p>Durumi, Abuja. No map.</p>');
    assert.strictEqual(noPin.lat, null);
}

console.log('listingFetch.test.js ok');
