/**
 * Durable authenticated capture sessions (L2) + Verification OS certificates.
 * Evidence lands under authenticated-captures/ in the listings bucket (S3 in prod).
 */

const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { uploadToCDN } = require('./media/uploadToCDN');
const { pool } = require('../config/database');
const { formatNigerianPhone } = require('./twilio');
const { resolvePublicBase } = require('./fieldJobs');
const { stampPropertyPin } = require('./pinProvenance');
const { normalizePropertyType } = require('../utils/normalizePropertyType');
const {
    analyzeImageBuffer,
    upsertMediaHash,
    findDuplicateMedia,
} = require('./mediaProvenance');
const {
    buildCaptureRequestMessage,
    buildCaptureReminderMessage,
    buildMissingInfoMessage,
} = require('./sellerWhatsAppCopy');
const {
    classifyCaptureShot,
    shotContentQaOk,
    summarizeSessionContentQa,
} = require('./captureVisionGate');

const CHALLENGE_TTL_MS = Math.max(60_000, Number(process.env.CAPTURE_CHALLENGE_TTL_MS) || 15 * 60_000);
const CAPTURE_CONTENT_QA_ENABLED = String(process.env.CAPTURE_CONTENT_QA || '1') !== '0';

const MAX_EVIDENCE_DATA_URL_BYTES = 3_500_000;

/** Residential (apartment, duplex, bungalow, villa, penthouse, house, …). */
const RESIDENTIAL_SHOTS = [
    'exterior_front',
    'exterior_gate',
    'street_left',
    'street_right',
    'interior_living',
    'kitchen',
    'bedroom_1',
    'bathroom',
];

/** Land / plots — boundaries & access only; no interiors. */
const LAND_SHOTS = [
    'site_overview',
    'boundary_corner_1',
    'boundary_corner_2',
    'boundary_corner_3',
    'road_access',
    'site_marker',
    'street_context',
];

/** Commercial / shop / office — frontage + floor, not bedrooms/baths. */
const COMMERCIAL_SHOTS = [
    'exterior_frontage',
    'entrance_signage',
    'street_left',
    'street_right',
    'interior_floor',
    'interior_depth',
    'rear_access',
];

/** @deprecated Prefer shotsForPropertyType — kept as residential default. */
const DEFAULT_SHOTS = RESIDENTIAL_SHOTS;

/**
 * Required live-capture checklist by canonical property type.
 * @param {unknown} type
 * @returns {string[]}
 */
function shotsForPropertyType(type) {
    const t = normalizePropertyType(type);
    if (t === 'land') return [...LAND_SHOTS];
    if (t === 'commercial') return [...COMMERCIAL_SHOTS];
    return [...RESIDENTIAL_SHOTS];
}

async function lookupListingPropertyType(listingId) {
    const id = String(listingId || '').trim();
    if (!id) return null;
    try {
        const { rows } = await pool.query(
            `SELECT property_type FROM properties WHERE id::text = $1 LIMIT 1`,
            [id],
        );
        return rows[0]?.property_type || null;
    } catch {
        return null;
    }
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
    const requestedItems = parseJson(row.requested_items, null);
    const collectedFields = parseJson(row.collected_fields, {}) || {};
    return {
        id: row.id,
        token: row.token,
        listingId: String(row.listing_id),
        listingTitle: row.listing_title || null,
        listingAddress: row.listing_address || null,
        status: row.status,
        requiredShots: Array.isArray(requiredShots) ? requiredShots : [],
        shots: Array.isArray(shots) ? shots : [],
        requestedItems:
            requestedItems && typeof requestedItems === 'object' ? requestedItems : null,
        collectedFields:
            collectedFields && typeof collectedFields === 'object' ? collectedFields : {},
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

function requestedFields(session) {
    const fields = session?.requestedItems?.fields;
    return Array.isArray(fields) ? fields : [];
}

function fieldsComplete(session, collected) {
    const need = requestedFields(session);
    if (!need.length) return true;
    const got = collected || session?.collectedFields || {};
    return need.every((f) => String(got[f.key] || '').trim().length > 0);
}

function shotsComplete(session, shots) {
    const required = session?.requiredShots || [];
    const list = shots || session?.shots || [];
    if (!required.length) return true;
    const allKinds = required.every((k) => list.some((s) => s.kind === k));
    const allHonest = list
        .filter((s) => required.includes(s.kind))
        .every(
            (s) =>
                isRealEvidenceUrl(s.url) &&
                s.antiSpoof?.geofenceOk !== false &&
                !s.antiSpoof?.pictureOfPicture &&
                s.antiSpoof?.livenessOk === true &&
                shotContentQaOk(s),
        );
    return allKinds && allHonest;
}

function sessionIsSupplement(session) {
    return session?.requestedItems?.purpose === 'needs_info'
        || session?.requestedItems?.awardL2 === false;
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

const MIN_EVIDENCE_BYTES = 1024; // reject corrupt/empty uploads (seen as 3-byte stubs in Queue)

async function uploadEvidenceBuffer(buffer, contentType, _extHint) {
    if (!Buffer.isBuffer(buffer) || buffer.length < MIN_EVIDENCE_BYTES) {
        throw Object.assign(
            new Error(`Evidence image too small (${buffer?.length || 0} bytes)`),
            { status: 400 },
        );
    }
    return uploadToCDN(buffer, contentType || 'image/jpeg', 'authenticated-captures/');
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
        `SELECT c.*, l.title as listing_title, l.address as listing_address 
         FROM authenticated_captures c 
         LEFT JOIN properties l ON c.listing_id = l.id::text 
         WHERE c.token = $1`,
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

/**
 * Open capture session for invite / resend reuse.
 * Never returns `complete` — spent links must not be texted again after Needs info
 * (forceNew mints a fresh token; complete stays for audit only).
 */
async function getReusableForListing(listingId, { maxAgeDays = 14 } = {}) {
    const days = Math.max(1, Number(maxAgeDays) || 14);
    const { rows } = await pool.query(
        `SELECT * FROM authenticated_captures
         WHERE listing_id = $1
           AND status IN ('pending', 'in_progress')
           AND created_at >= NOW() - ($2::int * INTERVAL '1 day')
         ORDER BY
           CASE status
             WHEN 'in_progress' THEN 0
             WHEN 'pending' THEN 1
             ELSE 2
           END,
           updated_at DESC NULLS LAST,
           created_at DESC
         LIMIT 1`,
        [String(listingId), days],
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
    propertyType,
    geofence,
    createdBy,
    forceNew = false,
    requestedItems = null,
} = {}) {
    const id = String(listingId || '').trim();
    if (!id) throw Object.assign(new Error('listingId required'), { status: 400 });

    if (!forceNew) {
        // Reuse only open (pending/in_progress) sessions. Completed = spent.
        const existing = await getReusableForListing(id, { maxAgeDays: 14 });
        if (existing) return { session: existing, reused: true };
    }

    let token = newCaptureToken();
    let isReusedToken = false;
    const { rows: latestRows } = await pool.query(
        `SELECT token FROM authenticated_captures WHERE listing_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [id]
    );
    if (latestRows.length > 0) {
        token = latestRows[0].token;
        isReusedToken = true;
    }

    let shots;
    // Explicit array (including []) wins — needs-info may request fields with zero shots.
    if (Array.isArray(requiredShots)) {
        shots = requiredShots;
    } else if (requestedItems && Array.isArray(requestedItems.requiredShots)) {
        shots = requestedItems.requiredShots;
    } else {
        const pt = propertyType || (await lookupListingPropertyType(id));
        shots = shotsForPropertyType(pt);
    }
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

    const itemsPayload =
        requestedItems && typeof requestedItems === 'object'
            ? {
                  ...requestedItems,
                  requiredShots: shots,
              }
            : null;

    const { rows } = await pool.query(
        `INSERT INTO authenticated_captures (
            token, listing_id, status, required_shots, shots, geofence, created_by,
            requested_items, collected_fields
         ) VALUES (
            $1::text,
            $2::text,
            'pending',
            $3::jsonb,
            '[]'::jsonb,
            $4::jsonb,
            $5::text,
            $6::jsonb,
            '{}'::jsonb
         )
         ON CONFLICT (token) DO UPDATE SET
            status = 'pending',
            required_shots = $3::jsonb,
            geofence = COALESCE($4::jsonb, authenticated_captures.geofence),
            created_by = $5::text,
            requested_items = $6::jsonb,
            updated_at = NOW()
         RETURNING *`,
        [
            token,
            id,
            JSON.stringify(shots),
            geo ? JSON.stringify(geo) : null,
            createdBy || null,
            itemsPayload ? JSON.stringify(itemsPayload) : null,
        ],
    );
    return { session: mapCapture(rows[0]), reused: !isReusedToken ? false : true };
}

/**
 * Issue a one-time server nonce the client must echo on addShot.
 * Bound to the capture session; expires in CAPTURE_CHALLENGE_TTL_MS.
 */
async function issueChallenge(token) {
    const session = await getByToken(token);
    if (!session) throw Object.assign(new Error('Capture session not found'), { status: 404 });
    if (session.status === 'complete' || session.status === 'expired') {
        throw Object.assign(new Error('Session closed'), { status: 400 });
    }
    const nonce = `n_${crypto.randomBytes(16).toString('hex')}`;
    const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
    await pool.query(
        `UPDATE authenticated_captures
            SET challenge_nonce = $2,
                challenge_expires_at = $3,
                updated_at = NOW()
          WHERE token = $1::text`,
        [token, nonce, expiresAt.toISOString()],
    );
    return {
        token,
        nonce,
        expires_at: expiresAt.toISOString(),
        ttl_ms: CHALLENGE_TTL_MS,
    };
}

async function consumeChallenge(token, nonce) {
    const { rows } = await pool.query(
        `SELECT challenge_nonce, challenge_expires_at, used_nonces
           FROM authenticated_captures WHERE token = $1::text`,
        [token],
    );
    const row = rows[0];
    if (!row) return { ok: false, reason: 'missing_session' };
    if (!nonce || typeof nonce !== 'string') return { ok: false, reason: 'nonce_required' };
    const used = parseJson(row.used_nonces, []);
    if (Array.isArray(used) && used.includes(nonce)) {
        return { ok: false, reason: 'nonce_reused' };
    }
    if (!row.challenge_nonce || row.challenge_nonce !== nonce) {
        return { ok: false, reason: 'nonce_mismatch' };
    }
    if (row.challenge_expires_at && new Date(row.challenge_expires_at).getTime() < Date.now()) {
        return { ok: false, reason: 'nonce_expired' };
    }
    const nextUsed = [...(Array.isArray(used) ? used : []), nonce].slice(-40);
    await pool.query(
        `UPDATE authenticated_captures
            SET challenge_nonce = NULL,
                challenge_expires_at = NULL,
                used_nonces = $2::jsonb,
                updated_at = NOW()
          WHERE token = $1::text`,
        [token, JSON.stringify(nextUsed)],
    );
    return { ok: true };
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
        nonce,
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

    // Server nonce: enforce when a challenge was issued (GET /challenge).
    // If columns missing (pre-migration) or no challenge pending, allow.
    try {
        const { rows: ch } = await pool.query(
            `SELECT challenge_nonce FROM authenticated_captures WHERE token = $1::text`,
            [token],
        );
        if (ch[0] && ch[0].challenge_nonce) {
            if (!nonce) {
                throw Object.assign(
                    new Error('Capture challenge nonce required — reload the capture link'),
                    { status: 400, code: 'nonce_required' },
                );
            }
            const consumed = await consumeChallenge(token, nonce);
            if (!consumed.ok) {
                throw Object.assign(
                    new Error(`Capture challenge failed: ${consumed.reason}`),
                    { status: 400, code: consumed.reason },
                );
            }
        }
    } catch (e) {
        if (e.status) throw e;
        if (!/challenge_nonce|column/i.test(String(e.message || ''))) throw e;
    }

    let geofenceOk = true;
    // Title / C of O document photos are often taken at home — do not geofence-block.
    if (kind !== 'title_document' && session.geofence) {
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

    let provenance = { contentHash: null, perceptualHash: null, exif: null, duplicates: [] };
    try {
        const analyzed = await analyzeImageBuffer(buffer);
        provenance = { ...provenance, ...analyzed };
        const dups = await findDuplicateMedia(pool, {
            contentHash: analyzed.contentHash,
            perceptualHash: analyzed.perceptualHash,
            listingId: session.listingId,
        });
        provenance.duplicates = dups;
        await upsertMediaHash(pool, {
            contentHash: analyzed.contentHash,
            perceptualHash: analyzed.perceptualHash,
            listingId: session.listingId,
            url: null,
            captureId: session.id || null,
            shotKind: kind,
            exif: analyzed.exif,
        }).catch(() => {});
    } catch (e) {
        console.warn('[authenticatedCaptures] provenance analyze skipped:', e.message);
    }

    // Vision content gate — reject laptop screens / selfies / documents as
    // property evidence. Fail closed when Gemini marks junk; skip only if
    // the model/key is unavailable (available=false).
    let contentQa = null;
    if (CAPTURE_CONTENT_QA_ENABLED) {
        try {
            contentQa = await classifyCaptureShot({
                buffer,
                mimeType: contentType,
                expectedKind: kind,
            });
        } catch (e) {
            console.warn('[authenticatedCaptures] content QA skipped:', e.message);
            contentQa = {
                ok: true,
                available: false,
                category: 'unknown',
                junk: false,
                reason: e.message,
            };
        }
    }

    if (contentQa && contentQa.available !== false && contentQa.junk) {
        throw Object.assign(
            new Error(
                `Capture rejected: photo looks like ${contentQa.category || 'junk'} `
                + `(expected ${kind}). ${contentQa.reason || 'Retake a real property photo.'}`,
            ),
            {
                status: 422,
                code: 'capture_content_junk',
                contentQa,
            },
        );
    }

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

    if (provenance.contentHash) {
        await upsertMediaHash(pool, {
            contentHash: provenance.contentHash,
            perceptualHash: provenance.perceptualHash,
            listingId: session.listingId,
            url,
            captureId: session.id || null,
            shotKind: kind,
            exif: provenance.exif,
        }).catch(() => {});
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
        contentHash: provenance.contentHash,
        perceptualHash: provenance.perceptualHash,
        exifGps: provenance.exif?.gpsLatitude != null
            ? { lat: provenance.exif.gpsLatitude, lng: provenance.exif.gpsLongitude }
            : null,
        contentQa: contentQa || null,
        antiSpoof: {
            pictureOfPicture: !!pictureOfPicture
                || !!(contentQa && contentQa.available !== false && contentQa.category === 'screen'),
            geofenceOk,
            livenessOk: true,
            nonceOk: true,
            duplicateHits: (provenance.duplicates || []).length,
            contentQaOk: contentQa ? shotContentQaOk({ contentQa }) : true,
            contentQa: contentQa || null,
        },
    };

    const nextShots = [...session.shots.filter((s) => s.kind !== kind), shot];
    const complete =
        shotsComplete({ ...session, shots: nextShots }, nextShots)
        && fieldsComplete(session, session.collectedFields);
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

    // Best-effort: push capture evidence into property media + lat/lng, and
    // touch linked pending_listings so Listing Intake can show progress.
    // Never blocks the seller capture response.
    try {
        await syncCaptureEvidenceToProperty(updated);
    } catch (syncErr) {
        console.warn(
            '[authenticatedCaptures] syncCaptureEvidenceToProperty failed:',
            syncErr.message,
        );
    }

    // Persist capture QA findings so trust score / WhatsApp soft-notify can act.
    try {
        await syncCaptureQaFindings(updated);
    } catch (qaSyncErr) {
        console.warn('[authenticatedCaptures] syncCaptureQaFindings failed:', qaSyncErr.message);
    }

    return {
        session: updated,
        geofenceOk,
        antiSpoofOk: geofenceOk && !pictureOfPicture && shotContentQaOk(shot),
        contentQa,
        complete,
        remaining,
    };
}

/**
 * Write / clear capture.content_junk findings for the listing's verification row.
 * Also used by anomaly recheck after classifying historical shots.
 */
async function syncCaptureQaFindings(session) {
    if (!session?.listingId) return { synced: false };
    const summary = summarizeSessionContentQa(session);
    const verification = require('./verification');
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const verificationId = await verification.ensureVerificationRow(client, session.listingId);
        if (!verificationId) {
            await client.query('ROLLBACK');
            return { synced: false, reason: 'no_verification' };
        }
        const findings = [];
        if (!summary.pass && summary.junk_count > 0) {
            const sample = summary.junk
                .slice(0, 3)
                .map((j) => `${j.kind}=${j.category}`)
                .join(', ');
            findings.push({
                section: 7,
                code: 'capture.content_junk',
                severity: 'block',
                message:
                    `${summary.junk_count} live-capture shot(s) are not property photos `
                    + `(screen/selfie/document/irrelevant). Retake real exterior/interior shots. `
                    + `Examples: ${sample}`,
                payload: summary,
            });
            findings.push({
                section: 7,
                code: 'capture.anti_spoof_fail',
                severity: 'block',
                message: 'Authenticated capture failed content anti-spoof / vision QA.',
                payload: summary,
            });
        }
        await verification.syncOpenFindings(
            client,
            verificationId,
            findings,
            (code) => code === 'capture.content_junk' || code === 'capture.anti_spoof_fail',
        );
        try {
            await verification.computeTrustScore(client, verificationId);
        } catch { /* non-fatal */ }
        await client.query('COMMIT');

        // Soft WhatsApp needs-info when junk detected (never blocks capture API).
        if (!summary.pass && summary.junk_count > 0) {
            try {
                const ops = require('./intakeSellerOps');
                await ops.maybeAutoNotifyVerificationProblems({
                    listingId: session.listingId,
                    verificationId,
                    trigger: 'capture_content_qa',
                });
            } catch (waErr) {
                console.warn('[authenticatedCaptures] auto WA after junk soft-fail:', waErr.message);
            }
        }
        return { synced: true, summary, verificationId };
    } catch (e) {
        try { await client.query('ROLLBACK'); } catch { /* ignore */ }
        throw e;
    } finally {
        client.release();
    }
}

/**
 * Retroactively classify shots that lack contentQa (founder junk already marked done).
 * Updates session JSON and optionally syncs findings.
 */
async function ensureCaptureContentQa(session, { force = false, syncFindings = true } = {}) {
    if (!session) return null;
    const { classifyCaptureShotFromUrl } = require('./captureVisionGate');
    const required = new Set(session.requiredShots || []);
    let changed = false;
    const nextShots = [];
    for (const shot of session.shots || []) {
        const copy = { ...shot, antiSpoof: { ...(shot.antiSpoof || {}) } };
        const hasQa = copy.contentQa || copy.antiSpoof?.contentQa;
        const needs = required.has(copy.kind)
            && isRealEvidenceUrl(copy.url)
            && (force || !hasQa);
        if (needs) {
            try {
                const qa = await classifyCaptureShotFromUrl(copy.url, copy.kind);
                copy.contentQa = qa;
                copy.antiSpoof.contentQa = qa;
                copy.antiSpoof.contentQaOk = shotContentQaOk(copy);
                if (qa.available !== false && qa.category === 'screen') {
                    copy.antiSpoof.pictureOfPicture = true;
                }
                changed = true;
            } catch (e) {
                console.warn('[authenticatedCaptures] retro content QA failed:', e.message);
            }
        }
        nextShots.push(copy);
    }

    let updated = { ...session, shots: nextShots };
    if (changed && session.token) {
        const summary = summarizeSessionContentQa(updated);
        const allKinds = (session.requiredShots || []).every((k) =>
            nextShots.some((s) => s.kind === k),
        );
        const allHonest = nextShots
            .filter((s) => required.has(s.kind))
            .every(
                (s) =>
                    isRealEvidenceUrl(s.url) &&
                    s.antiSpoof?.geofenceOk !== false &&
                    !s.antiSpoof?.pictureOfPicture &&
                    s.antiSpoof?.livenessOk === true &&
                    shotContentQaOk(s),
            );
        // Demote falsely "complete" sessions when junk is discovered.
        const nextStatus = allKinds && allHonest
            ? 'complete'
            : (session.status === 'complete' && !summary.pass ? 'in_progress' : session.status);
        const { rows } = await pool.query(
            `UPDATE authenticated_captures
             SET shots = $2::jsonb,
                 status = $3::text,
                 completed_at = CASE WHEN $3::text = 'complete' THEN COALESCE(completed_at, NOW()) ELSE NULL END,
                 updated_at = NOW()
             WHERE token = $1::text
             RETURNING *`,
            [session.token, JSON.stringify(nextShots), nextStatus],
        );
        updated = mapCapture(rows[0]);
    }

    if (syncFindings) {
        await syncCaptureQaFindings(updated).catch((e) => {
            console.warn('[authenticatedCaptures] ensureCaptureContentQa sync failed:', e.message);
        });
    }
    return updated;
}

/**
 * Ops-facing summary for Listing Intake cards.
 * WA draft photos and L2 capture shots are separate paths — this surfaces L2 only.
 */
function summarizeCapture(session) {
    if (!session) return null;
    const requiredCount = Array.isArray(session.requiredShots) ? session.requiredShots.length : 0;
    const requiredSet = new Set(session.requiredShots || []);
    const honestShots = (session.shots || []).filter(
        (s) => requiredSet.has(s.kind) && isRealEvidenceUrl(s.url),
    );
    const shotCount = honestShots.length;
    const gpsCount = honestShots.filter(
        (s) => s.lat != null && s.lng != null && Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)),
    ).length;
    const hasGps = gpsCount > 0;
    let label;
    if (session.status === 'complete') {
        label = hasGps
            ? `Capture done · ${shotCount} shots`
            : `Capture done · ${shotCount} shots · no GPS`;
    } else if (shotCount > 0 || session.status === 'in_progress') {
        const denom = requiredCount || '?';
        label = hasGps
            ? `Capture started · ${shotCount}/${denom}`
            : `Capture started · ${shotCount}/${denom} · no GPS`;
    } else if (session.status === 'pending') {
        label = 'Capture link open';
    } else if (session.status === 'expired') {
        label = shotCount > 0 ? `Capture expired · ${shotCount} shots` : 'Capture expired';
    } else {
        label = `Capture ${session.status}`;
    }
    return {
        token: session.token,
        listingId: session.listingId,
        status: session.status,
        requiredCount,
        shotCount,
        gpsCount,
        hasGps,
        completedAt: session.completedAt,
        updatedAt: session.updatedAt,
        label,
    };
}

/**
 * Idempotent: stage capture shot URLs into property_media as non-public
 * (public_ok=false) until ops/seller confirms. Stamps property GPS when allowed.
 * Does NOT overwrite marketing cover or pending_listings.photos.
 */
async function syncCaptureEvidenceToProperty(session) {
    if (!session?.listingId) return { synced: false, reason: 'no_listing' };
    const listingId = String(session.listingId);
    const shots = (session.shots || []).filter((s) => isRealEvidenceUrl(s.url));

    let mediaInserted = 0;
    for (const shot of shots) {
        const url = String(shot.url);
        try {
            const { rows: existing } = await pool.query(
                `SELECT 1 FROM property_media
                 WHERE property_id::text = $1 AND url = $2
                 LIMIT 1`,
                [listingId, url],
            );
            if (existing.length) continue;
            const { rows: posRows } = await pool.query(
                `SELECT COALESCE(MAX(position) + 1, 0)::int AS p
                 FROM property_media WHERE property_id::text = $1`,
                [listingId],
            );
            await pool.query(
                `INSERT INTO property_media
                    (property_id, url, position, source, capture_id, content_hash,
                     perceptual_hash, public_ok)
                 VALUES ($1, $2, $3, 'capture', $4::uuid, $5, $6, TRUE)`,
                [
                    listingId,
                    url,
                    posRows[0]?.p ?? 0,
                    session.id || null,
                    shot.contentHash || null,
                    shot.perceptualHash || null,
                ],
            );
            mediaInserted += 1;
        } catch (err) {
            // Fallback without provenance columns (pre-migration).
            try {
                await pool.query(
                    `INSERT INTO property_media (property_id, url, position)
                     VALUES ($1, $2, 0)
                     ON CONFLICT DO NOTHING`,
                    [listingId, url],
                );
                mediaInserted += 1;
            } catch (err2) {
                console.warn(
                    '[authenticatedCaptures] property_media insert skipped:',
                    err.message,
                );
            }
        }
    }

    // Do NOT auto-set cover from unconfirmed capture evidence.

    const gpsShots = (session.shots || []).filter(
        (s) =>
            s.lat != null &&
            s.lng != null &&
            Number.isFinite(Number(s.lat)) &&
            Number.isFinite(Number(s.lng)),
    );
    let gpsStamped = false;
    let gpsStampSkipReason = null;
    if (gpsShots.length) {
        const avgLat =
            gpsShots.reduce((a, s) => a + Number(s.lat), 0) / gpsShots.length;
        const avgLng =
            gpsShots.reduce((a, s) => a + Number(s.lng), 0) / gpsShots.length;
        const accuracies = gpsShots
            .map((s) => Number(s.accuracyM ?? s.accuracy_m))
            .filter((n) => Number.isFinite(n) && n > 0);
        // Device GPS at the property outranks a geocoded pin, so this may now
        // replace an address-derived coordinate — but never an ops-set one.
        const stamped = await stampPropertyPin(pool, listingId, {
            lat: avgLat,
            lng: avgLng,
            source: 'capture_gps',
            accuracyM: accuracies.length ? Math.max(...accuracies) : null,
            observedAt: session.completedAt || null,
            // A re-capture is a fresh physical reading of the same quality, so it
            // may refresh an earlier capture_gps pin. It still cannot touch a
            // manual/ops correction, which ranks higher.
            allowEqual: true,
        });
        gpsStamped = stamped.written;
        gpsStampSkipReason = stamped.written ? null : stamped.reason || null;
        if (stamped.written) {
            const { queueListingAccuracy } = require('./listingAccuracy');
            queueListingAccuracy(pool, { listingId });
        }
    }

    // Surface activity on intake without mutating WA draft photo array.
    await pool
        .query(
            `UPDATE pending_listings
             SET updated_at = NOW()
             WHERE enqueued_listing_id = $1`,
            [listingId],
        )
        .catch(() => {});

    return {
        synced: true,
        listingId,
        mediaInserted,
        gpsStamped,
        gpsStampSkipReason,
        shotCount: shots.length,
        gpsCount: gpsShots.length,
        public_ok: false,
        note: 'Capture media staged private until gallery confirm',
    };
}

/**
 * Ops/seller confirm: make staged capture media public (and optional cover).
 * Never silently overwrites an existing marketing cover unless setCover=true.
 */
async function confirmCaptureGallery(listingId, {
    captureId = null,
    urls = null,
    setCover = false,
    confirmedBy = 'ops',
} = {}) {
    const id = String(listingId || '');
    if (!id) throw Object.assign(new Error('listingId required'), { status: 400 });

    const params = [id];
    let filter = `property_id::text = $1 AND source = 'capture' AND COALESCE(public_ok, FALSE) = FALSE`;
    if (captureId) {
        params.push(captureId);
        filter += ` AND capture_id = $${params.length}::uuid`;
    }
    if (Array.isArray(urls) && urls.length) {
        params.push(urls);
        filter += ` AND url = ANY($${params.length}::text[])`;
    }

    const { rows } = await pool.query(
        `UPDATE property_media
            SET public_ok = TRUE,
                gallery_confirmed_at = NOW(),
                gallery_confirmed_by = $${params.length + 1}
          WHERE ${filter}
          RETURNING id, url, position`,
        [...params, confirmedBy || 'ops'],
    );

    if (setCover && rows[0]?.url) {
        await pool.query(
            `UPDATE properties
                SET cover_image_url = $2, updated_at = NOW()
              WHERE id::text = $1 OR property_id = $1`,
            [id, rows[0].url],
        );
    }

    return {
        confirmed: rows.length,
        urls: rows.map((r) => r.url),
        badge: rows.length
            ? 'Photos taken at the property during Propabridge verification'
            : null,
    };
}

async function captureGalleryBadge(listingId) {
    const { rows } = await pool.query(
        `SELECT COUNT(*)::int AS n
           FROM property_media
          WHERE property_id::text = $1
            AND source = 'capture'
            AND public_ok IS TRUE`,
        [String(listingId)],
    );
    const n = rows[0]?.n || 0;
    return n > 0
        ? {
            has_verified_capture_photos: true,
            count: n,
            badge: 'Photos taken at the property during Propabridge verification',
          }
        : { has_verified_capture_photos: false, count: 0, badge: null };
}

/**
 * Batch-load the best capture summary per listing id (for intake list enrich).
 * Prefers complete → in_progress → pending over expired.
 */
async function summarizeCapturesForListingIds(listingIds) {
    const ids = [...new Set((listingIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
    const byListing = new Map();
    if (!ids.length) return byListing;

    const { rows } = await pool.query(
        `SELECT DISTINCT ON (listing_id) *
         FROM authenticated_captures
         WHERE listing_id = ANY($1::text[])
         ORDER BY listing_id,
           CASE status
             WHEN 'complete' THEN 0
             WHEN 'in_progress' THEN 1
             WHEN 'pending' THEN 2
             ELSE 3
           END,
           updated_at DESC NULLS LAST,
           created_at DESC`,
        [ids],
    );
    for (const row of rows) {
        const session = mapCapture(row);
        byListing.set(String(session.listingId), summarizeCapture(session));
    }
    return byListing;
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

/**
 * The listing a certificate belongs to, for the header of the public page.
 * Returns null rather than throwing when the listing has since been removed.
 */
async function certificateProperty(listingId) {
    const id = String(listingId || '').trim();
    if (!id) return null;
    try {
        const { rows } = await pool.query(
            `SELECT property_id, title, slug, location, neighbourhood, city,
                    bedrooms, bathrooms, price_label, listing_type
               FROM properties
              WHERE ($1 ~ '^[0-9]+$' AND id::text = $1)
                 OR ($1 !~ '^[0-9]+$' AND property_id = $1)
              LIMIT 1`,
            [id],
        );
        const r = rows[0];
        if (!r) return null;
        return {
            property_id: r.property_id || null,
            title: r.title || null,
            location: r.location || r.neighbourhood || r.city || null,
            bedrooms: r.bedrooms != null ? Number(r.bedrooms) || null : null,
            bathrooms: r.bathrooms != null ? Number(r.bathrooms) || null : null,
            price_label: r.price_label || null,
            listing_type: r.listing_type || null,
            url: r.slug ? `https://propabridge.com/properties-details/${r.slug}` : null,
        };
    } catch (e) {
        console.warn('[captures] certificate property lookup skipped:', e.message);
        return null;
    }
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
        const { sendSellerWhatsApp } = require('./twilio');
        const listingLabel = [listingTitle, location].filter(Boolean).join(' — ').slice(0, 120) || 'your listing';
        const result = await sendSellerWhatsApp(formatted, message, {
            templateContentSid: process.env.TWILIO_TEMPLATE_SELLER_CAPTURE || null,
            templateVariables: {
                1: listingLabel,
                2: captureUrl,
            },
        });
        const sid = result?.sid ? String(result.sid) : null;
        const isMock = Boolean(result?.mock) || (sid && String(sid).startsWith('mock_'));

        if (!result?.ok) {
            await outreach.recordOutreachEvent({
                pendingListingId: resolvedPendingId,
                listingId: session.listingId,
                captureToken: token,
                phone: formatted,
                kind: outreach.mapNotifyKind(kind),
                status: 'failed',
                messageSid: sid,
                messagePreview: message,
                metadata: {
                    captureUrl,
                    notifyKind: kind,
                    error: result?.error || 'WhatsApp undelivered',
                    errorCode: result?.errorCode || null,
                    twilioStatus: result?.status || null,
                    from: result?.from || null,
                    opsHint: result?.opsHint || null,
                    usedTemplate: Boolean(result?.usedTemplate),
                },
            });
            return {
                ok: false,
                error: result?.error || 'WhatsApp undelivered',
                errorCode: result?.errorCode || null,
                messageId: sid,
                captureUrl,
                phone: formatted,
                listingId: session.listingId,
                kind,
                opsHint: result?.opsHint || null,
                usedTemplate: Boolean(result?.usedTemplate),
            };
        }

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
            metadata: {
                captureUrl,
                notifyKind: kind,
                from: result.from || null,
                twilioStatus: result.status || null,
                usedTemplate: Boolean(result.usedTemplate),
            },
        });

        // Persist into Propa conversation history so the AI sees the capture link.
        let transcript = null;
        try {
            const { recordOpsOutboundInAdkSession } = require('./adkBridge');
            transcript = await recordOpsOutboundInAdkSession({
                phone: formatted,
                message,
                kind: outreach.mapNotifyKind(kind),
                captureUrl,
                captureToken: token,
                pendingListingId: resolvedPendingId,
                listingId: session.listingId,
                metadata: { notifyKind: kind, messageId: sid, from: result.from || null },
            });
        } catch (transcriptErr) {
            console.warn(
                '[authenticatedCaptures] ADK transcript persist failed:',
                transcriptErr.message || transcriptErr,
            );
        }

        return {
            ok: true,
            mock: Boolean(isMock),
            messageId: sid,
            captureUrl,
            phone: formatted,
            listingId: session.listingId,
            kind,
            transcript,
            from: result.from || null,
            twilioStatus: result.status || null,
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

/**
 * Junk / failed shot kinds from the latest complete capture — used to scope needs-info retakes.
 */
async function junkShotKindsForListing(listingId) {
    const id = String(listingId || '').trim();
    if (!id) return [];
    try {
        const { rows } = await pool.query(
            `SELECT shots FROM authenticated_captures
             WHERE listing_id = $1 AND status = 'complete'
             ORDER BY completed_at DESC NULLS LAST, created_at DESC
             LIMIT 1`,
            [id],
        );
        const shots = parseJson(rows[0]?.shots, []);
        if (!Array.isArray(shots)) return [];
        return shots
            .filter((s) => {
                const qa = s?.contentQa || s?.antiSpoof?.contentQa;
                return qa?.junk === true || qa?.ok === false || s?.antiSpoof?.pictureOfPicture;
            })
            .map((s) => s.kind)
            .filter(Boolean);
    } catch {
        return [];
    }
}

/**
 * Submit text fields requested on a needs-info / supplement session (e.g. title file #).
 */
async function submitCollectedFields(token, fieldsIn = {}) {
    const session = await getByToken(token);
    if (!session) throw Object.assign(new Error('Capture session not found'), { status: 404 });
    if (session.status === 'complete' || session.status === 'expired') {
        throw Object.assign(new Error('Session closed'), { status: 400 });
    }
    const allowed = new Set(requestedFields(session).map((f) => f.key));
    if (!allowed.size) {
        throw Object.assign(new Error('No fields requested on this session'), { status: 400 });
    }
    const next = { ...(session.collectedFields || {}) };
    for (const [key, raw] of Object.entries(fieldsIn || {})) {
        if (!allowed.has(key)) continue;
        const val = String(raw ?? '').trim();
        if (val) next[key] = val.slice(0, 120);
    }
    if (!Object.keys(next).length) {
        throw Object.assign(new Error('No valid field values'), { status: 400 });
    }

    if (next.title_file_number) {
        await pool
            .query(
                `UPDATE properties
                    SET title_file_no = $2, updated_at = NOW()
                  WHERE id::text = $1 OR property_id = $1`,
                [session.listingId, next.title_file_number],
            )
            .catch((e) => console.warn('[authenticatedCaptures] title_file_no update skipped:', e.message));
        await pool
            .query(
                `UPDATE listing_verifications
                    SET title_file_no = $2, updated_at = NOW()
                  WHERE listing_id::text = $1`,
                [session.listingId, next.title_file_number],
            )
            .catch(() => {});
    }

    const complete =
        shotsComplete(session, session.shots) && fieldsComplete(session, next);
    const nextStatus = complete ? 'complete' : 'in_progress';

    const { rows } = await pool.query(
        `UPDATE authenticated_captures
            SET collected_fields = $2::jsonb,
                status = $3::text,
                completed_at = CASE
                    WHEN $4::boolean THEN COALESCE(completed_at, NOW())
                    ELSE completed_at
                END,
                updated_at = NOW()
          WHERE token = $1::text
          RETURNING *`,
        [token, JSON.stringify(next), nextStatus, complete],
    );
    const updated = mapCapture(rows[0]);
    const remainingShots = updated.requiredShots.filter(
        (k) => !updated.shots.some((s) => s.kind === k),
    );
    const remainingFields = requestedFields(updated)
        .filter((f) => !String(updated.collectedFields?.[f.key] || '').trim())
        .map((f) => f.key);

    return {
        session: updated,
        complete,
        remaining: remainingShots,
        remainingFields,
        awardL2: !sessionIsSupplement(updated),
    };
}

module.exports = {
    DEFAULT_SHOTS,
    RESIDENTIAL_SHOTS,
    LAND_SHOTS,
    COMMERCIAL_SHOTS,
    shotsForPropertyType,
    isRealEvidenceUrl,
    getByToken,
    getActiveForListing,
    getReusableForListing,
    listForListing,
    createSession,
    addShot,
    submitCollectedFields,
    junkShotKindsForListing,
    sessionIsSupplement,
    issueChallenge,
    summarizeCapture,
    syncCaptureEvidenceToProperty,
    syncCaptureQaFindings,
    ensureCaptureContentQa,
    confirmCaptureGallery,
    captureGalleryBadge,
    summarizeCapturesForListingIds,
    upsertCertificate,
    getCertificate,
    getCertificateForListing,
    certificateProperty,
    publicCaptureUrl,
    buildCaptureInviteMessage,
    notifySellerWhatsApp,
    listNudgeCandidates,
};
