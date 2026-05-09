const { auth } = require('../config/firebase');

/**
 * Bearer Firebase ID token (Authorization: Bearer <token>).
 * Sets req.user = { uid } for downstream handlers.
 */
async function verifyFirebaseToken(req, res, next) {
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

module.exports = { verifyFirebaseToken };
