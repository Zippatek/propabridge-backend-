/**
 * First-touch affiliate attribution (90-day lock by phone or visitor cookie).
 * Separate from agency Demand Desk fulfillment — no double-pay confusion.
 */

const { pool } = require('../config/database');
const { formatNigerianPhone } = require('./twilio');

const LOCK_DAYS = Number(process.env.AFFILIATE_ATTRIBUTION_LOCK_DAYS || 90);

const REWARD_AMOUNTS = {
    inspection: Number(process.env.AFFILIATE_REWARD_INSPECTION_NGN || 5000),
    close: Number(process.env.AFFILIATE_REWARD_CLOSE_NGN || 50000),
    listing_live: Number(process.env.AFFILIATE_REWARD_LISTING_LIVE_NGN || 10000),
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
 * Friendly affiliate slug: lowercase alphanumeric + hyphen, 3–24 chars.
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
    const parts = String(name || 'affiliate')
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
        base = (`${base}affiliate`).replace(/-+/g, '-').slice(0, 24);
    }
    return base;
}

/**
 * Prefer custom code, else name slug; uniqueness via mohammed, mohammed2, …
 */
async function allocateAffiliateCode(name, preferred) {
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
        const existing = await findAffiliateByCodeAnyStatus(candidate);
        if (!existing) return candidate;
    }
    // Extremely unlikely fallback
    return normalizeCode(`p${Date.now().toString(36)}`) || `p${Date.now().toString(36).slice(-8)}`;
}

async function findAffiliateByCodeAnyStatus(code) {
    const c = normalizeCode(code);
    if (!c) return null;
    const { rows } = await pool.query(
        `SELECT id, code, name, phone, email, tier, status, previous_codes
         FROM affiliates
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

async function findAffiliateByCode(code) {
    const c = normalizeCode(code);
    if (!c) return null;
    const { rows } = await pool.query(
        `SELECT id, code, name, phone, email, tier, status, previous_codes
         FROM affiliates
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
 * Rename affiliate code, keeping the old slug resolvable via previous_codes.
 */
async function renameAffiliateCode(affiliateId, nextCode) {
    const c = normalizeCode(nextCode);
    if (!c) return { ok: false, reason: 'invalid_code' };

    const { rows: currentRows } = await pool.query(
        `SELECT id, code, previous_codes FROM affiliates WHERE id = $1 LIMIT 1`,
        [affiliateId],
    );
    const current = currentRows[0];
    if (!current) return { ok: false, reason: 'not_found' };
    if (normalizeCode(current.code) === c) {
        return { ok: true, code: current.code, unchanged: true };
    }

    const clash = await findAffiliateByCodeAnyStatus(c);
    if (clash && clash.id !== affiliateId) {
        return { ok: false, reason: 'code_taken' };
    }

    const prev = Array.isArray(current.previous_codes) ? current.previous_codes : [];
    const merged = [...new Set([...prev, current.code].map((x) => String(x).toLowerCase()).filter(Boolean))]
        .filter((x) => x !== c)
        .slice(0, 20);

    const { rows } = await pool.query(
        `UPDATE affiliates
         SET code = $1,
             previous_codes = $2::text[],
             updated_at = NOW()
         WHERE id = $3
         RETURNING id, code, name, phone, email, tier, status, notes, previous_codes, created_at, updated_at`,
        [c, merged, affiliateId],
    );
    return { ok: true, affiliate: rows[0] };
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
        `SELECT l.*, p.code AS affiliate_code, p.name AS affiliate_name
         FROM attribution_locks l
         JOIN affiliates p ON p.id = l.affiliate_id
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
 * Bind visitor/phone to affiliate if no prior lock. Returns { bound, lock, affiliate }.
 */
async function bindAttribution({ affiliateCode, phone, visitorKey, eventType = 'click', entityId = null, metadata = {} } = {}) {
    const affiliate = await findAffiliateByCode(affiliateCode);
    if (!affiliate) {
        return { bound: false, reason: 'affiliate_not_found' };
    }

    const phoneNorm = normalizePhone(phone);
    const existing = await getActiveLock({ phone: phoneNorm, visitorKey });
    if (existing) {
        // Still record event under locked affiliate (not rebinding)
        const event = await recordEvent({
            affiliateId: existing.affiliate_id,
            phone: phoneNorm,
            visitorKey,
            eventType,
            entityId,
            metadata: { ...metadata, locked_to: existing.affiliate_code, attempted_code: affiliate.code },
        });
        return {
            bound: false,
            reason: 'already_locked',
            lock: existing,
            affiliate: { id: existing.affiliate_id, code: existing.affiliate_code, name: existing.affiliate_name },
            event,
        };
    }

    const expiresAt = new Date(Date.now() + LOCK_DAYS * 24 * 60 * 60 * 1000);
    const inserts = [];

    if (phoneNorm) {
        inserts.push(
            pool.query(
                `INSERT INTO attribution_locks (affiliate_id, lock_key, lock_type, phone, visitor_key, expires_at)
                 VALUES ($1, $2, 'phone', $3, $4, $5)
                 ON CONFLICT (lock_key) DO NOTHING
                 RETURNING *`,
                [affiliate.id, `phone:${phoneNorm}`, phoneNorm, visitorKey || null, expiresAt],
            ),
        );
    }
    if (visitorKey) {
        inserts.push(
            pool.query(
                `INSERT INTO attribution_locks (affiliate_id, lock_key, lock_type, phone, visitor_key, expires_at)
                 VALUES ($1, $2, 'visitor', $3, $4, $5)
                 ON CONFLICT (lock_key) DO NOTHING
                 RETURNING *`,
                [affiliate.id, `visitor:${String(visitorKey).trim()}`, phoneNorm, String(visitorKey).trim(), expiresAt],
            ),
        );
    }

    if (!inserts.length) {
        return { bound: false, reason: 'no_lock_key', affiliate };
    }

    const results = await Promise.all(inserts);
    const lock = results.map((r) => r.rows[0]).find(Boolean) || null;

    // Race: another request may have locked first
    const after = await getActiveLock({ phone: phoneNorm, visitorKey });
    const effectiveAffiliateId = after?.affiliate_id || affiliate.id;

    const event = await recordEvent({
        affiliateId: effectiveAffiliateId,
        phone: phoneNorm,
        visitorKey,
        eventType,
        entityId,
        metadata: { ...metadata, first_touch: !existing, code: affiliate.code },
    });

    return {
        bound: Boolean(lock) || Boolean(after),
        affiliate,
        lock: after || lock,
        event,
    };
}

async function recordEvent({ affiliateId, phone, visitorKey, eventType, entityId = null, metadata = {} }) {
    const phoneNorm = normalizePhone(phone);
    const { rows } = await pool.query(
        `INSERT INTO attribution_events (affiliate_id, visitor_key, phone, event_type, entity_id, metadata)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         RETURNING *`,
        [
            affiliateId,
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
 * Idempotent per (affiliate, event_type, entity_id) when entity_id provided.
 */
async function creditAffiliateReward({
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
        return { created: false, reason: 'zero_amount', affiliate_id: lock.affiliate_id };
    }

    if (entityId) {
        const { rows: existing } = await pool.query(
            `SELECT r.*
             FROM affiliate_rewards r
             JOIN attribution_events e ON e.id = r.attribution_id
             WHERE r.affiliate_id = $1
               AND r.event_type = $2
               AND e.entity_id = $3
               AND r.status != 'rejected'
             LIMIT 1`,
            [lock.affiliate_id, eventType, String(entityId)],
        );
        if (existing[0]) {
            return { created: false, reason: 'already_credited', reward: existing[0] };
        }
    }

    const event = await recordEvent({
        affiliateId: lock.affiliate_id,
        phone: lock.phone || normalizePhone(phone),
        visitorKey: visitorKey || lock.visitor_key,
        eventType,
        entityId,
        metadata: { reward_candidate: true },
    });

    if (!autoCreate) {
        return { created: false, reason: 'auto_create_off', event, affiliate_id: lock.affiliate_id };
    }

    const { rows } = await pool.query(
        `INSERT INTO affiliate_rewards (affiliate_id, event_type, amount_ngn, status, attribution_id, notes)
         VALUES ($1, $2, $3, 'pending', $4, $5)
         RETURNING *`,
        [lock.affiliate_id, eventType, amount, event.id, notes],
    );

    return {
        created: true,
        reward: rows[0],
        event,
        affiliate_id: lock.affiliate_id,
        affiliate_code: lock.affiliate_code,
    };
}

module.exports = {
    LOCK_DAYS,
    REWARD_AMOUNTS,
    normalizePhone,
    normalizeCode,
    slugFromName,
    allocateAffiliateCode,
    findAffiliateByCode,
    findAffiliateByCodeAnyStatus,
    renameAffiliateCode,
    getActiveLock,
    bindAttribution,
    recordEvent,
    creditAffiliateReward,
};
