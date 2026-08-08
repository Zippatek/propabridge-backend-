/**
 * Admin routes for seller-led intake ops (capture / missing info / bulk / nudges / agency).
 * Mounted at /admin/intake
 */

const express = require('express');
const router = express.Router();
const ops = require('../services/intakeSellerOps');
const { pool } = require('../config/database');
const { formatNigerianPhone } = require('../services/twilio');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';
const CRON_SECRET = process.env.CRON_SECRET || process.env.ADK_INTERNAL_SECRET || '';
const ADK_SECRET = process.env.ADK_INTERNAL_SECRET || process.env.CRON_SECRET || 'propa_cron_secret_v1';

function verifyAdmin(req, res, next) {
    const tok = req.headers['x-admin-token'];
    if (tok && tok === ADMIN_TOKEN) return next();
    res.status(403).json({ error: 'Forbidden. Admin role required.' });
}

function verifyAdminOrCron(req, res, next) {
    const tok = req.headers['x-admin-token'] || req.headers['x-cron-secret'];
    if (tok && tok === ADMIN_TOKEN) return next();
    if (CRON_SECRET && tok === CRON_SECRET) return next();
    res.status(403).json({ error: 'Forbidden' });
}

function verifyAdminOrAdk(req, res, next) {
    const tok = req.headers['x-admin-token'] || req.headers['x-adk-secret'];
    if (tok && (tok === ADMIN_TOKEN || tok === ADK_SECRET)) return next();
    res.status(403).json({ error: 'Forbidden' });
}

function errStatus(err, fallback = 500) {
    return err && err.status ? err.status : fallback;
}

/** POST /admin/intake/request-capture  { pendingId, publicBaseUrl?, forceNew? } */
router.post('/request-capture', verifyAdminOrAdk, async (req, res) => {
    try {
        const { pendingId, publicBaseUrl, forceNew } = req.body || {};
        if (!pendingId) return res.status(400).json({ error: 'pendingId required' });
        const result = await ops.requestCapture({
            pendingId,
            publicBaseUrl,
            forceNew: !!forceNew,
            promoteAgency: true,
        });
        res.json(result);
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

/**
 * POST /admin/intake/seller-verify-link
 * ADK/Propa: resolve recent intake for phone (+ optional pendingId) and return/create capture URL.
 * Body: { phone?, pendingId?, publicBaseUrl?, sendWhatsApp? }
 */
router.post('/seller-verify-link', verifyAdminOrAdk, async (req, res) => {
    try {
        const { phone, pendingId, publicBaseUrl, sendWhatsApp } = req.body || {};
        let pending = null;
        if (pendingId) {
            pending = await ops.getPending(pendingId);
        }
        if (!pending && phone) {
            const variants = ops.phoneVariants(phone);
            const formatted = formatNigerianPhone(String(phone).replace(/^whatsapp:/i, '')) || String(phone);
            const all = [...new Set([...variants, formatted, String(phone)].filter(Boolean))];
            const { rows } = await pool.query(
                `SELECT * FROM pending_listings
                 WHERE submitter_phone = ANY($1::text[])
                   AND status IN ('pending', 'approved')
                 ORDER BY created_at DESC
                 LIMIT 1`,
                [all],
            );
            pending = rows[0] || null;
        }
        if (!pending) {
            return res.status(404).json({
                ok: false,
                error: 'No recent listing submission found for this seller',
            });
        }

        // Prefer an existing open capture session for the enqueued listing.
        let existingUrl = null;
        let existingToken = null;
        if (pending.enqueued_listing_id) {
            try {
                const captures = require('../services/authenticatedCaptures');
                const { rows: sess } = await pool.query(
                    `SELECT token, status FROM authenticated_captures
                     WHERE listing_id::text = $1
                       AND status IN ('pending', 'in_progress')
                     ORDER BY created_at DESC
                     LIMIT 1`,
                    [String(pending.enqueued_listing_id)],
                );
                if (sess[0]?.token) {
                    existingToken = sess[0].token;
                    existingUrl = captures.publicCaptureUrl(sess[0].token, publicBaseUrl);
                }
            } catch {
                /* table/name may differ — fall through to requestCapture */
            }
        }

        if (existingUrl) {
            return res.json({
                ok: true,
                pendingId: String(pending.id),
                listingId: pending.enqueued_listing_id || null,
                captureUrl: existingUrl,
                token: existingToken,
                reused: true,
                whatsapp: null,
            });
        }

        const result = await ops.requestCapture({
            pendingId: String(pending.id),
            publicBaseUrl,
            promoteAgency: true,
            skipWhatsApp: sendWhatsApp === false,
        });
        res.json({
            ok: true,
            pendingId: String(pending.id),
            listingId: result.listingId,
            captureUrl: result.capture?.captureUrl || null,
            token: result.capture?.token || null,
            reused: !!result.capture?.reused,
            whatsapp: result.whatsapp || null,
        });
    } catch (err) {
        res.status(errStatus(err)).json({ ok: false, error: err.message });
    }
});

/** POST /admin/intake/request-missing-info  { pendingId, missing?: string[], publicBaseUrl?, forceResend? } */
router.post('/request-missing-info', verifyAdmin, async (req, res) => {
    try {
        const { pendingId, missing, publicBaseUrl, includeCaptureLink, forceResend } = req.body || {};
        if (!pendingId) return res.status(400).json({ error: 'pendingId required' });
        const result = await ops.requestMissingInfo({
            pendingId,
            missing,
            publicBaseUrl,
            includeCaptureLink: includeCaptureLink !== false,
            forceResend: Boolean(forceResend),
        });
        const status = result.ok ? 200 : 502;
        res.status(status).json(result);
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

/**
 * POST /admin/intake/suggest-market-price
 * { pendingId, dryRun?, messageOverride?, send? }
 * Admin-triggered Propabridge Price Opinion WhatsApp (never auto).
 * dryRun=true → compute + preview only, no WA send.
 */
router.post('/suggest-market-price', verifyAdmin, async (req, res) => {
    try {
        const { pendingId, dryRun, messageOverride, send } = req.body || {};
        if (!pendingId) return res.status(400).json({ error: 'pendingId required' });
        const result = await ops.suggestMarketPrice({
            pendingId,
            dryRun: Boolean(dryRun),
            messageOverride: messageOverride || null,
            send: send === false ? false : !dryRun,
        });
        const status = result.ok || result.whatsapp?.skipped ? 200 : 502;
        res.status(status).json(result);
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

/**
 * POST /admin/intake/suggest-market-price-listing
 * { listingId, dryRun?, messageOverride?, send? }
 */
router.post('/suggest-market-price-listing', verifyAdmin, async (req, res) => {
    try {
        const { listingId, dryRun, messageOverride, send } = req.body || {};
        if (!listingId) return res.status(400).json({ error: 'listingId required' });
        const result = await ops.suggestMarketPriceForListing({
            listingId,
            dryRun: Boolean(dryRun),
            messageOverride: messageOverride || null,
            send: send === false ? false : !dryRun,
        });
        const status = result.ok || result.whatsapp?.skipped ? 200 : 502;
        res.status(status).json(result);
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

/**
 * POST /admin/intake/bulk-request-capture
 * { pendingIds?, allPendingWithPhones?, publicBaseUrl?, limit?, skipRecent?, forceResend? }
 * Rate-limited ~10 WhatsApp/min. Skips capture WA sent in last 24h by default.
 */
router.post('/bulk-request-capture', verifyAdmin, async (req, res) => {
    try {
        const {
            pendingIds,
            allPendingWithPhones,
            publicBaseUrl,
            limit,
            skipRecent,
            forceResend,
        } = req.body || {};
        const result = await ops.bulkRequestCapture({
            pendingIds,
            allPendingWithPhones: !!allPendingWithPhones,
            publicBaseUrl,
            limit,
            skipRecent: skipRecent !== false,
            forceResend: !!forceResend,
        });
        res.json(result);
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

/** POST /admin/intake/run-capture-nudges — also callable by cron */
router.post('/run-capture-nudges', verifyAdminOrCron, async (req, res) => {
    try {
        const { olderThanHours, limit, publicBaseUrl } = req.body || {};
        const result = await ops.runCaptureNudges({
            olderThanHours,
            limit,
            publicBaseUrl,
        });
        res.json(result);
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

/** POST /admin/intake/maybe-agency  { phone, name?, publicBaseUrl? } — force threshold check */
router.post('/maybe-agency', verifyAdmin, async (req, res) => {
    try {
        const { phone, name, publicBaseUrl, force } = req.body || {};
        if (!phone) return res.status(400).json({ error: 'phone required' });
        const volume = await ops.countSellerVolume(phone);
        if (!force && volume.total < ops.AGENCY_THRESHOLD && volume.pendingOrApproved < ops.AGENCY_THRESHOLD) {
            return res.json({
                skipped: true,
                reason: 'below_threshold',
                volume,
                threshold: ops.AGENCY_THRESHOLD,
            });
        }
        const result = await ops.findOrCreateAgencyForSeller({
            phone,
            name,
            publicBaseUrl,
            sendInviteWhatsApp: true,
            listingCount: Math.max(volume.total, volume.pendingOrApproved),
        });
        res.json({ skipped: false, volume, threshold: ops.AGENCY_THRESHOLD, ...result });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

module.exports = router;
