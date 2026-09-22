/**
 * Apply a Paystack charge.success to plots first, then Verify orders.
 * All webhook URLs must call this so one dashboard hook covers every product.
 */
'use strict';

async function applyChargeSuccess(data) {
    const reference = data && data.reference;
    if (!reference) return null;
    const landmap = require('../routes/landmap');
    if (typeof landmap.applySuccessfulCharge === 'function') {
        const plot = await landmap.applySuccessfulCharge(data, { tryVerificationOrders: false });
        if (plot) return { kind: 'plot', row: plot };
    }
    const vo = require('./verification-orders');
    const order = await vo.applyPaidByReference(reference, data);
    if (order) return { kind: 'verification', row: order };
    return null;
}

module.exports = { applyChargeSuccess };
