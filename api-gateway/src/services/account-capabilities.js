/**
 * Unified account capabilities — buyer identity + affiliate + agency workspaces.
 *
 * Non-destructive: keeps affiliates / agencies password auth; links by email/phone
 * so one NextAuth session can mint affiliate/agency opaque tokens.
 */

const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const { pool } = require('../config/database');
const { normalizePhone } = require('./affiliate-attribution');
const affiliateAuth = require('./affiliate-auth');
const agencyAuth = require('./agency-auth');

function splitName(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    return {
        firstName: parts[0] || 'Affiliate',
        lastName: parts.slice(1).join(' ') || '',
    };
}

function publicUser(row) {
    return {
        id: row.id,
        name: `${row.first_name || ''} ${row.last_name || ''}`.trim() || 'User',
        email: row.email,
        role: row.role || 'buyer',
        kyc_status: row.kyc_status || 'pending',
        phone: row.phone || null,
    };
}

/**
 * Attach a affiliate row (pending | invited | active) to a user when email or
 * phone matches and the affiliate is not already linked to someone else.
 * Idempotent — safe on every login / capabilities refresh (legacy backfill).
 */
async function linkAffiliateByContact(userId, email, phone) {
    const emailLower = email ? String(email).toLowerCase().trim() : null;
    const phoneNorm = phone ? normalizePhone(phone) : null;
    if (!emailLower && !phoneNorm) return null;

    // Already linked (any non-terminal status)?
    const { rows: existing } = await pool.query(
        `SELECT id, code, name, email, phone, tier, status
         FROM affiliates
         WHERE user_id = $1
           AND status IN ('pending', 'invited', 'active')
         ORDER BY
           CASE status WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
           updated_at DESC NULLS LAST
         LIMIT 1`,
        [userId],
    );
    if (existing[0]) return existing[0];

    const params = [];
    const clauses = [
        `status IN ('pending', 'invited', 'active')`,
        'user_id IS NULL',
    ];
    if (emailLower) {
        params.push(emailLower);
        clauses.push(`LOWER(email) = $${params.length}`);
    }
    if (phoneNorm) {
        params.push(phoneNorm);
        params.push(String(phone).trim());
        clauses.push(`(phone = $${params.length - 1} OR phone = $${params.length})`);
    }

    const { rows } = await pool.query(
        `SELECT id, code, name, email, phone, tier, status
         FROM affiliates
         WHERE ${clauses.join(' AND ')}
         ORDER BY
           CASE status WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
           updated_at DESC NULLS LAST
         LIMIT 1`,
        params,
    );
    const affiliate = rows[0];
    if (!affiliate) return null;

    await pool.query(
        `UPDATE affiliates SET user_id = $1, updated_at = NOW() WHERE id = $2 AND user_id IS NULL`,
        [userId, affiliate.id],
    );
    return { ...affiliate, user_id: userId };
}

/**
 * Derive a free agency username from the company name (accept-invite style).
 * Used when unified login activates a legacy invited agency that never set one.
 */
async function ensureAgencyUsername(agencyId, name, existingUsername) {
    if (existingUsername && /^[a-z0-9][a-z0-9-_]{2,29}$/.test(String(existingUsername).toLowerCase())) {
        return String(existingUsername).toLowerCase();
    }
    let base = String(name || 'agency')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 24);
    if (base.length < 3) base = `ag-${base || 'ency'}`.slice(0, 24);

    for (let i = 0; i < 20; i += 1) {
        const candidate = i === 0 ? base : `${base.slice(0, 22)}${i + 1}`.slice(0, 30);
        const { rows } = await pool.query(
            `SELECT 1 FROM agencies
             WHERE LOWER(username) = LOWER($1) AND id <> $2
             LIMIT 1`,
            [candidate, agencyId],
        );
        if (!rows[0]) return candidate;
    }
    return `ag-${String(agencyId).replace(/-/g, '').slice(0, 12)}`;
}

/**
 * Ensure agency_members rows for agencies whose login email matches the user.
 * Role = owner (agency row historically IS the login account).
 *
 * Also activates legacy `invited` agencies on email match — unified Sign in
 * already proves inbox ownership, so accept-invite must not block the switcher.
 */
async function linkAgenciesByEmail(userId, email) {
    const emailLower = email ? String(email).toLowerCase().trim() : null;
    if (!emailLower) return [];

    const { rows: agencies } = await pool.query(
        `SELECT id, name, username, email, status, commission_rate
         FROM agencies
         WHERE LOWER(email) = $1 AND status IN ('active', 'invited')`,
        [emailLower],
    );

    for (const a of agencies) {
        if (a.status === 'invited') {
            const username = await ensureAgencyUsername(a.id, a.name, a.username);
            await pool.query(
                `UPDATE agencies
                 SET status = 'active',
                     username = COALESCE(username, $1),
                     owner_user_id = COALESCE(owner_user_id, $2),
                     invite_token = NULL,
                     invite_expires_at = NULL,
                     updated_at = NOW()
                 WHERE id = $3 AND status = 'invited'`,
                [username, userId, a.id],
            );
        } else {
            await pool.query(
                `UPDATE agencies SET owner_user_id = COALESCE(owner_user_id, $1), updated_at = NOW()
                 WHERE id = $2`,
                [userId, a.id],
            );
        }

        await pool.query(
            `INSERT INTO agency_members (user_id, agency_id, role, status)
             VALUES ($1, $2, 'owner', 'active')
             ON CONFLICT (user_id, agency_id) DO UPDATE
               SET status = 'active', updated_at = NOW()`,
            [userId, a.id],
        );
    }

    // Also reclaim active agencies already owned by this user (email drift)
    await pool.query(
        `INSERT INTO agency_members (user_id, agency_id, role, status)
         SELECT $1, a.id, 'owner', 'active'
         FROM agencies a
         WHERE a.owner_user_id = $1 AND a.status = 'active'
         ON CONFLICT (user_id, agency_id) DO UPDATE
           SET status = 'active', updated_at = NOW()`,
        [userId],
    ).catch(() => {});

    const { rows: members } = await pool.query(
        `SELECT m.agency_id AS id, m.role, a.name, a.username, a.email, a.status,
                a.commission_rate
         FROM agency_members m
         JOIN agencies a ON a.id = m.agency_id
         WHERE m.user_id = $1 AND m.status = 'active' AND a.status = 'active'
         ORDER BY a.name ASC`,
        [userId],
    );
    return members.map((m) => ({
        id: m.id,
        name: m.name,
        username: m.username || null,
        email: m.email,
        role: m.role,
        commission_rate: m.commission_rate != null ? Number(m.commission_rate) : null,
    }));
}

async function getLinkedAffiliate(userId) {
    const { rows } = await pool.query(
        `SELECT id, code, name, email, phone, tier, status
         FROM affiliates
         WHERE user_id = $1 AND status = 'active'
         LIMIT 1`,
        [userId],
    );
    return rows[0] || null;
}

/** Any affiliate row on this user (for stage UI — includes pending). */
async function getAffiliateRowForUser(userId) {
    const { rows } = await pool.query(
        `SELECT id, code, name, email, phone, tier, status, created_at
         FROM affiliates
         WHERE user_id = $1
           AND status IN ('pending', 'invited', 'active', 'paused')
         ORDER BY
           CASE status WHEN 'active' THEN 0 WHEN 'pending' THEN 1 WHEN 'invited' THEN 2 ELSE 3 END,
           updated_at DESC NULLS LAST
         LIMIT 1`,
        [userId],
    );
    return rows[0] || null;
}

async function getAgencyUpgradeRequest(userId) {
    try {
        const { rows } = await pool.query(
            `SELECT id, status, company_name, phone, notes, created_at, reviewed_at
             FROM account_upgrade_requests
             WHERE user_id = $1 AND stage = 'agency'
             ORDER BY
               CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
               created_at DESC
             LIMIT 1`,
            [userId],
        );
        return rows[0] || null;
    } catch (err) {
        if (/account_upgrade_requests/i.test(err.message)) return null;
        throw err;
    }
}

async function getAgencyMemberships(userId) {
    const { rows } = await pool.query(
        `SELECT m.agency_id AS id, m.role, a.name, a.username, a.email, a.status,
                a.commission_rate
         FROM agency_members m
         JOIN agencies a ON a.id = m.agency_id
         WHERE m.user_id = $1 AND m.status = 'active' AND a.status = 'active'
         ORDER BY a.name ASC`,
        [userId],
    );
    return rows.map((m) => ({
        id: m.id,
        name: m.name,
        username: m.username || null,
        email: m.email,
        role: m.role,
        commission_rate: m.commission_rate != null ? Number(m.commission_rate) : null,
    }));
}

function affiliatePublic(row) {
    if (!row) return null;
    return {
        id: row.id,
        code: row.code,
        name: row.name,
        email: row.email,
        phone: row.phone || null,
        tier: row.tier,
        status: row.status,
    };
}

/**
 * Auto-link legacy affiliate/agency rows by email/phone, then return capability
 * snapshot including staged upgrade status for Account UI.
 */
async function resolveCapabilities(user) {
    if (!user?.id) {
        return {
            buyer: true,
            affiliate: null,
            agencies: [],
            stages: {
                home: { status: 'active' },
                affiliate: { status: 'not_applied' },
                agency: { status: 'not_applied' },
            },
        };
    }

    let affiliateRow = null;
    let activeAffiliate = null;
    try {
        // Idempotent legacy backfill: attach affiliates.user_id when email/phone match
        affiliateRow = await linkAffiliateByContact(user.id, user.email, user.phone);
        if (!affiliateRow) affiliateRow = await getAffiliateRowForUser(user.id);
        activeAffiliate = affiliateRow?.status === 'active' ? affiliateRow : await getLinkedAffiliate(user.id);
    } catch (err) {
        if (!/user_id|agency_members/i.test(err.message)) {
            console.error('[account-capabilities] affiliate link', err.message);
        }
    }

    let agencies = [];
    try {
        agencies = await linkAgenciesByEmail(user.id, user.email);
        if (!agencies.length) agencies = await getAgencyMemberships(user.id);
    } catch (err) {
        if (!/agency_members|owner_user_id/i.test(err.message)) {
            console.error('[account-capabilities] agency link', err.message);
        }
    }

    let agencyRequest = null;
    try {
        agencyRequest = await getAgencyUpgradeRequest(user.id);
    } catch (err) {
        console.error('[account-capabilities] agency request', err.message);
    }

    let affiliateStage = 'not_applied';
    if (activeAffiliate || affiliateRow?.status === 'active') affiliateStage = 'active';
    else if (affiliateRow && ['pending', 'invited'].includes(affiliateRow.status)) affiliateStage = 'pending';

    let agencyStage = 'not_applied';
    if (agencies.length > 0) agencyStage = 'active';
    else if (agencyRequest?.status === 'pending') agencyStage = 'pending';
    else if (agencyRequest?.status === 'approved') agencyStage = 'pending'; // invite sent, await accept

    return {
        buyer: true,
        affiliate: activeAffiliate ? affiliatePublic(activeAffiliate) : null,
        agencies,
        stages: {
            home: { status: 'active' },
            affiliate: {
                status: affiliateStage,
                affiliate: affiliatePublic(affiliateRow || activeAffiliate),
            },
            agency: {
                status: agencyStage,
                request: agencyRequest
                    ? {
                          id: agencyRequest.id,
                          status: agencyRequest.status,
                          company_name: agencyRequest.company_name,
                          created_at: agencyRequest.created_at,
                      }
                    : null,
            },
        },
    };
}

/**
 * Create or find a buyer user for a affiliate row (first unified sign-in).
 * Copies password_hash so the same password works at /login.
 */
async function ensureUserFromAffiliate(affiliate) {
    const email = affiliate.email ? String(affiliate.email).toLowerCase().trim() : null;
    if (!email) {
        throw new Error('Affiliate has no email — cannot create unified account');
    }

    const { rows: existing } = await pool.query(
        `SELECT id, first_name, last_name, email, role, kyc_status, phone, password_hash
         FROM users WHERE email = $1 LIMIT 1`,
        [email],
    );

    let user;
    if (existing[0]) {
        user = existing[0];
        // If user has no password yet, adopt affiliate password so login unifies
        if (!user.password_hash && affiliate.password_hash) {
            await pool.query(
                `UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2`,
                [affiliate.password_hash, user.id],
            );
        }
        if (!user.phone && affiliate.phone) {
            await pool.query(
                `UPDATE users SET phone = $1, updated_at = NOW() WHERE id = $2`,
                [affiliate.phone, user.id],
            );
            user.phone = affiliate.phone;
        }
    } else {
        const { firstName, lastName } = splitName(affiliate.name);
        const userId = uuidv4();
        const { rows } = await pool.query(
            `INSERT INTO users (
                id, firebase_uid, first_name, last_name, email, phone,
                password_hash, role, kyc_status, created_at, updated_at
             ) VALUES ($1, $1, $2, $3, $4, $5, $6, 'buyer', 'pending', NOW(), NOW())
             RETURNING id, first_name, last_name, email, role, kyc_status, phone`,
            [
                userId,
                firstName,
                lastName,
                email,
                affiliate.phone || null,
                affiliate.password_hash || null,
            ],
        );
        user = rows[0];
    }

    if (!affiliate.user_id || affiliate.user_id !== user.id) {
        await pool.query(
            `UPDATE affiliates SET user_id = $1, updated_at = NOW()
             WHERE id = $2 AND (user_id IS NULL OR user_id = $1)`,
            [user.id, affiliate.id],
        );
    }

    return user;
}

/**
 * Create or find a buyer user for an agency login email.
 */
async function ensureUserFromAgency(agency) {
    const email = agency.email ? String(agency.email).toLowerCase().trim() : null;
    if (!email) {
        throw new Error('Agency has no email — cannot create unified account');
    }

    const { rows: existing } = await pool.query(
        `SELECT id, first_name, last_name, email, role, kyc_status, phone, password_hash
         FROM users WHERE email = $1 LIMIT 1`,
        [email],
    );

    let user;
    if (existing[0]) {
        user = existing[0];
        if (!user.password_hash && agency.password_hash) {
            await pool.query(
                `UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2`,
                [agency.password_hash, user.id],
            );
        }
    } else {
        const { firstName, lastName } = splitName(agency.name);
        const userId = uuidv4();
        const { rows } = await pool.query(
            `INSERT INTO users (
                id, firebase_uid, first_name, last_name, email, phone,
                password_hash, role, kyc_status, created_at, updated_at
             ) VALUES ($1, $1, $2, $3, $4, $5, $6, 'buyer', 'pending', NOW(), NOW())
             RETURNING id, first_name, last_name, email, role, kyc_status, phone`,
            [
                userId,
                firstName,
                lastName,
                email,
                agency.phone || null,
                agency.password_hash || null,
            ],
        );
        user = rows[0];
    }

    await pool.query(
        `INSERT INTO agency_members (user_id, agency_id, role, status)
         VALUES ($1, $2, 'owner', 'active')
         ON CONFLICT (user_id, agency_id) DO UPDATE
           SET status = 'active', updated_at = NOW()`,
        [user.id, agency.id],
    );
    await pool.query(
        `UPDATE agencies SET owner_user_id = COALESCE(owner_user_id, $1), updated_at = NOW()
         WHERE id = $2`,
        [user.id, agency.id],
    );

    return user;
}

/**
 * Unified credential check: users → affiliates → agencies (same email+password).
 */
async function authenticateUnified(email, password) {
    const emailLower = String(email || '').toLowerCase().trim();
    if (!emailLower || !password) return null;

    // 1) Customer user
    const { rows: users } = await pool.query(
        `SELECT id, first_name, last_name, email, password_hash, role, kyc_status, phone
         FROM users WHERE email = $1 LIMIT 1`,
        [emailLower],
    );
    if (users[0]?.password_hash) {
        const ok = await bcrypt.compare(String(password), users[0].password_hash);
        if (ok) {
            const capabilities = await resolveCapabilities(users[0]);
            return { user: publicUser(users[0]), capabilities, source: 'user' };
        }
    }

    // 2) Affiliate portal password (create/link buyer account)
    const { rows: affiliates } = await pool.query(
        `SELECT * FROM affiliates WHERE LOWER(email) = $1 AND status = 'active' LIMIT 1`,
        [emailLower],
    );
    if (affiliates[0]?.password_hash) {
        const ok = await bcrypt.compare(String(password), affiliates[0].password_hash);
        if (ok) {
            const userRow = await ensureUserFromAffiliate(affiliates[0]);
            const capabilities = await resolveCapabilities(userRow);
            return { user: publicUser(userRow), capabilities, source: 'affiliate' };
        }
    }

    // 3) Agency portal password (create/link buyer + membership)
    const { rows: agencies } = await pool.query(
        `SELECT * FROM agencies WHERE LOWER(email) = $1 AND status = 'active' LIMIT 1`,
        [emailLower],
    );
    if (agencies[0]?.password_hash) {
        const ok = await bcrypt.compare(String(password), agencies[0].password_hash);
        if (ok) {
            const userRow = await ensureUserFromAgency(agencies[0]);
            const capabilities = await resolveCapabilities(userRow);
            return { user: publicUser(userRow), capabilities, source: 'agency' };
        }
    }

    return null;
}

async function mintAffiliateSession(userId, userAgent) {
    const affiliate = await getLinkedAffiliate(userId);
    if (!affiliate) {
        // Try one more auto-link via user email/phone
        const { rows } = await pool.query(
            `SELECT id, email, phone FROM users WHERE id = $1`,
            [userId],
        );
        if (rows[0]) {
            await linkAffiliateByContact(userId, rows[0].email, rows[0].phone);
        }
    }
    const linked = (await getLinkedAffiliate(userId)) || affiliate;
    if (!linked) return null;
    const session = await affiliateAuth.createSession(linked.id, userAgent);
    return {
        token: session.token,
        expires_at: session.expiresAt,
        affiliate: {
            id: linked.id,
            code: linked.code,
            name: linked.name,
            email: linked.email,
            tier: linked.tier,
        },
    };
}

async function mintAgencySession(userId, agencyId, userAgent) {
    const { rows } = await pool.query(
        `SELECT m.agency_id, a.id, a.name, a.username, a.email, a.commission_rate, a.status
         FROM agency_members m
         JOIN agencies a ON a.id = m.agency_id
         WHERE m.user_id = $1 AND m.agency_id = $2
           AND m.status = 'active' AND a.status = 'active'
         LIMIT 1`,
        [userId, agencyId],
    );
    if (!rows[0]) return null;
    const a = rows[0];
    const { token } = await agencyAuth.createSession(a.id, userAgent);
    return {
        token,
        agency: {
            id: a.id,
            name: a.name,
            username: a.username || null,
            email: a.email,
            commission_rate: a.commission_rate != null ? Number(a.commission_rate) : null,
        },
    };
}

/**
 * Authenticated Affiliate upgrade apply — same email as buyer account, status=pending.
 * Idempotent if already pending/active on this user.
 */
async function applyAffiliateUpgrade(user, body = {}) {
    const email = user.email ? String(user.email).toLowerCase().trim() : null;
    if (!email) throw Object.assign(new Error('Account email required'), { status: 400 });

    const existing = await getAffiliateRowForUser(user.id);
    if (existing?.status === 'active') {
        return { already: true, affiliate: affiliatePublic(existing), stage: 'active' };
    }
    if (existing && ['pending', 'invited'].includes(existing.status)) {
        return { already: true, affiliate: affiliatePublic(existing), stage: 'pending' };
    }

    // Also block duplicate pending by email (legacy unlinked apply)
    const { rows: byEmail } = await pool.query(
        `SELECT id, code, name, email, phone, tier, status, user_id
         FROM affiliates
         WHERE LOWER(email) = $1 AND status IN ('pending', 'invited', 'active')
         LIMIT 1`,
        [email],
    );
    if (byEmail[0]) {
        if (byEmail[0].user_id && byEmail[0].user_id !== user.id) {
            throw Object.assign(
                new Error('This email is already linked to another Affiliate application'),
                { status: 409 },
            );
        }
        await pool.query(
            `UPDATE affiliates SET user_id = $1, updated_at = NOW()
             WHERE id = $2 AND (user_id IS NULL OR user_id = $1)`,
            [user.id, byEmail[0].id],
        );
        const stage = byEmail[0].status === 'active' ? 'active' : 'pending';
        return { already: true, affiliate: affiliatePublic(byEmail[0]), stage };
    }

    const phoneRaw = body.phone || user.phone;
    if (!phoneRaw) throw Object.assign(new Error('phone is required'), { status: 400 });
    const plan = String(body.promotion_plan || '').trim();
    if (plan.length < 10) {
        throw Object.assign(
            new Error('Tell us how you will promote (at least a short note)'),
            { status: 400 },
        );
    }

    const { allocateAffiliateCode, normalizePhone: normPhone } = require('./affiliate-attribution');
    const phoneNorm = normPhone(phoneRaw) || String(phoneRaw).trim();
    const waNorm = normPhone(body.whatsapp) || phoneNorm;
    const name =
        String(body.name || '').trim() ||
        `${user.first_name || ''} ${user.last_name || ''}`.trim() ||
        email.split('@')[0];
    const affiliateCode = await allocateAffiliateCode(name, body.code);
    const notes = [
        'Account upgrade apply',
        `user_id: ${user.id}`,
        `WhatsApp: ${waNorm}`,
        `Promotion: ${plan}`,
    ].join('\n');

    const { rows } = await pool.query(
        `INSERT INTO affiliates (code, name, phone, email, password_hash, tier, status, notes, user_id)
         VALUES ($1, $2, $3, $4, NULL, 't1', 'pending', $5, $6)
         RETURNING id, code, name, phone, email, tier, status`,
        [affiliateCode, name, phoneNorm, email, notes, user.id],
    );
    return { already: false, affiliate: affiliatePublic(rows[0]), stage: 'pending' };
}

/**
 * Request Agency workspace stage — admin must approve + invite.
 */
async function requestAgencyUpgrade(user, body = {}) {
    const email = user.email ? String(emailSafe(user.email)) : null;
    if (!email) throw Object.assign(new Error('Account email required'), { status: 400 });

    const memberships = await getAgencyMemberships(user.id);
    if (memberships.length > 0) {
        return { already: true, stage: 'active', agencies: memberships };
    }

    const existing = await getAgencyUpgradeRequest(user.id);
    if (existing?.status === 'pending') {
        return {
            already: true,
            stage: 'pending',
            request: {
                id: existing.id,
                status: existing.status,
                company_name: existing.company_name,
            },
        };
    }

    const companyName = String(body.company_name || body.name || '').trim();
    if (companyName.length < 2) {
        throw Object.assign(new Error('company_name is required'), { status: 400 });
    }
    const phone = body.phone || user.phone || null;
    const notes = String(body.notes || body.message || '').trim() || null;

    const { rows } = await pool.query(
        `INSERT INTO account_upgrade_requests
            (user_id, stage, status, company_name, phone, email, notes)
         VALUES ($1, 'agency', 'pending', $2, $3, $4, $5)
         RETURNING id, status, company_name, phone, email, notes, created_at`,
        [user.id, companyName, phone, email, notes],
    );
    return {
        already: false,
        stage: 'pending',
        request: {
            id: rows[0].id,
            status: rows[0].status,
            company_name: rows[0].company_name,
            created_at: rows[0].created_at,
        },
    };
}

function emailSafe(email) {
    return String(email || '').toLowerCase().trim();
}

/** After admin approves a affiliate — link matching customer user if present. */
async function linkAffiliateOnApprove(affiliateId) {
    const { rows } = await pool.query(`SELECT * FROM affiliates WHERE id = $1`, [affiliateId]);
    const affiliate = rows[0];
    if (!affiliate || affiliate.status !== 'active') return null;
    if (affiliate.user_id) return affiliate.user_id;

    const emailLower = affiliate.email ? String(affiliate.email).toLowerCase().trim() : null;
    if (!emailLower) return null;

    const { rows: users } = await pool.query(
        `SELECT id FROM users WHERE email = $1 LIMIT 1`,
        [emailLower],
    );
    if (!users[0]) return null;

    await pool.query(
        `UPDATE affiliates SET user_id = $1, updated_at = NOW() WHERE id = $2 AND user_id IS NULL`,
        [users[0].id, affiliateId],
    );
    return users[0].id;
}

/** After agency invite accepted — ensure membership + optional user account. */
async function linkAgencyOnActivate(agencyId, passwordHash) {
    const { rows } = await pool.query(
        `SELECT id, name, email, phone, password_hash, status FROM agencies WHERE id = $1`,
        [agencyId],
    );
    const agency = rows[0];
    if (!agency?.email) return null;
    agency.password_hash = passwordHash || agency.password_hash;
    const user = await ensureUserFromAgency(agency);
    return user.id;
}

module.exports = {
    resolveCapabilities,
    authenticateUnified,
    ensureUserFromAffiliate,
    ensureUserFromAgency,
    linkAffiliateByContact,
    linkAgenciesByEmail,
    linkAffiliateOnApprove,
    linkAgencyOnActivate,
    mintAffiliateSession,
    mintAgencySession,
    getLinkedAffiliate,
    getAgencyMemberships,
    getAffiliateRowForUser,
    getAgencyUpgradeRequest,
    applyAffiliateUpgrade,
    requestAgencyUpgrade,
    publicUser,
};
