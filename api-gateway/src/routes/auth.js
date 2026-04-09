const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');
const { verifyFirebaseToken } = require('../middleware/auth');
const axios = require('axios');
const rateLimit = require('express-rate-limit');

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 5, // limit each IP to 5 requests per windowMs for auth interactions
    message: { success: false, message: 'Too many requests from this IP, please try again after 15 minutes' }
});

// Route: POST /auth/kyc/submit
// Desciption: Accepts document_url, sends to fraud_service for OCR Name extraction, 
// compares with DB name to auto-verify or queue for manual review.
router.post('/kyc/submit', authLimiter, verifyFirebaseToken, async (req, res) => {
    const { document_url } = req.body;
    const { uid } = req.user;

    if (!document_url) {
        return res.status(400).json({ success: false, message: 'document_url is required' });
    }

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // 1. Fetch user's registered name from Postgres
        const userQuery = await client.query('SELECT first_name, last_name FROM users WHERE firebase_uid = $1', [uid]);
        if (userQuery.rows.length === 0) {
            throw new Error('User not found in database');
        }

        const user = userQuery.rows[0];
        const registeredName = `${user.first_name} ${user.last_name}`.toLowerCase();

        // 2. Call Python Fraud Service for Document OCR Analysis
        const fraudServiceUrl = process.env.FRAUD_SERVICE_URL || 'http://localhost:8000';
        const ocrResponse = await axios.post(`${fraudServiceUrl}/fraud/analyze-document`, {
            document_url: document_url
        }, {
            headers: {
                'X-Internal-API-Key': process.env.INTERNAL_API_KEY
            }
        });

        const { extracted_text, parsed_fields } = ocrResponse.data;
        const extractedOwnerName = parsed_fields.owner_name ? parsed_fields.owner_name.toLowerCase() : '';

        // 3. Auto-Check Logic (Simple inclusion for now, can be improved with Levenshtein later)
        let newKycStatus = 'pending'; // Default to manual review queue
        if (extractedOwnerName && (extractedOwnerName.includes(user.first_name.toLowerCase()) || extractedOwnerName.includes(user.last_name.toLowerCase()))) {
            newKycStatus = 'verified';
        }

        // 4. Update Database
        const kycDocumentJson = {
            url: document_url,
            extracted_text: extracted_text,
            parsed_fields: parsed_fields,
            submitted_at: new Date().toISOString()
        };

        const updateResult = await client.query(`
            UPDATE users 
            SET kyc_status = $1, kyc_document = $2, updated_at = NOW() 
            WHERE firebase_uid = $3
            RETURNING kyc_status
        `, [newKycStatus, JSON.stringify(kycDocumentJson), uid]);

        await client.query('COMMIT');

        res.json({
            success: true,
            message: newKycStatus === 'verified' ? 'KYC Auto-Verified Successfully' : 'KYC submitted for Manual Review',
            status: updateResult.rows[0].kyc_status,
            parsed_name: extractedOwnerName
        });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error('KYC Submit Error:', error.message);
        res.status(500).json({ success: false, error: 'Failed to process KYC submission', details: error.message });
    } finally {
        client.release();
    }
});

module.exports = router;
