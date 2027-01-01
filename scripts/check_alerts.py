"""Evaluate active alerts against data/quotes.json, mark triggered ones in Supabase,
and email each member a digest of their triggered alerts.

Environment variables (set as GitHub Actions secrets):
  SUPABASE_URL          https://xxxx.supabase.co
  SUPABASE_SECRET_KEY   service-role / secret key (never put this in the website)
  SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_FROM   (optional: email)

Missing Supabase settings -> exits quietly. Missing SMTP settings -> alerts are still
marked triggered (they show on the site), just not emailed.
"""
from __future__ import annotations

import json
import os
import re
import smtplib
import sys
from datetime import datetime, timezone
from email.message import EmailMessage
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent.parent
LABEL = {
    "above": "rose above ${:,.2f}",
    "below": "fell below ${:,.2f}",
    "day_up": "is up {:g}%+ today",
    "day_down": "is down {:g}%+ today",
}


def headers(key: str) -> dict:
    h = {"apikey": key, "Content-Type": "application/json"}
    if key.startswith("eyJ"):  # legacy JWT-style keys also go in Authorization
        h["Authorization"] = f"Bearer {key}"
    return h


def is_hit(alert: dict, q: dict) -> bool:
    price, pct = q.get("price"), q.get("change_pct")
    th = float(alert["threshold"])
    kind = alert["kind"]
    if kind == "above":
        return price is not None and price >= th
    if kind == "below":
        return price is not None and price <= th
    if kind == "day_up":
        return pct is not None and pct >= th
    if kind == "day_down":
        return pct is not None and pct <= -th
    return False


def describe(alert: dict, q: dict, moves: dict | None = None) -> str:
    what = LABEL[alert["kind"]].format(float(alert["threshold"]))
    line = f"{alert['ticker']} {what}: now ${q['price']:,.2f} ({q.get('change_pct') or 0:+.2f}% today)"
    if alert.get("comment"):
        line += f"\n    your note: {alert['comment']}"
    # explanation of today's move, if it counts as a big move (see scripts/news.py)
    for m in (moves or {}).get(alert["ticker"], []):
        if m.get("date") == q.get("price_date"):
            line += f"\n    why it may be moving: {m['summary']}"
            for h in (m.get("headlines") or [])[:3]:
                line += f"\n      - {h['title']} ({h.get('source', '')}) {h.get('link') or ''}"
            break
    return line


def send_email(to: str, subject: str, body: str) -> bool:
    host = os.environ.get("SMTP_HOST")
    user = os.environ.get("SMTP_USER")
    pwd = os.environ.get("SMTP_PASSWORD")
    if not (host and user and pwd):
        print(f"  (SMTP not configured; would email {to})")
        return False
    msg = EmailMessage()
    msg["From"] = os.environ.get("SMTP_FROM") or user
    msg["To"] = to
    msg["Subject"] = subject
    msg.set_content(body)
    port = int(os.environ.get("SMTP_PORT") or 587)
    if port == 465:
        with smtplib.SMTP_SSL(host, port, timeout=30) as s:
            s.login(user, pwd)
            s.send_message(msg)
    else:
        with smtplib.SMTP(host, port, timeout=30) as s:
            s.starttls()
            s.login(user, pwd)
            s.send_message(msg)
    return True


def main() -> int:
    url = (os.environ.get("SUPABASE_URL") or "").rstrip("/")
    key = os.environ.get("SUPABASE_SECRET_KEY") or os.environ.get("SUPABASE_SERVICE_KEY") or ""
    if not (url and key):
        print("Supabase not configured; skipping alert check.")
        return 0
    # A common mix-up is pasting the dashboard link instead of the project URL.
    m = re.search(r"supabase\.com/dashboard/project/([a-z0-9]+)", url)
    if m:
        url = f"https://{m.group(1)}.supabase.co"
        print(f"SUPABASE_URL is the dashboard link; using {url} instead. Please update the secret.")
    if not re.match(r"^https://[a-z0-9-]+\.supabase\.co$", url):
        print(f"SUPABASE_URL should look like https://<project-id>.supabase.co (got something else). "
              "Fix the GitHub secret; skipping alert check.", file=sys.stderr)
        return 1

    quotes = json.loads((ROOT / "data" / "quotes.json").read_text())
    by_ticker = {q["ticker"]: q for q in quotes["stocks"]}
    try:
        moves = json.loads((ROOT / "data" / "moves.json").read_text()).get("moves", {})
    except (FileNotFoundError, json.JSONDecodeError):
        moves = {}
    site = (quotes.get("settings") or {}).get("site_url") or ""
    rest = f"{url}/rest/v1"
    h = headers(key)

    r = requests.get(f"{rest}/alerts", headers=h, params={"active": "eq.true", "select": "*"}, timeout=30)
    if r.status_code in (401, 403):
        print("Supabase rejected SUPABASE_SECRET_KEY. Use the *secret* (service_role) key, not the "
              "publishable one.", file=sys.stderr)
        return 1
    r.raise_for_status()
    try:
        alerts = r.json()
    except ValueError:
        print(f"Supabase didn't return data (HTTP {r.status_code}). Check SUPABASE_URL and that "
              "supabase/schema.sql was run.", file=sys.stderr)
        return 1

    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    hits: dict[str, list[str]] = {}
    for a in alerts:
        q = by_ticker.get(a["ticker"])
        if not q or not is_hit(a, q):
            continue
        p = requests.patch(
            f"{rest}/alerts", headers=h, params={"id": f"eq.{a['id']}"},
            json={"active": False, "triggered_at": now, "triggered_price": q["price"],
                  "acknowledged": False},
            timeout=30,
        )
        p.raise_for_status()
        print(f"triggered #{a['id']}: {describe(a, q)}")
        if a.get("notify_email", True):
            hits.setdefault(a["member"], []).append(describe(a, q, moves))

    if not hits:
        print(f"checked {len(alerts)} active alerts; none triggered.")
        return 0

    r = requests.get(f"{rest}/member_emails", headers=h, params={"select": "member,email"}, timeout=30)
    r.raise_for_status()
    emails = {row["member"].lower(): row["email"] for row in r.json()}
    for member, lines in hits.items():
        to = emails.get(member.lower())
        if not to:
            print(f"  no email on file for {member}; add one in the member_emails table")
            continue
        body = (f"Hi {member},\n\n{len(lines)} alert(s) triggered:\n\n  "
                + "\n\n  ".join(lines)
                + (f"\n\nOpen the tracker: {site}#/alerts" if site else "")
                + "\n\nThese alerts are now turned off. Re-arm them on the site if you want them again.\n")
        subject = f"[SIM Fund] {', '.join(sorted({l.split()[0] for l in lines}))} alert"
        try:
            if send_email(to, subject, body):
                print(f"  emailed {member}")
        except Exception as e:  # don't fail the whole run over one email
            print(f"  email to {member} failed: {e}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
