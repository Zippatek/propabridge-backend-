# Agency Flow — Onboarding → Ownership → Leads → Notifications

End-to-end reference for how a affiliate agency goes from "invited by admin" to
"receiving leads on its own properties." This complements
[`AGENCY_BACKEND_README.md`](./AGENCY_BACKEND_README.md) (endpoint catalogue) by
describing the **flow and the data linkage** that makes agency lead visibility work.

> **TL;DR** — A lead is visible to an agency only when `leads.agency_id` is set.
> That happens at capture time via `resolveAgencyForProperty()`, which reads
> `properties.agency_id`. So the whole flow hinges on **assigning properties to
> agencies** and **giving each agency an identity**. Notifications are the final,
> currently-deferred step.

---

## The big picture

```mermaid
flowchart TD
  onboard["1. Admin onboards agency\nPOST /agency/admin/agencies"] --> invite
  invite["2. Agency accepts invite\nPOST /agency/accept-invite\n(sets password + username)"] --> own
  onboard --> assign["3b. Admin assigns agency to a property\n(listing form → properties.agency_id)"]
  own["3a. Agency creates a property\nPOST /agency/listings\n(properties.agency_id = agency.id)"] --> verify
  assign --> verify["4. Admin verifies listing\npending → verified"]
  verify --> buyer["5. Buyer interacts with the property\n(form / chat / WhatsApp)"]
  buyer --> link["6. Lead captured + owner resolved\nresolveAgencyForProperty → leads.agency_id"]
  link --> portal["7. Agency sees the lead\nGET /agency/leads (WHERE l.agency_id = $1)"]
  portal --> notify["8. Notifications (DEFERRED)\nSMS / WhatsApp / Email keyed on username + contact"]
```

**Authoritative key:** `agencies.id` (UUID). **Human-facing identity:** `agencies.username`.

---

## 1. Admin onboards an agency

**Endpoint:** `POST /agency/admin/agencies` (admin-only, `x-admin-token`)

```jsonc
// invite mode (recommended): agency sets its own password + username later
{ "name": "Lagos Homes Ltd", "email": "ops@lagoshomes.ng", "invite": true,
  "commission_rate": 0.05, "phone": "+234...", "address": "..." }
// → 201 { id, name, username: null, email, status: "invited", invite_token }
```

- `invite: true` generates a 7-day `invite_token` and sets `status = 'invited'`.
- `username` is **optional** here — admins *may* pre-assign one, but it's normally
  set by the agency at invite acceptance.
- Direct mode (`invite` omitted) requires a `password` and activates immediately.

Admins can list/manage agencies via `GET /agency/admin/agencies` (now returns
`username`) and `PATCH /agency/admin/agencies/:id`.

---

## 2. Agency accepts the invite (sets password **and username**)

**Endpoint:** `POST /agency/accept-invite` (public — the invite token *is* the credential)

```jsonc
{ "token": "<invite_token>", "password": "min-8-chars", "username": "lagos-homes" }
// → { ok, token, agency: { id, name, username, email, commission_rate } }
```

- **Username is required at this step** — this is where the agency's identity is
  established. Format rule (`USERNAME_RE`): `^[a-z0-9][a-z0-9-_]{2,29}$`
  (lowercase, 3–30 chars, starts alphanumeric). Uniqueness is case-insensitive;
  a clash returns **409**.
- On success the account flips to `status = 'active'` and an httpOnly session
  cookie is set, so the agency lands logged in.

Username can later be viewed/changed via `GET /agency/profile` and
`PATCH /agency/profile` (same validation + 409 on conflict). Login responses
also return `username`.

---

## 3. A property gets an owning agency

A lead can only inherit ownership if the property has an `agency_id`. There are
**two** ways a property becomes owned:

**3a. Agency creates it** — `POST /agency/listings` already stamps
`properties.agency_id = agency.id` and submits it for review (`status = pending`).

**3b. Admin assigns it** — for properties created by admins or legacy rows with
no owner:
- UI: an **Agency** dropdown (`AgencyPicker`, labelled `Name (@username)`) on the
  admin listing **edit** form and the **create** wizard.
- API: `PATCH /listings/:id` and `POST /listings` (admin) / `PATCH /admin/listings/:id`
  accept a **validated** `agency_id`. Unknown agencies are rejected; `null`/empty
  unassigns.

> **One-time remediation:** existing properties with `agency_id = NULL` must be
> assigned once via 3b. No code backfill is required.

---

## 4. Admin verifies the listing

Unchanged existing workflow: `pending → verified` (verification queue under
`/admin/verifications`). Ownership assignment does not alter this flow.

---

## 5–6. Buyer interacts → lead captured → owner resolved

When a buyer submits a form, chats, or messages on WhatsApp, a lead is created.
Every capture path resolves and stamps the owning agency (**fail-open** — a miss
still saves the lead; it simply lands unowned for admin review):

| Capture path | File | Owner source |
|---|---|---|
| Web contact form (`POST /leads`) | `src/routes/leads.js` | `property_id` from body |
| AI agent (`CAPTURE_LEAD`) | `src/services/agent/actions.js` | most recent `properties_shown` |
| ADK tool (`capture_lead`) | `adk/tools/lead_capture.py` | `property_id` arg |

The shared helper:

```js
// src/services/db.js
resolveAgencyForProperty(propertyId)
//   SELECT agency_id FROM properties
//   WHERE property_id=$1 OR id::text=$1 OR slug=$1 OR details->>'external_property_id'=$1
```

`saveLead` persists `agency_id` and `property_id` (using `COALESCE` on conflict so
a once-set owner is never overwritten by a later merge).

---

## 7. Agency sees the lead

**Endpoint:** `GET /agency/leads?status=&limit=` (agency-scoped)

```sql
SELECT ... FROM leads l
LEFT JOIN properties li ON li.agency_id = l.agency_id AND (... property_interest ...)
WHERE l.agency_id = $1
ORDER BY l.score DESC NULLS LAST, l.created_at DESC
```

Agencies move leads through the pipeline with
`PATCH /agency/leads/:id/status` (`new → contacted → viewing_scheduled →
converted / dead`).

---

## 8. Notifications — **DEFERRED**

Multi-channel notification (SMS / WhatsApp / Email) when a lead is routed is
**not yet implemented**. It is intentionally gated behind proof that
`leads.agency_id` is reliably populating in staging.

- **Planned trigger:** on lead capture with a resolved `agency_id`.
- **Planned channels:** Twilio (SMS + WhatsApp) and Resend/SendGrid (email),
  whose credentials live in the ADK service.
- **Planned identity:** messages keyed on the agency's `username` + contact info,
  deep-linking to the agency portal lead dashboard.
- **Planned durability:** a Postgres outbox (the deferred "migration 040") +
  cron-driven dispatcher, with `UNIQUE(lead_id, channel, interaction_type)`
  idempotency and an admin review queue for unmatched (ownerless) leads.

Do not build this until staging shows non-NULL `leads.agency_id` flowing into
`GET /agency/leads`.

---

## Data model touchpoints

| Table.Column | Added by | Purpose |
|---|---|---|
| `agencies.id` (UUID) | migration 001 | authoritative owner key |
| `agencies.username` | migration 041 / `ensureAgencyIdentityColumns()` | human-facing identity (unique, case-insensitive) |
| `properties.agency_id` (UUID) | existing | ties a property to its owning agency |
| `properties.property_id` (VARCHAR) | `schema.sql` / `ensurePropertiesPropertyIdColumn()` | canonical PB id used by read/lookups |
| `leads.agency_id` (UUID) | migration 005 | the visibility key (`GET /agency/leads`) |
| `leads.property_id` (VARCHAR) | migration 041 / `ensureAgencyIdentityColumns()` | exact property a lead came from |

### Boot-time safeguards (schema-drift recovery)
The staging DB had legacy drift where columns present in `schema.sql` were never
added to long-lived tables (the migration loop aborts if an earlier migration
throws). Idempotent `ensure*` functions in `src/db/auto-migrate.js` run on **every
boot** to guarantee the columns exist, independent of `schema_migrations` state:
- `ensureAgencyIdentityColumns()` → `agencies.username` + `leads.property_id`
- `ensurePropertiesPropertyIdColumn()` → `properties.property_id` (+ backfill of a
  stable `PB-…` value + lookup index)

These are wired into the boot sequence in `src/index.js`.

---

## Verifying the flow (staging)

1. Redeploy the backend so the boot safeguards add/backfill any drifted columns.
2. Assign a property to an agency via the admin listing form (step 3b).
3. Submit a test lead on that property (step 5), then confirm:

```sql
SELECT id, agency_id, property_id FROM leads ORDER BY created_at DESC LIMIT 5;
```

`agency_id` should be non-NULL and the lead should appear in that agency's
`GET /agency/leads`.

---

## Key files

| Concern | File |
|---|---|
| Agency endpoints (auth, profile, leads, admin onboarding) | `src/routes/agency.js` |
| Lead persistence + owner resolution | `src/services/db.js` (`saveLead`, `resolveAgencyForProperty`) |
| Web-form lead capture | `src/routes/leads.js` |
| AI agent lead capture | `src/services/agent/actions.js` |
| ADK lead capture | `adk/tools/lead_capture.py` |
| Admin listing assignment | `src/routes/admin.js`, `src/routes/listings.js` |
| Schema migration | `src/db/migrations/041_agency_username.sql` |
| Boot safeguards | `src/db/auto-migrate.js`, `src/index.js` |
| Admin UI agency picker | `propabridge-dashboard/src/components/admin/AgencyPicker.tsx` |
| Agency username UI | `propabridge-dashboard/src/app/agency/{accept-invite,profile}/page.tsx` |
