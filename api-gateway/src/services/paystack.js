/**
 * Single Paystack client for Verify, landmap/plots, and generic /payments.
 * Do not add a second processor. Secret stays in PAYSTACK_SECRET_KEY.
 */
'use strict';

const crypto = require('crypto');
const https = require('https');

const PAYSTACK_HOST = 'api.paystack.co';

function secretKey() {
    return process.env.PAYSTACK_SECRET_KEY || '';
}

function isConfigured() {
    const secret = secretKey();
    return Boolean(secret && !secret.includes('mock'));
}

function dashboardOrigin() {
    return (
        process.env.DASHBOARD_PUBLIC_URL ||
        process.env.NEXTAUTH_URL ||
        'https://app.propabridge.com'
    ).replace(/\/$/, '');
}

function plotsCallbackUrl() {
    if (process.env.PAYSTACK_CALLBACK_URL) return process.env.PAYSTACK_CALLBACK_URL;
    return `${dashboardOrigin()}/dashboard/plots`;
}

function verifyReportCallbackUrl(publicId) {
    return `${dashboardOrigin()}/verify/report/${publicId}`;
}

function amountMinor(amount) {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.round(n * 100);
}

function buildInitializePayload({
    email,
    amount,
    reference,
    currency = 'NGN',
    callback_url,
    metadata = {},
}) {
    const minor = amountMinor(amount);
    if (!minor) {
        throw new Error('Invalid amount for checkout');
    }
    if (!email || !reference) {
        throw new Error('email and reference are required');
    }
    return {
        email,
        amount: minor,
        reference,
        currency: currency || 'NGN',
        callback_url: callback_url || plotsCallbackUrl(),
        metadata,
    };
}

function verifyWebhookSignature(rawBody, signature, secret = secretKey()) {
    if (!secret || !signature) return false;
    const raw = Buffer.isBuffer(rawBody)
        ? rawBody
        : Buffer.from(typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody || {}), 'utf8');
    const expected = crypto.createHmac('sha512', secret).update(raw).digest('hex');
    const got = String(signature);
    try {
        const a = Buffer.from(expected, 'utf8');
        const b = Buffer.from(got, 'utf8');
        if (a.length !== b.length) return false;
        return crypto.timingSafeEqual(a, b);
    } catch {
        return expected === got;
    }
}

function request(path, method, payload) {
    return new Promise((resolve, reject) => {
        const data = payload ? JSON.stringify(payload) : null;
        const req = https.request(
            {
                hostname: PAYSTACK_HOST,
                path,
                method,
                headers: {
                    Authorization: `Bearer ${secretKey()}`,
                    'Content-Type': 'application/json',
                    ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
                },
            },
            (res) => {
                let buf = '';
                res.on('data', (c) => {
                    buf += c;
                });
                res.on('end', () => {
                    try {
                        resolve(JSON.parse(buf || '{}'));
                    } catch {
                        resolve({ status: false, message: buf });
                    }
                });
            }
        );
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

async function initializeTransaction(opts, requestFn = request) {
    if (!isConfigured()) {
        throw new Error('PAYSTACK_SECRET_KEY is not configured for payments');
    }
    const payload = buildInitializePayload(opts);
    return requestFn('/transaction/initialize', 'POST', payload);
}

async function verifyTransaction(reference, requestFn = request) {
    if (!isConfigured()) {
        throw new Error('PAYSTACK_SECRET_KEY is not configured for payments');
    }
    if (!reference) throw new Error('reference required');
    return requestFn(`/transaction/verify/${encodeURIComponent(reference)}`, 'GET', null);
}

module.exports = {
    secretKey,
    isConfigured,
    dashboardOrigin,
    plotsCallbackUrl,
    verifyReportCallbackUrl,
    amountMinor,
    buildInitializePayload,
    verifyWebhookSignature,
    request,
    initializeTransaction,
    verifyTransaction,
};
