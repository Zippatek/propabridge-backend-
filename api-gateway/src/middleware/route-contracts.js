const {
  verifyTrustedProxy,
  verifyJWT,
  requireUser,
  requireBuyer,
  requireAdmin
} = require('./auth');

/**
 * Validates that the provided handler is a function.
 * Throws a boot-time error if the handler is undefined or invalid,
 * preventing silent misconfiguration/deployment errors.
 * @param {Function} fn 
 */
function assertHandler(fn) {
  if (typeof fn !== 'function') {
    throw new Error('[RouteContract] Handler must be a function');
  }
}

/**
 * System boundary only:
 * Restricts requests to those originating from a trusted proxy (e.g. Next.js server).
 * Accepts optional intermediate middlewares before the main handler.
 */
function proxyRoute(...handlers) {
  if (handlers.length === 0) throw new Error('[RouteContract] Must provide at least a handler');
  handlers.forEach(assertHandler);
  
  return [
    verifyTrustedProxy,
    ...handlers
  ];
}

/**
 * Authenticated user (any role):
 * Enforces system trust (proxy secret) and valid user identity (JWT authentication),
 * followed by a database existence check to prevent phantom user creation.
 * Accepts optional intermediate middlewares before the main handler.
 */
function privateRoute(...handlers) {
  if (handlers.length === 0) throw new Error('[RouteContract] Must provide at least a handler');
  handlers.forEach(assertHandler);

  return [
    verifyTrustedProxy,
    verifyJWT,
    requireUser,
    ...handlers
  ];
}

/**
 * Buyer-only route:
 * Enforces system trust, valid user identity, database user existence,
 * and verifies that the user's canonical DB role is 'buyer'.
 * Accepts optional intermediate middlewares before the main handler.
 */
function buyerRoute(...handlers) {
  if (handlers.length === 0) throw new Error('[RouteContract] Must provide at least a handler');
  handlers.forEach(assertHandler);

  return [
    verifyTrustedProxy,
    verifyJWT,
    requireUser,
    requireBuyer,
    ...handlers
  ];
}

/**
 * Admin-only route:
 * Enforces system trust (proxy secret) and valid admin token.
 * Accepts optional intermediate middlewares before the main handler.
 */
function adminRoute(...handlers) {
  if (handlers.length === 0) throw new Error('[RouteContract] Must provide at least a handler');
  handlers.forEach(assertHandler);

  return [
    verifyTrustedProxy,
    requireAdmin,
    ...handlers
  ];
}

module.exports = {
  proxyRoute,
  privateRoute,
  buyerRoute,
  adminRoute
};
