/**
 * Cooperative pin capture endpoint.
 *
 * The cheapest way out of district tier is not more inference — it is asking
 * the seller where the place is. This endpoint accepts what they send back on
 * WhatsApp:
 *
 *   • a shared location  → Twilio delivers Latitude / Longitude form fields
 *   • a gate photo       → we read GPS out of the EXIF
 *
 * The primary Twilio webhook lives on ADK, so ADK (or a secondary callback)
 * posts here. This deliberately does NOT touch the verification-order media
 * attach path; it only reads what that path already delivers.
 *
 * The two inputs are not equally strong and the code keeps them apart:
 * a gate photo's EXIF coordinate was written by the camera and is
 * rooftop-eligible; a shared location could have been dragged across town
 * before sending, so it lifts the tier to street and no further. See
 * sellerPinCapture.js and pinProvenance.js.
 *
 * Auth matches the existing internal routes: x-adk-secret / x-admin-token /
 * x-cron-secret.
 *
 * Mounted at /internal/seller-pin
 */

'use strict';

const express = require('express');
const router = express.Router();

const { pool } = require('../config/database');
const {
    extractPinFromInbound,
    acceptCooperativePin,
    confirmationText,
    ASK_TEXT,
} = require('../services/sellerPinCapture');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';
const ADK_SECRET = process.env.ADK_INTERNAL_SECRET || process.env.CRON_SECRET || '';

const MAX_MEDIA = 4;

function requireInternal(req, res, next) {
    const tok =
        req.headers['x-adk-secret'] ||
        req.headers['x-admin-token'] ||
        req.headers['x-cron-secret'];
    if (tok && (tok === ADMIN_TOKEN || (ADK_SECRET && tok === ADK_SECRET))) return next();
    return res.status(401).json({ error: 'Unauthorized' });
}

/** Collect Twilio MediaUrl0..N, or an explicit mediaUrls array. */
function mediaUrlsFrom(body) {
    if (Array.isArray(body.mediaUrls)) return body.mediaUrls.slice(0, MAX_MEDIA);
    const out = [];
    const n = parseInt(body.NumMedia || body.numMedia || '0', 10) || 0;
    for (let i = 0; i < Math.min(n, MAX_MEDIA); i++) {
        const url = body[`MediaUrl${i}`];
        const type = body[`MediaContentType${i}`] || '';
        // Only images carry EXIF GPS worth reading.
        if (url && /^image\//i.test(type || 'image/')) out.push(url);
    }
    return out;
}

/**
 * Twilio media needs basic auth; anything else is fetched plainly.
 */
async function downloadMedia(url) {
    try {
        const isTwilio = /\.twilio\.com\//i.test(url);
        const headers = {};
        if (isTwilio && process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
            const basic = Buffer.from(
                `${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`,
            ).toString('base64');
            headers.Authorization = `Basic ${basic}`;
        }
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
        if (!res.ok) return null;
        return Buffer.from(await res.arrayBuffer());
    } catch {
        return null;
    }
}

/** Resolve whatever handle the caller gave us to a properties.id. */
async function resolvePropertyId(body) {
    if (body.propertyId && /^\d+$/.test(String(body.propertyId))) return Number(body.propertyId);
    const publicId = body.publicId || body.public_id || null;
    if (publicId) {
        const { rows } = await pool.query(
            `SELECT id FROM properties WHERE public_id = $1 LIMIT 1`,
            [String(publicId)],
        );
        if (rows.length) return rows[0].id;
        // A verification order may carry the public id instead.
        const vo = await pool.query(
            `SELECT property_id FROM verification_orders
             WHERE public_id = $1 AND property_id IS NOT NULL LIMIT 1`,
            [String(publicId)],
        );
        if (vo.rows.length) return vo.rows[0].property_id;
    }
    return null;
}

/**
 * POST /internal/seller-pin
 *
 * Body: Twilio inbound fields (Latitude/Longitude or NumMedia + MediaUrlN),
 * plus propertyId or publicId identifying what the pin is for.
 */
router.post('/', requireInternal, async (req, res) => {
    try {
        const body = req.body || {};

        const propertyId = await resolvePropertyId(body);
        if (!propertyId) {
            return res.status(400).json({ error: 'propertyId or a resolvable publicId is required' });
        }

        // Shared location needs no download; only fetch media if there is no
        // location in the message.
        let mediaBuffers = [];
        const hasSharedLocation =
            body.Latitude != null || body.latitude != null;
        if (!hasSharedLocation) {
            const urls = mediaUrlsFrom(body);
            mediaBuffers = (await Promise.all(urls.map(downloadMedia))).filter(Boolean);
        }

        const pin = extractPinFromInbound({ body, mediaBuffers });
        if (!pin) {
            return res.json({
                success: true,
                captured: false,
                // No pin is not a mark against the seller. It only limits what
                // we are willing to claim.
                reason: 'no_location_or_exif_gps_in_message',
                ask: ASK_TEXT,
            });
        }

        const result = await acceptCooperativePin(pool, propertyId, pin, {
            observedAt: body.receivedAt || body.received_at || new Date().toISOString(),
        });

        res.json({
            success: true,
            captured: result.accepted,
            kind: pin.kind,
            pin_source: result.source,
            // What this pin could raise the tier to before footprint and
            // street imagery are considered.
            tier_hint: result.tier_hint,
            reason: result.reason || null,
            reply: confirmationText(pin),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** GET /internal/seller-pin/ask — the exact text ops should send. */
router.get('/ask', requireInternal, (_req, res) => {
    res.json({ success: true, text: ASK_TEXT });
});

module.exports = router;
