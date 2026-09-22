/**
 * Persist + summarize seller WhatsApp outreach for Listing Intake ops.
 * Non-destructive audit log — keeps invite_sent_at stamps for cron/dedupe.
 */

'use strict';

const { pool } = require('../config/database');
const { formatNigerianPhone } = require('./twilio');

const KINDS = new Set([
    'capture_request',
    'missing_info',
    'capture_nudge',
    'price_suggest',
    'agency_invite',
    'needs_info_decision',
    'rejected_decision',
    'ai_needs_info',
]);

const KIND_LABELS = {
    capture_request: 'Capture WA',
    missing_info: 'Missing info',
    capture_nudge: 'Capture nudge',
    price_suggest: 'Price suggest',
    agency_invite: 'Agency invite',
    needs_info_decision: 'Needs info (ops)',
    rejected_decision: 'Rejected (ops)',
    ai_needs_info: 'Needs info (AI)',
};

const RECENT_HOURS = Math.max(1, Number(process.env.INTAKE_OUTREACH_RECENT_HOURS) || 24);

function mapNotifyKind(kind) {
    if (kind === 'nudge') return 'capture_nudge';
    if (kind === 'missing_info') return 'missing_info';
    if (kind === 'invite' || kind === 'capture' || !kind) return 'capture_request';
    if (kind === 'needs_info_decision' || kind === 'ai_needs_info' || kind === 'rejected_decision') {
        return kind;
    }
    if (KINDS.has(kind)) return kind;
    return 'capture_request';
}

function phoneVariants(raw) {
    const formatted = formatNigerianPhone(raw) || String(raw || '').trim();
    if (!formatted) return [];
    const digits = formatted.replace(/\D/g, '');
    const local = digits.startsWith('234') && digits.length >= 13 ? `0${digits.slice(3)}` : digits;
    const e164 = digits.startsWith('234') ? `+${digits}` : formatted.startsWith('+') ? formatted : `+${digits}`;
    return [...new Set([formatted, digits, local, e164, `+${digits}`, `whatsapp:${e164}`].filter(Boolean))];
}

function previewMessage(text, max = 160) {
    const s = String(text || '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!s) return null;
    return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/**
 * Insert one outreach event. Never throws to callers — logs and returns null on failure.
 */
async function recordOutreachEvent({
    pendingListingId = null,
    listingId = null,
    captureToken = null,
    agencyId = null,
    phone,
    kind,
    status = 'sent',
    messageSid = null,
    messagePreview = null,
    metadata = {},
} = {}) {
    const mappedKind = mapNotifyKind(kind);
    if (!KINDS.has(mappedKind)) return null;
    const formatted = formatNigerianPhone(phone) || String(phone || '').trim();
    if (!formatted) return null;

    const okStatus = ['sent', 'failed', 'mock', 'skipped'].includes(status) ? status : 'sent';

    try {
        const { rows } = await pool.query(
            `INSERT INTO intake_outreach_events (
                pending_listing_id, listing_id, capture_token, agency_id,
                phone, kind, status, message_sid, message_preview, metadata
             ) VALUES (
                $1::uuid, $2, $3, $4::uuid,
                $5, $6, $7, $8, $9, $10::jsonb
             )
             RETURNING id::text AS id, kind, status, sent_at, message_sid`,
            [
                pendingListingId || null,
                listingId ? String(listingId) : null,
                captureToken || null,
                agencyId || null,
                formatted,
                mappedKind,
                okStatus,
                messageSid || null,
                previewMessage(messagePreview),
                JSON.stringify(metadata && typeof metadata === 'object' ? metadata : {}),
            ],
        );
        return rows[0] || null;
    } catch (err) {
        console.warn('[intakeOutreach] record failed:', err.message);
        return null;
    }
}

async function resolvePendingIdForListing(listingId) {
    if (!listingId) return null;
    try {
        const { rows } = await pool.query(
            `SELECT id::text AS id FROM pending_listings
             WHERE enqueued_listing_id = $1
             ORDER BY updated_at DESC NULLS LAST, created_at DESC
             LIMIT 1`,
            [String(listingId)],
        );
        return rows[0]?.id || null;
    } catch {
        return null;
    }
}

/**
 * True if a successful outreach of `kind` was sent for this pending id recently.
 * Prefer `minutes` for short windows; `hours` is converted to minutes when minutes omitted.
 */
async function wasRecentlyContacted(
    pendingListingId,
    { kind = 'capture_request', hours = RECENT_HOURS, minutes = null } = {},
) {
    if (!pendingListingId) return false;
    const windowMinutes =
        minutes != null
            ? Math.max(1, Number(minutes) || 1)
            : Math.max(1, Math.round((Number(hours) || RECENT_HOURS) * 60));
    try {
        const { rows } = await pool.query(
            `SELECT 1 FROM intake_outreach_events
             WHERE pending_listing_id = $1::uuid
               AND kind = $2
               AND status IN ('sent', 'mock')
               AND sent_at >= NOW() - ($3::int * INTERVAL '1 minute')
             LIMIT 1`,
            [String(pendingListingId), mapNotifyKind(kind), windowMinutes],
        );
        return rows.length > 0;
    } catch {
        return false;
    }
}

/**
 * Upsert last inbound receipt by normalized phone (pragmatic reply cue).
 */
async function recordInboundReceipt({
    phone,
    messageSid = null,
    bodyPreview = null,
    source = 'twilio',
    receivedAt = null,
} = {}) {
    const formatted = formatNigerianPhone(phone) || String(phone || '').trim();
    if (!formatted) return null;
    try {
        const { rows } = await pool.query(
            `INSERT INTO wa_inbound_receipts (phone_e164, last_received_at, message_sid, body_preview, source, updated_at)
             VALUES ($1, COALESCE($2::timestamptz, NOW()), $3, $4, $5, NOW())
             ON CONFLICT (phone_e164) DO UPDATE SET
               last_received_at = GREATEST(wa_inbound_receipts.last_received_at, EXCLUDED.last_received_at),
               message_sid = COALESCE(EXCLUDED.message_sid, wa_inbound_receipts.message_sid),
               body_preview = COALESCE(EXCLUDED.body_preview, wa_inbound_receipts.body_preview),
               source = EXCLUDED.source,
               updated_at = NOW()
             RETURNING phone_e164, last_received_at, message_sid, body_preview`,
            [
                formatted,
                receivedAt || null,
                messageSid || null,
                previewMessage(bodyPreview, 120),
                source || 'twilio',
            ],
        );
        return rows[0] || null;
    } catch (err) {
        console.warn('[intakeOutreach] inbound receipt failed:', err.message);
        return null;
    }
}

/**
 * Best-effort last inbound from ADK `events` table when it shares this Postgres.
 * Returns Map(phoneE164 -> ISO timestamp). Never throws.
 */
async function lastInboundFromAdkEvents(phones) {
    const out = new Map();
    const allVariants = [];
    const variantToCanonical = new Map();

    for (const raw of phones || []) {
        const canonical = formatNigerianPhone(raw) || String(raw || '').trim();
        if (!canonical) continue;
        for (const v of phoneVariants(raw)) {
            allVariants.push(v);
            variantToCanonical.set(v, canonical);
            variantToCanonical.set(v.replace(/^whatsapp:/, ''), canonical);
        }
    }
    if (!allVariants.length) return out;

    try {
        const { rows } = await pool.query(
            `SELECT user_id, MAX(timestamp) AS last_at
             FROM events
             WHERE user_id = ANY($1::text[])
               AND (
                 COALESCE(event_data->>'author', '') = 'user'
                 OR COALESCE(event_data->'content'->>'role', '') = 'user'
               )
             GROUP BY user_id`,
            [allVariants],
        );
        for (const row of rows) {
            const canon =
                variantToCanonical.get(row.user_id) ||
                formatNigerianPhone(String(row.user_id || '').replace(/^whatsapp:/, ''));
            if (!canon || !row.last_at) continue;
            const iso = new Date(row.last_at).toISOString();
            const prev = out.get(canon);
            if (!prev || new Date(iso) > new Date(prev)) out.set(canon, iso);
        }
    } catch {
        /* events table may live only on ADK DB — ignore */
    }
    return out;
}

async function lastInboundFromReceipts(phones) {
    const out = new Map();
    const e164s = [
        ...new Set(
            (phones || [])
                .map((p) => formatNigerianPhone(p) || String(p || '').trim())
                .filter(Boolean),
        ),
    ];
    if (!e164s.length) return out;
    try {
        const { rows } = await pool.query(
            `SELECT phone_e164, last_received_at
             FROM wa_inbound_receipts
             WHERE phone_e164 = ANY($1::text[])`,
            [e164s],
        );
        for (const row of rows) {
            if (row.last_received_at) {
                out.set(row.phone_e164, new Date(row.last_received_at).toISOString());
            }
        }
    } catch {
        /* table may not exist yet */
    }
    return out;
}

/**
 * Build outreach summary per pending listing id for the intake list payload.
 */
async function summarizeOutreachForPending(rows) {
    const ids = (rows || []).map((r) => String(r.id)).filter(Boolean);
    const phones = (rows || []).map((r) => r.submitter_phone).filter(Boolean);
    const empty = {
        last: null,
        counts: {},
        last_reply_at: null,
        capture_sent_within_24h: false,
        last_failed: null,
    };

    if (!ids.length) return new Map();

    const byId = new Map(ids.map((id) => [id, { ...empty, counts: {} }]));

    try {
        // Prefer last successful send for the "Capture WA · …" cue; keep failed
        // separately so UI never treats Twilio-accepted-then-undelivered as success.
        const { rows: events } = await pool.query(
            `SELECT DISTINCT ON (pending_listing_id)
                pending_listing_id::text AS pending_listing_id,
                kind, status, sent_at, message_sid, message_preview, phone
             FROM intake_outreach_events
             WHERE pending_listing_id = ANY($1::uuid[])
               AND status IN ('sent', 'mock')
             ORDER BY pending_listing_id, sent_at DESC`,
            [ids],
        );

        for (const ev of events) {
            const summary = byId.get(ev.pending_listing_id);
            if (!summary) continue;
            summary.last = {
                kind: ev.kind,
                label: KIND_LABELS[ev.kind] || ev.kind,
                status: ev.status,
                sent_at: ev.sent_at ? new Date(ev.sent_at).toISOString() : null,
                message_sid: ev.message_sid || null,
                message_preview: ev.message_preview || null,
            };
            if (ev.status === 'failed') {
                summary.last_failed = summary.last;
            }
        }

        const { rows: fails } = await pool.query(
            `SELECT DISTINCT ON (pending_listing_id)
                pending_listing_id::text AS pending_listing_id,
                kind, status, sent_at, message_sid, message_preview
             FROM intake_outreach_events
             WHERE pending_listing_id = ANY($1::uuid[])
               AND status = 'failed'
             ORDER BY pending_listing_id, sent_at DESC`,
            [ids],
        );
        for (const ev of fails) {
            const summary = byId.get(ev.pending_listing_id);
            if (!summary) continue;
            summary.last_failed = {
                kind: ev.kind,
                label: KIND_LABELS[ev.kind] || ev.kind,
                status: ev.status,
                sent_at: ev.sent_at ? new Date(ev.sent_at).toISOString() : null,
                message_sid: ev.message_sid || null,
                message_preview: ev.message_preview || null,
            };
        }

        const { rows: counts } = await pool.query(
            `SELECT pending_listing_id::text AS pending_listing_id,
                    kind,
                    COUNT(*)::int AS c
             FROM intake_outreach_events
             WHERE pending_listing_id = ANY($1::uuid[])
               AND status IN ('sent', 'mock', 'failed')
             GROUP BY pending_listing_id, kind`,
            [ids],
        );
        for (const row of counts) {
            const summary = byId.get(row.pending_listing_id);
            if (!summary) continue;
            summary.counts[row.kind] = row.c;
        }

        const { rows: recent } = await pool.query(
            `SELECT DISTINCT pending_listing_id::text AS pending_listing_id
             FROM intake_outreach_events
             WHERE pending_listing_id = ANY($1::uuid[])
               AND kind = 'capture_request'
               AND status IN ('sent', 'mock')
               AND sent_at >= NOW() - ($2::int * INTERVAL '1 hour')`,
            [ids, RECENT_HOURS],
        );
        for (const row of recent) {
            const summary = byId.get(row.pending_listing_id);
            if (summary) summary.capture_sent_within_24h = true;
        }
    } catch (err) {
        console.warn('[intakeOutreach] summarize outbound failed:', err.message);
    }

    // Replies: receipts table first, then best-effort ADK events
    try {
        const fromReceipts = await lastInboundFromReceipts(phones);
        const fromEvents = await lastInboundFromAdkEvents(phones);
        for (const row of rows || []) {
            const id = String(row.id);
            const summary = byId.get(id);
            if (!summary) continue;
            const canon = formatNigerianPhone(row.submitter_phone) || String(row.submitter_phone || '').trim();
            if (!canon) continue;
            const a = fromReceipts.get(canon);
            const b = fromEvents.get(canon);
            let best = a || b || null;
            if (a && b) best = new Date(a) > new Date(b) ? a : b;
            summary.last_reply_at = best;
        }
    } catch (err) {
        console.warn('[intakeOutreach] summarize inbound failed:', err.message);
    }

    return byId;
}

module.exports = {
    KINDS,
    KIND_LABELS,
    RECENT_HOURS,
    mapNotifyKind,
    phoneVariants,
    recordOutreachEvent,
    resolvePendingIdForListing,
    wasRecentlyContacted,
    recordInboundReceipt,
    summarizeOutreachForPending,
    lastInboundFromAdkEvents,
    lastInboundFromReceipts,
};
