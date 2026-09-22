# Partner Network + Inner Circle Demand Desk — Ops How-To

**Two products, one Demand OS — do not merge into one portal.**

| Product | Who | Purpose |
|---|---|---|
| **Partner Portal** (`/partner`) | Growth referrers | Unique links, funnel, CPA earnings |
| **Demand Desk** (`/agency/demand-desk`) | Vetted agencies | Fill waitlist demand (“do you have this?”) |
| **Agency Portal** (`/agency`) | Listing agencies | Portfolio, leads, inspections (unchanged) |

Pay partners on **attributed buyer milestones**. Pay/fulfill agencies separately for filling demand — never double-count.

---

## Feature flags

| Env | Default | Kill-switch |
|---|---|---|
| `PARTNER_PORTAL_ENABLED` | ON (unset) | set `false` |
| `DEMAND_DESK_ENABLED` | ON (unset) | set `false` |

Reward amounts (api-gateway):

- `PARTNER_REWARD_INSPECTION_NGN` = `5000`
- `PARTNER_REWARD_CLOSE_NGN` = `50000`
- `PARTNER_REWARD_LISTING_LIVE_NGN` = `10000`
- `PARTNER_ATTRIBUTION_LOCK_DAYS` = `90`

Migration: `050_partner_demand_os.sql` (applied on Cloud Run boot).

---

## Smoke test (founder)

### A. Partner Network
1. Admin → **Partners** → Create partner (note code + temp password)
2. Open `https://propabridge.com/r/{CODE}` → cookie `pb_partner` set → lands on home
3. Partner signs in at `/partner/login` → Overview / My link / Funnel / Earnings
4. Optional: start WhatsApp with prefill containing `ref CODE` → silent bind (no ask to repeat)

### B. Demand Desk / Inner Circle
1. Admin → **Agencies** → toggle **Inner** on vetted agencies (needs WA phone on file)
2. Admin → **Leads → Waitlist** → **Ask Inner Circle** on a row → Preview → Send
3. Agency signs in → **Demand Desk** → see request → **I have a match** / No / Need more info
4. Ops gets WhatsApp alert on `have_match`

### C. Credit partner
- Admin → **Inspections** → **Credit partner** (uses buyer phone / prompt)
- Or auto: inspection booked via agency portal creates `pending` reward if attribution exists

---

## URLs

| Surface | Path |
|---|---|
| Partner login | `{DASHBOARD}/partner/login` |
| Partner portal | `{DASHBOARD}/partner` |
| Admin partners | `{DASHBOARD}/admin/partners` |
| Agency Demand Desk | `{DASHBOARD}/agency/demand-desk` |
| Referral link | `{WEB}/r/{CODE}` |

---

## Deployed (2026-07-25)

| Service | Git SHA | Cloud Run revision |
|---|---|---|
| api-gateway | `4b42dc6` | `propabridge-api-gateway-00215-q9g` |
| dashboard | `94401053` | `propabridge-dashboard-00288-c8p` |
| web | `eeebb0e` | `propabridge-web-00170-7xc` |
| adk | `d6e475a` | `propabridge-adk-00598-pgl` |

Migration `050_partner_demand_os.sql` applied on gateway boot.

Health: gateway `/health` UP · ADK 200 · web 200 · `/partner/login` 200.

---

## V2 gaps (honest)

- Auto Paystack transfer (MVP: mark paid + payout reference)
- Multi-touch attribution (MVP: first-touch 90 days)
- Partner phone OTP (MVP: admin-created password)
- Demand Desk reply buttons inside WhatsApp (MVP: portal actions)
- Looker merge — **out of scope**
