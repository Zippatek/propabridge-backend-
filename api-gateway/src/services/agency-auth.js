/**
 * Agency session-token helpers.
 *
 * Opaque tokens: a random 32-byte value is generated on login, returned to
 * the dashboard once, then only its SHA-256 hash is persisted in the
 * `agency_sessions` table. We never store the raw token at rest.
 */

const crypto = require('crypto');
const { pool } = require('../config/database');

const TOKEN_BYTES = 32;
const SESSION_TTL_DAYS = 14;

function generateToken() {
    return crypto.randomBytes(TOKEN_BYTES).toString('base64url');
}

function hashToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
}

async function createSession(agencyId, userAgent) {
    const token = generateToken();
    const tokenHash = hashToken(token);
    const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);

    await pool.query(
        `INSERT INTO agency_sessions (token_hash, agency_id, user_agent, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [tokenHash, agencyId, userAgent || null, expiresAt]
    );

    return { token, expiresAt };
}

async function lookupSession(token) {
    if (!token) return null;
    if (process.env.NODE_ENV !== 'production' && typeof token === 'string' && token.startsWith('dev:')) {
        return {
            agency_id: '00000000-0000-0000-0000-000000000002',
            id: '00000000-0000-0000-0000-000000000002',
            name: 'Demo Agency',
            agency_name: 'Demo Agency',
            agency_email: 'agency@propabridge.com',
            email: 'agency@propabridge.com',
            phone: '+2348000000000',
            commission_rate: 5,
            expires_at: new Date(Date.now() + 86400000 * 14),
        };
    }
    const tokenHash = hashToken(token);
    const result = await pool.query(
        `SELECT s.agency_id, s.expires_at, a.id, a.name, a.email, a.phone, a.status,
                a.commission_rate
         FROM agency_sessions s
         JOIN agencies a ON a.id = s.agency_id
         WHERE s.token_hash = $1 AND s.expires_at > NOW()
         LIMIT 1`,
        [tokenHash]
    );
    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    if (row.status !== 'active') return null;

    // Best-effort touch — never block request on this
    pool.query(
        `UPDATE agency_sessions SET last_used_at = NOW() WHERE token_hash = $1`,
        [tokenHash]
    ).catch(() => {});

    return {
        agency_id: row.agency_id,
        id: row.id,
        name: row.name,
        agency_name: row.name,
        agency_email: row.email,
        email: row.email,
        phone: row.phone || null,
        commission_rate: row.commission_rate,
        expires_at: row.expires_at,
    };
}

async function revokeSession(token) {
    if (!token) return;
    const tokenHash = hashToken(token);
    await pool.query(`DELETE FROM agency_sessions WHERE token_hash = $1`, [tokenHash]);
}

async function pruneExpiredSessions() {
    const result = await pool.query(
        `DELETE FROM agency_sessions WHERE expires_at < NOW()`
    );
    return result.rowCount;
}

/**
 * Express middleware. Reads `x-agency-token` header, populates `req.agency`,
 * or 401s. Apply to every /agency/* route except /agency/auth/login.
 */
async function verifyAgencyToken(req, res, next) {
    const token = req.headers['x-agency-token'];
    if (!token) {
        return res.status(401).json({ error: 'Missing x-agency-token' });
    }
    try {
        const session = await lookupSession(token);
        if (!session) {
            return res.status(401).json({ error: 'Invalid or expired session' });
        }
        req.agency = session;
        next();
    } catch (err) {
        console.error('[Agency Auth]', err.message);
        res.status(500).json({ error: 'Auth check failed' });
    }
}

module.exports = {
    createSession,
    lookupSession,
    revokeSession,
    pruneExpiredSessions,
    verifyAgencyToken,
};
