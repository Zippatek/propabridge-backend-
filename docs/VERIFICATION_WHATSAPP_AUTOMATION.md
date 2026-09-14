# Verification WhatsApp Automation

## Product contract

When a buyer submits `/verify`, Propabridge creates one verification order and sends one approved WhatsApp utility-template acknowledgement. The acknowledgement carries the job ID and report link. The next inbound message from that number binds to that order, so a short reply such as “hi” does not lose the property context.

The system records both initial and final-report delivery state on `verification_orders`. Failed delivery, an unclassifiable reply in an awaiting verification conversation, and an unhandled human-takeover SLA all create an admin notification and an ops WhatsApp alert.

## Required production configuration

Set these environment values in the backend deployment:

```text
TWILIO_VERIFY_STARTED_TEMPLATE_SID=HX...  # Meta-approved UTILITY template
TWILIO_VERIFY_REPORT_TEMPLATE_SID=HX...   # Meta-approved UTILITY template
VERIFICATION_HUMAN_SLA_MINUTES=15
OPS_ALERT_PHONES=+234...
OPS_TWILIO_WHATSAPP_FROM=whatsapp:+...
```

The start template needs three variables, in this order: job ID, property/location, and report URL. The report template needs job ID and report URL. Do not substitute a marketing template. A form submission does not open WhatsApp’s 24-hour customer-service window, so free-form first contact is not compliant or reliable.

## Scheduler

Run this authenticated backend endpoint every five minutes:

```text
POST /admin/verification-orders/automation/sweep
Header: x-adk-secret: $ADK_INTERNAL_SECRET
```

The endpoint is deliberately scheduler-driven, rather than using `setTimeout`, because autoscaled instances can stop or duplicate background timers. It re-alerts only orders that remain in `needs_human` after the configured SLA.

## Operational acceptance test

1. Submit `/verify` with a real opted-in WhatsApp number.
2. Confirm the initial utility template is delivered and the order shows `awaiting_customer`.
3. Reply only `hi`; confirm the reply names the stored property/job and requests evidence.
4. Send an unclassifiable reply while the order is awaiting context; confirm the order changes to `needs_human`, the admin notification appears, and ops receives the takeover link.
5. Mark the order paid; confirm the report is delivered, with SID/status stored on the order.
6. Temporarily remove a template SID in staging; confirm the order becomes `needs_human` and ops is alerted. Never treat an absent SID as a successful send.
