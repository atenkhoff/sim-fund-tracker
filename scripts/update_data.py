"""Fetch free price data from Yahoo Finance (via yfinance) and write JSON for the site.

Outputs (all under data/):
  quotes.json    latest price + stats for every ticker (rewritten every run)
  intraday.json  today's 5-minute prices (rewritten every run)
  history.json   daily closes, ~2 years (rewritten only when a new trading day completes)
  meta.json      company name / sector / P/E etc., refreshed at most once per day

Run locally:  python scripts/update_data.py
"""
from __future__ import annotations

import csv
import json
import math
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
import yfinance as yf

sys.path.insert(0, str(Path(__file__).resolve().parent))
import news  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
ET = ZoneInfo("America/New_York")


def load_settings() -> dict:
    return json.loads((ROOT / "config" / "settings.json").read_text())


def load_universe() -> list[dict]:
    with open(ROOT / "config" / "universe.csv", newline="") as f:
        rows = [
            {k: (v or "").strip() for k, v in r.items()}
            for r in csv.DictReader(f)
            if (r.get("ticker") or "").strip()
        ]
    for r in rows:
        r["ticker"] = r["ticker"].upper()
    return rows


def read_json(path: Path, default):
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def write_json(path: Path, obj) -> bool:
    """Write compact JSON; return True if the file content changed."""
    text = json.dumps(obj, separators=(",", ":"), allow_nan=False)
    if path.exists() and path.read_text() == text:
        return False
    path.write_text(text)
    return True


def num(x, digits=4):
    """Convert to a JSON-safe rounded float, or None."""
    try:
        f = float(x)
    except (TypeError, ValueError):
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    return round(f, digits)


def yahoo_symbol(t: str) -> str:
    # Yahoo uses '-' for share classes (BRK.B -> BRK-B)
    return t.replace(".", "-")


def frame_for(df: pd.DataFrame, sym: str, n_syms: int) -> pd.DataFrame | None:
    if df is None or df.empty:
        return None
    if isinstance(df.columns, pd.MultiIndex):
        if sym not in df.columns.get_level_values(0):
            return None
        sub = df[sym]
    else:
        sub = df if n_syms == 1 else None
    if sub is None:
        return None
    return sub.dropna(how="all")


def download(symbols: list[str], **kw) -> pd.DataFrame:
    for attempt in range(3):
        try:
            return yf.download(
                symbols, group_by="ticker", auto_adjust=False, progress=False,
                threads=True, **kw,
            )
        except Exception as e:  # network / rate limit
            print(f"download attempt {attempt + 1} failed: {e}", file=sys.stderr)
            time.sleep(5 * (attempt + 1))
    return pd.DataFrame()


# ---------------------------------------------------------------- history
def build_history(symbols: list[str], period: str, old: dict) -> tuple[dict, dict]:
    """Returns (history_json, per_symbol_daily_frames). Only completed days are kept."""
    df = download(symbols, period=period, interval="1d")
    frames, closes, all_dates = {}, {}, set()
    for s in symbols:
        sub = frame_for(df, s, len(symbols))
        if sub is None or "Close" not in sub:
            continue
        sub.index = pd.to_datetime(sub.index).strftime("%Y-%m-%d")
        frames[s] = sub  # raw rows (today's row may have a blank Close)
        done = sub[sub["Close"].notna()]
        if done.empty:
            continue
        closes[s] = done["Close"]
        all_dates.update(done.index)

    dates = sorted(all_dates)
    # Yahoo fills the official close late; drop a trailing day most tickers lack
    while dates and sum(dates[-1] in c.index for c in closes.values()) < len(closes) / 2:
        dates.pop()
    hist = {"dates": dates, "close": {}}
    for s in symbols:
        if s in closes:
            ser = closes[s].reindex(dates)
            hist["close"][s] = [num(v, 4) for v in ser]
        elif s in old.get("close", {}) and old.get("dates"):
            # keep previous data for a symbol that failed this run
            prev = dict(zip(old["dates"], old["close"][s]))
            hist["close"][s] = [prev.get(d) for d in dates]
    return hist, frames


# ---------------------------------------------------------------- intraday
def build_intraday(symbols: list[str], period: str = "1d", interval: str = "5m") -> dict:
    df = download(symbols, period=period, interval=interval, prepost=False)
    out = {"date": None, "t": [], "price": {}}
    if df is None or df.empty:
        return out
    idx = pd.to_datetime(df.index)
    if idx.tz is None:
        idx = idx.tz_localize("UTC")
    out["date"] = idx[-1].tz_convert(ET).strftime("%Y-%m-%d")
    out["t"] = [int(ts.timestamp() * 1000) for ts in idx]
    df.index = idx
    for s in symbols:
        sub = frame_for(df, s, len(symbols))
        if sub is None or "Close" not in sub:
            continue
        ser = sub["Close"].reindex(idx).ffill()  # fill skipped bars
        if ser.notna().any():
            out["price"][s] = [num(v, 4) for v in ser]
    return out


# ---------------------------------------------------------------- meta (once per day)
META_KEYS = {
    "name": ("shortName", "longName"),
    "yahoo_sector": ("sector",),
    "industry": ("industry",),
    "market_cap": ("marketCap",),
    "pe": ("trailingPE",),
    "fwd_pe": ("forwardPE",),
    "div_yield": ("dividendYield",),
    "beta": ("beta",),
    "avg_volume": ("averageVolume",),
    "exchange": ("fullExchangeName", "exchange"),
    "currency": ("currency",),
    "website": ("website",),
    "summary": ("longBusinessSummary",),
}


def refresh_meta(symbols: list[str], old: dict, stock_syms: set[str] = frozenset()) -> dict:
    today = datetime.now(ET).strftime("%Y-%m-%d")
    meta = {s: old[s] for s in symbols if s in old}  # drop removed tickers
    for s in symbols:
        if meta.get(s, {}).get("fetched") == today:
            continue
        try:
            info = yf.Ticker(s).info or {}
        except Exception as e:
            print(f"info {s} failed: {e}", file=sys.stderr)
            continue
        rec = {"fetched": today}
        for key, srcs in META_KEYS.items():
            val = next((info.get(k) for k in srcs if info.get(k) not in (None, "")), None)
            if isinstance(val, (int, float)):
                val = num(val, 4)
            if key == "summary" and isinstance(val, str) and len(val) > 900:
                val = val[:900].rsplit(" ", 1)[0] + "…"
            rec[key] = val
        if s in stock_syms:
            try:
                rec["earnings"] = news.fetch_earnings(s)
            except Exception as e:
                print(f"earnings {s} failed: {e}", file=sys.stderr)
                rec["earnings"] = (meta.get(s) or {}).get("earnings")
        meta[s] = rec
        time.sleep(0.4)  # be polite to Yahoo
    return meta


# ---------------------------------------------------------------- main
def main() -> int:
    DATA.mkdir(exist_ok=True)
    settings = load_settings()
    universe = load_universe()
    bench = settings.get("benchmark") or "^RUA"
    tickers = [r["ticker"] for r in universe]
    etfs = [e for e in dict.fromkeys((settings.get("sector_etfs") or {}).values()) if e]
    sym = {t: yahoo_symbol(t) for t in tickers + [bench] + etfs}
    symbols = list(dict.fromkeys(sym.values()))

    old_hist = read_json(DATA / "history.json", {})
    # history.json is keyed by the site's ticker, frames by Yahoo symbol
    old_hist_sym = {"dates": old_hist.get("dates", []),
                    "close": {sym.get(t, t): v for t, v in old_hist.get("close", {}).items()}}
    hist_sym, frames = build_history(symbols, settings.get("history_period", "2y"), old_hist_sym)
    hist = {"dates": hist_sym["dates"],
            "close": {t: hist_sym["close"][s] for t, s in sym.items() if s in hist_sym["close"]}}
    if not hist["dates"] and old_hist.get("dates"):
        hist = old_hist  # total failure: keep yesterday's file
    hist_changed = write_json(DATA / "history.json", hist)

    intra_sym = build_intraday(symbols)
    intra = {"date": intra_sym["date"], "t": intra_sym["t"],
             "price": {t: intra_sym["price"][s] for t, s in sym.items() if s in intra_sym["price"]}}
    if intra["t"]:
        write_json(DATA / "intraday.json", intra)
    else:
        intra = read_json(DATA / "intraday.json", {"date": None, "t": [], "price": {}})

    # last 5 trading days in 30-minute steps, for the 1W chart
    week_sym = build_intraday(symbols, period="5d", interval="30m")
    if week_sym["t"]:
        write_json(DATA / "week.json", {
            "t": week_sym["t"],
            "price": {t: week_sym["price"][s] for t, s in sym.items() if s in week_sym["price"]},
        })

    meta = refresh_meta(symbols, read_json(DATA / "meta.json", {}), {sym[t] for t in tickers})
    write_json(DATA / "meta.json", meta)

    # ---- quotes
    dates = hist["dates"]
    stocks, errors = [], []
    for r in universe + [{"ticker": bench, "member": "", "sector": "Benchmark"}]:
        t, s = r["ticker"], sym[r["ticker"]]
        closes = hist["close"].get(t) or []
        pairs = [(d, c) for d, c in zip(dates, closes) if c is not None]
        fr = frames.get(s)
        live = [p for p in (intra["price"].get(t) or []) if p is not None]
        live_today = bool(live) and intra.get("date") and (not pairs or intra["date"] > pairs[-1][0])

        if live_today:
            price, prev = live[-1], (pairs[-1][1] if pairs else None)
            price_date = intra["date"]
        elif pairs:
            price, price_date = pairs[-1][1], pairs[-1][0]
            prev = pairs[-2][1] if len(pairs) > 1 else None
        else:
            price = prev = price_date = None

        hi52 = lo52 = day_hi = day_lo = volume = None
        if fr is not None and not fr.empty:
            last = fr.tail(252)
            hi52, lo52 = num(last["High"].max()), num(last["Low"].min())
            if fr.index[-1] == price_date:
                day_hi, day_lo = num(fr["High"].iloc[-1]), num(fr["Low"].iloc[-1])
                volume = num(fr["Volume"].iloc[-1], 0)
        if live_today and day_hi is None:
            day_hi, day_lo = num(max(live)), num(min(live))
            if price is not None:
                hi52 = max(x for x in (hi52, price) if x is not None)
                lo52 = min(x for x in (lo52, price) if x is not None)

        m = meta.get(s, {})
        rec = {
            "ticker": t,
            "member": r.get("member", ""),
            "sector": r.get("sector") or m.get("yahoo_sector") or "Unclassified",
            "name": m.get("name") or t,
            "industry": m.get("industry"),
            "yahoo_sector": m.get("yahoo_sector"),
            "price": num(price),
            "prev_close": num(prev),
            "change": num(price - prev) if price is not None and prev else None,
            "change_pct": num((price / prev - 1) * 100) if price is not None and prev else None,
            "price_date": price_date,
            "day_high": day_hi, "day_low": day_lo, "volume": volume,
            "high_52w": hi52, "low_52w": lo52,
            "market_cap": m.get("market_cap"), "pe": m.get("pe"), "fwd_pe": m.get("fwd_pe"),
            "div_yield": m.get("div_yield"), "beta": m.get("beta"),
            "avg_volume": m.get("avg_volume"), "exchange": m.get("exchange"),
            "website": m.get("website"), "summary": m.get("summary"),
            "next_earnings": ((m.get("earnings") or {}).get("next") or {}).get("date"),
            "last_earnings": (((m.get("earnings") or {}).get("past") or [{}])[0]).get("date"),
        }
        if r["sector"] == "Benchmark":
            rec["name"] = settings.get("benchmark_label") or rec["name"]
            bench_rec = rec
            continue
        if price is None:
            errors.append(t)
        stocks.append(rec)

    old_quotes = read_json(DATA / "quotes.json", {})
    if errors and old_quotes.get("stocks"):
        prev_by_t = {q["ticker"]: q for q in old_quotes["stocks"]}
        stocks = [prev_by_t.get(q["ticker"], q) if q["price"] is None else q for q in stocks]

    quotes = {
        "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "settings": settings,
        "benchmark": bench_rec,
        "stocks": stocks,
        "errors": errors,
    }
    write_json(DATA / "quotes.json", quotes)

    # ---- news + "why it moved"
    live_day = intra.get("date") if intra.get("date") and (not dates or intra["date"] > dates[-1]) else None
    live_px = {}
    if live_day:
        for t in sym:
            px = [p for p in (intra["price"].get(t) or []) if p is not None]
            if px:
                live_px[t] = px[-1]
    try:
        news.update_news(universe, sym, frames, {q["ticker"]: q for q in stocks + [bench_rec]},
                         settings, meta, live_px, live_day)
    except Exception as e:  # never let news break the price update
        print(f"news update failed: {e}", file=sys.stderr)
    print(f"quotes: {len(stocks)} stocks, {len(errors)} without data {errors or ''}; "
          f"history {'updated' if hist_changed else 'unchanged'} ({len(dates)} days); "
          f"intraday {len(intra['t'])} bars")
    return 0


if __name__ == "__main__":
    sys.exit(main())
