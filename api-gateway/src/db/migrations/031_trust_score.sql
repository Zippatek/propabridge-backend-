-- ── 031. Composite trust score on listing_verifications ─────────────────────
-- The single quantified number that buyers, Propa (the WhatsApp/voice agent),
-- and the admin queue all key off. Computed from the open findings + the
-- coverage of automated checks that have actually run. Detection still lives
-- in the findings table; this is the rolled-up decision-support number.
--
--   trust_score          0–100 integer (NULL = never computed)
--   trust_score_band     'high' | 'medium' | 'low' | 'provisional'
--   trust_score_breakdown JSONB — the components behind the number, so the UI
--                         and buyers can see WHY (transparency = trust).
--   trust_score_computed_at  when computeTrustScore last ran.

ALTER TABLE listing_verifications
    ADD COLUMN IF NOT EXISTS trust_score             INTEGER
        CHECK (trust_score IS NULL OR (trust_score >= 0 AND trust_score <= 100)),
    ADD COLUMN IF NOT EXISTS trust_score_band        VARCHAR
        CHECK (trust_score_band IS NULL OR trust_score_band IN ('high','medium','low','provisional')),
    ADD COLUMN IF NOT EXISTS trust_score_breakdown   JSONB,
    ADD COLUMN IF NOT EXISTS trust_score_computed_at TIMESTAMP;

CREATE INDEX IF NOT EXISTS idx_lv_trust_score ON listing_verifications (trust_score);
