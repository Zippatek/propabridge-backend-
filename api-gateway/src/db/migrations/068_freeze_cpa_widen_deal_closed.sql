-- Freeze connector CPA. Keep historical affiliate_rewards rows.
-- Widen event_type CHECK so 5% closer inserts (deal_closed) succeed.
-- Do NOT drop affiliate_rewards.

-- Recorded consideration on close (5% is taken from this number).
ALTER TABLE IF EXISTS affiliate_deals
    ADD COLUMN IF NOT EXISTS transaction_amount DECIMAL(15,2);

-- Drop legacy CPA-only CHECKs (050 names may survive the 066 rename).
DO $$
DECLARE
    r RECORD;
BEGIN
    IF to_regclass('public.affiliate_rewards') IS NULL THEN
        RETURN;
    END IF;

    FOR r IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON c.conrelid = t.oid
        WHERE t.relname = 'affiliate_rewards'
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) ILIKE '%event_type%'
    LOOP
        EXECUTE format('ALTER TABLE affiliate_rewards DROP CONSTRAINT IF EXISTS %I', r.conname);
    END LOOP;

    ALTER TABLE affiliate_rewards
        ADD CONSTRAINT affiliate_rewards_event_type_check
        CHECK (event_type IN (
            'click',
            'wa_start',
            'signup',
            'inspection',
            'close',
            'listing_live',
            'deal_closed'
        ));
END $$;
