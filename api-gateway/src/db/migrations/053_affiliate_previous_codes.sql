-- Affiliate Network: keep old referral slugs resolvable after admin rename

ALTER TABLE affiliates
    ADD COLUMN IF NOT EXISTS previous_codes TEXT[] NOT NULL DEFAULT '{}'::text[];

CREATE INDEX IF NOT EXISTS idx_affiliates_previous_codes
    ON affiliates USING GIN (previous_codes);
