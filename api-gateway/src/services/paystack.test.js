/**
 * Run: node api-gateway/src/services/paystack.test.js
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const {
    amountMinor,
    buildInitializePayload,
    verifyWebhookSignature,
    initializeTransaction,
} = require('./paystack');

{
    assert.strictEqual(amountMinor(50000), 5000000);
    assert.strictEqual(amountMinor(40), 4000);
    assert.strictEqual(amountMinor(75), 7500);
    assert.strictEqual(amountMinor(0), null);
    assert.strictEqual(amountMinor(-1), null);
}

{
    const payload = buildInitializePayload({
        email: 'verify-vo-e88c9481@payments.propabridge.com',
        amount: 50000,
        reference: 'vo_VOE88C9481_1',
        currency: 'NGN',
        callback_url: 'https://app.propabridge.com/verify/report/VO-E88C9481',
        metadata: { product: 'property_verification', public_id: 'VO-E88C9481' },
    });
    assert.strictEqual(payload.amount, 5000000);
    assert.strictEqual(payload.currency, 'NGN');
    assert.strictEqual(payload.reference, 'vo_VOE88C9481_1');
    assert.strictEqual(payload.email, 'verify-vo-e88c9481@payments.propabridge.com');
    assert.strictEqual(payload.callback_url, 'https://app.propabridge.com/verify/report/VO-E88C9481');
    assert.strictEqual(payload.metadata.product, 'property_verification');
}

{
    const usd = buildInitializePayload({
        email: 'diaspora@example.com',
        amount: 40,
        reference: 'vo_VODIASPORA_1',
        currency: 'USD',
        callback_url: 'https://app.propabridge.com/verify/report/VO-DIASPORA',
        metadata: { product: 'property_verification' },
    });
    assert.strictEqual(usd.amount, 4000);
    assert.strictEqual(usd.currency, 'USD');
}

{
    const secret = 'sk_test_hmac_only';
    const raw = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: 'vo_VOE88C9481_1' } }));
    const good = crypto.createHmac('sha512', secret).update(raw).digest('hex');
    assert.strictEqual(verifyWebhookSignature(raw, good, secret), true);
    assert.strictEqual(verifyWebhookSignature(raw, 'deadbeef', secret), false);
    assert.strictEqual(verifyWebhookSignature(raw, good, ''), false);
    assert.strictEqual(verifyWebhookSignature(raw, '', secret), false);
    assert.strictEqual(verifyWebhookSignature(null, good, secret), false);
}

{
    const calls = [];
    const fake = async (path, method, payload) => {
        calls.push({ path, method, payload });
        return { status: true, data: { authorization_url: 'https://checkout.paystack.com/test', reference: payload.reference } };
    };
    process.env.PAYSTACK_SECRET_KEY = 'sk_live_test_not_real';
    return initializeTransaction(
        {
            email: 'buyer@example.com',
            amount: 50000,
            reference: 'vo_VOTEST_2',
            currency: 'NGN',
            callback_url: 'https://app.propabridge.com/verify/report/VO-TEST',
            metadata: { product: 'property_verification' },
        },
        fake
    ).then((res) => {
        assert.strictEqual(calls[0].path, '/transaction/initialize');
        assert.strictEqual(calls[0].method, 'POST');
        assert.strictEqual(calls[0].payload.amount, 5000000);
        assert.strictEqual(res.status, true);
        assert.ok(res.data.authorization_url);
        console.log('paystack.test.js ok');
    });
}
