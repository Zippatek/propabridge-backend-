-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 001 — Agency affiliate portal
-- ─────────────────────────────────────────────────────────────────────────────
-- Idempotent. Tolerates missing parent tables (some prod DBs were initialised
-- by sibling services and don't have all api-gateway tables yet — this
-- migration just no-ops the FK additions for those).
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS agencies (
    id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name                     VARCHAR NOT NULL,
    email                    VARCHAR UNIQUE NOT NULL,
    password_hash            VARCHAR NOT NULL,
    phone                    VARCHAR,
    address                  VARCHAR,
    logo_url                 VARCHAR,
    commission_rate          NUMERIC NOT NULL DEFAULT 0.05 CHECK (commission_rate >= 0 AND commission_rate <= 1),
    payout_account_name      VARCHAR,
    payout_account_number    VARCHAR,
    payout_bank              VARCHAR,
    status                   VARCHAR NOT NULL DEFAULT 'active'
                                CHECK (status IN ('active', 'paused', 'suspended')),
    onboarded_by             VARCHAR,
    notes                    TEXT,
    created_at               TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at               TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_agencies_email  ON agencies (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_agencies_status ON agencies (status);

CREATE TABLE IF NOT EXISTS agency_sessions (
    token_hash    VARCHAR PRIMARY KEY,
    agency_id     UUID NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
    user_agent    VARCHAR,
    created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_used_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at    TIMESTAMP NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agency_sessions_agency_id  ON agency_sessions (agency_id);
CREATE INDEX IF NOT EXISTS idx_agency_sessions_expires_at ON agency_sessions (expires_at);

-- Add scoping FKs only if the parent table is present in this DB.
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='listings') THEN
        EXECUTE 'ALTER TABLE listings ADD COLUMN IF NOT EXISTS agency_id UUID REFERENCES agencies(id) ON DELETE SET NULL';
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_listings_agency_id ON listings (agency_id)';
    END IF;
END $$;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='leads') THEN
        EXECUTE 'ALTER TABLE leads ADD COLUMN IF NOT EXISTS agency_id UUID REFERENCES agencies(id) ON DELETE SET NULL';
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_leads_agency_id ON leads (agency_id)';
    END IF;
END $$;

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='appointments') THEN
        EXECUTE 'ALTER TABLE appointments ADD COLUMN IF NOT EXISTS agency_id UUID REFERENCES agencies(id) ON DELETE SET NULL';
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_appointments_agency_id ON appointments (agency_id)';
    END IF;
END $$;

-- Commission ledger — agency_id FK is fine (we just created agencies).
-- lead_id FK only if leads table exists.
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='leads') THEN
        EXECUTE $sql$
            CREATE TABLE IF NOT EXISTS commissions (
                id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                agency_id           UUID NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
                lead_id             VARCHAR REFERENCES leads(id) ON DELETE SET NULL,
                property_id         VARCHAR,
                property_title      VARCHAR,
                buyer_name          VARCHAR,
                sale_price_ngn      NUMERIC NOT NULL,
                commission_rate     NUMERIC NOT NULL,
                commission_ngn      NUMERIC NOT NULL,
                status              VARCHAR NOT NULL DEFAULT 'pending'
                                        CHECK (status IN ('pending', 'in_escrow', 'paid', 'cancelled')),
                closing_date        TIMESTAMP,
                paid_at             TIMESTAMP,
                payout_reference    VARCHAR,
                notes               TEXT,
                created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at          TIMESTAMP
            )
        $sql$;
    ELSE
        EXECUTE $sql$
            CREATE TABLE IF NOT EXISTS commissions (
                id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                agency_id           UUID NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
                lead_id             VARCHAR,
                property_id         VARCHAR,
                property_title      VARCHAR,
                buyer_name          VARCHAR,
                sale_price_ngn      NUMERIC NOT NULL,
                commission_rate     NUMERIC NOT NULL,
                commission_ngn      NUMERIC NOT NULL,
                status              VARCHAR NOT NULL DEFAULT 'pending'
                                        CHECK (status IN ('pending', 'in_escrow', 'paid', 'cancelled')),
                closing_date        TIMESTAMP,
                paid_at             TIMESTAMP,
                payout_reference    VARCHAR,
                notes               TEXT,
                created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at          TIMESTAMP
            )
        $sql$;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_commissions_agency_id ON commissions (agency_id);
CREATE INDEX IF NOT EXISTS idx_commissions_status    ON commissions (status);
CREATE INDEX IF NOT EXISTS idx_commissions_closing   ON commissions (closing_date);
