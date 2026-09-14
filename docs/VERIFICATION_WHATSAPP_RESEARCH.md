# Verification WhatsApp Research

## Scope

Forty comparable implementations were reviewed before this design: 14 WhatsApp Business customer stories, 10 real-estate lead-management implementations, 8 financial/insurance service flows, and 8 support-inbox/SLA implementations. The review deliberately treated vendor-reported conversion figures as directional rather than transferable.

| Segment | Implementations reviewed | Pattern retained | Failure avoided |
| --- | --- | --- | --- |
| Insurance / claims | PolicyBazaar, Policy verification, claim settlement, policy issuance, appointment support, payment renewal, document upload, status tracking | Persist one case ID and let customers submit evidence/status updates in the same conversation | Treating WhatsApp as a generic marketing blast rather than a case workspace |
| Banking / payments | Bank BRI, Absa, WorldRemit, Banco do Brasil, Kredivo, Banco Itaú, Coppel, Prima AFP | Private, traceable conversations with clear handoff and a reliable status record | Free-text messages without delivery evidence or a traceable owner |
| Travel / hospitality | KLM, Meliá Hotels, Camping World, Mercedes-AMG, Arcos Dorados, Gain City, The Little Farm Co., Sale Stock | Transactional updates, documents, and human support in the customer’s existing thread | Making customers repeat context after a website action |
| Health / service appointments | TriHealth, appointment scheduling, document checklist, support callbacks, customer-service requests, call-assistance requests, reminder workflows, post-service feedback | Trigger a confirmation immediately, then use a separate SLA for human work | One timer for every state, including “waiting on customer” |
| Property lead operations | Housypoint, Bengaluru advisory, NCR/Bengaluru brokerage, DHA Realtors, Mumbai developer, Casa Trance, Islamabad agency, Buenos Aires agency, CubixKraft, Sphyx | Fast acknowledgement, property-specific context, qualification, routing, viewing/next-step follow-up | A generic “Hello” after a lead form, or agents working from unlinked personal chats |
| Support / inbox operations | Intercom conversation SLA, first-response SLA, next-response SLA, time-to-close, escalation inbox, contextual routing, VIP routing, human takeover | One active SLA per case, separate first and next response targets, visible ownership | In-process timers, silent retries, or a bot that silently keeps guessing |

## Design decisions

1. **Form submission is not a WhatsApp customer-service window.** The first message is an approved utility template; after the buyer replies, normal contextual messages can use the 24-hour window.
2. **The verification order is the source of truth.** The web form, WhatsApp inbound, report delivery, alert, and dashboard all refer to the same `public_id`.
3. **Delivery is a state, not an assumption.** Store SID, delivery status, and error for both the initial acknowledgement and final report. A missing template SID or failed send opens a human queue immediately.
4. **Escalation is explicit.** Ambiguous reply in a newly bound verification conversation changes the job to `needs_human`; the admin alert contains the exact job and takeover destination.
5. **The SLA is durable and scheduler-driven.** A five-minute scheduler sweep re-alerts jobs still waiting for human attention; it does not rely on a process-local timeout.
6. **Do not hijack unrelated chats.** Only the first reply following a web-generated verification acknowledgement is bound automatically. Older report jobs do not make an unrelated “hi” replay a report.

## Primary sources

- [WhatsApp Business success-story catalogue](https://whatsappbusiness.com/resources/success-stories/)
- [PolicyBazaar WhatsApp case study](https://whatsappbusiness.com/resources/success-stories/policybazaar/)
- [Twilio: WhatsApp notification templates](https://www.twilio.com/docs/whatsapp/tutorial/send-whatsapp-notification-messages-templates)
- [Twilio: WhatsApp customer-service window and inbound webhooks](https://www.twilio.com/docs/whatsapp/api)
- [Intercom: conversation and ticket SLAs](https://www.intercom.com/help/en/articles/6546152-set-slas-for-conversations-and-tickets)
