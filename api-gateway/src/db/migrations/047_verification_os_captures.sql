-- Durable authenticated capture sessions + Verification OS certificates
-- Parallel to field_jobs (046) for Cloud Run survival.

CREATE TABLE IF NOT EXISTS authenticated_captures (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    token           VARCHAR NOT NULL UNIQUE,
    listing_id      TEXT NOT NULL,
    status          VARCHAR NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'in_progress', 'complete', 'expired')),
    required_shots  JSONB NOT NULL DEFAULT '[]'::jsonb,
    shots           JSONB NOT NULL DEFAULT '[]'::jsonb,
    geofence        JSONB,
    completed_at    TIMESTAMPTZ,
    created_by      VARCHAR,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_captures_listing_id ON authenticated_captures (listing_id);
CREATE INDEX IF NOT EXISTS idx_auth_captures_status ON authenticated_captures (status);
CREATE INDEX IF NOT EXISTS idx_auth_captures_token ON authenticated_captures (token);

CREATE TABLE IF NOT EXISTS verification_os_certificates (
    id               VARCHAR PRIMARY KEY,
    listing_id       TEXT NOT NULL,
    tier             VARCHAR NOT NULL,
    badge            VARCHAR NOT NULL,
    trust_score      NUMERIC,
    coverage         JSONB NOT NULL DEFAULT '{}'::jsonb,
    findings_summary JSONB NOT NULL DEFAULT '[]'::jsonb,
    evidence_hashes  JSONB NOT NULL DEFAULT '[]'::jsonb,
    issued_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    issuer           VARCHAR NOT NULL DEFAULT 'Propabridge Verification OS',
    decision_source  VARCHAR NOT NULL,
    content_hash     VARCHAR NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_vos_certs_listing_id ON verification_os_certificates (listing_id);
CREATE INDEX IF NOT EXISTS idx_vos_certs_issued_at ON verification_os_certificates (issued_at DESC);
