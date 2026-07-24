/**
 * Durable authenticated capture sessions (L2) + Verification OS certificates.
 * Evidence lands in GCS under authenticated-captures/ (same bucket as field jobs).
 */

const crypto = require('crypto');
const { Storage } = require('@google-cloud/storage');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/database');
const { sendWhatsApp, formatNigerianPhone } = require('./twilio');
const { resolvePublicBase } = require('./fieldJobs');
const {
    buildCaptureRequestMessage,
    buildCaptureReminderMessage,
    buildMissingInfoMessage,
} = require('./sellerWhatsAppCopy');

const GCS_BUCKET = process.env.GCS_BUCKET || 'propabridge-listings-us';
const MAX_EVIDENCE_DATA_URL_BYTES = 3_500_000;

const DEFAULT_SHOTS = [
    'exterior_front',
    'exterior_gate',
    'street_left',
    'street_right',
    'interior_living',
    'kitchen',
    'bedroom_1',
    'bathroom',
];

let _gcsClient = null;
function getGcsBucket() {
    if (!_gcsClient) _gcsClient = new Storage();
    return _gcsClient.bucket(GCS_BUCKET);
}

function newCaptureToken() {
    return `cap_${Date.now().toString(36)}_${crypto.randomBytes(12).toString('hex')}`;
}

function parseJson(value, fallback) {
    if (value == null) return fallback;
    if (typeof value === 'object') return value;
    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
}

function isRealEvidenceUrl(url) {
    if (!url || typeof url !== 'string') return false;
    if (url.startsWith('capture://')) return false;
    if (url.startsWith('data:')) return false;
    return /^https?:\/\//i.test(url);
}

function mapCapture(row) {
    if (!row) return null;
    const requiredShots = parseJson(row.required_shots, []);
    const shots = parseJson(row.shots, []);
    const geofence = parseJson(row.geofence, null);
    return {
        id: row.id,
        token: row.token,
        listingId: String(row.listing_id),
        status: row.status,
        requiredShots: Array.isArray(requiredShots) ? requiredShots : [],
        shots: Array.isArray(shots) ? shots : [],
        geofence:
            geofence && typeof geofence === 'object'
                ? {
                      lat: Number(geofence.lat),
                      lng: Number(geofence.lng),
                      radiusM: Number(geofence.radiusM) || 200,
                  }
                : null,
        completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
        createdBy: row.created_by || null,
        createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
        updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
        inviteSentAt: row.invite_sent_at ? new Date(row.invite_sent_at).toISOString() : null,
        nudgeSentAt: row.nudge_sent_at ? new Date(row.nudge_sent_at).toISOString() : null,
        sellerPhone: row.seller_phone || null,
    };
}

function mapCert(row) {
    if (!row) return null;
    return {
        id: row.id,
        listingId: String(row.listing_id),
        tier: row.tier,
        badge: row.badge,
        trustScore: row.trust_score != null ? Number(row.trust_score) : null,
        coverage: parseJson(row.coverage, {}),
        findingsSummary: parseJson(row.findings_summary, []),
        evidenceHashes: parseJson(row.evidence_hashes, []),
        issuedAt: row.issued_at ? new Date(row.issued_at).toISOString() : null,
        issuer: row.issuer,
        decisionSource: row.decision_source,
        contentHash: row.content_hash,
    };
}

function haversineMeters(a, b) {
    const R = 6371000;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const lat1 = toRad(a.lat);
    const lat2 = toRad(b.lat);
    const h =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

async function uploadEvidenceBuffer(buffer, contentType, extHint) {
    const ext = (extHint || ((contentType || '').includes('png') ? 'png' : 'jpg'))
        .replace(/[^a-z0-9]/gi, '') || 'jpg';
    const objectName = `authenticated-captures/${uuidv4()}.${ext}`;
    const file = getGcsBucket().file(objectName);
    await file.save(buffer, {
        metadata: { contentType: contentType || 'image/jpeg' },
        resumable: false,
        public: true,
    });
    return `https://storage.googleapis.com/${GCS_BUCKET}/${objectName}`;
}

async function parseDataUrl(dataUrl) {
    const m = String(dataUrl || '').match(/^data:([^;]+);base64,(.+)$/);
    if (!m) throw Object.assign(new Error('Invalid imageDataUrl'), { status: 400 });
    const contentType = m[1];
    const buffer = Buffer.from(m[2], 'base64');
    if (!buffer.length) throw Object.assign(new Error('Empty image'), { status: 400 });
    if (buffer.length > MAX_EVIDENCE_DATA_URL_BYTES) {
        throw Object.assign(new Error('Image too large (max ~3.5MB)'), { status: 400 });
    }
    return { contentType, buffer };
}

async function getByToken(token) {
    const { rows } = await pool.query(
        `SELECT * FROM authenticated_captures WHERE token = $1`,
        [token],
    );
    return mapCapture(rows[0]);
}

async function getActiveForListing(listingId) {
    const { rows } = await pool.query(
        `SELECT * FROM authenticated_captures
         WHERE listing_id = $1
           AND status IN ('pending', 'in_progress')
         ORDER BY created_at DESC
         LIMIT 1`,
        [String(listingId)],
    );
    return mapCapture(rows[0]);
}

async function listForListing(listingId) {
    const { rows } = await pool.query(
        `SELECT * FROM authenticated_captures
         WHERE listing_id = $1
         ORDER BY created_at DESC
         LIMIT 20`,
        [String(listingId)],
    );
    return rows.map(mapCapture);
}

async function createSession({
    listingId,
    requiredShots,
    geofence,
    createdBy,
    forceNew = false,
} = {}) {
    const id = String(listingId || '').trim();
    if (!id) throw Object.assign(new Error('listingId required'), { status: 400 });

    if (!forceNew) {
        const existing = await getActiveForListing(id);
        if (existing) return { session: existing, reused: true };
    }

    // Expire prior active sessions for this listing
    await pool.query(
        `UPDATE authenticated_captures
         SET status = 'expired', updated_at = NOW()
         WHERE listing_id = $1 AND status IN ('pending', 'in_progress')`,
        [id],
    );

    const token = newCaptureToken();
    const shots = Array.isArray(requiredShots) && requiredShots.length
        ? requiredShots
        : DEFAULT_SHOTS;
    const geo =
        geofence &&
        Number.isFinite(Number(geofence.lat)) &&
        Number.isFinite(Number(geofence.lng))
            ? {
                  lat: Number(geofence.lat),
                  lng: Number(geofence.lng),
                  radiusM: Number(geofence.radiusM) || 200,
              }
            : null;

    const { rows } = await pool.query(
        `INSERT INTO authenticated_captures (
            token, listing_id, status, required_shots, shots, geofence, created_by
         ) VALUES (
            $1::text,
            $2::text,
            'pending',
            $3::jsonb,
            '[]'::jsonb,
            $4::jsonb,
            $5::text
         )
         RETURNING *`,
        [
            token,
            id,
            JSON.stringify(shots),
            geo ? JSON.stringify(geo) : null,
            createdBy || null,
        ],
    );
    return { session: mapCapture(rows[0]), reused: false };
}

async function addShot(
    token,
    {
        kind,
        imageDataUrl,
        lat,
        lng,
        accuracyM,
        heading,
        pictureOfPicture,
        livenessOk,
    } = {},
) {
    const session = await getByToken(token);
    if (!session) throw Object.assign(new Error('Capture session not found'), { status: 404 });
    if (session.status === 'complete' || session.status === 'expired') {
        throw Object.assign(new Error('Session closed'), { status: 400 });
    }
    if (!kind || !session.requiredShots.includes(kind)) {
        throw Object.assign(new Error('Invalid shot kind'), { status: 400 });
    }
    if (!imageDataUrl || !String(imageDataUrl).startsWith('data:image/')) {
        throw Object.assign(new Error('imageDataUrl required'), { status: 400 });
    }
    if (livenessOk !== true) {
        throw Object.assign(
            new Error('Live camera capture required (livenessOk must be true)'),
            { status: 400 },
        );
    }

    let geofenceOk = true;
    if (session.geofence) {
        if (lat == null || lng == null) {
            geofenceOk = false;
        } else {
            const dist = haversineMeters(
                { lat: Number(lat), lng: Number(lng) },
                { lat: session.geofence.lat, lng: session.geofence.lng },
            );
            geofenceOk = dist <= session.geofence.radiusM;
        }
    }

    const { contentType, buffer } = await parseDataUrl(imageDataUrl);
    let url;
    try {
        url = await uploadEvidenceBuffer(
            buffer,
            contentType,
            contentType.includes('png') ? 'png' : 'jpg',
        );
    } catch (err) {
        throw Object.assign(
            new Error(`Evidence upload failed: ${err.message}. Cannot complete L2 without durable media.`),
            { status: 502 },
        );
    }

    if (!isRealEvidenceUrl(url)) {
        throw Object.assign(
            new Error('Refusing placeholder / non-HTTPS evidence URL for authenticated capture'),
            { status: 502 },
        );
    }

    const shot = {
        kind,
        url,
        lat: lat != null && Number.isFinite(Number(lat)) ? Number(lat) : null,
        lng: lng != null && Number.isFinite(Number(lng)) ? Number(lng) : null,
        accuracyM:
            accuracyM != null && Number.isFinite(Number(accuracyM)) ? Number(accuracyM) : null,
        heading: heading != null && Number.isFinite(Number(heading)) ? Number(heading) : null,
        capturedAt: new Date().toISOString(),
        antiSpoof: {
            pictureOfPicture: !!pictureOfPicture,
            geofenceOk,
            livenessOk: true,
        },
    };

    const nextShots = [...session.shots.filter((s) => s.kind !== kind), shot];
    const allKinds = session.requiredShots.every((k) => nextShots.some((s) => s.kind === k));
    const allHonest = nextShots
        .filter((s) => session.requiredShots.includes(s.kind))
        .every(
            (s) =>
                isRealEvidenceUrl(s.url) &&
                s.antiSpoof?.geofenceOk !== false &&
                !s.antiSpoof?.pictureOfPicture &&
                s.antiSpoof?.livenessOk === true,
        );
    const complete = allKinds && allHonest;
    const nextStatus = complete ? 'complete' : 'in_progress';

    // Use distinct params + explicit casts: reusing $3 for both status assignment
    // and a text compare made Postgres deduce inconsistent types for $3
    // ("inconsistent types deduced for parameter $3") under prepared statements.
    const { rows } = await pool.query(
        `UPDATE authenticated_captures
         SET shots = $2::jsonb,
             status = $3::text,
             completed_at = CASE
                 WHEN $4::boolean THEN COALESCE(completed_at, NOW())
                 ELSE completed_at
             END,
             updated_at = NOW()
         WHERE token = $1::text
         RETURNING *`,
        [token, JSON.stringify(nextShots), nextStatus, complete],
    );

    const updated = mapCapture(rows[0]);
    const remaining = updated.requiredShots.filter((k) => !updated.shots.some((s) => s.kind === k));
    return {
        session: updated,
        geofenceOk,
        antiSpoofOk: geofenceOk && !pictureOfPicture,
        complete,
        remaining,
    };
}

async function upsertCertificate(cert) {
    if (!cert || !cert.id || !cert.listingId) {
        throw Object.assign(new Error('certificate id and listingId required'), { status: 400 });
    }
    const { rows } = await pool.query(
        `INSERT INTO verification_os_certificates (
            id, listing_id, tier, badge, trust_score, coverage, findings_summary,
            evidence_hashes, issued_at, issuer, decision_source, content_hash
         ) VALUES (
            $1::text,
            $2::text,
            $3::text,
            $4::text,
            $5::float8,
            $6::jsonb,
            $7::jsonb,
            $8::jsonb,
            $9::timestamptz,
            $10::text,
            $11::text,
            $12::text
         )
         ON CONFLICT (id) DO UPDATE SET
            tier = EXCLUDED.tier,
            badge = EXCLUDED.badge,
            trust_score = EXCLUDED.trust_score,
            coverage = EXCLUDED.coverage,
            findings_summary = EXCLUDED.findings_summary,
            evidence_hashes = EXCLUDED.evidence_hashes,
            decision_source = EXCLUDED.decision_source,
            content_hash = EXCLUDED.content_hash,
            updated_at = NOW()
         RETURNING *`,
        [
            cert.id,
            String(cert.listingId),
            cert.tier,
            cert.badge,
            cert.trustScore != null ? Number(cert.trustScore) : null,
            JSON.stringify(cert.coverage || {}),
            JSON.stringify(cert.findingsSummary || []),
            JSON.stringify(cert.evidenceHashes || []),
            cert.issuedAt || new Date().toISOString(),
            cert.issuer || 'Propabridge Verification OS',
            cert.decisionSource || 'admin',
            cert.contentHash,
        ],
    );
    return mapCert(rows[0]);
}

async function getCertificate(id) {
    const { rows } = await pool.query(
        `SELECT * FROM verification_os_certificates WHERE id = $1`,
        [id],
    );
    return mapCert(rows[0]);
}

async function getCertificateForListing(listingId) {
    const { rows } = await pool.query(
        `SELECT * FROM verification_os_certificates
         WHERE listing_id = $1
         ORDER BY issued_at DESC
         LIMIT 1`,
        [String(listingId)],
    );
    return mapCert(rows[0]);
}

function publicCaptureUrl(token, baseUrl) {
    const base = resolvePublicBase(baseUrl);
    if (!base) return `/verify/capture/${token}`;
    return `${base}/verify/capture/${token}`;
}

function buildCaptureInviteMessage({ listingTitle, listingId, captureUrl, location }) {
    return buildCaptureRequestMessage({
        listingTitle: listingTitle || (listingId ? `Listing ${listingId}` : null),
        location,
        captureUrl,
    });
}

/**
 * Send (or resend) authenticated capture link to seller/agent via WhatsApp.
 * kind: 'invite' | 'nudge' | 'missing_info'
 * Same Twilio path as field-job dispatch. Non-throwing callers should wrap.
 */
async function notifySellerWhatsApp({
    token,
    phone,
    listingTitle,
    location,
    publicBaseUrl,
    kind = 'invite',
    missingLines,
    agencyEditUrl,
    pendingListingId = null,
} = {}) {
    if (!token) throw Object.assign(new Error('token required'), { status: 400 });
    if (!phone) throw Object.assign(new Error('phone required'), { status: 400 });

    const session = await getByToken(token);
    if (!session) throw Object.assign(new Error('Capture session not found'), { status: 404 });

    const formatted = formatNigerianPhone(phone) || phone;
    const captureUrl = publicCaptureUrl(token, publicBaseUrl);
    let message;
    if (kind === 'nudge') {
        message = buildCaptureReminderMessage({ listingTitle, location, captureUrl });
    } else if (kind === 'missing_info') {
        message = buildMissingInfoMessage({
            listingTitle,
            location,
            missingLines,
            captureUrl,
            agencyEditUrl,
        });
    } else {
        message = buildCaptureInviteMessage({
            listingTitle,
            listingId: session.listingId,
            captureUrl,
            location,
        });
    }

    const outreach = require('./intakeOutreach');
    let resolvedPendingId = pendingListingId || null;
    if (!resolvedPendingId && session.listingId) {
        resolvedPendingId = await outreach.resolvePendingIdForListing(session.listingId);
    }

    try {
        const result = await sendWhatsApp(formatted, message);
        const sid =
            typeof result === 'string'
                ? result
                : result && result.sid
                  ? String(result.sid)
                  : null;
        const isMock = Boolean(result && result.mock) || (sid && String(sid).startsWith('mock_'));

        // Stamp invite / nudge + seller phone for 48h reminder cron (best-effort).
        try {
            if (kind === 'nudge') {
                await pool.query(
                    `UPDATE authenticated_captures
                     SET nudge_sent_at = COALESCE(nudge_sent_at, NOW()),
                         seller_phone = COALESCE(seller_phone, $2),
                         updated_at = NOW()
                     WHERE token = $1`,
                    [token, formatted],
                );
            } else {
                await pool.query(
                    `UPDATE authenticated_captures
                     SET invite_sent_at = COALESCE(invite_sent_at, NOW()),
                         seller_phone = COALESCE($2, seller_phone),
                         updated_at = NOW()
                     WHERE token = $1`,
                    [token, formatted],
                );
            }
        } catch (stampErr) {
            console.warn('[authenticatedCaptures] stamp send meta failed:', stampErr.message);
        }

        await outreach.recordOutreachEvent({
            pendingListingId: resolvedPendingId,
            listingId: session.listingId,
            captureToken: token,
            phone: formatted,
            kind: outreach.mapNotifyKind(kind),
            status: isMock ? 'mock' : 'sent',
            messageSid: sid,
            messagePreview: message,
            metadata: { captureUrl, notifyKind: kind },
        });

        return {
            ok: true,
            mock: Boolean(isMock),
            messageId: sid,
            captureUrl,
            phone: formatted,
            listingId: session.listingId,
            kind,
            warning: isMock
                ? 'WhatsApp mock mode — capture link ready; message was not sent.'
                : null,
        };
    } catch (err) {
        await outreach.recordOutreachEvent({
            pendingListingId: resolvedPendingId,
            listingId: session.listingId,
            captureToken: token,
            phone: formatted,
            kind: outreach.mapNotifyKind(kind),
            status: 'failed',
            messagePreview: message,
            metadata: { captureUrl, notifyKind: kind, error: err.message || 'WhatsApp send failed' },
        });
        return {
            ok: false,
            error: err.message || 'WhatsApp send failed',
            captureUrl,
            phone: formatted,
            listingId: session.listingId,
            kind,
        };
    }
}

/**
 * Captures eligible for a one-time 48h nudge: invite sent, still 0 shots, no prior nudge.
 */
async function listNudgeCandidates({ olderThanHours = 48, limit = 40 } = {}) {
    const hours = Math.max(1, Number(olderThanHours) || 48);
    const { rows } = await pool.query(
        `SELECT * FROM authenticated_captures
         WHERE status IN ('pending', 'in_progress')
           AND invite_sent_at IS NOT NULL
           AND invite_sent_at <= NOW() - ($1::int * INTERVAL '1 hour')
           AND nudge_sent_at IS NULL
           AND COALESCE(jsonb_array_length(shots), 0) = 0
           AND seller_phone IS NOT NULL
         ORDER BY invite_sent_at ASC
         LIMIT $2`,
        [hours, Math.min(100, Number(limit) || 40)],
    );
    return rows.map(mapCapture);
}

module.exports = {
    DEFAULT_SHOTS,
    isRealEvidenceUrl,
    getByToken,
    getActiveForListing,
    listForListing,
    createSession,
    addShot,
    upsertCertificate,
    getCertificate,
    getCertificateForListing,
    publicCaptureUrl,
    buildCaptureInviteMessage,
    notifySellerWhatsApp,
    listNudgeCandidates,
};
