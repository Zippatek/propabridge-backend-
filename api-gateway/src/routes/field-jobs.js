/**
 * Field Jobs admin + public evidence routes.
 *
 * Admin (mounted at /admin/field-jobs): x-admin-token required
 * Public (mounted at /field-jobs/public): tokenized evidence upload
 */

const express = require('express');
const fieldJobs = require('../services/fieldJobs');

const adminRouter = express.Router();
const publicRouter = express.Router();

const ADMIN_TOKEN = process.env.ADMIN_BACKEND_TOKEN || 'supersecret-admin-token';

function verifyAdminRole(req, res, next) {
    const adminToken = req.headers['x-admin-token'];
    if (!adminToken || adminToken !== ADMIN_TOKEN) {
        return res.status(403).json({ success: false, message: 'Forbidden. Admin role required.' });
    }
    next();
}

function errStatus(err, fallback = 500) {
    return err && err.status ? err.status : fallback;
}

function dashboardBaseFromReq(req) {
    const fromBody = req.body && req.body.publicBaseUrl;
    // Env (FIELD_JOBS_PUBLIC_BASE / DASHBOARD_PUBLIC_URL) wins over body/host
    // when the candidate is 0.0.0.0 / localhost / private — see resolvePublicBase.
    return fieldJobs.resolvePublicBase(fromBody ? String(fromBody) : '');
}

// ─── Admin ───────────────────────────────────────────────────────────────────

adminRouter.get('/vendors', verifyAdminRole, async (req, res) => {
    try {
        const role = req.query.role ? String(req.query.role) : undefined;
        const items = await fieldJobs.listVendors({ role, activeOnly: req.query.all !== '1' });
        res.json({ items });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

adminRouter.post('/vendors', verifyAdminRole, async (req, res) => {
    try {
        const { name, phone, role, notes } = req.body || {};
        const vendor = await fieldJobs.createVendor({ name, phone, role, notes });
        res.status(201).json({ vendor });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

adminRouter.get('/', verifyAdminRole, async (req, res) => {
    try {
        const items = await fieldJobs.listJobs({
            listingId: req.query.listingId,
            status: req.query.status,
            limit: req.query.limit,
        });
        res.json({ items });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

adminRouter.get('/:id', verifyAdminRole, async (req, res) => {
    try {
        const job = await fieldJobs.getJobById(req.params.id);
        if (!job) return res.status(404).json({ error: 'Job not found' });
        const evidenceUrl = fieldJobs.publicEvidenceUrl(job.evidenceToken, dashboardBaseFromReq(req));
        res.json({ job, evidenceUrl });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

adminRouter.post('/', verifyAdminRole, async (req, res) => {
    try {
        const { listingId, kind, notes, vendorName, vendorPhone, vendorId, createdBy } = req.body || {};
        if (!listingId) return res.status(400).json({ error: 'listingId required' });
        const job = await fieldJobs.createJob({
            listingId,
            kind,
            notes,
            vendorName,
            vendorPhone,
            vendorId,
            createdBy: createdBy || 'admin',
        });
        const evidenceUrl = fieldJobs.publicEvidenceUrl(job.evidenceToken, dashboardBaseFromReq(req));
        res.status(201).json({ job, evidenceUrl });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

adminRouter.post('/:id/assign', verifyAdminRole, async (req, res) => {
    try {
        const { vendorId, vendorName, vendorPhone, notes, sendWhatsApp = true, publicBaseUrl } =
            req.body || {};
        const result = await fieldJobs.assignJob(req.params.id, {
            vendorId,
            vendorName,
            vendorPhone,
            notes,
            sendWhatsApp,
            baseUrl: publicBaseUrl || dashboardBaseFromReq(req),
        });
        const evidenceUrl = fieldJobs.publicEvidenceUrl(
            result.job.evidenceToken,
            publicBaseUrl || dashboardBaseFromReq(req),
        );
        res.json({
            job: result.job,
            evidenceUrl,
            whatsapp: result.dispatch
                ? {
                      ok: result.dispatch.ok,
                      mock: result.dispatch.mock || false,
                      messageId: result.dispatch.messageId || null,
                      error: result.dispatch.error || null,
                      warning: result.dispatch.warning || null,
                  }
                : null,
        });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

adminRouter.post('/:id/resend-whatsapp', verifyAdminRole, async (req, res) => {
    try {
        const job = await fieldJobs.getJobById(req.params.id);
        if (!job) return res.status(404).json({ error: 'Job not found' });
        if (!job.vendorPhone) {
            return res.status(400).json({ error: 'Assign a vendor with phone before sending WhatsApp' });
        }
        const dispatch = await fieldJobs.dispatchWhatsApp(job, {
            baseUrl: (req.body && req.body.publicBaseUrl) || dashboardBaseFromReq(req),
        });
        res.json({
            job: dispatch.job,
            evidenceUrl: dispatch.evidenceUrl,
            whatsapp: {
                ok: dispatch.ok,
                mock: dispatch.mock || false,
                messageId: dispatch.messageId || null,
                error: dispatch.error || null,
                warning: dispatch.warning || null,
            },
        });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

adminRouter.post('/:id/redo', verifyAdminRole, async (req, res) => {
    try {
        const { job } = await fieldJobs.requestRedo(req.params.id, {
            notes: req.body && req.body.notes,
        });
        res.json({ job });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

adminRouter.patch('/:id', verifyAdminRole, async (req, res) => {
    try {
        const { status, notes, issueCertificate, overrideEvidenceGate } = req.body || {};
        const result = await fieldJobs.updateJobStatus(req.params.id, {
            status,
            notes,
            issueCertificate,
            overrideEvidenceGate,
        });
        res.json({
            job: result.job,
            issueCertificate: result.issueCertificate,
            qa_gate: result.qa_gate || null,
        });
    } catch (err) {
        // The evidence gate rejects with 422 + a machine-readable code so the
        // dashboard can offer the explicit override instead of a bare failure.
        if (err.code === 'qa_evidence_required') {
            return res.status(422).json({ error: err.message, code: err.code, qa_gate: err.gate });
        }
        res.status(errStatus(err)).json({ error: err.message });
    }
});

// ─── Public (tokenized) ──────────────────────────────────────────────────────

publicRouter.get('/:token', async (req, res) => {
    try {
        const job = await fieldJobs.getJobByToken(req.params.token);
        if (!job) return res.status(404).json({ error: 'Job not found' });
        // Do not expose admin notes wholesale beyond vendor-facing fields
        res.json({
            token: job.evidenceToken,
            status: job.status,
            kind: job.kind,
            tier: job.tier,
            title: job.titleSnapshot,
            address: job.addressSnapshot,
            listingId: job.listingId,
            propertyId: job.propertyId,
            vendorName: job.vendorName,
            checklist: job.checklist,
            evidence: (job.evidence || []).map((e) => ({
                kind: e.kind,
                url: e.url && String(e.url).startsWith('data:') ? null : e.url,
                hasImage: Boolean(e.url),
                lat: e.lat,
                lng: e.lng,
                uploadedAt: e.uploadedAt,
            })),
            evidenceCount: job.evidenceCount,
            closed: ['cancelled', 'qa_pass'].includes(job.status),
            submitted: job.status === 'submitted' || job.status === 'qa_pass',
        });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

publicRouter.post('/:token/evidence', async (req, res) => {
    try {
        const { kind, imageDataUrl, lat, lng, accuracyM } = req.body || {};
        const job = await fieldJobs.addEvidence(req.params.token, {
            kind,
            imageDataUrl,
            lat,
            lng,
            accuracyM,
        });
        res.status(201).json({
            ok: true,
            evidenceCount: job.evidenceCount,
            checklist: job.checklist,
            status: job.status,
        });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

publicRouter.patch('/:token/checklist', async (req, res) => {
    try {
        const job = await fieldJobs.updateChecklist(req.params.token, req.body && req.body.checklist);
        res.json({ ok: true, checklist: job.checklist, status: job.status });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

publicRouter.post('/:token/submit', async (req, res) => {
    try {
        const job = await fieldJobs.submitJob(req.params.token, {
            notes: req.body && req.body.notes,
        });
        res.json({ ok: true, job: { id: job.id, status: job.status, submittedAt: job.submittedAt } });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

module.exports = { adminRouter, publicRouter };
