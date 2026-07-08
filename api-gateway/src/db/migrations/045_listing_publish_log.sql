-- Audit trail for staging → production listing promotions.

CREATE TABLE IF NOT EXISTS listing_publish_log (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    property_id     INTEGER NOT NULL,
    published_by    VARCHAR,
    source_env      VARCHAR NOT NULL DEFAULT 'staging',
    dest_env        VARCHAR NOT NULL DEFAULT 'production',
    fields_snapshot JSONB,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_listing_publish_log_property_id
    ON listing_publish_log (property_id);

CREATE INDEX IF NOT EXISTS idx_listing_publish_log_created_at
    ON listing_publish_log (created_at DESC);
