-- Verification WhatsApp lifecycle: delivery evidence, conversation context and SLA escalation.
-- Additive/idempotent. Initial outreach is a Meta-approved UTILITY template; do not send
-- free-form business-initiated messages outside the customer-service window.

ALTER TABLE verification_orders
    ADD COLUMN IF NOT EXISTS whatsapp_context_state VARCHAR(32) NOT NULL DEFAULT 'none',
    ADD COLUMN IF NOT EXISTS whatsapp_started_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS whatsapp_last_inbound_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS whatsapp_initial_sid VARCHAR(64),
    ADD COLUMN IF NOT EXISTS whatsapp_initial_status VARCHAR(32),
    ADD COLUMN IF NOT EXISTS whatsapp_initial_error TEXT,
    ADD COLUMN IF NOT EXISTS whatsapp_initial_sent_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS whatsapp_report_sid VARCHAR(64),
    ADD COLUMN IF NOT EXISTS whatsapp_report_status VARCHAR(32),
    ADD COLUMN IF NOT EXISTS whatsapp_report_error TEXT,
    ADD COLUMN IF NOT EXISTS whatsapp_report_sent_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS automation_escalated_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS automation_escalation_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_vo_wa_automation_pending
    ON verification_orders (whatsapp_context_state, whatsapp_started_at)
    WHERE whatsapp_context_state IN ('awaiting_customer', 'needs_human');

COMMENT ON COLUMN verification_orders.whatsapp_context_state IS
    'none | awaiting_customer | active | report_sent | needs_human | closed. Used to bind web verification to the next WhatsApp inbound.';
