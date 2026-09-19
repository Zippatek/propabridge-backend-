-- ── 078. Pin calibration harness ────────────────────────────────────────────
--
-- We assert that block tier means "about 150 m". Nothing currently checks
-- whether that is true. This table is how we find out.
--
-- Each row is ONE hand-labelled property: a coordinate a human established on
-- the ground (a capture GPS reading, an ops visit, a surveyed corner),
-- alongside what the resolver predicted from the advert text alone. Scoring
-- the two against each other gives us a real error distribution per tier
-- instead of a number we chose.
--
--    10| Deliberately small and honest. It ships with a handful of Durumi fixtures,
-- not two hundred invented labels — a fabricated ground truth would be worse
-- than no calibration at all, because it would look like evidence.
--
-- Read it as: "of the orders we called block tier, what fraction were
-- actually within 150 m?" If that number is poor, the tier thresholds in
-- pinPrecisionTier.js are wrong and must move.
--
-- Additive and idempotent.

    20|CREATE TABLE IF NOT EXISTS pin_calibration_labels (
    id                BIGSERIAL PRIMARY KEY,

    -- What was being resolved.
    label_ref         TEXT NOT NULL,          -- stable handle, e.g. 'durumi-ais-01'
    advert_text       TEXT NOT NULL,          -- the exact input the resolver saw
    district          TEXT,
    state             TEXT,

    -- GROUND TRUTH. Only ever a coordinate a human established on site.
    30|    -- Never a geocode, never a guess, never another model's output.
    -- Nullable until an ops visit fills them. A fabricated coordinate would
    -- look like evidence, so pending rows stay null rather than guessed.
    truth_lat         DOUBLE PRECISION,
    truth_lng         DOUBLE PRECISION,
    truth_source      TEXT,                   -- capture_gps | field_gps | ops_verified | manual | survey
    truth_note        TEXT,

    -- PREDICTION, as produced by the resolver at `predicted_at`.
    predicted_lat     DOUBLE PRECISION,
    predicted_lng     DOUBLE PRECISION,
    predicted_tier    TEXT,                   -- rooftop | street | block | district | unresolved
    40|    predicted_anchor  TEXT,                   -- the landmark that anchored it
    candidate_count   INTEGER,
    region_radius_m   INTEGER,

    -- SCORE. Filled by scripts/pin-calibration.js.
    error_m           DOUBLE PRECISION,       -- haversine truth → prediction
    within_tier       BOOLEAN,                -- did the error fall inside the tier's claim?

    predicted_at      TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    50|    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pin_calibration_ref
    ON pin_calibration_labels (label_ref);
CREATE INDEX IF NOT EXISTS idx_pin_calibration_tier
    ON pin_calibration_labels (predicted_tier);

COMMENT ON TABLE pin_calibration_labels IS
    'Hand-labelled ground-truth coordinates vs resolver predictions. Ground truth is only ever a human on-site observation. Used to check whether "block = about 150 m" is actually true; if it is not, the thresholds move.';
    60|COMMENT ON COLUMN pin_calibration_labels.truth_source IS
    'How the true coordinate was established on the ground. A geocode is never ground truth.';
COMMENT ON COLUMN pin_calibration_labels.within_tier IS
    'Whether error_m fell inside the accuracy the predicted tier claims. The fraction true, per tier, is the calibration number.';
