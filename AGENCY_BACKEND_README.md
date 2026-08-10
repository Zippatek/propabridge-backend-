# Agency Portal — Backend Implementation

Production-ready affiliate agency module for the api-gateway. Powers the
`/agency/*` section of the Propabridge dashboard.

## What was added

```
api-gateway/
├── src/
│   ├── db/
│   │   ├── migrations/
│   │   │   └── 001_agencies.sql      ← agencies, agency_sessions, commissions, FKs
│   │   ├── migrate.js                 ← idempotent runner (records in schema_migrations)
│   │   └── onboard-agency.js          ← CLI to create the first agencies
│   ├── services/
│   │   └── agency-auth.js             ← opaque session tokens + verifyAgencyToken middleware
│   ├── routes/
│   │   └── agency.js                  ← all /agency/* endpoints
│   └── index.js                       ← wired (mount + hourly session pruning)
└── package.json                        ← + db:migrate, agency:onboard scripts
```

No new npm dependencies. Uses existing `bcryptjs` and Node `crypto`.

## Endpoints

### Public (token-issuing)
| Method | Path | Body | Response |
|---|---|---|---|
| POST | `/agency/auth/login` | `{email, password}` | `{ ok, token, agency }` |

### Authed (`x-agency-token` header)
| Method | Path | Description |
|---|---|---|
| POST | `/agency/auth/logout` | Revokes current session token |
| GET | `/agency/profile` | Agency profile (no password_hash) |
| PATCH | `/agency/profile` | Updates editable fields (commission_rate is admin-only) |
| GET | `/agency/overview` | KPIs: listings, leads, inspections, commission totals |
| GET | `/agency/listings?status=&limit=` | All listings owned by this agency |
| POST | `/agency/listings` | Create new listing (status=`pending` until admin reviews) |
| PATCH | `/agency/listings/:id` | Update own listing |
| DELETE | `/agency/listings/:id` | Delete own listing |
| GET | `/agency/leads?status=&limit=` | Leads matched to this agency's properties |
| PATCH | `/agency/leads/:id/status` | Move through pipeline (new → contacted → viewing_scheduled → converted/dead) |
| GET | `/agency/inspections?limit=` | Viewings for this agency's listings |
| PATCH | `/agency/inspections/:id` | Update status, time, agent contact |
| GET | `/agency/commissions` | Per-deal ledger + summary (paid / in_escrow / pending YTD) |

### Admin-only (`x-admin-token` header — same token as `/admin/*`)
| Method | Path | Description |
|---|---|---|
| POST | `/agency/admin/agencies` | Onboard an agency. `name` only ⇒ **`unclaimed`** placeholder; `+email & password` ⇒ active; `+email & invite:true` ⇒ magic-link invite |
| GET | `/agency/admin/agencies` | List all agencies (with `username`, `email`, status, listing + closing counts) |
| PATCH | `/agency/admin/agencies/:id` | Pause/suspend, edit commission rate, **set email**, etc. |
| POST | `/agency/admin/agencies/:id/invite` | Invite an `unclaimed` agency — captures email/details, mints a 7-day magic link (`invite_token`) |
| POST | `/agency/admin/commissions` | Record a commission for a closed deal |
| PATCH | `/agency/admin/commissions/:id` | Update status (pending → in_escrow → paid) |

## Schema additions (migration 001)

```sql
agencies            -- name, email, password_hash, commission_rate, payout_*, status
agency_sessions     -- token_hash (sha256), agency_id, expires_at  ← opaque tokens
commissions         -- per-closing ledger (pending / in_escrow / paid)
listings.agency_id  -- FK (NULL = legacy / unscoped)
leads.agency_id     -- FK (set when Propa matches a lead to an agency property)
appointments.agency_id  -- denormalized for fast scoped queries
```

All `ADD COLUMN`s use `IF NOT EXISTS`. All `CREATE TABLE`s use `IF NOT EXISTS`.
The migration is **safe to run multiple times** — but the runner records
applied filenames in `schema_migrations` so it only runs once anyway.

## Agency is the single source of truth for ownership (migration 042)

There used to be a separate `developers` catalogue (`033_developers.sql`) plus
`properties.developer_id`. That was redundant with agencies, so it was merged in
and removed. **Agency is now the only owner concept for a property.**

`042_merge_developers_into_agencies.sql` (mirrored by the every-boot safeguard
`ensureDeveloperConsolidation()` in `auto-migrate.js`, so it self-heals on
drift-affected environments where the migration loop aborted earlier):

```sql
-- 1. Relax agencies so a name-only "unclaimed" agency can exist until invited.
ALTER TABLE agencies ALTER COLUMN email         DROP NOT NULL;
ALTER TABLE agencies ALTER COLUMN password_hash DROP NOT NULL;
-- 2. status now allows: active | paused | suspended | invited | unclaimed
-- 3. Merge: every property with developer_id but no agency_id gets an agency
--    created from the developer's name (status 'unclaimed'), then linked.
--    Agency wins where both already existed.
-- 4. DROP COLUMN properties.developer_id; DROP TABLE developers;
```

**Agency lifecycle / statuses**

| Status | Meaning |
|---|---|
| `unclaimed` | Name-only placeholder. Created from a developer name, or inline from a listing, when no real agency exists yet. No email/password. |
| `invited` | An admin has sent a magic-link invite (email captured, `invite_token` set). |
| `active` | Agency has accepted the invite (or was created with a password) and can log in. |
| `paused` / `suspended` | Admin-controlled access states. |

**Auto-creating / linking an agency by name**

`db.findOrCreateAgencyByName(name)` finds an agency case-insensitively or creates
an `unclaimed` one. It runs on listing create/edit (admin **and** agency portal):
if a listing names an owner but no `agency_id` is set, an agency is found/created
and linked — so lead routing always resolves to a real agency row. The admin can
later turn that `unclaimed` row into a real affiliate via the **Invite** button on
Affiliate Agencies (→ `POST /agency/admin/agencies/:id/invite`).

> Note: `selling_entity_type` (which still has a `developer` *category* value) and
> the legacy `properties.owner_id` were intentionally left untouched — only the
> `developers` entity/column was removed.

## Deploy steps (production)

### 1. Apply the migration

The migration runs against whatever DB the service is configured for
(`DB_*` envs or `INSTANCE_UNIX_SOCKET`). From a machine with DB access:

```bash
cd api-gateway
npm install
npm run db:migrate
```

You should see:
```
→ applying 001_agencies.sql
✓ applied  001_agencies.sql

Done. 1 new migration applied.
```

If you ever need to re-run (e.g. after editing a not-yet-applied migration in dev):
```bash
PROPA_FORCE_MIGRATIONS=1 npm run db:migrate
```

### 2. Deploy the api-gateway

Standard cloudbuild flow. The agency module reuses:
- `DB_*` for Postgres
- `ADMIN_BACKEND_TOKEN` for the admin-only endpoints (`x-admin-token`)

**Google Sheets export (admin listings):**

- Enable **Google Sheets API** in the GCP project.
- Share the [Property listings spreadsheet](https://docs.google.com/spreadsheets/d/1Y2w6zKxtZ-rTQnVEkM0wsaZ58VRomn3l1DRwnGNw6RQ/edit) with the Cloud Run service account (or local `GOOGLE_APPLICATION_CREDENTIALS` email) as **Editor**.
- Optional env (defaults are set in `cloudrun.yaml`):
  - `GOOGLE_SHEETS_SPREADSHEET_ID=1Y2w6zKxtZ-rTQnVEkM0wsaZ58VRomn3l1DRwnGNw6RQ`
  - `GOOGLE_SHEETS_TAB_NAME=Sheet1`
- Dashboard: **Sync to Google Sheet** calls `POST /admin/listings/sync-sheet` (replaces the old PDF export).

```bash
gcloud builds submit --config cloudbuild.yaml
```

### 3. Onboard your first agency

From a machine that has the same `.env` as the deployed service (so it can
talk to the DB):

```bash
cd api-gateway
npm run agency:onboard
```

Or non-interactive:

```bash
AGENCY_NAME="Sites & Lifestyle" \
AGENCY_EMAIL=affiliateships@sitesandlifestyle.com \
AGENCY_PASSWORD='temp-pass-change-me-99' \
AGENCY_COMMISSION_RATE=0.05 \
AGENCY_PHONE='+2348012345678' \
AGENCY_ADDRESS='Wuse 2, Abuja' \
npm run agency:onboard
```

You'll get the agency UUID + confirmation. Send the temp password to the
agency principal out of band (WhatsApp / email).

Alternatively, do it via the admin API:

```bash
curl -X POST https://api.propabridge.com/agency/admin/agencies \
  -H "x-admin-token: $ADMIN_BACKEND_TOKEN" \
  -H "content-type: application/json" \
  -d '{"name":"Sites & Lifestyle","email":"affiliateships@...","password":"...","commission_rate":0.05}'
```

### 4. Test the dashboard end-to-end

On the dashboard:
```bash
# .env.local — remove the dev fallback, you don't need it anymore
# AGENCY_DEV_PASSWORD=     ← leave blank

# point the dashboard at the deployed backend
PROPA_BACKEND_BASE=https://propabridge-api-gateway-…run.app
NEXT_PUBLIC_PROPA_BACKEND_BASE=https://propabridge-api-gateway-…run.app
```

Then `/agency/login` → sign in with the email + temp password. Every page
should now return real data instead of the "backend not yet wired" banner.

### 5. Match leads to agencies (Propa side)

When the propabridge-adk AI agent captures a lead and shows them an agency
listing, set `leads.agency_id = listings.agency_id` on insert. Without that,
agency-scoped lead queries return empty.

The simplest fix is in the lead-capture tool:

```python
# propabridge-adk/tools/lead_capture.py — when persisting a lead row,
# look up listings.agency_id for the matched property and write it.
```

I can wire that next if you want.

## Auth design notes

- **Why opaque tokens, not JWT?** No new dependency, no public key juggling, instant revocation (just delete the row). A 32-byte URL-safe random token is plenty for this surface.
- **Storage:** only the SHA-256 hash is stored. Compromise of the DB doesn't compromise live sessions.
- **TTL:** 14 days, refreshed on each authed call (`last_used_at`). Hourly background prune.
- **Per-agency isolation:** every authed query filters on `req.agency.agency_id`. Listings/leads/inspections/commissions for other agencies are invisible.

## Smoke test

```bash
# Locally, with the api-gateway running on :3000:
curl -s http://localhost:3000/agency/profile \
  -H "x-agency-token: invalid"  # → 401
# After login:
TOKEN=$(curl -s -X POST http://localhost:3000/agency/auth/login \
  -H "content-type: application/json" \
  -d '{"email":"...","password":"..."}' | jq -r .token)
curl -s http://localhost:3000/agency/overview -H "x-agency-token: $TOKEN" | jq
```

All routes registered. `node -c` clean. Ready to deploy.
