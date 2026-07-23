-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 002 — Verification pipeline (the 10 sections)
-- ─────────────────────────────────────────────────────────────────────────────
-- The Propabridge moat. Every listing must pass these sections before its
-- Verified badge is issued and the AI concierge is allowed to surface it.
--
-- Design rules (do not relax):
--   • One row in listing_verifications per listing. The 10 sections are
--     logical groupings of fields, not separate tables. Splitting them
--     would force every read to JOIN ten ways for nothing.
--   • Real types only. Polygons are GEOGRAPHY, dates are DATE, money is
--     NUMERIC, enums use CHECK constraints. No VARCHAR-for-everything.
--   • Defaults reflect the right answer (commission 5%, attribution 12mo).
--   • The status field on listings is the single gate the concierge respects.
--     There is no second knob.
-- Idempotent. Tolerates re-runs.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE EXTENSION IF NOT EXISTS postgis;

-- ── 1. Listing verification status ───────────────────────────────────────────
-- Replaces the legacy boolean `verified` column. Anything not 'verified'
-- is invisible to the concierge.

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='listings') THEN
        EXECUTE $sql$
            ALTER TABLE listings ADD COLUMN IF NOT EXISTS verification_status VARCHAR NOT NULL DEFAULT 'verified'
                CHECK (verification_status IN ('draft','submitted','in_review','verified','rejected','needs_info'))
        $sql$;
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_listings_verification_status ON listings (verification_status)';

        -- Backfill from legacy bool, then we leave the bool alone for now (drop in a later migration).
        EXECUTE $sql$
            UPDATE listings SET verification_status = CASE WHEN verified IS TRUE THEN 'verified' ELSE 'draft' END
            WHERE verification_status = 'verified'
        $sql$;
    END IF;
END $$;


-- ── 2. MoU records (referenced by §4 + §7) ───────────────────────────────────
-- Standardised commercial agreement between Propabridge and a developer/agency.
-- Listing → MoU is many-to-one (one MoU covers all of a developer's listings
-- for the agreed window).

CREATE TABLE IF NOT EXISTS mou_records (
    id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agency_id                   UUID NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
    counterparty_legal_name     VARCHAR NOT NULL,
    counterparty_cac_rc_number  VARCHAR,
    commission_pct              NUMERIC NOT NULL DEFAULT 5.0
                                    CHECK (commission_pct >= 0 AND commission_pct <= 100),
    attribution_window_months   INTEGER NOT NULL DEFAULT 12
                                    CHECK (attribution_window_months > 0),
    payout_proportional         BOOLEAN NOT NULL DEFAULT TRUE,  -- instalment-proportional
    indemnity_clause            BOOLEAN NOT NULL DEFAULT TRUE,  -- developer indemnifies fraudulent listings
    effective_date              DATE NOT NULL,
    expiry_date                 DATE,
    status                      VARCHAR NOT NULL DEFAULT 'draft'
                                    CHECK (status IN ('draft','in_negotiation','signed','expired','terminated')),
    document_url                VARCHAR,            -- signed PDF
    counter_signed_at           TIMESTAMP,
    notes                       TEXT,
    created_at                  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                  TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_mou_records_agency ON mou_records (agency_id);
CREATE INDEX IF NOT EXISTS idx_mou_records_status ON mou_records (status);


-- ── 3. Listing verification record (the 10 sections) ─────────────────────────
-- One row per listing. Sections are grouped by comment block so the schema
-- reads like the spec.

CREATE TABLE IF NOT EXISTS listing_verifications (
    id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    listing_id                  UUID UNIQUE,        -- FK added below if listings exists
    submitted_by_agency_id      UUID REFERENCES agencies(id) ON DELETE SET NULL,
    submitted_by_user_id        UUID,
    submission_channel          VARCHAR NOT NULL DEFAULT 'portal'
                                    CHECK (submission_channel IN ('portal','whatsapp','email','manual_entry')),
    intent                      VARCHAR NOT NULL
                                    CHECK (intent IN ('for_sale','for_rent','off_plan')),

    -- §2 Location & title --------------------------------------------------
    address_line                VARCHAR NOT NULL,
    city                        VARCHAR NOT NULL,
    lga_or_area_council         VARCHAR,
    cadastral_zone              VARCHAR,            -- e.g. 'B10'
    plot_number                 VARCHAR,            -- e.g. 'Plot 585'
    plot_polygon                GEOGRAPHY(POLYGON, 4326),
    centroid                    GEOGRAPHY(POINT, 4326),
    title_type                  VARCHAR
                                    CHECK (title_type IN ('c_of_o','r_of_o','governors_consent','deed_of_assignment','customary','allocation_letter')),
    title_file_no               VARCHAR,
    title_holder_name           VARCHAR,
    title_issued_date           DATE,
    title_issuing_authority     VARCHAR,
    title_chain                 JSONB DEFAULT '[]'::jsonb,    -- [{from,to,instrument,date,evidence_doc_id}]
    agis_lookup_status          VARCHAR DEFAULT 'pending'
                                    CHECK (agis_lookup_status IN ('match','mismatch','not_found','pending')),

    -- §3 Physical specs ----------------------------------------------------
    property_type               VARCHAR
                                    CHECK (property_type IN ('terrace','semi_detached','detached','flat','plot','mixed_use','commercial')),
    bedrooms                    INTEGER,
    bathrooms                   INTEGER,
    toilets                     INTEGER,
    declared_plot_size_sqm      NUMERIC,
    built_up_area_sqm           NUMERIC,
    floors                      INTEGER,
    parking_spaces              INTEGER,
    bq_units                    INTEGER,
    construction_status         VARCHAR
                                    CHECK (construction_status IN ('bare_land','excavation','foundation','walling','roofing','finishing','completed')),
    expected_completion_date    DATE,
    condition                   VARCHAR
                                    CHECK (condition IN ('new','renovated','existing')),

    -- §4 Pricing & commercial terms ---------------------------------------
    asking_price_ngn            NUMERIC,
    currency                    VARCHAR NOT NULL DEFAULT 'NGN'
                                    CHECK (currency IN ('NGN','USD')),
    payment_plan                VARCHAR
                                    CHECK (payment_plan IN ('outright','installment','mortgage','off_plan_milestones')),
    installment_terms           JSONB,
    service_charge_ngn_per_year NUMERIC,
    propabridge_commission_pct  NUMERIC NOT NULL DEFAULT 5.0,
    attribution_window_months   INTEGER NOT NULL DEFAULT 12,
    mou_id                      UUID REFERENCES mou_records(id) ON DELETE SET NULL,

    -- §5 Utilities ---------------------------------------------------------
    power_supply                VARCHAR
                                    CHECK (power_supply IN ('grid','grid_inverter','solar','generator_only','none')),
    water_supply                VARCHAR
                                    CHECK (water_supply IN ('mains','borehole','none')),
    sewage                      VARCHAR
                                    CHECK (sewage IN ('mains','septic','soakaway')),
    internet_ready              BOOLEAN,
    road_access                 VARCHAR
                                    CHECK (road_access IN ('tarred','graded','untarred','seasonal')),

    -- §6 Estate / amenities -----------------------------------------------
    is_estate_unit              BOOLEAN DEFAULT FALSE,
    estate_name                 VARCHAR,
    estate_developer_id         UUID REFERENCES agencies(id) ON DELETE SET NULL,
    estate_amenities            TEXT[] DEFAULT ARRAY[]::TEXT[],
    service_charge_governance   VARCHAR
                                    CHECK (service_charge_governance IN ('developer_managed','residents_assoc','none')),

    -- §7 Developer / agent verification -----------------------------------
    selling_entity_type         VARCHAR
                                    CHECK (selling_entity_type IN ('developer','agent','owner_direct','cooperative','subsidiary')),
    selling_entity_legal_name   VARCHAR,
    cac_rc_number               VARCHAR,
    cac_status_check            VARCHAR DEFAULT 'pending'
                                    CHECK (cac_status_check IN ('active','inactive','not_found','pending')),
    directors                   JSONB DEFAULT '[]'::jsonb,
    litigation_search_status    VARCHAR DEFAULT 'not_run'
                                    CHECK (litigation_search_status IN ('clean','pending_cases','not_run')),

    -- §8 Site inspection ---------------------------------------------------
    inspector_id                UUID,
    inspection_date             DATE,
    inspector_gps               GEOGRAPHY(POINT, 4326),
    inspector_gps_accuracy_m    NUMERIC,
    boundary_observed           BOOLEAN,
    neighbours_corroborate      BOOLEAN,
    signage_matches_developer   BOOLEAN,
    physical_construction_status VARCHAR
                                    CHECK (physical_construction_status IN ('bare_land','excavation','foundation','walling','roofing','finishing','completed')),
    site_red_flags              TEXT[] DEFAULT ARRAY[]::TEXT[],
    inspector_summary           TEXT,

    -- §9 Legal & encumbrance ----------------------------------------------
    agis_search_run_at          TIMESTAMP,
    agis_result                 VARCHAR DEFAULT 'pending'
                                    CHECK (agis_result IN ('clean','dual_allocation','under_government_acquisition','revoked','not_found','pending')),
    court_litigation_run_at     TIMESTAMP,
    litigation_result           VARCHAR DEFAULT 'pending'
                                    CHECK (litigation_result IN ('clean','cases_pending','judgment_against','pending')),
    mortgage_or_lien_status     VARCHAR DEFAULT 'pending'
                                    CHECK (mortgage_or_lien_status IN ('none','disclosed','undisclosed_found','pending')),
    family_consent_status       VARCHAR DEFAULT 'n_a'
                                    CHECK (family_consent_status IN ('n_a','obtained','disputed','pending')),

    -- §10 Geospatial cross-check (output of U-Net + Sentinel-2) -----------
    imagery_source              VARCHAR
                                    CHECK (imagery_source IN (
                                        'sentinel_2','planet','airbus','manual_drone',
                                        'google_open_buildings_v3','google_maps_static'
                                    )),
    imagery_date                DATE,
    imagery_cloud_cover_pct     NUMERIC,
    detected_built_footprint_sqm NUMERIC,
    footprint_delta_pct         NUMERIC,            -- (detected − declared) / declared × 100
    iou_with_declared_polygon   NUMERIC,
    roof_present                BOOLEAN,
    roof_completed_class        VARCHAR
                                    CHECK (roof_completed_class IN ('none','partial','complete')),
    geospatial_anomalies        TEXT[] DEFAULT ARRAY[]::TEXT[],
    model_confidence            NUMERIC,
    geospatial_human_overrode   BOOLEAN DEFAULT FALSE,
    geospatial_override_note    TEXT,

    -- Sign-off ------------------------------------------------------------
    verified_by_user_id         UUID,
    verified_at                 TIMESTAMP,
    rejection_reason            TEXT,

    created_at                  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at                  TIMESTAMP
);

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='listings') THEN
        EXECUTE 'ALTER TABLE listing_verifications ADD CONSTRAINT listing_verifications_listing_id_fkey
                 FOREIGN KEY (listing_id) REFERENCES listings(id) ON DELETE CASCADE';
    END IF;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_lv_listing_id  ON listing_verifications (listing_id);
CREATE INDEX IF NOT EXISTS idx_lv_agency_id   ON listing_verifications (submitted_by_agency_id);
CREATE INDEX IF NOT EXISTS idx_lv_centroid    ON listing_verifications USING GIST (centroid);
CREATE INDEX IF NOT EXISTS idx_lv_polygon     ON listing_verifications USING GIST (plot_polygon);


-- ── 4. Verification findings (anomalies + flags) ─────────────────────────────
-- Every automated check that fires writes one row. Reviewer state lives here
-- so the queue UI can render the inbox of unresolved blocks per listing.

CREATE TABLE IF NOT EXISTS verification_findings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    verification_id UUID NOT NULL REFERENCES listing_verifications(id) ON DELETE CASCADE,
    section         INTEGER NOT NULL CHECK (section BETWEEN 1 AND 10),
    code            VARCHAR NOT NULL,           -- e.g. 'price_per_sqm_outlier','title_holder_mismatch','footprint_delta'
    severity        VARCHAR NOT NULL CHECK (severity IN ('info','flag','block')),
    message         TEXT NOT NULL,
    payload         JSONB,                      -- the numbers behind the finding
    state           VARCHAR NOT NULL DEFAULT 'open'
                        CHECK (state IN ('open','acknowledged','resolved','waived')),
    resolved_by     UUID,
    resolved_at     TIMESTAMP,
    resolution_note TEXT,
    created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_findings_verification ON verification_findings (verification_id);
CREATE INDEX IF NOT EXISTS idx_findings_open         ON verification_findings (verification_id) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS idx_findings_severity     ON verification_findings (severity);


-- ── 5. Verification documents (evidence attachments) ─────────────────────────
-- C of O scans, deed of assignment, inspector photos, court search reports,
-- imagery exports. One row per file. Section + field tell the UI where to
-- render it.

CREATE TABLE IF NOT EXISTS verification_documents (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    verification_id UUID NOT NULL REFERENCES listing_verifications(id) ON DELETE CASCADE,
    section         INTEGER NOT NULL CHECK (section BETWEEN 1 AND 10),
    field           VARCHAR,                    -- which field this evidences
    kind            VARCHAR NOT NULL,           -- 'c_of_o','deed','inspector_photo','court_search','satellite_export','other'
    url             VARCHAR NOT NULL,
    sha256          VARCHAR,
    uploaded_by     UUID,
    captured_at     TIMESTAMP,                  -- e.g. photo EXIF timestamp
    captured_lat    NUMERIC,
    captured_lng    NUMERIC,
    note            TEXT,
    created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_vdocs_verification ON verification_documents (verification_id);
CREATE INDEX IF NOT EXISTS idx_vdocs_kind         ON verification_documents (kind);
