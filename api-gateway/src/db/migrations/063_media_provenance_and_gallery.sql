-- ── 063. Media provenance + capture gallery confirm ─────────────────────────
-- Durable perceptual/content hash index (replaces ephemeral verification-os.json).
-- Capture→gallery confirm gate + provenance columns on property_media.
-- Server nonce columns on authenticated_captures.

CREATE TABLE IF NOT EXISTS media_content_hashes (
    content_hash     TEXT PRIMARY KEY,
    perceptual_hash  TEXT,
    listing_id       TEXT,
    url              TEXT,
    capture_id       UUID,
    shot_kind        TEXT,
    exif_gps_lat     DOUBLE PRECISION,
    exif_gps_lng     DOUBLE PRECISION,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mch_perceptual
    ON media_content_hashes (perceptual_hash)
    WHERE perceptual_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mch_listing
    ON media_content_hashes (listing_id)
    WHERE listing_id IS NOT NULL;

ALTER TABLE IF EXISTS property_media
    ADD COLUMN IF NOT EXISTS source VARCHAR(32),
    ADD COLUMN IF NOT EXISTS capture_id UUID,
    ADD COLUMN IF NOT EXISTS content_hash TEXT,
    ADD COLUMN IF NOT EXISTS perceptual_hash TEXT,
    ADD COLUMN IF NOT EXISTS public_ok BOOLEAN DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS gallery_confirmed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS gallery_confirmed_by TEXT;

-- Existing marketing rows stay public; capture inserts set public_ok=false.
UPDATE property_media
   SET source = COALESCE(source, 'legacy'),
       public_ok = COALESCE(public_ok, TRUE)
 WHERE source IS NULL OR public_ok IS NULL;

ALTER TABLE IF EXISTS authenticated_captures
    ADD COLUMN IF NOT EXISTS challenge_nonce TEXT,
    ADD COLUMN IF NOT EXISTS challenge_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS used_nonces JSONB DEFAULT '[]'::jsonb;

ALTER TABLE IF EXISTS verification_documents
    ADD COLUMN IF NOT EXISTS ocr_result JSONB,
    ADD COLUMN IF NOT EXISTS ocr_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS document_kind TEXT;

COMMENT ON TABLE media_content_hashes IS
    'Durable photo content + perceptual (pixel dHash) index for cross-listing reuse detection.';
COMMENT ON COLUMN property_media.public_ok IS
    'FALSE for unconfirmed capture evidence. Public listing gallery only shows public_ok=true.';
