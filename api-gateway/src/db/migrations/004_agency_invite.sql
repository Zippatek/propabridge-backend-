-- Add invite_token column to agencies for magic-link onboarding
ALTER TABLE agencies ADD COLUMN IF NOT EXISTS invite_token TEXT UNIQUE;
ALTER TABLE agencies ADD COLUMN IF NOT EXISTS invite_expires_at TIMESTAMPTZ;

-- Index for fast token lookup
CREATE INDEX IF NOT EXISTS idx_agencies_invite_token ON agencies (invite_token) WHERE invite_token IS NOT NULL;
