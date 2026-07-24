-- Seller-led L2 capture ops: invite/nudge tracking + intake enqueue bridge + agency WA invite stamp

ALTER TABLE authenticated_captures
    ADD COLUMN IF NOT EXISTS invite_sent_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS nudge_sent_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS seller_phone VARCHAR;

CREATE INDEX IF NOT EXISTS idx_auth_captures_nudge
    ON authenticated_captures (status, invite_sent_at)
    WHERE nudge_sent_at IS NULL AND status IN ('pending', 'in_progress');

ALTER TABLE pending_listings
    ADD COLUMN IF NOT EXISTS enqueued_listing_id TEXT,
    ADD COLUMN IF NOT EXISTS agency_id UUID;

CREATE INDEX IF NOT EXISTS idx_pending_listings_enqueued
    ON pending_listings (enqueued_listing_id)
    WHERE enqueued_listing_id IS NOT NULL;

ALTER TABLE agencies
    ADD COLUMN IF NOT EXISTS wa_invite_sent_at TIMESTAMPTZ;
