-- L1 Remote / L2 On-site on paid Property Verification orders.
-- One product, two delivery levels. L2 is an upsell (custom quote), not a second SKU.

ALTER TABLE verification_orders
    ADD COLUMN IF NOT EXISTS delivery_tier VARCHAR(8) NOT NULL DEFAULT 'L1',
    ADD COLUMN IF NOT EXISTS recommended_tier VARCHAR(8),
    ADD COLUMN IF NOT EXISTS next_step VARCHAR(32),
    ADD COLUMN IF NOT EXISTS field_job_id UUID,
    ADD COLUMN IF NOT EXISTS capture_token TEXT,
    ADD COLUMN IF NOT EXISTS l2_requested_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_vo_orders_recommended_tier
    ON verification_orders (recommended_tier)
    WHERE recommended_tier IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_vo_orders_next_step
    ON verification_orders (next_step)
    WHERE next_step IS NOT NULL;

COMMENT ON COLUMN verification_orders.delivery_tier IS
    'Commercial delivery level of the report just issued. Public Verify is always L1 Remote this week.';
COMMENT ON COLUMN verification_orders.recommended_tier IS
    'L2 when the L1 verdict is Caution or High risk, or street/satellite/docs conflict. Admin converts to a field job.';
COMMENT ON COLUMN verification_orders.next_step IS
    'l2 = queue an on-site field job / authenticated capture from this order.';
