/**
 * Propabridge Partner Network (growth IN)
 *
 * Public: resolve code, bind attribution click/WA
 * Partner portal: login, overview, funnel, earnings
 * Admin: CRUD partners, approve/pay rewards, credit partner
 *
 * Feature flag: PARTNER_PORTAL_ENABLED (default ON when unset)
 */

const router = require('express').Router();
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const { pool } = require('../config/database');
const {
    createSession,
    revokeSession,
    verifyPartnerToken,
} = require('../services/partner-auth');
const {
    normalizeCode,
    normalizePhone,
    findPartnerByCode,
    allocatePartnerCode,
    renamePartnerCode,
    bindAttribution,
    getActiveLock,
    creditPartnerReward,
    REWARD_AMOUNTS,
    LOCK_DAYS,
} = require('../services/partner-attribution');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';
// Public marketing site only — never app.propabridge.com
const WEB_URL = (
    process.env.WEB_URL ||
    process.env.NEXT_PUBLIC_WEB_URL ||
    'https://propabridge.com'
).replace(/\/$/, '').replace(/^https?:\/\/app\.propabridge\.com$/i, 'https://propabridge.com');

function partnerPortalEnabled() {
    const v = process.env.PARTNER_PORTAL_ENABLED;
    if (v === 'false' || v === '0') return false;
    return true;
}

function requirePartnerPortal(req, res, next) {
    if (!partnerPortalEnabled()) {
        return res.status(503).json({ error: 'Partner Portal is temporarily disabled', flag: 'PARTNER_PORTAL_ENABLED' });
    }
    next();
}

const verifyAdmin = (req, res, next) => {
    if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
        return res.status(403).json({ error: 'Admin token required' });
    }
    next();
};

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { xForwardedForHeader: false, trustProxy: false },
});

function referralUrl(code) {
    return `${WEB_URL}/r/${String(code || '').toLowerCase()}`;
}

function tempPassword() {
    return `Pb${Math.random().toString(36).slice(2, 10)}!`;
}

// ── Public: resolve partner code (for /r/[code]) ───────────────────────────
router.get('/public/resolve/:code', requirePartnerPortal, async (req, res) => {
    try {
        const partner = await findPartnerByCode(req.params.code);
        if (!partner) return res.status(404).json({ error: 'Unknown partner code' });
        res.json({
            code: partner.code,
            name: partner.name,
            tier: partner.tier,
            referral_url: referralUrl(partner.code),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Public apply — creates partners row with status=pending (no portal login yet).
 * Anti-fraud: no instant CPA; admin must approve.
 */
router.post('/public/apply', requirePartnerPortal, loginLimiter, upload.single('credential_file'), async (req, res) => {
    try {
        let bodyData = req.body || {};
        if (req.body?.data && typeof req.body.data === 'string') {
            try {
                bodyData = JSON.parse(req.body.data);
            } catch {
                /* keep multipart fields */
            }
        }

        const {
            name,
            phone,
            whatsapp,
            email,
            promotion_plan,
            code,
            agency_name,
            years_experience,
            coverage_areas,
            specialization,
            license_number,
        } = bodyData;

        if (!name || String(name).trim().length < 2) {
            return res.status(400).json({ error: 'name is required' });
        }
        if (!phone) {
            return res.status(400).json({ error: 'phone is required' });
        }

        const isRealtorApply = Boolean(years_experience || coverage_areas || specialization);
        if (!isRealtorApply && (!promotion_plan || String(promotion_plan).trim().length < 10)) {
            return res.status(400).json({ error: 'Tell us how you will promote (at least a short note)' });
        }
        if (isRealtorApply) {
            if (!years_experience) {
                return res.status(400).json({ error: 'years_experience is required' });
            }
            if (!coverage_areas || !coverage_areas.length) {
                return res.status(400).json({ error: 'coverage_areas is required' });
            }
            if (!specialization || !specialization.length) {
                return res.status(400).json({ error: 'specialization is required' });
            }
        }

        if (code) {
            const c = normalizeCode(code);
            if (!c) {
                return res.status(400).json({
                    error: 'Invalid preferred code — use lowercase letters, numbers, hyphens (3–24 chars)',
                });
            }
        }

        const partnerCode = await allocatePartnerCode(name, code);
        const phoneNorm = normalizePhone(phone) || String(phone).trim();
        const waNorm = normalizePhone(whatsapp) || phoneNorm;
        const emailLower = email ? String(email).trim().toLowerCase() : null;
        const hasFile = req.file ? 'Yes' : 'No';
        const specStr = Array.isArray(specialization) ? specialization.join(', ') : specialization;
        const areasStr = Array.isArray(coverage_areas) ? coverage_areas.join(', ') : coverage_areas;
        const notes = isRealtorApply
            ? [
                'Realtor Affiliate Application',
                `WhatsApp: ${waNorm}`,
                `Experience: ${years_experience}`,
                `Areas: ${areasStr}`,
                `Specialization: ${specStr}`,
                `Has Credential: ${hasFile}`,
            ].join('\n')
            : [
                'Public application',
                `WhatsApp: ${waNorm}`,
                `Promotion: ${String(promotion_plan).trim()}`,
            ].join('\n');

        // Prefill link when applicant email already has a Propabridge user
        let linkUserId = null;
        if (emailLower) {
            const { rows: users } = await pool.query(
                `SELECT id FROM users WHERE email = $1 LIMIT 1`,
                [emailLower],
            );
            linkUserId = users[0]?.id || null;
        }

        const status = 'pending';
        const { rows } = await pool.query(
            `INSERT INTO partners (
                code, name, phone, email, password_hash, tier, status, notes, user_id,
                agency_name, years_experience, coverage_areas, specialization, license_number
             )
             VALUES ($1, $2, $3, $4, NULL, 't1', $5, $6, $7, $8, $9, $10, $11, $12)
             RETURNING id, code, name, phone, email, tier, status, notes, created_at, user_id`,
            [
                partnerCode,
                String(name).trim(),
                phoneNorm,
                emailLower,
                status,
                notes,
                linkUserId,
                agency_name || null,
                years_experience ? parseInt(years_experience, 10) || 0 : null,
                Array.isArray(coverage_areas) ? coverage_areas : null,
                specStr || null,
                license_number || null,
            ],
        );

        const identity = {
            id: rows[0].id,
            code: rows[0].code,
            name: rows[0].name,
            status: rows[0].status,
        };
        res.status(201).json({
            ok: true,
            message: 'Application received. We will review and contact you on WhatsApp.',
            partner: identity,
            affiliate: identity,
            reserved_code: rows[0].code,
            // Link reserved but inactive until approval
            referral_url_preview: referralUrl(rows[0].code),
        });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'That code or email is already taken — try another slug' });
        }
        console.error('[partners] apply', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── Public: attribution bind (click / wa_start from web or ADK) ─────────────
router.post('/public/attribute', requirePartnerPortal, async (req, res) => {
    try {
        const {
            code,
            phone,
            visitor_key,
            event_type = 'click',
            entity_id,
            metadata,
        } = req.body || {};

        if (!code) return res.status(400).json({ error: 'code is required' });
        const allowed = ['click', 'wa_start', 'signup'];
        const et = allowed.includes(event_type) ? event_type : 'click';

        const result = await bindAttribution({
            partnerCode: code,
            phone,
            visitorKey: visitor_key,
            eventType: et,
            entityId: entity_id || null,
            metadata: metadata || {},
        });

        if (result.reason === 'partner_not_found') {
            return res.status(404).json({ error: 'Unknown partner code', ...result });
        }

        res.json({
            ok: true,
            bound: result.bound,
            reason: result.reason || null,
            partner_code: result.partner?.code || null,
            lock_expires_at: result.lock?.expires_at || null,
            event_id: result.event?.id || null,
            lock_days: LOCK_DAYS,
        });
    } catch (err) {
        console.error('[partners] attribute', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── Public / internal: lookup lock (ADK silent bind helper) ─────────────────
router.get('/public/lock', requirePartnerPortal, async (req, res) => {
    try {
        const lock = await getActiveLock({
            phone: req.query.phone,
            visitorKey: req.query.visitor_key,
        });
        if (!lock) return res.json({ locked: false });
        res.json({
            locked: true,
            partner_id: lock.partner_id,
            partner_code: lock.partner_code,
            partner_name: lock.partner_name,
            expires_at: lock.expires_at,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Partner auth ───────────────────────────────────────────────────────────
router.post('/auth/login', requirePartnerPortal, loginLimiter, async (req, res) => {
    try {
        const { email, phone, password, code } = req.body || {};
        if (!password) return res.status(400).json({ error: 'password is required' });

        let rows;
        if (email) {
            ({ rows } = await pool.query(
                `SELECT * FROM partners WHERE LOWER(email) = LOWER($1) LIMIT 1`,
                [String(email).trim()],
            ));
        } else if (code) {
            ({ rows } = await pool.query(
                `SELECT * FROM partners WHERE LOWER(code) = LOWER($1) LIMIT 1`,
                [normalizeCode(code)],
            ));
        } else if (phone) {
            const p = normalizePhone(phone);
            ({ rows } = await pool.query(
                `SELECT * FROM partners WHERE phone = $1 OR phone = $2 LIMIT 1`,
                [p, String(phone).trim()],
            ));
        } else {
            return res.status(400).json({ error: 'email, phone, or code is required' });
        }

        const partner = rows[0];
        if (!partner || !partner.password_hash) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }
        if (partner.status !== 'active') {
            return res.status(403).json({ error: 'Partner account is not active' });
        }

        const ok = await bcrypt.compare(String(password), partner.password_hash);
        if (!ok) return res.status(401).json({ error: 'Invalid credentials' });

        const session = await createSession(partner.id, req.get('user-agent'));
        res.json({
            token: session.token,
            expires_at: session.expiresAt,
            partner: {
                id: partner.id,
                name: partner.name,
                code: partner.code,
                email: partner.email,
                phone: partner.phone,
                tier: partner.tier,
            },
        });
    } catch (err) {
        console.error('[partners] login', err.message);
        res.status(500).json({ error: err.message });
    }
});

router.post('/auth/logout', requirePartnerPortal, verifyPartnerToken, async (req, res) => {
    try {
        await revokeSession(req.headers['x-partner-token']);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/me', requirePartnerPortal, verifyPartnerToken, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, code, name, phone, email, tier, status, created_at
             FROM partners WHERE id = $1`,
            [req.partner.id],
        );
        res.json({
            partner: rows[0],
            referral_url: referralUrl(rows[0].code),
            reward_amounts: REWARD_AMOUNTS,
            lock_days: LOCK_DAYS,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/overview', requirePartnerPortal, verifyPartnerToken, async (req, res) => {
    try {
        const partnerId = req.partner.id;
        const { rows: funnel } = await pool.query(
            `SELECT event_type, COUNT(*)::int AS count
             FROM attribution_events
             WHERE partner_id = $1
             GROUP BY event_type`,
            [partnerId],
        );
        const byType = Object.fromEntries(funnel.map((r) => [r.event_type, r.count]));

        const { rows: rewards } = await pool.query(
            `SELECT
                COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count,
                COALESCE(SUM(amount_ngn) FILTER (WHERE status = 'pending'), 0)::int AS pending_ngn,
                COUNT(*) FILTER (WHERE status = 'approved')::int AS approved_count,
                COALESCE(SUM(amount_ngn) FILTER (WHERE status = 'approved'), 0)::int AS approved_ngn,
                COUNT(*) FILTER (WHERE status = 'paid')::int AS paid_count,
                COALESCE(SUM(amount_ngn) FILTER (WHERE status = 'paid'), 0)::int AS paid_ngn
             FROM partner_rewards
             WHERE partner_id = $1`,
            [partnerId],
        );

        const { rows: locks } = await pool.query(
            `SELECT COUNT(*)::int AS active_locks
             FROM attribution_locks
             WHERE partner_id = $1 AND expires_at > NOW()`,
            [partnerId],
        );

        res.json({
            funnel: {
                click: byType.click || 0,
                wa_start: byType.wa_start || 0,
                signup: byType.signup || 0,
                inspection: byType.inspection || 0,
                close: byType.close || 0,
                listing_live: byType.listing_live || 0,
            },
            rewards: rewards[0],
            active_locks: locks[0]?.active_locks || 0,
            referral_url: referralUrl(req.partner.code),
            code: req.partner.code,
        });
    } catch (err) {
        console.error('[partners] overview', err.message);
        res.status(500).json({ error: err.message });
    }
});

router.get('/funnel', requirePartnerPortal, verifyPartnerToken, async (req, res) => {
    try {
        const limit = Math.min(Number(req.query.limit) || 100, 500);
        const { rows } = await pool.query(
            `SELECT id, visitor_key, phone, event_type, entity_id, metadata, created_at
             FROM attribution_events
             WHERE partner_id = $1
             ORDER BY created_at DESC
             LIMIT $2`,
            [req.partner.id, limit],
        );
        // Mask phone for partner self-view (last 4)
        const items = rows.map((r) => ({
            ...r,
            phone: r.phone ? `***${String(r.phone).slice(-4)}` : null,
        }));
        res.json({ items });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/earnings', requirePartnerPortal, verifyPartnerToken, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, event_type, amount_ngn, status, notes, payout_reference,
                    paid_at, created_at, updated_at
             FROM partner_rewards
             WHERE partner_id = $1
             ORDER BY created_at DESC
             LIMIT 200`,
            [req.partner.id],
        );
        res.json({ items: rows, amounts: REWARD_AMOUNTS });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Admin partners CRUD ────────────────────────────────────────────────────
router.get('/admin', requirePartnerPortal, verifyAdmin, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT p.id, p.code, p.name, p.phone, p.email, p.tier, p.status, p.notes,
                    p.previous_codes, p.paystack_recipient_code, p.created_at,
                    (SELECT COUNT(*)::int FROM attribution_events e WHERE e.partner_id = p.id) AS events_count,
                    (SELECT COALESCE(SUM(amount_ngn),0)::int FROM partner_rewards r
                     WHERE r.partner_id = p.id AND r.status = 'pending') AS pending_ngn,
                    (SELECT COALESCE(SUM(amount_ngn),0)::int FROM partner_rewards r
                     WHERE r.partner_id = p.id AND r.status = 'paid') AS paid_ngn
             FROM partners p
             ORDER BY p.created_at DESC
             LIMIT 200`,
        );
        res.json({ items: rows, reward_amounts: REWARD_AMOUNTS, web_url: WEB_URL });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/admin', requirePartnerPortal, verifyAdmin, async (req, res) => {
    try {
        const {
            name,
            phone,
            email,
            tier = 't1',
            code,
            password,
            notes,
            status = 'active',
        } = req.body || {};

        if (!name) return res.status(400).json({ error: 'name is required' });
        if (code) {
            const c = normalizeCode(code);
            if (!c) {
                return res.status(400).json({
                    error: 'Invalid code — lowercase letters, numbers, hyphens only (3–24 chars)',
                });
            }
        }

        const partnerCode = await allocatePartnerCode(name, code);
        const phoneNorm = normalizePhone(phone);
        const plainPassword = password || tempPassword();
        const passwordHash = await bcrypt.hash(plainPassword, 10);
        const allowedStatus = ['active', 'paused', 'suspended', 'invited', 'pending'];

        const { rows } = await pool.query(
            `INSERT INTO partners (code, name, phone, email, password_hash, tier, status, notes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING id, code, name, phone, email, tier, status, notes, created_at`,
            [
                partnerCode,
                String(name).trim(),
                phoneNorm,
                email ? String(email).trim().toLowerCase() : null,
                passwordHash,
                ['t1', 't2', 't3', 't4'].includes(tier) ? tier : 't1',
                allowedStatus.includes(status) ? status : 'active',
                notes || null,
            ],
        );

        res.status(201).json({
            partner: rows[0],
            temporary_password: password ? undefined : plainPassword,
            referral_url: referralUrl(rows[0].code),
        });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'Partner code or email already exists' });
        }
        console.error('[partners] create', err.message);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Admin approve pending application → active + temp password for portal/WhatsApp.
 */
router.post('/admin/:id/approve', requirePartnerPortal, verifyAdmin, async (req, res) => {
    try {
        const { rows: existing } = await pool.query(
            `SELECT * FROM partners WHERE id = $1`,
            [req.params.id],
        );
        const partner = existing[0];
        if (!partner) return res.status(404).json({ error: 'Partner not found' });
        if (partner.status === 'active' && partner.password_hash) {
            return res.json({
                partner: {
                    id: partner.id,
                    code: partner.code,
                    name: partner.name,
                    status: partner.status,
                    phone: partner.phone,
                    email: partner.email,
                },
                referral_url: referralUrl(partner.code),
                already_active: true,
            });
        }

        const plainPassword = req.body?.password || tempPassword();
        const passwordHash = await bcrypt.hash(plainPassword, 10);
        const { rows } = await pool.query(
            `UPDATE partners
             SET status = 'active',
                 password_hash = $1,
                 updated_at = NOW()
             WHERE id = $2
             RETURNING id, code, name, phone, email, tier, status, notes, created_at, updated_at, user_id`,
            [passwordHash, req.params.id],
        );

        // Unified account: link to existing customer user with same email (if any)
        let linkedUserId = rows[0].user_id || null;
        try {
            const accountCapabilities = require('../services/account-capabilities');
            linkedUserId = await accountCapabilities.linkPartnerOnApprove(rows[0].id) || linkedUserId;
        } catch (linkErr) {
            console.warn('[partners] approve link-user skipped:', linkErr.message);
        }

        res.json({
            partner: { ...rows[0], user_id: linkedUserId },
            temporary_password: plainPassword,
            referral_url: referralUrl(rows[0].code),
            linked_user_id: linkedUserId,
            message: linkedUserId
                ? 'Partner approved and linked to existing Propabridge account (same email). They can Sign in once and switch to Partner.'
                : 'Partner approved. Share temp password via WhatsApp securely — first Sign in at /login creates their unified account.',
        });
    } catch (err) {
        console.error('[partners] approve', err.message);
        res.status(500).json({ error: err.message });
    }
});

router.patch('/admin/:id', requirePartnerPortal, verifyAdmin, async (req, res) => {
    try {
        const fields = [];
        const vals = [];
        let i = 1;
        const allowed = [
            'name', 'phone', 'email', 'tier', 'status', 'notes',
            'paystack_recipient_code', 'paystack_account_name',
            'paystack_account_number', 'paystack_bank_code',
        ];
        for (const key of allowed) {
            if (req.body[key] !== undefined) {
                let v = req.body[key];
                if (key === 'phone') v = normalizePhone(v);
                if (key === 'email' && v) v = String(v).trim().toLowerCase();
                fields.push(`${key} = $${i++}`);
                vals.push(v);
            }
        }
        if (req.body.password) {
            fields.push(`password_hash = $${i++}`);
            vals.push(await bcrypt.hash(String(req.body.password), 10));
        }
        if (req.body.status !== undefined) {
            const allowedStatuses = ['active', 'paused', 'suspended', 'invited', 'pending'];
            if (!allowedStatuses.includes(req.body.status)) {
                return res.status(400).json({ error: 'Invalid status' });
            }
        }
        if (!fields.length && !req.body.code) {
            return res.status(400).json({ error: 'No fields to update' });
        }

        let partnerRow = null;
        if (fields.length) {
            fields.push('updated_at = NOW()');
            vals.push(req.params.id);
            const { rows } = await pool.query(
                `UPDATE partners SET ${fields.join(', ')} WHERE id = $${i}
                 RETURNING id, code, name, phone, email, tier, status, notes,
                           previous_codes, paystack_recipient_code, created_at, updated_at`,
                vals,
            );
            if (!rows[0]) return res.status(404).json({ error: 'Partner not found' });
            partnerRow = rows[0];
        }

        if (req.body.code) {
            const renamed = await renamePartnerCode(req.params.id, req.body.code);
            if (!renamed.ok) {
                if (renamed.reason === 'invalid_code') {
                    return res.status(400).json({
                        error: 'Invalid code — lowercase letters, numbers, hyphens only (3–24 chars)',
                    });
                }
                if (renamed.reason === 'not_found') {
                    return res.status(404).json({ error: 'Partner not found' });
                }
                if (renamed.reason === 'code_taken') {
                    return res.status(409).json({ error: 'Code or email conflict' });
                }
                return res.status(400).json({ error: 'Could not rename code' });
            }
            partnerRow = renamed.partner || partnerRow;
        }

        if (!partnerRow) {
            const { rows } = await pool.query(
                `SELECT id, code, name, phone, email, tier, status, notes,
                        previous_codes, paystack_recipient_code, created_at, updated_at
                 FROM partners WHERE id = $1 LIMIT 1`,
                [req.params.id],
            );
            if (!rows[0]) return res.status(404).json({ error: 'Partner not found' });
            partnerRow = rows[0];
        }

        res.json({ partner: partnerRow, referral_url: referralUrl(partnerRow.code) });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'Code or email conflict' });
        }
        res.status(500).json({ error: err.message });
    }
});

router.get('/admin/rewards', requirePartnerPortal, verifyAdmin, async (req, res) => {
    try {
        const status = req.query.status || 'pending';
        const { rows } = await pool.query(
            `SELECT r.*, p.code AS partner_code, p.name AS partner_name
             FROM partner_rewards r
             JOIN partners p ON p.id = r.partner_id
             WHERE ($1 = 'all' OR r.status = $1)
             ORDER BY r.created_at DESC
             LIMIT 200`,
            [status],
        );
        res.json({ items: rows, amounts: REWARD_AMOUNTS });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.patch('/admin/rewards/:id', requirePartnerPortal, verifyAdmin, async (req, res) => {
    try {
        const { status, notes, payout_reference, approved_by } = req.body || {};
        if (status && !['pending', 'approved', 'paid', 'rejected'].includes(status)) {
            return res.status(400).json({ error: 'Invalid status' });
        }

        const fields = [];
        const vals = [];
        let i = 1;
        if (status) {
            fields.push(`status = $${i++}`);
            vals.push(status);
            if (status === 'paid') {
                fields.push('paid_at = NOW()');
            }
        }
        if (notes !== undefined) {
            fields.push(`notes = $${i++}`);
            vals.push(notes);
        }
        if (payout_reference !== undefined) {
            fields.push(`payout_reference = $${i++}`);
            vals.push(payout_reference);
        }
        if (approved_by !== undefined) {
            fields.push(`approved_by = $${i++}`);
            vals.push(approved_by);
        }
        if (!fields.length) return res.status(400).json({ error: 'No fields' });
        fields.push('updated_at = NOW()');
        vals.push(req.params.id);

        const { rows } = await pool.query(
            `UPDATE partner_rewards SET ${fields.join(', ')} WHERE id = $${i} RETURNING *`,
            vals,
        );
        if (!rows[0]) return res.status(404).json({ error: 'Reward not found' });
        res.json({ reward: rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Admin: credit partner if attribution exists for phone / visitor.
 * Used from inspections / deals / waitlist "Credit partner" buttons.
 */
router.post('/admin/credit', requirePartnerPortal, verifyAdmin, async (req, res) => {
    try {
        const {
            phone,
            visitor_key,
            event_type = 'inspection',
            entity_id,
            notes,
            amount_ngn,
        } = req.body || {};

        if (!phone && !visitor_key) {
            return res.status(400).json({ error: 'phone or visitor_key required' });
        }
        if (!['inspection', 'close', 'listing_live'].includes(event_type)) {
            return res.status(400).json({ error: 'event_type must be inspection|close|listing_live' });
        }

        const result = await creditPartnerReward({
            phone,
            visitorKey: visitor_key,
            eventType: event_type,
            entityId: entity_id,
            notes,
            amountNgn: amount_ngn,
            autoCreate: true,
        });

        if (!result.created && result.reason === 'no_attribution') {
            return res.status(404).json({ error: 'No partner attribution for this phone/visitor', ...result });
        }
        res.json(result);
    } catch (err) {
        console.error('[partners] credit', err.message);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Internal hook: auto-create pending reward on inspection booked.
 * Called from scheduler/agency if easy — safe no-op when no attribution.
 */
router.post('/internal/hook-inspection', requirePartnerPortal, async (req, res) => {
    // Allow admin token OR proxy secret for internal callers
    const adminOk = req.headers['x-admin-token'] === ADMIN_TOKEN;
    const proxySecret = process.env.PROXY_SECRET;
    const proxyOk = proxySecret && req.headers['x-proxy-secret'] === proxySecret;
    if (!adminOk && !proxyOk) {
        return res.status(403).json({ error: 'Forbidden' });
    }

    try {
        const result = await creditPartnerReward({
            phone: req.body?.phone,
            visitorKey: req.body?.visitor_key,
            eventType: 'inspection',
            entityId: req.body?.appointment_id || req.body?.entity_id,
            notes: req.body?.notes || 'Auto: inspection booked',
            autoCreate: true,
        });
        res.json({ ok: true, ...result });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
