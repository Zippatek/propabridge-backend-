-- Insert missing property_media rows from completed authenticated captures
-- This fixes legacy captures where the old fallback script failed to insert
-- media into property_media entirely due to property_id type casting errors.

INSERT INTO property_media (property_id, url, position, source, public_ok, capture_id)
SELECT 
    p.id AS property_id,
    shot->>'url' AS url,
    (ROW_NUMBER() OVER(PARTITION BY p.id)) + 10 AS position,
    'capture' AS source,
    true AS public_ok,
    ac.id AS capture_id
FROM authenticated_captures ac
JOIN properties p ON (p.property_id = ac.listing_id OR p.id::text = ac.listing_id)
CROSS JOIN jsonb_array_elements(ac.shots) AS shot
WHERE ac.status = 'completed'
  AND shot->>'url' IS NOT NULL
  AND NOT EXISTS (
      SELECT 1 FROM property_media pm 
      WHERE pm.property_id = p.id 
        AND pm.url = shot->>'url'
  );
