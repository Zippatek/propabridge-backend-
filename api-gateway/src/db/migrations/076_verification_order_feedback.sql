-- Buyer feedback on L1 Remote verification reports (before L2 On-site).
-- One row per job. Not affiliate 5%. Not AGIS. L1 is ₦50k / US$40; L2 is a custom quote.

CREATE TABLE IF NOT EXISTS verification_order_feedback (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    public_id   VARCHAR(24) NOT NULL,
    helpful     BOOLEAN NOT NULL,
    comment     TEXT,
    user_email  VARCHAR(255),
    user_id     VARCHAR(64),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_vo_feedback_public_id
    ON verification_order_feedback (public_id);

CREATE INDEX IF NOT EXISTS idx_vo_feedback_created
    ON verification_order_feedback (created_at DESC);

COMMENT ON TABLE verification_order_feedback IS
    'Buyer Yes/No on whether the L1 Remote report was helpful, plus optional comment.';
