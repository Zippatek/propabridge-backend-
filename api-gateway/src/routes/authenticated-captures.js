/**
 * Authenticated capture admin + public evidence routes (L2).
 *
 * Admin:  /admin/authenticated-captures
 * Public: /authenticated-captures/public
 */

const express = require('express');
const captures = require('../services/authenticatedCaptures');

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

function publicCertFindings(rows) {
    return (rows || [])
        .filter((f) => f && (f.message || f.code))
        .slice(0, 12)
        .map((f) => ({
            label: String(f.code || '')
                .replace(/[._]/g, ' ')
                .replace(/^\w/, (c) => c.toUpperCase()),
            text: f.message || f.code,
            severity: f.severity || 'info',
        }));
}

function publicCertVerdict(cert) {
    const sev = (cert.findingsSummary || []).map((f) => String(f.severity || '').toLowerCase());
    if (sev.includes('block')) return 'High risk';
    if (sev.includes('flag')) return 'Caution';
    if (cert.tier === 'L0') return 'Under review';
    return 'Clear';
}

adminRouter.post('/', verifyAdminRole, async (req, res) => {
    try {
        const { listingId, radiusM, lat, lng, forceNew, requiredShots, propertyType, property_type, createdBy } =
            req.body || {};
        const geofence =
            lat != null && lng != null
                ? { lat, lng, radiusM: radiusM ?? 200 }
                : null;
        const result = await captures.createSession({
            listingId,
            requiredShots,
            propertyType: propertyType || property_type || null,
            geofence,
            createdBy: createdBy || 'verification-os',
            forceNew: !!forceNew,
        });
        res.status(result.reused ? 200 : 201).json(result);
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

adminRouter.get('/', verifyAdminRole, async (req, res) => {
    try {
        const listingId = req.query.listingId ? String(req.query.listingId) : null;
        if (!listingId) {
            return res.status(400).json({ error: 'listingId required' });
        }
        const items = await captures.listForListing(listingId);
        const active = await captures.getActiveForListing(listingId);
        res.json({ items, active });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

/**
 * Push capture shots into property_media + stamp GPS on the property.
 * Safe to re-run (idempotent). Used after uploads and for one-time backfill.
 */
adminRouter.post('/:token/sync-evidence', verifyAdminRole, async (req, res) => {
    try {
        const session = await captures.getByToken(req.params.token);
        if (!session) return res.status(404).json({ error: 'Capture session not found' });
        const result = await captures.syncCaptureEvidenceToProperty(session);
        res.json({
            ok: true,
            capture: captures.summarizeCapture(session),
            sync: result,
        });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

/**
 * Send capture link via WhatsApp (seller/agent).
 * Body: { phone, listingTitle?, publicBaseUrl? }
 */
adminRouter.post('/:token/send-whatsapp', verifyAdminRole, async (req, res) => {
    try {
        const { phone, listingTitle, location, publicBaseUrl, kind, missingLines, agencyEditUrl } =
            req.body || {};
        const result = await captures.notifySellerWhatsApp({
            token: req.params.token,
            phone,
            listingTitle,
            location,
            publicBaseUrl,
            kind: kind || 'invite',
            missingLines,
            agencyEditUrl,
        });
        if (!result.ok) {
            return res.status(502).json(result);
        }
        res.json(result);
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

adminRouter.post('/certificates', verifyAdminRole, async (req, res) => {
    try {
        const cert = await captures.upsertCertificate(req.body || {});
        res.status(201).json({ certificate: cert });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

adminRouter.get('/certificates/:id', verifyAdminRole, async (req, res) => {
    try {
        const cert = await captures.getCertificate(req.params.id);
        if (!cert) return res.status(404).json({ error: 'Not found' });
        res.json({ certificate: cert });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

adminRouter.get('/certificates', verifyAdminRole, async (req, res) => {
    try {
        const listingId = req.query.listingId ? String(req.query.listingId) : null;
        if (!listingId) {
            return res.status(400).json({ error: 'listingId required' });
        }
        const certificate = await captures.getCertificateForListing(listingId);
        res.json({ listingId, certificate });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

/** Public read of an issued VOS certificate (buyer / share link). */
publicRouter.get('/certificates/:id', async (req, res) => {
    try {
        const cert = await captures.getCertificate(req.params.id);
        if (!cert) return res.status(404).json({ error: 'Not found' });
        res.json({
            id: cert.id,
            verdict: publicCertVerdict(cert),
            badge: cert.badge,
            findings: publicCertFindings(cert.findingsSummary),
            issued_at: cert.issuedAt,
            issuer: 'Propabridge',
        });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

publicRouter.get('/:token', async (req, res) => {
    try {
        const session = await captures.getByToken(req.params.token);
        if (!session) return res.status(404).json({ error: 'Capture session not found' });
        let challenge = null;
        if (session.status !== 'complete' && session.status !== 'expired') {
            try {
                challenge = await captures.issueChallenge(req.params.token);
            } catch (e) {
                console.warn('[captures] challenge issue skipped:', e.message);
            }
        }
        const requestedItems = session.requestedItems || null;
        const fields = Array.isArray(requestedItems?.fields) ? requestedItems.fields : [];
        const collectedFields = session.collectedFields || {};
        res.json({
            token: session.token,
            listingId: session.listingId,
            listingTitle: session.listingTitle,
            listingAddress: session.listingAddress,
            status: session.status,
            requiredShots: session.requiredShots,
            shots: session.shots.map((s) => ({
                kind: s.kind,
                capturedAt: s.capturedAt,
                geofenceOk: s.antiSpoof?.geofenceOk,
                hasUrl: captures.isRealEvidenceUrl(s.url),
            })),
            geofence: session.geofence
                ? { radiusM: session.geofence.radiusM, hasCenter: true }
                : null,
            remaining: session.requiredShots.filter(
                (k) => !session.shots.some((s) => s.kind === k),
            ),
            requestedItems,
            fields,
            collectedFields,
            remainingFields: fields
                .filter((f) => !String(collectedFields[f.key] || '').trim())
                .map((f) => f.key),
            purpose: requestedItems?.purpose || 'capture',
            awardL2: requestedItems?.awardL2 !== false && requestedItems?.purpose !== 'needs_info',
            atProperty: requestedItems?.atProperty !== false,
            challenge,
        });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

publicRouter.post('/:token/challenge', async (req, res) => {
    try {
        const challenge = await captures.issueChallenge(req.params.token);
        res.json(challenge);
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

publicRouter.post('/:token/shots', async (req, res) => {
    try {
        const body = req.body || {};
        const result = await captures.addShot(req.params.token, {
            kind: body.kind,
            imageDataUrl: body.imageDataUrl,
            lat: body.lat,
            lng: body.lng,
            accuracyM: body.accuracyM,
            heading: body.heading,
            pictureOfPicture: body.pictureOfPicture,
            livenessOk: body.livenessOk,
            nonce: body.nonce || body.challenge_nonce || null,
        });
        let nextChallenge = null;
        if (!result.complete) {
            try {
                nextChallenge = await captures.issueChallenge(req.params.token);
            } catch { /* ignore */ }
        }
        res.status(201).json({
            ok: true,
            antiSpoofOk: result.antiSpoofOk,
            geofenceOk: result.geofenceOk,
            complete: result.complete,
            remaining: result.remaining,
            awardL2: !captures.sessionIsSupplement(result.session),
            challenge: nextChallenge,
            session: {
                token: result.session.token,
                listingId: result.session.listingId,
                status: result.session.status,
                shotsCount: result.session.shots.length,
            },
        });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

/** Submit text fields for needs-info sessions (title file #, etc.). */
publicRouter.post('/:token/fields', async (req, res) => {
    try {
        const result = await captures.submitCollectedFields(req.params.token, req.body?.fields || req.body || {});
        res.json({
            ok: true,
            complete: result.complete,
            remaining: result.remaining,
            remainingFields: result.remainingFields,
            awardL2: result.awardL2,
            collectedFields: result.session.collectedFields,
            session: {
                token: result.session.token,
                listingId: result.session.listingId,
                status: result.session.status,
            },
        });
    } catch (err) {
        res.status(errStatus(err)).json({ error: err.message });
    }
});

module.exports = { adminRouter, publicRouter };
