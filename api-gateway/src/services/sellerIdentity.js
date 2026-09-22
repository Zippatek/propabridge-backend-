/**
 * Vendor identity for L1 search / report lines.
 * Buyer WhatsApp profile is never the listing seller.
 */

'use strict';

function namesEqualLoose(a, b) {
    const { namesLooselyMatch } = require('./documentOcr');
    return namesLooselyMatch(a, b) === true;
}

function isBuyerIdentityName(row, name) {
    if (!row || !name) return false;
    const contact = row.contact_name;
    if (contact && namesEqualLoose(name, contact)) return true;
    const emailLocal = String(row.contact_email || '').split('@')[0];
    if (emailLocal && emailLocal.length > 2 && namesEqualLoose(name, emailLocal.replace(/[._]/g, ' '))) {
        return true;
    }
    return false;
}

function sellerForSearch(row, listing) {
    const listingAgent = listing && (listing.agent_name || listing.seller_name || listing.agency_name);
    const ordered = [listingAgent, row && row.seller_name, row && row.seller_details].filter(
        (s) => s && String(s).trim().length > 2
    );
    for (const c of ordered) {
        if (isBuyerIdentityName(row, c)) continue;
        return String(c).trim();
    }
    return null;
}

module.exports = {
    namesEqualLoose,
    isBuyerIdentityName,
    sellerForSearch,
};
