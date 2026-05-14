-- 1. Helper function for unique arrays (required by some older logic)
CREATE OR REPLACE FUNCTION array_unique(anyarray) RETURNS anyarray AS $$
  SELECT ARRAY(SELECT DISTINCT unnest($1))
$$ LANGUAGE sql IMMUTABLE;

-- 2. Create categories table
CREATE TABLE IF NOT EXISTS property_categories (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    category_group TEXT NOT NULL, -- 'type', 'usage', 'collection'
    display_order INTEGER DEFAULT 0,
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. Update properties table
ALTER TABLE properties ADD COLUMN IF NOT EXISTS categories TEXT[] DEFAULT '{}';

-- 4. Seed initial categories
INSERT INTO property_categories (name, slug, category_group, display_order)
VALUES 
    ('Apartment', 'apartment', 'type', 1),
    ('House', 'house', 'type', 2),
    ('Villa', 'villa', 'type', 3),
    ('Land', 'land', 'type', 4),
    ('Office', 'office', 'type', 5),
    ('Commercial', 'commercial', 'usage', 1),
    ('Residential', 'residential', 'usage', 2),
    ('Luxury', 'luxury', 'collection', 1),
    ('Featured', 'featured', 'collection', 2)
ON CONFLICT (slug) DO UPDATE SET 
    name = EXCLUDED.name,
    category_group = EXCLUDED.category_group,
    display_order = EXCLUDED.display_order;

-- 5. SAFE BACKFILL RULE
-- Map messy property_type strings to clean slugs
UPDATE properties
SET categories = array_unique(categories || ARRAY[
    CASE 
        WHEN LOWER(property_type) LIKE '%apartment%' OR LOWER(property_type) = 'flat' THEN 'apartment'
        WHEN LOWER(property_type) LIKE '%house%' OR LOWER(property_type) LIKE '%duplex%' OR LOWER(property_type) LIKE '%terrace%' THEN 'house'
        WHEN LOWER(property_type) LIKE '%villa%' THEN 'villa'
        WHEN LOWER(property_type) LIKE '%land%' THEN 'land'
        WHEN LOWER(property_type) LIKE '%office%' THEN 'office'
        WHEN LOWER(property_type) LIKE '%shop%' THEN 'commercial'
        ELSE LOWER(property_type)
    END
])
WHERE property_type IS NOT NULL 
  AND (categories IS NULL OR categories = '{}');

-- Fallback for remaining empty categories
UPDATE properties
SET categories = ARRAY['residential']
WHERE (categories IS NULL OR categories = '{}')
  OR (categories = ARRAY[NULL]::text[]);
