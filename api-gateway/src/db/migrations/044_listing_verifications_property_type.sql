-- 044 — Align listing_verifications.property_type with canonical 8-slug taxonomy (025/026)

UPDATE listing_verifications
SET property_type = LOWER(TRIM(property_type))
WHERE property_type IS NOT NULL;

UPDATE listing_verifications SET property_type = 'apartment'
WHERE property_type IN ('apartment', 'flat', 'flats, detached duplexes');

UPDATE listing_verifications SET property_type = 'house'
WHERE property_type IN (
  'house', 'detached', 'semi_detached', 'semi-detached', 'terrace',
  'terraced duplex', 'townhouse', 'residential'
);

UPDATE listing_verifications SET property_type = 'duplex'
WHERE property_type IN ('duplex');

UPDATE listing_verifications SET property_type = 'bungalow'
WHERE property_type IN ('bungalow');

UPDATE listing_verifications SET property_type = 'land'
WHERE property_type IN ('land', 'plot');

UPDATE listing_verifications SET property_type = 'commercial'
WHERE property_type IN (
  'shop', 'commercial shop', 'mixed-use', 'mixed-use residential',
  'residential estate', 'office', 'office space', 'mixed_use', 'commercial'
);

UPDATE listing_verifications SET property_type = 'villa'
WHERE property_type IN ('villa');

UPDATE listing_verifications SET property_type = 'house'
WHERE property_type IS NULL
   OR property_type NOT IN (
     'apartment','house','duplex','bungalow','land','commercial','villa','penthouse'
   );

ALTER TABLE listing_verifications
    DROP CONSTRAINT IF EXISTS listing_verifications_property_type_check;

ALTER TABLE listing_verifications
    ADD CONSTRAINT listing_verifications_property_type_check
    CHECK (
        property_type IS NULL OR property_type IN (
            'apartment','house','duplex','bungalow','land','commercial','villa','penthouse'
        )
    );
