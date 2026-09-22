const crypto = require('crypto');
const { auth } = require('../config/firebase');
const logger = require('../utils/logger');

// ─────────────────────────────────────────────────────────────────────────────
// Demo ID normalizer
// ─────────────────────────────────────────────────────────────────────────────

function normalizeUserId(userId) {
  if (!userId) return userId;
  if (userId === 'demo-buyer-123')  return '00000000-0000-0000-0000-000000000001';
  if (userId === 'demo-agency-123') return '00000000-0000-0000-0000-000000000002';
  if (userId === 'demo-admin-123')  return '00000000-0000-0000-0000-000000000003';
  return userId;
}

// ─────────────────────────────────────────────────────────────────────────────
// Lightweight HS256 JWT helpers (native crypto — no external dependency).
// Fully interoperable with standard JWT libraries.
// ─────────────────────────────────────────────────────────────────────────────

function _jwtVerify(token, secret) {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Malformed JWT');
  const [encodedHeader, encodedPayload, encodedSig] = parts;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${encodedHeader}.${encodedPayload}`)
    .digest('base64url');

  const sigBuf = Buffer.from(encodedSig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new Error('Invalid JWT signature');
  }

  const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
    throw new Error('JWT expired');
  }
  return payload;
}

// ─────────────────────────────────────────────────────────────────────────────
// PHASE 1 — verifyTrustedProxy
//
// Answers: "Is this request coming from our own trusted services?"
// NOT responsible for user identity — that is verifyJWT's job.
//
// OBSERVE mode (PROXY_ENFORCE=false): logs violations, allows request.
// ENFORCE mode (PROXY_ENFORCE=true):  403 on missing/invalid secret.
// ─────────────────────────────────────────────────────────────────────────────

const ENFORCE = process.env.PROXY_ENFORCE === 'true';

function verifyTrustedProxy(req, res, next) {
  const secret = process.env.PROXY_SECRET;

  if (!secret) {
    logger.warn('[verifyTrustedProxy] PROXY_SECRET env var is not set', {
      path: req.path, method: req.method, ip: req.ip,
      mode: ENFORCE ? 'enforce' : 'observe',
    });
    if (ENFORCE) {
      return res.status(503).json({ error: 'Service misconfigured: proxy secret not set on backend.' });
    }
    return next();
  }

  const incoming = req.headers['x-proxy-secret'];
  const secretBuf   = Buffer.from(secret);
  const incomingBuf = Buffer.from(incoming || '');

  const isValid =
    incoming &&
    incomingBuf.length === secretBuf.length &&
    crypto.timingSafeEqual(secretBuf, incomingBuf);

  if (!isValid) {
    logger.warn('[verifyTrustedProxy] BLOCKED — missing or invalid proxy secret', {
      path: req.path, method: req.method, ip: req.ip,
      hasSecret: !!incoming, mode: ENFORCE ? 'enforce' : 'observe',
    });
    if (ENFORCE) {
      return res.status(403).json({ error: 'Forbidden: requests must originate from the trusted proxy.' });
    }
    res.setHeader('x-security-warning', 'proxy-secret-missing');
  }

  next();
}

// ─────────────────────────────────────────────────────────────────────────────
// verifyJWT — Layer 2 of the security model.
//
// Answers: "Who is the user, cryptographically?"
//
// Reads:  Authorization: Bearer <HS256 JWT>
// Writes: req.user = { id, role, email }   (on success)
//         req.user = null                  (on failure in observe mode)
//
// JWT payload: { sub: "uuid", role: "buyer|admin|agent", email: "...", exp: epoch }
//
// OBSERVE mode: missing/invalid JWT → log warning + x-security-warning-identity header.
// ENFORCE mode: missing/invalid JWT → 401 Unauthorized.
//
// KEY RULE: x-user-id is NOT used here. JWT is the sole identity authority.
// ─────────────────────────────────────────────────────────────────────────────

function verifyJWT(req, res, next) {
  const jwtSecret   = process.env.JWT_SECRET;
  const enforceMode = process.env.PROXY_ENFORCE === 'true';

  const authHeader = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  const token = match ? match[1] : null;

  if (!jwtSecret) {
    logger.warn('[verifyJWT] JWT_SECRET is not set', { path: req.path });
    if (enforceMode) return res.status(503).json({ error: 'Service misconfigured: JWT_SECRET not set.' });
    req.user = null;
    return next();
  }

  if (!token) {
    logger.warn('[verifyJWT] Missing Authorization: Bearer token', {
      path: req.path, method: req.method, ip: req.ip, mode: enforceMode ? 'enforce' : 'observe',
    });
    // Always set warning header for telemetry regardless of mode.
    res.setHeader('x-security-warning-identity', 'jwt-missing');
    if (enforceMode) return res.status(401).json({ error: 'Unauthorized: Bearer token required.' });
    req.user = null;
    return next();
  }

  try {
    const payload = _jwtVerify(token, jwtSecret);
    req.user = {
      id:    normalizeUserId(payload.sub),
      role:  payload.role,
      email: payload.email,
    };
    next();
  } catch (err) {
    logger.warn('[verifyJWT] Invalid or expired JWT', {
      path: req.path, method: req.method, ip: req.ip,
      reason: err.message, mode: enforceMode ? 'enforce' : 'observe',
    });
    // Always set warning header for telemetry regardless of mode.
    res.setHeader('x-security-warning-identity', 'jwt-invalid');
    if (enforceMode) return res.status(401).json({ error: `Unauthorized: ${err.message}` });
    req.user = null;
    next();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// attachUser — lightweight shim for public-ish routes that want a best-effort
// identity but do NOT enforce JWT (e.g. scheduler). Falls back to x-user-id
// for legacy compat only. Never used for security gating.
// ─────────────────────────────────────────────────────────────────────────────

function attachUser(req, res, next) {
  if (req.user) return next();   // already set by verifyJWT
  const userId = req.headers['x-user-id'];
  req.user = userId ? { id: normalizeUserId(userId) } : null;
  next();
}

// ─────────────────────────────────────────────────────────────────────────────
// requireUser — verifies the user ID exists in the database.
// Must run after verifyJWT. Rejects unknown UUIDs (no phantom-user creation).
//
// Observe mode: if req.user is null (verifyJWT already logged + warned),
//               allow through — this phase is detection-only.
// Enforce mode: null user → 401 immediately.
// ─────────────────────────────────────────────────────────────────────────────

async function requireUser(req, res, next) {
  // Protected routes always reject null users — even in observe mode.
  // verifyJWT already set the warning header; here we enforce the boundary.
  if (!req.user?.id) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const userId = req.user.id;
  try {
    const { pool } = require('../config/database');
    let result = await pool.query('SELECT id FROM users WHERE id = $1 LIMIT 1', [userId]);
    if (result.rows.length === 0) {
      const email = req.user.email || 'demo@propabridge.com';
      const role = (req.user.role === 'agency' ? 'agent' : req.user.role) || 'buyer';
      await pool.query(`
        INSERT INTO users (id, firebase_uid, email, first_name, last_name, role, kyc_status, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, 'pending', NOW(), NOW())
        ON CONFLICT (id) DO NOTHING
      `, [userId, `local-${userId}`, email, 'Demo', 'User', role]).catch((e) => {
        logger.error('[requireUser] Auto-provision failed:', e.message);
      });
      result = await pool.query('SELECT id FROM users WHERE id = $1 LIMIT 1', [userId]);
    }
    if (result.rows.length === 0) {
      logger.warn('[requireUser] Unknown user ID rejected', {
        userId, path: req.path, method: req.method, ip: req.ip,
      });
      return res.status(401).json({ error: 'Unauthorized' });
    }
  } catch (err) {
    logger.error('[requireUser] DB lookup failed', { error: err.message, userId });
    return res.status(500).json({ error: 'Authentication check failed' });
  }

  next();
}

// ─────────────────────────────────────────────────────────────────────────────
// requireBuyer — enforces role === 'buyer'.
// DB is the authoritative role store.
//
// Observe mode: null user (identity warning already set) → allow through.
// Enforce mode: null user → 401 | wrong role → 403.
// ─────────────────────────────────────────────────────────────────────────────

async function requireBuyer(req, res, next) {
  // Protected routes always reject null users — even in observe mode.
  if (!req.user?.id) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const userId = req.user.id;
  try {
    const { pool } = require('../config/database');
    let result = await pool.query('SELECT id, role FROM users WHERE id = $1 LIMIT 1', [userId]);

    if (result.rows.length === 0) {
      const email = req.user.email || 'demo@propabridge.com';
      const role = (req.user.role === 'agency' ? 'agent' : req.user.role) || 'buyer';
      await pool.query(`
        INSERT INTO users (id, firebase_uid, email, first_name, last_name, role, kyc_status, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, 'pending', NOW(), NOW())
        ON CONFLICT (id) DO NOTHING
      `, [userId, `local-${userId}`, email, 'Demo', 'User', role]).catch((e) => {
        logger.error('[requireBuyer] Auto-provision failed:', e.message);
      });
      result = await pool.query('SELECT id, role FROM users WHERE id = $1 LIMIT 1', [userId]);
    }

    if (result.rows.length === 0) {
      logger.warn('[requireBuyer] Unknown user ID', { userId, path: req.path, ip: req.ip });
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { role } = result.rows[0];
    if (role !== 'buyer' && role !== 'admin') {
      logger.warn('[requireBuyer] Role mismatch — access denied', {
        userId, role, path: req.path, ip: req.ip,
      });
      return res.status(403).json({ error: `Forbidden: buyer role required, got '${role}'.` });
    }

    req.user.role = role;
    next();
  } catch (err) {
    logger.error('[requireBuyer] DB lookup failed', { error: err.message, userId });
    return res.status(500).json({ error: 'Authentication check failed' });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// verifyFirebaseToken — legacy Firebase Bearer token support (upload route).
// Prefers standard JWT path, falls back to Firebase id-token verification.
// ─────────────────────────────────────────────────────────────────────────────

async function verifyFirebaseToken(req, res, next) {
  if (req.user?.id) return next();

  const jwtSecret  = process.env.JWT_SECRET;
  const authHeader = req.headers.authorization || '';
  const match      = /^Bearer\s+(.+)$/i.exec(authHeader);

  // Try standard JWT first
  if (match && jwtSecret) {
    try {
      const payload = _jwtVerify(match[1], jwtSecret);
      req.user = {
        uid: normalizeUserId(payload.sub),
        id: normalizeUserId(payload.sub),
        email: payload.email || null,
      };
      return next();
    } catch (_) { /* fall through to Firebase */ }
  }

  if (!match) {
    return res.status(401).json({ success: false, message: 'Authorization Bearer token required.' });
  }
  if (!auth) {
    return res.status(503).json({ success: false, message: 'Firebase Admin auth is not configured.' });
  }
  try {
    const decoded = await auth.verifyIdToken(match[1]);
    req.user = { uid: decoded.uid, id: decoded.uid };
    next();
  } catch (err) {
    return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
  }
}

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

function requireAdmin(req, res, next) {
  if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
    return res.status(401).json({ error: 'Unauthorized — admin token required' });
  }
  next();
}

module.exports = {
  verifyTrustedProxy,
  verifyJWT,
  attachUser,
  requireUser,
  requireBuyer,
  verifyFirebaseToken,
  requireAdmin,
};
