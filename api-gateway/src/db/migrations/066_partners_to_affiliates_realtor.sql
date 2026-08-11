-- Growth funnel: Partner Network → Realtor Affiliate Program
-- 1) Add realtor fields on live `partners` (if still named that)
-- 2) Rename partners* → affiliates* when needed
-- 3) Ensure realtor fields + affiliate_deals exist on final `affiliates` table
-- Idempotent / null-safe. Does not touch agency Inner Circle / demand-desk tables.

-- ── A. Additive columns while table is still called partners ───────────────
ALTER TABLE IF EXISTS partners
    ADD COLUMN IF NOT EXISTS agency_name VARCHAR(255),
    ADD COLUMN IF NOT EXISTS years_experience INTEGER,
    ADD COLUMN IF NOT EXISTS coverage_areas TEXT[],
    ADD COLUMN IF NOT EXISTS specialization VARCHAR(255),
    ADD COLUMN IF NOT EXISTS license_number VARCHAR(255),
    ADD COLUMN IF NOT EXISTS commission_rate DECIMAL(5,2),
    ADD COLUMN IF NOT EXISTS verified_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS lead_count INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS deals_closed INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_earned_ngn DECIMAL(15,2) DEFAULT 0;

ALTER TABLE IF EXISTS partner_rewards
    ADD COLUMN IF NOT EXISTS deal_id VARCHAR(50),
    ADD COLUMN IF NOT EXISTS deal_status VARCHAR(50);

-- ── B. Rename partners → affiliates (only if affiliates does not already exist)
DO $$
BEGIN
    IF to_regclass('public.partners') IS NOT NULL
       AND to_regclass('public.affiliates') IS NULL THEN
        ALTER TABLE partners RENAME TO affiliates;
    END IF;

    IF to_regclass('public.partner_sessions') IS NOT NULL
       AND to_regclass('public.affiliate_sessions') IS NULL THEN
        ALTER TABLE partner_sessions RENAME TO affiliate_sessions;
    END IF;

    IF to_regclass('public.partner_rewards') IS NOT NULL
       AND to_regclass('public.affiliate_rewards') IS NULL THEN
        ALTER TABLE partner_rewards RENAME TO affiliate_rewards;
    END IF;

    IF to_regclass('public.partner_deals') IS NOT NULL
       AND to_regclass('public.affiliate_deals') IS NULL THEN
        ALTER TABLE partner_deals RENAME TO affiliate_deals;
    END IF;
END $$;

-- ── C. Rename partner_id columns → affiliate_id ───────────────────────────
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'affiliate_sessions'
          AND column_name = 'partner_id'
    ) THEN
        ALTER TABLE affiliate_sessions RENAME COLUMN partner_id TO affiliate_id;
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'affiliate_rewards'
          AND column_name = 'partner_id'
    ) THEN
        ALTER TABLE affiliate_rewards RENAME COLUMN partner_id TO affiliate_id;
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'affiliate_deals'
          AND column_name = 'partner_id'
    ) THEN
        ALTER TABLE affiliate_deals RENAME COLUMN partner_id TO affiliate_id;
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'attribution_locks'
          AND column_name = 'partner_id'
    ) AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'attribution_locks'
          AND column_name = 'affiliate_id'
    ) THEN
        ALTER TABLE attribution_locks RENAME COLUMN partner_id TO affiliate_id;
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'attribution_events'
          AND column_name = 'partner_id'
    ) AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'attribution_events'
          AND column_name = 'affiliate_id'
    ) THEN
        ALTER TABLE attribution_events RENAME COLUMN partner_id TO affiliate_id;
    END IF;
END $$;

-- ── D. Realtor columns on final affiliates table ──────────────────────────
ALTER TABLE IF EXISTS affiliates
    ADD COLUMN IF NOT EXISTS agency_name VARCHAR(255),
    ADD COLUMN IF NOT EXISTS years_experience INTEGER,
    ADD COLUMN IF NOT EXISTS coverage_areas TEXT[],
    ADD COLUMN IF NOT EXISTS specialization VARCHAR(255),
    ADD COLUMN IF NOT EXISTS license_number VARCHAR(255),
    ADD COLUMN IF NOT EXISTS commission_rate DECIMAL(5,2),
    ADD COLUMN IF NOT EXISTS verified_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS lead_count INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS deals_closed INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_earned_ngn DECIMAL(15,2) DEFAULT 0;

ALTER TABLE IF EXISTS affiliate_rewards
    ADD COLUMN IF NOT EXISTS deal_id VARCHAR(50),
    ADD COLUMN IF NOT EXISTS deal_status VARCHAR(50);

CREATE TABLE IF NOT EXISTS affiliate_deals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    affiliate_id UUID REFERENCES affiliates(id),
    lead_name VARCHAR(255),
    lead_phone VARCHAR(50),
    lead_email VARCHAR(255),
    property_id VARCHAR(50),
    status VARCHAR(50) DEFAULT 'assigned',
    assigned_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    closed_at TIMESTAMP WITH TIME ZONE,
    commission_amount DECIMAL(15,2),
    notes TEXT
);

CREATE INDEX IF NOT EXISTS idx_affiliate_deals_affiliate_id ON affiliate_deals(affiliate_id);
CREATE INDEX IF NOT EXISTS idx_affiliate_deals_status ON affiliate_deals(status);
CREATE INDEX IF NOT EXISTS idx_affiliates_coverage_areas ON affiliates USING GIN (coverage_areas);
CREATE INDEX IF NOT EXISTS idx_affiliates_verified_at ON affiliates(verified_at) WHERE verified_at IS NOT NULL;
