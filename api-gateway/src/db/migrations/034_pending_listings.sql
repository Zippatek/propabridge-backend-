-- Migration 034: Listing intake submissions from WhatsApp
CREATE TABLE IF NOT EXISTS pending_listings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    submitter_phone TEXT NOT NULL,
    submitter_name  TEXT,
    property_type   TEXT,
    intent          TEXT,          -- 'sell' | 'rent_out'
    location        TEXT,
    bedrooms        INTEGER,
    bathrooms       INTEGER,
    price           BIGINT,
    title_type      TEXT,
    description     TEXT,
    photos          JSONB DEFAULT '[]'::jsonb,
    raw_session     JSONB DEFAULT '{}'::jsonb,   -- full Q&A transcript snapshot
    status          TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending','approved','rejected')),
    reviewed_by     TEXT,
    reviewed_at     TIMESTAMPTZ,
    review_note     TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS pending_listings_status_idx  ON pending_listings(status);
CREATE INDEX IF NOT EXISTS pending_listings_phone_idx   ON pending_listings(submitter_phone);
CREATE INDEX IF NOT EXISTS pending_listings_created_idx ON pending_listings(created_at DESC);
