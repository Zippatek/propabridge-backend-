-- 026_lock_taxonomy.sql
-- Enforcing the strict 8-category taxonomy system

-- 1. Reset property_categories to the canonical 8
TRUNCATE property_categories RESTART IDENTITY;

INSERT INTO property_categories (name, slug, category_group, display_order, is_active) VALUES
('Apartment', 'apartment', 'type', 1, true),
('House',     'house',     'type', 2, true),
('Duplex',    'duplex',    'type', 3, true),
('Bungalow', 'bungalow',  'type', 4, true),
('Land',      'land',      'type', 5, true),
('Commercial','commercial','type', 6, true),
('Villa',     'villa',     'type', 7, true),
('Penthouse', 'penthouse', 'type', 8, true);

-- 2. Ensure properties table only contains these 8 slugs
-- (This should already be true from 025, but we enforce the CHECK constraint again to be sure)
ALTER TABLE properties DROP CONSTRAINT IF EXISTS property_type_check;
ALTER TABLE properties
ADD CONSTRAINT property_type_check
CHECK (property_type IN (
  'apartment','house','duplex','bungalow','land','commercial','villa','penthouse'
));

-- 3. Final cleanup of any lingering 'Residential' or 'Luxury' tags in the property_type column
-- (already handled by 025, but adding for total lock-down)
UPDATE properties SET property_type = 'house' WHERE property_type NOT IN ('apartment','house','duplex','bungalow','land','commercial','villa','penthouse');
