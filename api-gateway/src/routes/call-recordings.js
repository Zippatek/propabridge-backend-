/**
 * /call-recordings — admin access to Twilio call recording metadata
 *
 * GET /call-recordings          — list (admin)
 * GET /call-recordings/:call_sid — single
 * PATCH /call-recordings/:call_sid — update ai_summary
 */

const express = require('express');
const router  = express.Router();
const { pool } = require('../config/database');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

function requireAdmin(req, res, next) {
    if (req.headers['x-admin-token'] === ADMIN_TOKEN) return next();
    res.status(401).json({ error: 'Unauthorized' });
}

router.get('/', requireAdmin, async (req, res) => {
    const limit  = Math.min(parseInt(req.query.limit || '20'), 100);
    const offset = parseInt(req.query.offset || '0');
    try {
        const { rows } = await pool.query(
            `SELECT * FROM call_recordings ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
            [limit, offset]
        );
        const { rows: countRows } = await pool.query('SELECT COUNT(*) FROM call_recordings');
        res.json({ data: rows, total: parseInt(countRows[0].count) });
    } catch (err) {
        // Table may not exist yet — return empty gracefully
        if (err.message.includes('does not exist')) return res.json({ data: [], total: 0 });
        res.status(500).json({ error: err.message });
    }
});

router.get('/:call_sid', requireAdmin, async (req, res) => {
    try {
        const { rows } = await pool.query(
            'SELECT * FROM call_recordings WHERE call_sid = $1', [req.params.call_sid]
        );
        if (!rows.length) return res.status(404).json({ error: 'Not found' });
        res.json(rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.patch('/:call_sid', requireAdmin, async (req, res) => {
    const { ai_summary } = req.body || {};
    try {
        const { rows } = await pool.query(
            `UPDATE call_recordings SET ai_summary = $1 WHERE call_sid = $2 RETURNING *`,
            [ai_summary, req.params.call_sid]
        );
        if (!rows.length) return res.status(404).json({ error: 'Not found' });
        res.json(rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
