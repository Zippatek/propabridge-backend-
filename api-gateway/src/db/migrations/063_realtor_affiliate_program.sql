-- 1. Add new columns to `affiliates` table
ALTER TABLE affiliates 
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

-- 2. Add deal columns to `affiliate_rewards`
ALTER TABLE affiliate_rewards
ADD COLUMN IF NOT EXISTS deal_id VARCHAR(50),
ADD COLUMN IF NOT EXISTS deal_status VARCHAR(50);

-- 3. Create new `affiliate_deals` table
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
