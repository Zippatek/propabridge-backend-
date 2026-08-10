-- ── 061. verification_outcomes — the outcome label table ─────────────────────
--
-- Track C of docs/VERIFICATION_DATA_MOAT.md. Today a verdict is issued and the
-- story ends: nothing records whether the property turned out to be real,
-- whether an inspection happened, whether a deal closed, or whether anyone
-- complained. Without that, every threshold in policy.ts and every penalty in
-- computeTrustScore is a guess that can never be corrected.
--
-- Append-only. One row per (listing, label, source, source_ref). The `snapshot`
-- column freezes the trust score, band, coverage flags and open findings AS THEY
-- WERE at the moment the label was recorded — without that freeze the label is
-- untrainable, because the live verification row keeps moving.
--
-- This table records observations. It does not decide anything and no scoring
-- path reads it yet; the model comes only when the labels justify one (~300).

CREATE TABLE IF NOT EXISTS verification_outcomes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    listing_id      TEXT NOT NULL,
    verification_id UUID REFERENCES listing_verifications(id) ON DELETE SET NULL,

    label           VARCHAR NOT NULL CHECK (label IN (
                        'inspection_attended',
                        'inspection_no_show',
                        'property_matched_listing',
                        'property_did_not_exist',
                        'wrong_location',
                        'seller_not_authorised',
                        'price_misrepresented',
                        'deal_closed',
                        'complaint_raised',
                        'listing_withdrawn_unexplained'
                    )),
    source          VARCHAR NOT NULL CHECK (source IN (
                        'looker', 'ops', 'buyer', 'agency',
                        'payment', 'whatsapp_transcript', 'system'
                    )),
    -- Identifier of the originating row (appointment id, field job id, payment
    -- id, …). Together with label + source it makes the sweeper idempotent.
    source_ref      VARCHAR,

    observed_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    confidence      NUMERIC CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
    note            TEXT,
    evidence_urls   JSONB NOT NULL DEFAULT '[]'::jsonb,

    -- Frozen decision snapshot at label time:
    --   { trust_score, trust_score_band, coverage, cap_reason, breakdown,
    --     findings: [{code, severity, state}], pin: {source, lat, lng},
    --     vos_tier, frozen_at }
    snapshot        JSONB NOT NULL DEFAULT '{}'::jsonb,

    recorded_by     VARCHAR,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotency for the event sweeper, in two parts.
--
-- Event-sourced labels always carry the originating row id, so (listing, label,
-- source, source_ref) is the natural key and re-running the sweep is a no-op.
--
-- Manual ops labels have no source row. They key on observed_at instead, so the
-- same observation cannot be filed twice at the same instant while a genuinely
-- new observation on another day still lands.
--
-- (An earlier draft used COALESCE(source_ref, observed_at::text) as a single
-- expression. Postgres rejects that: timestamptz→text depends on the session
-- TimeZone and so is not IMMUTABLE, which means it cannot appear in an index
-- expression. Two partial indexes express the same intent and are indexable.)
CREATE UNIQUE INDEX IF NOT EXISTS idx_vo_dedupe_sourced
    ON verification_outcomes (listing_id, label, source, source_ref)
    WHERE source_ref IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_vo_dedupe_manual
    ON verification_outcomes (listing_id, label, source, observed_at)
    WHERE source_ref IS NULL;

CREATE INDEX IF NOT EXISTS idx_vo_listing      ON verification_outcomes (listing_id);
CREATE INDEX IF NOT EXISTS idx_vo_label        ON verification_outcomes (label);
CREATE INDEX IF NOT EXISTS idx_vo_observed_at  ON verification_outcomes (observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_vo_verification ON verification_outcomes (verification_id);

COMMENT ON TABLE verification_outcomes IS
    'Append-only outcome labels per listing with a frozen decision snapshot. The compounding asset: what we observed, what we claimed, and what actually turned out to be true.';
COMMENT ON COLUMN verification_outcomes.snapshot IS
    'Trust score, band, coverage flags and open findings frozen at label time. Without this the label cannot be used to calibrate anything.';
