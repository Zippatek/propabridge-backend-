/**
 * Pragmatic WhatsApp inbound receipt mirror for Listing Intake reply cues.
 *
 * Primary Twilio webhook remains on ADK. This endpoint lets ADK (or a secondary
 * Twilio status callback) upsert last-inbound-by-phone so intake cards can show
 * "Last reply · Xm ago" without building a full inbox.
 *
 * Auth: x-adk-secret or x-admin-token or x-cron-secret
 * Mounted at /internal/wa-inbound-receipt
 */

'use strict';

const express = require('express');
const router = express.Router();
const outreach = require('../services/intakeOutreach');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';
const ADK_SECRET = process.env.ADK_INTERNAL_SECRET || process.env.CRON_SECRET || '';

function requireInternal(req, res, next) {
    const tok =
        req.headers['x-adk-secret'] ||
        req.headers['x-admin-token'] ||
        req.headers['x-cron-secret'];
    if (tok && (tok === ADMIN_TOKEN || (ADK_SECRET && tok === ADK_SECRET))) return next();
    return res.status(401).json({ error: 'Unauthorized' });
}

/**
 * POST /internal/wa-inbound-receipt
 * Body: { phone, messageSid?, bodyPreview?, receivedAt?, source? }
 * Also accepts Twilio form fields: From, MessageSid, Body
 */
router.post('/', requireInternal, async (req, res) => {
    try {
        const body = req.body || {};
        // Ignore Twilio delivery status callbacks — they are not inbound user replies.
        const status = body.MessageStatus || body.SmsStatus || body.messageStatus;
        if (status && !(body.Body || body.body || body.bodyPreview)) {
            return res.json({ success: true, ignored: 'status_callback', status });
        }

        const rawPhone =
            body.phone ||
            body.From ||
            body.from ||
            '';
        const phone = String(rawPhone).replace(/^whatsapp:/i, '').trim();
        if (!phone) return res.status(400).json({ error: 'phone required' });

        const row = await outreach.recordInboundReceipt({
            phone,
            messageSid: body.messageSid || body.MessageSid || body.message_sid || null,
            bodyPreview: body.bodyPreview || body.Body || body.body || null,
            source: body.source || 'twilio',
            receivedAt: body.receivedAt || body.received_at || null,
        });

        // Shared-location pin only. Media attach stays on the existing VO
        // path (7b415cb / 1e7619e / af9486a / 2452a84) — we do not download
        // or re-route images here.
        let pinCapture = null;
        try {
            const propertyHint = body.propertyId || body.property_id || body.publicId || body.public_id;
            if (propertyHint && (body.Latitude != null || body.latitude != null)) {
                const { extractPinFromInbound, acceptCooperativePin } = require('../services/sellerPinCapture');
                const pin = extractPinFromInbound({ body });
                if (pin) {
                    const { pool } = require('../config/database');
                    let propertyId = /^\d+$/.test(String(propertyHint)) ? Number(propertyHint) : null;
                    if (!propertyId) {
                        const found = await pool.query(
                            `SELECT id FROM properties WHERE public_id = $1 LIMIT 1`,
                            [String(propertyHint)],
                        );
                        propertyId = found.rows[0] && found.rows[0].id;
                    }
                    if (propertyId) {
                        pinCapture = await acceptCooperativePin(pool, propertyId, pin, {
                            observedAt: body.receivedAt || body.received_at || new Date().toISOString(),
                        });
                    }
                }
            }
        } catch (pinErr) {
            console.warn('[wa-inbound-receipt] seller pin skipped:', pinErr.message);
        }

        res.json({ success: true, data: row, pin_capture: pinCapture });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
