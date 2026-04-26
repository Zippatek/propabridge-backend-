/**
 * PROPABRIDGE — Auth Routes
 * User registration + login via the Propabridge DB (property-db-instance).
 * Called by the dashboard's NextAuth credentials provider.
 *
 * POST /auth/register  — create account (name, email, password, phone)
 * POST /auth/login     — validate credentials, return user object
 */

const router = require('express').Router();
const { pool } = require('../config/database');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');

// ─── POST /auth/register ──────────────────────────────────────────────────────
router.post('/register', async (req, res) => {
    try {
        const { name, email, password, phone } = req.body;

        if (!name || !email || !password) {
            return res.status(400).json({ error: 'name, email, and password are required' });
        }

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email)) {
            return res.status(400).json({ error: 'Invalid email address' });
        }

        if (password.length < 6) {
            return res.status(400).json({ error: 'Password must be at least 6 characters' });
        }

        // Check duplicate
        const existing = await pool.query('SELECT id FROM users WHERE email = $1 LIMIT 1', [email.toLowerCase()]);
        if (existing.rows.length > 0) {
            return res.status(409).json({ error: 'An account with this email already exists' });
        }

        const [firstName, ...rest] = name.trim().split(' ');
        const lastName = rest.join(' ') || '';

        const passwordHash = await bcrypt.hash(password, 12);
        const userId = `user_${uuidv4().replace(/-/g, '').slice(0, 16)}`;

        const result = await pool.query(
            `INSERT INTO users (id, first_name, last_name, email, phone, password_hash, role, kyc_status, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'buyer', 'pending', NOW(), NOW())
             RETURNING id, first_name, last_name, email, role`,
            [userId, firstName, lastName, email.toLowerCase(), phone || null, passwordHash]
        );

        const user = result.rows[0];
        res.status(201).json({
            success: true,
            user: {
                id: user.id,
                name: `${user.first_name} ${user.last_name}`.trim(),
                email: user.email,
                role: user.role,
            },
        });
    } catch (err) {
        console.error('[Auth Register]', err.message);
        if (err.code === '23505') {
            return res.status(409).json({ error: 'Email already registered' });
        }
        res.status(500).json({ error: 'Registration failed. Please try again.' });
    }
});

// ─── POST /auth/login ────────────────────────────────────────────────────────
router.post('/login', async (req, res) => {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({ error: 'email and password are required' });
        }

        const result = await pool.query(
            `SELECT id, first_name, last_name, email, password_hash, role, kyc_status
             FROM users WHERE email = $1 LIMIT 1`,
            [email.toLowerCase()]
        );

        if (result.rows.length === 0) {
            return res.status(401).json({ error: 'Invalid email or password' });
        }

        const user = result.rows[0];

        if (!user.password_hash) {
            return res.status(401).json({ error: 'Please sign in with Google' });
        }

        const valid = await bcrypt.compare(password, user.password_hash);
        if (!valid) {
            return res.status(401).json({ error: 'Invalid email or password' });
        }

        res.json({
            success: true,
            user: {
                id: user.id,
                name: `${user.first_name} ${user.last_name}`.trim(),
                email: user.email,
                role: user.role,
                kyc_status: user.kyc_status,
            },
        });
    } catch (err) {
        console.error('[Auth Login]', err.message);
        res.status(500).json({ error: 'Login failed. Please try again.' });
    }
});

module.exports = router;
