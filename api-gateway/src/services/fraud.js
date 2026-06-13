const fetch = require('node-fetch') || global.fetch;

const FRAUD_SERVICE_URL = process.env.FRAUD_SERVICE_URL || 'http://localhost:8000';
const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'development_key';

async function evaluateListing(userId, listingData) {
    try {
        const response = await fetch(`${FRAUD_SERVICE_URL}/fraud/evaluate-listing`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-internal-api-key': INTERNAL_API_KEY
            },
            body: JSON.stringify({
                user_id: String(userId),
                action_type: 'create_listing',
                metadata: listingData
            })
        });

        if (!response.ok) {
            console.error('[Fraud Service] Error response:', await response.text());
            return { fraud_score: 0, flags: [], risk_level: 'unknown' };
        }

        return await response.json();
    } catch (err) {
        console.error('[Fraud Service] Request failed:', err.message);
        return { fraud_score: 0, flags: [], risk_level: 'unknown' };
    }
}

module.exports = {
    evaluateListing
};
