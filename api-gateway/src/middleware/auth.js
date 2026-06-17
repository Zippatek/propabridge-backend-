const crypto = require('crypto');
const { auth } = require('../config/firebase');
const logger = require('../utils/logger');

// ─────────────────────────────────────────────────────────────────────────────
// Demo ID normalizer
// Keeps local/demo development working without a real DB.
// ─────────────────────────────────────────────────────────────────────────────

function normalizeUserId(userId) {
  if (!userId) return userId;
  if (userId === 'demo-buyer-123')  return '00000000-0000-0000-0000-000000000001';
  if (userId === 'demo-agency-123') return '00000000-0000-0000-0000-000000000002';
  if (userId === 'demo-admin-123')  return '00000000-0000-0000-0000-000000000003';
  return userId;
}

// ─────────────────────────────────────────────────────────────────────────────
// PHASE 1 — OBSERVER MODE
//
// verifyTrustedProxy:
//   Checks for x-proxy-secret header matching PROXY_SECRET env var.
//
//   OBSERVE mode (PROXY_ENFORCE=false or unset):
//     - Missing/wrong secret → logs a structured warning, continues.
//     - Adds x-security-warning header to the response for instrumentation.
//
//   ENFORCE mode (PROXY_ENFORCE=true):
//     - Missing/wrong secret → 403 immediately.
//     - Sets PROXY_ENFORCE=true in both Next.js and API Gateway envs ONLY after
//       reviewing observe-mode logs and confirming no legitimate callers lack
//       the secret.
//
// This two-phase approach prevents breaking undiscovered integrations
// while making every unauthorised call visible in Cloud Logging.
// ─────────────────────────────────────────────────────────────────────────────

const ENFORCE = process.env.PROXY_ENFORCE === 'true';

function verifyTrustedProxy(req, res, next) {
  const secret = process.env.PROXY_SECRET;

  // If PROXY_SECRET is not configured at all, fail-closed in enforce mode,
  // warn loudly in observe mode.
  if (!secret) {
    logger.warn('[verifyTrustedProxy] PROXY_SECRET env var is not set', {
      path:   req.path,
      method: req.method,
      ip:     req.ip,
      mode:   ENFORCE ? 'enforce' : 'observe',
    });
    if (ENFORCE) {
      return res.status(503).json({
        error: 'Service misconfigured: proxy secret not set on backend.',
      });
    }
    return next();
  }

  const incoming = req.headers['x-proxy-secret'];
  const secretBuf  = Buffer.from(secret);
  const incomingBuf = Buffer.from(incoming || '');

  // Constant-time comparison prevents timing attacks even if the secret
  // is the same length.
  const isValid =
    incoming &&
    incomingBuf.length === secretBuf.length &&
    crypto.timingSafeEqual(secretBuf, incomingBuf);

  if (!isValid) {
    logger.warn('[verifyTrustedProxy] BLOCKED — missing or invalid proxy secret', {
      path:        req.path,
      method:      req.method,
      ip:          req.ip,
      userId:      req.headers['x-user-id'] || '(none)',
      hasSecret:   !!incoming,
      mode:        ENFORCE ? 'enforce' : 'observe',
    });

    if (ENFORCE) {
      return res.status(403).json({
        error: 'Forbidden: requests must originate from the trusted proxy.',
      });
    }

    // Observe mode — tag the response so the frontend can detect shadow failures.
    res.setHeader('x-security-warning', 'proxy-secret-missing');
  }

  next();
}

// ─────────────────────────────────────────────────────────────────────────────
// attachUser — reads x-user-id, normalizes it, sets req.user.
// No DB lookup — lightweight, used by public-ish routes that only need
// a best-effort identity (e.g. scheduler).
// ─────────────────────────────────────────────────────────────────────────────

function attachUser(req, res, next) {
  const userId = req.headers['x-user-id'];
  const normId = normalizeUserId(userId);
  req.user = { id: normId };
  next();
}

// ─────────────────────────────────────────────────────────────────────────────
// requireUser — verifies the user ID exists in the database.
//
// PHASE 1 change: auto-provisioning is DISABLED for profile/buyer routes.
// If the UUID is not found → 401.  This closes the phantom-user provisioning
// vector for auth/profile and dashboard routes. The auto-provision block is
// removed; unknown UUIDs now fail fast.
// ─────────────────────────────────────────────────────────────────────────────

async function requireUser(req, res, next) {
  if (!req.user) attachUser(req, res, () => {});

  const userId = req.user?.id;
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const { pool } = require('../config/database');
    const result = await pool.query(
      'SELECT id FROM users WHERE id = $1 LIMIT 1',
      [userId]
    );

    if (result.rows.length === 0) {
      logger.warn('[requireUser] Unknown user ID rejected', {
        userId,
        path:   req.path,
        method: req.method,
        ip:     req.ip,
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
//
// Applied to all buyer-portal-specific routes:
//   /auth/profile, /api/dashboard/*, /api/documents, /auth/avatar,
//   /auth/change-password
//
// Returns:
//   401 — no authenticated user
//   403 — authenticated but wrong role (agent / admin / unknown)
// ─────────────────────────────────────────────────────────────────────────────

async function requireBuyer(req, res, next) {
  // Ensure user is attached first.
  if (!req.user) attachUser(req, res, () => {});

  const userId = req.user?.id;
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const { pool } = require('../config/database');
    const result = await pool.query(
      'SELECT id, role FROM users WHERE id = $1 LIMIT 1',
      [userId]
    );

    if (result.rows.length === 0) {
      logger.warn('[requireBuyer] Unknown user ID', {
        userId, path: req.path, ip: req.ip,
      });
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { role } = result.rows[0];

    if (role !== 'buyer') {
      logger.warn('[requireBuyer] Role mismatch — access denied', {
        userId, role, path: req.path, ip: req.ip,
      });
      return res.status(403).json({
        error: `Forbidden: buyer role required, got '${role}'.`,
      });
    }

    // Propagate resolved role so downstream handlers don't need to re-query.
    req.user.role = role;
    next();
  } catch (err) {
    logger.error('[requireBuyer] DB lookup failed', { error: err.message, userId });
    return res.status(500).json({ error: 'Authentication check failed' });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// verifyFirebaseToken — legacy Firebase Bearer token support (upload route).
// Falls back to x-user-id when present so the dashboard proxy still works.
// ─────────────────────────────────────────────────────────────────────────────

async function verifyFirebaseToken(req, res, next) {
  const userId = req.headers['x-user-id'];
  if (userId) {
    const normId = normalizeUserId(userId);
    req.user = { uid: normId, id: normId };
    return next();
  }

  const header = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!m) {
    return res
      .status(401)
      .json({ success: false, message: 'Authorization Bearer token required.' });
  }
  if (!auth) {
    return res
      .status(503)
      .json({ success: false, message: 'Firebase Admin auth is not configured.' });
  }
  try {
    const decoded = await auth.verifyIdToken(m[1]);
    req.user = { uid: decoded.uid };
    next();
  } catch (err) {
    return res
      .status(401)
      .json({ success: false, message: 'Invalid or expired token.' });
  }
}

module.exports = {
  verifyTrustedProxy,
  attachUser,
  requireUser,
  requireBuyer,
  verifyFirebaseToken,
};
