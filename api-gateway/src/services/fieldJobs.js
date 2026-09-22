/**
 * Field Jobs — durable L3 Looker / L4 Survey work orders.
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const { sendWhatsApp, formatNigerianPhone } = require('./twilio');
const { uploadToCDN } = require('./media/uploadToCDN');

const MAX_EVIDENCE_DATA_URL_BYTES = 3_500_000; // ~3.5MB base64 payload cap

function voIdFromListingId(listingId) {
    const m = String(listingId || '').match(/^vo:(VO-[0-9A-Fa-f]{8})$/i);
    return m ? m[1].toUpperCase() : null;
}

function samePhone(a, b) {
    const na = formatNigerianPhone(a) || String(a || '').replace(/\D/g, '');
    const nb = formatNigerianPhone(b) || String(b || '').replace(/\D/g, '');
    if (!na || !nb) return false;
    const da = String(na).replace(/\D/g, '');
    const db = String(nb).replace(/\D/g, '');
    return Boolean(da && db && da === db);
}

async function buyerPhonesForVoListing(listingId) {
    const voId = voIdFromListingId(listingId);
    if (!voId) return [];
    try {
        const { rows } = await pool.query(
            `SELECT contact_phone, whatsapp_from FROM verification_orders WHERE public_id = $1 LIMIT 1`,
            [voId]
        );
        const row = rows[0];
        if (!row) return [];
        return [row.contact_phone, row.whatsapp_from].filter(Boolean);
    } catch (err) {
        console.warn('[fieldJobs] buyer phone lookup skipped:', err.message);
        return [];
    }
}

function newEvidenceToken() {
    return `fld_${Date.now().toString(36)}_${crypto.randomBytes(12).toString('hex')}`;
}

function defaultChecklist(kind) {
    if (kind === 'survey_legal') {
        return {
            boundary_photos: false,
            title_docs_sighted: false,
            neighbor_confirm: false,
            gps_pins: false,
            notes_complete: false,
        };
    }
    return {
        gate: false,
        street: false,
        amenities: false,
        exterior: false,
        gps_captured: false,
    };
}

function checklistComplete(checklist) {
    if (!checklist || typeof checklist !== 'object') return false;
    const vals = Object.values(checklist);
    return vals.length > 0 && vals.every(Boolean);
}

/**
 * A real evidence item is one we could actually show a buyer: an uploaded image
 * that resolves to a URL. Rows with placeholder or empty entries do not count.
 */
function realEvidenceCount(evidence) {
    if (!Array.isArray(evidence)) return 0;
    return evidence.filter((e) => /^(https?:\/\/|data:image\/)/i.test(String(e?.url || ''))).length;
}

/**
 * The evidence gate behind "Field-verified by Propabridge".
 *
 * `status = 'qa_pass'` is an ops state — an admin clicked QA pass. It is NOT
 * evidence that a Looker attended. Until now the two were conflated: the public
 * badge keyed off the status string, and three of four production qa_pass jobs
 * carried zero evidence and an all-false checklist. This function is the single
 * place that decides whether a job may support a public field claim, and both
 * updateJobStatus (write time) and the tier logic (read time) go through it.
 */
function evaluateQaGate(job) {
    const evidenceCount = realEvidenceCount(job?.evidence);
    const listComplete = checklistComplete(job?.checklist);
    if (evidenceCount === 0 && !listComplete) {
        return { ok: false, reason: 'No evidence uploaded and checklist incomplete.', evidenceCount, listComplete };
    }
    if (evidenceCount === 0) {
        return { ok: false, reason: 'No evidence uploaded — a field visit must produce at least one photo.', evidenceCount, listComplete };
    }
    if (!listComplete) {
        const missing = Object.entries(job?.checklist || {})
            .filter(([, v]) => !v)
            .map(([k]) => k);
        return {
            ok: false,
            reason: missing.length
                ? `Checklist incomplete — outstanding: ${missing.join(', ')}.`
                : 'Checklist missing.',
            evidenceCount,
            listComplete,
        };
    }
    return { ok: true, reason: null, evidenceCount, listComplete };
}

function mapRow(row) {
    if (!row) return null;
    const evidence = Array.isArray(row.evidence)
        ? row.evidence
        : typeof row.evidence === 'string'
          ? JSON.parse(row.evidence || '[]')
          : row.evidence || [];
    const checklist =
        row.checklist && typeof row.checklist === 'object' && !Array.isArray(row.checklist)
            ? row.checklist
            : typeof row.checklist === 'string'
              ? JSON.parse(row.checklist || '{}')
              : {};
    return {
        id: row.id,
        listingId: String(row.listing_id),
        propertyId: row.property_id || null,
        titleSnapshot: row.title_snapshot || null,
        addressSnapshot: row.address_snapshot || null,
        tier: row.tier,
        kind: row.kind,
        status: row.status,
        vendorId: row.vendor_id || null,
        vendorName: row.vendor_name || null,
        vendorPhone: row.vendor_phone || null,
        notes: row.notes || null,
        evidence,
        checklist,
        evidenceToken: row.evidence_token,
        evidenceCount: Array.isArray(evidence) ? evidence.length : 0,
        // Evidence gate (migration 060). Only qaEvidenceOk === true may support a
        // public "Field-verified" claim; status = 'qa_pass' alone must not.
        qaEvidenceOk: row.qa_evidence_ok === undefined ? null : row.qa_evidence_ok,
        qaGateReason: row.qa_gate_reason || null,
        qaGateCheckedAt: row.qa_gate_checked_at ? new Date(row.qa_gate_checked_at).toISOString() : null,
        assignedAt: row.assigned_at ? new Date(row.assigned_at).toISOString() : null,
        submittedAt: row.submitted_at ? new Date(row.submitted_at).toISOString() : null,
        completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
        whatsappSentAt: row.whatsapp_sent_at ? new Date(row.whatsapp_sent_at).toISOString() : null,
        whatsappMessageId: row.whatsapp_message_id || null,
        whatsappError: row.whatsapp_error || null,
        createdBy: row.created_by || null,
        createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
        updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
        // legacy dashboard field names
        evidenceUrls: Array.isArray(evidence)
            ? evidence.map((e) => (e && e.url) || '').filter(Boolean)
            : [],
    };
}

function mapVendor(row) {
    if (!row) return null;
    return {
        id: row.id,
        name: row.name,
        phone: row.phone,
        role: row.role,
        active: row.active,
        notes: row.notes || null,
        createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    };
}

async function resolveListingSnapshot(listingId) {
    const id = String(listingId || '').trim();
    if (!id) return null;
    const { rows } = await pool.query(
        `SELECT id::text AS id, property_id, title, address, city, location, neighborhood
         FROM properties
         WHERE id::text = $1 OR property_id = $1
         LIMIT 1`,
        [id],
    );
    if (!rows[0]) {
        return {
            listingId: id,
            propertyId: null,
            titleSnapshot: null,
            addressSnapshot: null,
        };
    }
    const r = rows[0];
    const parts = [r.address || r.location, r.neighborhood, r.city].filter(Boolean);
    return {
        listingId: r.id,
        propertyId: r.property_id || null,
        titleSnapshot: r.title || null,
        addressSnapshot: parts.join(', ') || null,
    };
}

async function listVendors({ role, activeOnly = true } = {}) {
    const params = [];
    const where = [];
    if (activeOnly) where.push('active = true');
    if (role) {
        params.push(role === 'surveyor' || role === 'survey_legal' ? 'surveyor' : 'looker');
        where.push(`role = $${params.length}`);
    }
    const sql = `
        SELECT * FROM field_vendors
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY name ASC
    `;
    const { rows } = await pool.query(sql, params);
    return rows.map(mapVendor);
}

async function createVendor({ name, phone, role, notes } = {}) {
    const trimmedName = String(name || '').trim();
    const trimmedPhone = String(phone || '').trim();
    const resolvedRole =
        role === 'surveyor' || role === 'survey_legal' ? 'surveyor' : role === 'looker' ? 'looker' : null;

    if (!trimmedName) {
        throw Object.assign(new Error('name is required'), { status: 400 });
    }
    if (!trimmedPhone) {
        throw Object.assign(new Error('phone is required'), { status: 400 });
    }
    if (!resolvedRole) {
        throw Object.assign(new Error("role must be 'looker' or 'surveyor'"), { status: 400 });
    }

    const formatted = formatNigerianPhone(trimmedPhone) || trimmedPhone;
    const { rows } = await pool.query(
        `INSERT INTO field_vendors (name, phone, role, notes, active)
         VALUES ($1, $2, $3, $4, true)
         RETURNING *`,
        [trimmedName, formatted, resolvedRole, notes ? String(notes).trim() : null],
    );
    return mapVendor(rows[0]);
}

async function listJobs({ listingId, status, limit = 100 } = {}) {
    const params = [];
    const where = [];
    if (listingId) {
        params.push(String(listingId).trim());
        where.push(`listing_id = $${params.length}`);
    }
    if (status) {
        params.push(String(status).trim());
        where.push(`status = $${params.length}`);
    }
    const lim = Math.min(Math.max(parseInt(String(limit), 10) || 100, 1), 500);
    params.push(lim);
    const { rows } = await pool.query(
        `SELECT * FROM field_jobs
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY created_at DESC
         LIMIT $${params.length}`,
        params,
    );
    return rows.map(mapRow);
}

async function getJobById(id) {
    const { rows } = await pool.query(`SELECT * FROM field_jobs WHERE id = $1`, [id]);
    return mapRow(rows[0]);
}

async function getJobByToken(token) {
    const { rows } = await pool.query(`SELECT * FROM field_jobs WHERE evidence_token = $1`, [token]);
    return mapRow(rows[0]);
}

async function createJob({
    listingId,
    kind = 'looker',
    notes = null,
    createdBy = null,
    vendorName = null,
    vendorPhone = null,
    vendorId = null,
    titleSnapshot = null,
    addressSnapshot = null,
} = {}) {
    const resolvedKind = kind === 'survey_legal' ? 'survey_legal' : 'looker';
    const tier = resolvedKind === 'survey_legal' ? 'L4' : 'L3';
    const snap = await resolveListingSnapshot(listingId);
    if (!snap) throw new Error('listingId required');
    if (titleSnapshot) snap.titleSnapshot = String(titleSnapshot);
    if (addressSnapshot) snap.addressSnapshot = String(addressSnapshot);

    const token = newEvidenceToken();
    const checklist = defaultChecklist(resolvedKind);
    const { rows } = await pool.query(
        `INSERT INTO field_jobs (
            listing_id, property_id, title_snapshot, address_snapshot,
            tier, kind, status, vendor_id, vendor_name, vendor_phone,
            notes, evidence, checklist, evidence_token, created_by
         ) VALUES (
            $1, $2, $3, $4,
            $5, $6, 'queued', $7, $8, $9,
            $10, '[]'::jsonb, $11::jsonb, $12, $13
         )
         RETURNING *`,
        [
            snap.listingId,
            snap.propertyId,
            snap.titleSnapshot,
            snap.addressSnapshot,
            tier,
            resolvedKind,
            vendorId || null,
            vendorName || null,
            vendorPhone ? formatNigerianPhone(vendorPhone) || vendorPhone : null,
            notes || null,
            JSON.stringify(checklist),
            token,
            createdBy || null,
        ],
    );
    return mapRow(rows[0]);
}

/**
 * Reject listen/loopback/private hosts that Cloud Run / containers put in Host
 * (e.g. http://0.0.0.0:8080). Public WhatsApp links must never use these.
 */
function isUntrustedPublicBase(raw) {
    if (!raw || typeof raw !== 'string') return true;
    const trimmed = raw.trim();
    if (!trimmed) return true;
    try {
        const u = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
        const host = (u.hostname || '').toLowerCase();
        if (!host) return true;
        if (
            host === 'localhost' ||
            host === '127.0.0.1' ||
            host === '0.0.0.0' ||
            host === '::' ||
            host === '::1' ||
            host === '[::]' ||
            host === '[::1]'
        ) {
            return true;
        }
        if (host.endsWith('.internal') || host.endsWith('.local')) return true;
        // Private / link-local IPv4
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
            const parts = host.split('.').map((n) => Number(n));
            if (parts.some((n) => Number.isNaN(n) || n > 255)) return true;
            const [a, b] = parts;
            if (a === 10 || a === 127 || a === 0) return true;
            if (a === 192 && b === 168) return true;
            if (a === 172 && b >= 16 && b <= 31) return true;
            if (a === 169 && b === 254) return true;
        }
        return false;
    } catch {
        return true;
    }
}

function envPublicBase() {
    return (
        process.env.FIELD_JOBS_PUBLIC_BASE ||
        process.env.DASHBOARD_PUBLIC_URL ||
        process.env.PUBLIC_DASHBOARD_URL ||
        ''
    )
        .trim()
        .replace(/\/+$/, '');
}

/**
 * Prefer configured public dashboard URL over request-derived hosts.
 * Never emit 0.0.0.0 / localhost / private hosts in vendor WhatsApp links.
 */
function resolvePublicBase(candidate) {
    const fromEnv = envPublicBase();
    // Production: always prefer configured public URL over request Origin/Host.
    if (fromEnv && !isUntrustedPublicBase(fromEnv)) return fromEnv;

    const cand = (candidate || '').trim().replace(/\/+$/, '');
    if (cand && !isUntrustedPublicBase(cand)) return cand;
    return '';
}

function publicEvidenceUrl(token, baseUrl) {
    const base = resolvePublicBase(baseUrl);
    if (!base) return `/verify/field/${token}`;
    return `${base}/verify/field/${token}`;
}

function buildDispatchMessage(job, evidenceUrl) {
    const jobType = job.kind === 'survey_legal' ? 'Survey / legal (L4)' : 'Looker visit (L3)';
    const title = job.titleSnapshot || `Listing ${job.listingId}`;
    const address = job.addressSnapshot || 'Address on file';
    const checklistLines =
        job.kind === 'survey_legal'
            ? [
                  '- Boundary / site photos',
                  '- Sight title docs (if available)',
                  '- Neighbor / estate confirmation',
                  '- GPS pins at corners if possible',
                  '- Brief notes',
              ]
            : [
                  '- Gate / entrance photo',
                  '- Street context photo',
                  '- Amenities / compound',
                  '- Exterior front',
                  '- Capture GPS on site',
              ];

    return [
        `Propabridge Field Job`,
        ``,
        `Type: ${jobType}`,
        `Property: ${title}`,
        `Address: ${address}`,
        `Listing: ${job.propertyId || job.listingId}`,
        ``,
        `Checklist:`,
        ...checklistLines,
        ``,
        `Upload evidence & submit:`,
        evidenceUrl,
        ``,
        `Reply here if you cannot complete the visit.`,
        `— Propabridge Ops`,
    ].join('\n');
}

async function dispatchWhatsApp(job, { baseUrl } = {}) {
    if (!job.vendorPhone) {
        return {
            ok: false,
            error: 'No vendor phone on job',
            job,
        };
    }
    const buyerPhones = await buyerPhonesForVoListing(job.listingId || job.listing_id);
    if (buyerPhones.some((p) => samePhone(job.vendorPhone, p))) {
        console.warn(
            '[fieldJobs] refusing Looker field-job WhatsApp to verification buyer',
            job.listingId || job.listing_id
        );
        return {
            ok: false,
            error: 'Refusing to send Looker field-job checklist to the buyer WhatsApp',
            job,
        };
    }
    const evidenceUrl = publicEvidenceUrl(job.evidenceToken, baseUrl);
    const message = buildDispatchMessage(job, evidenceUrl);
    try {
        const result = await sendWhatsApp(job.vendorPhone, message);
        const sid =
            typeof result === 'string'
                ? result
                : result && result.sid
                  ? String(result.sid)
                  : null;
        const isMock = sid && String(sid).startsWith('mock_');
        const { rows } = await pool.query(
            `UPDATE field_jobs
             SET whatsapp_sent_at = NOW(),
                 whatsapp_message_id = $2,
                 whatsapp_error = $3,
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [
                job.id,
                sid,
                isMock
                    ? 'WhatsApp mock mode (ALLOW_WHATSAPP_MOCK or non-production) — assignment saved, message not sent'
                    : null,
            ],
        );
        return {
            ok: true,
            mock: Boolean(isMock),
            messageId: sid,
            evidenceUrl,
            warning: isMock
                ? 'WhatsApp mock mode — assignment saved; message was not sent to the vendor.'
                : null,
            job: mapRow(rows[0]),
        };
    } catch (err) {
        const { rows } = await pool.query(
            `UPDATE field_jobs
             SET whatsapp_error = $2,
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [job.id, err.message || 'WhatsApp send failed'],
        );
        return {
            ok: false,
            error: err.message || 'WhatsApp send failed',
            evidenceUrl,
            job: mapRow(rows[0]),
        };
    }
}

async function assignJob(
    jobId,
    { vendorId, vendorName, vendorPhone, notes, sendWhatsApp: doSend = true, baseUrl } = {},
) {
    let name = vendorName || null;
    let phone = vendorPhone || null;
    let resolvedVendorId = vendorId || null;

    if (resolvedVendorId) {
        const { rows: vendors } = await pool.query(
            `SELECT * FROM field_vendors WHERE id = $1 AND active = true`,
            [resolvedVendorId],
        );
        if (!vendors[0]) throw Object.assign(new Error('Vendor not found'), { status: 404 });
        name = name || vendors[0].name;
        phone = phone || vendors[0].phone;
    }

    if (!name || !phone) {
        throw Object.assign(new Error('vendorName and vendorPhone are required (or select a vendor)'), {
            status: 400,
        });
    }

    const formatted = formatNigerianPhone(phone) || phone;
    const { rows } = await pool.query(
        `UPDATE field_jobs
         SET status = 'assigned',
             vendor_id = $2,
             vendor_name = $3,
             vendor_phone = $4,
             notes = COALESCE($5, notes),
             assigned_at = COALESCE(assigned_at, NOW()),
             updated_at = NOW(),
             whatsapp_error = NULL
         WHERE id = $1
           AND status NOT IN ('cancelled', 'qa_pass')
         RETURNING *`,
        [jobId, resolvedVendorId, name, formatted, notes !== undefined ? notes : null],
    );
    if (!rows[0]) {
        throw Object.assign(new Error('Job not found or not assignable'), { status: 404 });
    }

    let job = mapRow(rows[0]);
    let dispatch = null;
    if (doSend) {
        dispatch = await dispatchWhatsApp(job, { baseUrl });
        job = dispatch.job || job;
    }
    return { job, dispatch };
}

async function updateJobStatus(jobId, { status, notes, issueCertificate, overrideEvidenceGate } = {}) {
    const allowed = new Set([
        'queued',
        'assigned',
        'in_progress',
        'submitted',
        'qa_pass',
        'qa_fail',
        'cancelled',
    ]);
    if (status && !allowed.has(status)) {
        throw Object.assign(new Error(`Invalid status: ${status}`), { status: 400 });
    }

    const existing = await getJobById(jobId);
    if (!existing) throw Object.assign(new Error('Job not found'), { status: 404 });

    // The evidence gate. qa_pass without evidence is now refused rather than
    // silently promoted to a public "Field-verified" badge. An admin can still
    // record the ops decision by passing overrideEvidenceGate — the job goes to
    // qa_pass but qa_evidence_ok stays false, so the badge is withheld.
    let gate = null;
    if (status === 'qa_pass') {
        gate = evaluateQaGate(existing);
        if (!gate.ok && !overrideEvidenceGate) {
            throw Object.assign(
                new Error(
                    `Cannot QA-pass this job: ${gate.reason} ` +
                    'Field-verified is a public claim and needs at least one evidence photo plus a complete checklist. ' +
                    'Send overrideEvidenceGate: true to record the ops decision without granting the public badge.'
                ),
                { status: 422, code: 'qa_evidence_required', gate }
            );
        }
    }

    const sets = ['updated_at = NOW()'];
    const params = [jobId];
    if (status) {
        params.push(status);
        sets.push(`status = $${params.length}`);
        if (status === 'submitted') {
            sets.push(`submitted_at = COALESCE(submitted_at, NOW())`);
        }
        if (status === 'qa_pass' || status === 'cancelled') {
            sets.push(`completed_at = NOW()`);
        }
        if (status === 'qa_pass' && gate) {
            params.push(gate.ok);
            sets.push(`qa_evidence_ok = $${params.length}`);
            params.push(gate.ok ? null : gate.reason);
            sets.push(`qa_gate_reason = $${params.length}`);
            sets.push(`qa_gate_checked_at = NOW()`);
        }
        // Leaving qa_pass (redo / fail / cancel) clears the gate stamp so a
        // stale TRUE can never keep a badge alive after the pass is revoked.
        if (status !== 'qa_pass' && existing.status === 'qa_pass') {
            sets.push(`qa_evidence_ok = NULL`);
            sets.push(`qa_gate_reason = NULL`);
            sets.push(`qa_gate_checked_at = NULL`);
        }
        if (status === 'assigned' || status === 'in_progress') {
            // redo path — clear completed/submitted markers lightly
            if (status === 'assigned' && existing.status === 'submitted') {
                sets.push(`submitted_at = NULL`);
                sets.push(`completed_at = NULL`);
            }
        }
    }
    if (notes !== undefined) {
        params.push(notes);
        sets.push(`notes = $${params.length}`);
    }

    const { rows } = await pool.query(
        `UPDATE field_jobs SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
        params,
    );
    const job = mapRow(rows[0]);

    // Outcome label (Track C). A QA-passed job that cleared the evidence gate means
    // a human stood on the plot and photographed it — the single most valuable
    // ground-truth event we generate. Record it with the decision snapshot frozen
    // as it was at this moment. Best-effort: never breaks the ops flow.
    if (status === 'qa_pass' && gate && gate.ok && job) {
        try {
            const outcomes = require('./verificationOutcomes');
            const evidenceUrls = (job.evidence || []).map((e) => e && e.url).filter(Boolean);
            await outcomes.recordOutcome(pool, {
                listingId: job.listingId,
                label: 'inspection_attended',
                source: 'looker',
                sourceRef: job.id,
                confidence: 0.95,
                note: `Field job ${job.kind} passed QA with ${gate.evidenceCount} evidence item(s) and a complete checklist.`,
                evidenceUrls,
                recordedBy: 'fieldJobs.updateJobStatus',
            });
            await outcomes.recordOutcome(pool, {
                listingId: job.listingId,
                label: 'property_matched_listing',
                source: 'looker',
                sourceRef: job.id,
                confidence: 0.7,
                note: 'Inferred from a passed field job with evidence — the checklist does not yet ask an explicit match question.',
                evidenceUrls,
                recordedBy: 'fieldJobs.updateJobStatus',
            });
        } catch (e) {
            console.warn('[fieldJobs] outcome label not recorded (non-fatal):', e.message);
        }
    }

    return {
        job,
        // A certificate is a public claim, so it follows the gate too.
        issueCertificate: Boolean(issueCertificate) && (!gate || gate.ok),
        qa_gate: gate,
    };
}

async function uploadEvidenceBuffer(buffer, contentType, _extHint) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 1024) {
        throw new Error(`Evidence image too small (${buffer?.length || 0} bytes)`);
    }
    try {
        return await uploadToCDN(buffer, contentType || 'image/jpeg', 'field-jobs/');
    } catch (err) {
        if (buffer.length > MAX_EVIDENCE_DATA_URL_BYTES) {
            throw new Error(
                `Evidence upload failed (${err.message}). Image too large for inline fallback.`,
            );
        }
        const b64 = buffer.toString('base64');
        const ct = contentType || 'image/jpeg';
        console.warn('[fieldJobs] durable upload failed, storing data URL fallback:', err.message);
        return `data:${ct};base64,${b64}`;
    }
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

async function addEvidence(token, { kind, imageDataUrl, lat, lng, accuracyM } = {}) {
    const job = await getJobByToken(token);
    if (!job) throw Object.assign(new Error('Job not found'), { status: 404 });
    if (['cancelled', 'qa_pass'].includes(job.status)) {
        throw Object.assign(new Error('Job is closed'), { status: 400 });
    }
    if (!kind || !String(kind).trim()) {
        throw Object.assign(new Error('kind required'), { status: 400 });
    }
    if (!imageDataUrl) {
        throw Object.assign(new Error('imageDataUrl required'), { status: 400 });
    }

    const { contentType, buffer } = await parseDataUrl(imageDataUrl);
    const url = await uploadEvidenceBuffer(
        buffer,
        contentType,
        contentType.includes('png') ? 'png' : 'jpg',
    );

    const item = {
        kind: String(kind).trim(),
        url,
        lat: lat != null && Number.isFinite(Number(lat)) ? Number(lat) : null,
        lng: lng != null && Number.isFinite(Number(lng)) ? Number(lng) : null,
        accuracyM:
            accuracyM != null && Number.isFinite(Number(accuracyM)) ? Number(accuracyM) : null,
        uploadedAt: new Date().toISOString(),
    };

    const nextEvidence = [...(job.evidence || []), item];
    const nextChecklist = { ...(job.checklist || {}) };
    if (kind in nextChecklist) nextChecklist[kind] = true;
    if (item.lat != null && item.lng != null && 'gps_captured' in nextChecklist) {
        nextChecklist.gps_captured = true;
    }
    if (item.lat != null && item.lng != null && 'gps_pins' in nextChecklist) {
        nextChecklist.gps_pins = true;
    }

    const nextStatus =
        job.status === 'queued' || job.status === 'assigned' ? 'in_progress' : job.status;

    const { rows } = await pool.query(
        `UPDATE field_jobs
         SET evidence = $2::jsonb,
             checklist = $3::jsonb,
             status = $4,
             updated_at = NOW()
         WHERE evidence_token = $1
         RETURNING *`,
        [token, JSON.stringify(nextEvidence), JSON.stringify(nextChecklist), nextStatus],
    );
    return mapRow(rows[0]);
}

async function updateChecklist(token, checklistPatch = {}) {
    const job = await getJobByToken(token);
    if (!job) throw Object.assign(new Error('Job not found'), { status: 404 });
    if (['cancelled', 'qa_pass'].includes(job.status)) {
        throw Object.assign(new Error('Job is closed'), { status: 400 });
    }
    const next = { ...(job.checklist || {}) };
    for (const [k, v] of Object.entries(checklistPatch || {})) {
        if (k in next) next[k] = Boolean(v);
    }
    const { rows } = await pool.query(
        `UPDATE field_jobs
         SET checklist = $2::jsonb,
             status = CASE WHEN status IN ('queued', 'assigned') THEN 'in_progress' ELSE status END,
             updated_at = NOW()
         WHERE evidence_token = $1
         RETURNING *`,
        [token, JSON.stringify(next)],
    );
    return mapRow(rows[0]);
}

async function submitJob(token, { notes } = {}) {
    const job = await getJobByToken(token);
    if (!job) throw Object.assign(new Error('Job not found'), { status: 404 });
    if (['cancelled', 'qa_pass'].includes(job.status)) {
        throw Object.assign(new Error('Job is closed'), { status: 400 });
    }
    if (!job.evidence || job.evidence.length < 1) {
        throw Object.assign(new Error('Upload at least one evidence photo before submitting'), {
            status: 400,
        });
    }

    const { rows } = await pool.query(
        `UPDATE field_jobs
         SET status = 'submitted',
             submitted_at = NOW(),
             notes = CASE WHEN $2::text IS NULL OR $2 = '' THEN notes ELSE
                 CASE WHEN notes IS NULL OR notes = '' THEN $2 ELSE notes || E'\\n' || $2 END
             END,
             updated_at = NOW()
         WHERE evidence_token = $1
         RETURNING *`,
        [token, notes || null],
    );
    return mapRow(rows[0]);
}

async function requestRedo(jobId, { notes } = {}) {
    return updateJobStatus(jobId, {
        status: 'assigned',
        notes: notes || 'QA requested redo — please re-upload evidence.',
    });
}

module.exports = {
    listVendors,
    createVendor,
    listJobs,
    getJobById,
    getJobByToken,
    createJob,
    assignJob,
    updateJobStatus,
    voIdFromListingId,
    samePhone,
    dispatchWhatsApp,
    addEvidence,
    updateChecklist,
    submitJob,
    requestRedo,
    publicEvidenceUrl,
    resolvePublicBase,
    isUntrustedPublicBase,
    checklistComplete,
    evaluateQaGate,
    realEvidenceCount,
    defaultChecklist,
    mapRow,
};
