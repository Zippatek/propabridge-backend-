/**
 * Verification service.
 *
 * Owns the lifecycle of a listing_verifications row and its findings.
 * Two public functions:
 *
 *   createSubmission(client, { listingId, agencyId, body })
 *     → inserts the verification row (no anomaly checks). Call
 *       runAnomalyChecks after COMMIT so the pool is not held open.
 *
 *   runAnomalyChecks(client, verificationId)
 *     → idempotent re-run of the detector against the current verification
 *       row. Resets prior 'open' findings of the same code so re-submits
 *       don't pile up duplicates.
 *
 * Design rules (from the verification spec):
 *   • Severity = 'block' means the listing cannot reach 'verified'.
 *   • Severity = 'flag' is reviewer-visible but not blocking.
 *   • Anomaly checks run on submit, on edit, and from the admin queue.
 *   • The function never decides the listing's verification_status itself
 *     — that's the gate function's job (decideStatus). Detection ≠ decision.
 */

'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { normalizeListingType } = require('../utils/normalizeListingType');
const {
    normalizeConstructionStatus,
    normalizeIntent,
    normalizeTitleType,
    normalizeCondition,
    normalizePaymentPlan,
    normalizeCurrency,
    normalizeSellingEntityType,
    normalizeSupply,
    verificationPropertyType,
    setNormalizedField,
    sanitizeVerificationPatch,
    checkConstraintClientError,
} = require('../utils/normalizeVerificationEnums');
const { isPriceFindingCode } = require('./priceIntelligence');
const { parseCityAndAddress } = require('./normalizeLocation');

const FIELDS = [
    'submitted_by_agency_id', 'submitted_by_user_id', 'submission_channel', 'intent',
    'address_line', 'city', 'lga_or_area_council', 'cadastral_zone', 'plot_number',
    'title_type', 'title_file_no', 'title_holder_name', 'title_issued_date',
    'title_issuing_authority', 'title_chain', 'agis_lookup_status',
    'property_type', 'bedrooms', 'bathrooms', 'toilets',
    'declared_plot_size_sqm', 'built_up_area_sqm', 'floors',
    'parking_spaces', 'bq_units', 'construction_status',
    'expected_completion_date', 'condition',
    'asking_price_ngn', 'currency', 'payment_plan', 'installment_terms',
    'service_charge_ngn_per_year', 'propabridge_commission_pct',
    'attribution_window_months', 'mou_id',
    'power_supply', 'water_supply', 'sewage', 'internet_ready', 'road_access',
    'is_estate_unit', 'estate_name', 'estate_developer_id', 'estate_amenities',
    'service_charge_governance',
    'selling_entity_type', 'selling_entity_legal_name',
    'cac_rc_number', 'cac_status_check', 'directors', 'litigation_search_status',
];

const JSONB_FIELDS = new Set(['title_chain', 'installment_terms', 'directors']);
const ARRAY_FIELDS = new Set(['estate_amenities']);

function pickFields(body) {
    const src = {
        ...body,
        address_line: body.address_line || body.location || body.address,
        property_type: body.property_type || body.propertyType,
        asking_price_ngn: body.asking_price_ngn ?? body.price ?? body.askingPrice,
        bedrooms: body.bedrooms ?? body.beds,
        bathrooms: body.bathrooms ?? body.baths,
    };
    const out = {};
    for (const f of FIELDS) if (src[f] !== undefined) out[f] = src[f];
    return out;
}

/**
 * Isolate a SQL-using sub-operation so a failure does not abort the outer txn.
 * Catching a query error in JS alone leaves Postgres in "aborted transaction".
 */
async function withSavepoint(client, name, fn) {
    const sp = String(name || 'sp').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 60) || 'sp';
    let spActive = false;
    try {
        await client.query(`SAVEPOINT ${sp}`);
        spActive = true;
    } catch {
        // Not inside a transaction block — run without isolation.
        return fn();
    }
    try {
        const result = await fn();
        await client.query(`RELEASE SAVEPOINT ${sp}`);
        return result;
    } catch (err) {
        if (spActive) {
            try {
                await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
            } catch (rollbackErr) {
                console.warn(`[verification] ROLLBACK TO ${sp} failed:`, rollbackErr.message);
            }
        }
        throw err;
    }
}

async function insertVerification(client, listingId, fields) {
    const cols = ['listing_id', ...Object.keys(fields)];
    const placeholders = cols.map((_, i) => `$${i + 1}`);
    const values = [listingId, ...Object.keys(fields).map((k) => {
        const v = fields[k];
        if (JSONB_FIELDS.has(k) && v != null) return JSON.stringify(v);
        return v;
    })];
    try {
        const { rows } = await client.query(
            `INSERT INTO listing_verifications (${cols.join(',')})
             VALUES (${placeholders.join(',')})
             RETURNING *`,
            values
        );
        return rows[0];
    } catch (err) {
        const clientErr = checkConstraintClientError(err);
        if (clientErr) throw clientErr;
        throw err;
    }
}

// ── Anomaly checks ───────────────────────────────────────────────────────────
// Each check returns null or { code, severity, section, message, payload }.

async function checkTitleEvidence(client, v) {
    if (v.intent === 'for_rent') return null;
    if (!v.title_file_no) {
        return {
            code: 'missing_title_file_no',
            severity: 'block', section: 2,
            message: 'Title file number is required (e.g. AD60027 for FCT C of O).',
        };
    }
    if (!v.title_type) {
        return {
            code: 'missing_title_type',
            severity: 'block', section: 2,
            message: 'Title type (C of O, R of O, deed of assignment, etc.) is required.',
        };
    }
    return null;
}

async function checkTitleHolderMatchesSeller(client, v) {
    if (v.intent === 'for_rent') return null;
    if (!v.title_holder_name || !v.selling_entity_legal_name) return null;
    const a = v.title_holder_name.trim().toLowerCase();
    const b = v.selling_entity_legal_name.trim().toLowerCase();
    if (a === b) return null;
    // Soft contains check — covers "Iliyasu Hassan Yola" vs "Hassan Yola" cases.
    if (a.includes(b) || b.includes(a)) return null;
    return {
        code: 'title_holder_mismatch',
        severity: 'flag', section: 7,
        message: `Title is held by "${v.title_holder_name}" but seller is "${v.selling_entity_legal_name}". The title chain must include a notarised PoA or assignment.`,
        payload: { title_holder: v.title_holder_name, seller: v.selling_entity_legal_name },
    };
}

async function checkDuplicatePlot(client, v) {
    if (!v.cadastral_zone || !v.plot_number) return null;
    const { rows } = await client.query(
        `SELECT lv.id, lv.listing_id
         FROM listing_verifications lv
         WHERE lv.cadastral_zone = $1
           AND lv.plot_number = $2
           AND lv.id <> $3`,
        [v.cadastral_zone, v.plot_number, v.id]
    );
    if (rows.length === 0) return null;
    return {
        code: 'duplicate_plot',
        severity: 'block', section: 2,
        message: `Plot ${v.plot_number} in cadastral zone ${v.cadastral_zone} is already on the platform under another submission. Possible dual allocation.`,
        payload: { conflicts_with: rows.map((r) => r.listing_id) },
    };
}

async function checkBuiltUpAreaSane(client, v) {
    const plot = Number(v.declared_plot_size_sqm);
    const built = Number(v.built_up_area_sqm);
    const floors = Number(v.floors) || 1;
    if (!plot || !built) return null;
    const maxBuilt = plot * Math.max(1, floors);
    if (built > maxBuilt * 1.05) {
        return {
            code: 'built_up_exceeds_plot',
            severity: 'flag', section: 3,
            message: `Built-up area (${built} sqm) exceeds plot × floors (${plot} × ${floors} = ${maxBuilt} sqm). Likely a typo.`,
            payload: { built, plot, floors, max_built: maxBuilt },
        };
    }
    return null;
}

async function checkNeighborhoodCatalog(client, v) {
    const { rows } = await client.query(
        `SELECT neighborhood, city, agency_id
         FROM properties
         WHERE id::text = $1
         LIMIT 1`,
        [v.listing_id]
    );
    const p = rows[0];
    const name = (p?.neighborhood || '').trim();
    if (!name) return null;

    const neighborhoodCatalog = require('./neighborhoodCatalog');
    const verified = await neighborhoodCatalog.findVerified(client, name, p.city);
    if (verified) return null;

    const pending = await neighborhoodCatalog.upsertPending(client, {
        name,
        city: p.city || 'Abuja',
        agencyId: p.agency_id,
    });

    return {
        code: 'neighborhood.pending_verification',
        severity: 'flag',
        section: 2,
        message: `Neighborhood "${name}" in ${p.city || '—'} is not in the verified catalog. Propabridge will review this area name before publish.`,
        payload: {
            proposed_name: name,
            proposed_city: p.city || null,
            neighborhood_id: pending?.id || null,
        },
    };
}

/**
 * Propabridge Price Opinion vs inventory comps (attribute + spatial + booked).
 * Soft flag only when gap is material — never blocks publish.
 * Always persists an opinion row; emits PRICE_* only when warranted.
 */
async function checkPriceReasonableness(client, v) {
    const { computePriceOpinion, persistPriceOpinion } = require('./priceIntelligence');
    let neighborhood = null;
    let listingType = null;
    let bedrooms = v.bedrooms;
    let bathrooms = v.bathrooms;
    let propertyType = v.property_type;
    let city = v.city;
    let extra = {};
    try {
        const { rows } = await client.query(
            `SELECT neighborhood, location, area, bedrooms, bathrooms,
                    listing_type, intent, property_type, city, property_id,
                    id::text AS prop_id, latitude, longitude, size_sqm, built_up_area_sqm,
                    is_estate_unit, estate_name, address, price
             FROM properties
             WHERE id::text = $1 OR property_id = $1
             LIMIT 1`,
            [String(v.listing_id)]
        );
        if (rows[0]) {
            const p = rows[0];
            neighborhood =
                (p.neighborhood && String(p.neighborhood).trim()) ||
                (p.area && String(p.area).trim()) ||
                (p.location && String(p.location).trim()) ||
                null;
            listingType = normalizeListingType(p.listing_type) || null;
            if (bedrooms == null) bedrooms = p.bedrooms;
            if (bathrooms == null) bathrooms = p.bathrooms;
            if (!propertyType) propertyType = p.property_type;
            if (!city) city = p.city;
            extra = {
                latitude: p.latitude,
                longitude: p.longitude,
                size_sqm: p.size_sqm,
                built_up_area_sqm: p.built_up_area_sqm,
                is_estate_unit: p.is_estate_unit,
                estate_name: p.estate_name,
                address: p.address || p.location,
                listing_id: p.prop_id || v.listing_id,
                property_id: p.property_id || null,
                intent: v.intent || p.intent,
                listing_type: listingType,
            };
        }
    } catch (err) {
        console.warn('[anomaly] checkPriceReasonableness property join failed:', err.message);
    }

    const opinion = await computePriceOpinion(client, {
        asking_price_ngn: v.asking_price_ngn,
        city,
        neighborhood,
        property_type: propertyType,
        bedrooms,
        bathrooms,
        intent: v.intent || extra.intent,
        listing_type: listingType || extra.listing_type,
        listing_id: extra.listing_id || v.listing_id,
        property_id: extra.property_id || null,
        verification_id: v.id || null,
        ...extra,
    });
    await persistPriceOpinion(client, opinion, {
        listing_id: String(extra.listing_id || v.listing_id || ''),
        verification_id: v.id || null,
        computed_by: 'anomaly_check',
    });
    return opinion.finding;
}

/**
 * Two listings whose pins sit within 30 m are very likely the same physical
 * property — the same-property-two-sellers case buyers care about most. This is
 * a finding, never an automatic rejection: real estates legitimately stack units
 * inside 30 m, and two address-derived pins on one street collide by design.
 *
 * Severity follows pin provenance. If both sides are address-derived (geocode /
 * unknown) the collision is expected and we record it as `info`. If either side
 * has an observed pin (capture GPS, field GPS, an ops correction) the collision
 * is meaningful and becomes a reviewer-visible `flag`.
 *
 * Uses the existing idx_lv_centroid GIST index. Where a listing has no polygon
 * we stamp its centroid from the property pin so the index can see it — never
 * overwriting a centroid derived from a drawn polygon.
 */
const NEAR_DUPLICATE_RADIUS_M = 30;
const WEAK_PIN_SOURCES = new Set(['geocode', 'unknown', 'import', null, undefined, '']);

function mapFootprintSourceVersion(sourceVersion) {
    const s = String(sourceVersion || '').toLowerCase();
    if (s.startsWith('osm')) return 'osm';
    if (s.startsWith('microsoft') || s.startsWith('ms_') || s.includes('globalml')) return 'microsoft';
    if (s.startsWith('overture')) return 'overture';
    return 'open_buildings';
}

/**
 * Location trust ladder:
 *   city/state mismatch → block (must-fix)
 *   area mismatch same city → flag (to-check / needs-info, never auto-reject)
 */
async function checkLocationConsistency(client, v) {
    const { rows } = await client.query(
        `SELECT lv.address_line, lv.city, lv.lga_or_area_council,
                ST_Y(lv.centroid::geometry) AS centroid_lat,
                ST_X(lv.centroid::geometry) AS centroid_lng,
                p.latitude, p.longitude, p.address, p.location, p.city AS prop_city,
                p.title, p.neighborhood, p.area
         FROM listing_verifications lv
         LEFT JOIN properties p
                ON p.property_id = lv.listing_id OR p.id::text = lv.listing_id::text
         WHERE lv.id = $1`,
        [v.id]
    );
    const row = rows[0];
    if (!row) return null;

    const lat = row.latitude != null ? Number(row.latitude)
        : (row.centroid_lat != null ? Number(row.centroid_lat) : null);
    const lng = row.longitude != null ? Number(row.longitude)
        : (row.centroid_lng != null ? Number(row.centroid_lng) : null);

    const { evaluateLocationLadder } = require('./locationConsistency');
    const findings = evaluateLocationLadder({
        lat,
        lng,
        city: row.city,
        propCity: row.prop_city,
        lgaOrArea: row.lga_or_area_council,
        addressLine: row.address_line,
        address: row.address,
        location: row.location,
        title: row.title,
        neighborhood: row.neighborhood,
        area: row.area,
    });
    if (!findings.length) return null;
    // runAnomalyChecks supports arrays from a single check.
    return findings.length === 1 ? findings[0] : findings;
}

/**
 * Retroactively run capture content QA on the latest session and surface blocks.
 * Returns a finding only when junk is present (sync writes the durable rows).
 */
async function checkCaptureContentQa(client, v) {
    try {
        const captures = require('./authenticatedCaptures');
        const sessions = await captures.listForListing(v.listing_id);
        const session = sessions.find((s) => (s.shots || []).length > 0) || sessions[0] || null;
        if (!session || !(session.shots || []).length) return null;

        const updated = await captures.ensureCaptureContentQa(session, {
            force: false,
            syncFindings: false,
        });
        const { summarizeSessionContentQa } = require('./captureVisionGate');
        const summary = summarizeSessionContentQa(updated || session);
        if (summary.pass) return null;
        if (!summary.junk_count) return null;

        const sample = summary.junk
            .slice(0, 3)
            .map((j) => `${j.kind}=${j.category}`)
            .join(', ');
        // Also stamp anti_spoof companion via syncOpenFindings ownership below —
        // return primary junk block; companion written in runAnomalyChecks post-hook.
        return {
            code: 'capture.content_junk',
            severity: 'block',
            section: 7,
            message:
                `${summary.junk_count} live-capture shot(s) are not property photos `
                + `(screen/selfie/document/irrelevant). Examples: ${sample}`,
            payload: summary,
        };
    } catch (e) {
        console.warn('[anomaly] checkCaptureContentQa failed (non-fatal):', e.message);
        return null;
    }
}

async function checkNearDuplicatePin(client, v) {
    const { rows: self } = await client.query(
        `SELECT lv.plot_polygon IS NOT NULL          AS has_polygon,
                lv.centroid IS NOT NULL              AS has_centroid,
                ST_Y(lv.centroid::geometry)          AS centroid_lat,
                ST_X(lv.centroid::geometry)          AS centroid_lng,
                p.latitude, p.longitude, p.pin_source
         FROM listing_verifications lv
         LEFT JOIN properties p
                ON p.property_id = lv.listing_id OR p.id::text = lv.listing_id::text
         WHERE lv.id = $1`,
        [v.id]
    );
    const row = self[0];
    if (!row) return null;

    const lat = row.centroid_lat != null ? Number(row.centroid_lat)
        : (row.latitude != null ? Number(row.latitude) : null);
    const lng = row.centroid_lng != null ? Number(row.centroid_lng)
        : (row.longitude != null ? Number(row.longitude) : null);
    if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) {
        return null; // no coordinate — absence of data, not a finding
    }

    // Make this listing visible to the spatial index for future comparisons.
    if (!row.has_centroid && !row.has_polygon) {
        await client.query(
            `UPDATE listing_verifications
             SET centroid = ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
                 updated_at = NOW()
             WHERE id = $1 AND plot_polygon IS NULL`,
            [v.id, lng, lat]
        );
    }

    const { rows: near } = await client.query(
        `SELECT lv.id, lv.listing_id::text AS listing_id,
                ROUND(ST_Distance(
                    lv.centroid,
                    ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography
                )::numeric, 1) AS distance_m,
                p.pin_source,
                p.title AS listing_title
         FROM listing_verifications lv
         LEFT JOIN properties p
                ON p.property_id = lv.listing_id OR p.id::text = lv.listing_id::text
         WHERE lv.id <> $3
           AND lv.listing_id::text <> $4
           AND lv.centroid IS NOT NULL
           AND ST_DWithin(
                   lv.centroid,
                   ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography,
                   $5
               )
         ORDER BY distance_m ASC
         LIMIT 10`,
        [lng, lat, v.id, String(v.listing_id), NEAR_DUPLICATE_RADIUS_M]
    );
    if (near.length === 0) return null;

    const selfPinWeak = WEAK_PIN_SOURCES.has(row.pin_source || null);
    const anyObserved = !selfPinWeak || near.some((n) => !WEAK_PIN_SOURCES.has(n.pin_source || null));
    const severity = anyObserved ? 'flag' : 'info';
    const closest = near[0];

    return {
        code: 'pin.near_duplicate',
        severity,
        section: 2,
        message: anyObserved
            ? `${near.length} other listing(s) sit within ${NEAR_DUPLICATE_RADIUS_M} m of this pin — closest ${closest.distance_m} m. At least one pin was observed on site, so this may be the same property listed twice.`
            : `${near.length} other listing(s) sit within ${NEAR_DUPLICATE_RADIUS_M} m of this pin — closest ${closest.distance_m} m. All pins here are address-derived, so this is expected on a shared street or estate and is recorded for context only.`,
        payload: {
            radius_m: NEAR_DUPLICATE_RADIUS_M,
            self_pin_source: row.pin_source || 'unknown',
            matches: near.map((n) => ({
                listing_id: n.listing_id,
                distance_m: Number(n.distance_m),
                pin_source: n.pin_source || 'unknown',
            })),
        },
    };
}

const ALL_CHECKS = [
    checkTitleEvidence,
    checkTitleHolderMatchesSeller,
    checkDuplicatePlot,
    checkNearDuplicatePin,
    checkLocationConsistency,
    checkCaptureContentQa,
    checkNeighborhoodCatalog,
    checkBuiltUpAreaSane,
    checkPriceReasonableness,
];

/**
 * Sync open findings for a verification without churning row IDs.
 *
 * Recheck used to DELETE all open rows then INSERT fresh UUIDs. Admins who
 * still had the prior detail pane open would Waive/Resolve a stale id → 404.
 * This upserts by `code` (keep existing open row id), drops duplicates, and
 * deletes owned open codes that are no longer present.
 *
 * @param {object} client
 * @param {string} verificationId
 * @param {Array<{section:number,code:string,severity:string,message:string,payload?:object|null}>} findings
 * @param {(code: string) => boolean} codeFilter which open finding codes this writer owns
 */
async function syncOpenFindings(client, verificationId, findings, codeFilter) {
    const byCode = new Map();
    for (const f of findings || []) {
        if (f && f.code) byCode.set(String(f.code), f);
    }

    const { rows: existing } = await client.query(
        `SELECT id, code FROM verification_findings
         WHERE verification_id = $1 AND state = 'open'
         ORDER BY created_at ASC`,
        [verificationId]
    );
    // Waived findings must not spawn a second open row on recheck — waiver is sticky
    // until an admin explicitly reopens. Resolved/acknowledged may reopen if still present.
    const { rows: waivedRows } = await client.query(
        `SELECT DISTINCT code FROM verification_findings
         WHERE verification_id = $1 AND state = 'waived'`,
        [verificationId]
    );
    const waivedCodes = new Set(
        waivedRows
            .map((r) => String(r.code || ''))
            .filter((c) => c && codeFilter(c))
    );

    // Drop any open rows that already have a sticky waiver (heals prior duplicates).
    for (const r of existing) {
        const code = String(r.code || '');
        if (waivedCodes.has(code) && codeFilter(code)) {
            await client.query(`DELETE FROM verification_findings WHERE id = $1`, [r.id]);
        }
    }

    const owned = existing
        .filter((r) => codeFilter(String(r.code || '')) && !waivedCodes.has(String(r.code || '')));
    const existingByCode = new Map();
    for (const r of owned) {
        const code = String(r.code);
        if (!existingByCode.has(code)) existingByCode.set(code, []);
        existingByCode.get(code).push(r.id);
    }

    const synced = [];
    for (const [code, f] of byCode) {
        if (!codeFilter(code)) continue;
        // Respect sticky waiver — do not re-open the same code.
        if (waivedCodes.has(code)) {
            const ids = existingByCode.get(code) || [];
            for (const dupId of ids) {
                await client.query(`DELETE FROM verification_findings WHERE id = $1`, [dupId]);
            }
            existingByCode.delete(code);
            continue;
        }
        const ids = existingByCode.get(code) || [];
        const payload = f.payload === undefined ? null : f.payload;
        if (ids.length > 0) {
            const keepId = ids[0];
            const { rows } = await client.query(
                `UPDATE verification_findings
                 SET section = $1, severity = $2, message = $3, payload = $4
                 WHERE id = $5
                 RETURNING *`,
                [f.section, f.severity, f.message, payload, keepId]
            );
            if (rows[0]) synced.push(rows[0]);
            for (const dupId of ids.slice(1)) {
                await client.query(`DELETE FROM verification_findings WHERE id = $1`, [dupId]);
            }
            existingByCode.delete(code);
        } else {
            const { rows } = await client.query(
                `INSERT INTO verification_findings
                    (verification_id, section, code, severity, message, payload)
                 VALUES ($1,$2,$3,$4,$5,$6)
                 RETURNING *`,
                [verificationId, f.section, f.code, f.severity, f.message, payload]
            );
            if (rows[0]) synced.push(rows[0]);
        }
    }

    for (const ids of existingByCode.values()) {
        for (const id of ids) {
            await client.query(`DELETE FROM verification_findings WHERE id = $1`, [id]);
        }
    }

    return synced;
}

function isAnomalyFindingCode(code) {
    const c = String(code || '');
    return !c.startsWith('satellite.') && !c.startsWith('footprint.');
}

async function runAnomalyChecks(client, verificationId) {
    const { rows } = await client.query(
        `SELECT * FROM listing_verifications WHERE id = $1`,
        [verificationId]
    );
    if (rows.length === 0) return [];
    const v = rows[0];

    const findings = [];
    for (const check of ALL_CHECKS) {
        const checkName = check.name || 'anomaly_check';
        try {
            const f = await withSavepoint(client, `sp_${checkName}`, () => check(client, v));
            if (Array.isArray(f)) {
                for (const item of f) if (item) findings.push(item);
            } else if (f) {
                findings.push(f);
            }
        } catch (e) {
            console.warn(`[anomaly] ${checkName} failed (non-fatal):`, e.message);
        }
    }

    const junk = findings.find((f) => f.code === 'capture.content_junk');
    if (junk) {
        findings.push({
            code: 'capture.anti_spoof_fail',
            severity: 'block',
            section: 7,
            message: 'Authenticated capture failed content anti-spoof / vision QA.',
            payload: junk.payload || null,
        });
    }

    // Upsert by code — preserve open finding UUIDs so Waive/Resolve still work
    // after recheck without a hard UI refresh.
    const synced = await syncOpenFindings(client, verificationId, findings, isAnomalyFindingCode);
    try {
        await client.query(
            `UPDATE listing_verifications
             SET anomaly_checks_at = NOW(), updated_at = NOW()
             WHERE id = $1`,
            [verificationId]
        );
    } catch (e) {
        if (!/anomaly_checks_at|column/i.test(String(e.message || ''))) {
            console.warn('[anomaly] anomaly_checks_at stamp skipped:', e.message);
        }
    }
    return synced;
}

async function createSubmission(client, { listingId, agencyId, userId, body }) {
    const fields = sanitizeSubmissionFields(body || {});
    fields.submitted_by_agency_id = agencyId;
    if (userId) fields.submitted_by_user_id = userId;
    if (!fields.submission_channel) fields.submission_channel = 'portal';

    if (!fields.address_line || !String(fields.address_line).trim()) {
        throw new Error('address_line is required');
    }
    if (!fields.city || !String(fields.city).trim()) {
        throw new Error('city is required');
    }

    const verification = await insertVerification(client, listingId, fields);
    // Anomaly / spatial / capture-QA checks run AFTER the caller COMMITs so
    // they never hold a pooled connection inside BEGIN…COMMIT.

    // Write the §2 plot polygon if the client sent GeoJSON. Done after the
    // initial insert so the column update can use ST_GeomFromGeoJSON without
    // having to thread it through pickFields.
    if (body.plot_polygon_geojson) {
        try {
            await client.query(
                `UPDATE listing_verifications
                 SET plot_polygon = ST_GeomFromGeoJSON($1::text)::geography,
                     centroid     = ST_Centroid(ST_GeomFromGeoJSON($1::text))::geography
                 WHERE id = $2`,
                [JSON.stringify(body.plot_polygon_geojson), verification.id]
            );
        } catch (e) {
            // Bad GeoJSON shouldn't fail the whole submission — surface as a finding.
            await client.query(
                `INSERT INTO verification_findings
                    (verification_id, section, code, severity, message)
                 VALUES ($1, 2, 'invalid_plot_polygon', 'flag', $2)`,
                [verification.id, `Plot polygon could not be parsed: ${e.message}`]
            );
        }
    }

    return { verification, findings: [] };
}

// Calls the fraud-service /geospatial/cross-check endpoint and writes the
// result back into §10. Returns the parsed result for callers that want to
// surface it. Never throws on a model-unavailable response — that is a
// legitimate state, not an error.
async function runGeospatialCheck(client, verificationId) {
    const url = process.env.FRAUD_SERVICE_URL;
    const apiKey = process.env.INTERNAL_API_KEY;
    if (!url || !apiKey) return { status: 'unavailable', note: 'fraud-service not configured' };

    const { rows } = await client.query(
        `SELECT id, ST_AsGeoJSON(plot_polygon::geometry)::jsonb AS polygon,
                built_up_area_sqm, construction_status
         FROM listing_verifications WHERE id = $1`,
        [verificationId]
    );
    if (rows.length === 0 || !rows[0].polygon) {
        return { status: 'unavailable', note: 'no plot polygon on record' };
    }
    const v = rows[0];

    let result;
    try {
        const resp = await fetch(`${url.replace(/\/$/, '')}/geospatial/cross-check`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-internal-api-key': apiKey },
            body: JSON.stringify({
                plot_polygon: v.polygon,
                declared_built_up_sqm: v.built_up_area_sqm ? Number(v.built_up_area_sqm) : null,
                construction_status: v.construction_status,
            }),
        });
        result = await resp.json();
    } catch (e) {
        return { status: 'error', note: e.message };
    }

    await client.query(
        `UPDATE listing_verifications
         SET imagery_source                = $1,
             imagery_date                  = $2,
             imagery_cloud_cover_pct       = $3,
             detected_built_footprint_sqm  = $4,
             footprint_delta_pct           = $5,
             iou_with_declared_polygon     = $6,
             roof_present                  = $7,
             roof_completed_class          = $8,
             geospatial_anomalies          = $9,
             model_confidence              = $10,
             updated_at                    = NOW()
         WHERE id = $11`,
        [
            result.imagery_source || null,
            result.imagery_date || null,
            result.imagery_cloud_cover_pct ?? null,
            result.detected_built_footprint_sqm ?? null,
            result.footprint_delta_pct ?? null,
            result.iou_with_declared_polygon ?? null,
            result.roof_present ?? null,
            result.roof_completed_class || null,
            result.geospatial_anomalies || [],
            result.model_confidence ?? 0,
            verificationId,
        ]
    );

    // Each anomaly becomes a finding. Severity follows the spec: 'size_mismatch'
    // and 'roof_absent_but_declared_complete' are flags (reviewer adjudicates);
    // 'structure_outside_polygon' is a block.
    const SEV = {
        size_mismatch: 'flag',
        roof_absent_but_declared_complete: 'flag',
        structure_outside_polygon: 'block',
        low_model_confidence: 'info',
        no_structure_detected: 'flag',
    };
    for (const code of (result.geospatial_anomalies || [])) {
        await client.query(
            `INSERT INTO verification_findings
                (verification_id, section, code, severity, message, payload)
             VALUES ($1, 10, $2, $3, $4, $5)
             ON CONFLICT DO NOTHING`,
            [
                verificationId,
                code,
                SEV[code] || 'flag',
                `Geospatial check raised: ${code}`,
                {
                    detected_sqm: result.detected_built_footprint_sqm,
                    footprint_delta_pct: result.footprint_delta_pct,
                    iou: result.iou_with_declared_polygon,
                    roof_completed_class: result.roof_completed_class,
                    model_confidence: result.model_confidence,
                },
            ]
        );
    }

    return result;
}

function coalesceStr(...vals) {
    for (const v of vals) {
        if (v != null && String(v).trim() !== '') return String(v).trim();
    }
    return '';
}

function parsePriceNg(price) {
    if (price == null) return null;
    if (typeof price === 'number') return price > 0 ? price : null;
    
    const str = String(price);
    
    // 1. Look for explicit Naira
    const ngnMatch = str.match(/(?:₦|NGN)\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/i);
    if (ngnMatch) {
        const n = Number(ngnMatch[1].replace(/,/g, ''));
        if (Number.isFinite(n) && n > 0) return n;
    }
    
    // 2. Look for explicit USD
    const usdMatch = str.match(/(?:\$|USD)\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/i);
    if (usdMatch) {
        // Multiply by an approximate exchange rate (e.g., 1500 NGN/USD) if no NGN is present
        const n = Number(usdMatch[1].replace(/,/g, '')) * 1500;
        if (Number.isFinite(n) && n > 0) return n;
    }
    
    // 3. Fallback to the first number found
    const match = str.match(/(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)/);
    if (match) {
        const n = Number(match[1].replace(/,/g, ''));
        if (Number.isFinite(n) && n > 0) return n;
    }
    
    return null;
}

function parseIntMaybe(v) {
    if (v == null || v === '') return null;
    const n = parseInt(String(v), 10);
    return Number.isFinite(n) ? n : null;
}

/**
 * Normalize agency/admin submission bodies before INSERT into listing_verifications.
 * Drops values that would violate CHECK constraints instead of failing the whole request.
 */
function sanitizeSubmissionFields(body) {
    const fields = pickFields(body || {});

    if (!fields.intent && (body.type || body.transaction_type || body.listing_type)) {
        const lt = normalizeListingType(body.type || body.transaction_type || body.listing_type);
        fields.intent = lt === 'rent' ? 'for_rent' : 'for_sale';
    }
    fields.intent = normalizeIntent(fields.intent);

    if (!fields.address_line) {
        fields.address_line = body.address_line || body.location || body.address || null;
    }
    if (!fields.city) {
        const parsed = parseCityAndAddress(body.city, fields.address_line);
        fields.city = parsed.city || inferCityFallback(fields.address_line);
    }

    if (fields.property_type !== undefined || body.property_type !== undefined || body.propertyType !== undefined) {
        setNormalizedField(
            fields,
            'property_type',
            verificationPropertyType(fields.property_type ?? body.property_type ?? body.propertyType),
        );
    }

    if (fields.construction_status !== undefined || body.construction_status !== undefined) {
        setNormalizedField(
            fields,
            'construction_status',
            normalizeConstructionStatus(fields.construction_status ?? body.construction_status),
        );
    }

    if (fields.title_type !== undefined || body.title_type !== undefined) {
        setNormalizedField(fields, 'title_type', normalizeTitleType(fields.title_type ?? body.title_type));
    }

    if (fields.condition !== undefined || body.condition !== undefined) {
        setNormalizedField(fields, 'condition', normalizeCondition(fields.condition ?? body.condition));
    }

    if (fields.payment_plan !== undefined || body.payment_plan !== undefined) {
        setNormalizedField(
            fields,
            'payment_plan',
            normalizePaymentPlan(fields.payment_plan ?? body.payment_plan),
        );
    }

    if (fields.selling_entity_type !== undefined || body.selling_entity_type !== undefined) {
        setNormalizedField(
            fields,
            'selling_entity_type',
            normalizeSellingEntityType(fields.selling_entity_type ?? body.selling_entity_type),
        );
    }

    fields.currency = normalizeCurrency(fields.currency ?? body.currency);

    for (const supplyKey of ['power_supply', 'water_supply', 'sewage', 'road_access']) {
        if (fields[supplyKey] !== undefined || body[supplyKey] !== undefined) {
            setNormalizedField(
                fields,
                supplyKey,
                normalizeSupply(supplyKey, fields[supplyKey] ?? body[supplyKey]),
            );
        }
    }

    if (fields.bedrooms !== undefined) fields.bedrooms = parseIntMaybe(fields.bedrooms);
    if (fields.bathrooms !== undefined) fields.bathrooms = parseIntMaybe(fields.bathrooms);
    if (fields.toilets !== undefined) fields.toilets = parseIntMaybe(fields.toilets);
    if (fields.floors !== undefined) fields.floors = parseIntMaybe(fields.floors);

    return fields;
}

function inferCityFallback(addressLine) {
    const raw = String(addressLine || '').trim();
    if (!raw) return null;
    const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
    const last = parts[parts.length - 1];
    if (last && last.length <= 40) return last;
    return 'Unspecified';
}

/** Best-effort body for pickFields when backfilling a verification row from `properties`. */
function bootstrapVerificationFieldsFromProperty(p) {
    const address_line = coalesceStr(p.address, p.location, p.title && `Listing ${p.title}`);
    const city = coalesceStr(p.city, 'Unknown');
    const body = {
        address_line: address_line || 'Address on file',
        city,
        intent: normalizeIntent(p.intent),
        submission_channel: 'portal',
        asking_price_ngn: parsePriceNg(p.price),
        currency: normalizeCurrency(p.currency),
        payment_plan: normalizePaymentPlan(p.payment_plan),
        property_type: verificationPropertyType(p.property_type),
        bedrooms: parseIntMaybe(p.bedrooms),
        bathrooms: parseIntMaybe(p.bathrooms),
        toilets: parseIntMaybe(p.toilets),
        floors: parseIntMaybe(p.floors),
        declared_plot_size_sqm: p.declared_plot_size_sqm != null ? Number(p.declared_plot_size_sqm) : null,
        built_up_area_sqm: p.built_up_area_sqm != null ? Number(p.built_up_area_sqm) : null,
        cadastral_zone: p.cadastral_zone || undefined,
        plot_number: p.plot_number || undefined,
        lga_or_area_council: p.lga_or_area_council || undefined,
        title_type: normalizeTitleType(p.title_type),
        title_file_no: p.title_file_no || undefined,
        title_holder_name: p.title_holder_name || undefined,
        title_issued_date: p.title_issued_date || undefined,
        title_issuing_authority: p.title_issuing_authority || undefined,
        construction_status: normalizeConstructionStatus(p.construction_status),
        condition: normalizeCondition(p.condition),
        service_charge_ngn_per_year: p.service_charge_ngn_per_year != null ? Number(p.service_charge_ngn_per_year) : null,
        propabridge_commission_pct: p.propabridge_commission_pct != null ? Number(p.propabridge_commission_pct) : undefined,
        attribution_window_months:
            p.attribution_window_months != null ? parseIntMaybe(p.attribution_window_months) : undefined,
        selling_entity_type: normalizeSellingEntityType(p.selling_entity_type),
        selling_entity_legal_name: p.selling_entity_legal_name || undefined,
        cac_rc_number: p.cac_rc_number || undefined,
        power_supply: normalizeSupply('power_supply', p.power_supply),
        water_supply: normalizeSupply('water_supply', p.water_supply),
        sewage: normalizeSupply('sewage', p.sewage),
        road_access: normalizeSupply('road_access', p.road_access),
        is_estate_unit: p.is_estate_unit === true || p.is_estate_unit === false ? p.is_estate_unit : undefined,
        estate_name: p.estate_name || undefined,
    };
    return body;
}

/**
 * Ensures a listing_verifications row exists for this property id (varchar/PB-prefixed ok).
 * Used when legacy or repair flows left properties in-queue without a verification row.
 */
async function ensureVerificationRow(client, listingId) {
    const lid = String(listingId).trim();

    // Full property row — admin-created void listings often lack a verification
    // row; match by numeric id or PB property_id; bootstrap needs address/city/type.
    const { rows: props } = await client.query(
        `SELECT * FROM properties WHERE id::text = $1 OR property_id = $1 LIMIT 1`,
        [lid]
    );
    if (props.length === 0) return null;
    const p = props[0];
    const canonicalId = p.property_id || String(p.id);
    const intId = String(p.id);
    const candidates = Array.from(new Set([lid, String(p.id), canonicalId].filter(Boolean)));

    const { rows: existing } = await client.query(
        `SELECT id FROM listing_verifications
         WHERE listing_id::text = ANY($1::text[])
         ORDER BY updated_at DESC NULLS LAST
         LIMIT 1`,
        [candidates]
    );
    if (existing.length > 0) return existing[0].id;

    // Insert a new row if none exists (admin-created / intake may skip createSubmission)
    const body = bootstrapVerificationFieldsFromProperty(p);
    const fields = sanitizeSubmissionFields(body);
    fields.submitted_by_agency_id = p.agency_id || null;
    if (!fields.submission_channel) fields.submission_channel = 'portal';
    if (!fields.intent) fields.intent = 'for_sale';
    if (!fields.address_line) fields.address_line = 'Address on file';
    if (!fields.city) fields.city = 'Unknown';

    try {
        const row = await withSavepoint(client, 'sp_ensure_verification', () =>
            insertVerification(client, canonicalId, fields)
        );
        return row.id;
    } catch (e) {
        if (e.code === '23505') {
            const { rows: again } = await client.query(
                `SELECT id FROM listing_verifications
                 WHERE listing_id::text = ANY($1::text[])
                 ORDER BY updated_at DESC NULLS LAST
                 LIMIT 1`,
                [candidates]
            );
            if (again.length > 0) return again[0].id;
        }
        // Last resort: try integer listing_id key if PB-string insert failed (type/constraint).
        if (canonicalId !== intId) {
            try {
                const row = await withSavepoint(client, 'sp_ensure_verification_int', () =>
                    insertVerification(client, intId, fields)
                );
                return row.id;
            } catch (e2) {
                if (e2.code === '23505') {
                    const { rows: again } = await client.query(
                        `SELECT id FROM listing_verifications WHERE listing_id::text = $1 OR listing_id::text = $2`,
                        [canonicalId, intId]
                    );
                    if (again.length > 0) return again[0].id;
                }
                console.error('[ensureVerificationRow] insert failed:', e.message, e2.message);
                throw e2;
            }
        }
        console.error('[ensureVerificationRow] insert failed:', e.message);
        throw e;
    }
}

/**
 * runOpenBuildingsCheck(client, verificationId)
 *
 * Uses the building_footprints_abuja PostGIS table (loaded from Google Open
 * Buildings v3) to cross-check the listing's drawn polygon against satellite-
 * detected building footprints. Also queries OpenStreetMap for live building
 * data via the Overpass API.
 *
 * Writes findings to verification_findings (section 10) with the same
 * schema as runGeospatialCheck. Falls back gracefully if the historical
 * dataset hasn't been loaded yet (table empty or missing).
 */
async function runOpenBuildingsCheck(client, verificationId) {
    // 1. Get the listing geometry via the verification record.
    const { rows: vr } = await client.query(
        `SELECT lv.id, lv.listing_id,
                ST_AsGeoJSON(lv.plot_polygon::geometry)::text AS polygon_geojson,
                p.polygon_geojson AS raw_polygon_geojson,
                p.latitude, p.longitude, p.property_type
         FROM listing_verifications lv
         LEFT JOIN properties p ON p.property_id = lv.listing_id OR p.id::text = lv.listing_id::text
         WHERE lv.id = $1`,
        [verificationId]
    );
    if (vr.length === 0) return { status: 'not_found' };
    const v = vr[0];

    // Prefer the verification record's stored polygon (already as GEOGRAPHY),
    // fall back to the raw polygon_geojson from the properties table.
    const polygonGeojson = v.polygon_geojson || v.raw_polygon_geojson;

    if (!polygonGeojson && (!v.latitude || !v.longitude)) {
        return { status: 'no_geometry', note: 'No plot polygon or coordinates available' };
    }

    // 2. Check dataset availability.
    // Must use a SAVEPOINT: a missing-table error aborts the outer transaction
    // even if we catch the exception in JS.
    let datasetReady = false;
    try {
        await withSavepoint(client, 'sp_ob_dataset_probe', async () => {
            const { rows: cnt } = await client.query(
                `SELECT COUNT(*)::int AS n FROM building_footprints_abuja LIMIT 1`
            );
            datasetReady = cnt[0]?.n > 0;
        });
    } catch {
        // Table doesn't exist yet (or not readable) — leave datasetReady false.
        datasetReady = false;
    }

    if (!datasetReady) {
        return { status: 'dataset_not_loaded', note: 'Run export_open_buildings.py + load_footprints.sh' };
    }

    // 3. Spatial query — prefer unique buildings (dedupe overlapping multi-source
    // rows) so OB+OSM+MS of the same structure are not triple-counted into 171%.
    let rows;
    if (polygonGeojson) {
        ({ rows } = await client.query(
            `WITH search_geog AS (
               SELECT ST_GeogFromText('SRID=4326;' || ST_AsText(
                 ST_GeomFromGeoJSON($1::text))) AS geog
             ),
             hits AS (
               SELECT bf.id, bf.geom, bf.area_in_meters, bf.source_version, bf.confidence
               FROM building_footprints_abuja bf, search_geog
               WHERE ST_Intersects(bf.geom, search_geog.geog) AND bf.confidence >= 0.7
               LIMIT 400
             ),
             deduped AS (
               SELECT DISTINCT ON (
                 ST_SnapToGrid(ST_Centroid(geom::geometry), 0.00008)
               )
                 id, geom, area_in_meters, source_version, confidence
               FROM hits
               ORDER BY
                 ST_SnapToGrid(ST_Centroid(geom::geometry), 0.00008),
                 CASE
                   WHEN source_version ILIKE 'v3%' OR source_version ILIKE 'open%'
                     OR source_version ILIKE 'google%' THEN 0
                   WHEN source_version ILIKE 'osm%' THEN 1
                   ELSE 2
                 END,
                 confidence DESC NULLS LAST,
                 area_in_meters DESC NULLS LAST
             )
             SELECT
               (SELECT COUNT(*)::int FROM deduped) AS buildings_inside_count,
               (SELECT COALESCE(SUM(area_in_meters), 0)::numeric FROM deduped) AS total_footprint_area_m2,
               ST_Area((SELECT geog FROM search_geog))::numeric AS polygon_area_m2,
               COALESCE(
                 (SELECT jsonb_object_agg(source_version, n)
                  FROM (
                    SELECT source_version, COUNT(*)::int AS n FROM hits
                    GROUP BY source_version
                  ) s),
                 '{}'::jsonb
               ) AS by_source_version,
               COALESCE(
                 (SELECT jsonb_object_agg(source_version, n)
                  FROM (
                    SELECT source_version, COUNT(*)::int AS n FROM deduped
                    GROUP BY source_version
                  ) s),
                 '{}'::jsonb
               ) AS by_source_version_deduped
             FROM search_geog`,
            [polygonGeojson]
        ));
    } else {
        ({ rows } = await client.query(
            `WITH search_geog AS (
               SELECT ST_Buffer(
                 ST_GeogFromText('SRID=4326;POINT(' || $1 || ' ' || $2 || ')'), 25
               ) AS geog
             ),
             hits AS (
               SELECT bf.id, bf.geom, bf.area_in_meters, bf.source_version, bf.confidence
               FROM building_footprints_abuja bf, search_geog
               WHERE ST_Intersects(bf.geom, search_geog.geog) AND bf.confidence >= 0.7
               LIMIT 400
             ),
             deduped AS (
               SELECT DISTINCT ON (
                 ST_SnapToGrid(ST_Centroid(geom::geometry), 0.00008)
               )
                 id, geom, area_in_meters, source_version, confidence
               FROM hits
               ORDER BY
                 ST_SnapToGrid(ST_Centroid(geom::geometry), 0.00008),
                 CASE
                   WHEN source_version ILIKE 'v3%' OR source_version ILIKE 'open%'
                     OR source_version ILIKE 'google%' THEN 0
                   WHEN source_version ILIKE 'osm%' THEN 1
                   ELSE 2
                 END,
                 confidence DESC NULLS LAST,
                 area_in_meters DESC NULLS LAST
             )
             SELECT
               (SELECT COUNT(*)::int FROM deduped) AS buildings_inside_count,
               (SELECT COALESCE(SUM(area_in_meters), 0)::numeric FROM deduped) AS total_footprint_area_m2,
               ST_Area((SELECT geog FROM search_geog))::numeric AS polygon_area_m2,
               COALESCE(
                 (SELECT jsonb_object_agg(source_version, n)
                  FROM (
                    SELECT source_version, COUNT(*)::int AS n FROM hits
                    GROUP BY source_version
                  ) s),
                 '{}'::jsonb
               ) AS by_source_version,
               COALESCE(
                 (SELECT jsonb_object_agg(source_version, n)
                  FROM (
                    SELECT source_version, COUNT(*)::int AS n FROM deduped
                    GROUP BY source_version
                  ) s),
                 '{}'::jsonb
               ) AS by_source_version_deduped
             FROM search_geog`,
            [v.longitude, v.latitude]
        ));
    }

    const r = rows[0] || {};
    const buildingsInside = Number(r.buildings_inside_count) || 0;
    const footprintArea = Number(r.total_footprint_area_m2) || 0;
    const polygonArea = Number(r.polygon_area_m2) || null;
    const bySourceVersion = r.by_source_version || {};
    const bySourceVersionDeduped = r.by_source_version_deduped || {};
    const coverageRatio = polygonArea && polygonArea > 0 ? footprintArea / polygonArea : null;
    const propertyType = (v.property_type || '').toLowerCase();
    const isLand = ['land', 'plots'].includes(propertyType);

    // 4. Derive findings and write to verification_findings.
    const findingsToWrite = [];

    if (!isLand && buildingsInside === 0) {
        findingsToWrite.push({
            section: 10,
            code: 'footprint.no_buildings_detected',
            severity: 'block',
            message: `No building footprints detected in reference datasets for a "${propertyType}" listing. The plot may be mislocated or may not exist as described.`,
            payload: { buildings_inside_count: buildingsInside, polygon_area_m2: polygonArea, source: 'reference_datasets', by_source_version: bySourceVersion },
        });
    } else if (isLand && buildingsInside > 0) {
        findingsToWrite.push({
            section: 10,
            code: 'footprint.buildings_on_land_plot',
            severity: 'flag',
            message: `${buildingsInside} building(s) detected on a plot listed as vacant land. Verify whether structures are present.`,
            payload: { buildings_inside_count: buildingsInside, source: 'reference_datasets', by_source_version: bySourceVersion },
        });
    }

    if (coverageRatio !== null && !isLand && buildingsInside > 0) {
        if (coverageRatio < 0.01) {
            findingsToWrite.push({
                section: 10,
                code: 'footprint.coverage_very_low',
                severity: 'flag',
                message: `Footprint coverage is only ${(coverageRatio * 100).toFixed(1)}% of the drawn polygon — unusually low for a developed property.`,
                payload: { coverage_ratio: coverageRatio, polygon_area_m2: polygonArea, source: 'reference_datasets' },
            });
        } else if (coverageRatio > 0.95) {
            findingsToWrite.push({
                section: 10,
                code: 'footprint.coverage_very_high',
                severity: 'flag',
                message: `Footprint covers ${(coverageRatio * 100).toFixed(1)}% of the drawn polygon — polygon may be too tight around the building rather than the actual plot boundary.`,
                payload: { coverage_ratio: coverageRatio, source: 'reference_datasets' },
            });
        }
    }

    // Upsert open footprint.* findings — keep row ids stable across rechecks.
    await syncOpenFindings(
        client,
        verificationId,
        findingsToWrite,
        (code) => String(code).startsWith('footprint.')
    );

    // §10 stats. imagery_source CHECK historically only allowed satellite vendors
    // (sentinel_2/planet/airbus/manual_drone). Writing google_open_buildings_v3
    // aborted the whole recheck txn — set footprint always; set imagery_source
    // only when the widened constraint is present (startup auto-migrate).
    // §10 stats + Queue cache. Cache columns land via ensureSatelliteVisionCacheColumns;
    // fall back to the footprint-only write if the ALTER hasn't applied yet.
    try {
        await withSavepoint(client, 'sp_ob_footprint_cache', () =>
            client.query(
                `UPDATE listing_verifications
                 SET detected_built_footprint_sqm = $1,
                     footprint_check_result       = $2::jsonb,
                     footprint_check_at           = NOW(),
                     updated_at                   = NOW()
                 WHERE id = $3`,
                [
                    footprintArea || null,
                    JSON.stringify({
                        buildings_inside_count: buildingsInside,
                        total_footprint_area_m2: footprintArea,
                        polygon_area_m2: polygonArea,
                        coverage_ratio: coverageRatio,
                        findings: findingsToWrite.map((f) => ({
                            code: f.code,
                            severity: f.severity,
                            state: 'fail',
                            message: f.message,
                        })),
                    }),
                    verificationId,
                ]
            )
        );
    } catch (e) {
        console.warn('[open-buildings] footprint cache write skipped:', e.message);
        await client.query(
            `UPDATE listing_verifications
             SET detected_built_footprint_sqm = $1,
                 updated_at                   = NOW()
             WHERE id = $2`,
            [footprintArea || null, verificationId]
        );
    }
    try {
        await withSavepoint(client, 'sp_ob_imagery_source', () =>
            client.query(
                `UPDATE listing_verifications
                 SET imagery_source = 'google_open_buildings_v3',
                     updated_at = NOW()
                 WHERE id = $1`,
                [verificationId]
            )
        );
    } catch (e) {
        console.warn('[open-buildings] imagery_source update skipped:', e.message);
    }

    return {
        status: 'complete',
        buildings_inside_count: buildingsInside,
        total_footprint_area_m2: footprintArea,
        polygon_area_m2: polygonArea,
        coverage_ratio: coverageRatio,
        findings_written: findingsToWrite.length,
    };
}

// ── Vision output hygiene ────────────────────────────────────────────────────
//
// Two artefacts observed in production, each previously costing the listing −10
// via satellite.anomalies_detected:
//   • "Imagery date displays as '©2026', indicating a future date." — the model
//     reading Google's copyright watermark as a property anomaly.
//   • "The JSON template requires 'footprints_overlaid': 16, but only 7 …" — the
//     model narrating its own instructions back at us.
// Neither says anything about the property. The prompt now forbids both, and
// this filter is the belt to that braces: model output is untrusted input.

const VISION_NOISE_PATTERNS = [
    // Map furniture, attribution and imagery-date overlays
    /©|\(c\)\s*\d{4}|\bcopyright\b/i,
    /\bwatermark\b/i,
    /\bimagery\s+date\b/i,
    /\battribution\b/i,
    /\bgoogle\b.*\b(logo|label|overlay|watermark|branding|maps)\b/i,
    /\bscale\s+bar\b/i,
    // The model describing its own instructions or output contract
    /\bjson\b/i,
    /\btemplate\b/i,
    /\bschema\b/i,
    /\bprompt\b/i,
    /\binstruction/i,
    /"[a-z_]+"\s*:/,
    /\b(footprints_overlaid|structures_visible|property_type_match|construction_stage|ai_summary)\b/i,
    /\b(field|key|value|placeholder)\b.*\b(requires?|expects?|specified|stated)\b/i,
    /\brequires?\b.*\b(field|key|value)\b/i,
    // Angle-bracket placeholders echoed straight out of the prompt, e.g.
    // "<short strings about the property only>".
    /<[^>]{3,}>/,
    // Non-substantive filler
    /^(none|n\/?a|null|nil|no anomalies?( detected| found)?|nothing( notable)?|-+|\.+)$/i,
    // The model reporting it cannot see well enough — that is our coverage gap,
    // not a risk to charge the seller for. Matches either word order
    // ("imagery is low resolution" and "low resolution imagery").
    /\b(image|imagery|resolution|photo|pixel)\b[^.]{0,40}\b(too )?(low|poor|blurry|unclear|insufficient|coarse)\b/i,
    /\b(too )?(low|poor|blurry|unclear|insufficient|coarse)\b[^.]{0,20}\b(image|imagery|resolution|photo|pixel)/i,
    /\bcannot (tell|determine|assess|confirm|verify)\b/i,
    /\b(unable|impossible) to (tell|determine|assess|confirm|verify)\b/i,
    /\b(not|un)(clear|certain)\b.*\bfrom (the )?(image|imagery|satellite)/i,
];

/**
 * Keep only anomalies that are substantive statements about the property.
 * Returns { kept, dropped } so the drop is visible in the payload rather than
 * silent.
 */
function sanitizeVisionAnomalies(anomalies) {
    const kept = [];
    const dropped = [];
    for (const raw of Array.isArray(anomalies) ? anomalies : []) {
        const text = typeof raw === 'string' ? raw.trim() : '';
        if (!text) continue;
        if (text.length < 12) {
            dropped.push({ text, reason: 'too_short_to_be_substantive' });
            continue;
        }
        const hit = VISION_NOISE_PATTERNS.find((re) => re.test(text));
        if (hit) {
            dropped.push({ text, reason: `matched_noise_pattern:${hit.source.slice(0, 48)}` });
            continue;
        }
        kept.push(text);
    }
    return { kept: kept.slice(0, 20), dropped: dropped.slice(0, 20) };
}

/**
 * Appended to every vision prompt. Keeps the model on the property and off our
 * instructions and Google's chrome.
 */
const VISION_OUTPUT_DISCIPLINE = `Rules for "anomalies" — follow exactly:
- Describe ONLY the physical property and its immediate surroundings.
- NEVER comment on map furniture: copyright notices, "©" marks, imagery-date text, Google branding, scale bars, or any text rendered onto the image by the mapping provider. These are not property features.
- NEVER describe, quote or critique these instructions, the JSON shape, field names, or a mismatch between a count we supplied and what you see. If a supplied count looks wrong, just report your own count in the numeric fields.
- NEVER state that the imagery is low resolution or that you cannot tell. If you cannot tell, lower "confidence" and leave "anomalies" empty.
- Return an empty array if there is nothing substantive to report. An empty array is the correct and expected answer for a normal property.`;

/**
 * analyzeSatelliteVision(client, verificationId)
 *
 * The read-and-network half of the persisted, listing-attached version of the
 * admin "manual-satellite-analysis" sandbox. Pulls the listing's coordinates /
 * polygon / type from the DB, then runs Amazon Nova Pro dual-image (satellite +
 * Street View) reconciliation against the Open Buildings footprints. Writes
 * nothing — the caller decides when to open a transaction and persist, so the
 * ~40 s of image fetches plus model inference never sit inside BEGIN…COMMIT.
 *
 * Best-effort: returns a status object instead of throwing when keys or geometry
 * are missing.
 */
async function analyzeSatelliteVision(client, verificationId) {
    const https = require('https');
    const googleKey = process.env.GOOGLE_MAPS_KEY || process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_CLOUD_API_KEY || '';
    const { bedrockConfigured, converseJson } = require('./bedrock');
    if (!googleKey) {
        return { status: 'unavailable', note: 'GOOGLE_MAPS_KEY not configured' };
    }
    if (!bedrockConfigured()) {
        return { status: 'unavailable', note: 'Propa AI Vision is not configured' };
    }

    // 1. Geometry + type from the verification/listing record.
    const { rows: vr } = await client.query(
        `SELECT lv.id,
                lv.listing_id,
                ST_AsGeoJSON(lv.plot_polygon::geometry)::text AS polygon_geojson,
                ST_Y(lv.centroid::geometry) AS centroid_lat,
                ST_X(lv.centroid::geometry) AS centroid_lng,
                p.polygon_geojson AS raw_polygon_geojson,
                p.latitude, p.longitude, p.property_type, p.pin_source
         FROM listing_verifications lv
         LEFT JOIN properties p ON p.property_id = lv.listing_id OR p.id::text = lv.listing_id::text
         WHERE lv.id = $1`,
        [verificationId]
    );
    if (vr.length === 0) return { status: 'not_found' };
    const v = vr[0];

    const lat = v.latitude != null ? Number(v.latitude) : (v.centroid_lat != null ? Number(v.centroid_lat) : null);
    const lng = v.longitude != null ? Number(v.longitude) : (v.centroid_lng != null ? Number(v.centroid_lng) : null);
    if (lat == null || lng == null || isNaN(lat) || isNaN(lng)) {
        return { status: 'no_geometry', note: 'No coordinates or centroid available' };
    }

    // Same pin-tier / landmark / Street View gates as L1 runChecks. Capture GPS
    // stays rooftop provenance; a district geocode cannot describe a roof.
    const listingAccuracy = require('./listingAccuracy');
    const { mayClaim } = require('./landmark/pinPrecisionTier');
    const { findPano, FACING_MAX_M, EVIDENCE_MAX_M } = require('./streetView');
    const accuracy = await listingAccuracy.applyListingAccuracy(client, {
        verificationId,
        listingId: v.listing_id,
    });
    const havePin = listingAccuracy.shouldRunPinDependentImagery({
        havePin: true,
        pinSource: accuracy.pin_source || v.pin_source,
        geocodePrecision: accuracy.geocode_precision || listingAccuracy.cataloguePinPrecision({ pin_source: v.pin_source }),
    });
    const canDescribeStructure = havePin && mayClaim(accuracy.tier, 'satellite_structure_description');
    if (!canDescribeStructure) {
        return {
            status: 'skipped',
            note: 'Pin is not tight enough to describe a specific structure from satellite or street imagery.',
            accuracy,
            street_view_available: false,
        };
    }

    // Parse declared polygon for scoping.
    let declaredPolygon = null;
    const rawPoly = v.polygon_geojson || v.raw_polygon_geojson;
    if (rawPoly) {
        try {
            const parsed = typeof rawPoly === 'string' ? JSON.parse(rawPoly) : rawPoly;
            const geom = parsed.type === 'Feature' ? parsed.geometry : parsed;
            if (geom?.type === 'Polygon' && Array.isArray(geom.coordinates?.[0])) declaredPolygon = geom;
        } catch { /* ignore */ }
    }

    // 2. Footprints scoped to polygon (or 40m radius fallback).
    let footprints = [];
    try {
        const sql = declaredPolygon
            ? `SELECT ST_AsGeoJSON(bf.geom::geometry) AS geom, bf.confidence
               FROM building_footprints_abuja bf
               WHERE ST_Intersects(bf.geom, ST_GeogFromText('SRID=4326;' || ST_AsText(ST_GeomFromGeoJSON($1::text))))
               ORDER BY bf.confidence DESC LIMIT 20`
            : `SELECT ST_AsGeoJSON(bf.geom::geometry) AS geom, bf.confidence
               FROM building_footprints_abuja bf
               WHERE ST_DWithin(bf.geom, ST_GeogFromText('SRID=4326;POINT(${lng} ${lat})'), 40)
               ORDER BY bf.confidence DESC LIMIT 20`;
        const { rows } = await client.query(sql, declaredPolygon ? [JSON.stringify(declaredPolygon)] : []);
        footprints = rows.map(r => ({ geom: JSON.parse(r.geom), confidence: Number(r.confidence) }));
    } catch (e) {
        // dataset not loaded — proceed with imagery-only analysis
    }

    // 3. Static Maps URL with footprint + declared-boundary overlays.
    const footprintPaths = footprints.slice(0, 10).map(fp => {
        const pts = (fp.geom.coordinates[0] || []).map(([x, y]) => `${y.toFixed(6)},${x.toFixed(6)}`).join('|');
        return `path=color:0xf97316ff|weight:2|fillcolor:0xf9731680|${pts}`;
    });
    let declaredPath = '';
    if (declaredPolygon) {
        const pts = (declaredPolygon.coordinates[0] || []).map(([x, y]) => `${y.toFixed(6)},${x.toFixed(6)}`).join('|');
        declaredPath = `&path=color:0x2563ebff|weight:4|fillcolor:0x2563eb20|${pts}`;
    }
    const staticUrl =
        `https://maps.googleapis.com/maps/api/staticmap?center=${lat},${lng}&zoom=18&size=640x640&maptype=satellite&key=${googleKey}` +
        `${footprintPaths.length ? '&' + footprintPaths.join('&') : ''}${declaredPath}`;

    const getBuf = (url) => new Promise((resolve) => {
        const req = https.get(url, (r) => { 
            if (r.statusCode !== 200) { r.resume(); return resolve(null); }
            const c = []; r.on('data', d => c.push(d)); r.on('end', () => resolve(Buffer.concat(c))); r.on('error', () => resolve(null)); 
        });
        req.on('error', () => resolve(null));
        req.setTimeout(12000, () => { try { req.destroy(); } catch { /* ignore */ } resolve(null); });
    });

    const satBuf = await getBuf(staticUrl);
    if (!satBuf) return { status: 'error', note: 'satellite image fetch failed', accuracy };

    // Street View metadata is free. Static frames are only fetched when the
    // nearest pano is close enough to be evidence AND the pin tier may claim
    // "facing the property".
    let svBuf = null;
    let svAvailable = false;
    let svDistanceM = null;
    const canFaceStreet = mayClaim(accuracy.tier, 'street_view_facing');
    const pano = await findPano(lat, lng);
    if (pano && pano.found) {
        const { distanceM } = require('./streetView');
        const { shouldBuyStreetImagery } = require('./perOrderGeoPath');
        svDistanceM = distanceM(pano.lat, pano.lng, lat, lng);
        const buy = shouldBuyStreetImagery({ found: true, distance_m: svDistanceM }, { evidenceMaxM: EVIDENCE_MAX_M });
        svAvailable = Boolean(buy.buy && canFaceStreet && svDistanceM <= FACING_MAX_M);
        if (buy.buy && canFaceStreet) {
            const streetViewUrl = `https://maps.googleapis.com/maps/api/streetview?size=640x400&location=${lat},${lng}&fov=90&pitch=10&key=${googleKey}`;
            svBuf = await getBuf(streetViewUrl);
            svAvailable = Boolean(svBuf);
        }
    }

    const propType = (v.property_type || 'property');
    const ptl = propType.toLowerCase();
    const isLand = ['land', 'plots', 'plot'].includes(ptl);

    // 4. Amazon Nova Pro reconciliation (Bedrock Converse image bytes).
    const scopeLine = declaredPolygon
        ? 'The BRIGHT BLUE OUTLINE is the DECLARED BOUNDARY for this listing. Analyse ONLY what is inside it.'
        : 'No declared boundary provided — analyse only within ~40m of the image centre.';
    const overlayLine = footprintPaths.length
        ? `${footprints.length} ORANGE polygon(s) are building footprints from our reference dataset. Reconcile each against the live imagery.`
        : 'No footprint polygons overlaid.';

    const prompt = `You are a satellite + street imagery analyst verifying a "${propType}" listing in Abuja, Nigeria at ${lat.toFixed(6)},${lng.toFixed(6)}.
${scopeLine}
${overlayLine}
${svAvailable ? 'A second image is a ground-level Google Street View — use it to verify building type, facade and road quality.' : 'No Street View imagery available.'}
Return ONLY valid JSON:
{
  "structures_visible": <int inside boundary>,
  "footprints_overlaid": ${footprints.length},
  "footprints_correctly_aligned": <int>,
  "footprints_misaligned": <int>,
  "footprints_no_building": <int>,
  "buildings_confirmed_live": <int real buildings visible inside boundary, regardless of dataset>,
  "construction_stage": "<completed/under_construction/foundation_only/vacant_land>",
  "road_quality": "<paved/unpaved/gated/none/unknown>",
  "street_view_available": ${svAvailable},
  "anomalies": [<short strings about the property only — see rules below>],
  "property_type_match": "<match/mismatch/uncertain>",
  "dataset_accuracy": "<high/medium/low>",
  "confidence": <0.0-1.0>,
  "ai_summary": "<3-4 sentences>"
}

${VISION_OUTPUT_DISCIPLINE}`;

    const images = [{ bytes: satBuf, mimeType: 'image/png' }];
    if (svAvailable && svBuf) images.push({ bytes: svBuf, mimeType: 'image/jpeg' });

    let analysis;
    try {
        analysis = await converseJson({
            prompt,
            images,
            tier: 'vision',
            temperature: 0.1,
            maxTokens: 2048,
        });
    } catch (e) {
        const msg = String(e.message || e);
        const safe = /429|prepayment|AI Studio|credits/i.test(msg)
            ? 'AI Vision is temporarily unavailable. Try again shortly.'
            : `AI Vision failed: ${msg}`.slice(0, 280);
        return { status: 'error', note: safe };
    }

    // Model output is untrusted input. Strip watermark readings and prompt
    // narration before anything becomes a finding or a persisted anomaly.
    const anomalyHygiene = sanitizeVisionAnomalies(analysis.anomalies);
    analysis.anomalies = anomalyHygiene.kept;
    analysis.anomalies_dropped = anomalyHygiene.dropped;

    return {
        status: 'complete',
        analysis,
        property_type: propType,
        is_land: isLand,
        street_view_available: svAvailable,
        street_view_distance_m: svDistanceM,
        accuracy,
        anomalies_dropped: anomalyHygiene.dropped.length,
    };
}

/**
 * Persist the outcome of analyzeSatelliteVision. Pure writes, no network — safe
 * to run inside a short transaction after the ~40 s Nova round trip finished.
 */
async function persistSatelliteVisionResult(client, verificationId, result) {
    if (!result || result.status !== 'complete' || !result.analysis) return result;
    const analysis = result.analysis;
    const propType = result.property_type || 'property';
    const isLand = !!result.is_land;
    const { mayClaim } = require('./landmark/pinPrecisionTier');
    const allowStructure = mayClaim(result.accuracy && result.accuracy.tier, 'satellite_structure_description');

    // 5. Derive findings. Structure claims are gated on the same pin tier as L1.
    const toWrite = [];
    if (!allowStructure) {
        return { ...result, findings_written: 0, note: 'structure findings gated by pin tier' };
    }
    if (analysis.property_type_match === 'mismatch') {
        toWrite.push({ code: 'satellite.type_mismatch', severity: 'block',
            message: `Imagery does not match declared type "${propType}". ${analysis.ai_summary || ''}`.trim() });
    }
    if (analysis.construction_stage === 'vacant_land' && !isLand) {
        toWrite.push({ code: 'satellite.vacant_land', severity: 'block',
            message: `Imagery shows vacant land but listing is declared as "${propType}".` });
    }
    if (analysis.construction_stage === 'foundation_only') {
        toWrite.push({ code: 'satellite.foundation_only', severity: 'flag',
            message: 'Imagery shows only foundation/slab — no completed structure visible.' });
    }
    if (Number(analysis.footprints_no_building) > 0) {
        toWrite.push({ code: 'satellite.dataset_phantom_buildings', severity: 'flag',
            message: `${analysis.footprints_no_building} overlaid footprint(s) sit on open ground — likely outdated/low-confidence dataset entries.` });
    }
    if (Number(analysis.footprints_misaligned) > 0) {
        toWrite.push({ code: 'satellite.dataset_drift', severity: 'flag',
            message: `${analysis.footprints_misaligned} overlaid footprint(s) appear offset from actual buildings.` });
    }
    // Free-text model observations are reviewer-visible but score 0. We have no
    // labelled evidence that an arbitrary vision sentence predicts a bad outcome,
    // and −10 per sentence was an uncalibrated guess. Revisit once Track C
    // (verification_outcomes) can tell us whether these correlate with anything.
    if (analysis.anomalies.length > 0) {
        toWrite.push({ code: 'satellite.anomalies_detected', severity: 'info',
            message: `AI observed: ${analysis.anomalies.join('; ')}` });
    }
    if (Number(analysis.structures_visible) > 0 && analysis.property_type_match !== 'mismatch') {
        toWrite.push({ code: 'satellite.structures_confirmed', severity: 'info',
            message: `AI confirms ${analysis.structures_visible} structure(s) on live imagery, consistent with a "${propType}" listing.` });
    }

    // Upsert open satellite.* findings — keep row ids stable across rechecks.
    await syncOpenFindings(
        client,
        verificationId,
        toWrite.map((f) => ({
            section: 10,
            code: f.code,
            severity: f.severity,
            message: f.message,
            payload: analysis,
        })),
        (code) => String(code).startsWith('satellite.')
    );

    // 6. §10 audit fields + full analysis cache for Queue reload.
    // Cache columns are additive — fall back if ALTER hasn't landed yet.
    try {
        await withSavepoint(client, 'sp_sat_vision_cache', () =>
            client.query(
                `UPDATE listing_verifications
                 SET model_confidence         = $1,
                     roof_present             = $2,
                     geospatial_anomalies     = $3,
                     satellite_vision_result  = $4::jsonb,
                     satellite_vision_at      = NOW(),
                     updated_at               = NOW()
                 WHERE id = $5`,
                [
                    analysis.confidence != null ? Number(analysis.confidence) : null,
                    ['completed', 'under_construction'].includes(analysis.construction_stage) ? true
                        : (analysis.construction_stage === 'vacant_land' ? false : null),
                    analysis.anomalies,
                    JSON.stringify(analysis),
                    verificationId,
                ]
            )
        );
    } catch (e) {
        console.warn('[satellite-vision] cache write skipped:', e.message);
        await client.query(
            `UPDATE listing_verifications
             SET model_confidence       = $1,
                 roof_present           = $2,
                 geospatial_anomalies   = $3,
                 updated_at             = NOW()
             WHERE id = $4`,
            [
                analysis.confidence != null ? Number(analysis.confidence) : null,
                ['completed', 'under_construction'].includes(analysis.construction_stage) ? true
                    : (analysis.construction_stage === 'vacant_land' ? false : null),
                analysis.anomalies,
                verificationId,
            ]
        );
    }

    return { ...result, findings_written: toWrite.length };
}

/**
 * Analyse then persist in one call. Kept for callers that are not inside a
 * transaction; the recheck endpoint uses the two phases separately so the Gemini
 * round trip does not hold a pooled connection open inside BEGIN…COMMIT.
 */
async function runSatelliteVisionCheck(client, verificationId) {
    const analysed = await analyzeSatelliteVision(client, verificationId);
    if (!analysed || analysed.status !== 'complete') return analysed;
    return persistSatelliteVisionResult(client, verificationId, analysed);
}

// ── Sentinel-2 temporal (Earth Engine) ───────────────────────────────────────
const SENTINEL_CACHE_MS = 30 * 24 * 60 * 60 * 1000;
const SENTINEL_SCRIPT = path.join(__dirname, '../../scripts/geo/sentinel_built_delta.py');
const SENTINEL_CHIP_PREFIX = 'geo/sentinel/';

function needsSentinelTemporal({ propertyType, constructionStatus, listingType, satelliteAnalysis }) {
    const pt = String(propertyType || '').toLowerCase();
    const cs = String(constructionStatus || '').toLowerCase().replace(/[\s-]+/g, '_');
    const lt = String(listingType || '').toLowerCase();
    if (['land', 'plots', 'plot'].includes(pt)) return true;
    if (['off_plan', 'under_construction', 'vacant', 'foundation_only', 'shell'].includes(cs)) return true;
    if (/\boff[_\s-]?plan\b/.test(lt) || /\bland\b/.test(lt)) return true;
    const stage = satelliteAnalysis && satelliteAnalysis.construction_stage;
    if (stage === 'vacant_land' || stage === 'foundation_only') return true;
    return false;
}

function plainEnglishSentinel(meta, isLand) {
    if (!meta || !meta.coverage) {
        return 'Satellite change check could not run (clouds or missing scenes).';
    }
    const delta = meta.built_delta_mean;
    const present = meta.structure_present;
    const changed = meta.change_detected;
    const deltaTxt = typeof delta === 'number' ? delta.toFixed(3) : 'n/a';
    if (present === true && changed) {
        return `Sentinel shows a structure here, and the site looks more built since 2023 (delta ${deltaTxt}).`;
    }
    if (present === true) {
        return `Sentinel shows built signal at this pin (recent NDBI). Delta since 2023: ${deltaTxt}.`;
    }
    if (present === false && isLand) {
        return `Sentinel looks like vacant / low-built land — consistent with a land listing (delta ${deltaTxt}).`;
    }
    if (present === false) {
        return `Sentinel shows little built signal at this pin — check for a ghost plot (delta ${deltaTxt}).`;
    }
    return `Sentinel temporal check ran (delta ${deltaTxt}) but structure signal is unclear.`;
}

function hasDurableSentinelChips(analysis) {
    const chips = analysis && analysis.chip_urls;
    return !!(chips && chips.t0 && chips.t1);
}

function safeSentinelListingKey(listingId) {
    return String(listingId || 'unknown')
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(0, 80) || 'unknown';
}

/**
 * Download ephemeral Earth Engine thumbnails and persist to the listings bucket.
 * New chips are WebP under geo/sentinel/{listing_id}/{uuid}.webp (immutable CDN).
 */
async function persistSentinelChips(listingId, thumbUrls) {
    const empty = { chip_urls: {}, chip_gs_uris: {}, chip_uploaded_at: null };
    if (!thumbUrls || (!thumbUrls.t0 && !thumbUrls.t1)) return empty;

    const { listingsBucket } = require('./media/objectStore');
    const { uploadToCDN } = require('./media/uploadToCDN');
    const key = safeSentinelListingKey(listingId);
    const out = {
        chip_urls: {},
        chip_gs_uris: {},
        chip_uploaded_at: null,
    };

    for (const name of ['t0', 't1']) {
        const src = thumbUrls[name];
        if (!src || typeof src !== 'string') continue;
        try {
            const res = await fetch(src, { redirect: 'follow' });
            if (!res.ok) {
                console.warn(`[sentinel] chip fetch ${name} HTTP ${res.status}`);
                continue;
            }
            const buf = Buffer.from(await res.arrayBuffer());
            if (buf.length < 200) {
                console.warn(`[sentinel] chip ${name} too small (${buf.length}b)`);
                continue;
            }
            const url = await uploadToCDN(buf, 'image/jpeg', `${SENTINEL_CHIP_PREFIX}${key}/`);
            let objectPath = '';
            try {
                objectPath = decodeURIComponent(new URL(url).pathname.replace(/^\/+/, ''));
            } catch {
                objectPath = String(url).split('/').slice(3).join('/');
            }
            out.chip_gs_uris[name] = `s3://${listingsBucket()}/${objectPath}`;
            out.chip_urls[name] = url;
        } catch (e) {
            console.warn(`[sentinel] chip upload ${name} failed:`, e && e.message);
        }
    }

    if (out.chip_urls.t0 || out.chip_urls.t1) {
        out.chip_uploaded_at = new Date().toISOString();
    }
    return out;
}

async function attachSentinelChips(raw, listingId) {
    if (!raw || typeof raw !== 'object') return raw;
    try {
        const chips = await persistSentinelChips(listingId, raw.thumb_urls);
        const next = { ...raw, ...chips };
        // Drop ephemeral EE URLs from the durable JSON (they expire).
        if (next.thumb_urls) delete next.thumb_urls;
        return next;
    } catch (e) {
        console.warn('[sentinel] chip persist skipped:', e && e.message);
        return raw;
    }
}

function humanizeGeoCheckNote(note) {
    const s = String(note || '');
    if (/invalid_grant|account not found/i.test(s)) {
        return 'Satellite analysis credentials are invalid. Recheck saved Maps and footprint results only.';
    }
    if (/429|RESOURCE_EXHAUSTED|prepayment|credits|AI Studio/i.test(s)) {
        return 'AI Vision is temporarily unavailable. Recheck saved satellite and footprint results.';
    }
    if (/GOOGLE_MAPS|satellite image fetch failed|Static Maps/i.test(s)) {
        return 'Google Maps imagery failed. Recheck saved other checks — try again.';
    }
    if (/timed out|timeout/i.test(s)) {
        return s.slice(0, 280);
    }
    if (/no_python|EARTHENGINE|credentials not mounted/i.test(s)) {
        return 'Satellite analysis is not available on this server. Recheck saved Maps and footprint results only.';
    }
    return s.slice(0, 280);
}

function spawnSentinelPython(lat, lng, listingId, timeoutMs) {
    return new Promise((resolve) => {
        const pyCandidates = [
            process.env.EE_PYTHON,
            'python3',
            path.join(__dirname, '../../scripts/geo/.venv/bin/python'),
        ].filter(Boolean);

        const env = {
            ...process.env,
            EARTHENGINE_PROJECT:
                process.env.EARTHENGINE_PROJECT ||
                process.env.GOOGLE_CLOUD_PROJECT ||
                'studio-6084005125-75144',
            // Prefer file mount; also allow inline JSON secret if present.
            PYTHONUNBUFFERED: '1',
        };

        const tryOne = (i) => {
            if (i >= pyCandidates.length) {
                resolve({
                    ok: false,
                    error: 'no_python',
                    status: 'unavailable',
                    tried: pyCandidates,
                });
                return;
            }
            const bin = pyCandidates[i];
            const args = [
                SENTINEL_SCRIPT,
                '--lat', String(lat),
                '--lng', String(lng),
            ];
            if (listingId) args.push('--listing-id', String(listingId));

            let stdout = '';
            let stderr = '';
            let proc;
            try {
                proc = spawn(bin, args, { env });
            } catch (e) {
                tryOne(i + 1);
                return;
            }

            const killAfter = Number(timeoutMs) > 0 ? Number(timeoutMs) : 110000;
            const timer = setTimeout(() => {
                try { proc.kill('SIGKILL'); } catch { /* ignore */ }
            }, killAfter);

            proc.stdout.on('data', (d) => { stdout += d.toString(); });
            proc.stderr.on('data', (d) => { stderr += d.toString(); });
            proc.on('error', (err) => {
                clearTimeout(timer);
                if (err && (err.code === 'ENOENT' || /ENOENT/i.test(String(err)))) {
                    tryOne(i + 1);
                    return;
                }
                resolve({
                    ok: false,
                    status: 'error',
                    error: `spawn_error:${err && err.message}`,
                    bin,
                });
            });
            proc.on('close', (code, signal) => {
                clearTimeout(timer);
                const line = stdout.trim().split('\n').filter(Boolean).pop() || '';
                try {
                    const parsed = JSON.parse(line);
                    resolve(parsed);
                } catch {
                    if (code === 127 || /No such file|ENOENT/i.test(stderr)) {
                        tryOne(i + 1);
                        return;
                    }
                    resolve({
                        ok: false,
                        status: 'error',
                        error: (stderr || stdout || `exit_${code}_signal_${signal}`).slice(0, 600),
                        bin,
                        code,
                        signal,
                    });
                }
            });
        };
        tryOne(0);
    });
}

/**
 * Run Sentinel bare-vs-built when needed; persist JSON cache + geo.temporal_* findings.
 * Idempotent 30-day cache unless force=true.
 */
async function runSentinelTemporalCheck(client, verificationId, { force = false, timeoutMs } = {}) {
    const { rows } = await client.query(
        `SELECT lv.id, lv.listing_id, lv.property_type, lv.construction_status,
                lv.satellite_vision_result, lv.sentinel_temporal_result, lv.sentinel_temporal_at,
                p.latitude, p.longitude, p.property_type AS p_property_type,
                p.listing_type, p.construction_status AS p_construction_status
         FROM listing_verifications lv
         LEFT JOIN properties p ON p.property_id = lv.listing_id OR p.id::text = lv.listing_id::text
         WHERE lv.id = $1`,
        [verificationId]
    );
    const row = rows[0];
    if (!row) return { status: 'missing_verification' };

    const lat = row.latitude != null ? Number(row.latitude) : null;
    const lng = row.longitude != null ? Number(row.longitude) : null;
    if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) {
        return { status: 'no_geometry', note: 'No coordinates for Sentinel check' };
    }

    const propertyType = row.property_type || row.p_property_type;
    const constructionStatus = row.construction_status || row.p_construction_status;
    const listingType = row.listing_type;
    const sat = row.satellite_vision_result;
    const needed = needsSentinelTemporal({
        propertyType,
        constructionStatus,
        listingType,
        satelliteAnalysis: sat,
    });

    const cached = row.sentinel_temporal_result;
    const cachedAt = row.sentinel_temporal_at ? new Date(row.sentinel_temporal_at).getTime() : 0;
    // Treat missing durable GCS chips as stale so first deploy backfills thumbs.
    const fresh = !force
        && cached
        && cachedAt
        && (Date.now() - cachedAt) < SENTINEL_CACHE_MS
        && hasDurableSentinelChips(cached);

    // Cost-control gate before any EE init/spawn. Cached results still surface.
    let eeEnabled = true;
    try {
        const { isEarthEngineEnabled } = require('./platformSettings');
        eeEnabled = await isEarthEngineEnabled();
    } catch (e) {
        console.warn('[sentinel] earth_engine flag check failed (continuing ON):', e && e.message);
        eeEnabled = true;
    }
    if (!eeEnabled) {
        const pauseNote = 'Satellite analysis paused (cost control)';
        if (cached) {
            return {
                status: 'complete',
                cached: true,
                paused: true,
                note: pauseNote,
                analysis: cached,
                checked_at: row.sentinel_temporal_at,
                findings: Array.isArray(cached.findings) ? cached.findings : [],
            };
        }
        if (!force && !needed) {
            return { status: 'skipped', paused: true, note: pauseNote };
        }
        return {
            status: 'paused',
            paused: true,
            note: pauseNote,
        };
    }

    // Auto-run only for land/off-plan/vacant-looking. Recheck (force) always refreshes
    // when coordinates exist so ops can compare residential vs land deltas.
    if (!force && !needed && !cached) {
        return { status: 'skipped', note: 'Sentinel temporal not required for this listing type' };
    }
    if (!force && !needed && cached) {
        return {
            status: 'complete',
            cached: true,
            skipped_refresh: true,
            analysis: cached,
            checked_at: row.sentinel_temporal_at,
            findings: [],
        };
    }
    if (fresh) {
        return {
            status: 'complete',
            cached: true,
            analysis: cached,
            checked_at: row.sentinel_temporal_at,
            findings: Array.isArray(cached.findings) ? cached.findings : [],
        };
    }

    const defaultKey = path.join(os.homedir(), '.config/earthengine/propabridge-ee.json');
    const hasCreds = !!(
        process.env.EARTHENGINE_SA_KEY_JSON ||
        (process.env.GOOGLE_APPLICATION_CREDENTIALS &&
            fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) ||
        fs.existsSync(defaultKey)
    );
    if (!hasCreds) {
        return {
            status: 'unavailable',
            note: 'Satellite analysis credentials not mounted',
        };
    }

    const rawSpawn = await spawnSentinelPython(lat, lng, row.listing_id, timeoutMs);
    const raw = await attachSentinelChips(rawSpawn, row.listing_id);
    if (!raw || raw.ok === false) {
        const analysis = {
            ...raw,
            source: 'sentinel-2-ndbi-delta',
            plain_english: plainEnglishSentinel(raw, ['land', 'plots', 'plot'].includes(String(propertyType || '').toLowerCase())),
        };
        try {
            await withSavepoint(client, 'sp_sentinel_cache_fail', () =>
                client.query(
                    `UPDATE listing_verifications
                     SET sentinel_temporal_result = $1::jsonb,
                         sentinel_temporal_at = NOW(),
                         updated_at = NOW()
                     WHERE id = $2`,
                    [JSON.stringify(analysis), verificationId]
                )
            );
        } catch (e) {
            console.warn('[sentinel] cache write skipped:', e.message);
        }
        return {
            status: raw?.error === 'insufficient_cloud_free_scenes' ? 'no_coverage' : 'error',
            note: humanizeGeoCheckNote(raw?.error || 'sentinel_failed'),
            analysis,
        };
    }

    const isLand = ['land', 'plots', 'plot'].includes(String(propertyType || '').toLowerCase());
    const plain = plainEnglishSentinel(raw, isLand);
    const findings = [];

    if (raw.coverage === false) {
        findings.push({
            code: 'geo.temporal_structure',
            severity: 'info',
            state: 'inconclusive',
            message: plain,
        });
    } else if (raw.structure_present === false && !isLand) {
        findings.push({
            code: 'geo.temporal_no_structure',
            severity: 'block',
            state: 'fail',
            message: plain,
        });
    } else {
        findings.push({
            code: 'geo.temporal_structure',
            severity: 'info',
            state: 'pass',
            message: plain,
        });
    }

    const analysis = {
        ...raw,
        plain_english: plain,
        findings,
        property_type: propertyType,
    };

    await syncOpenFindings(
        client,
        verificationId,
        findings.map((f) => ({
            section: 10,
            code: f.code,
            severity: f.severity,
            message: f.message,
            payload: analysis,
        })),
        (code) => code === 'geo.temporal_structure' || code === 'geo.temporal_no_structure'
    );

    try {
        await withSavepoint(client, 'sp_sentinel_cache', () =>
            client.query(
                `UPDATE listing_verifications
                 SET sentinel_temporal_result = $1::jsonb,
                     sentinel_temporal_at = NOW(),
                     imagery_source = COALESCE(imagery_source, 'sentinel_2'),
                     updated_at = NOW()
                 WHERE id = $2`,
                [JSON.stringify(analysis), verificationId]
            )
        );
    } catch (e) {
        console.warn('[sentinel] cache write skipped:', e.message);
    }

    return {
        status: 'complete',
        cached: false,
        analysis,
        findings,
        checked_at: new Date().toISOString(),
    };
}

/**
 * computeTrustScore(client, verificationId)
 *
 * Rolls every persisted finding + the coverage of automated checks into a
 * single 0–100 number that buyers, Propa, and the admin queue all key off.
 *
 * Philosophy:
 *   • Detection ≠ decision. This does not flip verification_status — it just
 *     quantifies trust so a human (or the buyer) can reason about it.
 *   • Transparency builds trust: the breakdown explains exactly why the number
 *     is what it is, finding by finding.
 *   • A score is only meaningful if checks actually ran. If the geospatial /
 *     footprint family never ran (no polygon, dataset not loaded), the score is
 *     capped and banded 'provisional' — we don't pretend to vouch for what we
 *     never looked at.
 *
 * Scoring:
 *   base 100, minus penalties from findings by severity × state:
 *     open block   −35   waived block   −12
 *     open flag    −10   waived flag    −4
 *     open info      0   resolved/ack     0
 *   floored at 0, ceil 100.
 *
 * Bands: provisional (coverage gap) · high ≥80 · medium ≥55 · low <55
 *
 * Risk clusters: correlated findings are penalised ONCE, at their strongest
 * member. `footprint.no_buildings_detected`, `satellite.vacant_land` and
 * `satellite.type_mismatch` are three views of one fact ("no building here") and
 * counting them three times floored real listings to 0, which destroyed triage
 * resolution exactly where it matters. Dataset-quality findings are OUR data
 * problem and are never scored against the seller.
 */
const TRUST_PENALTIES = {
    open:         { block: 35, flag: 10, info: 0 },
    waived:       { block: 12, flag: 4,  info: 0 },
    acknowledged: { block: 0,  flag: 0,  info: 0 },
    resolved:     { block: 0,  flag: 0,  info: 0 },
};

const RISK_CLUSTERS = {
    existence: [
        'footprint.no_buildings_detected',
        'satellite.vacant_land',
        'satellite.type_mismatch',
        'satellite.foundation_only',
        'geo.temporal_no_structure',
        'geo.building_exists',
        'no_structure_detected',
        'structure_outside_polygon',
    ],
    location: [
        'geo.centroid_drift',
        'geo.city_pin_mismatch',
        'geo.area_pin_mismatch',
        'media.gps_mismatch',
        'pin.near_duplicate',
    ],
    media_integrity: [
        'media.duplicate_hash',
        'media.synthetic_suspect',
        'capture.anti_spoof_fail',
        'capture.content_junk',
    ],
    title_documents: [
        'missing_title_file_no',
        'missing_title_type',
        'title_holder_mismatch',
        'title.ocr_mismatch',
        'title.doc_reused',
    ],
    market: [
        'PRICE_ABOVE_MARKET',
        'PRICE_BELOW_MARKET',
        'PRICE_INSUFFICIENT_COMPS',
    ],
    // Our reference datasets disagreeing with reality says nothing about the
    // seller. Scoring these was a category error.
    dataset_quality: [
        'satellite.dataset_drift',
        'satellite.dataset_phantom_buildings',
        'footprint.coverage_very_high',
        'footprint.coverage_very_low',
    ],
};

const UNSCORED_CLUSTERS = new Set(['dataset_quality']);

const CLUSTER_BY_CODE = new Map();
for (const [cluster, codes] of Object.entries(RISK_CLUSTERS)) {
    for (const code of codes) CLUSTER_BY_CODE.set(code, cluster);
}

function trustPenaltyPoints(finding) {
    const byState = TRUST_PENALTIES[finding.state] || TRUST_PENALTIES.open;
    return byState[finding.severity] || 0;
}

/**
 * Group findings into risk clusters. Anything without a declared cluster keeps
 * its own singleton group, so unclustered codes score exactly as before.
 */
function groupFindingsByCluster(findings) {
    const groups = new Map();
    for (const f of findings) {
        const code = String(f.code || '');
        const key = CLUSTER_BY_CODE.get(code) || `code:${code}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(f);
    }
    return groups;
}

/**
 * One penalty per risk cluster, taken at the cluster's strongest member.
 * Returns the applied penalties, the ones absorbed by clustering (kept for the
 * admin breakdown so the arithmetic stays auditable), and the cluster ledger.
 */
function scoreFindingClusters(findings) {
    let score = 100;
    const penalties = [];
    const suppressed = [];
    const clusters = [];

    for (const [key, members] of groupFindingsByCluster(findings)) {
        const named = !key.startsWith('code:');
        const ranked = members
            .map((f) => ({ finding: f, points: trustPenaltyPoints(f) }))
            .sort((a, b) => b.points - a.points);
        const strongest = ranked[0];
        if (!strongest) continue;

        if (named && UNSCORED_CLUSTERS.has(key)) {
            for (const m of ranked) {
                if (m.points > 0) {
                    suppressed.push({
                        code: m.finding.code,
                        severity: m.finding.severity,
                        state: m.finding.state,
                        points: 0,
                        cluster: key,
                        reason: 'dataset_quality_is_our_gap_not_seller_risk',
                    });
                }
            }
            clusters.push({
                cluster: key,
                members: members.map((f) => String(f.code)),
                applied_code: null,
                points: 0,
                reason: 'dataset_quality_is_our_gap_not_seller_risk',
            });
            continue;
        }

        if (strongest.points > 0) {
            score -= strongest.points;
            penalties.push({
                code: strongest.finding.code,
                severity: strongest.finding.severity,
                state: strongest.finding.state,
                points: -strongest.points,
                cluster: named ? key : null,
            });
        }
        for (const m of ranked.slice(1)) {
            if (m.points > 0) {
                suppressed.push({
                    code: m.finding.code,
                    severity: m.finding.severity,
                    state: m.finding.state,
                    points: 0,
                    cluster: named ? key : null,
                    reason: `correlated_with_${strongest.finding.code}`,
                });
            }
        }
        if (named) {
            clusters.push({
                cluster: key,
                members: members.map((f) => String(f.code)),
                applied_code: strongest.finding.code,
                points: strongest.points > 0 ? -strongest.points : 0,
            });
        }
    }

    return { score, penalties, suppressed, clusters };
}

/**
 * Simple outcome-rate adjustment (Track C). Not a trained model — documented
 * weight table driven by observed labels for this listing. Caps keep outcomes
 * from inventing coverage that never ran.
 */
async function outcomeScoreAdjustment(client, listingId) {
    if (!listingId) {
        return { delta: 0, labels: {}, note: 'no_listing' };
    }
    try {
        const { rows } = await client.query(
            `SELECT label, COUNT(*)::int AS n
               FROM verification_outcomes
              WHERE listing_id = $1
              GROUP BY label`,
            [String(listingId)],
        );
        const labels = {};
        for (const r of rows) labels[r.label] = r.n;

        // Weight table (honest, small, evidence-based). Negative outcomes dominate.
        const WEIGHTS = {
            property_did_not_exist: -18,
            wrong_location: -14,
            seller_not_authorised: -12,
            complaint_raised: -10,
            price_misrepresented: -8,
            inspection_no_show: -4,
            listing_withdrawn_unexplained: -6,
            inspection_attended: 3,
            property_matched_listing: 6,
            deal_closed: 4,
        };
        let delta = 0;
        const applied = [];
        for (const [label, weight] of Object.entries(WEIGHTS)) {
            const n = labels[label] || 0;
            if (!n) continue;
            // One application per label type (not × count) to avoid spam labels.
            delta += weight;
            applied.push({ label, weight, observations: n });
        }
        // Bound outcome influence so it cannot invent a high band alone.
        delta = Math.max(-25, Math.min(12, delta));
        return {
            delta,
            labels,
            applied,
            note: 'outcome_weights_v1_listing_level',
        };
    } catch (e) {
        return { delta: 0, labels: {}, note: `outcomes_unavailable:${e.message}` };
    }
}

async function computeTrustScore(client, verificationId) {
    const { rows: vr } = await client.query(
        `SELECT id, listing_id, detected_built_footprint_sqm, imagery_source, model_confidence,
                title_file_no, title_type, asking_price_ngn, anomaly_checks_at
         FROM listing_verifications WHERE id = $1`,
        [verificationId]
    );
    if (vr.length === 0) return null;
    const v = vr[0];

    const { rows: findings } = await client.query(
        `SELECT code, severity, state FROM verification_findings WHERE verification_id = $1`,
        [verificationId]
    );

    // 1. Penalty accumulation — once per risk cluster, at its strongest member.
    let { score, penalties, suppressed, clusters } = scoreFindingClusters(findings);

    // 2. Coverage — which automated check families actually ran.
    const anomalyRan = !!(v.anomaly_checks_at)
        || findings.some((f) => {
            const c = String(f.code || '');
            return c && !c.startsWith('satellite.') && !c.startsWith('footprint.');
        });
    const coverage = {
        anomaly: anomalyRan,
        geospatial: v.detected_built_footprint_sqm != null || !!v.imagery_source,
        satellite: v.model_confidence != null && Number(v.model_confidence) > 0,
    };

    const openCodes = new Set(
        findings.filter((f) => f.state === 'open').map((f) => String(f.code || '')),
    );
    const captureQaFailed = openCodes.has('capture.content_junk')
        || openCodes.has('capture.anti_spoof_fail');
    const cityPinMismatch = openCodes.has('geo.city_pin_mismatch');
    const areaPinMismatch = openCodes.has('geo.area_pin_mismatch');

    // 3. Outcome-label adjustment (Track C) — after findings, before coverage caps.
    const outcomeAdj = await outcomeScoreAdjustment(client, v.listing_id);
    if (outcomeAdj.delta) {
        score += outcomeAdj.delta;
        penalties.push({
            code: 'outcome.calibration',
            severity: outcomeAdj.delta < 0 ? 'flag' : 'info',
            state: 'open',
            points: outcomeAdj.delta,
            cluster: 'outcomes',
        });
    }

    // 4. Honesty caps — never vouch "Looks solid / 100" on incomplete or failed gates.
    // Area mismatch is soft: cap below "Looks solid", never force low/reject alone.
    const noSpatialCoverage = !coverage.geospatial && !coverage.satellite;
    let capped = false;
    let cap_reason = null;
    if (captureQaFailed) {
        if (score > 25) { score = 25; capped = true; cap_reason = 'capture_content_qa_failed'; }
    } else if (cityPinMismatch) {
        if (score > 40) { score = 40; capped = true; cap_reason = 'city_pin_mismatch'; }
    } else if (areaPinMismatch) {
        if (score > 72) { score = 72; capped = true; cap_reason = 'area_pin_mismatch'; }
    } else if (!coverage.anomaly) {
        // Anomaly family (title / pin / capture QA / city) never ran — provisional.
        if (score > 55) { score = 55; capped = true; cap_reason = 'anomaly_checks_not_run'; }
    } else if (noSpatialCoverage) {
        cap_reason = 'no_geospatial_or_satellite_check';
        if (score > 75) { score = 75; capped = true; }
    } else if (!coverage.geospatial || !coverage.satellite) {
        if (score > 88) { score = 88; capped = true; cap_reason = 'partial_automated_coverage'; }
    }

    // Hard outcomes that prove ghost / fraud force a low band even with coverage.
    if ((outcomeAdj.labels || {}).property_did_not_exist > 0) {
        if (score > 40) { score = 40; capped = true; cap_reason = 'outcome_property_did_not_exist'; }
    }

    score = Math.max(0, Math.min(100, Math.round(score)));

    // Band follows coverage + honesty gates, not raw arithmetic alone.
    // Area mismatch → medium at best (withhold Looks solid / verified badge).
    let band;
    if (captureQaFailed || cityPinMismatch) band = 'low';
    else if (!coverage.anomaly || noSpatialCoverage) band = 'provisional';
    else if (areaPinMismatch) band = score >= 55 ? 'medium' : 'low';
    else if (score >= 80) band = 'high';
    else if (score >= 55) band = 'medium';
    else band = 'low';

    const breakdown = {
        base: 100,
        penalties,
        // Findings absorbed by clustering, kept so the arithmetic is auditable
        // in the admin pane rather than silently disappearing.
        penalties_suppressed: suppressed,
        clusters,
        coverage,
        capped,
        cap_reason,
        outcome_adjustment: outcomeAdj,
        honesty_gates: {
            capture_qa_failed: captureQaFailed,
            city_pin_mismatch: cityPinMismatch,
            area_pin_mismatch: areaPinMismatch,
            anomaly_ran: coverage.anomaly,
        },
        finding_counts: {
            open_block: findings.filter((f) => f.state === 'open' && f.severity === 'block').length,
            open_flag: findings.filter((f) => f.state === 'open' && f.severity === 'flag').length,
            total: findings.length,
        },
        computed_at: new Date().toISOString(),
    };

    await client.query(
        `UPDATE listing_verifications
         SET trust_score = $1, trust_score_band = $2,
             trust_score_breakdown = $3, trust_score_computed_at = NOW(),
             updated_at = NOW()
         WHERE id = $4`,
        [score, band, JSON.stringify(breakdown), verificationId]
    );

    return { trust_score: score, trust_score_band: band, breakdown };
}

/**
 * Sentinel at an arbitrary pin (verification orders have no listing_verifications row).
 * Short timeout so the customer report can return; "not run" is an honest status.
 */
async function runSentinelAtCoords(lat, lng, listingKey, { timeoutMs = 18000 } = {}) {
    if (lat == null || lng == null || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) {
        return { status: 'not_run', note: 'no coordinates' };
    }
    let eeEnabled = true;
    try {
        const { isEarthEngineEnabled } = require('./platformSettings');
        eeEnabled = await isEarthEngineEnabled();
    } catch (e) {
        console.warn('[sentinel] earth_engine flag check failed (continuing ON):', e && e.message);
        eeEnabled = true;
    }
    if (!eeEnabled) return { status: 'not_run', note: 'paused' };

    const defaultKey = path.join(os.homedir(), '.config/earthengine/propabridge-ee.json');
    const hasCreds = !!(
        process.env.EARTHENGINE_SA_KEY_JSON ||
        (process.env.GOOGLE_APPLICATION_CREDENTIALS &&
            fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) ||
        fs.existsSync(defaultKey)
    );
    if (!hasCreds) {
        return { status: 'not_run', note: 'credentials not mounted' };
    }

    const rawSpawn = await spawnSentinelPython(lat, lng, listingKey, timeoutMs);
    const raw = await attachSentinelChips(rawSpawn, listingKey);
    if (!raw || raw.ok === false) {
        const err = raw && raw.error;
        if (err === 'insufficient_cloud_free_scenes') {
            return { status: 'no_coverage', note: err, analysis: raw };
        }
        return { status: 'not_run', note: err || 'sentinel_failed', analysis: raw };
    }
    return {
        status: 'complete',
        analysis: {
            ...raw,
            plain_english: plainEnglishSentinel(raw, false),
        },
    };
}

module.exports = {
    createSubmission,
    runAnomalyChecks,
    runGeospatialCheck,
    runOpenBuildingsCheck,
    runSatelliteVisionCheck,
    analyzeSatelliteVision,
    persistSatelliteVisionResult,
    runListingAccuracy: require('./listingAccuracy').runListingAccuracy,
    queueListingAccuracy: require('./listingAccuracy').queueListingAccuracy,
    runSentinelTemporalCheck,
    runSentinelAtCoords,
    needsSentinelTemporal,
    persistSentinelChips,
    sanitizeVisionAnomalies,
    humanizeGeoCheckNote,
    VISION_OUTPUT_DISCIPLINE,
    ensureVerificationRow,
    computeTrustScore,
    scoreFindingClusters,
    syncOpenFindings,
    mapFootprintSourceVersion,
    RISK_CLUSTERS,
    CLUSTER_BY_CODE,
    UNSCORED_CLUSTERS,
    checkPriceReasonableness,
    checkNearDuplicatePin,
    checkLocationConsistency,
    isPriceFindingCode,
    sanitizeSubmissionFields,
    sanitizeVerificationPatch,
    checkConstraintClientError,
    normalizeConstructionStatus,
};
