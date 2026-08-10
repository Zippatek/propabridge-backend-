-- Field Jobs: durable Looker (L3) / Survey (L4) work orders + vendor roster

CREATE TABLE IF NOT EXISTS field_vendors (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name        VARCHAR NOT NULL,
    phone       VARCHAR NOT NULL,
    role        VARCHAR NOT NULL CHECK (role IN ('looker', 'surveyor')),
    active      BOOLEAN NOT NULL DEFAULT true,
    notes       TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_field_vendors_active ON field_vendors (active) WHERE active = true;
CREATE INDEX IF NOT EXISTS idx_field_vendors_role ON field_vendors (role);

CREATE TABLE IF NOT EXISTS field_jobs (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    listing_id           TEXT NOT NULL,
    property_id          VARCHAR,
    title_snapshot       TEXT,
    address_snapshot     TEXT,
    tier                 VARCHAR NOT NULL CHECK (tier IN ('L3', 'L4')),
    kind                 VARCHAR NOT NULL CHECK (kind IN ('looker', 'survey_legal')),
    status               VARCHAR NOT NULL DEFAULT 'queued'
                             CHECK (status IN (
                                 'queued', 'assigned', 'in_progress', 'submitted',
                                 'qa_pass', 'qa_fail', 'cancelled'
                             )),
    vendor_id            UUID REFERENCES field_vendors(id) ON DELETE SET NULL,
    vendor_name          VARCHAR,
    vendor_phone         VARCHAR,
    notes                TEXT,
    evidence             JSONB NOT NULL DEFAULT '[]'::jsonb,
    checklist            JSONB NOT NULL DEFAULT '{}'::jsonb,
    evidence_token       VARCHAR NOT NULL UNIQUE,
    assigned_at          TIMESTAMPTZ,
    submitted_at         TIMESTAMPTZ,
    completed_at         TIMESTAMPTZ,
    whatsapp_sent_at     TIMESTAMPTZ,
    whatsapp_message_id  VARCHAR,
    whatsapp_error       TEXT,
    created_by           VARCHAR,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_field_jobs_listing_id ON field_jobs (listing_id);
CREATE INDEX IF NOT EXISTS idx_field_jobs_status ON field_jobs (status);
CREATE INDEX IF NOT EXISTS idx_field_jobs_created_at ON field_jobs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_field_jobs_evidence_token ON field_jobs (evidence_token);

-- Demo vendors are seeded only by auto-migrate.js when NODE_ENV !== production.
-- Do not INSERT demo vendors here — production must use Add Vendor UI.
