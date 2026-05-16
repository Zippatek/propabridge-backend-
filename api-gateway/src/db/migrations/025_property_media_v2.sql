-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 025 — Relational Property Media System
-- ─────────────────────────────────────────────────────────────────────────────
-- Transitions images from JSONB columns to a dedicated property_media table.
-- ─────────────────────────────────────────────────────────────────────────────

-- 1. Create property_media table
CREATE TABLE IF NOT EXISTS property_media (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
    url         TEXT NOT NULL,
    type        VARCHAR(20) DEFAULT 'image',
    position    INTEGER DEFAULT 0,
    created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 2. Create indexes for performance
CREATE INDEX IF NOT EXISTS idx_property_media_property_id ON property_media(property_id);
CREATE INDEX IF NOT EXISTS idx_property_media_position    ON property_media(property_id, position);

-- 3. Data Migration: Move images from JSONB to property_media
-- We use COALESCE and check for array type to avoid errors if the column is malformed.
INSERT INTO property_media (property_id, url, position)
SELECT 
    id, 
    url, 
    (ordinality - 1) as position
FROM properties, 
     jsonb_array_elements_text(CASE WHEN jsonb_typeof(images) = 'array' THEN images ELSE '[]'::jsonb END) WITH ORDINALITY AS url
ON CONFLICT DO NOTHING;

-- 4. Move cover_image_url if it exists and isn't already in the media list
-- We mark it as position -1 or 0 to ensure it stays first if it was explicitly set.
INSERT INTO property_media (property_id, url, position)
SELECT id, cover_image_url, -1
FROM properties
WHERE cover_image_url IS NOT NULL 
  AND cover_image_url != ''
  AND NOT EXISTS (SELECT 1 FROM property_media WHERE property_id = properties.id AND url = properties.cover_image_url)
ON CONFLICT DO NOTHING;

-- 5. Cleanup (Optional: we keep the columns for now to avoid breaking existing code during rollout)
-- ALTER TABLE properties DROP COLUMN IF EXISTS images;
-- ALTER TABLE properties DROP COLUMN IF EXISTS cover_image_url;
