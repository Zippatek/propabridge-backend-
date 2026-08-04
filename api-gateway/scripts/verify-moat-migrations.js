#!/usr/bin/env node
/**
 * Rehearsal harness for the verification data-moat migrations (059–062).
 *
 * Builds a minimal replica of the production tables these migrations touch,
 * seeds it with the exact shapes that caused the bugs — a listing whose pin lives
 * only in location_intel, a manually corrected pin, a qa_pass field job with no
 * evidence — then runs every migration TWICE and asserts the outcome.
 *
 * Running twice is the point: these go out as boot-time safeguards on a live
 * database, so "idempotent" has to be demonstrated, not asserted.
 *
 * PostGIS is not required; the spatial columns are stubbed, because 059–062 do
 * not touch geometry. Usage:
 *
 *   DATABASE_URL=postgres://localhost/pb_moat_test node scripts/verify-moat-migrations.js
 */

const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const MIGRATIONS = [
    '059_pin_provenance.sql',
    '060_field_job_qa_gate.sql',
    '061_verification_outcomes.sql',
    '062_appointment_no_show.sql',
];

let failures = 0;
function check(name, ok, detail) {
    if (!ok) failures += 1;
    const line = `${ok ? 'PASS  ' : 'FAIL  '}${name}`;
    console.log(detail !== undefined ? `${line}  -> ${JSON.stringify(detail)}` : line);
}

const SCHEMA = `
DROP TABLE IF EXISTS verification_outcomes, verification_findings, listing_verifications,
                     verification_os_certificates, field_jobs, appointments, properties CASCADE;

CREATE TABLE properties (
    id              SERIAL PRIMARY KEY,
    property_id     VARCHAR UNIQUE,
    status          VARCHAR,
    price           VARCHAR,
    property_type   VARCHAR,
    verification_status VARCHAR DEFAULT 'draft',
    latitude        NUMERIC,
    longitude       NUMERIC,
    polygon_geojson TEXT,
    location_intel  JSONB,
    deleted_at      TIMESTAMP,
    created_at      TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMP
);

CREATE TABLE listing_verifications (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    listing_id              VARCHAR,
    trust_score             INTEGER CHECK (trust_score IS NULL OR (trust_score BETWEEN 0 AND 100)),
    trust_score_band        VARCHAR CHECK (trust_score_band IS NULL OR trust_score_band IN ('high','medium','low','provisional')),
    trust_score_breakdown   JSONB,
    trust_score_computed_at TIMESTAMP,
    detected_built_footprint_sqm NUMERIC,
    imagery_source          VARCHAR,
    model_confidence        NUMERIC,
    title_file_no           VARCHAR,
    title_type              VARCHAR,
    asking_price_ngn        NUMERIC,
    updated_at              TIMESTAMP DEFAULT NOW()
);

CREATE TABLE verification_findings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    verification_id UUID REFERENCES listing_verifications(id) ON DELETE CASCADE,
    section         INTEGER,
    code            VARCHAR,
    severity        VARCHAR CHECK (severity IN ('info','flag','block')),
    state           VARCHAR CHECK (state IN ('open','acknowledged','resolved','waived')),
    payload         JSONB
);

CREATE TABLE field_jobs (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    listing_id   TEXT NOT NULL,
    tier         VARCHAR NOT NULL CHECK (tier IN ('L3','L4')),
    kind         VARCHAR NOT NULL CHECK (kind IN ('looker','survey_legal')),
    status       VARCHAR NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued','assigned','in_progress','submitted','qa_pass','qa_fail','cancelled')),
    evidence     JSONB NOT NULL DEFAULT '[]'::jsonb,
    checklist    JSONB NOT NULL DEFAULT '{}'::jsonb,
    completed_at TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE verification_os_certificates (
    id              VARCHAR PRIMARY KEY,
    listing_id      TEXT NOT NULL,
    tier            VARCHAR NOT NULL,
    badge           VARCHAR NOT NULL,
    trust_score     NUMERIC,
    coverage        JSONB,
    decision_source VARCHAR NOT NULL,
    content_hash    VARCHAR NOT NULL,
    issued_at       TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE appointments (
    id           VARCHAR PRIMARY KEY,
    lead_name    VARCHAR NOT NULL,
    lead_phone   VARCHAR NOT NULL,
    property_id  VARCHAR,
    listing_id   VARCHAR(255),
    scheduled_at TIMESTAMPTZ,
    status       VARCHAR DEFAULT 'confirmed'
                     CHECK (status IN ('pending','confirmed','completed','cancelled')),
    created_at   TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ
);
`;

// The four production shapes that matter.
const SEED = `
-- 1. The 58-listing case: a good geocoded pin trapped in JSONB, columns NULL.
INSERT INTO properties (property_id, status, verification_status, location_intel)
VALUES ('PB-TRAPPED-PIN', 'active', 'verified',
        '{"pin": {"lat": 9.0578, "lng": 7.4951}, "updated_at": "2026-07-01T10:00:00Z"}'::jsonb);

-- 2. A manually corrected pin. The backfill must not touch it.
INSERT INTO properties (property_id, status, verification_status, latitude, longitude, location_intel)
VALUES ('PB-MANUAL-PIN', 'active', 'verified', 9.1111, 7.2222,
        '{"pin": {"lat": 8.0000, "lng": 6.0000}}'::jsonb);

-- 3. A junk pin outside Nigeria — must be refused, not stored.
INSERT INTO properties (property_id, status, verification_status, location_intel)
VALUES ('PB-BAD-PIN', 'active', 'verified',
        '{"pin": {"lat": 51.5074, "lng": -0.1278}}'::jsonb);

-- 4. Null island.
INSERT INTO properties (property_id, status, verification_status, location_intel)
VALUES ('PB-NULL-ISLAND', 'active', 'verified',
        '{"pin": {"lat": 0, "lng": 0}}'::jsonb);

-- 5. A deleted listing — out of scope for coverage and backfill.
INSERT INTO properties (property_id, status, verification_status, location_intel, deleted_at)
VALUES ('PB-DELETED', 'archived', 'verified',
        '{"pin": {"lat": 9.05, "lng": 7.49}}'::jsonb, NOW());

INSERT INTO listing_verifications (listing_id, trust_score, trust_score_band)
VALUES ('PB-TRAPPED-PIN', 75, 'provisional'),
       ('PB-MANUAL-PIN', 75, 'provisional');

-- Field jobs: the three evidence-free qa_pass rows plus one honest one.
INSERT INTO field_jobs (listing_id, tier, kind, status, evidence, checklist, completed_at)
VALUES
  ('PB-TRAPPED-PIN', 'L3', 'looker', 'qa_pass', '[]'::jsonb,
   '{"gate": false, "street": false, "amenities": false, "exterior": false, "gps_captured": false}'::jsonb, NOW()),
  ('PB-MANUAL-PIN', 'L4', 'survey_legal', 'qa_pass', '[]'::jsonb, '{}'::jsonb, NOW()),
  ('PB-BAD-PIN', 'L4', 'survey_legal', 'qa_pass',
   '[{"kind":"gate","url":"capture://placeholder"}]'::jsonb,
   '{"boundary_photos": true, "title_docs_sighted": false}'::jsonb, NOW()),
  ('PB-NULL-ISLAND', 'L3', 'looker', 'qa_pass',
   '[{"kind":"gate","url":"https://storage.googleapis.com/x/gate.jpg"}]'::jsonb,
   '{"gate": true, "street": true, "amenities": true, "exterior": true, "gps_captured": true}'::jsonb, NOW());

INSERT INTO verification_os_certificates (id, listing_id, tier, badge, decision_source, content_hash)
VALUES ('cert_1', 'PB-TRAPPED-PIN', 'L3', 'Field-verified by Propabridge', 'field', 'abc');

INSERT INTO appointments (id, lead_name, lead_phone, listing_id, status, scheduled_at)
VALUES ('appt_1', 'Buyer A', '+2348000000001', 'PB-MANUAL-PIN', 'completed', NOW() - INTERVAL '2 days');
`;

async function main() {
    const conn = process.env.DATABASE_URL || 'postgres://localhost/pb_moat_test';
    const client = new Client({ connectionString: conn });
    await client.connect();
    console.log(`Rehearsing migrations against ${conn}\n`);

    await client.query(SCHEMA);
    await client.query(SEED);

    const dir = path.join(__dirname, '..', 'src', 'db', 'migrations');
    for (let pass = 1; pass <= 2; pass += 1) {
        for (const file of MIGRATIONS) {
            const sql = fs.readFileSync(path.join(dir, file), 'utf8');
            try {
                await client.query(sql);
                if (pass === 2) check(`${file} is idempotent (2nd run clean)`, true);
            } catch (e) {
                check(`${file} pass ${pass}`, false, e.message);
            }
        }
    }

    // ── Item 1: pin backfill ─────────────────────────────────────────────────
    const trapped = (await client.query(
        `SELECT latitude, longitude, pin_source FROM properties WHERE property_id = 'PB-TRAPPED-PIN'`
    )).rows[0];
    check('trapped pin backfilled into lat/lng columns',
        Number(trapped.latitude) === 9.0578 && Number(trapped.longitude) === 7.4951, trapped);
    check("backfilled pin is stamped 'geocode', never something stronger",
        trapped.pin_source === 'geocode', trapped.pin_source);

    const manual = (await client.query(
        `SELECT latitude, longitude, pin_source FROM properties WHERE property_id = 'PB-MANUAL-PIN'`
    )).rows[0];
    check('existing coordinate NOT overwritten by the weaker JSONB pin',
        Number(manual.latitude) === 9.1111 && Number(manual.longitude) === 7.2222, manual);
    check("pre-existing coordinate marked 'unknown' provenance, value preserved",
        manual.pin_source === 'unknown', manual.pin_source);

    const bad = (await client.query(
        `SELECT latitude, longitude, pin_source FROM properties WHERE property_id = 'PB-BAD-PIN'`
    )).rows[0];
    check('pin outside Nigeria refused', bad.latitude === null && bad.pin_source === null, bad);

    const nullIsland = (await client.query(
        `SELECT latitude FROM properties WHERE property_id = 'PB-NULL-ISLAND'`
    )).rows[0];
    check('null island refused', nullIsland.latitude === null, nullIsland);

    const deleted = (await client.query(
        `SELECT latitude FROM properties WHERE property_id = 'PB-DELETED'`
    )).rows[0];
    check('deleted listing untouched', deleted.latitude === null, deleted);

    const pinCheck = (await client.query(
        `SELECT conname FROM pg_constraint WHERE conname = 'properties_pin_source_check'`
    )).rowCount;
    check('pin_source CHECK constraint present', pinCheck === 1);

    let rejected = false;
    try {
        await client.query(`UPDATE properties SET pin_source = 'vibes' WHERE property_id = 'PB-TRAPPED-PIN'`);
    } catch {
        rejected = true;
    }
    check('CHECK constraint rejects an undeclared pin_source', rejected);

    // ── Item 3: qa_pass evidence gate ────────────────────────────────────────
    const gate = (await client.query(
        `SELECT listing_id, qa_evidence_ok, qa_gate_reason FROM field_jobs ORDER BY listing_id`
    )).rows;
    const byListing = Object.fromEntries(gate.map((g) => [g.listing_id, g]));
    check('evidence-free qa_pass loses the public badge',
        byListing['PB-TRAPPED-PIN'].qa_evidence_ok === false);
    check('empty-checklist qa_pass loses the public badge',
        byListing['PB-MANUAL-PIN'].qa_evidence_ok === false);
    check('placeholder-URL qa_pass loses the public badge',
        byListing['PB-BAD-PIN'].qa_evidence_ok === false);
    check('genuine qa_pass keeps the badge',
        byListing['PB-NULL-ISLAND'].qa_evidence_ok === true);
    check('withheld rows carry a human-readable reason',
        typeof byListing['PB-TRAPPED-PIN'].qa_gate_reason === 'string' &&
        byListing['PB-TRAPPED-PIN'].qa_gate_reason.length > 20);
    const stillPass = (await client.query(
        `SELECT COUNT(*)::int AS n FROM field_jobs WHERE status = 'qa_pass'`
    )).rows[0].n;
    check('non-destructive: all 4 qa_pass rows still exist with status intact', stillPass === 4, stillPass);

    // ── Item 6: outcome table ────────────────────────────────────────────────
    const cols = (await client.query(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'verification_outcomes'`
    )).rows.map((r) => r.column_name);
    for (const c of ['listing_id', 'label', 'source', 'source_ref', 'observed_at', 'snapshot', 'confidence']) {
        check(`verification_outcomes.${c} exists`, cols.includes(c));
    }
    await client.query(
        `INSERT INTO verification_outcomes (listing_id, label, source, source_ref, snapshot)
         VALUES ('PB-NULL-ISLAND', 'inspection_attended', 'looker', 'job-1', '{"trust_score": 75}'::jsonb)`
    );
    const dupe = await client.query(
        `INSERT INTO verification_outcomes (listing_id, label, source, source_ref, snapshot)
         VALUES ('PB-NULL-ISLAND', 'inspection_attended', 'looker', 'job-1', '{"trust_score": 75}'::jsonb)
         ON CONFLICT DO NOTHING RETURNING id`
    );
    check('outcome dedupe index makes re-labelling a no-op', dupe.rowCount === 0);
    let badLabel = false;
    try {
        await client.query(
            `INSERT INTO verification_outcomes (listing_id, label, source) VALUES ('x', 'made_up_label', 'looker')`
        );
    } catch {
        badLabel = true;
    }
    check('label CHECK rejects an invented label', badLabel);

    // ── Item 6b: appointments no_show ────────────────────────────────────────
    let noShowOk = true;
    try {
        await client.query(`UPDATE appointments SET status = 'no_show' WHERE id = 'appt_1'`);
    } catch (e) {
        noShowOk = false;
        check('appointments accepts no_show', false, e.message);
    }
    if (noShowOk) check('appointments accepts no_show after 062', true);
    let badStatus = false;
    try {
        await client.query(`UPDATE appointments SET status = 'teleported' WHERE id = 'appt_1'`);
    } catch {
        badStatus = true;
    }
    check('appointments still rejects an unknown status', badStatus);
    await client.query(`UPDATE appointments SET status = 'completed' WHERE id = 'appt_1'`);

    // ── Coverage KPI query ───────────────────────────────────────────────────
    const coverage = (await client.query(`
        WITH live AS (
            SELECT p.id, p.property_id, p.latitude, p.longitude, p.pin_source, p.location_intel
              FROM properties p
             WHERE p.deleted_at IS NULL AND p.verification_status = 'verified'
        )
        SELECT
          (SELECT COUNT(*)::int FROM live) AS live_listings,
          (SELECT COUNT(*)::int FROM live WHERE latitude IS NOT NULL AND longitude IS NOT NULL) AS with_coordinates,
          (SELECT COUNT(*)::int FROM live WHERE location_intel -> 'pin' ->> 'lat' IS NOT NULL) AS with_location_intel_pin,
          (SELECT COUNT(*)::int FROM live WHERE (latitude IS NULL OR longitude IS NULL)
             AND location_intel -> 'pin' ->> 'lat' IS NOT NULL) AS pin_not_yet_backfilled,
          (SELECT COUNT(*)::int FROM live WHERE latitude BETWEEN 4 AND 14 AND longitude BETWEEN 2.5 AND 15) AS with_usable_coordinates,
          (SELECT COUNT(*)::int FROM live WHERE pin_source IN ('capture_gps','field_gps','manual','ops_verified')) AS with_observed_pin,
          (SELECT COUNT(*)::int FROM live l WHERE EXISTS (
              SELECT 1 FROM verification_os_certificates c
               WHERE c.listing_id = l.property_id OR c.listing_id = l.id::text)) AS with_vos_tier,
          (SELECT COUNT(*)::int FROM live l WHERE EXISTS (
              SELECT 1 FROM listing_verifications lv
               WHERE (lv.listing_id = l.property_id OR lv.listing_id = l.id::text)
                 AND lv.trust_score IS NOT NULL)) AS with_trust_score,
          (SELECT COUNT(*)::int FROM live l WHERE EXISTS (
              SELECT 1 FROM listing_verifications lv
               WHERE (lv.listing_id = l.property_id OR lv.listing_id = l.id::text)
                 AND lv.trust_score_band IS NOT NULL AND lv.trust_score_band <> 'provisional')) AS with_non_provisional_band
    `)).rows[0];
    console.log('\ncoverage query result:', JSON.stringify(coverage, null, 2));
    check('coverage counts the 4 live listings', coverage.live_listings === 4, coverage.live_listings);
    check('coverage sees 2 usable coordinates after backfill', coverage.with_usable_coordinates === 2, coverage.with_usable_coordinates);
    check('coverage reports the 2 unbackfillable junk pins', coverage.pin_not_yet_backfilled === 2, coverage.pin_not_yet_backfilled);
    check('coverage query returns a VOS tier count', coverage.with_vos_tier === 1, coverage.with_vos_tier);

    await client.end();
    console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
    process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('harness error:', e);
    process.exit(1);
});
