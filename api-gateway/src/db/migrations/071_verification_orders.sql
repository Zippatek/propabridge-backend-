-- ── 071. Paid Property Verification commercial orders ────────────────────────
-- Third SKU (not affiliate 5%, not ESV firm commission).
-- Pilot: ₦50,000 Nigeria / US$75 diaspora / custom quote for complex checks.
-- Additive and idempotent.

CREATE TABLE IF NOT EXISTS verification_orders (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    public_id           VARCHAR(24) NOT NULL,
    status              VARCHAR(32) NOT NULL DEFAULT 'intake'
                            CHECK (status IN (
                                'intake','quoted','paid','in_progress',
                                'report_ready','delivered','needs_human','cancelled'
                            )),
    source              VARCHAR(24) NOT NULL DEFAULT 'web'
                            CHECK (source IN ('whatsapp','web','dashboard')),
    buyer_type          VARCHAR(24)
                            CHECK (buyer_type IS NULL OR buyer_type IN ('local','diaspora')),
    currency            VARCHAR(8) NOT NULL DEFAULT 'NGN'
                            CHECK (currency IN ('NGN','USD')),
    amount              NUMERIC,
    quote_type          VARCHAR(24) NOT NULL DEFAULT 'standard'
                            CHECK (quote_type IN ('standard','custom')),
    quote_notes         TEXT,

    contact_name        VARCHAR(255),
    contact_phone       VARCHAR(64),
    contact_email       VARCHAR(255),
    whatsapp_from       VARCHAR(64),
    session_id          VARCHAR(255),

    location_text       TEXT,
    estate_name         VARCHAR(255),
    city                VARCHAR(128),
    listing_url         TEXT,
    seller_name         VARCHAR(255),
    seller_phone        VARCHAR(64),
    seller_details      TEXT,
    buyer_notes         TEXT,
    media_urls          JSONB NOT NULL DEFAULT '[]'::jsonb,
    document_urls       JSONB NOT NULL DEFAULT '[]'::jsonb,
    slots               JSONB NOT NULL DEFAULT '{}'::jsonb,

    lat                 DOUBLE PRECISION,
    lng                 DOUBLE PRECISION,

    payment_provider    VARCHAR(32),
    paystack_reference  VARCHAR(128),
    payment_status      VARCHAR(24) DEFAULT 'unpaid'
                            CHECK (payment_status IN (
                                'unpaid','initialized','success','failed','marked_paid','abandoned'
                            )),
    authorization_url   TEXT,
    paid_at             TIMESTAMPTZ,
    marked_paid_by      VARCHAR(128),
    payment_note        TEXT,

    assigned_to         VARCHAR(128),
    ops_notes           TEXT,
    checks_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
    report_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
    report_text         TEXT,
    report_url          TEXT,

    qualified_at        TIMESTAMPTZ,
    quoted_at           TIMESTAMPTZ,
    started_at          TIMESTAMPTZ,
    report_ready_at     TIMESTAMPTZ,
    delivered_at        TIMESTAMPTZ,
    referral_asked_at   TIMESTAMPTZ,
    referral_interest   VARCHAR(32),

    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_vo_orders_public_id
    ON verification_orders (public_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_vo_orders_paystack_ref
    ON verification_orders (paystack_reference)
    WHERE paystack_reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_vo_orders_status ON verification_orders (status);
CREATE INDEX IF NOT EXISTS idx_vo_orders_source ON verification_orders (source);
CREATE INDEX IF NOT EXISTS idx_vo_orders_created ON verification_orders (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vo_orders_phone ON verification_orders (contact_phone);
CREATE INDEX IF NOT EXISTS idx_vo_orders_wa ON verification_orders (whatsapp_from);

COMMENT ON TABLE verification_orders IS
    'Paid Property Verification jobs (commercial SKU). Not affiliate 5% and not ESV commission.';

CREATE TABLE IF NOT EXISTS verification_sprint_settings (
    id              INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    sprint_start    DATE NOT NULL DEFAULT DATE '2026-09-11',
    sprint_end      DATE NOT NULL DEFAULT DATE '2026-09-15',
    ad_spend_ngn    NUMERIC NOT NULL DEFAULT 0,
    notes           TEXT,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_by      VARCHAR(128)
);

INSERT INTO verification_sprint_settings (id, sprint_start, sprint_end, ad_spend_ngn)
VALUES (1, DATE '2026-09-11', DATE '2026-09-15', 0)
ON CONFLICT (id) DO NOTHING;
