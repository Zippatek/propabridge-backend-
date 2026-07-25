/**
 * Inner Circle Demand Desk
 *
 * Admin: Ask Inner Circle on a waitlist lead → WhatsApp agencies (ops channel)
 * Agency: see open requests, respond have_match | no | need_info
 *
 * Feature flag: DEMAND_DESK_ENABLED (default ON when unset)
 */

const router = require('express').Router();
const { pool } = require('../config/database');
const { verifyAgencyToken } = require('../services/agency-auth');
const { sendWhatsApp, formatNigerianPhone } = require('../services/twilio');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';
const DASHBOARD_URL = (process.env.DASHBOARD_URL || process.env.NEXT_PUBLIC_DASHBOARD_URL || 'https://dashboard.propabridge.com').replace(/\/$/, '');

function demandDeskEnabled() {
    const v = process.env.DEMAND_DESK_ENABLED;
    if (v === 'false' || v === '0') return false;
    return true;
}

function requireDemandDesk(req, res, next) {
    if (!demandDeskEnabled()) {
        return res.status(503).json({ error: 'Demand Desk is temporarily disabled', flag: 'DEMAND_DESK_ENABLED' });
    }
    next();
}

const verifyAdmin = (req, res, next) => {
    if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
        return res.status(403).json({ error: 'Admin token required' });
    }
    next();
};

function buildDemandMessage(snapshot, customMessage) {
    if (customMessage && String(customMessage).trim()) {
        return String(customMessage).trim();
    }
    const intent = snapshot.intent || 'property';
    const loc = snapshot.location || snapshot.location_preference || 'Nigeria';
    const beds = snapshot.bedrooms ? `${snapshot.bedrooms}-bed ` : '';
    const budget = snapshot.budget ? `Budget: ${snapshot.budget}. ` : '';
    const notes = snapshot.notes ? `\nNotes: ${String(snapshot.notes).slice(0, 200)}` : '';
    return (
        `Propabridge Inner Circle request\n\n` +
        `Do you have a verified ${beds}${intent} in ${loc}?\n` +
        `${budget}` +
        `Reply in your Agency Demand Desk — do not share the buyer phone.\n` +
        `${DASHBOARD_URL}/agency/demand-desk` +
        notes
    );
}

/**
 * Prefer agencies with listings in same city/neighborhood; fallback Inner Circle.
 */
async function matchAgencies({ location, city, neighborhood, allInnerCircle, agencyIds }) {
    if (Array.isArray(agencyIds) && agencyIds.length) {
        const { rows } = await pool.query(
            `SELECT id, name, phone, email, inner_circle, status, service_areas
             FROM agencies
             WHERE id = ANY($1::uuid[])
               AND status = 'active'`,
            [agencyIds],
        );
        return rows;
    }

    if (allInnerCircle) {
        const { rows } = await pool.query(
            `SELECT id, name, phone, email, inner_circle, status, service_areas
             FROM agencies
             WHERE status = 'active' AND inner_circle = TRUE
             ORDER BY name ASC
             LIMIT 100`,
        );
        return rows;
    }

    const loc = String(location || city || neighborhood || '').trim().toLowerCase();
    if (loc) {
        const { rows: matched } = await pool.query(
            `SELECT DISTINCT a.id, a.name, a.phone, a.email, a.inner_circle, a.status, a.service_areas
             FROM agencies a
             LEFT JOIN properties p ON p.agency_id = a.id
             WHERE a.status = 'active'
               AND (
                 a.inner_circle = TRUE
                 OR LOWER(COALESCE(p.city, '')) LIKE $1
                 OR LOWER(COALESCE(p.neighborhood, '')) LIKE $1
                 OR LOWER(COALESCE(p.area, '')) LIKE $1
                 OR LOWER(COALESCE(a.address, '')) LIKE $1
                 OR EXISTS (
                   SELECT 1 FROM jsonb_array_elements_text(COALESCE(a.service_areas, '[]'::jsonb)) s
                   WHERE LOWER(s) LIKE $1
                 )
               )
             ORDER BY a.inner_circle DESC, a.name ASC
             LIMIT 50`,
            [`%${loc}%`],
        );
        if (matched.length) return matched;
    }

    const { rows } = await pool.query(
        `SELECT id, name, phone, email, inner_circle, status, service_areas
         FROM agencies
         WHERE status = 'active' AND inner_circle = TRUE
         ORDER BY name ASC
         LIMIT 100`,
    );
    return rows;
}

// ── Admin: list Inner Circle agencies ──────────────────────────────────────
router.get('/admin/agencies', requireDemandDesk, verifyAdmin, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, name, phone, email, inner_circle, status, service_areas, address,
                    (SELECT COUNT(*)::int FROM properties p WHERE p.agency_id = a.id) AS listing_count
             FROM agencies a
             WHERE status = 'active'
             ORDER BY inner_circle DESC, name ASC
             LIMIT 200`,
        );
        res.json({ items: rows, inner_circle_count: rows.filter((r) => r.inner_circle).length });
    } catch (err) {
        console.error('[demand-desk] list agencies', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── Admin: toggle Inner Circle ─────────────────────────────────────────────
router.patch('/admin/agencies/:id/inner-circle', requireDemandDesk, verifyAdmin, async (req, res) => {
    try {
        const on = Boolean(req.body?.inner_circle);
        const { rows } = await pool.query(
            `UPDATE agencies SET inner_circle = $2, updated_at = NOW()
             WHERE id = $1
             RETURNING id, name, inner_circle, phone, status`,
            [req.params.id, on],
        );
        if (!rows[0]) return res.status(404).json({ error: 'Agency not found' });
        res.json({ agency: rows[0] });
    } catch (err) {
        console.error('[demand-desk] toggle inner circle', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── Admin: preview + send broadcast ────────────────────────────────────────
router.post('/admin/broadcast', requireDemandDesk, verifyAdmin, async (req, res) => {
    try {
        const {
            waitlist_id,
            lead_snapshot = {},
            agency_ids,
            all_inner_circle = false,
            message,
            preview_only = false,
            created_by,
        } = req.body || {};

        if (!waitlist_id) {
            return res.status(400).json({ error: 'waitlist_id is required' });
        }

        const snapshot = {
            intent: lead_snapshot.intent || null,
            location: lead_snapshot.location || lead_snapshot.location_preference || null,
            location_preference: lead_snapshot.location_preference || lead_snapshot.location || null,
            bedrooms: lead_snapshot.bedrooms || null,
            budget: lead_snapshot.budget != null ? String(lead_snapshot.budget) : null,
            phone: lead_snapshot.phone || null,
            name: lead_snapshot.name || null,
            notes: lead_snapshot.notes || null,
            property_type: lead_snapshot.property_type || null,
        };

        const agencies = await matchAgencies({
            location: snapshot.location,
            city: lead_snapshot.city,
            neighborhood: lead_snapshot.neighborhood,
            allInnerCircle: all_inner_circle,
            agencyIds: agency_ids,
        });

        if (!agencies.length) {
            return res.status(400).json({ error: 'No matching Inner Circle agencies found' });
        }

        const waMessage = buildDemandMessage(snapshot, message);

        if (preview_only) {
            return res.json({
                preview: true,
                message: waMessage,
                agencies: agencies.map((a) => ({
                    id: a.id,
                    name: a.name,
                    phone: a.phone,
                    inner_circle: a.inner_circle,
                    has_phone: Boolean(a.phone && formatNigerianPhone(a.phone)),
                })),
                count: agencies.length,
            });
        }

        const agencyIdList = agencies.map((a) => a.id);
        const { rows: broadcastRows } = await pool.query(
            `INSERT INTO demand_broadcasts
                (waitlist_id, lead_snapshot, agency_ids, message, status, created_by)
             VALUES ($1, $2::jsonb, $3::uuid[], $4, 'sending', $5)
             RETURNING *`,
            [
                String(waitlist_id),
                JSON.stringify(snapshot),
                agencyIdList,
                waMessage,
                created_by || 'admin',
            ],
        );
        const broadcast = broadcastRows[0];

        const results = [];
        for (const agency of agencies) {
            let waStatus = 'skipped';
            let waSid = null;
            let notifiedAt = null;

            if (agency.phone && formatNigerianPhone(agency.phone)) {
                try {
                    waSid = await sendWhatsApp(agency.phone, waMessage, { opsChannel: true });
                    waStatus = waSid ? (String(waSid).startsWith('MOCK') ? 'mock' : 'sent') : 'failed';
                    notifiedAt = new Date();
                } catch (e) {
                    waStatus = 'failed';
                    console.warn('[demand-desk] WA failed for agency', agency.id, e.message);
                }
            }

            await pool.query(
                `INSERT INTO demand_broadcast_responses
                    (broadcast_id, agency_id, response, wa_status, wa_message_sid, notified_at)
                 VALUES ($1, $2, 'pending', $3, $4, $5)
                 ON CONFLICT (broadcast_id, agency_id) DO NOTHING`,
                [broadcast.id, agency.id, waStatus, waSid, notifiedAt],
            );

            results.push({
                agency_id: agency.id,
                name: agency.name,
                phone: agency.phone,
                wa_status: waStatus,
                wa_message_sid: waSid,
            });
        }

        const sentCount = results.filter((r) => r.wa_status === 'sent' || r.wa_status === 'mock').length;
        const status = sentCount === 0 ? 'failed' : sentCount < results.length ? 'partial' : 'sent';

        const { rows: updated } = await pool.query(
            `UPDATE demand_broadcasts
             SET status = $2, sent_at = NOW(), updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [broadcast.id, status],
        );

        res.json({
            broadcast: updated[0],
            results,
            sent: sentCount,
            total: results.length,
        });
    } catch (err) {
        console.error('[demand-desk] broadcast', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── Admin: list broadcasts for a waitlist lead ──────────────────────────────
router.get('/admin/broadcasts', requireDemandDesk, verifyAdmin, async (req, res) => {
    try {
        const waitlistId = req.query.waitlist_id;
        let rows;
        if (waitlistId) {
            ({ rows } = await pool.query(
                `SELECT b.*,
                    (SELECT json_agg(json_build_object(
                        'agency_id', r.agency_id,
                        'agency_name', a.name,
                        'response', r.response,
                        'property_note', r.property_note,
                        'listing_id', r.listing_id,
                        'wa_status', r.wa_status,
                        'responded_at', r.responded_at,
                        'notified_at', r.notified_at
                     ) ORDER BY a.name)
                     FROM demand_broadcast_responses r
                     JOIN agencies a ON a.id = r.agency_id
                     WHERE r.broadcast_id = b.id) AS responses
                 FROM demand_broadcasts b
                 WHERE b.waitlist_id = $1
                 ORDER BY b.created_at DESC
                 LIMIT 50`,
                [String(waitlistId)],
            ));
        } else {
            ({ rows } = await pool.query(
                `SELECT b.*,
                    (SELECT COUNT(*)::int FROM demand_broadcast_responses r
                     WHERE r.broadcast_id = b.id AND r.response = 'pending') AS pending_count,
                    (SELECT COUNT(*)::int FROM demand_broadcast_responses r
                     WHERE r.broadcast_id = b.id AND r.response != 'pending') AS responded_count
                 FROM demand_broadcasts b
                 ORDER BY b.created_at DESC
                 LIMIT 100`,
            ));
        }
        res.json({ items: rows });
    } catch (err) {
        console.error('[demand-desk] list broadcasts', err.message);
        res.status(500).json({ error: err.message });
    }
});

router.get('/admin/broadcasts/:id', requireDemandDesk, verifyAdmin, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT b.* FROM demand_broadcasts b WHERE b.id = $1 LIMIT 1`,
            [req.params.id],
        );
        if (!rows[0]) return res.status(404).json({ error: 'Broadcast not found' });

        const { rows: responses } = await pool.query(
            `SELECT r.*, a.name AS agency_name, a.phone AS agency_phone
             FROM demand_broadcast_responses r
             JOIN agencies a ON a.id = r.agency_id
             WHERE r.broadcast_id = $1
             ORDER BY a.name`,
            [req.params.id],
        );
        res.json({ broadcast: rows[0], responses });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Agency Demand Desk (mounted at /agency/demand-desk) ─────────────────────
const agencyRouter = require('express').Router();

agencyRouter.get('/requests', requireDemandDesk, verifyAgencyToken, async (req, res) => {
    try {
        const status = (req.query.status || 'open').toLowerCase();
        let filter = '';
        if (status === 'open' || status === 'pending') {
            filter = `AND r.response = 'pending'`;
        } else if (status === 'responded') {
            filter = `AND r.response != 'pending'`;
        } else if (['have_match', 'no', 'need_info'].includes(status)) {
            filter = `AND r.response = '${status}'`;
        }

        const { rows } = await pool.query(
            `SELECT r.id AS response_id, r.response, r.property_note, r.listing_id,
                    r.notified_at, r.responded_at, r.created_at AS assigned_at,
                    b.id AS broadcast_id, b.waitlist_id, b.message, b.lead_snapshot,
                    b.sent_at, b.status AS broadcast_status
             FROM demand_broadcast_responses r
             JOIN demand_broadcasts b ON b.id = r.broadcast_id
             WHERE r.agency_id = $1
               ${filter}
             ORDER BY COALESCE(b.sent_at, b.created_at) DESC
             LIMIT 100`,
            [req.agency.id],
        );

        // Never expose buyer phone to agency in API response for open requests
        const items = rows.map((row) => {
            const snap = { ...(row.lead_snapshot || {}) };
            delete snap.phone;
            return { ...row, lead_snapshot: snap };
        });

        res.json({ items });
    } catch (err) {
        console.error('[demand-desk] agency requests', err.message);
        res.status(500).json({ error: err.message });
    }
});

agencyRouter.post('/requests/:responseId/respond', requireDemandDesk, verifyAgencyToken, async (req, res) => {
    try {
        const { response, property_note, listing_id } = req.body || {};
        if (!['have_match', 'no', 'need_info'].includes(response)) {
            return res.status(400).json({ error: 'response must be have_match | no | need_info' });
        }

        const { rows } = await pool.query(
            `UPDATE demand_broadcast_responses
             SET response = $3,
                 property_note = $4,
                 listing_id = $5,
                 responded_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1 AND agency_id = $2
             RETURNING *`,
            [
                req.params.responseId,
                req.agency.id,
                response,
                property_note || null,
                listing_id || null,
            ],
        );
        if (!rows[0]) return res.status(404).json({ error: 'Request not found' });

        if (response === 'have_match') {
            try {
                const { sendOpsAlert } = require('../services/twilio');
                await sendOpsAlert(
                    `Inner Circle MATCH from ${req.agency.name || req.agency.id}\n` +
                    `Broadcast response ${rows[0].id}\n` +
                    (listing_id ? `Listing: ${listing_id}\n` : '') +
                    (property_note ? `Note: ${String(property_note).slice(0, 200)}` : ''),
                );
            } catch (e) {
                console.warn('[demand-desk] ops alert failed', e.message);
            }
        }

        res.json({ response: rows[0] });
    } catch (err) {
        console.error('[demand-desk] respond', err.message);
        res.status(500).json({ error: err.message });
    }
});

agencyRouter.get('/overview', requireDemandDesk, verifyAgencyToken, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT
                COUNT(*) FILTER (WHERE response = 'pending')::int AS open_count,
                COUNT(*) FILTER (WHERE response = 'have_match')::int AS match_count,
                COUNT(*) FILTER (WHERE response = 'no')::int AS no_count,
                COUNT(*) FILTER (WHERE response = 'need_info')::int AS need_info_count
             FROM demand_broadcast_responses
             WHERE agency_id = $1`,
            [req.agency.id],
        );
        res.json(rows[0] || { open_count: 0, match_count: 0, no_count: 0, need_info_count: 0 });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
module.exports.agencyRouter = agencyRouter;
