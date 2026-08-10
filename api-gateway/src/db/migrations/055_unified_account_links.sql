-- Unified account: link affiliates + agency workspaces to customer users.
-- Additive only — existing affiliate/agency password logins keep working.

-- Affiliate capability on a customer user (one active affiliate per user)
ALTER TABLE affiliates
    ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliates_user_id
    ON affiliates (user_id)
    WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_affiliates_email_lower
    ON affiliates (LOWER(email))
    WHERE email IS NOT NULL;

-- Agency workspace memberships (same person, switchable org context)
CREATE TABLE IF NOT EXISTS agency_members (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    agency_id   UUID NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
    role        TEXT NOT NULL DEFAULT 'owner'
                    CHECK (role IN ('owner', 'agent', 'viewer')),
    status      TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'invited', 'revoked')),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, agency_id)
);

CREATE INDEX IF NOT EXISTS idx_agency_members_user
    ON agency_members (user_id)
    WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_agency_members_agency
    ON agency_members (agency_id)
    WHERE status = 'active';

-- Convenience owner pointer on agency (nullable; memberships are source of truth)
ALTER TABLE agencies
    ADD COLUMN IF NOT EXISTS owner_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
