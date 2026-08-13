/**
 * PROPABRIDGE — Auth Routes
 * User registration + login via the Propabridge DB (property-db-instance).
 * Called by the dashboard's NextAuth credentials provider.
 *
 * POST /auth/register  — create account (name, email, password, phone)
 * POST /auth/login     — validate credentials, return user object
 */

const router = require('express').Router();
const crypto = require('crypto');
const { pool } = require('../config/database');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const { sendEmail, hasEmailProvider } = require('../services/mail');
const multer = require('multer');
const accountCapabilities = require('../services/account-capabilities');

const avatarUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/')) cb(null, true);
        else cb(new Error('Only image files are allowed'));
    }
});

let uploadToCDN = null;
try {
    uploadToCDN = require('../services/media/uploadToCDN').uploadToCDN;
} catch (e) {
    // CDN upload not available in dev — will use base64 data URL fallback
}

// ─── POST /auth/register ──────────────────────────────────────────────────────
router.post('/register', async (req, res) => {
    try {
        const { name, email, password, phone } = req.body;

        if (!name || !email || !password) {
            return res.status(400).json({ error: 'name, email, and password are required' });
        }

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email)) {
            return res.status(400).json({ error: 'Invalid email address' });
        }

        if (password.length < 6) {
            return res.status(400).json({ error: 'Password must be at least 6 characters' });
        }

        // Check duplicate
        const existing = await pool.query('SELECT id FROM users WHERE email = $1 LIMIT 1', [email.toLowerCase()]);
        if (existing.rows.length > 0) {
            return res.status(409).json({ error: 'An account with this email already exists' });
        }

        const [firstName, ...rest] = name.trim().split(' ');
        const lastName = rest.join(' ') || '';

        const passwordHash = await bcrypt.hash(password, 12);
        const userId = uuidv4();

        const result = await pool.query(
            `INSERT INTO users (id, firebase_uid, first_name, last_name, email, phone, password_hash, role, kyc_status, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'buyer', 'pending', NOW(), NOW())
             RETURNING id, first_name, last_name, email, role`,
            [userId, userId, firstName, lastName, email.toLowerCase(), phone || null, passwordHash]
        );

        const user = result.rows[0];
        res.status(201).json({
            success: true,
            user: {
                id: user.id,
                name: `${user.first_name} ${user.last_name}`.trim(),
                email: user.email,
                role: user.role,
            },
        });
    } catch (err) {
        console.error('[Auth Register]', err.message);
        if (err.code === '23505') {
            return res.status(409).json({ error: 'Email already registered' });
        }
        res.status(500).json({ error: 'Registration failed. Please try again.' });
    }
});

// ─── POST /auth/login ────────────────────────────────────────────────────────
// Unified: buyer password OR linked partner/agency password (same email).
router.post('/login', async (req, res) => {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({ error: 'email and password are required' });
        }

        // Google-only users: give a clear hint before falling through to partner/agency
        const { rows: googleOnly } = await pool.query(
            `SELECT id, password_hash, oauth_provider FROM users WHERE email = $1 LIMIT 1`,
            [String(email).toLowerCase().trim()],
        );
        if (googleOnly[0] && !googleOnly[0].password_hash && googleOnly[0].oauth_provider === 'google') {
            // Still allow partner/agency password fallback for same email
            const auth = await accountCapabilities.authenticateUnified(email, password);
            if (!auth) {
                return res.status(401).json({ error: 'Please sign in with Google' });
            }
            return res.json({
                success: true,
                user: auth.user,
                capabilities: auth.capabilities,
                auth_source: auth.source,
            });
        }

        const auth = await accountCapabilities.authenticateUnified(email, password);
        if (!auth) {
            return res.status(401).json({ error: 'Invalid email or password' });
        }

        res.json({
            success: true,
            user: auth.user,
            capabilities: auth.capabilities,
            auth_source: auth.source,
        });
    } catch (err) {
        console.error('[Auth Login]', err.message);
        res.status(500).json({ error: 'Login failed. Please try again.' });
    }
});

const { proxyRoute, buyerRoute } = require('../middleware/route-contracts');

// ─── POST /auth/google-sync ── PRIVATE (proxy-secret only, no buyer-role check) ──
// Called server-side by the NextAuth JWT callback immediately after Google OAuth.
// The user DB row may not exist yet, so requireBuyer cannot run here.
// verifyTrustedProxy is sufficient to close the unauthenticated-create attack surface:
// without the proxy secret, an external caller could provision arbitrary user rows
// by submitting any email address.
router.post('/google-sync', proxyRoute(async (req, res) => {
    try {
        const { email, name, googleId, imageUrl } = req.body;

        if (!email) {
            return res.status(400).json({ error: 'email is required' });
        }

        const emailLower = email.toLowerCase();
        
        // Find existing user by email
        const existing = await pool.query(
            'SELECT id, first_name, last_name, email, role, kyc_status FROM users WHERE email = $1 LIMIT 1',
            [emailLower]
        );

        let user;
        const firstName = (name || '').trim().split(' ')[0] || '';
        const lastName = (name || '').trim().split(' ').slice(1).join(' ') || '';

        if (existing.rows.length > 0) {
            // User exists, update google_id, oauth_provider if not set
            const userId = existing.rows[0].id;
            await pool.query(
                `UPDATE users 
                 SET google_id = COALESCE(google_id, $1), 
                     oauth_provider = COALESCE(oauth_provider, 'google'),
                     first_name = COALESCE(first_name, $2),
                     last_name = COALESCE(last_name, $3),
                     profile_picture = COALESCE(profile_picture, $4),
                     updated_at = NOW()
                 WHERE id = $5`,
                [googleId || null, firstName || null, lastName || null, imageUrl || null, userId]
            );
            
            // Re-fetch updated user
            const updated = await pool.query(
                'SELECT id, first_name, last_name, email, role, kyc_status FROM users WHERE id = $1',
                [userId]
            );
            user = updated.rows[0];
        } else {
            // Create new user
            const userId = uuidv4();
            const result = await pool.query(
                `INSERT INTO users (id, first_name, last_name, email, role, kyc_status, google_id, oauth_provider, profile_picture, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, 'buyer', 'pending', $5, 'google', $6, NOW(), NOW())
                 RETURNING id, first_name, last_name, email, role, kyc_status`,
                [userId, firstName || null, lastName || null, emailLower, googleId || null, imageUrl || null]
            );
            user = result.rows[0];
        }

        // Re-read phone so partner/agency contact linking can run on Google login
        const { rows: full } = await pool.query(
            `SELECT id, email, phone, first_name, last_name, role, kyc_status
             FROM users WHERE id = $1 LIMIT 1`,
            [user.id],
        );
        const userRow = full[0] || user;
        const capabilities = await accountCapabilities.resolveCapabilities(userRow);

        res.json({
            success: true,
            user: {
                id: userRow.id,
                name: `${userRow.first_name || ''} ${userRow.last_name || ''}`.trim() || 'User',
                email: userRow.email,
                role: userRow.role,
                kyc_status: userRow.kyc_status,
            },
            capabilities,
        });
    } catch (err) {
        console.error('[Google Sync Error]', err.message);
        res.status(500).json({ error: 'Google sync failed' });
    }
}));

// ─── GET /auth/capabilities ── roles/workspaces for account switcher ─────────
router.get('/capabilities', buyerRoute(async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, email, phone, first_name, last_name, role, kyc_status
             FROM users WHERE id = $1 LIMIT 1`,
            [req.user.id],
        );
        if (!rows[0]) return res.status(404).json({ error: 'User not found' });
        const capabilities = await accountCapabilities.resolveCapabilities(rows[0]);
        res.json({
            success: true,
            user: accountCapabilities.publicUser(rows[0]),
            capabilities,
        });
    } catch (err) {
        console.error('[GET Capabilities]', err.message);
        res.status(500).json({ error: 'Failed to resolve capabilities' });
    }
}));

// ─── POST /auth/upgrade/affiliate ── apply Realtor Affiliate (admin must approve)
router.post('/upgrade/affiliate', buyerRoute(async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, email, phone, first_name, last_name, role, kyc_status
             FROM users WHERE id = $1 LIMIT 1`,
            [req.user.id],
        );
        if (!rows[0]) return res.status(404).json({ error: 'User not found' });
        const result = await accountCapabilities.applyPartnerUpgrade(rows[0], req.body || {});
        const capabilities = await accountCapabilities.resolveCapabilities(rows[0]);
        res.status(result.already ? 200 : 201).json({
            success: true,
            ...result,
            capabilities,
            message: result.stage === 'active'
                ? 'Realtor affiliate is already active on this account.'
                : 'Affiliate application received. Propabridge will review — Affiliate appears in your switcher after approval.',
        });
    } catch (err) {
        console.error('[Upgrade Affiliate]', err.message);
        res.status(err.status || 500).json({ error: err.message || 'Upgrade failed' });
    }
}));

// Legacy alias — same as /upgrade/affiliate
router.post('/upgrade/partner', buyerRoute(async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, email, phone, first_name, last_name, role, kyc_status
             FROM users WHERE id = $1 LIMIT 1`,
            [req.user.id],
        );
        if (!rows[0]) return res.status(404).json({ error: 'User not found' });
        const result = await accountCapabilities.applyPartnerUpgrade(rows[0], req.body || {});
        const capabilities = await accountCapabilities.resolveCapabilities(rows[0]);
        res.status(result.already ? 200 : 201).json({
            success: true,
            ...result,
            capabilities,
            message: result.stage === 'active'
                ? 'Partner is already active on this account.'
                : 'Partner application received. Propabridge will review — Partner appears in your switcher after approval.',
        });
    } catch (err) {
        console.error('[Upgrade Partner]', err.message);
        res.status(err.status || 500).json({ error: err.message || 'Upgrade failed' });
    }
}));

// ─── POST /auth/upgrade/agency ── request Agency workspace (admin approve) ──
router.post('/upgrade/agency', buyerRoute(async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, email, phone, first_name, last_name, role, kyc_status
             FROM users WHERE id = $1 LIMIT 1`,
            [req.user.id],
        );
        if (!rows[0]) return res.status(404).json({ error: 'User not found' });
        const result = await accountCapabilities.requestAgencyUpgrade(rows[0], req.body || {});
        const capabilities = await accountCapabilities.resolveCapabilities(rows[0]);
        res.status(result.already ? 200 : 201).json({
            success: true,
            ...result,
            capabilities,
            message: result.stage === 'active'
                ? 'Agency workspace is already on this account.'
                : 'Agency request received. Ops will review and send an invite to this email.',
        });
    } catch (err) {
        console.error('[Upgrade Agency]', err.message);
        res.status(err.status || 500).json({ error: err.message || 'Upgrade failed' });
    }
}));

// ─── POST /auth/session/partner ── mint growth-funnel opaque token (legacy path)
router.post('/session/partner', buyerRoute(async (req, res) => {
    try {
        const minted = await accountCapabilities.mintPartnerSession(
            req.user.id,
            req.get('user-agent'),
        );
        if (!minted) {
            return res.status(403).json({
                error: 'No affiliate capability on this account. Apply at propabridge.com/affiliate or wait for admin approval.',
            });
        }
        res.json({ success: true, ...minted });
    } catch (err) {
        console.error('[Session Partner]', err.message);
        res.status(500).json({ error: 'Failed to open affiliate session' });
    }
}));

// ─── POST /auth/session/affiliate ── mint affiliate opaque token from user JWT ──
router.post('/session/affiliate', buyerRoute(async (req, res) => {
    try {
        const minted = await accountCapabilities.mintPartnerSession(
            req.user.id,
            req.get('user-agent'),
        );
        if (!minted) {
            return res.status(403).json({
                error: 'No affiliate capability on this account. Apply at propabridge.com/affiliate or wait for admin approval.',
            });
        }
        res.json({ success: true, ...minted });
    } catch (err) {
        console.error('[Session Affiliate]', err.message);
        res.status(500).json({ error: 'Failed to open affiliate session' });
    }
}));

// ─── POST /auth/session/agency ── mint agency opaque token from membership ──
router.post('/session/agency', buyerRoute(async (req, res) => {
    try {
        const agencyId = req.body?.agency_id || req.body?.agencyId;
        if (!agencyId) {
            return res.status(400).json({ error: 'agency_id is required' });
        }
        const minted = await accountCapabilities.mintAgencySession(
            req.user.id,
            agencyId,
            req.get('user-agent'),
        );
        if (!minted) {
            return res.status(403).json({
                error: 'No agency workspace membership for this account.',
            });
        }
        res.json({ success: true, ...minted });
    } catch (err) {
        console.error('[Session Agency]', err.message);
        res.status(500).json({ error: 'Failed to open agency session' });
    }
}));

// ─── GET /auth/profile ── PRIVATE (proxy secret + buyer role) ───────────────
router.get('/profile', buyerRoute(async (req, res) => {
    try {
        const userId = req.user.id;
        const result = await pool.query(
            `SELECT id, first_name, last_name, email, phone, location, profile_picture, role, kyc_status, kyc_document, preferences, status, oauth_provider, created_at, updated_at
             FROM users WHERE id = $1 LIMIT 1`,
            [userId]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }
        res.json({
            success: true,
            user: result.rows[0]
        });
    } catch (err) {
        console.error('[GET Profile]', err.message);
        res.status(500).json({ error: 'Failed to retrieve profile' });
    }
}));

// ─── PUT /auth/profile ────────────────────────────────────────────────────────
// ─── PUT /auth/profile ── PRIVATE ───────────────────────────────────────────
router.put('/profile', buyerRoute(async (req, res) => {
    try {
        const userId = req.user.id;
        const { firstName, lastName, phone, location, preferences, kycDocument } = req.body;

        const fields = [];
        const values = [];
        let index = 1;

        if (firstName !== undefined) {
            fields.push(`first_name = $${index++}`);
            values.push(firstName);
        }
        if (lastName !== undefined) {
            fields.push(`last_name = $${index++}`);
            values.push(lastName);
        }
        if (phone !== undefined) {
            fields.push(`phone = $${index++}`);
            values.push(phone);
        }
        if (location !== undefined) {
            fields.push(`location = $${index++}`);
            values.push(location);
        }
        if (preferences !== undefined) {
            fields.push(`preferences = $${index++}::jsonb`);
            values.push(JSON.stringify(preferences));
        }
        if (kycDocument !== undefined) {
            fields.push(`kyc_document = $${index++}::jsonb`);
            values.push(JSON.stringify(kycDocument));
            fields.push(`kyc_status = $${index++}`);
            values.push('pending');
        }

        if (fields.length === 0) {
            return res.json({ success: true, message: 'No fields to update' });
        }

        fields.push('updated_at = NOW()');
        values.push(userId);

        await pool.query(
            `UPDATE users
             SET ${fields.join(', ')}
             WHERE id = $${index}`,
            values
        );

        res.json({ success: true, message: 'Profile updated successfully' });
    } catch (err) {
        console.error('[PUT Profile]', err.message);
        res.status(500).json({ error: 'Failed to update profile' });
    }
}));

// ─── DELETE /auth/profile ─────────────────────────────────────────────────────
// ─── DELETE /auth/profile ── PRIVATE ───────────────────────────────────────
router.delete('/profile', buyerRoute(async (req, res) => {
    try {
        const userId = req.user.id;
        await pool.query('DELETE FROM users WHERE id = $1', [userId]);
        res.json({ success: true, message: 'Account deleted successfully' });
    } catch (err) {
        console.error('[DELETE Profile]', err.message);
        res.status(500).json({ error: 'Failed to delete account' });
    }
}));

// ─── POST /auth/change-password ───────────────────────────────────────────────
// ─── POST /auth/change-password ── PRIVATE ─────────────────────────────────
router.post('/change-password', buyerRoute(async (req, res) => {
    try {
        const userId = req.user.id;
        const { currentPassword, newPassword } = req.body;

        if (!currentPassword || !newPassword) {
            return res.status(400).json({ error: 'Current and new password are required' });
        }

        const userResult = await pool.query('SELECT password_hash FROM users WHERE id = $1 LIMIT 1', [userId]);
        if (userResult.rows.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }

        const user = userResult.rows[0];
        if (!user.password_hash) {
            return res.status(400).json({ error: 'OAuth users do not have a password' });
        }

        const valid = await bcrypt.compare(currentPassword, user.password_hash);
        if (!valid) {
            return res.status(401).json({ error: 'Invalid current password' });
        }

        const newHash = await bcrypt.hash(newPassword, 12);
        await pool.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [newHash, userId]);

        res.json({ success: true, message: 'Password updated successfully' });
    } catch (err) {
        console.error('[Change Password]', err.message);
        res.status(500).json({ error: 'Failed to update password' });
    }
}));

// ─── POST /auth/avatar ───────────────────────────────────────────────────────
// ─── POST /auth/avatar ── PRIVATE ───────────────────────────────────────────
router.post('/avatar', buyerRoute(avatarUpload.single('avatar'), async (req, res) => {
    try {
        const userId = req.user.id;

        if (!req.file) {
            return res.status(400).json({ error: 'No image file provided' });
        }

        let avatarUrl;

        if (uploadToCDN) {
            // Production path: upload to GCS CDN
            avatarUrl = await uploadToCDN(
                req.file.buffer,
                req.file.mimetype,
                'avatars/'
            );
        } else {
            // Dev fallback: store as base64 data URL (in-memory DB only)
            const b64 = req.file.buffer.toString('base64');
            avatarUrl = `data:${req.file.mimetype};base64,${b64}`;
        }

        await pool.query(
            'UPDATE users SET profile_picture = $1, updated_at = NOW() WHERE id = $2',
            [avatarUrl, userId]
        );

        res.json({ success: true, avatar_url: avatarUrl });
    } catch (err) {
        console.error('[POST Avatar]', err.message);
        res.status(500).json({ error: 'Failed to upload avatar' });
    }
}));

// ─── POST /auth/forgot-password ── PRIVATE (proxy-secret only) ──────────────────
router.post('/forgot-password', proxyRoute(async (req, res) => {
    try {
        const { email } = req.body;
        if (!email) {
            return res.status(400).json({ error: 'Email is required' });
        }

        const emailLower = email.toLowerCase().trim();
        const userResult = await pool.query(
            'SELECT id, email, first_name, last_name FROM users WHERE email = $1 LIMIT 1',
            [emailLower]
        );

        if (userResult.rows.length === 0) {
            // Return 200/success to prevent user enumeration
            console.log(`[Forgot Password] Requested for non-existent email: ${emailLower}`);
            return res.json({ success: true, message: 'If the email exists, a reset link has been sent.' });
        }

        const user = userResult.rows[0];
        // Generate secure random token
        const rawToken = crypto.randomBytes(32).toString('hex');
        const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');
        
        // Expiration: 1 hour from now
        const expires = new Date();
        expires.setHours(expires.getHours() + 1);

        // Update database
        await pool.query(
            'UPDATE users SET reset_password_token = $1, reset_password_expires = $2, updated_at = NOW() WHERE id = $3',
            [hashedToken, expires, user.id]
        );

        const dashboardBase = (req.body.dashboardUrl || process.env.DASHBOARD_PUBLIC_URL || 'http://localhost:3000').trim().replace(/\/+$/, '');
        const resetLink = `${dashboardBase}/reset-password?token=${rawToken}&email=${encodeURIComponent(user.email)}`;

        if (!hasEmailProvider()) {
            console.warn(`
============================================================
[EMAIL NOT CONFIGURED] Password reset token created but not emailed.
To: ${user.email}
Name: ${user.first_name || ''} ${user.last_name || ''}
Link: ${resetLink}
Set RESEND_API_KEY / SENDGRID_API_KEY / SMTP_HOST to send mail.
============================================================
            `);
            if (process.env.NODE_ENV === 'production' && process.env.ALLOW_EMAIL_MOCK !== 'true') {
                return res.status(503).json({
                    error: 'Password reset email is not configured (RESEND / SENDGRID / SMTP). Token was not emailed.',
                    configured: false,
                });
            }
        } else {
            const name = `${user.first_name || ''} ${user.last_name || ''}`.trim() || 'there';
            await sendEmail({
                to: user.email,
                subject: 'Reset your Propabridge password',
                text: `Hi ${name},\n\nReset your password using this link (expires in 1 hour):\n${resetLink}\n\nIf you did not request this, ignore this email.\n`,
                html: `<p>Hi ${name},</p><p>Reset your password using this link (expires in 1 hour):</p><p><a href="${resetLink}">${resetLink}</a></p><p>If you did not request this, ignore this email.</p>`,
            });
        }

        res.json({
            success: true,
            message: 'If the email exists, a reset link has been sent.'
        });
    } catch (err) {
        console.error('[Forgot Password Error]', err.message);
        res.status(500).json({ error: 'Failed to process forgot password request' });
    }
}));

// ─── POST /auth/reset-password ── PRIVATE (proxy-secret only) ───────────────────
router.post('/reset-password', proxyRoute(async (req, res) => {
    try {
        const { email, token, newPassword } = req.body;
        if (!email || !token || !newPassword) {
            return res.status(400).json({ error: 'Email, token, and new password are required' });
        }

        if (newPassword.length < 6) {
            return res.status(400).json({ error: 'Password must be at least 6 characters' });
        }

        const emailLower = email.toLowerCase().trim();
        const userResult = await pool.query(
            'SELECT id, reset_password_token, reset_password_expires FROM users WHERE email = $1 LIMIT 1',
            [emailLower]
        );

        if (userResult.rows.length === 0) {
            return res.status(400).json({ error: 'Invalid email or expired/invalid token' });
        }

        const user = userResult.rows[0];

        if (!user.reset_password_token || !user.reset_password_expires) {
            return res.status(400).json({ error: 'No active password reset request found for this user' });
        }

        // Check expiration
        const now = new Date();
        const expiresAt = new Date(user.reset_password_expires);
        if (now > expiresAt) {
            return res.status(400).json({ error: 'Reset token has expired' });
        }

        // Compare hashed token
        const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
        if (hashedToken !== user.reset_password_token) {
            return res.status(400).json({ error: 'Invalid reset token' });
        }

        // Hash new password and update user
        const passwordHash = await bcrypt.hash(newPassword, 10);
        await pool.query(
            `UPDATE users 
             SET password_hash = $1, 
                 reset_password_token = NULL, 
                 reset_password_expires = NULL, 
                 updated_at = NOW() 
             WHERE id = $2`,
            [passwordHash, user.id]
        );

        console.log(`[Reset Password] Password reset successfully for user: ${emailLower}`);

        res.json({
            success: true,
            message: 'Password reset successfully.'
        });
    } catch (err) {
        console.error('[Reset Password Error]', err.message);
        res.status(500).json({ error: 'Failed to reset password' });
    }
}));

module.exports = router;
