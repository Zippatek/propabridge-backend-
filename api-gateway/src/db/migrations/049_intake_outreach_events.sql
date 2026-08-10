-- Intake seller WhatsApp outreach audit + last-inbound receipts (ops anti-dupe)

CREATE TABLE IF NOT EXISTS intake_outreach_events (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    pending_listing_id  UUID,
    listing_id          TEXT,
    capture_token       TEXT,
    agency_id           UUID,
    phone               TEXT NOT NULL,
    kind                TEXT NOT NULL
                            CHECK (kind IN (
                                'capture_request',
                                'missing_info',
                                'capture_nudge',
                                'price_suggest',
                                'agency_invite'
                            )),
    status              TEXT NOT NULL DEFAULT 'sent'
                            CHECK (status IN ('sent', 'failed', 'mock', 'skipped')),
    message_sid         TEXT,
    message_preview     TEXT,
    metadata            JSONB NOT NULL DEFAULT '{}'::jsonb,
    sent_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_intake_outreach_pending_sent
    ON intake_outreach_events (pending_listing_id, sent_at DESC)
    WHERE pending_listing_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_intake_outreach_phone_sent
    ON intake_outreach_events (phone, sent_at DESC);

CREATE INDEX IF NOT EXISTS idx_intake_outreach_kind_pending
    ON intake_outreach_events (pending_listing_id, kind, sent_at DESC)
    WHERE pending_listing_id IS NOT NULL;

-- Last inbound WhatsApp per normalized phone (pragmatic reply cue — not a full inbox)
CREATE TABLE IF NOT EXISTS wa_inbound_receipts (
    phone_e164          TEXT PRIMARY KEY,
    last_received_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    message_sid         TEXT,
    body_preview        TEXT,
    source              TEXT NOT NULL DEFAULT 'twilio',
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wa_inbound_receipts_received
    ON wa_inbound_receipts (last_received_at DESC);
