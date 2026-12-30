"""Company news and automatic "why did it move?" explanations. All free sources:

  * Yahoo Finance headlines (yfinance Ticker.news): latest ~10 per company, accumulated over time
  * Google News RSS search, date-ranged: headlines from around each big move, including past ones
  * Yahoo earnings dates + EPS estimate vs actual
  * Market (benchmark) and sector-ETF moves on the same day, and relative volume

The explanation is rule-based (no AI): it lines up what the market, the sector and the
company's own news did around the move. It says "likely", because headlines matched by
date are evidence, not proof.

Writes data/news.json and data/moves.json. Called from update_data.py.
"""
from __future__ import annotations

import json
import math
import os
import re
import sys
import time
import urllib.parse
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
import requests
import yfinance as yf

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
ET_TZ = ZoneInfo("America/New_York")
UA = {"User-Agent": "Mozilla/5.0 (compatible; student-portfolio-tracker/1.0)"}

MOVE_MIN = 0.03        # never flag a daily move under 3%
MOVE_BIG = 0.08        # always flag 8%+
MOVE_SIGMA = 2.5       # ...or 2.5x the stock's usual daily swing
LOOKBACK_DAYS = 130    # trading days of moves to keep (~6 months)
NEWS_KEEP_DAYS = 120
YAHOO_NEWS_EVERY_H = 3
GOOGLE_MAX_PER_RUN = 40

CATALYSTS = [
    ("earnings", r"\b(earnings|results|quarter|q[1-4]\b|eps|revenue|sales|guidance|outlook|forecast|beats?|miss(es|ed)?|profit|fiscal)\b"),
    ("analyst", r"\b(upgrade[sd]?|downgrade[sd]?|price target|initiat\w+|reiterat\w+|overweight|underweight|outperform|underperform|buy rating|sell rating|neutral)\b"),
    ("deal", r"\b(acquir\w+|acquisition|merger|merge|buyout|takeover|take-private|go(ing)? private|to buy|to be bought|bid|tender offer|divest\w*|spin-?off)\b"),
    ("regulatory", r"\b(fda|approval|approved|clinical|trial|recall|sec probe|doj|ftc|antitrust|tariffs?|sanction\w*|regulat\w+)\b"),
    ("capital", r"\b(offering|priced|dilut\w+|buyback|repurchase|dividend|stock split|convertible|notes due)\b"),
    ("management", r"\b(ceo|cfo|chief executive|resign\w*|steps? down|appoint\w*|names .* (ceo|president))\b"),
    ("contract", r"\b(contract|partnership|partners with|agreement|award(ed)?|order[s]?|deal with|launch\w*)\b"),
]
CATALYST_LABEL = {
    "earnings": "earnings / guidance", "analyst": "analyst rating change", "deal": "M&A / deal",
    "regulatory": "regulatory / legal", "capital": "capital actions", "management": "management change",
    "contract": "contract / partnership",
}
# shareholder-lawsuit advertising floods the feeds after every big drop
NOISE = re.compile(r"investigation notice|class action|shareholder alert|investors who|law firm|lawsuit filed|"
                   r"suewallst|rosen law|pomerantz|bronstein|levi & korsinsky|faruqi|glancy|bragar|"
                   r"kessler topaz|deadline alert|securities fraud|encourages .* investors|reminds .* investors|"
                   r"stocks moving|movers|biggest (stock )?movers|stocks to watch|premarket movers|after-?hours movers|"
                   r"midday movers|top gainers|top losers", re.I)
UP_WORDS = r"\b(jumps?|soar\w*|surg\w+|ris(es|ing)|climb\w*|rall\w+|gains?|spik\w+|pops?|rockets?|higher|up \d|leaps?|skyrocket\w*)\b"
DOWN_WORDS = r"\b(fall\w*|drops?|plung\w+|sink\w*|sank|slid\w*|slump\w*|tumbl\w+|crash\w*|lower|down \d|plummet\w*|tank\w*|dives?|sell-?off|slides?)\b"


def read_json(path: Path, default):
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return default


SUFFIX = {"inc", "inc.", "incorporated", "corporation", "corp", "corp.", "company", "co", "co.", "holdings",
          "holding", "group", "ltd", "ltd.", "limited", "plc", "n.v.", "nv", "s.a.", "sa", "s.a.b.", "de", "c.v.",
          "se", "ag", "ab", "lp", "l.p.", "class", "the", "&", "and", "ordinary", "shares", "adr", "sponsored"}


def clean_name(name: str | None, ticker: str) -> str:
    """'BJ's Wholesale Club Holdings, I' -> 'BJ's Wholesale Club'; 'Coca Cola Femsa S.A.B. de C.V.' -> 'Coca Cola Femsa'."""
    if not name or name == ticker:
        return ticker
    n = re.sub(r"\s*\(.*?\)", "", name).split(",")[0]
    words = n.split()
    while len(words) > 1 and (words[-1].lower() in SUFFIX or len(words[-1].strip(".")) <= 1):
        words.pop()
    return " ".join(words).strip(" .") or ticker


def norm_title(t: str) -> str:
    t = re.sub(r"\s+-\s+[^-]{2,60}$", "", t)  # Google appends " - Source"
    return re.sub(r"[^a-z0-9 ]", "", t.lower()).strip()


def catalysts_in(text: str) -> list[str]:
    return [k for k, rx in CATALYSTS if re.search(rx, text, re.I)]


# ------------------------------------------------------------------ Yahoo headlines
def yahoo_news(sym: str) -> list[dict]:
    out = []
    for item in yf.Ticker(sym).news or []:
        c = item.get("content") or item
        title = c.get("title")
        if not title:
            continue
        link = (c.get("clickThroughUrl") or {}).get("url") or (c.get("canonicalUrl") or {}).get("url") or c.get("link")
        when = c.get("pubDate") or c.get("displayTime")
        if not when and item.get("providerPublishTime"):
            when = datetime.fromtimestamp(item["providerPublishTime"], timezone.utc).isoformat()
        summary = (c.get("summary") or c.get("description") or "").strip()
        out.append({
            "title": title.strip(),
            "source": (c.get("provider") or {}).get("displayName") or item.get("publisher") or "Yahoo Finance",
            "link": link,
            "time": when,
            "summary": (summary[:280].rsplit(" ", 1)[0] + "…") if len(summary) > 280 else summary,
        })
    return out


# ------------------------------------------------------------------ Google News (date-ranged)
def google_news(name: str, ticker: str, start: str, end: str) -> list[dict]:
    """Headlines mentioning the company published between start and end (YYYY-MM-DD, inclusive)."""
    after = (datetime.fromisoformat(start) - timedelta(days=1)).strftime("%Y-%m-%d")
    before = (datetime.fromisoformat(end) + timedelta(days=1)).strftime("%Y-%m-%d")
    who = f'"{name}"' if name != ticker else ticker
    q = f'{who} ({ticker} OR stock OR shares) after:{after} before:{before}'
    url = "https://news.google.com/rss/search?" + urllib.parse.urlencode({"q": q, "hl": "en-US", "gl": "US", "ceid": "US:en"})
    r = requests.get(url, headers=UA, timeout=20)
    r.raise_for_status()
    out = []
    for it in ET.fromstring(r.content).iter("item"):
        title = (it.findtext("title") or "").strip()
        src = (it.findtext("source") or "").strip()
        if src and title.endswith(" - " + src):
            title = title[: -len(src) - 3]
        try:
            when = parsedate_to_datetime(it.findtext("pubDate")).astimezone(timezone.utc).isoformat()
        except Exception:
            when = None
        out.append({"title": title, "source": src or "Google News", "link": it.findtext("link"), "time": when})
    return out


def mentions_company(title: str, name: str, ticker: str) -> bool:
    if re.search(rf"(?<![\w-]){re.escape(ticker)}(?![\w-])", title):
        return True
    if name == ticker:
        return False
    if " " not in name:  # one-word names ("Bandwidth", "Interface"): exact case, not inside "High-Bandwidth"
        return bool(re.search(rf"(?<![\w-]){re.escape(name)}(?![\w-])", title))
    def norm(x):
        return re.sub(r"[^a-z0-9]+", " ", x.lower()).strip()
    return f" {norm(name)} " in f" {norm(title)} "


def rank_headlines(items: list[dict], name: str, ticker: str, direction: int, start: str, end: str, limit=6) -> list[dict]:
    lo = datetime.fromisoformat(start).replace(tzinfo=timezone.utc) - timedelta(hours=12)
    hi = datetime.fromisoformat(end).replace(tzinfo=timezone.utc) + timedelta(hours=36)
    seen, scored = set(), []
    for h in items:
        t = h.get("title") or ""
        if not t or NOISE.search(t):
            continue
        if h.get("time"):
            ts = datetime.fromisoformat(h["time"])
            if not (lo <= ts <= hi):
                continue
        key = norm_title(t)[:80]
        if key in seen:
            continue
        seen.add(key)
        if not mentions_company(t, name, ticker):
            continue
        s = 2
        if re.search(UP_WORDS if direction > 0 else DOWN_WORDS, t, re.I):
            s += 3
        if re.search(DOWN_WORDS if direction > 0 else UP_WORDS, t, re.I):
            s -= 1
        if re.search(r"\bwhy\b", t, re.I):
            s += 3
        if re.search(r"\d+(\.\d+)?%", t):
            s += 1
        s += 2 * min(2, len(catalysts_in(t)))
        scored.append((s, h))
    scored.sort(key=lambda x: (-x[0], x[1].get("time") or ""))
    return [h for _, h in scored[:limit]]


# ------------------------------------------------------------------ earnings
def fetch_earnings(sym: str) -> dict:
    """Recent and next earnings dates with EPS estimate / actual / surprise."""
    t = yf.Ticker(sym)
    df = t.get_earnings_dates(limit=12)
    events, nxt = [], None
    now = datetime.now(timezone.utc)
    if df is not None and not df.empty:
        for ts, row in df.iterrows():
            ts = pd.Timestamp(ts)
            if ts.tzinfo is None:
                ts = ts.tz_localize(ET_TZ)
            local = ts.tz_convert(ET_TZ)
            ev = {
                "date": local.strftime("%Y-%m-%d"),
                "time": local.strftime("%H:%M"),
                "eps_est": _num(row.get("EPS Estimate")),
                "eps_act": _num(row.get("Reported EPS")),
                "surprise": _num(row.get("Surprise(%)")),
            }
            if ts.to_pydatetime() > now and ev["eps_act"] is None:
                if not nxt or ev["date"] < nxt["date"]:
                    nxt = ev
            else:
                events.append(ev)
    events.sort(key=lambda e: e["date"], reverse=True)
    return {"next": nxt, "past": events[:8]}


def _num(x):
    try:
        f = float(x)
        return None if math.isnan(f) else round(f, 4)
    except (TypeError, ValueError):
        return None


def earnings_for_day(earnings: dict, day: str, prev_day: str | None) -> dict | None:
    """Earnings that would move the stock on `day`: reported that morning, or after the prior close."""
    for ev in earnings.get("past", []):
        hour = int(ev["time"][:2]) if ev.get("time") else 0
        unknown = ev.get("time") in (None, "00:00")
        if ev["date"] == day and (hour < 12 or unknown):
            return {**ev, "timing": "before the open" if not unknown else "that day"}
        if prev_day and ev["date"] == prev_day and (hour >= 12 or unknown):
            return {**ev, "timing": f"after the close on {fmt_day(prev_day)}" if not unknown else f"on {fmt_day(prev_day)}"}
        if prev_day and prev_day < ev["date"] < day:  # weekend / holiday report
            return {**ev, "timing": f"on {fmt_day(ev['date'])}"}
    return None


# ------------------------------------------------------------------ move detection
def fmt_day(d: str) -> str:
    dt = datetime.fromisoformat(d)
    return f"{dt.strftime('%a')}, {dt.strftime('%b')} {dt.day}"


def pct(x, d=1):
    return f"{'+' if x > 0 else '−' if x < 0 else ''}{abs(x) * 100:.{d}f}%"


def detect_moves(closes: pd.Series, volumes: pd.Series | None) -> list[dict]:
    """Significant daily moves in a close series (index = 'YYYY-MM-DD')."""
    closes = closes.dropna()
    rets = closes.pct_change()
    sigma = rets.rolling(60, min_periods=20).std().shift(1)
    vol_avg = volumes.rolling(50, min_periods=10).mean().shift(1) if volumes is not None else None
    out = []
    dates = list(closes.index)
    for i, d in enumerate(dates[1:], start=1):
        r = rets.iloc[i]
        if r is None or math.isnan(r) or abs(r) < MOVE_MIN:
            continue
        s = sigma.iloc[i]
        if not (abs(r) >= MOVE_BIG or (s and not math.isnan(s) and abs(r) >= MOVE_SIGMA * s)):
            continue
        rv = None
        if volumes is not None and d in volumes.index and vol_avg is not None:
            v, a = volumes.get(d), vol_avg.get(d)
            if v and a and not math.isnan(v) and not math.isnan(a) and a > 0:
                rv = round(float(v / a), 2)
        out.append({"date": d, "prev_date": dates[i - 1], "ret": float(r),
                    "sigma": None if s is None or math.isnan(s) else float(s), "rel_volume": rv})
    return out


def day_return(series: pd.Series | None, day: str) -> float | None:
    if series is None or day not in series.index:
        return None
    i = series.index.get_loc(day)
    if i == 0:
        return None
    a, b = series.iloc[i - 1], series.iloc[i]
    if a is None or b is None or math.isnan(a) or math.isnan(b) or a == 0:
        return None
    return float(b / a - 1)


def explain(t: str, name: str, mv: dict, mkt: float | None, sec: float | None, sec_etf: str | None,
            sector: str, earn: dict | None, headlines: list[dict], partial: bool,
            bench_label: str = "market", searched: bool = True) -> tuple[str, list[str], str]:
    r = mv["ret"]
    up = r > 0
    size = f"{abs(r) * 100:.1f}%"
    s = f"{t} is {'up' if up else 'down'} {size} today" if partial else f"{t} {'rose' if up else 'fell'} {size} on {fmt_day(mv['date'])}"
    rv = mv.get("rel_volume")
    if rv and rv >= 1.5:
        s += f" on {rv:.1f}× its normal volume{' so far' if partial else ''}"
    s += "."

    def moved(x):
        return f"{'up' if x >= 0 else 'down'} {abs(x) * 100:.1f}%"

    # market / sector context
    ctx = []
    if mkt is not None:
        ctx.append(f"the {bench_label} was {moved(mkt)}")
    if sec is not None and sec_etf:
        ctx.append(f"{sector.lower()} ({sec_etf}) {'was ' if not ctx else ''}{moved(sec)}")
    ref = sec if sec is not None else mkt
    kind = "company"
    if ref is not None and ctx:
        excess = r - ref
        if abs(ref) >= 0.015 and abs(excess) < abs(r) * 0.4 and (ref > 0) == up:
            kind = "market"
            s += f" This was mostly a broad move: {' and '.join(ctx)}."
        else:
            s += (f" {'Today' if partial else 'That day'} {' and '.join(ctx)}, so roughly {abs(excess) * 100:.0f} points of the "
                  f"{'gain' if up else 'drop'} were specific to {name}.")

    # catalysts
    cats: list[str] = []
    if earn:
        cats.append("earnings")
        e = f" {name} reported earnings {earn['timing']}"
        est, act = earn.get("eps_est"), earn.get("eps_act")
        if act is not None and est is not None:
            res = "beating" if act > est else "missing" if act < est else "matching"
            e += f", {res} estimates (EPS ${act:.2f} vs ${est:.2f} expected"
            if earn.get("surprise") is not None and res != "matching":
                e += f", a {abs(earn['surprise']):.1f}% {'beat' if act > est else 'miss'}"
            e += ")"
        s += e + "."
        if act is not None and est is not None and act != est and (act > est) != up:
            s += " The stock moved against the EPS result, which usually means guidance, margins or revenue drove the reaction."
    text = " ".join(h["title"] for h in headlines)
    counts: dict[str, int] = {}
    for h in headlines:
        for c in catalysts_in(h["title"]):
            counts[c] = counts.get(c, 0) + 1
    for c, _ in sorted(counts.items(), key=lambda kv: -kv[1]):
        if c not in cats:
            cats.append(c)
    themes = [CATALYST_LABEL[c] for c in cats if c != "earnings" or not earn]
    if headlines and themes:
        s += f" Headlines around the move point to {', '.join(themes[:3])}."
    if earn and re.search(r"\b(guidance|outlook|forecast|investment year)\b", text, re.I):
        s += " Several headlines mention guidance or outlook."
    if not headlines and kind == "company" and not earn:
        s += (" No matching headlines found; check SEC filings or search the news." if searched
              else " Headlines haven't been searched yet; they'll appear after a later update.")
    return s, cats[:4], kind


# ------------------------------------------------------------------ main entry
def update_news(universe: list[dict], sym: dict, frames: dict, quotes_by_t: dict, settings: dict,
                meta: dict, live: dict, today: str | None) -> dict:
    """frames: Yahoo symbol -> daily DataFrame. live: ticker -> latest intraday price (or None)."""
    google_budget = int(os.environ.get("NEWS_BACKFILL_MAX") or GOOGLE_MAX_PER_RUN)
    news = read_json(DATA / "news.json", {"fetched": {}, "items": {}})
    moves_old = read_json(DATA / "moves.json", {"moves": {}})
    now = datetime.now(timezone.utc)
    cutoff = (now - timedelta(days=NEWS_KEEP_DAYS)).isoformat()
    sector_etfs = settings.get("sector_etfs") or {}
    bench = settings.get("benchmark") or "^RUA"

    def close_series(s):
        fr = frames.get(s)
        if fr is None or fr.empty:
            return None, None
        c = fr["Close"].astype(float)
        v = fr["Volume"].astype(float) if "Volume" in fr else None
        return c, v

    bench_c, _ = close_series(sym.get(bench, bench))
    if bench_c is not None and today and today not in bench_c.dropna().index and quotes_by_t.get(bench, {}).get("price"):
        bench_c = bench_c.copy()
        bench_c.loc[today] = quotes_by_t[bench]["price"]

    etf_c = {}
    for sec_name, etf in sector_etfs.items():
        c, _ = close_series(etf)
        if c is not None and today and today not in c.dropna().index and live.get(etf):
            c = c.copy()
            c.loc[today] = live[etf]
        etf_c[sec_name] = (etf, c)

    moves_out: dict[str, list] = {}
    google_used, google_blocked = 0, False
    for r in universe:
        t = r["ticker"]
        s = sym[t]
        q = quotes_by_t.get(t, {})
        name = clean_name(q.get("name"), t)

        # --- Yahoo headlines (every few hours, or now if the stock is moving)
        moving = q.get("change_pct") is not None and abs(q["change_pct"]) >= MOVE_MIN * 100
        last = news["fetched"].get(t)
        if moving or not last or (now - datetime.fromisoformat(last)).total_seconds() > YAHOO_NEWS_EVERY_H * 3600:
            try:
                fresh = yahoo_news(s)
                have = {norm_title(i["title"]) for i in news["items"].get(t, [])}
                news["items"][t] = [i for i in fresh if norm_title(i["title"]) not in have] + news["items"].get(t, [])
                news["fetched"][t] = now.isoformat(timespec="seconds")
                time.sleep(0.3)
            except Exception as e:
                print(f"yahoo news {t}: {e}", file=sys.stderr)
        news["items"][t] = sorted(
            [i for i in news["items"].get(t, []) if (i.get("time") or "") >= cutoff],
            key=lambda i: i.get("time") or "", reverse=True)[:40]

        # --- detect moves
        c, v = close_series(s)
        if c is None:
            continue
        c = c.dropna()
        partial_day = None
        if today and today not in c.index and live.get(t):
            c = c.copy()
            c.loc[today] = live[t]
            partial_day = today
        since = c.index[-LOOKBACK_DAYS] if len(c) > LOOKBACK_DAYS else c.index[0]
        found = [m for m in detect_moves(c, v) if m["date"] >= since]
        old = {m["date"]: m for m in moves_old.get("moves", {}).get(t, [])}
        earnings = meta.get(s, {}).get("earnings") or {}
        sec_etf, sec_c = etf_c.get(r.get("sector"), (None, None))

        recs = []
        for mv in reversed(found):  # newest first, so the search budget goes to recent moves
            d = mv["date"]
            partial = d == partial_day
            prev = old.get(d, {})
            headlines = prev.get("headlines")
            checked = prev.get("news_checked")
            stale = partial or (d >= (now - timedelta(days=3)).strftime("%Y-%m-%d")
                                and (not checked or (now - datetime.fromisoformat(checked)).total_seconds() > 6 * 3600))
            if (headlines is None or stale) and google_used < google_budget and not google_blocked:
                pool = list(news["items"].get(t, []))
                try:
                    pool += google_news(name, t, mv["prev_date"], d)
                    google_used += 1
                    time.sleep(2.0)
                    checked = now.isoformat(timespec="seconds")
                except requests.HTTPError as e:
                    if e.response is not None and e.response.status_code == 429:
                        google_blocked = True  # rate-limited: try again next run
                        print("google news: rate-limited, pausing searches until next run", file=sys.stderr)
                    else:
                        print(f"google news {t} {d}: {e}", file=sys.stderr)
                except Exception as e:
                    print(f"google news {t} {d}: {e}", file=sys.stderr)
                headlines = rank_headlines(pool, name, t, 1 if mv["ret"] > 0 else -1, mv["prev_date"], d) or (headlines or [])
            else:  # re-apply the current filters to cached headlines plus newer Yahoo items
                headlines = rank_headlines((headlines or []) + news["items"].get(t, []), name, t,
                                           1 if mv["ret"] > 0 else -1, mv["prev_date"], d)
            mkt = day_return(bench_c, d)
            sec = day_return(sec_c, d) if sec_c is not None else None
            earn = earnings_for_day(earnings, d, mv["prev_date"])
            summary, cats, kind = explain(t, name, mv, mkt, sec, sec_etf, r.get("sector") or "sector", earn, headlines,
                                          partial, settings.get("benchmark_label") or bench, searched=bool(checked))
            recs.append({
                "date": d, "pct": round(mv["ret"] * 100, 2), "partial": partial,
                "sigma": round(mv["sigma"] * 100, 2) if mv.get("sigma") else None,
                "rel_volume": mv.get("rel_volume"),
                "market_pct": None if mkt is None else round(mkt * 100, 2),
                "sector_pct": None if sec is None else round(sec * 100, 2), "sector_etf": sec_etf,
                "earnings": earn, "catalysts": cats, "kind": kind, "summary": summary,
                "headlines": headlines, "news_checked": checked,
            })
        moves_out[t] = recs  # newest first

    news_out = {"fetched": news["fetched"], "items": news["items"]}
    (DATA / "news.json").write_text(json.dumps(news_out, separators=(",", ":")))
    moves = {"updated_at": now.isoformat(timespec="seconds"),
             "rule": f"daily move ≥{MOVE_MIN:.0%} and (≥{MOVE_BIG:.0%} or ≥{MOVE_SIGMA}× the stock's typical daily move)",
             "moves": moves_out}
    (DATA / "moves.json").write_text(json.dumps(moves, separators=(",", ":")))
    n = sum(len(v) for v in moves_out.values())
    print(f"news: {sum(len(v) for v in news['items'].values())} headlines; {n} significant moves; {google_used} Google News searches")
    return moves
