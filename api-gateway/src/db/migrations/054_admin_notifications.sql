-- In-dashboard admin notification inbox (additive, non-destructive).
-- Polled by admin topbar; no WhatsApp delivery from this table.

CREATE TABLE IF NOT EXISTS admin_notifications (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    kind            TEXT NOT NULL,
    priority        TEXT NOT NULL DEFAULT 'medium'
                        CHECK (priority IN ('critical', 'high', 'medium', 'low')),
    title           TEXT NOT NULL,
    body            TEXT NOT NULL DEFAULT '',
    href            TEXT NOT NULL DEFAULT '/admin',
    source_type     TEXT NOT NULL,
    source_id       TEXT NOT NULL,
    metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
    read_at         TIMESTAMPTZ,
    dismissed_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT admin_notifications_source_unique UNIQUE (source_type, source_id)
);

CREATE INDEX IF NOT EXISTS idx_admin_notifications_created
    ON admin_notifications (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_notifications_unread
    ON admin_notifications (created_at DESC)
    WHERE read_at IS NULL AND dismissed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_admin_notifications_kind
    ON admin_notifications (kind, created_at DESC);
