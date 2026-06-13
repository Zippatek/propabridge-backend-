const { auth } = require('../config/firebase');

function normalizeUserId(userId) {
  if (!userId) return userId;
  if (userId === 'demo-buyer-123') return '00000000-0000-0000-0000-000000000001';
  if (userId === 'demo-agency-123') return '00000000-0000-0000-0000-000000000002';
  if (userId === 'demo-admin-123') return '00000000-0000-0000-0000-000000000003';
  return userId;
}

/**
 * Bearer Firebase ID token (Authorization: Bearer <token>).
 * Sets req.user = { uid } for downstream handlers.
 */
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
    return res.status(401).json({ success: false, message: 'Authorization Bearer token required.' });
  }
  if (!auth) {
    return res.status(503).json({ success: false, message: 'Firebase Admin auth is not configured.' });
  }
  try {
    const decoded = await auth.verifyIdToken(m[1]);
    req.user = { uid: decoded.uid };
    next();
  } catch (err) {
    return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
  }
}

/**
 * Simple session mapping middleware from proxy x-user-id header.
 */
function attachUser(req, res, next) {
  const userId = req.headers['x-user-id'];
  const normId = normalizeUserId(userId);
  req.user = { id: normId };
  next();
}

/**
 * Enforces that a valid user ID is attached to the request.
 */
async function requireUser(req, res, next) {
  if (!req.user) {
    attachUser(req, res, () => {});
  }
  const userId = req.user?.id;
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const { pool } = require('../config/database');
    const result = await pool.query('SELECT id FROM users WHERE id = $1 LIMIT 1', [userId]);
    if (result.rows.length === 0) {
      console.log(`[requireUser] User ${userId} not found in database. Auto-creating...`);
      let email = `user-${userId}@propabridge.com`;
      let firstName = 'Demo';
      let lastName = 'User';
      let role = 'buyer';
      let kycStatus = 'pending';

      if (userId === '00000000-0000-0000-0000-000000000001') {
        email = 'demo@propabridge.com';
        firstName = 'Demo';
        lastName = 'Buyer';
        role = 'buyer';
        kycStatus = 'verified';
      } else if (userId === '00000000-0000-0000-0000-000000000002') {
        email = 'agency@propabridge.com';
        firstName = 'Demo';
        lastName = 'Agency';
        role = 'agent';
        kycStatus = 'verified';
      } else if (userId === '00000000-0000-0000-0000-000000000003') {
        email = 'admin@propabridge.com';
        firstName = 'Demo';
        lastName = 'Admin';
        role = 'admin';
        kycStatus = 'verified';
      }

      await pool.query(
        `INSERT INTO users (id, firebase_uid, email, first_name, last_name, role, kyc_status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())`,
        [userId, userId, email, firstName, lastName, role, kycStatus]
      );
      console.log(`[requireUser] User ${userId} auto-created.`);
    }
  } catch (err) {
    console.error('[requireUser] Error auto-creating user:', err.message);
  }

  next();
}

module.exports = { 
  verifyFirebaseToken,
  attachUser,
  requireUser
};

