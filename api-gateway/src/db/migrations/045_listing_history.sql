-- Listing history: stores a snapshot of the listing before each material edit.
-- Used by the admin verification page to show what changed between submissions.

CREATE TABLE IF NOT EXISTS listing_history (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    listing_id      INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
    agency_id       UUID,
    edited_by_user  UUID,
    edit_source     VARCHAR NOT NULL DEFAULT 'agency',  -- 'agency' | 'admin'
    snapshot        JSONB NOT NULL,       -- full listing row at time of edit
    changed_fields  TEXT[] DEFAULT '{}',   -- which fields were modified
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_listing_history_listing_id ON listing_history(listing_id);
CREATE INDEX IF NOT EXISTS idx_listing_history_created_at ON listing_history(created_at DESC);
