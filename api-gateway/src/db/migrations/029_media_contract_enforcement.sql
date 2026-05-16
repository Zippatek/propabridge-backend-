-- Phase 2: Cleanup Database Drift
-- 1. Purge invalid media from property_media
DELETE FROM property_media
WHERE url IS NULL
   OR url = ''
   OR url LIKE 'data:%'
   OR url NOT LIKE 'https://%';

-- 2. Ensure ordering consistency
UPDATE property_media
SET position = COALESCE(position, 0)
WHERE position IS NULL;

-- 3. Drop legacy images column from properties
ALTER TABLE properties DROP COLUMN IF EXISTS images;
