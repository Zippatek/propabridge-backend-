-- Staged account upgrades: Agency workspace requests from unified Account UI.
-- Affiliate stage continues to use affiliates.status (pending → active).

CREATE TABLE IF NOT EXISTS account_upgrade_requests (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    stage         TEXT NOT NULL CHECK (stage IN ('affiliate', 'agency')),
    status        TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'approved', 'rejected')),
    company_name  TEXT,
    phone         TEXT,
    email         TEXT,
    notes         TEXT,
    agency_id     UUID REFERENCES agencies(id) ON DELETE SET NULL,
    reviewed_at   TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_account_upgrade_user_stage
    ON account_upgrade_requests (user_id, stage, status);

CREATE INDEX IF NOT EXISTS idx_account_upgrade_pending
    ON account_upgrade_requests (created_at DESC)
    WHERE status = 'pending';
