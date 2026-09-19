/**
 * Paid Property Verification orders.
 *
 * Public:
 *   POST /verification-orders
 *   GET  /verification-orders/public/:publicId
 *   POST /verification-orders/:publicId/pay
 *   POST /verification-orders/:publicId/media
 *   POST /verification-orders/:publicId/request-l2
 *   POST /verification-orders/:publicId/feedback
 *   GET  /verification-orders/:publicId/feedback
 *   POST /verification-orders/webhooks/paystack
 *
 * Admin / ADK:
 *   GET    /admin/verification-orders
 *   GET    /admin/verification-orders/sprint
 *   GET    /admin/verification-orders/feedback
 *   PUT    /admin/verification-sprint
 *   GET    /admin/verification-orders/:id
 *   PATCH  /admin/verification-orders/:id
 *   POST   /admin/verification-orders/:id/mark-paid
 *   POST   /admin/verification-orders/:id/run-checks
 *   POST   /admin/verification-orders/:id/send-report
 *   POST   /admin/verification-orders/:id/quote
 *   POST   /admin/verification-orders/:id/request-l2
 */

const express = require('express');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const svc = require('../services/verification-orders');
const { verifyWebhookSignature } = require('../services/paystack');
const { applyChargeSuccess } = require('../services/paystack-dispatch');
const { verifyFirebaseToken } = require('../middleware/auth');

const publicRouter = express.Router();
const adminRouter = express.Router();

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';
const ADK_SECRET =
    process.env.ADK_INTERNAL_SECRET || process.env.CRON_SECRET || 'propa_cron_secret_v1';

function requireAdmin(req, res, next) {
    if (req.headers['x-admin-token'] === ADMIN_TOKEN) return next();
    return res.status(401).json({ error: 'Unauthorized' });
}

function requireAdkOrAdmin(req, res, next) {
    const tok = req.headers['x-admin-token'] || req.headers['x-adk-secret'];
    if (tok === ADMIN_TOKEN || tok === ADK_SECRET) return next();
    return res.status(401).json({ error: 'Unauthorized' });
}

function requireCustomerOrAdk(req, res, next) {
    const tok = req.headers['x-admin-token'] || req.headers['x-adk-secret'];
    if (tok === ADMIN_TOKEN || tok === ADK_SECRET) return next();
    return verifyFirebaseToken(req, res, next);
}

const feedbackLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many feedback submissions. Try again later.' },
    validate: { xForwardedForHeader: false, trustProxy: false, keyGeneratorIpFallback: false },
    keyGenerator: (req) => req.ip || 'anonymous',
});

const mediaUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 12 * 1024 * 1024, files: 8 },
});

function maybeMultipartFiles(req, res, next) {
    const ct = String(req.headers['content-type'] || '');
    if (ct.includes('multipart/form-data')) {
        return mediaUpload.array('files', 8)(req, res, next);
    }
    return next();
}

function verifyPaystackSignature(req) {
    const signature = req.headers['x-paystack-signature'];
    const raw = Buffer.isBuffer(req.rawBody)
        ? req.rawBody
        : Buffer.from(JSON.stringify(req.body || {}));
    return verifyWebhookSignature(raw, signature);
}

publicRouter.post('/', async (req, res) => {
    try {
        const { row, missing } = await svc.createOrUpdateIntake(req.body || {});
        // A web form is business-initiated WhatsApp contact: use an approved
        // utility template asynchronously so form latency stays predictable.
        if (row && row.source === 'web' && !row.whatsapp_initial_sent_at) {
            setImmediate(() => svc.sendStartAcknowledgement(row).catch((err) =>
                console.error('[verification-orders] initial WhatsApp acknowledgement:', err.message)
            ));
        }
        const prompt = svc.intakePrompt(missing, row);
        const includeReport = Boolean(row && (row.report_text || row.report_json));
        res.status(201).json({
            ok: true,
            order: svc.customerSafeOrder(row, { includeReport: true }),
            missing,
            prompt,
            payment_how_to: missing.length === 0 ? svc.paymentHowTo(row) : null,
            report_text: includeReport ? row.report_text : null,
        });
    } catch (err) {
        if (err && err.status === 404) {
            return res.status(404).json({ error: 'Job not found' });
        }
        console.error('[verification-orders] POST failed:', err.message);
        res.status(500).json({ error: 'Could not start verification job' });
    }
});

publicRouter.get('/mine', requireCustomerOrAdk, async (req, res) => {
    try {
        const email = (req.user && req.user.email) || req.query.email;
        const phone = (req.user && req.user.phone) || req.query.phone;
        const rows = await svc.listOrdersForContact({ email, phone, limit: 50 });
        const orders = [];
        for (const row of rows) {
            const order = svc.customerSafeOrder(row, { includeReport: true });
            try {
                const fb = await svc.getL1Feedback(row.public_id);
                if (fb) order.l1_feedback = { ...svc.l1FeedbackPublicSummary(fb), comment: fb.comment || null };
            } catch (fbErr) {
                console.warn('[verification-orders] l1 feedback mine:', fbErr.message);
            }
            orders.push(order);
        }
        res.json({
            ok: true,
            orders,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

publicRouter.get('/public/:publicId', async (req, res) => {
    try {
        let row = await svc.getByPublicId(req.params.publicId);
        if (!row) return res.status(404).json({ error: 'Report not found' });
        
        // Auto-claim the anonymous report if a logged-in user views it
        const viewerEmail = req.query.email;
        if (viewerEmail && !row.contact_email && !row.contact_phone) {
            const { pool } = require('../config/database');
            await pool.query(
                'UPDATE verification_orders SET contact_email = $1 WHERE id = $2 AND contact_email IS NULL',
                [viewerEmail, row.id]
            );
            row.contact_email = viewerEmail;
        }
        const includeReport = ['report_ready', 'delivered', 'needs_human', 'in_progress', 'paid'].includes(
            row.status
        );
        const order = svc.customerSafeOrder(row, { includeReport });
        try {
            const fb = await svc.getL1Feedback(row.public_id);
            if (fb) order.l1_feedback = svc.l1FeedbackPublicSummary(fb);
        } catch (fbErr) {
            console.warn('[verification-orders] l1 feedback attach:', fbErr.message);
        }
        res.json({
            ok: true,
            order,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

publicRouter.post('/webhooks/paystack', async (req, res) => {
    try {
        if (!verifyPaystackSignature(req)) {
            return res.status(401).send('invalid signature');
        }
        res.sendStatus(200);
        const event = req.body || {};
        if (event.event !== 'charge.success') return;
        await applyChargeSuccess(event.data);
    } catch (err) {
        console.error('[verification-orders] paystack webhook:', err.message);
        if (!res.headersSent) res.sendStatus(200);
    }
});

publicRouter.post('/:publicId/pay', async (req, res) => {
    try {
        const row = await svc.getByPublicId(req.params.publicId);
        if (!row) return res.status(404).json({ error: 'Job not found' });
        const updated = await svc.initializePayment(row, {
            email: req.body && req.body.email,
            product: req.body && req.body.product === 'l2' ? 'l2' : 'l1',
        });
        res.json({
            ok: true,
            order: svc.customerSafeOrder(updated),
            payment_how_to: svc.paymentHowTo(updated),
            paystack_configured: svc.paystackConfigured(),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

publicRouter.post('/:publicId/media', requireCustomerOrAdk, maybeMultipartFiles, async (req, res) => {
    try {
        const files = Array.isArray(req.files) ? req.files : [];
        const body = req.body || {};
        const mediaUrls = Array.isArray(body.media_urls)
            ? body.media_urls
            : body.media_urls
              ? [body.media_urls]
              : [];
        const documentUrls = Array.isArray(body.document_urls)
            ? body.document_urls
            : body.document_urls
              ? [body.document_urls]
              : [];
        if (!files.length && !mediaUrls.length && !documentUrls.length) {
            return res.status(400).json({ error: 'Upload a photo or document' });
        }
        const row = await svc.attachPortalEvidence(req.params.publicId, {
            files,
            mediaUrls,
            documentUrls,
            source: 'dashboard',
            contactEmail: (req.user && (req.user.email || req.body && req.body.email)) || null,
        });
        res.json({
            ok: true,
            order: svc.customerSafeOrder(row, { includeReport: true }),
            attached: files.length + mediaUrls.length + documentUrls.length,
        });
    } catch (err) {
        if (err && err.status === 404) {
            return res.status(404).json({ error: 'Report not found' });
        }
        console.error('[verification-orders] media attach failed:', err.message);
        res.status(500).json({ error: 'Could not attach files' });
    }
});

publicRouter.post('/:publicId/feedback', feedbackLimiter, async (req, res) => {
    try {
        const row = await svc.saveL1Feedback(req.params.publicId, req.body || {});
        res.status(201).json({
            ok: true,
            feedback: svc.l1FeedbackPublicSummary(row),
        });
    } catch (err) {
        if (err && err.status) {
            return res.status(err.status).json({ error: err.message });
        }
        console.error('[verification-orders] feedback save:', err.message);
        res.status(500).json({ error: 'Could not save feedback' });
    }
});

publicRouter.get('/:publicId/feedback', async (req, res) => {
    try {
        const existing = await svc.getByPublicId(req.params.publicId);
        if (!existing) return res.status(404).json({ error: 'Job not found' });
        const fb = await svc.getL1Feedback(existing.public_id);
        res.json({
            ok: true,
            submitted: Boolean(fb),
            feedback: svc.l1FeedbackPublicSummary(fb),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

publicRouter.post('/:publicId/request-l2', requireCustomerOrAdk, async (req, res) => {
    try {
        const existing = await svc.getByPublicId(req.params.publicId);
        if (!existing) return res.status(404).json({ error: 'Job not found' });
        const result = await svc.requestL2(existing, {
            createdBy: (req.user && (req.user.email || req.user.id)) || 'dashboard',
        });
        res.json({
            ok: true,
            reused: result.reused,
            field_job_id: result.field_job_id,
            order: svc.customerSafeOrder(result.row || existing, { includeReport: true }),
        });
    } catch (err) {
        console.error('[verification-orders] customer request-l2:', err.message);
        res.status(err.status || 500).json({ error: err.message || 'Could not request L2 On-site' });
    }
});

publicRouter.patch('/:publicId', async (req, res) => {
    try {
        const existing = await svc.getByPublicId(req.params.publicId);
        if (!existing) return res.status(404).json({ error: 'Job not found' });
        if (!['intake', 'quoted'].includes(existing.status)) {
            return res.status(409).json({ error: 'Job is no longer in intake' });
        }
        const { row, missing } = await svc.createOrUpdateIntake({
            ...(req.body || {}),
            public_id: existing.public_id,
        });
        res.json({
            ok: true,
            order: svc.customerSafeOrder(row),
            missing,
            prompt: svc.intakePrompt(missing, row),
            payment_how_to: missing.length === 0 ? svc.paymentHowTo(row) : null,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

adminRouter.get('/sprint', requireAdkOrAdmin, async (_req, res) => {
    try {
        const metrics = await svc.sprintMetrics();
        res.json({ ok: true, ...metrics });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

adminRouter.get('/feedback', requireAdkOrAdmin, async (req, res) => {
    try {
        const rows = await svc.listL1Feedback({ limit: req.query.limit });
        res.json({ ok: true, count: rows.length, feedback: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

adminRouter.put('/sprint', requireAdmin, async (req, res) => {
    try {
        const settings = await svc.updateSprintSettings(req.body || {}, 'admin');
        const metrics = await svc.sprintMetrics();
        res.json({ ok: true, settings, ...metrics });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Cloud Scheduler calls this every five minutes. It intentionally has no
// in-process timer: instances can scale to zero or duplicate timers under load.
adminRouter.post('/automation/sweep', requireAdkOrAdmin, async (_req, res) => {
    try {
        res.json(await svc.sweepWhatsAppAutomation());
    } catch (err) {
        console.error('[verification-orders] automation sweep:', err.message);
        res.status(500).json({ ok: false, error: err.message });
    }
});

adminRouter.post('/:id/whatsapp-inbound', requireAdkOrAdmin, async (req, res) => {
    try {
        const row = await svc.noteWhatsAppInbound(req.params.id);
        if (!row) return res.status(404).json({ error: 'Not found' });
        res.json({ ok: true, data: row });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

adminRouter.post('/:id/escalate', requireAdkOrAdmin, async (req, res) => {
    try {
        const row = await svc.markNeedsHuman(req.params.id, req.body && req.body.reason);
        if (!row) return res.status(404).json({ error: 'Not found' });
        res.json({ ok: true, data: row });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

adminRouter.post('/:id/send-start', requireAdkOrAdmin, async (req, res) => {
    try {
        const existing = (await svc.getById(req.params.id)) || (await svc.getByPublicId(req.params.id));
        if (!existing) return res.status(404).json({ error: 'Not found' });
        const result = await svc.sendStartAcknowledgement(existing, { force: true });
        res.json({ ok: result.ok, sent: result.ok, status: result.status, send_error: result.error, data: result.row || existing });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

adminRouter.get('/', requireAdkOrAdmin, async (req, res) => {
    try {
        const rows = await svc.listOrders({
            status: req.query.status,
            source: req.query.source,
            q: req.query.q,
            limit: req.query.limit,
        });
        res.json({
            ok: true,
            count: rows.length,
            data: rows,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

adminRouter.get('/by-phone/:phone', requireAdkOrAdmin, async (req, res) => {
    try {
        const row = await svc.findActiveByPhone(req.params.phone);
        res.json({ ok: true, order: row || null });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

adminRouter.get('/:id', requireAdkOrAdmin, async (req, res) => {
    try {
        const row =
            (await svc.getById(req.params.id)) || (await svc.getByPublicId(req.params.id));
        if (!row) return res.status(404).json({ error: 'Not found' });
        res.json({ ok: true, data: row, customer: svc.customerSafeOrder(row, { includeReport: true }) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

adminRouter.patch('/:id', requireAdkOrAdmin, async (req, res) => {
    try {
        const existing =
            (await svc.getById(req.params.id)) || (await svc.getByPublicId(req.params.id));
        if (!existing) return res.status(404).json({ error: 'Not found' });
        if (req.body && (req.body.location_text || req.body.buyer_type || req.body.media_urls)) {
            const { row } = await svc.createOrUpdateIntake({
                ...(req.body || {}),
                public_id: existing.public_id,
            });
            const patched = await svc.adminPatch(row.id, req.body || {});
            return res.json({ ok: true, data: patched || row });
        }
        const row = await svc.adminPatch(existing.id, req.body || {});
        if (!row) return res.status(404).json({ error: 'Not found' });
        res.json({ ok: true, data: row });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

adminRouter.post('/:id/quote', requireAdkOrAdmin, async (req, res) => {
    try {
        const existing =
            (await svc.getById(req.params.id)) || (await svc.getByPublicId(req.params.id));
        if (!existing) return res.status(404).json({ error: 'Not found' });
        let row = await svc.applyQuote(existing);
        if (row.quote_type === 'standard') {
            row = await svc.initializePayment(row, { email: req.body && req.body.email });
        }
        res.json({
            ok: true,
            data: row,
            customer: svc.customerSafeOrder(row),
            payment_how_to: svc.paymentHowTo(row),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

adminRouter.post('/:id/mark-paid', requireAdmin, async (req, res) => {
    try {
        const existing =
            (await svc.getById(req.params.id)) || (await svc.getByPublicId(req.params.id));
        if (!existing) return res.status(404).json({ error: 'Not found' });
        const row = await svc.markPaid(existing, {
            by: (req.body && req.body.by) || 'admin',
            note: req.body && req.body.note,
            provider: (req.body && req.body.provider) || 'manual',
        });
        setImmediate(() => {
            svc.runChecksAndMaybeReport(row)
                .then((ready) => svc.sendReport(ready))
                .catch((e) =>
                    console.error('[verification-orders] checks after mark-paid:', e.message)
                );
        });
        res.json({ ok: true, data: row });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

adminRouter.post('/:id/run-checks', requireAdkOrAdmin, async (req, res) => {
    try {
        const existing =
            (await svc.getById(req.params.id)) || (await svc.getByPublicId(req.params.id));
        if (!existing) return res.status(404).json({ error: 'Not found' });
        const row = await svc.runChecksAndMaybeReport(existing);
        res.json({
            ok: true,
            data: row,
            customer: svc.customerSafeOrder(row, { includeReport: true }),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

adminRouter.post('/:id/request-l2', requireAdkOrAdmin, async (req, res) => {
    try {
        const existing =
            (await svc.getById(req.params.id)) || (await svc.getByPublicId(req.params.id));
        if (!existing) return res.status(404).json({ error: 'Not found' });
        const result = await svc.requestL2(existing, {
            createdBy: (req.body && req.body.by) || 'admin',
            vendorName: req.body && req.body.vendor_name,
            vendorPhone: req.body && req.body.vendor_phone,
        });
        res.json({
            ok: true,
            reused: result.reused,
            field_job_id: result.field_job_id,
            capture_token: result.capture_token,
            listing_id: result.listing_id || svc.l2ListingId(existing.public_id),
            data: result.row,
            field_job: result.field_job || null,
            capture: result.capture
                ? { token: result.capture.token, status: result.capture.status, listingId: result.capture.listingId }
                : null,
        });
    } catch (err) {
        console.error('[verification-orders] request-l2:', err.message);
        res.status(err.status || 500).json({ error: err.message || 'Could not queue L2 On-site' });
    }
});

adminRouter.post('/:id/send-report', requireAdkOrAdmin, async (req, res) => {
    try {
        const existing =
            (await svc.getById(req.params.id)) || (await svc.getByPublicId(req.params.id));
        if (!existing) return res.status(404).json({ error: 'Not found' });
        const result = await svc.sendReport(existing, { force: Boolean(req.body && req.body.force) });
        res.json({
            ok: true,
            sent: result.sent,
            send_error: result.sendError,
            data: result.row,
            customer: svc.customerSafeOrder(result.row, { includeReport: true }),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = { publicRouter, adminRouter };
