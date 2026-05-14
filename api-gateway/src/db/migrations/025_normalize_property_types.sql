-- 025_normalize_property_types.sql
-- Grouping legacy and messy property types into the 8 canonical slugs

-- STEP 1: normalize casing first
UPDATE properties
SET property_type = LOWER(TRIM(property_type));

-- STEP 2: APARTMENT
UPDATE properties
SET property_type = 'apartment'
WHERE property_type IN ('apartment', 'flat', 'flats, detached duplexes');

-- STEP 3: HOUSE
UPDATE properties
SET property_type = 'house'
WHERE property_type IN (
  'house',
  'detached',
  'semi_detached',
  'semi-detached',
  'terrace',
  'terraced duplex',
  'townhouse',
  'residential'
);

-- STEP 4: DUPLEX
UPDATE properties
SET property_type = 'duplex'
WHERE property_type IN (
  'duplex'
);

-- STEP 5: BUNGALOW
UPDATE properties
SET property_type = 'bungalow'
WHERE property_type IN ('bungalow');

-- STEP 6: LAND
UPDATE properties
SET property_type = 'land'
WHERE property_type IN ('land');

-- STEP 7: COMMERCIAL
UPDATE properties
SET property_type = 'commercial'
WHERE property_type IN (
  'shop',
  'commercial shop',
  'mixed-use',
  'mixed-use residential',
  'residential estate',
  'office',
  'office space'
);

-- STEP 8: VILLA
UPDATE properties
SET property_type = 'villa'
WHERE property_type IN ('villa');

-- STEP 9: NULL SAFETY CHECK & CATCH-ALL
UPDATE properties
SET property_type = 'house'
WHERE property_type IS NULL 
   OR property_type NOT IN ('apartment','house','duplex','bungalow','land','commercial','villa','penthouse');

-- STEP 10: ENFORCE CANONICAL TAXONOMY
ALTER TABLE properties DROP CONSTRAINT IF EXISTS property_type_check;
ALTER TABLE properties
ADD CONSTRAINT property_type_check
CHECK (property_type IN (
  'apartment','house','duplex','bungalow','land','commercial','villa','penthouse'
));
