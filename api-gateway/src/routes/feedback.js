const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');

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
                is_anonymous BOOLEAN DEFAULT true,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
        // Add is_anonymous column if it doesn't exist (migration for existing tables)
        await pool.query(`
            ALTER TABLE feedbacks ADD COLUMN IF NOT EXISTS is_anonymous BOOLEAN DEFAULT true;
        `);
    } catch (e) {
        console.error('[feedback] error creating table:', e);
    }
})();

// Submit new feedback (Public — anonymous by default)
router.post('/', async (req, res) => {
    try {
        const { user_id, user_name, user_email, context, rating, comment } = req.body;

        // Validate — require at least a rating OR a comment
        if (!rating && !(comment && comment.trim())) {
            return res.status(400).json({ error: 'Provide a rating or comment.' });
        }

        const safeRating = rating ? parseInt(rating, 10) : null;
        if (safeRating !== null && (safeRating < 1 || safeRating > 5)) {
            return res.status(400).json({ error: 'Rating must be between 1 and 5.' });
        }

        const { rows } = await pool.query(
            `INSERT INTO feedbacks (user_id, user_name, user_email, context, rating, comment, is_anonymous)
             VALUES ($1, $2, $3, $4, $5, $6, true) RETURNING id`,
            [
                user_id || null,
                user_name || null,
                user_email || null,
                context || 'propabridge-web',
                safeRating,
                comment ? comment.trim().slice(0, 2000) : null
            ]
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
            `SELECT id, context, rating, comment, is_anonymous, created_at FROM feedbacks ORDER BY created_at DESC LIMIT 500`
        );
        res.json({ feedbacks: rows });
    } catch (err) {
        console.error('[feedback] admin error fetching feedback:', err);
        res.status(500).json({ error: 'Failed to fetch feedback' });
    }
});

module.exports = router;
