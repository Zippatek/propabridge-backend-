-- Realtor Affiliate Program fields on the existing Partner Network schema.
-- Additive / null-safe. Does not rename partners → affiliates.

ALTER TABLE partners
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

ALTER TABLE partner_rewards
ADD COLUMN IF NOT EXISTS deal_id VARCHAR(50),
ADD COLUMN IF NOT EXISTS deal_status VARCHAR(50);

CREATE TABLE IF NOT EXISTS partner_deals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    partner_id UUID REFERENCES partners(id),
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

CREATE INDEX IF NOT EXISTS idx_partner_deals_partner_id ON partner_deals(partner_id);
CREATE INDEX IF NOT EXISTS idx_partner_deals_status ON partner_deals(status);
CREATE INDEX IF NOT EXISTS idx_partners_coverage_areas ON partners USING GIN (coverage_areas);
CREATE INDEX IF NOT EXISTS idx_partners_verified_at ON partners(verified_at) WHERE verified_at IS NOT NULL;
