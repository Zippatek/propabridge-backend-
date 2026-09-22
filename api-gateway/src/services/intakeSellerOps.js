/**
 * Seller-led intake ops at scale:
 * - Request capture (pending or enqueued) + WhatsApp
 * - Request missing info WhatsApp
 * - Bulk capture with rate limit
 * - 48h one-shot nudge
 * - Smart agency findOrCreate (≥3 listings) — non-destructive
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const { formatNigerianPhone, sendWhatsApp, sendSellerWhatsApp } = require('./twilio');
const captures = require('./authenticatedCaptures');
const { acquireWhatsAppSlot } = require('./waRateLimit');
const {
    buildAgencyInviteMessage,
    buildMissingInfoMessage,
    buildPriceSuggestionMessage,
    buildNeedsInfoDecisionMessage,
    buildRejectedDecisionMessage,
} = require('./sellerWhatsAppCopy');
const { resolvePublicBase } = require('./fieldJobs');
const { normalizePropertyType } = require('../utils/normalizePropertyType');
const { normalizeImage } = require('./media/normalizeImage');
const { toPublicMediaUrl, isCanonicalMediaUrl } = require('./media/publicMediaUrl');
const {
    computePriceOpinion,
    persistPriceOpinion,
    formatNairaCompact,
    parsePriceNg,
} = require('./priceIntelligence');
const { normalizeSubjectLocation } = require('./normalizeLocation');
const outreach = require('./intakeOutreach');

const AGENCY_THRESHOLD = Number(process.env.INTAKE_AGENCY_THRESHOLD || 3);
const AGENCY_SUBMITTER_TYPES = new Set(['agent', 'esv', 'corporate']);

function phoneVariants(raw) {
    const stripped = String(raw || '').replace(/^whatsapp:/i, '').trim();
    const formatted = formatNigerianPhone(stripped) || stripped;
    if (!formatted) return [];
    const digits = formatted.replace(/\D/g, '');
    const local = digits.startsWith('234') && digits.length >= 13 ? `0${digits.slice(3)}` : digits;
    const e164 = digits.startsWith('234') ? `+${digits}` : formatted.startsWith('+') ? formatted : `+${digits}`;
    const set = new Set(
        [formatted, digits, local, e164, `+${digits}`, `whatsapp:${e164}`, stripped].filter(Boolean),
    );
    return [...set];
}

/**
 * Mirror intake photo URLs (often Twilio) into GCS/CDN so property_media CHECK accepts them.
 */
async function normalizeIntakePhotos(photos) {
    const list = Array.isArray(photos) ? photos : [];
    const out = [];
    for (const raw of list.slice(0, 12)) {
        if (!raw || typeof raw !== 'string' || !/^https?:\/\//i.test(raw)) continue;
        try {
            const existing = toPublicMediaUrl(raw);
            if (existing && isCanonicalMediaUrl(existing)) {
                out.push(existing);
                continue;
            }
            const normalized = await normalizeImage(raw);
            const pub = normalized ? toPublicMediaUrl(normalized) || normalized : null;
            if (pub && isCanonicalMediaUrl(pub)) {
                out.push(pub);
            } else if (pub) {
                console.warn('[intakeSellerOps] normalize returned non-canonical URL, skipping:', String(pub).slice(0, 80));
            } else {
                console.warn('[intakeSellerOps] normalizeImage returned null for:', raw.slice(0, 120));
            }
        } catch (err) {
            console.error('[intakeSellerOps] photo normalize failed:', err.message || err);
        }
    }
    return out;
}

async function getPending(pendingId) {
    const { rows } = await pool.query(`SELECT * FROM pending_listings WHERE id::text = $1`, [
        String(pendingId),
    ]);
    return rows[0] || null;
}

/**
 * Count pending/approved intake rows + properties already on an agency with this phone.
 * Also counts orphan enqueued properties (agency_id NULL) linked via pending rows —
 * those used to be invisible and blocked the ≥3 agency promote path.
 */
async function countSellerVolume(phone) {
    const variants = phoneVariants(phone);
    if (!variants.length) return { pendingOrApproved: 0, properties: 0, orphans: 0, total: 0 };

    const { rows: pendingRows } = await pool.query(
        `SELECT COUNT(*)::int AS c FROM pending_listings
         WHERE status IN ('pending', 'approved')
           AND submitter_phone = ANY($1::text[])`,
        [variants],
    );
    const pendingOrApproved = pendingRows[0]?.c || 0;

    const { rows: propRows } = await pool.query(
        `SELECT COUNT(*)::int AS c
         FROM properties p
         JOIN agencies a ON a.id = p.agency_id
         WHERE a.phone = ANY($1::text[])`,
        [variants],
    );
    const properties = propRows[0]?.c || 0;

    const { rows: orphanRows } = await pool.query(
        `SELECT COUNT(DISTINCT p.id)::int AS c
         FROM properties p
         JOIN pending_listings pl ON pl.enqueued_listing_id IS NOT NULL
           AND pl.enqueued_listing_id = p.id::text
         WHERE pl.submitter_phone = ANY($1::text[])
           AND p.agency_id IS NULL`,
        [variants],
    );
    const orphans = orphanRows[0]?.c || 0;

    return {
        pendingOrApproved,
        properties,
        orphans,
        total: Math.max(pendingOrApproved, properties + orphans),
    };
}

/**
 * Find agency by phone; else create name-only unclaimed. Never mutates active agencies' identity.
 * Returns { agency, created, inviteToken?, inviteUrl?, whatsapp? }
 */
async function findOrCreateAgencyForSeller({
    phone,
    name,
    publicBaseUrl,
    sendInviteWhatsApp = true,
    listingCount = null,
} = {}) {
    const formatted = formatNigerianPhone(phone) || String(phone || '').trim();
    if (!formatted) return null;

    const variants = phoneVariants(formatted);
    const displayName =
        (name && String(name).trim()) || `Agent ${formatted.replace(/^\+234/, '0')}`;

    const { rows: existing } = await pool.query(
        `SELECT id::text AS id, name, email, phone, status, invite_token, invite_expires_at, wa_invite_sent_at
         FROM agencies
         WHERE phone = ANY($1::text[])
         ORDER BY
           CASE status
             WHEN 'active' THEN 0
             WHEN 'invited' THEN 1
             WHEN 'unclaimed' THEN 2
             ELSE 3
           END,
           created_at ASC
         LIMIT 1`,
        [variants],
    );

    let agency = existing[0] || null;
    let created = false;

    if (!agency) {
        const { rows } = await pool.query(
            `INSERT INTO agencies (name, phone, status, onboarded_by, created_at)
             VALUES ($1, $2, 'unclaimed', 'intake-seller-ops', NOW())
             RETURNING id::text AS id, name, email, phone, status, invite_token, invite_expires_at, wa_invite_sent_at`,
            [displayName, formatted],
        );
        agency = rows[0];
        created = true;
    } else if (!agency.phone) {
        await pool.query(
            `UPDATE agencies SET phone = COALESCE(phone, $2), updated_at = NOW() WHERE id::text = $1`,
            [agency.id, formatted],
        );
        agency.phone = formatted;
    }

    // Attach orphan intake-enqueued properties for this phone's pending rows (non-destructive).
    await attachPendingListingsToAgency(agency.id, variants);

    const result = { agency, created, invited: false, whatsapp: null, inviteUrl: null };

    // Active / paused: login already exists — do not re-invite or overwrite.
    if (agency.status === 'active' || agency.status === 'paused') {
        return result;
    }

    // Mint / refresh invite token for unclaimed | invited.
    let inviteToken = agency.invite_token;
    const expired =
        !agency.invite_expires_at || new Date(agency.invite_expires_at).getTime() < Date.now();
    if (!inviteToken || expired || agency.status === 'unclaimed') {
        inviteToken = crypto.randomBytes(24).toString('hex');
        const inviteExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        await pool.query(
            `UPDATE agencies
             SET invite_token = $2,
                 invite_expires_at = $3,
                 status = 'invited',
                 updated_at = NOW()
             WHERE id::text = $1
               AND status IN ('unclaimed', 'invited')`,
            [agency.id, inviteToken, inviteExpires],
        );
        agency.status = 'invited';
        agency.invite_token = inviteToken;
        result.invited = true;
    }

    const base = resolvePublicBase(publicBaseUrl) || 'https://app.propabridge.com';
    const inviteUrl = `${base}/agency/accept-invite?token=${inviteToken}`;
    result.inviteUrl = inviteUrl;

    if (!sendInviteWhatsApp) return result;

    // Don't spam — one WA invite per agency unless never sent.
    if (agency.wa_invite_sent_at) {
        result.whatsapp = { ok: true, skipped: true, reason: 'wa_invite_already_sent' };
        return result;
    }

    try {
        await acquireWhatsAppSlot();
        const message = buildAgencyInviteMessage({
            agencyName: agency.name || displayName,
            listingCount,
            inviteUrl,
        });
        const wa = await sendWhatsApp(formatted, message, { opsChannel: true });
        const sid =
            typeof wa === 'string' ? wa : wa && wa.sid ? String(wa.sid) : null;
        const isMock = Boolean(wa && wa.mock) || (sid && String(sid).startsWith('mock_'));
        await pool.query(
            `UPDATE agencies SET wa_invite_sent_at = NOW(), updated_at = NOW() WHERE id::text = $1`,
            [agency.id],
        );
        await outreach.recordOutreachEvent({
            agencyId: agency.id,
            phone: formatted,
            kind: 'agency_invite',
            status: isMock ? 'mock' : 'sent',
            messageSid: sid,
            messagePreview: message,
            metadata: { inviteUrl, listingCount },
        });
        result.whatsapp = { ok: true, mock: isMock, messageId: sid, inviteUrl };
    } catch (err) {
        await outreach.recordOutreachEvent({
            agencyId: agency.id,
            phone: formatted,
            kind: 'agency_invite',
            status: 'failed',
            messagePreview: null,
            metadata: { inviteUrl, error: err.message || 'Agency invite WhatsApp failed' },
        });
        result.whatsapp = { ok: false, error: err.message || 'Agency invite WhatsApp failed', inviteUrl };
    }

    return result;
}

async function attachPendingListingsToAgency(agencyId, phoneVariants) {
    if (!agencyId || !phoneVariants?.length) return { pendingUpdated: 0, propertiesUpdated: 0 };

    const { rowCount: pendingUpdated } = await pool.query(
        `UPDATE pending_listings
         SET agency_id = $1::uuid, updated_at = NOW()
         WHERE submitter_phone = ANY($2::text[])
           AND status IN ('pending', 'approved')
           AND (agency_id IS NULL OR agency_id = $1::uuid)`,
        [agencyId, phoneVariants],
    );

    // Properties linked via enqueued_listing_id — only if agency_id null (non-destructive).
    const { rowCount: propertiesUpdated } = await pool.query(
        `UPDATE properties p
         SET agency_id = $1::uuid, updated_at = NOW()
         FROM pending_listings pl
         WHERE pl.enqueued_listing_id IS NOT NULL
           AND pl.enqueued_listing_id = p.id::text
           AND pl.submitter_phone = ANY($2::text[])
           AND p.agency_id IS NULL`,
        [agencyId, phoneVariants],
    );

    return { pendingUpdated: pendingUpdated || 0, propertiesUpdated: propertiesUpdated || 0 };
}

/**
 * Soft-enqueue: create verification-queue property without approving pending row.
 * Reuses enqueued_listing_id when present.
 */
async function enqueuePendingForCapture(pending, { agencyId = null } = {}) {
    if (pending.enqueued_listing_id) {
        // Still try to heal missing media if intake photos exist and listing has none.
        try {
            await syncIntakePhotosOntoListing(String(pending.enqueued_listing_id), pending.photos);
        } catch (err) {
            console.warn('[intakeSellerOps] media heal on reuse failed:', err.message || err);
        }
        return { listingId: String(pending.enqueued_listing_id), reused: true };
    }

    // Keep raw type in the display title; normalize only for properties.property_type CHECK.
    const title = `${pending.property_type || 'Property'} — ${pending.location || 'Nigeria'}`;
    const listingType = pending.intent === 'sell' ? 'sale' : 'rent';
    const description =
        pending.description || `WhatsApp intake ${pending.id} (capture requested)`;
    const propertyType = normalizePropertyType(pending.property_type);

    // Twilio Media URLs must be mirrored to GCS before property_media insert (CHECK constraint).
    const normalizedPhotos = await normalizeIntakePhotos(pending.photos);
    const coverImage = normalizedPhotos[0] || null;

    const { rows } = await pool.query(
        `INSERT INTO properties (
            title, overview, description, price, property_type, listing_type,
            bedrooms, bathrooms, city, address,
            verification_status, status, agency_id, cover_image_url,
            title_type, created_at, updated_at
         ) VALUES (
            $1, $2, $2, $3, $4, $5,
            $6, $7, $8, $8,
            'submitted', 'pending', $9, $10,
            $11, NOW(), NOW()
         ) RETURNING id::text AS id`,
        [
            title,
            description,
            pending.price != null ? String(pending.price) : null,
            propertyType,
            listingType,
            pending.bedrooms != null ? String(pending.bedrooms) : null,
            pending.bathrooms != null ? String(pending.bathrooms) : null,
            pending.location || 'Abuja',
            agencyId || pending.agency_id || null,
            coverImage,
            pending.title_type || null,
        ],
    );

    const listingId = rows[0].id;
    await pool.query(
        `UPDATE pending_listings
         SET enqueued_listing_id = $2, updated_at = NOW()
         WHERE id::text = $1`,
        [String(pending.id), listingId],
    );

    if (normalizedPhotos.length) {
        for (let i = 0; i < normalizedPhotos.length; i++) {
            const url = normalizedPhotos[i];
            try {
                await pool.query(
                    `INSERT INTO property_media (property_id, url, position)
                     VALUES ($1, $2, $3)
                     ON CONFLICT DO NOTHING`,
                    [listingId, url, i],
                );
            } catch (err) {
                console.error(
                    `[intakeSellerOps] property_media insert failed listing=${listingId} pos=${i}:`,
                    err.message || err,
                );
            }
        }
        // Best-effort: also keep properties.images JSONB in sync when column exists.
        try {
            await pool.query(
                `UPDATE properties SET images = $2::jsonb, updated_at = NOW() WHERE id::text = $1`,
                [listingId, JSON.stringify(normalizedPhotos)],
            );
        } catch {
            /* images column may not exist on older schemas */
        }
    } else if (Array.isArray(pending.photos) && pending.photos.length) {
        console.warn(
            `[intakeSellerOps] enqueue listing=${listingId} had ${pending.photos.length} intake photos but 0 survived GCS normalize`,
        );
    }

    return { listingId, reused: false, photosSynced: normalizedPhotos.length };
}

/**
 * If a reused listing has no media yet, copy normalized intake photos onto it.
 */
async function syncIntakePhotosOntoListing(listingId, photos) {
    if (!listingId || !Array.isArray(photos) || !photos.length) return 0;
    const { rows } = await pool.query(
        `SELECT COUNT(*)::int AS c FROM property_media WHERE property_id::text = $1`,
        [String(listingId)],
    );
    if ((rows[0]?.c || 0) > 0) return 0;

    const normalizedPhotos = await normalizeIntakePhotos(photos);
    if (!normalizedPhotos.length) return 0;

    for (let i = 0; i < normalizedPhotos.length; i++) {
        try {
            await pool.query(
                `INSERT INTO property_media (property_id, url, position)
                 VALUES ($1, $2, $3)
                 ON CONFLICT DO NOTHING`,
                [listingId, normalizedPhotos[i], i],
            );
        } catch (err) {
            console.error('[intakeSellerOps] media heal insert failed:', err.message || err);
        }
    }
    await pool.query(
        `UPDATE properties
         SET cover_image_url = COALESCE(cover_image_url, $2), updated_at = NOW()
         WHERE id::text = $1`,
        [listingId, normalizedPhotos[0]],
    );
    return normalizedPhotos.length;
}

async function maybePromoteAgency(pending, publicBaseUrl) {
    const phone = pending.submitter_phone;
    if (!phone) {
        return { skipped: true, reason: 'no_phone', volume: null, threshold: AGENCY_THRESHOLD };
    }

    const volume = await countSellerVolume(phone);
    const submitterType = String(pending.submitter_type || '').toLowerCase().trim();
    const agencyPath = AGENCY_SUBMITTER_TYPES.has(submitterType);
    const aboveThreshold =
        volume.total >= AGENCY_THRESHOLD || volume.pendingOrApproved >= AGENCY_THRESHOLD;

    // Always attach to an existing agency for this phone, even below create-threshold.
    const variants = phoneVariants(phone);
    const { rows: existing } = await pool.query(
        `SELECT id::text AS id, name, email, phone, status
         FROM agencies
         WHERE phone = ANY($1::text[])
         ORDER BY
           CASE status
             WHEN 'active' THEN 0
             WHEN 'invited' THEN 1
             WHEN 'unclaimed' THEN 2
             ELSE 3
           END,
           created_at ASC
         LIMIT 1`,
        [variants],
    );
    if (existing[0] && !aboveThreshold && !agencyPath) {
        await attachPendingListingsToAgency(existing[0].id, variants);
        if (pending.id) {
            await pool.query(
                `UPDATE pending_listings SET agency_id = $2::uuid, updated_at = NOW() WHERE id::text = $1`,
                [String(pending.id), existing[0].id],
            );
        }
        // Also attach the just-enqueued listing if present.
        if (pending.enqueued_listing_id) {
            await pool.query(
                `UPDATE properties SET agency_id = $2::uuid, updated_at = NOW()
                 WHERE id::text = $1 AND agency_id IS NULL`,
                [String(pending.enqueued_listing_id), existing[0].id],
            );
        }
        return {
            skipped: false,
            linkedExisting: true,
            volume,
            threshold: AGENCY_THRESHOLD,
            agency: existing[0],
            created: false,
            invited: false,
        };
    }

    if (!aboveThreshold && !agencyPath) {
        return { skipped: true, reason: 'below_threshold', volume, threshold: AGENCY_THRESHOLD };
    }

    const result = await findOrCreateAgencyForSeller({
        phone,
        name: pending.submitter_name,
        publicBaseUrl,
        sendInviteWhatsApp: true,
        listingCount: Math.max(volume.total, volume.pendingOrApproved, 1),
    });
    if (result?.agency?.id) {
        await pool.query(
            `UPDATE pending_listings SET agency_id = $2::uuid, updated_at = NOW() WHERE id::text = $1`,
            [String(pending.id), result.agency.id],
        );
        if (pending.enqueued_listing_id) {
            await pool.query(
                `UPDATE properties SET agency_id = $2::uuid, updated_at = NOW()
                 WHERE id::text = $1 AND agency_id IS NULL`,
                [String(pending.enqueued_listing_id), result.agency.id],
            );
        }
    }
    return {
        skipped: false,
        volume,
        threshold: AGENCY_THRESHOLD,
        agencyPath,
        ...result,
    };
}

/**
 * Create/reuse capture + WhatsApp seller. Does NOT approve pending.
 */
async function requestCapture({
    pendingId,
    publicBaseUrl,
    forceNew = false,
    skipWhatsApp = false,
    promoteAgency = true,
} = {}) {
    const pending = await getPending(pendingId);
    if (!pending) throw Object.assign(new Error('Pending listing not found'), { status: 404 });
    if (!pending.submitter_phone) {
        throw Object.assign(new Error('No submitter_phone on intake'), { status: 400 });
    }

    let agencyResult = null;
    if (promoteAgency) {
        try {
            agencyResult = await maybePromoteAgency(pending, publicBaseUrl);
        } catch (e) {
            agencyResult = { error: e.message };
        }
    }

    const agencyId =
        agencyResult?.agency?.id || pending.agency_id || null;

    const { listingId, reused: listingReused } = await enqueuePendingForCapture(pending, {
        agencyId,
    });

    // Refresh coords if any
    let lat = null;
    let lng = null;
    try {
        const { rows } = await pool.query(
            `SELECT latitude, longitude FROM properties WHERE id::text = $1`,
            [listingId],
        );
        if (rows[0]) {
            lat = rows[0].latitude != null ? Number(rows[0].latitude) : null;
            lng = rows[0].longitude != null ? Number(rows[0].longitude) : null;
        }
    } catch {
        /* ignore */
    }

    const geofence =
        Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng, radiusM: 200 } : null;

    const created = await captures.createSession({
        listingId,
        propertyType: pending.property_type || null,
        geofence,
        createdBy: 'intake-request-capture',
        forceNew: !!forceNew,
    });

    const listingTitle = `${pending.property_type || 'Property'} — ${pending.location || 'Nigeria'}`;
    let whatsapp = null;
    if (!skipWhatsApp) {
        await acquireWhatsAppSlot();
        whatsapp = await captures.notifySellerWhatsApp({
            token: created.session.token,
            phone: pending.submitter_phone,
            listingTitle,
            location: pending.location,
            publicBaseUrl,
            kind: 'invite',
            pendingListingId: String(pending.id),
        });
    }

    return {
        ok: true,
        pendingId: String(pending.id),
        listingId,
        listingReused,
        capture: {
            token: created.session.token,
            reused: created.reused,
            captureUrl: captures.publicCaptureUrl(created.session.token, publicBaseUrl),
            status: created.session.status,
        },
        whatsapp,
        agency: agencyResult,
    };
}

async function requestMissingInfo({
    pendingId,
    missing = [],
    publicBaseUrl,
    includeCaptureLink = true,
    forceResend = false,
} = {}) {
    const pending = await getPending(pendingId);
    if (!pending) throw Object.assign(new Error('Pending listing not found'), { status: 404 });
    if (!pending.submitter_phone) {
        throw Object.assign(new Error('No submitter_phone on intake'), { status: 400 });
    }

    const debounceMinutes = Math.max(
        1,
        Number(process.env.MISSING_INFO_DEBOUNCE_MINUTES) || 45,
    );
    if (
        !forceResend &&
        (await outreach.wasRecentlyContacted(String(pending.id), {
            kind: 'missing_info',
            minutes: debounceMinutes,
        }))
    ) {
        return {
            ok: true,
            skipped: true,
            reason: 'missing_info_debounced',
            pendingId: String(pending.id),
            debounceMinutes,
            whatsapp: { ok: true, skipped: true, reason: 'missing_info_debounced' },
        };
    }

    const missingLines = Array.isArray(missing) && missing.length
        ? missing.map(String)
        : inferMissingFields(pending);

    let captureUrl = null;
    let agencyEditUrl = null;

    if (includeCaptureLink) {
        try {
            // Always mint a fresh open session — never resend a spent complete URL.
            const cap = await requestCapture({
                pendingId,
                publicBaseUrl,
                forceNew: true,
                skipWhatsApp: true,
                promoteAgency: true,
            });
            captureUrl = cap.capture?.captureUrl || null;
            if (cap.agency?.inviteUrl) agencyEditUrl = cap.agency.inviteUrl;
            else if (cap.agency?.agency?.id) {
                const base = resolvePublicBase(publicBaseUrl) || 'https://app.propabridge.com';
                agencyEditUrl = `${base}/agency/listings`;
            }
        } catch {
            /* still send missing-info text */
        }
    }

    const listingTitle = `${pending.property_type || 'Property'} — ${pending.location || 'Nigeria'}`;
    const message = buildMissingInfoMessage({
        listingTitle,
        location: pending.location,
        missingLines,
        captureUrl,
        agencyEditUrl,
    });

    await acquireWhatsAppSlot();
    const formatted = formatNigerianPhone(pending.submitter_phone) || pending.submitter_phone;
    try {
        // Seller-facing: same Propa chat From (not OPS/UK). Poll delivery so UI doesn't lie.
        const missingSummary = missingLines.slice(0, 4).join('; ').slice(0, 200) || 'more details';
        const nextStep = captureUrl
            ? `Open your capture link at the property: ${captureUrl}`
            : 'Reply on WhatsApp with the missing detail.';
        const wa = await sendSellerWhatsApp(formatted, message, {
            templateContentSid: process.env.TWILIO_TEMPLATE_SELLER_NEEDS_INFO || null,
            templateVariables: {
                1: listingTitle.slice(0, 120),
                2: missingSummary,
                3: nextStep.slice(0, 900),
            },
        });
        const sid = wa?.sid ? String(wa.sid) : null;
        const isMock = Boolean(wa?.mock) || (sid && String(sid).startsWith('mock_'));
        if (!wa?.ok) {
            await outreach.recordOutreachEvent({
                pendingListingId: String(pending.id),
                listingId: pending.enqueued_listing_id || null,
                phone: formatted,
                kind: 'missing_info',
                status: 'failed',
                messageSid: sid,
                messagePreview: message,
                metadata: {
                    missing: missingLines,
                    captureUrl,
                    error: wa?.error || 'WhatsApp undelivered',
                    errorCode: wa?.errorCode || null,
                    from: wa?.from || null,
                    opsHint: wa?.opsHint || null,
                },
            });
            return {
                ok: false,
                pendingId: String(pending.id),
                missing: missingLines,
                captureUrl,
                whatsapp: {
                    ok: false,
                    error: wa?.error || 'WhatsApp undelivered',
                    errorCode: wa?.errorCode || null,
                    messageId: sid,
                    phone: formatted,
                    opsHint: wa?.opsHint || null,
                    captureUrl,
                },
            };
        }
        await outreach.recordOutreachEvent({
            pendingListingId: String(pending.id),
            listingId: pending.enqueued_listing_id || null,
            phone: formatted,
            kind: 'missing_info',
            status: isMock ? 'mock' : 'sent',
            messageSid: sid,
            messagePreview: message,
            metadata: { missing: missingLines, captureUrl, agencyEditUrl, from: wa.from || null },
        });
        try {
            const { recordOpsOutboundInAdkSession } = require('./adkBridge');
            await recordOpsOutboundInAdkSession({
                phone: formatted,
                message,
                kind: 'missing_info',
                captureUrl,
                pendingListingId: String(pending.id),
                listingId: pending.enqueued_listing_id || null,
                metadata: { messageId: sid, from: wa.from || null },
            });
        } catch (e) {
            console.warn('[intakeSellerOps] ADK transcript persist failed:', e.message);
        }
        return {
            ok: true,
            pendingId: String(pending.id),
            missing: missingLines,
            captureUrl,
            agencyEditUrl,
            whatsapp: { ok: true, mock: isMock, messageId: sid, phone: formatted },
        };
    } catch (err) {
        await outreach.recordOutreachEvent({
            pendingListingId: String(pending.id),
            listingId: pending.enqueued_listing_id || null,
            phone: formatted,
            kind: 'missing_info',
            status: 'failed',
            messagePreview: message,
            metadata: { missing: missingLines, captureUrl, error: err.message },
        });
        return {
            ok: false,
            pendingId: String(pending.id),
            missing: missingLines,
            captureUrl,
            whatsapp: { ok: false, error: err.message, phone: formatted },
        };
    }
}

function inferMissingFields(pending) {
    const missing = [];
    if (!pending.location || String(pending.location).trim().length < 4) {
        missing.push('Clearer location (area + landmark)');
    }
    if (!pending.title_type) missing.push('Title document type / file no.');
    const photos = Array.isArray(pending.photos) ? pending.photos : [];
    if (photos.length < 3) missing.push('More photos (at least 3 clear ones)');
    if (!pending.price) missing.push('Asking price');
    if (!pending.bedrooms && normalizePropertyType(pending.property_type) !== 'land') missing.push('Bedroom count');
    if (!missing.length) {
        missing.push('Title file no.');
        missing.push('Clearer location');
        missing.push('More / clearer photos');
    }
    return missing;
}

/**
 * Admin-triggered soft market-price WhatsApp. Never auto-sent.
 * Computes comps from live inventory; if insufficient, still sends a gentle
 * "we may need to review price" note with whatever range we have.
 */
async function suggestMarketPrice({ pendingId, dryRun = false, messageOverride = null, send = true } = {}) {
    const pending = await getPending(pendingId);
    if (!pending) throw Object.assign(new Error('Pending listing not found'), { status: 404 });
    if (!dryRun && !pending.submitter_phone) {
        throw Object.assign(new Error('No submitter_phone on intake'), { status: 400 });
    }

    const asking = parsePriceNg(pending.price);
    if (!asking) {
        throw Object.assign(new Error('No asking price on intake — request missing info first'), { status: 400 });
    }

    const loc = normalizeSubjectLocation({
        city: null,
        location: pending.location,
        address: pending.location,
    });
    // Fallback: last comma token / known city / Abuja only if still empty
    let city = loc.city;
    if (!city) {
        const raw = String(pending.location || '').trim();
        if (raw.includes(',')) {
            city = raw.split(',').map((s) => s.trim()).filter(Boolean).pop() || null;
        }
        city = city || 'Abuja';
    }

    const opinion = await computePriceOpinion(pool, {
        asking_price_ngn: asking,
        city,
        neighborhood: loc.neighborhood || pending.location,
        property_type: pending.property_type,
        bedrooms: pending.bedrooms,
        bathrooms: pending.bathrooms,
        intent:
            pending.intent === 'sell' || pending.intent === 'sale'
                ? 'for_sale'
                : pending.intent === 'rent'
                  ? 'for_rent'
                  : pending.intent,
        listing_id: pending.enqueued_listing_id || null,
        pending_listing_id: String(pending.id),
    });
    await persistPriceOpinion(pool, opinion, {
        listing_id: pending.enqueued_listing_id || null,
        pending_listing_id: String(pending.id),
        computed_by: 'intake_suggest',
    });

    const suggestedRangeLabel = opinion.range_label;
    const listingTitle = `${pending.property_type || 'Property'} — ${pending.location || 'Nigeria'}`;
    const periodHint = opinion.listing_intent === 'rent' ? '(yearly rent)' : null;

    const topComp = (opinion.comps || [])[0];
    const reasonLine = suggestedRangeLabel
        ? topComp?.area
            ? `Similar ${pending.bedrooms || ''}`.trim() +
              `-bed ${pending.property_type || 'homes'} around ${topComp.area}${city ? `, ${city}` : ''} close between ${suggestedRangeLabel}.`
            : `Similar ${pending.property_type || 'homes'} in ${loc.neighborhood || city} typically ask around ${suggestedRangeLabel}.`
        : null;

    const message =
        messageOverride ||
        (suggestedRangeLabel
            ? buildPriceSuggestionMessage({
                listingTitle,
                location: pending.location,
                askingLabel: formatNairaCompact(asking),
                suggestedRangeLabel,
                sampleSize: opinion.sample_size,
                periodHint,
                reasonLine,
                gapPct: opinion.vs_asking?.gap_pct,
                direction: opinion.vs_asking?.direction,
                confidence: opinion.confidence,
            })
            : [
                'Propabridge — price opinion',
                '',
                `For ${listingTitle}, we do not have enough similar listings yet for a firm Propabridge Price Opinion.`,
                '',
                `Your current ask is ${formatNairaCompact(asking)}. Our team will review it before publish — reply if the price is firm or if it is a unit rate / short-let.`,
                '',
                '— Propabridge Ops (notification only; not Propa AI)',
            ].join('\n'));

    const finding = opinion.finding;
    const baseResult = {
        ok: true,
        pendingId: String(pending.id),
        opinion: {
            label: opinion.label,
            confidence: opinion.confidence,
            range_label: opinion.range_label,
            low_ngn: opinion.low_ngn,
            mid_ngn: opinion.mid_ngn,
            high_ngn: opinion.high_ngn,
            mom_summary: opinion.mom_summary,
            sample_size: opinion.sample_size,
            comps: opinion.comps,
            vs_asking: opinion.vs_asking,
            method_notes: opinion.method_notes,
            disclaimer: opinion.disclaimer,
        },
        finding: finding
            ? { code: finding.code, severity: finding.severity, message: finding.message, payload: finding.payload }
            : null,
        suggestedRangeLabel,
        asking: formatNairaCompact(asking),
        preview: message,
    };

    if (dryRun || send === false) {
        return { ...baseResult, whatsapp: { ok: false, skipped: true, reason: 'dry_run' } };
    }

    await acquireWhatsAppSlot();
    const formatted = formatNigerianPhone(pending.submitter_phone) || pending.submitter_phone;
    try {
        // Seller-facing price opinion must use the Propa consumer From (not OPS/UK).
        const wa = await sendSellerWhatsApp(formatted, message, {
            templateContentSid: process.env.TWILIO_TEMPLATE_SELLER_PRICE || null,
            templateVariables: {
                1: listingTitle.slice(0, 120),
                2: formatNairaCompact(asking),
                3: suggestedRangeLabel || 'under review',
            },
        });
        const sid = wa?.sid ? String(wa.sid) : null;
        const isMock = Boolean(wa?.mock) || (sid && String(sid).startsWith('mock_'));
        if (!wa?.ok) {
            await outreach.recordOutreachEvent({
                pendingListingId: String(pending.id),
                listingId: pending.enqueued_listing_id || null,
                phone: formatted,
                kind: 'price_suggest',
                status: 'failed',
                messageSid: sid,
                messagePreview: message,
                metadata: {
                    error: wa?.error || 'WhatsApp undelivered',
                    errorCode: wa?.errorCode || null,
                    findingCode: finding?.code || null,
                    from: wa?.from || null,
                },
            });
            return {
                ...baseResult,
                ok: false,
                whatsapp: {
                    ok: false,
                    error: wa?.error || 'WhatsApp undelivered',
                    errorCode: wa?.errorCode || null,
                    messageId: sid,
                    phone: formatted,
                },
            };
        }
        await outreach.recordOutreachEvent({
            pendingListingId: String(pending.id),
            listingId: pending.enqueued_listing_id || null,
            phone: formatted,
            kind: 'price_suggest',
            status: isMock ? 'mock' : 'sent',
            messageSid: sid,
            messagePreview: message,
            metadata: {
                findingCode: finding?.code || null,
                suggestedRangeLabel,
                asking: formatNairaCompact(asking),
                confidence: opinion.confidence,
                gapPct: opinion.vs_asking?.gap_pct,
                from: wa.from || null,
                usedTemplate: Boolean(wa.usedTemplate),
            },
        });
        try {
            const { recordOpsOutboundInAdkSession } = require('./adkBridge');
            await recordOpsOutboundInAdkSession({
                phone: formatted,
                message,
                kind: 'price_suggest',
                pendingListingId: String(pending.id),
                listingId: pending.enqueued_listing_id || null,
                metadata: { messageId: sid, from: wa.from || null },
            });
        } catch (e) {
            console.warn('[intakeSellerOps] ADK transcript persist failed:', e.message);
        }
        return {
            ...baseResult,
            whatsapp: { ok: true, mock: isMock, messageId: sid, phone: formatted },
        };
    } catch (err) {
        await outreach.recordOutreachEvent({
            pendingListingId: String(pending.id),
            listingId: pending.enqueued_listing_id || null,
            phone: formatted,
            kind: 'price_suggest',
            status: 'failed',
            messagePreview: message,
            metadata: { error: err.message, findingCode: finding?.code || null },
        });
        return {
            ...baseResult,
            ok: false,
            whatsapp: { ok: false, error: err.message, phone: formatted },
        };
    }
}

/**
 * Suggest market price for an enqueued listing (Verification Queue detail).
 * Supports dryRun + messageOverride for ops edit-before-send.
 */
async function suggestMarketPriceForListing({
    listingId,
    dryRun = false,
    messageOverride = null,
    send = true,
} = {}) {
    const lid = String(listingId || '').trim();
    if (!lid) throw Object.assign(new Error('listingId required'), { status: 400 });

    const { rows } = await pool.query(
        `SELECT p.*, a.phone AS agency_phone
         FROM properties p
         LEFT JOIN agencies a ON a.id = p.agency_id
         WHERE p.id::text = $1 OR p.property_id = $1
         LIMIT 1`,
        [lid],
    );
    const p = rows[0];
    if (!p) throw Object.assign(new Error('Listing not found'), { status: 404 });

    let phone = null;
    try {
        const { rows: pend } = await pool.query(
            `SELECT submitter_phone FROM pending_listings
             WHERE enqueued_listing_id::text = $1
                OR enqueued_listing_id::text = $2
             ORDER BY updated_at DESC NULLS LAST
             LIMIT 1`,
            [String(p.id), p.property_id || ''],
        );
        if (pend[0]?.submitter_phone) phone = pend[0].submitter_phone;
    } catch {
        /* column may be missing on old DBs */
    }
    if (!phone) phone = p.agency_phone;
    if (!dryRun && !phone) {
        throw Object.assign(new Error('No seller/agency phone to WhatsApp'), { status: 400 });
    }

    const asking = parsePriceNg(p.price);
    if (!asking) {
        throw Object.assign(new Error('Listing has no asking price'), { status: 400 });
    }

    const opinion = await computePriceOpinion(pool, {
        asking_price_ngn: asking,
        city: p.city,
        neighborhood: p.neighborhood || p.area || p.location,
        property_type: p.property_type,
        bedrooms: p.bedrooms,
        bathrooms: p.bathrooms,
        intent: p.intent,
        listing_type: p.listing_type,
        listing_id: String(p.id),
        property_id: p.property_id,
        latitude: p.latitude,
        longitude: p.longitude,
        size_sqm: p.size_sqm,
        built_up_area_sqm: p.built_up_area_sqm,
        is_estate_unit: p.is_estate_unit,
        estate_name: p.estate_name,
        address: p.address || p.location,
    });
    await persistPriceOpinion(pool, opinion, {
        listing_id: String(p.id),
        computed_by: 'intake_suggest_listing',
    });

    const suggestedRangeLabel = opinion.range_label;
    const listingTitle = p.title || `${p.property_type || 'Property'} — ${p.city || 'Nigeria'}`;
    const periodHint = opinion.listing_intent === 'rent' ? '(yearly rent)' : null;
    const areaHint = opinion.subject?.neighborhood || p.location || p.city;
    const reasonLine = suggestedRangeLabel
        ? `Similar ${p.bedrooms || ''}-bed ${p.property_type || 'homes'} in ${areaHint} close between ${suggestedRangeLabel}.`.replace(
            /-bed/,
            p.bedrooms ? '-bed' : ' ',
        )
        : null;

    const message =
        messageOverride ||
        (suggestedRangeLabel
            ? buildPriceSuggestionMessage({
                listingTitle,
                location: p.location || p.city,
                askingLabel: formatNairaCompact(asking),
                suggestedRangeLabel,
                sampleSize: opinion.sample_size,
                periodHint,
                reasonLine,
                gapPct: opinion.vs_asking?.gap_pct,
                direction: opinion.vs_asking?.direction,
                confidence: opinion.confidence,
            })
            : [
                'Propabridge — price opinion',
                '',
                `For ${listingTitle}, we do not have enough similar listings yet for a firm Propabridge Price Opinion.`,
                '',
                `Your current ask is ${formatNairaCompact(asking)}. Our team will review it before publish — reply if the price is firm.`,
                '',
                '— Propabridge Ops (notification only; not Propa AI)',
            ].join('\n'));

    const finding = opinion.finding;
    const baseResult = {
        ok: true,
        listingId: String(p.id),
        opinion: {
            label: opinion.label,
            confidence: opinion.confidence,
            range_label: opinion.range_label,
            low_ngn: opinion.low_ngn,
            mid_ngn: opinion.mid_ngn,
            high_ngn: opinion.high_ngn,
            mom_summary: opinion.mom_summary,
            sample_size: opinion.sample_size,
            comps: opinion.comps,
            vs_asking: opinion.vs_asking,
            method_notes: opinion.method_notes,
            disclaimer: opinion.disclaimer,
        },
        finding: finding
            ? { code: finding.code, severity: finding.severity, message: finding.message, payload: finding.payload }
            : null,
        suggestedRangeLabel,
        asking: formatNairaCompact(asking),
        preview: message,
    };

    if (dryRun || send === false) {
        return { ...baseResult, whatsapp: { ok: false, skipped: true, reason: 'dry_run' } };
    }

    await acquireWhatsAppSlot();
    const formatted = formatNigerianPhone(phone) || phone;
    const pendingIdForListing = await outreach.resolvePendingIdForListing(String(p.id));
    try {
        const wa = await sendSellerWhatsApp(formatted, message, {
            templateContentSid: process.env.TWILIO_TEMPLATE_SELLER_PRICE || null,
            templateVariables: {
                1: listingTitle.slice(0, 120),
                2: formatNairaCompact(asking),
                3: suggestedRangeLabel || 'under review',
            },
        });
        const sid = wa?.sid ? String(wa.sid) : null;
        const isMock = Boolean(wa?.mock) || (sid && String(sid).startsWith('mock_'));
        if (!wa?.ok) {
            await outreach.recordOutreachEvent({
                pendingListingId: pendingIdForListing,
                listingId: String(p.id),
                phone: formatted,
                kind: 'price_suggest',
                status: 'failed',
                messageSid: sid,
                messagePreview: message,
                metadata: {
                    error: wa?.error || 'WhatsApp undelivered',
                    errorCode: wa?.errorCode || null,
                    findingCode: finding?.code || null,
                    source: 'listing',
                    from: wa?.from || null,
                },
            });
            return {
                ...baseResult,
                ok: false,
                whatsapp: {
                    ok: false,
                    error: wa?.error || 'WhatsApp undelivered',
                    errorCode: wa?.errorCode || null,
                    messageId: sid,
                    phone: formatted,
                },
            };
        }
        await outreach.recordOutreachEvent({
            pendingListingId: pendingIdForListing,
            listingId: String(p.id),
            phone: formatted,
            kind: 'price_suggest',
            status: isMock ? 'mock' : 'sent',
            messageSid: sid,
            messagePreview: message,
            metadata: {
                findingCode: finding?.code || null,
                suggestedRangeLabel,
                asking: formatNairaCompact(asking),
                confidence: opinion.confidence,
                source: 'listing',
                from: wa.from || null,
                usedTemplate: Boolean(wa.usedTemplate),
            },
        });
        try {
            const { recordOpsOutboundInAdkSession } = require('./adkBridge');
            await recordOpsOutboundInAdkSession({
                phone: formatted,
                message,
                kind: 'price_suggest',
                pendingListingId: pendingIdForListing,
                listingId: String(p.id),
                metadata: { messageId: sid, from: wa.from || null },
            });
        } catch (e) {
            console.warn('[intakeSellerOps] ADK transcript persist failed:', e.message);
        }
        return {
            ...baseResult,
            whatsapp: { ok: true, mock: isMock, messageId: sid, phone: formatted },
        };
    } catch (err) {
        await outreach.recordOutreachEvent({
            pendingListingId: pendingIdForListing,
            listingId: String(p.id),
            phone: formatted,
            kind: 'price_suggest',
            status: 'failed',
            messagePreview: message,
            metadata: { error: err.message, findingCode: finding?.code || null, source: 'listing' },
        });
        return {
            ...baseResult,
            ok: false,
            whatsapp: { ok: false, error: err.message, phone: formatted },
        };
    }
}

/**
 * Bulk request capture. Rate-limited via waRateLimit (default 10/min).
 * By default skips pending rows already capture-WhatsApped in the last 24h
 * (pass skipRecent=false or forceResend=true to override).
 */
async function bulkRequestCapture({
    pendingIds = null,
    allPendingWithPhones = false,
    publicBaseUrl,
    limit = 100,
    skipRecent = true,
    forceResend = false,
} = {}) {
    let ids = Array.isArray(pendingIds) ? pendingIds.map(String) : [];
    if (allPendingWithPhones || !ids.length) {
        const { rows } = await pool.query(
            `SELECT id::text AS id FROM pending_listings
             WHERE status = 'pending'
               AND submitter_phone IS NOT NULL
               AND TRIM(submitter_phone) <> ''
             ORDER BY created_at ASC
             LIMIT $1`,
            [Math.min(200, Number(limit) || 100)],
        );
        if (allPendingWithPhones || !ids.length) {
            ids = rows.map((r) => r.id);
        }
    }

    const shouldSkipRecent = skipRecent !== false && !forceResend;
    const skipped = [];
    const toSend = [];
    for (const id of ids) {
        if (shouldSkipRecent && (await outreach.wasRecentlyContacted(id, { kind: 'capture_request' }))) {
            skipped.push({
                pendingId: id,
                ok: true,
                skipped: true,
                reason: 'capture_request_within_24h',
            });
            continue;
        }
        toSend.push(id);
    }

    const results = [...skipped];
    for (const id of toSend) {
        try {
            const r = await requestCapture({ pendingId: id, publicBaseUrl, promoteAgency: true });
            results.push({
                pendingId: id,
                ok: true,
                listingId: r.listingId,
                captureUrl: r.capture?.captureUrl,
                whatsappOk: !!r.whatsapp?.ok,
                whatsapp: r.whatsapp,
                agency: r.agency?.skipped === false ? { id: r.agency.agency?.id, invited: r.agency.invited } : r.agency,
            });
        } catch (err) {
            results.push({ pendingId: id, ok: false, error: err.message });
        }
    }

    return {
        ok: true,
        attempted: ids.length,
        sent: results.filter((r) => r.ok && r.whatsappOk).length,
        failed: results.filter((r) => !r.ok || r.whatsappOk === false).length,
        skipped: skipped.length,
        skipRecent: shouldSkipRecent,
        results,
    };
}

/**
 * One reminder only — after invite_sent_at + 48h, still 0 shots.
 */
async function runCaptureNudges({ olderThanHours = 48, limit = 30, publicBaseUrl } = {}) {
    const candidates = await captures.listNudgeCandidates({ olderThanHours, limit });
    const results = [];

    for (const session of candidates) {
        if (!session.sellerPhone) {
            results.push({ token: session.token, ok: false, error: 'no seller_phone' });
            continue;
        }
        try {
            await acquireWhatsAppSlot();
            let listingTitle = null;
            let location = null;
            try {
                const { rows } = await pool.query(
                    `SELECT title, city, address FROM properties WHERE id::text = $1`,
                    [session.listingId],
                );
                if (rows[0]) {
                    listingTitle = rows[0].title;
                    location = rows[0].address || rows[0].city;
                }
            } catch {
                /* ignore */
            }

            const wa = await captures.notifySellerWhatsApp({
                token: session.token,
                phone: session.sellerPhone,
                listingTitle,
                location,
                publicBaseUrl,
                kind: 'nudge',
            });
            results.push({
                token: session.token,
                listingId: session.listingId,
                ok: !!wa.ok,
                whatsapp: wa,
            });
        } catch (err) {
            results.push({ token: session.token, ok: false, error: err.message });
        }
    }

    return {
        ok: true,
        candidates: candidates.length,
        nudged: results.filter((r) => r.ok).length,
        results,
    };
}

const {
    parseNeedsInfoRequest,
    requestSuggestsWebForm,
} = require('./needsInfoRequest');

const PHOTO_LOC_RE =
    /photo|image|picture|location|gps|pin|map|capture|geofenc|exterior|interior|shot|selfie|screen|laptop|junk|retake|content.?qa|area.?pin|city.?pin/i;
const NO_RELIST_RE = /fraud|scam|fake|stolen|blacklist|\bban\b/i;
const AUTO_NOTIFY_COOLDOWN_HOURS = Math.max(
    1,
    Number(process.env.VOS_AUTO_NOTIFY_COOLDOWN_HOURS) || 24,
);

function reasonSuggestsCapture(reason) {
    return PHOTO_LOC_RE.test(String(reason || '')) || requestSuggestsWebForm(reason);
}

function reasonAllowsRelist(reason) {
    return !NO_RELIST_RE.test(String(reason || ''));
}

function reasonFingerprint(reason) {
    const norm = String(reason || '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
    if (!norm) return null;
    return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 16);
}

async function wasRecentlyNotifiedEpisode(listingId, fingerprint, { hours = AUTO_NOTIFY_COOLDOWN_HOURS } = {}) {
    if (!listingId || !fingerprint) return false;
    const windowHours = Math.max(1, Number(hours) || 24);
    try {
        const { rows } = await pool.query(
            `SELECT 1 FROM intake_outreach_events
             WHERE listing_id = $1
               AND kind IN ('needs_info_decision', 'rejected_decision', 'ai_needs_info', 'missing_info')
               AND status IN ('sent', 'mock')
               AND COALESCE(metadata->>'reason_fingerprint', '') = $2
               AND sent_at >= NOW() - ($3::int * INTERVAL '1 hour')
             LIMIT 1`,
            [String(listingId), String(fingerprint), windowHours],
        );
        return rows.length > 0;
    } catch {
        return false;
    }
}

/**
 * Soft WhatsApp to the lister when VOS Sets Needs info / Rejected (or AI auto).
 * Prefers ADK listing-decision/notify (From memory); falls back to local Twilio.
 * Never throws for Twilio failures — returns { ok:false, ... }.
 */
async function notifyListingDecisionWhatsApp({
    listingId,
    decision,
    reason,
    publicBaseUrl,
    includeCaptureLink,
    source = 'ops',
    skipDedupe = false,
} = {}) {
    const lid = String(listingId || '').trim();
    const decisionN = String(decision || '').trim().toLowerCase();
    const why = String(reason || '').trim();
    const src = String(source || 'ops').trim().toLowerCase() === 'ai_auto' ? 'ai_auto' : 'ops';
    if (!lid) {
        console.info('[listing-decision-wa] skip listingId_required');
        return { ok: false, error: 'listingId required', skipped: true, skip_reason: 'listingId_required' };
    }
    if (!why) {
        console.info('[listing-decision-wa] skip no_reason listing=%s', lid);
        return { ok: false, error: 'reason required', skipped: true, skip_reason: 'no_reason' };
    }
    if (!['needs_info', 'rejected'].includes(decisionN)) {
        return {
            ok: false,
            error: 'decision must be needs_info or rejected',
            skipped: true,
            skip_reason: 'bad_decision',
        };
    }

    const fingerprint = reasonFingerprint(why);

    const { rows } = await pool.query(
        `SELECT p.id, p.property_id, p.title, p.city, p.neighborhood, p.area, p.location,
                p.agency_id, p.property_type, a.phone AS agency_phone
         FROM properties p
         LEFT JOIN agencies a ON a.id = p.agency_id
         WHERE p.id::text = $1 OR p.property_id = $1
         LIMIT 1`,
        [lid],
    );
    const p = rows[0];
    if (!p) {
        console.info('[listing-decision-wa] skip listing_not_found id=%s', lid);
        return { ok: false, error: 'Listing not found', skipped: true, skip_reason: 'listing_not_found' };
    }

    if (!skipDedupe && fingerprint && (await wasRecentlyNotifiedEpisode(String(p.id), fingerprint))) {
        console.info(
            '[listing-decision-wa] skip already_notified listing=%s fp=%s source=%s',
            p.id,
            fingerprint,
            src,
        );
        return {
            ok: false,
            skipped: true,
            skip_reason: 'already_notified',
            reason_fingerprint: fingerprint,
            listingId: String(p.id),
        };
    }

    let phone = null;
    let pendingId = null;
    try {
        const { rows: pend } = await pool.query(
            `SELECT id, submitter_phone FROM pending_listings
             WHERE enqueued_listing_id::text = $1
                OR enqueued_listing_id::text = $2
             ORDER BY updated_at DESC NULLS LAST
             LIMIT 1`,
            [String(p.id), p.property_id || ''],
        );
        if (pend[0]?.submitter_phone) {
            phone = pend[0].submitter_phone;
            pendingId = pend[0].id != null ? String(pend[0].id) : null;
        }
    } catch {
        /* ignore */
    }
    if (!phone) {
        try {
            const { rows: cap } = await pool.query(
                `SELECT seller_phone FROM authenticated_captures
                 WHERE (listing_id = $1 OR listing_id = $2)
                   AND seller_phone IS NOT NULL AND TRIM(seller_phone) <> ''
                 ORDER BY updated_at DESC NULLS LAST, created_at DESC
                 LIMIT 1`,
                [String(p.id), p.property_id || ''],
            );
            if (cap[0]?.seller_phone) phone = cap[0].seller_phone;
        } catch {
            /* ignore */
        }
    }
    if (!phone) phone = p.agency_phone;
    if (!phone) {
        console.info('[listing-decision-wa] skip no_phone listing=%s source=%s', p.id, src);
        return {
            ok: false,
            error: 'No seller/agency phone to WhatsApp',
            skipped: true,
            skip_reason: 'no_phone',
            listingId: String(p.id),
        };
    }

    const listingTitle =
        p.title ||
        [p.property_type, p.city || p.location].filter(Boolean).join(' — ') ||
        'your listing';
    const area = p.neighborhood || p.area || p.location || p.city || null;
    const base = resolvePublicBase(publicBaseUrl);

    let captureUrl = null;
    let needsParsed = null;
    const wantCapture =
        decisionN === 'needs_info' &&
        (includeCaptureLink === true ||
            (includeCaptureLink !== false && reasonSuggestsCapture(why)));
    if (wantCapture) {
        try {
            const junkShotKinds = await captures.junkShotKindsForListing(String(p.id));
            needsParsed = parseNeedsInfoRequest(why, { junkShotKinds });
            // Needs info: fresh token + ONLY requested items (not full type checklist).
            const created = await captures.createSession({
                listingId: String(p.id),
                propertyType: p.property_type || null,
                requiredShots: needsParsed.requiredShots,
                requestedItems: needsParsed,
                createdBy: src === 'ai_auto' ? 'vos-ai-needs-info-notify' : 'vos-needs-info-notify',
                forceNew: true,
            });
            captureUrl = captures.publicCaptureUrl(created.session.token, base);
        } catch (e) {
            console.warn('[intakeSellerOps] capture link for needs_info skipped:', e.message);
        }
    }

    let message;
    try {
        if (decisionN === 'needs_info') {
            const nextAction = captureUrl
                ? needsParsed && !needsParsed.atProperty
                    ? `Open the link and enter what’s missing (${needsParsed.summary}).`
                    : needsParsed?.summary
                      ? `Open your link and send only what’s missing (${needsParsed.summary}).`
                      : 'Open your link and send only what’s missing.'
                : undefined;
            message = buildNeedsInfoDecisionMessage({
                listingTitle,
                location: area,
                reason: why,
                captureUrl,
                nextAction,
            });
        } else {
            message = buildRejectedDecisionMessage({
                listingTitle,
                location: area,
                reason: why,
                allowRelist: reasonAllowsRelist(why),
            });
        }
    } catch (e) {
        return { ok: false, error: e.message || 'message_build_failed', skipped: true, skip_reason: 'message_build_failed' };
    }

    const formatted = formatNigerianPhone(phone) || phone;
    const kind =
        src === 'ai_auto'
            ? 'ai_needs_info'
            : decisionN === 'needs_info'
              ? 'needs_info_decision'
              : 'rejected_decision';

    let waOk = false;
    let sid = null;
    let isMock = false;
    let waError = null;
    let waErrorCode = null;
    let waFrom = null;
    let via = 'adk';

    try {
        await acquireWhatsAppSlot();
        const { sendListingDecisionNotifyViaAdk, recordOpsOutboundInAdkSession } = require('./adkBridge');
        const adkRes = await sendListingDecisionNotifyViaAdk({
            phone: formatted,
            decision: decisionN,
            reason: why,
            title: listingTitle,
            area,
            captureUrl,
            allowRelist: decisionN === 'rejected' ? reasonAllowsRelist(why) : null,
        });

        if (adkRes?.ok) {
            waOk = true;
            sid = adkRes.message_sid || adkRes.messageSid || null;
            isMock = Boolean(sid && String(sid).startsWith('mock_'));
            message = adkRes.message || message;
            via = 'adk';
        } else {
            // Fallback: local seller Twilio (same From memory) if ADK unreachable.
            via = 'local_fallback';
            try {
                const nextStep = captureUrl
                    ? `Open your capture link at the property: ${captureUrl}`
                    : 'Reply on WhatsApp with the missing detail, or update the listing and tell us when done.';
                const wa = await sendSellerWhatsApp(formatted, message, {
                    templateContentSid:
                        decisionN === 'needs_info'
                            ? process.env.TWILIO_TEMPLATE_SELLER_NEEDS_INFO || null
                            : null,
                    templateVariables:
                        decisionN === 'needs_info'
                            ? {
                                  1: String(listingTitle || 'your listing').slice(0, 120),
                                  2: String(why || '').slice(0, 200),
                                  3: nextStep.slice(0, 900),
                              }
                            : undefined,
                });
                sid = wa?.sid ? String(wa.sid) : null;
                isMock = Boolean(wa?.mock) || (sid && String(sid).startsWith('mock_'));
                waOk = Boolean(wa?.ok);
                waError = waOk ? null : wa?.error || adkRes?.error || 'WhatsApp undelivered';
                waErrorCode = wa?.errorCode || null;
                waFrom = wa?.from || null;
            } catch (localErr) {
                waOk = false;
                waError = localErr.message || adkRes?.error || 'send_failed';
            }
            if (!waOk && !waError) waError = adkRes?.error || 'ADK notify failed';
        }

        try {
            await outreach.recordOutreachEvent({
                pendingListingId: pendingId,
                listingId: String(p.id),
                phone: formatted,
                kind,
                status: waOk ? (isMock ? 'mock' : 'sent') : 'failed',
                messageSid: sid,
                messagePreview: message,
                metadata: {
                    decision: decisionN,
                    reason: why,
                    reason_fingerprint: fingerprint,
                    source: src,
                    captureUrl,
                    via,
                    error: waOk ? null : waError,
                    errorCode: waErrorCode,
                    from: waFrom,
                },
            });
        } catch (e) {
            console.warn('[intakeSellerOps] outreach record failed:', e.message);
        }

        if (waOk && via === 'local_fallback') {
            try {
                await recordOpsOutboundInAdkSession({
                    phone: formatted,
                    message,
                    kind,
                    captureUrl,
                    pendingListingId: pendingId,
                    listingId: String(p.id),
                    metadata: {
                        messageId: sid,
                        from: waFrom,
                        decision: decisionN,
                        source: src,
                    },
                });
            } catch (e) {
                console.warn('[intakeSellerOps] ADK transcript persist failed:', e.message);
            }
        }

        console.info(
            '[listing-decision-wa] %s listing=%s decision=%s source=%s via=%s',
            waOk ? 'sent' : 'failed',
            p.id,
            decisionN,
            src,
            via,
        );

        return {
            ok: waOk,
            skipped: false,
            decision: decisionN,
            source: src,
            phone: formatted,
            message,
            captureUrl,
            reason_fingerprint: fingerprint,
            via,
            whatsapp: {
                ok: waOk,
                mock: isMock,
                messageId: sid,
                phone: formatted,
                error: waOk ? null : waError,
                errorCode: waErrorCode,
                from: waFrom,
            },
        };
    } catch (err) {
        console.warn('[intakeSellerOps] decision WhatsApp soft-fail:', err.message);
        try {
            await outreach.recordOutreachEvent({
                pendingListingId: pendingId,
                listingId: String(p.id),
                phone: formatted,
                kind,
                status: 'failed',
                messagePreview: message,
                metadata: {
                    decision: decisionN,
                    reason: why,
                    reason_fingerprint: fingerprint,
                    source: src,
                    error: err.message,
                },
            });
        } catch {
            /* ignore */
        }
        return {
            ok: false,
            skipped: false,
            decision: decisionN,
            source: src,
            phone: formatted,
            message,
            captureUrl,
            reason_fingerprint: fingerprint,
            whatsapp: {
                ok: false,
                error: err.message || 'send_failed',
                phone: formatted,
            },
        };
    }
}

/**
 * After Recheck / geo-checks: if open blocks (or clear low-trust flags) exist,
 * soft Needs-info WhatsApp once per problem episode (24h + reason fingerprint).
 * Does not flip verification_status and never blocks the pipeline.
 */
async function maybeAutoNotifyVerificationProblems({
    listingId,
    verificationId = null,
    trigger = 'recheck',
} = {}) {
    const lid = String(listingId || '').trim();
    if (!lid) {
        console.info('[vos-auto-wa] skip listingId_required');
        return { ok: false, skipped: true, skip_reason: 'listingId_required' };
    }

    let vid = verificationId;
    if (!vid) {
        try {
            const { rows } = await pool.query(
                `SELECT lv.id
                 FROM listing_verifications lv
                 JOIN properties p ON p.id::text = lv.listing_id::text
                    OR p.property_id = lv.listing_id
                 WHERE p.id::text = $1 OR p.property_id = $1
                 ORDER BY lv.updated_at DESC NULLS LAST
                 LIMIT 1`,
                [lid],
            );
            vid = rows[0]?.id || null;
        } catch {
            vid = null;
        }
    }
    if (!vid) {
        console.info('[vos-auto-wa] skip no_verification listing=%s', lid);
        return { ok: false, skipped: true, skip_reason: 'no_verification', listingId: lid };
    }

    let findings = [];
    let trustBand = null;
    try {
        const { rows: frows } = await pool.query(
            `SELECT code, message, severity, state
             FROM verification_findings
             WHERE verification_id = $1 AND state = 'open'
               AND severity IN ('block', 'flag')
             ORDER BY CASE severity WHEN 'block' THEN 0 ELSE 1 END, created_at ASC
             LIMIT 8`,
            [vid],
        );
        findings = frows || [];
        const { rows: trows } = await pool.query(
            `SELECT trust_score_band FROM listing_verifications WHERE id = $1`,
            [vid],
        );
        trustBand = trows[0]?.trust_score_band || null;
    } catch (e) {
        console.warn('[vos-auto-wa] findings load failed:', e.message);
        return { ok: false, skipped: true, skip_reason: 'findings_load_failed', error: e.message };
    }

    const blocks = findings.filter((f) => f.severity === 'block');
    const flags = findings.filter((f) => f.severity === 'flag');
    const actionable = blocks.length
        ? blocks
        : trustBand === 'low' && flags.length
          ? flags.slice(0, 2)
          : [];

    if (!actionable.length) {
        console.info(
            '[vos-auto-wa] skip no_clear_problem listing=%s blocks=%s flags=%s band=%s trigger=%s',
            lid,
            blocks.length,
            flags.length,
            trustBand,
            trigger,
        );
        return {
            ok: false,
            skipped: true,
            skip_reason: 'no_clear_problem',
            listingId: lid,
            open_blocks: blocks.length,
            open_flags: flags.length,
            trust_band: trustBand,
        };
    }

    const lines = actionable
        .map((f) => String(f.message || f.code || '').trim())
        .filter(Boolean);
    if (!lines.length) {
        console.info('[vos-auto-wa] skip no_reason listing=%s trigger=%s', lid, trigger);
        return { ok: false, skipped: true, skip_reason: 'no_reason', listingId: lid };
    }

    const reason = lines.slice(0, 2).join('; ').slice(0, 280);
    const result = await notifyListingDecisionWhatsApp({
        listingId: lid,
        decision: 'needs_info',
        reason,
        source: 'ai_auto',
        includeCaptureLink: reasonSuggestsCapture(reason) ? true : undefined,
    });

    console.info(
        '[vos-auto-wa] %s listing=%s trigger=%s skip=%s ok=%s',
        result.skipped ? 'skipped' : result.ok ? 'fired' : 'failed',
        lid,
        trigger,
        result.skip_reason || null,
        result.ok,
    );

    return {
        ...result,
        trigger,
        auto: true,
        open_blocks: blocks.length,
        open_flags: flags.length,
        trust_band: trustBand,
        reason,
    };
}

module.exports = {
    AGENCY_THRESHOLD,
    phoneVariants,
    countSellerVolume,
    findOrCreateAgencyForSeller,
    maybePromoteAgency,
    enqueuePendingForCapture,
    normalizeIntakePhotos,
    syncIntakePhotosOntoListing,
    getPending,
    requestCapture,
    requestMissingInfo,
    suggestMarketPrice,
    suggestMarketPriceForListing,
    bulkRequestCapture,
    runCaptureNudges,
    inferMissingFields,
    notifyListingDecisionWhatsApp,
    maybeAutoNotifyVerificationProblems,
    reasonSuggestsCapture,
    reasonAllowsRelist,
    reasonFingerprint,
};
