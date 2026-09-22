const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');

// Ensure table exists on startup — safe to call repeatedly
(async () => {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS feedbacks (
                id SERIAL PRIMARY KEY,
                user_id VARCHAR(50),
                user_name VARCHAR(100),
                user_email VARCHAR(255),
                context VARCHAR(100),
                rating INTEGER CHECK (rating >= 1 AND rating <= 5),
                comment TEXT,
                is_anonymous BOOLEAN DEFAULT true,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
        // Idempotent migrations for existing tables
        await pool.query(`ALTER TABLE feedbacks ADD COLUMN IF NOT EXISTS is_anonymous BOOLEAN DEFAULT true;`);
        await pool.query(`ALTER TABLE feedbacks ADD COLUMN IF NOT EXISTS user_email VARCHAR(255);`);
    } catch (e) {
        console.error('[feedback] error setting up table:', e.message);
    }
})();

// ── POST /feedbacks — Submit (Public, anonymous-friendly) ──────────────
router.post('/', async (req, res) => {
    try {
        const { context, rating, comment, user_email, is_anonymous } = req.body;

        // At least a rating or a non-empty comment is required
        if (!rating && !(comment && String(comment).trim())) {
            return res.status(400).json({ error: 'Please provide a rating or comment.' });
        }

        const safeRating = rating ? parseInt(rating, 10) : null;
        if (safeRating !== null && (safeRating < 1 || safeRating > 5)) {
            return res.status(400).json({ error: 'Rating must be between 1 and 5.' });
        }

        // Email is truly optional — only store if provided and valid-looking
        const safeEmail = (user_email && String(user_email).trim().includes('@'))
            ? String(user_email).trim().slice(0, 255)
            : null;

        const anonymous = safeEmail ? false : (is_anonymous !== false); // has email = not anonymous

        const safeComment = comment ? String(comment).trim().slice(0, 2000) : null;
        const safeContext = context ? String(context).slice(0, 100) : 'propabridge-web';

        const { rows } = await pool.query(
            `INSERT INTO feedbacks (context, rating, comment, user_email, is_anonymous)
             VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at`,
            [safeContext, safeRating, safeComment, safeEmail, anonymous]
        );

        res.status(201).json({ success: true, id: rows[0].id });
    } catch (err) {
        console.error('[feedback] error saving feedback:', err.message || err);
        res.status(500).json({ error: 'Failed to save feedback. Please try again.' });
    }
});

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

// ── GET /feedbacks — Admin list ────────────────────────────────────────
router.get('/', async (req, res) => {
    try {
        const authHeader = req.headers['authorization'] || req.headers['x-admin-token'] || '';
        const token = String(authHeader).replace('Bearer ', '').trim();
        if (!token || token !== ADMIN_TOKEN) {
            return res.status(403).json({ error: 'Forbidden' });
        }

        const { rows } = await pool.query(
            `SELECT id, context, rating, comment, is_anonymous,
                    CASE WHEN is_anonymous = false THEN user_email ELSE NULL END AS user_email,
                    created_at
             FROM feedbacks
             ORDER BY created_at DESC
             LIMIT 500`
        );
        res.json({ feedbacks: rows });
    } catch (err) {
        console.error('[feedback] admin error fetching feedback:', err.message || err);
        res.status(500).json({ error: 'Failed to fetch feedback' });
    }
});

module.exports = router;
