-- Affiliate Network + Inner Circle Demand Desk (additive, null-safe)
-- Does not alter VOICE_*, OPS_ALERT_*, Radar, SoftPhone, or existing agency routes.

-- Inner Circle flag on agencies (Demand Desk recipients)
ALTER TABLE agencies
    ADD COLUMN IF NOT EXISTS inner_circle BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE agencies
    ADD COLUMN IF NOT EXISTS service_areas JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_agencies_inner_circle
    ON agencies (inner_circle)
    WHERE inner_circle = TRUE;

-- Demand Desk broadcasts (admin → vetted agencies via ops WhatsApp)
CREATE TABLE IF NOT EXISTS demand_broadcasts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    waitlist_id     TEXT NOT NULL,
    lead_snapshot   JSONB NOT NULL DEFAULT '{}'::jsonb,
    agency_ids      UUID[] NOT NULL DEFAULT '{}',
    message         TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('draft', 'sending', 'sent', 'partial', 'failed')),
    sent_at         TIMESTAMPTZ,
    created_by      TEXT,
    metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_demand_broadcasts_waitlist
    ON demand_broadcasts (waitlist_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_demand_broadcasts_sent
    ON demand_broadcasts (sent_at DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS demand_broadcast_responses (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    broadcast_id    UUID NOT NULL REFERENCES demand_broadcasts(id) ON DELETE CASCADE,
    agency_id       UUID NOT NULL REFERENCES agencies(id) ON DELETE CASCADE,
    response        TEXT NOT NULL
                        CHECK (response IN ('have_match', 'no', 'need_info', 'pending')),
    property_note   TEXT,
    listing_id      TEXT,
    wa_status       TEXT,
    wa_message_sid  TEXT,
    notified_at     TIMESTAMPTZ,
    responded_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (broadcast_id, agency_id)
);

CREATE INDEX IF NOT EXISTS idx_demand_responses_agency
    ON demand_broadcast_responses (agency_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_demand_responses_broadcast
    ON demand_broadcast_responses (broadcast_id);

-- Growth Affiliate Network (separate from agency portal)
CREATE TABLE IF NOT EXISTS affiliates (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code                    VARCHAR(32) NOT NULL,
    name                    TEXT NOT NULL,
    phone                   TEXT,
    email                   TEXT,
    password_hash           TEXT,
    tier                    TEXT NOT NULL DEFAULT 't1'
                                CHECK (tier IN ('t1', 't2', 't3', 't4')),
    status                  TEXT NOT NULL DEFAULT 'active'
                                CHECK (status IN ('active', 'paused', 'suspended', 'invited', 'pending')),
    paystack_recipient_code TEXT,
    paystack_account_name   TEXT,
    paystack_account_number TEXT,
    paystack_bank_code      TEXT,
    notes                   TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT affiliates_code_unique UNIQUE (code)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliates_code_lower
    ON affiliates (LOWER(code));

CREATE INDEX IF NOT EXISTS idx_affiliates_status
    ON affiliates (status);

CREATE TABLE IF NOT EXISTS affiliate_sessions (
    token_hash      TEXT PRIMARY KEY,
    affiliate_id      UUID NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    user_agent      TEXT,
    expires_at      TIMESTAMPTZ NOT NULL,
    last_used_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_affiliate_sessions_affiliate
    ON affiliate_sessions (affiliate_id);

CREATE INDEX IF NOT EXISTS idx_affiliate_sessions_expires
    ON affiliate_sessions (expires_at);

-- First-touch attribution lock (90 days by phone or visitor cookie key)
CREATE TABLE IF NOT EXISTS attribution_locks (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    affiliate_id      UUID NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    lock_key        TEXT NOT NULL,
    lock_type       TEXT NOT NULL DEFAULT 'phone'
                        CHECK (lock_type IN ('phone', 'visitor', 'cookie')),
    phone           TEXT,
    visitor_key     TEXT,
    locked_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at      TIMESTAMPTZ NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT attribution_locks_key_unique UNIQUE (lock_key)
);

CREATE INDEX IF NOT EXISTS idx_attribution_locks_affiliate
    ON attribution_locks (affiliate_id);

CREATE INDEX IF NOT EXISTS idx_attribution_locks_expires
    ON attribution_locks (expires_at);

CREATE INDEX IF NOT EXISTS idx_attribution_locks_phone
    ON attribution_locks (phone)
    WHERE phone IS NOT NULL;

CREATE TABLE IF NOT EXISTS attribution_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    affiliate_id      UUID NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    visitor_key     TEXT,
    phone           TEXT,
    event_type      TEXT NOT NULL
                        CHECK (event_type IN (
                            'click',
                            'wa_start',
                            'signup',
                            'inspection',
                            'close',
                            'listing_live'
                        )),
    entity_id       TEXT,
    metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_attribution_events_affiliate
    ON attribution_events (affiliate_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_attribution_events_phone
    ON attribution_events (phone, created_at DESC)
    WHERE phone IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_attribution_events_type
    ON attribution_events (event_type, created_at DESC);

CREATE TABLE IF NOT EXISTS affiliate_rewards (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    affiliate_id      UUID NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    event_type      TEXT NOT NULL
                        CHECK (event_type IN (
                            'click',
                            'wa_start',
                            'signup',
                            'inspection',
                            'close',
                            'listing_live'
                        )),
    amount_ngn      INTEGER NOT NULL DEFAULT 0,
    status          TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'approved', 'paid', 'rejected')),
    attribution_id  UUID REFERENCES attribution_events(id) ON DELETE SET NULL,
    notes           TEXT,
    payout_reference TEXT,
    approved_by     TEXT,
    paid_at         TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_affiliate_rewards_affiliate
    ON affiliate_rewards (affiliate_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_affiliate_rewards_status
    ON affiliate_rewards (status, created_at DESC);
