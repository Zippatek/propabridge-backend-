-- ── 064. listing_price_opinions — Propabridge Price Opinion history ─────────
--
-- Durable store for comparable-based price opinions (NOT Red Book valuations).
-- Every evaluator run appends a row so ops can see how our read moved over time.
-- Findings still live in verification_findings when the gap vs ask is material;
-- this table always records the opinion, including "in band" and "unmeasured".

CREATE TABLE IF NOT EXISTS listing_price_opinions (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    listing_id          TEXT,
    verification_id     UUID REFERENCES listing_verifications(id) ON DELETE SET NULL,
    pending_listing_id  TEXT,

    -- Subject snapshot at compute time
    subject             JSONB NOT NULL DEFAULT '{}'::jsonb,

    -- Band (nullable when unmeasured / thin data)
    low_ngn             NUMERIC,
    mid_ngn             NUMERIC,
    high_ngn            NUMERIC,
    range_label         TEXT,
    currency            VARCHAR(8) NOT NULL DEFAULT 'NGN',
    listing_intent      VARCHAR(16), -- sale | rent

    confidence          VARCHAR(16) NOT NULL
                        CHECK (confidence IN ('high', 'medium', 'low', 'unmeasured')),
    method              VARCHAR(64) NOT NULL DEFAULT 'comparable_hedonic_internal',
    method_notes        JSONB NOT NULL DEFAULT '[]'::jsonb,
    comps               JSONB NOT NULL DEFAULT '[]'::jsonb,
    sources_used        JSONB NOT NULL DEFAULT '[]'::jsonb,

    asking_price_ngn    NUMERIC,
    vs_asking_gap_pct   NUMERIC,
    vs_asking_direction VARCHAR(16), -- above | below | in_band | unknown
    material_gap        BOOLEAN NOT NULL DEFAULT FALSE,
    finding_code        VARCHAR(64),

    disclaimer          TEXT NOT NULL DEFAULT
        'Propabridge Price Opinion — comparable-based ops signal, not a Red Book / IVS valuation certificate.',

    computed_by         VARCHAR(64) DEFAULT 'system',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_lpo_listing
    ON listing_price_opinions (listing_id, created_at DESC)
    WHERE listing_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_lpo_verification
    ON listing_price_opinions (verification_id, created_at DESC)
    WHERE verification_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_lpo_pending
    ON listing_price_opinions (pending_listing_id, created_at DESC)
    WHERE pending_listing_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_lpo_created
    ON listing_price_opinions (created_at DESC);

COMMENT ON TABLE listing_price_opinions IS
  'History of Propabridge Price Opinions (comparable / hedonic adjustments on internal inventory). Not a licensed surveyor certificate unless an L4 surveyor later signs.';
