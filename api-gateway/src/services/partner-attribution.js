/**
 * First-touch partner attribution (90-day lock by phone or visitor cookie).
 * Separate from agency Demand Desk fulfillment — no double-pay confusion.
 */

const { pool } = require('../config/database');
const { formatNigerianPhone } = require('./twilio');

const LOCK_DAYS = Number(process.env.PARTNER_ATTRIBUTION_LOCK_DAYS || 90);

const REWARD_AMOUNTS = {
    inspection: Number(process.env.PARTNER_REWARD_INSPECTION_NGN || 5000),
    close: Number(process.env.PARTNER_REWARD_CLOSE_NGN || 50000),
    listing_live: Number(process.env.PARTNER_REWARD_LISTING_LIVE_NGN || 10000),
    click: 0,
    wa_start: 0,
    signup: 0,
};

function normalizePhone(phone) {
    if (!phone) return null;
    try {
        return formatNigerianPhone(String(phone).trim()) || null;
    } catch {
        return null;
    }
}

/**
 * Friendly partner slug: lowercase alphanumeric + hyphen, 3–24 chars.
 * Matching is case-insensitive; we store lowercase.
 */
function normalizeCode(code) {
    if (!code) return null;
    let c = String(code)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
    if (c.length < 3 || c.length > 24) return null;
    return c;
}

/**
 * Human slug from display name — e.g. "Mohammed DK" → "mohammed-dk".
 * Collapses consecutive duplicate tokens so "Muhammad Muhammad Tukur"
 * becomes "muhammad-tukur" (not "muhammad-muhammad-tukur").
 */
function slugFromName(name) {
    const parts = String(name || 'partner')
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .split('-')
        .filter(Boolean);
    const deduped = [];
    for (const part of parts) {
        if (deduped[deduped.length - 1] !== part) deduped.push(part);
    }
    let base = deduped.join('-').slice(0, 24).replace(/-$/, '');
    if (base.length < 3) {
        base = (`${base}partner`).replace(/-+/g, '-').slice(0, 24);
    }
    return base;
}

/**
 * Prefer custom code, else name slug; uniqueness via mohammed, mohammed2, …
 */
async function allocatePartnerCode(name, preferred) {
    const base = normalizeCode(preferred) || slugFromName(name);
    for (let i = 0; i < 100; i++) {
        let candidate;
        if (i === 0) {
            candidate = base;
        } else {
            const suffix = String(i + 1);
            candidate = `${base.slice(0, 24 - suffix.length)}${suffix}`;
        }
        candidate = normalizeCode(candidate);
        if (!candidate) continue;
        const existing = await findPartnerByCodeAnyStatus(candidate);
        if (!existing) return candidate;
    }
    // Extremely unlikely fallback
    return normalizeCode(`p${Date.now().toString(36)}`) || `p${Date.now().toString(36).slice(-8)}`;
}

async function findPartnerByCodeAnyStatus(code) {
    const c = normalizeCode(code);
    if (!c) return null;
    const { rows } = await pool.query(
        `SELECT id, code, name, phone, email, tier, status, previous_codes
         FROM partners
         WHERE LOWER(code) = LOWER($1)
            OR EXISTS (
                SELECT 1 FROM unnest(COALESCE(previous_codes, '{}'::text[])) AS pc
                WHERE LOWER(pc) = LOWER($1)
            )
         LIMIT 1`,
        [c],
    );
    return rows[0] || null;
}

async function findPartnerByCode(code) {
    const c = normalizeCode(code);
    if (!c) return null;
    const { rows } = await pool.query(
        `SELECT id, code, name, phone, email, tier, status, previous_codes
         FROM partners
         WHERE status = 'active'
           AND (
             LOWER(code) = LOWER($1)
             OR EXISTS (
                SELECT 1 FROM unnest(COALESCE(previous_codes, '{}'::text[])) AS pc
                WHERE LOWER(pc) = LOWER($1)
             )
           )
         LIMIT 1`,
        [c],
    );
    return rows[0] || null;
}

/**
 * Rename partner code, keeping the old slug resolvable via previous_codes.
 */
async function renamePartnerCode(partnerId, nextCode) {
    const c = normalizeCode(nextCode);
    if (!c) return { ok: false, reason: 'invalid_code' };

    const { rows: currentRows } = await pool.query(
        `SELECT id, code, previous_codes FROM partners WHERE id = $1 LIMIT 1`,
        [partnerId],
    );
    const current = currentRows[0];
    if (!current) return { ok: false, reason: 'not_found' };
    if (normalizeCode(current.code) === c) {
        return { ok: true, code: current.code, unchanged: true };
    }

    const clash = await findPartnerByCodeAnyStatus(c);
    if (clash && clash.id !== partnerId) {
        return { ok: false, reason: 'code_taken' };
    }

    const prev = Array.isArray(current.previous_codes) ? current.previous_codes : [];
    const merged = [...new Set([...prev, current.code].map((x) => String(x).toLowerCase()).filter(Boolean))]
        .filter((x) => x !== c)
        .slice(0, 20);

    const { rows } = await pool.query(
        `UPDATE partners
         SET code = $1,
             previous_codes = $2::text[],
             updated_at = NOW()
         WHERE id = $3
         RETURNING id, code, name, phone, email, tier, status, notes, previous_codes, created_at, updated_at`,
        [c, merged, partnerId],
    );
    return { ok: true, partner: rows[0] };
}

/**
 * Resolve active first-touch lock for phone and/or visitor key.
 */
async function getActiveLock({ phone, visitorKey } = {}) {
    const phoneNorm = normalizePhone(phone);
    const keys = [];
    if (phoneNorm) keys.push(`phone:${phoneNorm}`);
    if (visitorKey) keys.push(`visitor:${String(visitorKey).trim()}`);
    if (!keys.length) return null;

    const { rows } = await pool.query(
        `SELECT l.*, p.code AS partner_code, p.name AS partner_name
         FROM attribution_locks l
         JOIN partners p ON p.id = l.partner_id
         WHERE l.lock_key = ANY($1::text[])
           AND l.expires_at > NOW()
           AND p.status = 'active'
         ORDER BY l.locked_at ASC
         LIMIT 1`,
        [keys],
    );
    return rows[0] || null;
}

/**
 * Bind visitor/phone to partner if no prior lock. Returns { bound, lock, partner }.
 */
async function bindAttribution({ partnerCode, phone, visitorKey, eventType = 'click', entityId = null, metadata = {} } = {}) {
    const partner = await findPartnerByCode(partnerCode);
    if (!partner) {
        return { bound: false, reason: 'partner_not_found' };
    }

    const phoneNorm = normalizePhone(phone);
    const existing = await getActiveLock({ phone: phoneNorm, visitorKey });
    if (existing) {
        // Still record event under locked partner (not rebinding)
        const event = await recordEvent({
            partnerId: existing.partner_id,
            phone: phoneNorm,
            visitorKey,
            eventType,
            entityId,
            metadata: { ...metadata, locked_to: existing.partner_code, attempted_code: partner.code },
        });
        return {
            bound: false,
            reason: 'already_locked',
            lock: existing,
            partner: { id: existing.partner_id, code: existing.partner_code, name: existing.partner_name },
            event,
        };
    }

    const expiresAt = new Date(Date.now() + LOCK_DAYS * 24 * 60 * 60 * 1000);
    const inserts = [];

    if (phoneNorm) {
        inserts.push(
            pool.query(
                `INSERT INTO attribution_locks (partner_id, lock_key, lock_type, phone, visitor_key, expires_at)
                 VALUES ($1, $2, 'phone', $3, $4, $5)
                 ON CONFLICT (lock_key) DO NOTHING
                 RETURNING *`,
                [partner.id, `phone:${phoneNorm}`, phoneNorm, visitorKey || null, expiresAt],
            ),
        );
    }
    if (visitorKey) {
        inserts.push(
            pool.query(
                `INSERT INTO attribution_locks (partner_id, lock_key, lock_type, phone, visitor_key, expires_at)
                 VALUES ($1, $2, 'visitor', $3, $4, $5)
                 ON CONFLICT (lock_key) DO NOTHING
                 RETURNING *`,
                [partner.id, `visitor:${String(visitorKey).trim()}`, phoneNorm, String(visitorKey).trim(), expiresAt],
            ),
        );
    }

    if (!inserts.length) {
        return { bound: false, reason: 'no_lock_key', partner };
    }

    const results = await Promise.all(inserts);
    const lock = results.map((r) => r.rows[0]).find(Boolean) || null;

    // Race: another request may have locked first
    const after = await getActiveLock({ phone: phoneNorm, visitorKey });
    const effectivePartnerId = after?.partner_id || partner.id;

    const event = await recordEvent({
        partnerId: effectivePartnerId,
        phone: phoneNorm,
        visitorKey,
        eventType,
        entityId,
        metadata: { ...metadata, first_touch: !existing, code: partner.code },
    });

    return {
        bound: Boolean(lock) || Boolean(after),
        partner,
        lock: after || lock,
        event,
    };
}

async function recordEvent({ partnerId, phone, visitorKey, eventType, entityId = null, metadata = {} }) {
    const phoneNorm = normalizePhone(phone);
    const { rows } = await pool.query(
        `INSERT INTO attribution_events (partner_id, visitor_key, phone, event_type, entity_id, metadata)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         RETURNING *`,
        [
            partnerId,
            visitorKey || null,
            phoneNorm,
            eventType,
            entityId,
            JSON.stringify(metadata || {}),
        ],
    );
    return rows[0];
}

/**
 * Create a pending reward for a billable milestone if attribution exists.
 * Idempotent per (partner, event_type, entity_id) when entity_id provided.
 */
async function creditPartnerReward({
    phone,
    visitorKey,
    eventType,
    entityId = null,
    notes = null,
    amountNgn = null,
    autoCreate = true,
} = {}) {
    if (!['inspection', 'close', 'listing_live'].includes(eventType)) {
        return { created: false, reason: 'non_billable_event' };
    }

    const lock = await getActiveLock({ phone, visitorKey });
    if (!lock) {
        return { created: false, reason: 'no_attribution' };
    }

    const amount = amountNgn != null ? Number(amountNgn) : (REWARD_AMOUNTS[eventType] || 0);
    if (amount <= 0) {
        return { created: false, reason: 'zero_amount', partner_id: lock.partner_id };
    }

    if (entityId) {
        const { rows: existing } = await pool.query(
            `SELECT r.*
             FROM partner_rewards r
             JOIN attribution_events e ON e.id = r.attribution_id
             WHERE r.partner_id = $1
               AND r.event_type = $2
               AND e.entity_id = $3
               AND r.status != 'rejected'
             LIMIT 1`,
            [lock.partner_id, eventType, String(entityId)],
        );
        if (existing[0]) {
            return { created: false, reason: 'already_credited', reward: existing[0] };
        }
    }

    const event = await recordEvent({
        partnerId: lock.partner_id,
        phone: lock.phone || normalizePhone(phone),
        visitorKey: visitorKey || lock.visitor_key,
        eventType,
        entityId,
        metadata: { reward_candidate: true },
    });

    if (!autoCreate) {
        return { created: false, reason: 'auto_create_off', event, partner_id: lock.partner_id };
    }

    const { rows } = await pool.query(
        `INSERT INTO partner_rewards (partner_id, event_type, amount_ngn, status, attribution_id, notes)
         VALUES ($1, $2, $3, 'pending', $4, $5)
         RETURNING *`,
        [lock.partner_id, eventType, amount, event.id, notes],
    );

    return {
        created: true,
        reward: rows[0],
        event,
        partner_id: lock.partner_id,
        partner_code: lock.partner_code,
    };
}

module.exports = {
    LOCK_DAYS,
    REWARD_AMOUNTS,
    normalizePhone,
    normalizeCode,
    slugFromName,
    allocatePartnerCode,
    findPartnerByCode,
    findPartnerByCodeAnyStatus,
    renamePartnerCode,
    getActiveLock,
    bindAttribution,
    recordEvent,
    creditPartnerReward,
};
