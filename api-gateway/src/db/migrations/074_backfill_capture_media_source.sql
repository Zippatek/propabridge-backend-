-- Backfill property_media source flag for legacy captures
-- This ensures properties captured before the source='capture' schema update
-- correctly display the green "Live Capture" pulse badge.

UPDATE property_media pm
SET source = 'capture',
    public_ok = true
FROM authenticated_captures ac
WHERE (pm.property_id::text = ac.listing_id OR pm.property_id IN (SELECT id FROM properties WHERE property_id = ac.listing_id))
  AND ac.status = 'completed'
  AND pm.source IS NULL
  AND EXISTS (
      SELECT 1 
      FROM jsonb_array_elements(ac.shots) AS shot 
      WHERE shot->>'url' = pm.url
  );
