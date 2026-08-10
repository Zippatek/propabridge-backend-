-- Migration 058 ? Listing pricing units + intake construction/pricing details
--
-- pricing_unit / price_label live in properties.details JSONB (no new columns).
-- Allowed pricing_unit values:
--   total | per_sqm | per_year | starts_at
-- starts_at is DISTINCT from per_sqm (non-fixed / "Start at ?X" display).
--
-- pending_listings gains construction_status + pricing_unit + details so WhatsApp
-- seller intake can capture the same fields as admin/agency forms.

-- Document the JSONB contract on properties.details
COMMENT ON COLUMN properties.details IS
  'JSONB extras. Known keys: price_label (public display), pricing_unit (total|per_sqm|per_year|starts_at), payment_plans, area_label, external_property_id.';

-- Ensure details is never NULL (safe for older rows)
UPDATE properties
SET details = '{}'::jsonb
WHERE details IS NULL;

ALTER TABLE properties
  ALTER COLUMN details SET DEFAULT '{}'::jsonb;

-- Pending listings: construction + pricing (additive; existing rows stay valid)
ALTER TABLE pending_listings
  ADD COLUMN IF NOT EXISTS construction_status TEXT;

ALTER TABLE pending_listings
  ADD COLUMN IF NOT EXISTS pricing_unit TEXT;

ALTER TABLE pending_listings
  ADD COLUMN IF NOT EXISTS details JSONB NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN pending_listings.construction_status IS
  'UI taxonomy: finished | semi_finished | under_construction | off_plan | plots';
COMMENT ON COLUMN pending_listings.pricing_unit IS
  'total | per_sqm | per_year | starts_at';
COMMENT ON COLUMN pending_listings.details IS
  'JSONB extras including price_label and any intake-only metadata.';

CREATE INDEX IF NOT EXISTS idx_properties_details_pricing_unit
  ON properties ((details->>'pricing_unit'))
  WHERE details ? 'pricing_unit';

CREATE INDEX IF NOT EXISTS idx_pending_listings_construction
  ON pending_listings (construction_status)
  WHERE construction_status IS NOT NULL;
