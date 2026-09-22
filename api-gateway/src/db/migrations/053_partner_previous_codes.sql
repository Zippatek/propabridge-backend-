-- Partner Network: keep old referral slugs resolvable after admin rename

ALTER TABLE partners
    ADD COLUMN IF NOT EXISTS previous_codes TEXT[] NOT NULL DEFAULT '{}'::text[];

CREATE INDEX IF NOT EXISTS idx_partners_previous_codes
    ON partners USING GIN (previous_codes);
