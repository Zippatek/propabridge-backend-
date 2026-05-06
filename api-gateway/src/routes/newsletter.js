const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');

// POST /newsletter/subscribe — public
router.post('/subscribe', async (req, res) => {
    try {
        const { email } = req.body || {};
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ success: false, error: 'Valid email required' });
        }
        await pool.query(
            `INSERT INTO subscriptions (email) VALUES ($1)
             ON CONFLICT (email) DO UPDATE SET status = 'active', updated_at = CURRENT_TIMESTAMP`,
            [email.toLowerCase().trim()]
        );
        res.json({ success: true, message: 'Subscribed' });
    } catch (err) {
        console.error('POST /newsletter/subscribe error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;
