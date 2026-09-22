/**
 * Propabridge Realtor Affiliate (5% closer)
 *
 * Public: apply, resolve code
 * Affiliate portal: login, overview (briefs/deals), earnings (5% close)
 * Admin: CRUD affiliates, assign lead, close @ 5% of recorded transaction
 *
 * Connector CPA (inspection/close/listing_live credit) is frozen.
 * Feature flag: AFFILIATE_PORTAL_ENABLED (default ON when unset)
 * Do not set AFFILIATE_PORTAL_ENABLED=false to freeze CPA — that 503s this portal.
 */

const router = require('express').Router();
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const { pool } = require('../config/database');
const {
    createSession,
    revokeSession,
    verifyAffiliateToken,
} = require('../services/affiliate-auth');
const {
    normalizeCode,
    normalizePhone,
    findAffiliateByCode,
    allocateAffiliateCode,
    renameAffiliateCode,
    bindAttribution,
    getActiveLock,
    LOCK_DAYS,
} = require('../services/affiliate-attribution');

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';
// Public marketing site only — never app.propabridge.com
const WEB_URL = (
    process.env.WEB_URL ||
    process.env.NEXT_PUBLIC_WEB_URL ||
    'https://propabridge.com'
).replace(/\/$/, '').replace(/^https?:\/\/app\.propabridge\.com$/i, 'https://propabridge.com');

function affiliatePortalEnabled() {
    const v = process.env.AFFILIATE_PORTAL_ENABLED;
    if (v === 'false' || v === '0') return false;
    return true;
}

function requireAffiliatePortal(req, res, next) {
    if (!affiliatePortalEnabled()) {
        return res.status(503).json({ error: 'Affiliate Portal is temporarily disabled', flag: 'AFFILIATE_PORTAL_ENABLED' });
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

// ── Public: resolve affiliate code (for /r/[code]) ───────────────────────────
router.get('/public/resolve/:code', requireAffiliatePortal, async (req, res) => {
    try {
        const affiliate = await findAffiliateByCode(req.params.code);
        if (!affiliate) return res.status(404).json({ error: 'Unknown affiliate code' });
        res.json({
            code: affiliate.code,
            name: affiliate.name,
            tier: affiliate.tier,
            referral_url: referralUrl(affiliate.code),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

/**
 * Public apply — creates affiliates row with status=under_review (no portal login yet).
 * Admin must approve.
 */
router.post('/public/apply', requireAffiliatePortal, loginLimiter, upload.single('credential_file'), async (req, res) => {
    try {
        let bodyData = req.body;
        if (req.body.data && typeof req.body.data === 'string') {
            try {
                bodyData = JSON.parse(req.body.data);
            } catch (e) {
                // fallback
            }
        }

        const {
            name,
            phone,
            whatsapp,
            email,
            code,
            agency_name,
            years_experience,
            coverage_areas,
            specialization,
            license_number,
        } = bodyData || {};

        if (!name || String(name).trim().length < 2) {
            return res.status(400).json({ error: 'name is required' });
        }
        if (!phone) {
            return res.status(400).json({ error: 'phone is required' });
        }
        if (!years_experience) {
            return res.status(400).json({ error: 'years_experience is required' });
        }
        if (!coverage_areas || !coverage_areas.length) {
            return res.status(400).json({ error: 'coverage_areas is required' });
        }
        if (!specialization || !specialization.length) {
            return res.status(400).json({ error: 'specialization is required' });
        }
        
        if (code) {
            const c = normalizeCode(code);
            if (!c) {
                return res.status(400).json({
                    error: 'Invalid preferred code — use lowercase letters, numbers, hyphens (3–24 chars)',
                });
            }
        }

        const affiliateCode = await allocateAffiliateCode(name, code);
        const phoneNorm = normalizePhone(phone) || String(phone).trim();
        const waNorm = normalizePhone(whatsapp) || phoneNorm;
        const emailLower = email ? String(email).trim().toLowerCase() : null;
        
        const hasFile = req.file ? 'Yes' : 'No';
        const specStr = Array.isArray(specialization) ? specialization.join(', ') : specialization;
        const areasStr = Array.isArray(coverage_areas) ? coverage_areas.join(', ') : coverage_areas;
        
        const notes = [
            'Realtor Affiliate Application',
            `WhatsApp: ${waNorm}`,
            `Experience: ${years_experience}`,
            `Areas: ${areasStr}`,
            `Specialization: ${specStr}`,
            `Has Credential: ${hasFile}`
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

        const { rows } = await pool.query(
            `INSERT INTO affiliates (
                code, name, phone, email, password_hash, tier, status, notes, user_id,
                agency_name, years_experience, coverage_areas, specialization, license_number
             )
             VALUES ($1, $2, $3, $4, NULL, 't1', 'pending', $5, $6, $7, $8, $9, $10, $11)
             RETURNING id, code, name, phone, email, tier, status, notes, created_at, user_id`,
            [
                affiliateCode,
                String(name).trim(),
                phoneNorm,
                emailLower,
                notes,
                linkUserId,
                agency_name || null,
                years_experience ? parseInt(years_experience) || 0 : 0,
                Array.isArray(coverage_areas) ? coverage_areas : [],
                specStr,
                license_number || null
            ],
        );

        res.status(201).json({
            ok: true,
            message: 'Application received. We will review and contact you on WhatsApp.',
            affiliate: {
                id: rows[0].id,
                code: rows[0].code,
                name: rows[0].name,
                status: rows[0].status,
            },
            reserved_code: rows[0].code,
            referral_url_preview: referralUrl(rows[0].code),
        });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'That code or email is already taken — try another slug' });
        }
        console.error('[affiliates] apply', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── Public: attribution bind (click / wa_start from web or ADK) ─────────────
router.post('/public/attribute', requireAffiliatePortal, async (req, res) => {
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
        const allowed = ['click', 'wa_start', 'signup', 'lead_assigned', 'property_matched', 'deal_closed'];
        const et = allowed.includes(event_type) ? event_type : 'click';

        const result = await bindAttribution({
            affiliateCode: code,
            phone,
            visitorKey: visitor_key,
            eventType: et,
            entityId: entity_id || null,
            metadata: metadata || {},
        });

        if (result.reason === 'affiliate_not_found') {
            return res.status(404).json({ error: 'Unknown affiliate code', ...result });
        }

        res.json({
            ok: true,
            bound: result.bound,
            reason: result.reason || null,
            affiliate_code: result.affiliate?.code || null,
            lock_expires_at: result.lock?.expires_at || null,
            event_id: result.event?.id || null,
            lock_days: LOCK_DAYS,
        });
    } catch (err) {
        console.error('[affiliates] attribute', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── Public / internal: lookup lock (ADK silent bind helper) ─────────────────
router.get('/public/lock', requireAffiliatePortal, async (req, res) => {
    try {
        const lock = await getActiveLock({
            phone: req.query.phone,
            visitorKey: req.query.visitor_key,
        });
        if (!lock) return res.json({ locked: false });
        res.json({
            locked: true,
            affiliate_id: lock.affiliate_id,
            affiliate_code: lock.affiliate_code,
            affiliate_name: lock.affiliate_name,
            expires_at: lock.expires_at,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Affiliate auth ───────────────────────────────────────────────────────────
router.post('/auth/login', requireAffiliatePortal, loginLimiter, async (req, res) => {
    try {
        const { email, phone, password, code } = req.body || {};
        if (!password) return res.status(400).json({ error: 'password is required' });

        let rows;
        if (email) {
            ({ rows } = await pool.query(
                `SELECT * FROM affiliates WHERE LOWER(email) = LOWER($1) LIMIT 1`,
                [String(email).trim()],
            ));
        } else if (code) {
            ({ rows } = await pool.query(
                `SELECT * FROM affiliates WHERE LOWER(code) = LOWER($1) LIMIT 1`,
                [normalizeCode(code)],
            ));
        } else if (phone) {
            const p = normalizePhone(phone);
            ({ rows } = await pool.query(
                `SELECT * FROM affiliates WHERE phone = $1 OR phone = $2 LIMIT 1`,
                [p, String(phone).trim()],
            ));
        } else {
            return res.status(400).json({ error: 'email, phone, or code is required' });
        }

        const affiliate = rows[0];
        if (!affiliate || !affiliate.password_hash) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }
        if (affiliate.status !== 'active') {
            return res.status(403).json({ error: 'Affiliate account is not active' });
        }

        const ok = await bcrypt.compare(String(password), affiliate.password_hash);
        if (!ok) return res.status(401).json({ error: 'Invalid credentials' });

        const session = await createSession(affiliate.id, req.get('user-agent'));
        res.json({
            token: session.token,
            expires_at: session.expiresAt,
            affiliate: {
                id: affiliate.id,
                name: affiliate.name,
                code: affiliate.code,
                email: affiliate.email,
                phone: affiliate.phone,
                tier: affiliate.tier,
            },
        });
    } catch (err) {
        console.error('[affiliates] login', err.message);
        res.status(500).json({ error: err.message });
    }
});

router.post('/auth/logout', requireAffiliatePortal, verifyAffiliateToken, async (req, res) => {
    try {
        await revokeSession(req.headers['x-affiliate-token']);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/me', requireAffiliatePortal, verifyAffiliateToken, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, code, name, phone, email, tier, status, created_at
             FROM affiliates WHERE id = $1`,
            [req.affiliate.id],
        );
        res.json({
            affiliate: rows[0],
            referral_url: referralUrl(rows[0].code),
            commission_rate: 0.05,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/overview', requireAffiliatePortal, verifyAffiliateToken, async (req, res) => {
    try {
        const affiliateId = req.affiliate.id;
        const { rows: dealCounts } = await pool.query(
            `SELECT
                COUNT(*) FILTER (WHERE status = 'assigned')::int AS assigned,
                COUNT(*) FILTER (WHERE status = 'verifying')::int AS verifying,
                COUNT(*) FILTER (WHERE status = 'closed')::int AS closed,
                COALESCE(SUM(commission_amount) FILTER (WHERE status = 'closed'), 0)::numeric AS closed_commission_ngn
             FROM affiliate_deals
             WHERE affiliate_id = $1`,
            [affiliateId],
        );

        const { rows: rewards } = await pool.query(
            `SELECT
                COUNT(*) FILTER (WHERE status = 'pending' AND event_type = 'deal_closed')::int AS pending_count,
                COALESCE(SUM(amount_ngn) FILTER (WHERE status = 'pending' AND event_type = 'deal_closed'), 0)::int AS pending_ngn,
                COUNT(*) FILTER (WHERE status = 'approved' AND event_type = 'deal_closed')::int AS approved_count,
                COALESCE(SUM(amount_ngn) FILTER (WHERE status = 'approved' AND event_type = 'deal_closed'), 0)::int AS approved_ngn,
                COUNT(*) FILTER (WHERE status = 'paid' AND event_type = 'deal_closed')::int AS paid_count,
                COALESCE(SUM(amount_ngn) FILTER (WHERE status = 'paid' AND event_type = 'deal_closed'), 0)::int AS paid_ngn
             FROM affiliate_rewards
             WHERE affiliate_id = $1`,
            [affiliateId],
        );

        const { rows: deals } = await pool.query(
            `SELECT id, lead_name, lead_phone, property_id, status, assigned_at, closed_at,
                    commission_amount, transaction_amount, notes
             FROM affiliate_deals
             WHERE affiliate_id = $1
             ORDER BY assigned_at DESC
             LIMIT 50`,
            [affiliateId],
        );

        res.json({
            code: req.affiliate.code,
            commission_rate: 0.05,
            deals: dealCounts[0] || { assigned: 0, verifying: 0, closed: 0, closed_commission_ngn: 0 },
            items: deals,
            rewards: rewards[0],
        });
    } catch (err) {
        console.error('[affiliates] overview', err.message);
        res.status(500).json({ error: err.message });
    }
});

router.get('/funnel', requireAffiliatePortal, verifyAffiliateToken, async (req, res) => {
    res.status(410).json({
        error: 'Connector funnel retired. Use /overview and /earnings for 5% closer deals.',
        items: [],
    });
});

router.get('/me/deals', requireAffiliatePortal, verifyAffiliateToken, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, lead_name, lead_phone, property_id, status, assigned_at, closed_at,
                    commission_amount, transaction_amount, notes
             FROM affiliate_deals
             WHERE affiliate_id = $1
             ORDER BY assigned_at DESC`,
            [req.affiliate.id],
        );
        res.json({ items: rows, commission_rate: 0.05 });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/earnings', requireAffiliatePortal, verifyAffiliateToken, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, event_type, amount_ngn, status, notes, payout_reference,
                    paid_at, created_at, updated_at
             FROM affiliate_rewards
             WHERE affiliate_id = $1
             ORDER BY created_at DESC
             LIMIT 200`,
            [req.affiliate.id],
        );
        res.json({ items: rows, commission_rate: 0.05 });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Admin affiliates CRUD ────────────────────────────────────────────────────
router.get('/admin', requireAffiliatePortal, verifyAdmin, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT p.id, p.code, p.name, p.phone, p.email, p.tier, p.status, p.notes,
                    p.previous_codes, p.paystack_recipient_code, p.created_at,
                    p.license_number, p.lead_count, p.deals_closed, p.total_earned_ngn,
                    p.coverage_areas
             FROM affiliates p
             ORDER BY p.created_at DESC
             LIMIT 200`,
        );
        res.json({ items: rows, commission_rate: 0.05, web_url: WEB_URL });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/admin', requireAffiliatePortal, verifyAdmin, async (req, res) => {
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

        const affiliateCode = await allocateAffiliateCode(name, code);
        const phoneNorm = normalizePhone(phone);
        const plainPassword = password || tempPassword();
        const passwordHash = await bcrypt.hash(plainPassword, 10);
        const allowedStatus = ['active', 'paused', 'suspended', 'invited', 'pending'];

        const { rows } = await pool.query(
            `INSERT INTO affiliates (code, name, phone, email, password_hash, tier, status, notes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING id, code, name, phone, email, tier, status, notes, created_at`,
            [
                affiliateCode,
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
            affiliate: rows[0],
            temporary_password: password ? undefined : plainPassword,
            referral_url: referralUrl(rows[0].code),
        });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'Affiliate code or email already exists' });
        }
        console.error('[affiliates] create', err.message);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Admin approve pending application → active + temp password for portal/WhatsApp.
 */
router.post('/admin/:id/approve', requireAffiliatePortal, verifyAdmin, async (req, res) => {
    try {
        const { rows: existing } = await pool.query(
            `SELECT * FROM affiliates WHERE id = $1`,
            [req.params.id],
        );
        const affiliate = existing[0];
        if (!affiliate) return res.status(404).json({ error: 'Affiliate not found' });
        if (affiliate.status === 'active' && affiliate.password_hash) {
            return res.json({
                affiliate: {
                    id: affiliate.id,
                    code: affiliate.code,
                    name: affiliate.name,
                    status: affiliate.status,
                    phone: affiliate.phone,
                    email: affiliate.email,
                },
                referral_url: referralUrl(affiliate.code),
                already_active: true,
            });
        }

        const plainPassword = req.body?.password || tempPassword();
        const passwordHash = await bcrypt.hash(plainPassword, 10);
        const { rows } = await pool.query(
            `UPDATE affiliates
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
            linkedUserId = await accountCapabilities.linkAffiliateOnApprove(rows[0].id) || linkedUserId;
        } catch (linkErr) {
            console.warn('[affiliates] approve link-user skipped:', linkErr.message);
        }

        res.json({
            affiliate: { ...rows[0], user_id: linkedUserId },
            temporary_password: plainPassword,
            referral_url: referralUrl(rows[0].code),
            linked_user_id: linkedUserId,
            message: linkedUserId
                ? 'Affiliate approved and linked to existing Propabridge account (same email). They can Sign in once and switch to Affiliate.'
                : 'Affiliate approved. Share temp password via WhatsApp securely — first Sign in at /login creates their unified account.',
        });
    } catch (err) {
        console.error('[affiliates] approve', err.message);
        res.status(500).json({ error: err.message });
    }
});

router.patch('/admin/:id', requireAffiliatePortal, verifyAdmin, async (req, res) => {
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

        let affiliateRow = null;
        if (fields.length) {
            fields.push('updated_at = NOW()');
            vals.push(req.params.id);
            const { rows } = await pool.query(
                `UPDATE affiliates SET ${fields.join(', ')} WHERE id = $${i}
                 RETURNING id, code, name, phone, email, tier, status, notes,
                           previous_codes, paystack_recipient_code, created_at, updated_at`,
                vals,
            );
            if (!rows[0]) return res.status(404).json({ error: 'Affiliate not found' });
            affiliateRow = rows[0];
        }

        if (req.body.code) {
            const renamed = await renameAffiliateCode(req.params.id, req.body.code);
            if (!renamed.ok) {
                if (renamed.reason === 'invalid_code') {
                    return res.status(400).json({
                        error: 'Invalid code — lowercase letters, numbers, hyphens only (3–24 chars)',
                    });
                }
                if (renamed.reason === 'not_found') {
                    return res.status(404).json({ error: 'Affiliate not found' });
                }
                if (renamed.reason === 'code_taken') {
                    return res.status(409).json({ error: 'Code or email conflict' });
                }
                return res.status(400).json({ error: 'Could not rename code' });
            }
            affiliateRow = renamed.affiliate || affiliateRow;
        }

        if (!affiliateRow) {
            const { rows } = await pool.query(
                `SELECT id, code, name, phone, email, tier, status, notes,
                        previous_codes, paystack_recipient_code, created_at, updated_at
                 FROM affiliates WHERE id = $1 LIMIT 1`,
                [req.params.id],
            );
            if (!rows[0]) return res.status(404).json({ error: 'Affiliate not found' });
            affiliateRow = rows[0];
        }

        res.json({ affiliate: affiliateRow, referral_url: referralUrl(affiliateRow.code) });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'Code or email conflict' });
        }
        res.status(500).json({ error: err.message });
    }
});

router.get('/admin/rewards', requireAffiliatePortal, verifyAdmin, async (req, res) => {
    try {
        const status = req.query.status || 'pending';
        const { rows } = await pool.query(
            `SELECT r.*, p.code AS affiliate_code, p.name AS affiliate_name
             FROM affiliate_rewards r
             JOIN affiliates p ON p.id = r.affiliate_id
             WHERE ($1 = 'all' OR r.status = $1)
             ORDER BY r.created_at DESC
             LIMIT 200`,
            [status],
        );
        res.json({ items: rows, commission_rate: 0.05 });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.patch('/admin/rewards/:id', requireAffiliatePortal, verifyAdmin, async (req, res) => {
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
            `UPDATE affiliate_rewards SET ${fields.join(', ')} WHERE id = $${i} RETURNING *`,
            vals,
        );
        if (!rows[0]) return res.status(404).json({ error: 'Reward not found' });
        res.json({ reward: rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * Connector CPA credit is frozen. Historical affiliate_rewards rows are unchanged.
 * Closer pay is admin deal close @ 5% (POST /admin/deals/:id/close).
 */
router.post('/admin/credit', requireAffiliatePortal, verifyAdmin, async (req, res) => {
    res.status(410).json({
        error: 'Connector CPA credit is retired. Close assigned deals at 5% of recorded transaction_amount.',
        reason: 'cpa_frozen',
    });
});

router.post('/internal/hook-inspection', requireAffiliatePortal, async (req, res) => {
    res.status(410).json({ ok: false, reason: 'cpa_frozen' });
});

// --- REALTOR AFFILIATE PROGRAM ROUTES ---

// GET /affiliates/admin/deals
router.get('/admin/deals', requireAffiliatePortal, verifyAdmin, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT d.*, a.name as affiliate_name, a.code as affiliate_code 
             FROM affiliate_deals d
             JOIN affiliates a ON d.affiliate_id = a.id
             ORDER BY d.assigned_at DESC`
        );
        res.json({ items: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /affiliates/admin/deals
// Allocate a real buyer brief to an approved realtor affiliate (5% closer path).
// Not listing allocation. Not Inner Circle / ESV / agency assign.
router.post('/admin/deals', requireAffiliatePortal, verifyAdmin, async (req, res) => {
    try {
        const { affiliate_id, lead_id, lead_name, lead_phone, lead_email, notes } = req.body || {};
        if (!affiliate_id) return res.status(400).json({ error: 'affiliate_id required' });
        const name = String(lead_name || '').trim();
        const phone = String(lead_phone || '').trim() || null;
        const email = String(lead_email || '').trim() || null;
        const briefId = lead_id != null && String(lead_id).trim() ? String(lead_id).trim() : null;
        if (!name) return res.status(400).json({ error: 'lead_name required' });
        if (!briefId && !phone) {
            return res.status(400).json({
                error: 'Pick a real buyer brief (lead_id) or include the buyer phone. Do not type a fake listing.',
            });
        }

        const { rows: affRows } = await pool.query(
            `SELECT id, status, name FROM affiliates WHERE id = $1`,
            [affiliate_id],
        );
        const affiliate = affRows[0];
        if (!affiliate) return res.status(404).json({ error: 'Affiliate not found' });
        if (affiliate.status !== 'active') {
            return res.status(400).json({
                error: 'Only approved (active) realtor affiliates can receive buyer briefs',
            });
        }

        if (briefId) {
            const { rows: open } = await pool.query(
                `SELECT id FROM affiliate_deals
                 WHERE lead_id = $1 AND status IN ('assigned', 'verifying')
                 LIMIT 1`,
                [briefId],
            );
            if (open[0]) {
                return res.status(409).json({
                    error: 'This buyer already has an open affiliate brief',
                    deal_id: open[0].id,
                });
            }
        }

        const { rows } = await pool.query(
            `INSERT INTO affiliate_deals (affiliate_id, lead_id, lead_name, lead_phone, lead_email, notes, status)
             VALUES ($1, $2, $3, $4, $5, $6, 'assigned') RETURNING *`,
            [affiliate_id, briefId, name, phone, email, notes || null],
        );
        await pool.query(`UPDATE affiliates SET lead_count = COALESCE(lead_count, 0) + 1 WHERE id = $1`, [affiliate_id]);
        res.json({ deal: rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /affiliates/admin/deals/:dealId/match-property
router.post('/admin/deals/:dealId/match-property', requireAffiliatePortal, verifyAdmin, async (req, res) => {
    try {
        const { property_id } = req.body || {};
        if (!property_id) return res.status(400).json({ error: 'property_id required' });
        const { rowCount } = await pool.query(
            `UPDATE affiliate_deals
             SET property_id = $1,
                 status = CASE WHEN status = 'assigned' THEN 'verifying' ELSE status END
             WHERE id = $2 AND status IN ('assigned', 'verifying')`,
            [String(property_id).trim(), req.params.dealId],
        );
        if (rowCount === 0) return res.status(404).json({ error: 'Deal not found or already closed' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /affiliates/me/match-property
router.post('/me/match-property', requireAffiliatePortal, verifyAffiliateToken, async (req, res) => {
    try {
        const affiliate_id = req.user.id;
        const { deal_id, property_id } = req.body;
        if (!deal_id || !property_id) return res.status(400).json({ error: 'deal_id and property_id required' });

        const { rowCount } = await pool.query(
            `UPDATE affiliate_deals SET property_id = $1, status = 'verifying' 
             WHERE id = $2 AND affiliate_id = $3 AND status = 'assigned'`,
            [property_id, deal_id, affiliate_id]
        );
        if (rowCount === 0) return res.status(404).json({ error: 'Deal not found or not in assigned state' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /affiliates/admin/deals/:dealId/close
router.post('/admin/deals/:dealId/close', requireAffiliatePortal, verifyAdmin, async (req, res) => {
    try {
        const { dealId } = req.params;
        const { transaction_amount } = req.body;
        if (!transaction_amount) return res.status(400).json({ error: 'transaction_amount required' });
        
        const commission_amount = Number(transaction_amount) * 0.05;

        const { rows } = await pool.query(
            `UPDATE affiliate_deals
             SET status = 'closed', closed_at = NOW(),
                 commission_amount = $1, transaction_amount = $2
             WHERE id = $3 RETURNING affiliate_id`,
            [commission_amount, transaction_amount, dealId]
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Deal not found' });

        const affiliate_id = rows[0].affiliate_id;

        await pool.query(
            `INSERT INTO affiliate_rewards (id, affiliate_id, event_type, amount_ngn, status, deal_id, deal_status, notes)
             VALUES (gen_random_uuid(), $1, 'deal_closed', $2, 'pending', $3, 'closed', $4)`,
            [affiliate_id, commission_amount, dealId, `5% of recorded ${transaction_amount}`]
        );

        await pool.query(
            `UPDATE affiliates SET deals_closed = deals_closed + 1, total_earned_ngn = total_earned_ngn + $1 WHERE id = $2`,
            [commission_amount, affiliate_id]
        );

        res.json({ success: true, commission_amount, transaction_amount, commission_rate: 0.05 });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
