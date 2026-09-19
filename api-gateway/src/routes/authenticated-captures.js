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

const TIER_LABEL = {
    L0: 'L0 Machine review',
    L1: 'L1 Remote',
    L2: 'L2 Capture',
    L3: 'L3 Field',
    L4: 'L4 Title-deep',
};

/**
 * What the tier actually delivers. A capture certificate must never print the
 * L1 Remote scope line — nobody looked at satellite imagery for it.
 */
const TIER_SCOPE = {
    L1: {
        what_this_is:
            'A remote check of the advert from maps, satellite and street imagery, listing photos and public records.',
        what_this_is_not:
            'Not a site visit, not a land-registry search, not a legal opinion and not title insurance.',
    },
    L2: {
        what_this_is:
            'An authenticated on-site capture. Someone stood at the property and photographed it through our app, which stamped each photo with device GPS and a server-issued challenge so the images cannot be swapped for stock or older pictures.',
        what_this_is_not:
            'Not a land-registry search, not a survey, not a legal opinion and not title insurance. It confirms what stands at the pin, not who owns it.',
    },
    L3: {
        what_this_is: 'A Propabridge Looker visited the property and collected field evidence on our checklist.',
        what_this_is_not:
            'Not a land-registry search, not a legal opinion and not title insurance. Title still needs a lawyer.',
    },
};

/** Human names for the coverage flags, in the order a buyer reads them. */
const COVERAGE_LABELS = [
    ['authenticated_capture', 'Authenticated on-site capture', 'Someone stood at the property and photographed it through our app, with device GPS and a server-issued challenge on every shot.'],
    ['field_look', 'Propabridge field visit', 'A Propabridge Looker attended in person and worked through our field checklist.'],
    ['geo', 'Location and pin', 'The map pin was cross-checked against the address the seller gave.'],
    ['media', 'Photo authenticity', 'Listing photos were checked for reuse from other adverts and for signs of manipulation.'],
    ['satellite', 'Satellite and footprint', 'Recent satellite imagery was compared against the claimed structure.'],
    ['footprint', 'Building footprint', 'The building outline at the pin was measured against the claim.'],
    ['title', 'Title documents', 'Documents supplied by the seller were read for internal consistency.'],
];

const CERT_LIMITS = [
    'This certificate is an independent check. It is not a legal opinion and it is not title insurance.',
    'Title and ownership sit outside this check. Instruct a Nigerian property lawyer to run a land-registry search and a court search in your own name.',
    'A check that found nothing is not proof that nothing exists. It means nothing was visible in what we could reach.',
    'Nothing here replaces a lawyer, a registered surveyor, or a physical inspection.',
];

const LAWYER_PACK = [
    'Land-registry search on the title number in the seller’s name.',
    'Court search for pending litigation or encumbrances over the parcel.',
    'Confirm the seller’s identity matches the registered title holder.',
    'Confirm consent to assign / governor’s consent where it applies.',
];

/**
 * Turn the raw coverage flags into sections a buyer can read, split into what
 * was checked and what was not. Missing flags are reported as not run — never
 * silently dropped and never invented.
 */
function coverageSections(coverage) {
    const cov = coverage && typeof coverage === 'object' ? coverage : {};
    const checked = [];
    const notRun = [];
    for (const [key, label, blurb] of COVERAGE_LABELS) {
        (cov[key] === true ? checked : notRun).push({ key, label, text: blurb });
    }
    return { checked, not_run: notRun };
}

/**
 * Capture photos behind a certificate, with the GPS and timestamp evidence that
 * makes them worth more than an advert photo. Absent fields stay null so the
 * page can show an honest gap rather than a fabricated coordinate.
 */
async function certificatePhotos(listingId) {
    if (!listingId) return [];
    try {
        const sessions = await captures.listForListing(listingId);
        // Only ever called for a certificate that already records an
        // authenticated capture, so a session that finished but never had its
        // status advanced still counts. Sessions that never finished do not.
        const complete = (sessions || []).filter(
            (s) => s.status === 'complete' || (s.completedAt && (s.shots || []).length > 0)
        );
        const out = [];
        for (const s of complete) {
            for (const shot of s.shots || []) {
                if (!captures.isRealEvidenceUrl(shot.url)) continue;
                if (out.some((p) => p.url === shot.url)) continue;
                const lat = Number(shot.lat);
                const lng = Number(shot.lng);
                out.push({
                    url: shot.url,
                    kind: shot.kind || null,
                    captured_at: shot.capturedAt || s.completedAt || null,
                    lat: Number.isFinite(lat) ? lat : null,
                    lng: Number.isFinite(lng) ? lng : null,
                    accuracy_m: Number.isFinite(Number(shot.accuracyM ?? shot.accuracy_m))
                        ? Number(shot.accuracyM ?? shot.accuracy_m)
                        : null,
                    geofence_ok: shot.antiSpoof ? shot.antiSpoof.geofenceOk ?? null : null,
                });
            }
        }
        return out;
    } catch (e) {
        console.warn('[captures] certificate photos unavailable:', e.message);
        return [];
    }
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
        const tier = String(cert.tier || '').toUpperCase();
        const coverage = cert.coverage || {};
        const isCapture = coverage.authenticated_capture === true || tier === 'L2';
        const photos = isCapture ? await certificatePhotos(cert.listingId) : [];
        const property = await captures.certificateProperty(cert.listingId);
        res.json({
            id: cert.id,
            verdict: publicCertVerdict(cert),
            badge: cert.badge,
            tier: tier || null,
            delivery_label: TIER_LABEL[tier] || (isCapture ? 'L2 Capture' : null),
            trust_score: cert.trustScore != null ? Number(cert.trustScore) : null,
            scope: TIER_SCOPE[tier] || (isCapture ? TIER_SCOPE.L2 : null),
            coverage_sections: coverageSections(coverage),
            capture_photos: photos,
            property,
            findings: publicCertFindings(cert.findingsSummary),
            limits: CERT_LIMITS,
            lawyer_pack: { searches: LAWYER_PACK, intro: null },
            l2: isCapture
                ? null
                : {
                      recommended: true,
                      label: 'L2 On-site adds a visit',
                      reason: 'Nobody has stood at this property for this certificate.',
                      quote: 'Ask for a quote. L2 On-site is a field visit, not a second public price. Title still needs a lawyer.',
                  },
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
