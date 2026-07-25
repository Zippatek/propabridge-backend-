/**
 * Partner session tokens — same opaque SHA-256 pattern as agency-auth.
 */

const crypto = require('crypto');
const { pool } = require('../config/database');

const TOKEN_BYTES = 32;
const SESSION_TTL_DAYS = 30;

function generateToken() {
    return crypto.randomBytes(TOKEN_BYTES).toString('base64url');
}

function hashToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
}

async function createSession(partnerId, userAgent) {
    const token = generateToken();
    const tokenHash = hashToken(token);
    const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);

    await pool.query(
        `INSERT INTO partner_sessions (token_hash, partner_id, user_agent, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [tokenHash, partnerId, userAgent || null, expiresAt],
    );

    return { token, expiresAt };
}

async function lookupSession(token) {
    if (!token) return null;
    const tokenHash = hashToken(token);
    const result = await pool.query(
        `SELECT s.partner_id, s.expires_at, p.id, p.name, p.email, p.phone, p.code,
                p.tier, p.status
         FROM partner_sessions s
         JOIN partners p ON p.id = s.partner_id
         WHERE s.token_hash = $1 AND s.expires_at > NOW()
         LIMIT 1`,
        [tokenHash],
    );
    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    if (row.status !== 'active') return null;

    pool.query(
        `UPDATE partner_sessions SET last_used_at = NOW() WHERE token_hash = $1`,
        [tokenHash],
    ).catch(() => {});

    return {
        partner_id: row.partner_id,
        id: row.id,
        name: row.name,
        email: row.email,
        phone: row.phone || null,
        code: row.code,
        tier: row.tier,
        status: row.status,
        expires_at: row.expires_at,
    };
}

async function revokeSession(token) {
    if (!token) return;
    const tokenHash = hashToken(token);
    await pool.query(`DELETE FROM partner_sessions WHERE token_hash = $1`, [tokenHash]);
}

async function pruneExpiredSessions() {
    const result = await pool.query(
        `DELETE FROM partner_sessions WHERE expires_at < NOW()`,
    );
    return result.rowCount;
}

async function verifyPartnerToken(req, res, next) {
    const token = req.headers['x-partner-token'];
    if (!token) {
        return res.status(401).json({ error: 'Missing x-partner-token' });
    }
    try {
        const session = await lookupSession(token);
        if (!session) {
            return res.status(401).json({ error: 'Invalid or expired session' });
        }
        req.partner = session;
        return next();
    } catch (err) {
        console.error('[partner-auth]', err.message);
        return res.status(500).json({ error: 'Session lookup failed' });
    }
}

module.exports = {
    createSession,
    lookupSession,
    revokeSession,
    pruneExpiredSessions,
    verifyPartnerToken,
    hashToken,
};
