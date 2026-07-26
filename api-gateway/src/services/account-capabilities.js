/**
 * Unified account capabilities — buyer identity + partner + agency workspaces.
 *
 * Non-destructive: keeps partners / agencies password auth; links by email/phone
 * so one NextAuth session can mint partner/agency opaque tokens.
 */

const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const { pool } = require('../config/database');
const { normalizePhone } = require('./partner-attribution');
const partnerAuth = require('./partner-auth');
const agencyAuth = require('./agency-auth');

function splitName(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    return {
        firstName: parts[0] || 'Partner',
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
 * Attach an active partner row to a user when email or phone matches and
 * the partner is not already linked to someone else.
 */
async function linkPartnerByContact(userId, email, phone) {
    const emailLower = email ? String(email).toLowerCase().trim() : null;
    const phoneNorm = phone ? normalizePhone(phone) : null;
    if (!emailLower && !phoneNorm) return null;

    // Already linked?
    const { rows: existing } = await pool.query(
        `SELECT id, code, name, email, phone, tier, status
         FROM partners
         WHERE user_id = $1 AND status = 'active'
         LIMIT 1`,
        [userId],
    );
    if (existing[0]) return existing[0];

    const params = [];
    const clauses = ["status = 'active'", 'user_id IS NULL'];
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
         FROM partners
         WHERE ${clauses.join(' AND ')}
         ORDER BY updated_at DESC NULLS LAST
         LIMIT 1`,
        params,
    );
    const partner = rows[0];
    if (!partner) return null;

    await pool.query(
        `UPDATE partners SET user_id = $1, updated_at = NOW() WHERE id = $2 AND user_id IS NULL`,
        [userId, partner.id],
    );
    return partner;
}

/**
 * Ensure agency_members rows for agencies whose login email matches the user.
 * Role = owner (agency row historically IS the login account).
 */
async function linkAgenciesByEmail(userId, email) {
    const emailLower = email ? String(email).toLowerCase().trim() : null;
    if (!emailLower) return [];

    const { rows: agencies } = await pool.query(
        `SELECT id, name, username, email, status, commission_rate
         FROM agencies
         WHERE LOWER(email) = $1 AND status = 'active'`,
        [emailLower],
    );

    for (const a of agencies) {
        await pool.query(
            `INSERT INTO agency_members (user_id, agency_id, role, status)
             VALUES ($1, $2, 'owner', 'active')
             ON CONFLICT (user_id, agency_id) DO UPDATE
               SET status = 'active', updated_at = NOW()`,
            [userId, a.id],
        );
        await pool.query(
            `UPDATE agencies SET owner_user_id = COALESCE(owner_user_id, $1), updated_at = NOW()
             WHERE id = $2`,
            [userId, a.id],
        );
    }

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

async function getLinkedPartner(userId) {
    const { rows } = await pool.query(
        `SELECT id, code, name, email, phone, tier, status
         FROM partners
         WHERE user_id = $1 AND status = 'active'
         LIMIT 1`,
        [userId],
    );
    return rows[0] || null;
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

/**
 * Auto-link by contact, then return capability snapshot for session.
 */
async function resolveCapabilities(user) {
    if (!user?.id) {
        return { buyer: true, partner: null, agencies: [] };
    }

    let partner = null;
    try {
        partner = await linkPartnerByContact(user.id, user.email, user.phone);
        if (!partner) partner = await getLinkedPartner(user.id);
    } catch (err) {
        // Column may not exist yet during rolling deploy — degrade gracefully
        if (!/user_id|agency_members/i.test(err.message)) {
            console.error('[account-capabilities] partner link', err.message);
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

    return {
        buyer: true,
        partner: partner
            ? {
                  id: partner.id,
                  code: partner.code,
                  name: partner.name,
                  email: partner.email,
                  phone: partner.phone || null,
                  tier: partner.tier,
              }
            : null,
        agencies,
    };
}

/**
 * Create or find a buyer user for a partner row (first unified sign-in).
 * Copies password_hash so the same password works at /login.
 */
async function ensureUserFromPartner(partner) {
    const email = partner.email ? String(partner.email).toLowerCase().trim() : null;
    if (!email) {
        throw new Error('Partner has no email — cannot create unified account');
    }

    const { rows: existing } = await pool.query(
        `SELECT id, first_name, last_name, email, role, kyc_status, phone, password_hash
         FROM users WHERE email = $1 LIMIT 1`,
        [email],
    );

    let user;
    if (existing[0]) {
        user = existing[0];
        // If user has no password yet, adopt partner password so login unifies
        if (!user.password_hash && partner.password_hash) {
            await pool.query(
                `UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2`,
                [partner.password_hash, user.id],
            );
        }
        if (!user.phone && partner.phone) {
            await pool.query(
                `UPDATE users SET phone = $1, updated_at = NOW() WHERE id = $2`,
                [partner.phone, user.id],
            );
            user.phone = partner.phone;
        }
    } else {
        const { firstName, lastName } = splitName(partner.name);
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
                partner.phone || null,
                partner.password_hash || null,
            ],
        );
        user = rows[0];
    }

    if (!partner.user_id || partner.user_id !== user.id) {
        await pool.query(
            `UPDATE partners SET user_id = $1, updated_at = NOW()
             WHERE id = $2 AND (user_id IS NULL OR user_id = $1)`,
            [user.id, partner.id],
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
 * Unified credential check: users → partners → agencies (same email+password).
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

    // 2) Partner portal password (create/link buyer account)
    const { rows: partners } = await pool.query(
        `SELECT * FROM partners WHERE LOWER(email) = $1 AND status = 'active' LIMIT 1`,
        [emailLower],
    );
    if (partners[0]?.password_hash) {
        const ok = await bcrypt.compare(String(password), partners[0].password_hash);
        if (ok) {
            const userRow = await ensureUserFromPartner(partners[0]);
            const capabilities = await resolveCapabilities(userRow);
            return { user: publicUser(userRow), capabilities, source: 'partner' };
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

async function mintPartnerSession(userId, userAgent) {
    const partner = await getLinkedPartner(userId);
    if (!partner) {
        // Try one more auto-link via user email/phone
        const { rows } = await pool.query(
            `SELECT id, email, phone FROM users WHERE id = $1`,
            [userId],
        );
        if (rows[0]) {
            await linkPartnerByContact(userId, rows[0].email, rows[0].phone);
        }
    }
    const linked = (await getLinkedPartner(userId)) || partner;
    if (!linked) return null;
    const session = await partnerAuth.createSession(linked.id, userAgent);
    return {
        token: session.token,
        expires_at: session.expiresAt,
        partner: {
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

/** After admin approves a partner — link matching customer user if present. */
async function linkPartnerOnApprove(partnerId) {
    const { rows } = await pool.query(`SELECT * FROM partners WHERE id = $1`, [partnerId]);
    const partner = rows[0];
    if (!partner || partner.status !== 'active') return null;
    if (partner.user_id) return partner.user_id;

    const emailLower = partner.email ? String(partner.email).toLowerCase().trim() : null;
    if (!emailLower) return null;

    const { rows: users } = await pool.query(
        `SELECT id FROM users WHERE email = $1 LIMIT 1`,
        [emailLower],
    );
    if (!users[0]) return null;

    await pool.query(
        `UPDATE partners SET user_id = $1, updated_at = NOW() WHERE id = $2 AND user_id IS NULL`,
        [users[0].id, partnerId],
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
    ensureUserFromPartner,
    ensureUserFromAgency,
    linkPartnerByContact,
    linkAgenciesByEmail,
    linkPartnerOnApprove,
    linkAgencyOnActivate,
    mintPartnerSession,
    mintAgencySession,
    getLinkedPartner,
    getAgencyMemberships,
    publicUser,
};
