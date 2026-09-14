const express = require('express');
const router = express.Router();
const pool = require('../services/db');

// Ensure table exists on startup
(async () => {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS feedbacks (
                id SERIAL PRIMARY KEY,
                user_id VARCHAR(50),
                user_name VARCHAR(100),
                user_email VARCHAR(100),
                context VARCHAR(100),
                rating INTEGER,
                comment TEXT,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
    } catch (e) {
        console.error('[feedback] error creating table:', e);
    }
})();

// Submit new feedback (Public)
router.post('/', async (req, res) => {
    try {
        const { user_id, user_name, user_email, context, rating, comment } = req.body;
        
        const { rows } = await pool.query(
            `INSERT INTO feedbacks (user_id, user_name, user_email, context, rating, comment)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
            [user_id, user_name, user_email, context, rating, comment]
        );
        
        res.status(201).json({ success: true, id: rows[0].id });
    } catch (err) {
        console.error('[feedback] error saving feedback:', err);
        res.status(500).json({ error: 'Failed to save feedback' });
    }
});

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

// Admin list feedback
router.get('/', async (req, res) => {
    try {
        const token = req.headers['authorization'] || req.headers['x-admin-token'];
        if (!token || token.replace('Bearer ', '') !== ADMIN_TOKEN) {
            return res.status(403).json({ error: 'Forbidden' });
        }
        
        const { rows } = await pool.query(
            `SELECT * FROM feedbacks ORDER BY created_at DESC LIMIT 500`
        );
        res.json({ feedbacks: rows });
    } catch (err) {
        console.error('[feedback] admin error fetching feedback:', err);
        res.status(500).json({ error: 'Failed to fetch feedback' });
    }
});

module.exports = router;
