#!/usr/bin/env python3
"""Create seller verification WhatsApp Content templates (one-off ops).

Templates (UTILITY):
  seller_capture_invite_v1  → TWILIO_TEMPLATE_SELLER_CAPTURE
  seller_needs_info_v1      → TWILIO_TEMPLATE_SELLER_NEEDS_INFO
  seller_verify_guide_v1    → ADK services.templates seller_verify_guide

After Meta approval, set Cloud Run env / templates.py SIDs (already wired if
using the SIDs printed here).

Run from a machine with TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN:
  python scripts/create_seller_wa_templates.py
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from base64 import b64encode

from dotenv import load_dotenv

BASE = "https://content.twilio.com/v1"

TEMPLATES = [
    {
        "friendly_name": "seller_capture_invite_v1",
        "language": "en",
        "variables": {
            "1": "Duplex — Guzape",
            "2": "https://app.propabridge.com/verify/capture/example_token",
        },
        "types": {
            "twilio/text": {
                "body": (
                    "Propabridge listing verification for {{1}}.\n\n"
                    "Please complete property verification photos at the property using this link:\n"
                    "{{2}}\n\n"
                    "Open the link only when you are at the site, allow location access, "
                    "and take each required shot. Reply here if you need help."
                )
            }
        },
        "approval_name": "seller_capture_invite_v1",
        "env_key": "TWILIO_TEMPLATE_SELLER_CAPTURE",
    },
    {
        "friendly_name": "seller_needs_info_v1",
        "language": "en",
        "variables": {
            "1": "Duplex — Guzape",
            "2": "Clearer location and live photos",
            "3": "Open your capture link at the property: https://app.propabridge.com/verify/capture/example_token",
        },
        "types": {
            "twilio/text": {
                "body": (
                    "Propabridge update for {{1}}.\n\n"
                    "Needs info: {{2}}\n\n"
                    "Next: {{3}}\n\n"
                    "Reply here if you need help."
                )
            }
        },
        "approval_name": "seller_needs_info_v1",
        "env_key": "TWILIO_TEMPLATE_SELLER_NEEDS_INFO",
    },
    {
        "friendly_name": "seller_verify_guide_v1",
        "language": "en",
        "variables": {
            "1": (
                "https://storage.googleapis.com/propabridge-listings-us/"
                "guides/propabridge_verify_property_guide.pdf"
            ),
        },
        "types": {
            "twilio/text": {
                "body": (
                    "Propabridge verify guide.\n\n"
                    "How to capture live photos of your property for verification:\n"
                    "{{1}}\n\n"
                    "Open this on your phone when you are at the property."
                )
            }
        },
        "approval_name": "seller_verify_guide_v1",
        "env_key": "seller_verify_guide (ADK templates.py)",
    },
]


def api(auth: str, method: str, path: str, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        BASE + path,
        data=data,
        method=method,
        headers={"Authorization": f"Basic {auth}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"raw": raw}


def find_by_name(auth: str, friendly_name: str):
    url = BASE + "/Content?PageSize=200"
    while url:
        req = urllib.request.Request(url, headers={"Authorization": f"Basic {auth}"})
        with urllib.request.urlopen(req) as r:
            page = json.load(r)
        for c in page.get("contents", []):
            if c.get("friendly_name") == friendly_name:
                return c
        url = (page.get("meta") or {}).get("next_page_url")
    return None


def main() -> int:
    load_dotenv(".env")
    load_dotenv("api-gateway/.env")
    sid = os.getenv("TWILIO_ACCOUNT_SID")
    token = os.getenv("TWILIO_AUTH_TOKEN")
    if not sid or not token:
        print("TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN required", file=sys.stderr)
        return 1
    auth = b64encode(f"{sid}:{token}".encode()).decode()
    out = []
    for t in TEMPLATES:
        approval_name = t.pop("approval_name")
        env_key = t.pop("env_key")
        existing = find_by_name(auth, t["friendly_name"])
        if existing:
            content_sid = existing["sid"]
            print(f"EXISTS {t['friendly_name']} {content_sid}")
        else:
            status, created = api(auth, "POST", "/Content", t)
            content_sid = created.get("sid")
            print(f"CREATE {t['friendly_name']} {status} {content_sid or created}")
            if not content_sid:
                out.append({"name": t["friendly_name"], "error": created, "env_key": env_key})
                continue
        st, appr = api(auth, "GET", f"/Content/{content_sid}/ApprovalRequests")
        wa = (appr.get("whatsapp") or {}) if isinstance(appr, dict) else {}
        cur = wa.get("status")
        if cur not in ("approved", "pending", "received"):
            st2, sub = api(
                auth,
                "POST",
                f"/Content/{content_sid}/ApprovalRequests/whatsapp",
                {
                    "name": approval_name,
                    "category": "UTILITY",
                    "allow_category_change": True,
                },
            )
            print(f"SUBMIT {t['friendly_name']} {st2} {json.dumps(sub)[:300]}")
            wa = sub if isinstance(sub, dict) else wa
            cur = wa.get("status") or ((wa.get("whatsapp") or {}).get("status") if isinstance(wa, dict) else cur)
        out.append(
            {
                "name": t["friendly_name"],
                "sid": content_sid,
                "status": cur,
                "env_key": env_key,
            }
        )
    print(json.dumps(out, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
