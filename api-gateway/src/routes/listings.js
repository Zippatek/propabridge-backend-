const express = require('express');
const router = express.Router();
const axios = require('axios');
const { pool } = require('../config/database');
const { verifyFirebaseToken } = require('../middleware/auth');
const { emitFraudAlert } = require('../utils/socket');

// Route: POST /listings
// Description: Submits a new property listing. Cross-references the Postgres listings table 
// remotely using the fraud-service and emits socket alerts.
router.post('/', verifyFirebaseToken, async (req, res) => {
    const listingPayload = req.body;
    const { uid } = req.user;

    // Default validation fields (based on OpenAPI summary)
    const { title, description, price, property_type, bedrooms, bathrooms } = listingPayload;

    if (!title || !description || price == null || !property_type || bedrooms == null || bathrooms == null) {
        return res.status(400).json({ success: false, message: 'Missing required listing fields.' });
    }

    const client = await pool.connect();

    try {
        // 1. Get the real user ID from our DB (since owner_id references users.id, not firebase UUID)
        const userQuery = await client.query('SELECT id, role FROM users WHERE firebase_uid = $1', [uid]);
        if (userQuery.rows.length === 0) {
            return res.status(404).json({ success: false, message: 'User DB Record not found. Please register first.' });
        }

        const dbUserId = userQuery.rows[0].id;

        // 2. Call the Fraud Service
        const fraudServiceUrl = process.env.FRAUD_SERVICE_URL || 'http://localhost:8000';
        const evaluationResponse = await axios.post(`${fraudServiceUrl}/fraud/evaluate-listing`, {
            user_id: dbUserId,
            action_type: 'create_listing',
            metadata: listingPayload
        }, {
            headers: {
                'X-Internal-API-Key': process.env.INTERNAL_API_KEY
            }
        });

        const { fraud_score, risk_level, flags } = evaluationResponse.data;

        // 3. Determine status based on logic
        const FRAUD_THRESHOLD = 60.0;
        const finalStatus = fraud_score >= FRAUD_THRESHOLD ? 'pending_review' : 'approved';

        // 4. Insert the new listing
        await client.query('BEGIN');

        const listingQuery = `
            INSERT INTO listings 
            (title, description, price, property_type, bedrooms, bathrooms, location, owner_id, status, fraud_score, fraud_flags, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
            RETURNING id, title, status, fraud_score
        `;

        // Handling nested schemas like 'location' as JSONB
        const locationJson = JSON.stringify(listingPayload.location || {});
        const flagsJson = JSON.stringify(flags || []);

        const insertResult = await client.query(listingQuery, [
            title, description, price, property_type, bedrooms, bathrooms,
            locationJson, dbUserId, finalStatus, fraud_score, flagsJson
        ]);

        const newListing = insertResult.rows[0];

        // 5. If High Risk, generate an Admin Fraud Alert and emit real-time WebSocket Alert!
        if (finalStatus === 'pending_review') {
            const alertQuery = `
                INSERT INTO admin_fraud_alerts
                (listing_id, listing_title, fraud_score, flags, status, detected_at)
                VALUES ($1, $2, $3, $4, 'pending_review', NOW())
                RETURNING id, fraud_score, detected_at
            `;
            const alertResult = await client.query(alertQuery, [
                newListing.id, title, fraud_score, flagsJson
            ]);

            const alertData = {
                alert_id: alertResult.rows[0].id,
                listing_id: newListing.id,
                listing_title: title,
                fraud_score: fraud_score,
                flags: flags,
                detected_at: alertResult.rows[0].detected_at
            };

            // Emit to connected admins instantly!
            emitFraudAlert(alertData);
        }

        await client.query('COMMIT');

        res.status(201).json({
            success: true,
            message: finalStatus === 'approved' ? 'Listing created successfully' : 'Listing flagged for admin review',
            listing: newListing,
            risk_level: risk_level
        });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Listings POST Error:', error.message);
        res.status(500).json({ success: false, error: 'Internal Server Error' });
    } finally {
        client.release();
    }
});

module.exports = router;
