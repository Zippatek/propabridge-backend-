# Intake outreach history (Listing Intake anti-dupe)

## What shipped

Ops can see whether a seller was already WhatsApp’d for capture / missing info / nudge / agency invite / price suggest, and (when available) whether they replied.

### Backend
- Table `intake_outreach_events` — append-only send log per pending listing (and phone)
- Table `wa_inbound_receipts` — last inbound per normalized phone
- `GET /pending-listings` enriched with `outreach: { last, counts, last_reply_at, capture_sent_within_24h, last_failed }`
- Bulk capture skips `capture_request` within last 24h by default (`skipRecent` / `forceResend`)
- Internal mirror: `POST /internal/wa-inbound-receipt` (ADK/admin secret) for reply cues

### Reply cues (pragmatic v1)
1. Best-effort read of ADK `events` table when it shares this Postgres (`user_id` = phone)
2. Else `wa_inbound_receipts` via `/internal/wa-inbound-receipt`
3. Primary Twilio webhook remains on ADK — dual-write to the receipt endpoint is optional follow-up

**Gap:** If ADK DB is separate and receipts are empty, cards show **outbound history only** until ADK posts inbound receipts.

## How ops reads the cues

On each Listing Intake card:
- Caption like `Capture WA · 12m ago` / `Missing info · yesterday`
- Pill `Capture sent` when capture WA was sent in the last 24h
- Red `WA failed` when the latest send failed
- Green `Last reply · Xm ago` when an inbound match exists
- **Request capture** becomes **Resend capture** and asks for confirm if already sent &lt;24h
- Bulk capture skips already-contacted (&lt;24h) and reports how many were skipped

Rate limit remains ~10 WhatsApp/min.
