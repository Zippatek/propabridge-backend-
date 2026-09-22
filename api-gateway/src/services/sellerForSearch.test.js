/**
 * Run: node api-gateway/src/services/sellerForSearch.test.js
 */
'use strict';

const assert = require('assert');
const { sellerForSearch } = require('./sellerIdentity');

{
    const name = sellerForSearch(
        { contact_name: 'Muhammad Muhammad Tukur', seller_details: 'Muhammad Muhammad Tukur' },
        { agent_name: 'Katampe Homes Ltd' }
    );
    assert.strictEqual(name, 'Katampe Homes Ltd');
}

{
    const name = sellerForSearch(
        { contact_name: 'Muhammad Muhammad Tukur', seller_details: 'Muhammad Muhammad Tukur', seller_name: 'Muhammad' },
        {}
    );
    assert.strictEqual(name, null);
}

{
    const name = sellerForSearch(
        { contact_name: 'Ada Buyer', seller_details: 'Chinedu Okeke' },
        { agent_name: null }
    );
    assert.strictEqual(name, 'Chinedu Okeke');
}

console.log('sellerForSearch.test.js ok');
