/**
 * Run: node api-gateway/src/services/areaIntel.test.js
 */
'use strict';

const assert = require('assert');
const {
    isIndividualListingUrl,
    looksLikeSearchResultPage,
    extractSingleAskingPrice,
} = require('./areaIntel');

{
    assert.strictEqual(
        isIndividualListingUrl(
            'https://nigeriapropertycentre.com/for-rent/flats-apartments/abuja/lugbe-district/3666301-2-bedroom-flat',
        ),
        true,
    );
    assert.strictEqual(
        isIndividualListingUrl('https://nigeriapropertycentre.com/for-rent/abuja/asokoro'),
        false,
    );
    assert.strictEqual(
        isIndividualListingUrl('https://www.nigeriapropertycentre.com/for-rent/houses/abuja?q=asokoro'),
        false,
    );
    assert.strictEqual(
        isIndividualListingUrl(
            'https://propertypro.ng/property/5-bedroom-house-for-rent-maitama-district-abuja-diplomatic-zone-maitama-abuja-7PMNM',
        ),
        true,
    );
    assert.strictEqual(
        isIndividualListingUrl('https://www.propertypro.ng/property-for-rent/in/abuja/asokoro'),
        false,
    );
}

{
    assert.strictEqual(
        looksLikeSearchResultPage(
            'Houses for rent in Asokoro — 524 available',
            'Prices from ₦2.5m – ₦70.0m',
            'https://nigeriapropertycentre.com/for-rent/abuja/asokoro',
        ),
        true,
    );
    assert.strictEqual(
        looksLikeSearchResultPage(
            '4 bedroom house for rent in Asokoro',
            '₦15,000,000 per annum',
            'https://nigeriapropertycentre.com/for-rent/houses/abuja/asokoro/3666301-4-bedroom',
        ),
        false,
    );
}

{
    assert.strictEqual(extractSingleAskingPrice('524 available. ₦2.5m – ₦70.0m'), null);
    assert.strictEqual(extractSingleAskingPrice('For rent ₦15,000,000 per annum in Asokoro'), 15000000);
    assert.strictEqual(extractSingleAskingPrice('Asking ₦12m per year. Also listed at ₦18m'), null);
}

console.log('areaIntel.test.js ok');
