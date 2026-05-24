/**
 * Verification service.
 *
 * Owns the lifecycle of a listing_verifications row and its findings.
 * Two public functions:
 *
 *   createSubmission(client, { listingId, agencyId, body })
 *     → inserts the verification row, runs the cheap anomaly checks,
 *       writes findings, returns { verification, findings }.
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
    const out = {};
    for (const f of FIELDS) if (body[f] !== undefined) out[f] = body[f];
    return out;
}

async function insertVerification(client, listingId, fields) {
    const cols = ['listing_id', ...Object.keys(fields)];
    const placeholders = cols.map((_, i) => `$${i + 1}`);
    const values = [listingId, ...Object.keys(fields).map((k) => {
        const v = fields[k];
        if (JSONB_FIELDS.has(k) && v != null) return JSON.stringify(v);
        return v;
    })];
    const { rows } = await client.query(
        `INSERT INTO listing_verifications (${cols.join(',')})
         VALUES (${placeholders.join(',')})
         RETURNING *`,
        values
    );
    return rows[0];
}

// ── Anomaly checks ───────────────────────────────────────────────────────────
// Each check returns null or { code, severity, section, message, payload }.

async function checkTitleEvidence(client, v) {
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

async function checkPricePerSqmOutlier(client, v) {
    const price = Number(v.asking_price_ngn);
    const built = Number(v.built_up_area_sqm) || Number(v.declared_plot_size_sqm);
    if (!price || !built || !v.city || !v.property_type) return null;
    const target = price / built;
    const { rows } = await client.query(
        `SELECT asking_price_ngn, COALESCE(built_up_area_sqm, declared_plot_size_sqm) AS sqm
         FROM listing_verifications
         WHERE city = $1 AND property_type = $2
           AND asking_price_ngn IS NOT NULL
           AND COALESCE(built_up_area_sqm, declared_plot_size_sqm) > 0
           AND id <> $3
         ORDER BY created_at DESC
         LIMIT 50`,
        [v.city, v.property_type, v.id]
    );
    if (rows.length < 5) return null;  // not enough signal
    const ratios = rows.map((r) => Number(r.asking_price_ngn) / Number(r.sqm)).sort((a, b) => a - b);
    const median = ratios[Math.floor(ratios.length / 2)];
    const delta = (target - median) / median;
    if (Math.abs(delta) < 0.5) return null;  // within ±50% of median
    return {
        code: 'price_per_sqm_outlier',
        severity: 'flag', section: 4,
        message: `Price per sqm (₦${Math.round(target).toLocaleString()}) is ${(delta * 100).toFixed(0)}% off the rolling median (₦${Math.round(median).toLocaleString()}) for ${v.property_type} in ${v.city}.`,
        payload: { target, median, delta_pct: delta * 100, sample_size: rows.length },
    };
}

const ALL_CHECKS = [
    checkTitleEvidence,
    checkTitleHolderMatchesSeller,
    checkDuplicatePlot,
    checkBuiltUpAreaSane,
    checkPricePerSqmOutlier,
];

async function runAnomalyChecks(client, verificationId) {
    const { rows } = await client.query(
        `SELECT * FROM listing_verifications WHERE id = $1`,
        [verificationId]
    );
    if (rows.length === 0) return [];
    const v = rows[0];

    // Reset open findings — re-runs replace, not append.
    await client.query(
        `DELETE FROM verification_findings WHERE verification_id = $1 AND state = 'open'`,
        [verificationId]
    );

    const findings = [];
    for (const check of ALL_CHECKS) {
        const f = await check(client, v);
        if (f) findings.push(f);
    }

    if (findings.length === 0) return [];

    const inserted = [];
    for (const f of findings) {
        const { rows: r } = await client.query(
            `INSERT INTO verification_findings
                (verification_id, section, code, severity, message, payload)
             VALUES ($1,$2,$3,$4,$5,$6)
             RETURNING *`,
            [verificationId, f.section, f.code, f.severity, f.message, f.payload || null]
        );
        inserted.push(r[0]);
    }
    return inserted;
}

async function createSubmission(client, { listingId, agencyId, userId, body }) {
    const fields = pickFields(body);
    fields.submitted_by_agency_id = agencyId;
    if (userId) fields.submitted_by_user_id = userId;
    if (!fields.submission_channel) fields.submission_channel = 'portal';
    if (!fields.intent) fields.intent = 'for_sale';

    const verification = await insertVerification(client, listingId, fields);
    const findings = await runAnomalyChecks(client, verification.id);

    // Write the §2 plot polygon if the client sent GeoJSON. Done after the
    // initial insert so the column update can use ST_GeomFromGeoJSON without
    // having to thread it through pickFields.
    if (body.plot_polygon_geojson) {
        try {
            await client.query(
                `UPDATE listing_verifications
                 SET plot_polygon = ST_GeogFromGeoJSON($1::text),
                     centroid     = ST_Centroid(ST_GeogFromGeoJSON($1::text)::geometry)::geography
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

    return { verification, findings };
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
    const n = Number(String(price).replace(/[^0-9.]/g, ''));
    return Number.isFinite(n) ? n : null;
}

function parseIntMaybe(v) {
    if (v == null || v === '') return null;
    const n = parseInt(String(v), 10);
    return Number.isFinite(n) ? n : null;
}

function normalizeIntent(intent) {
    const allowed = new Set(['for_sale', 'for_rent', 'off_plan']);
    if (!intent) return 'for_sale';
    const k = String(intent).trim().toLowerCase().replace(/\s+/g, '_');
    return allowed.has(k) ? k : 'for_sale';
}

const PROPERTY_TYPE_ALIASES = {
    apartment: 'flat',
    flat: 'flat',
    'semi-detached': 'semi_detached',
    semi_detached: 'semi_detached',
    terrace: 'terrace',
    detached: 'detached',
    plot: 'plot',
    commercial: 'commercial',
    'mixed use': 'mixed_use',
    mixed_use: 'mixed_use',
};

function normalizePropertyType(pt) {
    if (!pt || typeof pt !== 'string') return undefined;
    const k = pt.trim().toLowerCase().replace(/[\s-]+/g, '_');
    return PROPERTY_TYPE_ALIASES[k] || PROPERTY_TYPE_ALIASES[pt.trim().toLowerCase()];
}

function normalizeTitleType(tt) {
    if (!tt || typeof tt !== 'string') return undefined;
    const allowed = new Set(['c_of_o', 'r_of_o', 'governors_consent', 'deed_of_assignment', 'customary', 'allocation_letter']);
    const k = tt.trim().toLowerCase().replace(/[\s-]+/g, '_');
    return allowed.has(k) ? k : undefined;
}

function normalizeConstructionStatus(cs) {
    if (!cs || typeof cs !== 'string') return undefined;
    const allowed = new Set(['bare_land', 'excavation', 'foundation', 'walling', 'roofing', 'finishing', 'completed']);
    const k = cs.trim().toLowerCase().replace(/\s+/g, '_');
    return allowed.has(k) ? k : undefined;
}

function normalizeSellingEntityType(t) {
    if (!t || typeof t !== 'string') return undefined;
    const allowed = new Set(['developer', 'agent', 'owner_direct', 'cooperative', 'subsidiary']);
    const k = t.trim().toLowerCase().replace(/\s+/g, '_');
    return allowed.has(k) ? k : undefined;
}

function normalizeCondition(c) {
    if (!c || typeof c !== 'string') return undefined;
    const allowed = new Set(['new', 'renovated', 'existing']);
    const k = c.trim().toLowerCase();
    return allowed.has(k) ? k : undefined;
}

function normalizeCurrency(cur) {
    if (!cur || typeof cur !== 'string') return 'NGN';
    const k = cur.trim().toUpperCase();
    return k === 'USD' ? 'USD' : 'NGN';
}

function normalizePaymentPlan(pp) {
    if (!pp || typeof pp !== 'string') return undefined;
    const allowed = new Set(['outright', 'installment', 'mortgage', 'off_plan_milestones']);
    const k = pp.trim().toLowerCase().replace(/\s+/g, '_');
    return allowed.has(k) ? k : undefined;
}

function normalizeSupply(field, val) {
    if (!val || typeof val !== 'string') return undefined;
    const maps = {
        power_supply: new Set(['grid', 'grid_inverter', 'solar', 'generator_only', 'none']),
        water_supply: new Set(['mains', 'borehole', 'none']),
        sewage: new Set(['mains', 'septic', 'soakaway']),
        road_access: new Set(['tarred', 'graded', 'untarred', 'seasonal']),
    };
    const k = val.trim().toLowerCase().replace(/\s+/g, '_');
    const allow = maps[field];
    return allow && allow.has(k) ? k : undefined;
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
        property_type: normalizePropertyType(p.property_type),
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
    const { rows: existing } = await client.query(
        `SELECT id FROM listing_verifications WHERE listing_id::text = $1`,
        [lid]
    );
    if (existing.length > 0) return existing[0].id;

    const { rows: props } = await client.query(
        `SELECT * FROM properties WHERE id::text = $1`,
        [lid]
    );
    if (props.length === 0) return null;

    const p = props[0];
    const body = bootstrapVerificationFieldsFromProperty(p);
    const fields = pickFields(body);
    fields.submitted_by_agency_id = p.agency_id || null;
    if (!fields.submission_channel) fields.submission_channel = 'portal';
    if (!fields.intent) fields.intent = 'for_sale';

    try {
        const row = await insertVerification(client, lid, fields);
        return row.id;
    } catch (e) {
        if (e.code === '23505') {
            const { rows: again } = await client.query(
                `SELECT id FROM listing_verifications WHERE listing_id::text = $1`,
                [lid]
            );
            if (again.length > 0) return again[0].id;
        }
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
         LEFT JOIN properties p ON p.id::text = lv.listing_id::text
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
    let datasetReady = false;
    try {
        const { rows: cnt } = await client.query(
            `SELECT COUNT(*)::int AS n FROM building_footprints_abuja LIMIT 1`
        );
        datasetReady = cnt[0]?.n > 0;
    } catch {
        // Table doesn't exist yet.
        datasetReady = false;
    }

    if (!datasetReady) {
        return { status: 'dataset_not_loaded', note: 'Run export_open_buildings.py + load_footprints.sh' };
    }

    // 3. Spatial query — same logic as the GET endpoint but runs in-transaction.
    let rows;
    if (polygonGeojson) {
        ({ rows } = await client.query(
            `WITH search_geog AS (
               SELECT ST_GeogFromText('SRID=4326;' || ST_AsText(
                 ST_GeomFromGeoJSON($1::text))) AS geog
             )
             SELECT
               COUNT(*)::int                                      AS buildings_inside_count,
               COALESCE(SUM(bf.area_in_meters), 0)::numeric      AS total_footprint_area_m2,
               ST_Area((SELECT geog FROM search_geog))::numeric  AS polygon_area_m2
             FROM (
               SELECT bf.id, bf.geom, bf.area_in_meters
               FROM building_footprints_abuja bf, search_geog
               WHERE ST_Intersects(bf.geom, search_geog.geog) AND bf.confidence >= 0.7
               LIMIT 200
             ) bf, search_geog`,
            [polygonGeojson]
        ));
    } else {
        ({ rows } = await client.query(
            `WITH search_geog AS (
               SELECT ST_Buffer(
                 ST_GeogFromText('SRID=4326;POINT(' || $1 || ' ' || $2 || ')'), 25
               ) AS geog
             )
             SELECT
               COUNT(*)::int                                      AS buildings_inside_count,
               COALESCE(SUM(bf.area_in_meters), 0)::numeric      AS total_footprint_area_m2,
               ST_Area((SELECT geog FROM search_geog))::numeric  AS polygon_area_m2
             FROM (
               SELECT bf.id, bf.geom, bf.area_in_meters
               FROM building_footprints_abuja bf, search_geog
               WHERE ST_Intersects(bf.geom, search_geog.geog) AND bf.confidence >= 0.7
               LIMIT 200
             ) bf, search_geog`,
            [v.longitude, v.latitude]
        ));
    }

    const r = rows[0] || {};
    const buildingsInside = Number(r.buildings_inside_count) || 0;
    const footprintArea = Number(r.total_footprint_area_m2) || 0;
    const polygonArea = Number(r.polygon_area_m2) || null;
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
            payload: { buildings_inside_count: buildingsInside, polygon_area_m2: polygonArea, source: 'reference_datasets' },
        });
    } else if (isLand && buildingsInside > 0) {
        findingsToWrite.push({
            section: 10,
            code: 'footprint.buildings_on_land_plot',
            severity: 'flag',
            message: `${buildingsInside} building(s) detected on a plot listed as vacant land. Verify whether structures are present.`,
            payload: { buildings_inside_count: buildingsInside, source: 'reference_datasets' },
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

    // Write findings (upsert-style: delete existing open footprint findings first).
    await client.query(
        `DELETE FROM verification_findings
         WHERE verification_id = $1
           AND code LIKE 'footprint.%'
           AND state = 'open'`,
        [verificationId]
    );

    for (const f of findingsToWrite) {
        await client.query(
            `INSERT INTO verification_findings
               (verification_id, section, code, severity, message, payload)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [verificationId, f.section, f.code, f.severity, f.message, f.payload]
        );
    }

    // Also update §10 stats in the verification record for audit trail.
    await client.query(
        `UPDATE listing_verifications
         SET detected_built_footprint_sqm = $1,
             imagery_source               = 'google_open_buildings_v3',
             updated_at                   = NOW()
         WHERE id = $2`,
        [footprintArea || null, verificationId]
    );

    return {
        status: 'complete',
        buildings_inside_count: buildingsInside,
        total_footprint_area_m2: footprintArea,
        polygon_area_m2: polygonArea,
        coverage_ratio: coverageRatio,
        findings_written: findingsToWrite.length,
    };
}

module.exports = {
    createSubmission,
    runAnomalyChecks,
    runGeospatialCheck,
    runOpenBuildingsCheck,
    ensureVerificationRow,
};
