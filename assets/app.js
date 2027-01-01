import { makeStore, alertHit } from "./store.js";
import { lineChart, sparkline, divergingBars, divergingColor, divergingGradient, cssVar, hideTip } from "./charts.js";

// ------------------------------------------------------------------ helpers
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const avg = (xs) => { const v = xs.filter((x) => x != null && isFinite(x)); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };

const fmtPrice = (v) => (v == null ? "—" : "$" + Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const fmtPct = (v, d = 2) => (v == null ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(d) + "%");
const fmtNum = (v, d = 2) => (v == null ? "—" : Number(v).toLocaleString("en-US", { maximumFractionDigits: d }));
const fmtBig = (v, money = true) => {
  if (v == null) return "—";
  const a = Math.abs(v), p = money ? "$" : "";
  if (a >= 1e12) return p + (v / 1e12).toFixed(2) + "T";
  if (a >= 1e9) return p + (v / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return p + (v / 1e6).toFixed(1) + "M";
  if (a >= 1e3) return p + (v / 1e3).toFixed(1) + "K";
  return p + v.toFixed(0);
};
const dir = (v) => (v == null || Math.abs(v) < 0.005 ? "flat" : v > 0 ? "up" : "down");
const delta = (v, d = 2) => {
  const c = dir(v);
  const arrow = c === "up" ? "▲" : c === "down" ? "▼" : "";
  return `<span class="${c} num">${arrow ? arrow + " " : ""}${fmtPct(v, d).replace(/^[+−]/, "")}</span>`;
};
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const parseD = (s) => { const [y, m, d] = s.split("-").map(Number); return { y, m, d }; };
const fmtDate = (s) => { if (!s) return "—"; const { y, m, d } = parseD(s); return `${MONTHS[m - 1]} ${d}, ${y}`; };
const fmtDateShort = (s) => { const { m, d } = parseD(s); return `${MONTHS[m - 1]} ${d}`; };
const fmtMonth = (s) => { const { y, m } = parseD(s); return `${MONTHS[m - 1]} ’${String(y).slice(2)}`; };
const etTime = (ms) => new Date(ms).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
const timeAgo = (iso) => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
const when = (iso) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const ymd = (dt) => dt.toISOString().slice(0, 10);

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.h); toast.h = setTimeout(() => (t.hidden = true), 2600);
}

// ------------------------------------------------------------------ state
const PERIODS = [
  { id: "1D", label: "1D", long: "today" },
  { id: "1W", label: "1W", long: "1 week" },
  { id: "1M", label: "1M", long: "1 month" },
  { id: "3M", label: "3M", long: "3 months" },
  { id: "6M", label: "6M", long: "6 months" },
  { id: "YTD", label: "YTD", long: "year to date" },
  { id: "1Y", label: "1Y", long: "1 year" },
  { id: "SEM", label: "Inception", long: "since inception" },
];
const CHART_RANGES = ["1D", "1W", "1M", "3M", "6M", "YTD", "1Y", "2Y", "SEM"];
const TAGS = ["note", "thesis", "earnings", "news", "valuation", "risk"];
const KIND_LABEL = { above: "Price rises above", below: "Price falls below", day_up: "Up today by at least", day_down: "Down today by at least" };

const S = {
  store: makeStore(),
  quotes: null, hist: null, intra: null, bench: null,
  byT: {}, members: [], sectors: [], dateIdx: new Map(),
  notes: [], alerts: [],
  member: "", period: localStorage.getItem("simfund.period") || null,
  sort: JSON.parse(localStorage.getItem("simfund.sort") || '{"key":"ticker","dir":1}'),
  search: "", sector: "", noteTag: "", chartRange: localStorage.getItem("simfund.range") || "6M",
  compare: false,
};
const settings = () => S.quotes?.settings || {};
const asOf = () => S.bench?.price_date || S.hist?.dates?.at(-1);
const inception = () => settings().inception_date;
const semStarted = () => inception() && asOf() >= inception();
const benchName = () => settings().benchmark_label || S.bench?.ticker || "Benchmark";
const visible = () => S.quotes.stocks.filter((q) => !S.member || q.member === S.member);
const visibleSet = () => new Set(visible().map((q) => q.ticker));

// ------------------------------------------------------------------ period math
function targetDate(id) {
  const ref = asOf();
  if (!ref) return null;
  const d = new Date(ref + "T12:00:00Z");
  switch (id) {
    case "1W": d.setUTCDate(d.getUTCDate() - 7); return ymd(d);
    case "1M": d.setUTCMonth(d.getUTCMonth() - 1); return ymd(d);
    case "3M": d.setUTCMonth(d.getUTCMonth() - 3); return ymd(d);
    case "6M": d.setUTCMonth(d.getUTCMonth() - 6); return ymd(d);
    case "1Y": d.setUTCFullYear(d.getUTCFullYear() - 1); return ymd(d);
    case "2Y": return "0000-00-00";
    case "YTD": return `${d.getUTCFullYear() - 1}-12-31`;
    case "SEM": return inception();
  }
  return null;
}
// index of the last trading day on/before date
function idxOnOrBefore(date) {
  const ds = S.hist.dates;
  let lo = 0, hi = ds.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (ds[mid] <= date) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}
function baseIdx(ticker, id) {
  const closes = S.hist.close[ticker] || [];
  let i = id === "2Y" ? 0 : idxOnOrBefore(targetDate(id));
  if (id === "2Y") { while (i < closes.length && closes[i] == null) i++; return i < closes.length ? i : -1; }
  while (i >= 0 && closes[i] == null) i--;
  return i;
}
function periodReturn(q, id) {
  if (!q || q.price == null) return null;
  if (id === "1D") return q.change_pct;
  if (id === "SEM" && !semStarted()) return null;
  const i = baseIdx(q.ticker, id);
  if (i < 0) return null;
  const base = S.hist.close[q.ticker][i];
  return base ? (q.price / base - 1) * 100 : null;
}
// closes from the period start to now (plus today's live price if newer)
function seriesFor(q, id) {
  if (id === "1D") return (S.intra?.price?.[q.ticker] || []).slice();
  const closes = S.hist.close[q.ticker] || [];
  const i = baseIdx(q.ticker, id);
  if (i < 0) return [];
  const vals = closes.slice(i);
  if (q.price != null && q.price_date > S.hist.dates.at(-1)) vals.push(q.price);
  return vals;
}
function chartDates(q, id) {
  const i = baseIdx(q.ticker, id);
  if (i < 0) return [];
  const ds = S.hist.dates.slice(i);
  if (q.price != null && q.price_date > S.hist.dates.at(-1)) ds.push(q.price_date);
  return ds;
}

// ------------------------------------------------------------------ data loading
async function getJSON(path) {
  const r = await fetch(`${path}?v=${Math.floor(Date.now() / 60000)}`);
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}
async function loadPrices() {
  const [quotes, hist, intra, news, moves, week] = await Promise.all([
    getJSON("data/quotes.json"), getJSON("data/history.json"),
    getJSON("data/intraday.json").catch(() => ({ t: [], price: {} })),
    getJSON("data/news.json").catch(() => ({ items: {} })),
    getJSON("data/moves.json").catch(() => ({ moves: {} })),
    getJSON("data/week.json").catch(() => ({ t: [], price: {} })),
  ]);
  S.quotes = quotes; S.hist = hist; S.intra = intra; S.bench = quotes.benchmark;
  S.news = news.items || {}; S.moves = moves.moves || {}; S.moveRule = moves.rule; S.week = week;
  S.byT = Object.fromEntries(quotes.stocks.map((q) => [q.ticker, q]));
  if (S.bench) S.byT[S.bench.ticker] = S.bench;
  S.members = [...new Set(quotes.stocks.map((q) => q.member).filter(Boolean))].sort();
  S.sectors = [...new Set(quotes.stocks.map((q) => q.sector))];
  if (!S.period || (S.period === "SEM" && !semStarted())) S.period = semStarted() ? "SEM" : "1M";
  if (S.chartRange === "SEM" && !semStarted()) S.chartRange = "6M";
}
async function loadShared() {
  try {
    [S.notes, S.alerts] = await Promise.all([S.store.listNotes(), S.store.listAlerts()]);
  } catch (e) {
    console.error(e);
    showBanner(`Couldn't reach Supabase (${esc(e.message)}). Notes and alerts may be out of date.`);
  }
  if (!S.store.shared) await evaluateLocalAlerts();
}
// In browser-only mode there is no GitHub Action watching, so check alerts here.
async function evaluateLocalAlerts() {
  for (const a of S.alerts.filter((x) => x.active)) {
    const q = S.byT[a.ticker];
    if (alertHit(a, q)) {
      const upd = await S.store.updateAlert(a.id, { active: false, triggered_at: new Date().toISOString(), triggered_price: q.price, acknowledged: false });
      Object.assign(a, upd);
    }
  }
}
function showBanner(html) { const b = $("#banner"); b.innerHTML = html; b.hidden = false; }

// ------------------------------------------------------------------ header
function renderHeader() {
  const sel = $("#member-select");
  sel.innerHTML = `<option value="">Everyone (all ${S.quotes.stocks.length})</option>` +
    S.members.map((m) => `<option value="${esc(m)}">${esc(m)} (${S.quotes.stocks.filter((q) => q.member === m).length})</option>`).join("");
  sel.value = S.member;
  const title = settings().site_title || "SIM Fund Tracker";
  $("#site-title").textContent = title;
  document.title = title;
  updateBadge();
  const lastT = S.intra?.t?.length ? S.intra.t[S.intra.t.length - 1] : null;
  const priceWhen = lastT && S.intra.date === asOf() ? `${fmtDate(asOf())}, ${etTime(lastT)} ET` : fmtDate(asOf());
  $("#updated").innerHTML = `Prices as of ${priceWhen} · data refreshed ${timeAgo(S.quotes.updated_at)}` +
    (S.quotes.errors?.length ? ` · <span class="down">no fresh data for ${esc(S.quotes.errors.join(", "))}</span>` : "");
}
function updateBadge() {
  const vis = visibleSet();
  const n = S.alerts.filter((a) => a.triggered_at && !a.acknowledged && vis.has(a.ticker)).length;
  const b = $("#alert-badge");
  b.textContent = n; b.hidden = !n;
}
function setMember(m) {
  S.member = m;
  localStorage.setItem("simfund.member", m);
  const url = new URL(location.href);
  if (m) url.searchParams.set("m", m); else url.searchParams.delete("m");
  history.replaceState(null, "", url);
  S.sector = "";
  renderHeader();
  render();
}

// ------------------------------------------------------------------ shared bits
function periodSeg(current, { ids = PERIODS.map((p) => p.id), labels = {} } = {}) {
  return `<div class="seg" role="group" aria-label="Period">` + ids.map((id) => {
    const p = PERIODS.find((x) => x.id === id) || { label: id };
    const disabled = id === "SEM" && !semStarted();
    const title = id === "SEM" ? `Since the portfolio was seeded on ${fmtDate(inception())}${disabled ? " (not yet)" : ""}` : "";
    return `<button data-period="${id}" class="${id === current ? "on" : ""}" ${disabled ? "disabled" : ""} title="${esc(title)}">${labels[id] || p.label}</button>`;
  }).join("") + `</div>`;
}
const periodLong = (id) => (id === "SEM" ? `since inception (${fmtDateShort(inception())})` : PERIODS.find((p) => p.id === id)?.long || id);
const pageTitle = () => (S.member ? `${S.member}’s stocks` : "Team portfolio");
const noteCounts = () => S.notes.reduce((m, n) => ((m[n.ticker] = (m[n.ticker] || 0) + 1), m), {});
const memberOptions = (selected) => S.members.map((m) => `<option ${m === selected ? "selected" : ""}>${esc(m)}</option>`).join("");

// ------------------------------------------------------------------ portfolio view
function rowsData() {
  const nc = noteCounts();
  const benchRet = periodReturn(S.bench, S.period);
  const activeAlerts = new Set(S.alerts.filter((a) => a.active).map((a) => a.ticker));
  const hitAlerts = new Set(S.alerts.filter((a) => a.triggered_at && !a.acknowledged).map((a) => a.ticker));
  return visible().map((q) => {
    const ret = periodReturn(q, S.period);
    const pos52 = q.high_52w != null && q.low_52w != null && q.price != null && q.high_52w > q.low_52w
      ? (q.price - q.low_52w) / (q.high_52w - q.low_52w) : null;
    return { q, ret, rel: ret != null && benchRet != null ? ret - benchRet : null, pos52, notes: nc[q.ticker] || 0,
      watching: activeAlerts.has(q.ticker), hit: hitAlerts.has(q.ticker) };
  });
}
function sortRows(rows) {
  const { key, dir: d } = S.sort;
  const get = {
    ticker: (r) => r.q.ticker, member: (r) => r.q.member, sector: (r) => r.q.sector, price: (r) => r.q.price,
    day: (r) => r.q.change_pct, period: (r) => r.ret, rel: (r) => r.rel, pos52: (r) => r.pos52, notes: (r) => r.notes,
    cap: (r) => r.q.market_cap,
  }[key] || ((r) => r.q.ticker);
  return rows.sort((a, b) => {
    const x = get(a), y = get(b);
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    return (typeof x === "string" ? x.localeCompare(y) : x - y) * d;
  });
}
function filteredRows() {
  const s = S.search.trim().toLowerCase();
  return sortRows(rowsData().filter((r) =>
    (!S.sector || r.q.sector === S.sector) &&
    (!s || r.q.ticker.toLowerCase().includes(s) || (r.q.name || "").toLowerCase().includes(s) || (r.q.member || "").toLowerCase().includes(s) || (r.q.industry || "").toLowerCase().includes(s))));
}

function renderPortfolio(app) {
  const rows = rowsData();
  const vis = visibleSet();
  const dayAvg = avg(rows.map((r) => r.q.change_pct));
  const perAvg = avg(rows.map((r) => r.ret));
  const benchRet = periodReturn(S.bench, S.period);
  const ranked = rows.filter((r) => r.ret != null).sort((a, b) => b.ret - a.ret);
  const best = ranked[0], worst = ranked[ranked.length - 1];
  const hits = S.alerts.filter((a) => a.triggered_at && !a.acknowledged && vis.has(a.ticker)).length;
  const watching = S.alerts.filter((a) => a.active && vis.has(a.ticker)).length;
  const pl = periodLong(S.period);
  const sectorsHere = [...new Set(rows.map((r) => r.q.sector))];

  app.innerHTML = `
    <div class="page-head"><h1>${esc(pageTitle())}</h1>
      <span class="sub">${rows.length} stocks · ${sectorsHere.length} sector${sectorsHere.length === 1 ? "" : "s"}</span></div>
    <div class="tiles">
      <div class="card tile"><div class="label">Average move today</div><div class="value">${delta(dayAvg)}</div>
        <div class="delta">${esc(benchName())} ${delta(S.bench?.change_pct)}</div></div>
      <div class="card tile"><div class="label">Average return, ${esc(pl)}</div><div class="value">${delta(perAvg)}</div>
        <div class="delta">${esc(benchName())} ${delta(benchRet)}${perAvg != null && benchRet != null ? ` · ${perAvg >= benchRet ? "ahead" : "behind"} by ${Math.abs(perAvg - benchRet).toFixed(2)} pts` : ""}</div></div>
      <div class="card tile"><div class="label">Best, ${esc(pl)}</div><div class="value">${best ? `<a href="#/stock/${best.q.ticker}">${best.q.ticker}</a>` : "—"}</div>
        <div class="delta">${best ? delta(best.ret) + " · " + esc(best.q.name) : ""}</div></div>
      <div class="card tile"><div class="label">Worst, ${esc(pl)}</div><div class="value">${worst ? `<a href="#/stock/${worst.q.ticker}">${worst.q.ticker}</a>` : "—"}</div>
        <div class="delta">${worst ? delta(worst.ret) + " · " + esc(worst.q.name) : ""}</div></div>
      <div class="card tile"><div class="label">Alerts</div><div class="value"><a href="#/alerts">${hits ? `<span class="down">${hits} triggered</span>` : "0 triggered"}</a></div>
        <div class="delta">${watching} watching</div></div>
    </div>
    ${recentMovesCard()}
    <div class="toolbar">
      ${periodSeg(S.period)}
      <input type="search" id="search" placeholder="Search ticker, company, analyst…" value="${esc(S.search)}" aria-label="Search">
      <select id="sector-filter" aria-label="Sector">
        <option value="">All sectors</option>
        ${sectorsHere.map((s) => `<option ${s === S.sector ? "selected" : ""}>${esc(s)}</option>`).join("")}
      </select>
      <span class="spacer"></span>
      <button class="btn ghost small" id="export">Download CSV</button>
    </div>
    <div class="card"><div class="table-wrap" id="tbl"></div></div>`;
  renderTable();

  $("#search").addEventListener("input", (e) => { S.search = e.target.value; renderTable(); });
  $("#sector-filter").addEventListener("change", (e) => { S.sector = e.target.value; renderTable(); });
  $("#export").addEventListener("click", exportCSV);
}

function renderTable() {
  const rows = filteredRows();
  const everyone = !S.member;
  const pl = PERIODS.find((p) => p.id === S.period)?.label;
  const th = (key, label, cls = "") => {
    const on = S.sort.key === key;
    return `<th data-sort="${key}" class="${cls}" aria-sort="${on ? (S.sort.dir > 0 ? "ascending" : "descending") : "none"}">${label}${on ? ` <span class="arrow">${S.sort.dir > 0 ? "↑" : "↓"}</span>` : ""}</th>`;
  };
  $("#tbl").innerHTML = `<table class="data">
    <thead><tr>
      ${th("ticker", "Stock")}${everyone ? th("member", "Analyst") : ""}${th("sector", "Sector", "hide-sm")}
      ${th("price", "Price", "r")}${th("day", "Today", "r")}${th("period", S.period === "SEM" ? `Since ${fmtDateShort(inception())}` : pl, "r")}
      ${th("rel", `vs ${esc(benchName())}`, "r hide-sm")}${th("cap", "Mkt cap", "r hide-sm")}
      ${th("pos52", "52-wk range", "hide-sm")}<th class="nosort hide-sm">Trend (${esc(pl)})</th>${th("notes", "Notes", "r")}
    </tr></thead>
    <tbody>${rows.map((r) => {
      const q = r.q;
      return `<tr data-href="#/stock/${q.ticker}">
        <td><span class="tk">${q.ticker}</span><span class="co" title="${esc(q.name)}">${esc(q.name)}</span></td>
        ${everyone ? `<td>${esc(q.member)}</td>` : ""}
        <td class="hide-sm"><span class="pill">${esc(q.sector)}</span></td>
        <td class="r num">${fmtPrice(q.price)}</td>
        <td class="r">${delta(q.change_pct)}</td>
        <td class="r">${delta(r.ret)}</td>
        <td class="r hide-sm">${r.rel == null ? "—" : `<span class="${dir(r.rel)} num">${fmtPct(r.rel, 1).replace("%", " pts")}</span>`}</td>
        <td class="r num hide-sm">${fmtBig(q.market_cap)}</td>
        <td class="hide-sm" title="52-wk low ${fmtPrice(q.low_52w)} · high ${fmtPrice(q.high_52w)}">${r.pos52 == null ? "—" :
          `<span class="r52 lo">${fmtNum(q.low_52w, 0)}</span><span class="range"><i style="left:${(r.pos52 * 100).toFixed(1)}%"></i></span><span class="r52">${fmtNum(q.high_52w, 0)}</span>`}</td>
        <td class="hide-sm">${sparkline(seriesFor(q, S.period))}</td>
        <td class="r icon-cell">${r.notes || ""}${r.hit ? ` <span class="bell" title="Alert triggered">●</span>` : r.watching ? ` <span title="Alert set">◦</span>` : ""}</td>
      </tr>`;
    }).join("") || `<tr><td colspan="11" class="empty">No stocks match.</td></tr>`}</tbody></table>`;
}

function exportCSV() {
  const rows = filteredRows();
  const head = ["Ticker", "Company", "Analyst", "Sector", "Industry", "Price", "Today %", `${S.period} %`, "Market cap", "52w low", "52w high", "P/E", "Notes"];
  const lines = [head, ...rows.map((r) => [r.q.ticker, r.q.name, r.q.member, r.q.sector, r.q.industry, r.q.price, r.q.change_pct?.toFixed(2), r.ret?.toFixed(2), r.q.market_cap, r.q.low_52w, r.q.high_52w, r.q.pe?.toFixed(1), r.notes])];
  const csv = lines.map((l) => l.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = `${(S.member || "team").toLowerCase()}-stocks-${asOf()}.csv`;
  a.click();
}

// ------------------------------------------------------------------ sectors view
function renderSectors(app) {
  const rows = rowsData();
  const bySector = {};
  for (const r of rows) (bySector[r.q.sector] ||= []).push(r);
  const benchRet = periodReturn(S.bench, S.period);
  const fmt = (v) => fmtPct(v, Math.abs(v) >= 10 ? 1 : 2);
  const sectors = Object.entries(bySector).map(([name, rs]) => {
    const rk = rs.filter((r) => r.ret != null).sort((a, b) => b.ret - a.ret);
    return { name, rs, value: avg(rs.map((r) => r.ret)), day: avg(rs.map((r) => r.q.change_pct)), best: rk[0], worst: rk[rk.length - 1] };
  }).sort((a, b) => (b.value ?? -1e9) - (a.value ?? -1e9));
  // color scale: 90th percentile of |return|, rounded up to a clean step
  const absR = rows.map((r) => Math.abs(r.ret ?? 0)).sort((a, b) => a - b);
  const p90 = absR[Math.floor(absR.length * 0.9)] || 1;
  const R = [1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50, 75, 100].find((s) => s >= p90) || 100;

  app.innerHTML = `
    <div class="page-head"><h1>Sectors</h1><span class="sub">${esc(pageTitle())} · equal-weighted, ${esc(periodLong(S.period))}</span></div>
    <div class="toolbar">${periodSeg(S.period)}</div>
    <div class="stack">
      <div class="card card-pad">
        <div class="chart-head"><h2>Average return by sector</h2><span class="chart-note">Dashed line: ${esc(benchName())} · click a bar to see those stocks</span></div>
        <div id="sector-bars"></div>
      </div>
      <div class="card card-pad">
        <div class="chart-head"><h2>Every stock, grouped by sector</h2>${divergingGradient(R, (v) => fmtPct(v, 0))}</div>
        ${sectors.map((s) => `<div class="heat-sector">
          <div class="heat-head"><h3>${esc(s.name)}</h3><span class="muted">${s.rs.length} stock${s.rs.length === 1 ? "" : "s"} · avg ${delta(s.value)} · today ${delta(s.day)}</span></div>
          <div class="heat-grid">${s.rs.sort((a, b) => (b.ret ?? -1e9) - (a.ret ?? -1e9)).map((r) => {
            const c = divergingColor(r.ret, R);
            return `<a class="heat-tile" href="#/stock/${r.q.ticker}" style="background:${c.bg};color:${c.fg}" title="${esc(r.q.name)}">
              <span class="t">${r.q.ticker}</span><span class="v">${r.ret == null ? "—" : (r.ret >= 0 ? "▲ " : "▼ ") + fmtPct(r.ret, 1).replace(/^[+−]/, "")}</span>
              ${S.member ? "" : `<span class="m">${esc(r.q.member)}</span>`}</a>`;
          }).join("")}</div></div>`).join("")}
      </div>
    </div>`;

  divergingBars($("#sector-bars"), sectors.map((s) => ({
    label: `${s.name} (${s.rs.length})`, value: s.value, name: s.name,
    tip: `<b>${esc(s.name)}</b><div class="tt-row">Average: <b>${fmtPct(s.value)}</b></div><div class="tt-row">${s.rs.length} stocks</div>` +
      (s.best ? `<div class="tt-row">Best: ${s.best.q.ticker} ${fmtPct(s.best.ret)}</div><div class="tt-row">Worst: ${s.worst.q.ticker} ${fmtPct(s.worst.ret)}</div>` : ""),
  })), {
    fmt, ref: { value: benchRet, label: benchName() }, ariaLabel: "Average return by sector",
    onClick: (r) => { S.sector = r.name; location.hash = "#/"; },
  });
}

// ------------------------------------------------------------------ notes
function noteHTML(n, { showTicker = true } = {}) {
  return `<div class="note">
    <div class="note-meta">
      ${showTicker ? `<a class="tk" href="#/stock/${esc(n.ticker)}">${esc(n.ticker)}</a>` : ""}
      <span class="who">${esc(n.author)}</span><span class="tag ${esc(n.tag)}">${esc(n.tag)}</span>
      <span title="${esc(new Date(n.created_at).toLocaleString())}">${when(n.created_at)}</span>
      <button class="btn danger small del" data-del-note="${n.id}" title="Delete note">Delete</button>
    </div>
    <div class="note-body">${esc(n.body)}</div>
  </div>`;
}
function noteForm({ ticker } = {}) {
  const tickers = visible().map((q) => q.ticker).sort();
  const defAuthor = S.member || (ticker ? S.byT[ticker]?.member : "") || "";
  return `<form class="note-form" data-ticker="${esc(ticker || "")}">
    <div class="form-row">
      ${ticker ? "" : `<select name="ticker" required aria-label="Ticker"><option value="">Ticker…</option>${tickers.map((t) => `<option>${t}</option>`).join("")}</select>`}
      <select name="tag" aria-label="Tag">${TAGS.map((t) => `<option value="${t}">${t[0].toUpperCase() + t.slice(1)}</option>`).join("")}</select>
      <select name="author" required aria-label="Author"><option value="">Your name…</option>${memberOptions(defAuthor)}</select>
    </div>
    <textarea name="body" required maxlength="5000" placeholder="Thesis, earnings takeaways, news, risks…"></textarea>
    <div class="form-row" style="margin-top:8px"><button class="btn" type="submit">Add note</button>
      <span class="muted" style="font-size:12.5px">${S.store.shared ? "Visible to the whole team." : "Saved in this browser only until Supabase is connected."}</span></div>
  </form>`;
}
function renderNotes(app) {
  const vis = visibleSet();
  const s = S.search.trim().toLowerCase();
  const notes = S.notes.filter((n) => vis.has(n.ticker) && (!S.noteTag || n.tag === S.noteTag) &&
    (!s || n.body.toLowerCase().includes(s) || n.ticker.toLowerCase().includes(s) || n.author.toLowerCase().includes(s)));
  app.innerHTML = `
    <div class="page-head"><h1>Notes</h1><span class="sub">${esc(pageTitle())} · ${notes.length} note${notes.length === 1 ? "" : "s"}</span></div>
    <div class="grid-2" style="margin-top:14px">
      <div class="card card-pad">
        <div class="toolbar" style="margin-top:0">
          <div class="seg">${["", ...TAGS].map((t) => `<button data-tag="${t}" class="${t === S.noteTag ? "on" : ""}">${t ? t[0].toUpperCase() + t.slice(1) : "All"}</button>`).join("")}</div>
          <input type="search" id="note-search" placeholder="Search notes…" value="${esc(S.search)}">
        </div>
        ${notes.map((n) => noteHTML(n)).join("") || `<div class="empty">No notes yet. Add the first one →</div>`}
      </div>
      <div class="card card-pad"><h2>Add a note</h2>${noteForm()}</div>
    </div>`;
  $("#note-search").addEventListener("change", (e) => { S.search = e.target.value; render(); });
}

// ------------------------------------------------------------------ alerts
function alertText(a) {
  const th = a.kind === "above" || a.kind === "below" ? fmtPrice(a.threshold) : `${fmtNum(a.threshold)}%`;
  return `${KIND_LABEL[a.kind]} ${th}`;
}
function alertRow(a, mode) {
  const q = S.byT[a.ticker];
  let status = "";
  if (mode === "hit") status = `<span class="status-dot down">Triggered</span> <span class="when">${when(a.triggered_at)} at ${fmtPrice(a.triggered_price)}</span>`;
  else if (mode === "active" && q) {
    if (a.kind === "above" || a.kind === "below") {
      const away = ((Number(a.threshold) / q.price) - 1) * 100;
      status = `<span class="when">now ${fmtPrice(q.price)} · ${Math.abs(away).toFixed(1)}% away</span>`;
    } else status = `<span class="when">today ${fmtPct(q.change_pct)}</span>`;
  } else if (mode === "past") status = `<span class="when">triggered ${when(a.triggered_at)} at ${fmtPrice(a.triggered_price)}</span>`;
  const actions = {
    hit: `<button class="btn ghost small" data-ack="${a.id}">Dismiss</button><button class="btn ghost small" data-rearm="${a.id}">Re-arm</button>`,
    active: `<button class="btn danger small" data-del-alert="${a.id}">Delete</button>`,
    past: `<button class="btn ghost small" data-rearm="${a.id}">Re-arm</button><button class="btn danger small" data-del-alert="${a.id}">Delete</button>`,
  }[mode];
  return `<div class="alert-row ${mode === "hit" ? "hit" : ""}">
    <div class="what"><a class="tk" href="#/stock/${esc(a.ticker)}">${esc(a.ticker)}</a> ${esc(alertText(a))}
      <div class="when">${esc(a.member)}${a.notify_email ? " · email" : ""}${a.comment ? ` · “${esc(a.comment)}”` : ""}</div></div>
    <div>${status}</div><div style="display:flex;gap:6px">${actions}</div>
  </div>`;
}
function alertForm({ ticker } = {}) {
  const tickers = visible().map((q) => q.ticker).sort();
  const owner = S.member || (ticker ? S.byT[ticker]?.member : "") || "";
  return `<form class="alert-form" data-ticker="${esc(ticker || "")}">
    <div class="form-row">
      ${ticker ? "" : `<select name="ticker" required aria-label="Ticker"><option value="">Ticker…</option>${tickers.map((t) => `<option>${t}</option>`).join("")}</select>`}
      <select name="kind" aria-label="Condition">${Object.entries(KIND_LABEL).map(([k, l]) => `<option value="${k}">${l}</option>`).join("")}</select>
      <input name="threshold" type="number" step="any" min="0.01" required placeholder="${ticker && S.byT[ticker]?.price ? S.byT[ticker].price.toFixed(2) : "Value"}" style="width:110px" aria-label="Threshold">
      <span class="muted kind-unit">$</span>
    </div>
    <div class="form-row">
      <select name="member" required aria-label="Owner"><option value="">Who gets it…</option>${memberOptions(owner)}</select>
      <input name="comment" type="text" class="grow" maxlength="300" placeholder="Why? (optional)">
    </div>
    <div class="form-row">
      <label style="display:flex;gap:6px;align-items:center"><input type="checkbox" name="notify_email" checked> Email me too</label>
      <span class="spacer" style="flex:1"></span><button class="btn" type="submit">Add alert</button>
    </div>
  </form>`;
}
function renderAlerts(app) {
  const vis = visibleSet();
  const mine = S.alerts.filter((a) => vis.has(a.ticker));
  const hit = mine.filter((a) => a.triggered_at && !a.acknowledged);
  const active = mine.filter((a) => a.active);
  const past = mine.filter((a) => a.triggered_at && a.acknowledged).slice(0, 40);
  app.innerHTML = `
    <div class="page-head"><h1>Alerts</h1><span class="sub">${esc(pageTitle())}</span></div>
    <div class="grid-2" style="margin-top:14px">
      <div class="stack">
        <div class="card card-pad"><h2>Triggered${hit.length ? ` (${hit.length})` : ""}</h2>
          ${hit.map((a) => alertRow(a, "hit")).join("") || `<div class="empty">Nothing triggered.</div>`}</div>
        <div class="card card-pad"><h2>Watching (${active.length})</h2>
          ${active.map((a) => alertRow(a, "active")).join("") || `<div class="empty">No active alerts. Add one →</div>`}</div>
        ${past.length ? `<div class="card card-pad"><h2>History</h2>${past.map((a) => alertRow(a, "past")).join("")}</div>` : ""}
      </div>
      <div class="card card-pad"><h2>New alert</h2>${alertForm()}
        <p class="muted" style="font-size:12.5px;margin:10px 0 0">${S.store.shared
          ? "Alerts are checked each time prices update (every 30 min in market hours). Each alert fires once, then shows here and is emailed if an address is on file. Re-arm it to watch again."
          : "Supabase isn't connected yet, so alerts live in this browser and are checked only when the page is open. Connect Supabase to share them and get emails."}</p>
      </div>
    </div>`;
}

// ------------------------------------------------------------------ stock page
function renderStock(app, ticker) {
  const q = S.byT[ticker];
  if (!q || q.sector === "Benchmark" && !S.quotes.stocks.find((s) => s.ticker === ticker)) {
    app.innerHTML = `<div class="empty" style="padding:60px">Unknown ticker “${esc(ticker)}”. <a href="#/">Back to portfolio</a></div>`;
    return;
  }
  const list = visible().map((s) => s.ticker).sort();
  const pos = list.indexOf(ticker);
  const prev = pos > 0 ? list[pos - 1] : null, next = pos >= 0 && pos < list.length - 1 ? list[pos + 1] : null;
  const notes = S.notes.filter((n) => n.ticker === ticker);
  const alerts = S.alerts.filter((a) => a.ticker === ticker);
  const stat = (k, v) => `<div><dt>${k}</dt><dd>${v}</dd></div>`;
  const ret = (id) => delta(periodReturn(q, id));

  app.innerHTML = `
    <div class="crumbs"><a href="#/">← ${esc(pageTitle())}</a>
      ${pos >= 0 ? `<span>·</span>${prev ? `<a href="#/stock/${prev}">‹ ${prev}</a>` : ""}<span class="muted">${pos + 1} of ${list.length}</span>${next ? `<a href="#/stock/${next}">${next} ›</a>` : ""}` : ""}</div>
    <div class="stock-head">
      <div><h1>${esc(q.ticker)} <span class="muted" style="font-weight:500">${esc(q.name)}</span></h1>
        <div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap">
          <span class="pill">${esc(q.sector)}</span>${q.industry ? `<span class="pill">${esc(q.industry)}</span>` : ""}
          ${q.member ? `<span class="pill">Analyst: ${esc(q.member)}</span>` : ""}
          ${q.exchange ? `<span class="pill">${esc(q.exchange)}</span>` : ""}
        </div></div>
      <div style="text-align:right"><span class="price num">${fmtPrice(q.price)}</span>
        <span class="chg">${delta(q.change_pct)} <span class="${dir(q.change)} num">${q.change == null ? "" : (q.change >= 0 ? "+" : "−") + Math.abs(q.change).toFixed(2)}</span></span>
        <div class="muted" style="font-size:12.5px">as of ${fmtDate(q.price_date)}</div></div>
    </div>
    <div class="grid-2">
      <div class="card card-pad">
        <div class="chart-head">
          <div class="seg" id="range-seg">${CHART_RANGES.map((r) => {
            const dis = r === "SEM" && !semStarted();
            return `<button data-range="${r}" class="${r === S.chartRange ? "on" : ""}" ${dis ? "disabled title=\"Before inception\"" : ""}>${r === "SEM" ? "Since inception" : r}</button>`;
          }).join("")}</div>
          <label class="chart-note" style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="compare" ${S.compare ? "checked" : ""}> Compare with ${esc(benchName())}</label>
        </div>
        <div id="price-chart"></div>
        <div id="chart-legend"></div>
      </div>
      <div class="card card-pad">
        <h2>Key stats</h2>
        <dl class="stats" style="margin:0">
          ${stat("Prev close", fmtPrice(q.prev_close))}${stat("Day range", q.day_low != null ? `${fmtNum(q.day_low)} – ${fmtNum(q.day_high)}` : "—")}
          ${stat("52-wk range", q.low_52w != null ? `${fmtNum(q.low_52w)} – ${fmtNum(q.high_52w)}` : "—")}${stat("Market cap", fmtBig(q.market_cap))}
          ${stat("P/E (ttm)", fmtNum(q.pe, 1))}${stat("Forward P/E", fmtNum(q.fwd_pe, 1))}
          ${stat("Dividend yield", q.div_yield != null ? fmtNum(q.div_yield, 2) + "%" : "—")}${stat("Beta", fmtNum(q.beta, 2))}
          ${stat("Volume", fmtBig(q.volume, false))}${stat("Avg volume", fmtBig(q.avg_volume, false))}
          ${stat("1 month", ret("1M"))}${stat("YTD", ret("YTD"))}
          ${stat("1 year", ret("1Y"))}${stat(semStarted() ? "Since inception" : "6 months", ret(semStarted() ? "SEM" : "6M"))}
          ${stat("Next earnings", q.next_earnings ? `${fmtDate(q.next_earnings)} <span class="muted">(${daysUntil(q.next_earnings)})</span>` : "—")}${stat("Last earnings", q.last_earnings ? fmtDate(q.last_earnings) : "—")}
        </dl>
        ${q.summary ? `<p class="about">${esc(q.summary)}</p>` : ""}
        ${q.website ? `<a href="${esc(q.website)}" target="_blank" rel="noopener" style="font-size:12.5px">${esc(q.website.replace(/^https?:\/\//, ""))} ↗</a> · ` : ""}
        <a href="https://finance.yahoo.com/quote/${encodeURIComponent(q.ticker.replace(".", "-"))}" target="_blank" rel="noopener" style="font-size:12.5px">Yahoo Finance ↗</a> ·
        <a href="https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${encodeURIComponent(q.ticker)}&type=10-&dateb=&owner=include&count=40" target="_blank" rel="noopener" style="font-size:12.5px">SEC filings ↗</a>
      </div>
    </div>
    ${whySection(q)}
    <div class="grid-2" style="margin-top:16px">
      <div class="card card-pad"><h2>Notes (${notes.length})</h2>${noteForm({ ticker })}
        <div style="margin-top:10px">${notes.map((n) => noteHTML(n, { showTicker: false })).join("") || `<div class="empty">No notes on ${esc(ticker)} yet.</div>`}</div></div>
      <div class="card card-pad"><h2>Alerts</h2>${alertForm({ ticker })}
        <div style="margin-top:10px">${alerts.map((a) => alertRow(a, a.active ? "active" : a.acknowledged ? "past" : "hit")).join("") || `<div class="empty">No alerts on ${esc(ticker)}.</div>`}</div></div>
    </div>`;

  drawStockChart(q);
  $("#range-seg").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-range]");
    if (!b || b.disabled) return;
    S.chartRange = b.dataset.range; localStorage.setItem("simfund.range", S.chartRange);
    $$("#range-seg button").forEach((x) => x.classList.toggle("on", x === b));
    drawStockChart(q);
  });
  $("#compare").addEventListener("change", (e) => { S.compare = e.target.checked; drawStockChart(q); });
}

function drawStockChart(q) {
  const id = S.chartRange;
  const weekBars = id === "1W" && S.week?.t?.length && S.week.price?.[q.ticker];
  const intraday = id === "1D" || weekBars;
  let values = weekBars ? S.week.price[q.ticker].slice() : seriesFor(q, id);
  let labels, xTick, markers = [];
  const etDay = (ms) => new Date(ms).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
  if (weekBars) {
    const t = S.week.t;
    labels = (i) => `${etDay(t[i])}, ${etTime(t[i])} ET`;
    xTick = (i) => (t[i] ? etDay(t[i]) : "");
  } else if (intraday) {
    const t = S.intra?.t || [];
    labels = (i) => `${fmtDateShort(S.intra.date)}, ${etTime(t[i])} ET`;
    xTick = (i) => (t[i] ? etTime(t[i]) : "");
  } else {
    const ds = chartDates(q, id);
    const spanDays = ds.length;
    labels = (i) => fmtDate(ds[i]);
    xTick = (i) => (ds[i] ? (spanDays > 160 ? fmtMonth(ds[i]) : fmtDateShort(ds[i])) : "");
    const ss = inception();
    if (ss) { const k = ds.findIndex((d) => d >= ss); if (k > 0) markers.push({ index: k, text: `Seeded ${fmtDateShort(ss)}` }); }
  }
  const series = [{ name: q.ticker, color: cssVar("--series-1"), values }];
  let yFmt = (v) => "$" + (v >= 1000 ? fmtNum(v, 0) : v.toFixed(v < 10 ? 2 : v < 100 ? 1 : 0)).replace(/\.0$/, "");
  let tipFmt = (v) => fmtPrice(v);
  if (S.compare && S.bench) {
    const b = weekBars ? (S.week.price[S.bench.ticker] || []).slice()
      : intraday ? (S.intra?.price?.[S.bench.ticker] || []).slice() : alignBench(q, id);
    const idx = (vals, base) => vals.map((v) => (v == null || !base ? null : (v / base - 1) * 100));
    const firstOf = (vals) => vals.find((v) => v != null);
    const dayView = intraday && !weekBars;  // 1D compares against yesterday's close
    const sb = dayView ? q.prev_close : firstOf(values), bb = dayView ? S.bench.prev_close : firstOf(b);
    series[0].values = idx(values, sb);
    series.push({ name: benchName(), color: cssVar("--series-2"), values: idx(b, bb) });
    yFmt = (v) => fmtPct(v, Math.abs(v) < 10 ? 1 : 0).replace(".0%", "%");
    tipFmt = (v) => fmtPct(v);
  }
  lineChart($("#price-chart"), {
    series, xLabel: labels, xTick, yFmt, tipFmt, markers, height: 300,
    area: series.length === 1, endLabels: series.length > 1,
    ariaLabel: `${q.ticker} price, ${id}`,
  });
  $("#chart-legend").innerHTML = series.length > 1
    ? `<div class="legend">${series.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.name)}</span>`).join("")}<span class="muted">% change from start of range</span></div>`
    : "";
}
// benchmark closes aligned to the stock's chart dates
function alignBench(q, id) {
  const ds = chartDates(q, id);
  const bt = S.bench.ticker;
  const map = new Map(S.hist.dates.map((d, i) => [d, S.hist.close[bt]?.[i]]));
  return ds.map((d) => (d === S.bench.price_date && !map.has(d) ? S.bench.price : map.get(d) ?? null));
}


// ------------------------------------------------------------------ news & "why it moved"
const CAT_LABEL = { earnings: "Earnings", analyst: "Analyst rating", deal: "M&A / deal", regulatory: "Regulatory / legal",
  capital: "Capital actions", management: "Management", contract: "Contract / partnership" };
const daysUntil = (d) => {
  const n = Math.round((new Date(d + "T12:00:00Z") - new Date(asOf() + "T12:00:00Z")) / 864e5);
  return n === 0 ? "today" : n === 1 ? "tomorrow" : n > 0 ? `in ${n} days` : `${-n} days ago`;
};
const newsDate = (iso) => (iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: new Date(iso).getFullYear() !== new Date().getFullYear() ? "numeric" : undefined }) : "");
const safeUrl = (u) => (/^https?:\/\//i.test(u || "") ? u : "#");

function headlineHTML(h, { ticker } = {}) {
  return `<li class="headline">${ticker ? `<a class="tk" href="#/stock/${esc(ticker)}">${esc(ticker)}</a> ` : ""}<a href="${esc(safeUrl(h.link))}" target="_blank" rel="noopener">${esc(h.title)}</a>
    <span class="muted"> · ${esc(h.source || "")}${h.time ? " · " + newsDate(h.time) : ""}</span>
    ${h.summary ? `<div class="hl-sum">${esc(h.summary)}</div>` : ""}</li>`;
}
function moveHTML(m, { ticker, compact = false } = {}) {
  const dateLabel = m.partial ? "Today (live)" : fmtDate(m.date);
  const hl = (m.headlines || []).slice(0, compact ? 2 : 5);
  return `<div class="move">
    <div class="move-head">
      ${ticker ? `<a class="tk" href="#/stock/${esc(ticker)}">${esc(ticker)}</a>` : ""}
      <span class="move-pct ${m.pct >= 0 ? "pos" : "neg"}">${m.pct >= 0 ? "▲" : "▼"} ${Math.abs(m.pct).toFixed(1)}%</span>
      <span class="muted">${dateLabel}</span>
      ${(m.catalysts || []).map((c) => `<span class="tag ${c === "earnings" ? "thesis" : ""}">${esc(CAT_LABEL[c] || c)}</span>`).join("")}
      ${m.kind === "market" ? `<span class="tag">Market / sector move</span>` : ""}
    </div>
    <p class="move-why">${esc(m.summary)}</p>
    ${hl.length ? `<ul class="headlines">${hl.map((h) => headlineHTML(h)).join("")}</ul>` : ""}
  </div>`;
}
function whySection(q) {
  const moves = S.moves[q.ticker] || [];
  const news = S.news[q.ticker] || [];
  const showAll = S.showAllMoves === q.ticker;
  const shown = showAll ? moves : moves.slice(0, 4);
  return `<div class="grid-2" style="margin-top:16px">
    <div class="card card-pad">
      <div class="chart-head"><h2>Why it moved</h2><span class="chart-note" title="${esc(S.moveRule || "")}">Big daily moves, last 6 months</span></div>
      ${shown.map((m) => moveHTML(m)).join("") || `<div class="empty">No unusually large daily moves in the last 6 months.</div>`}
      ${moves.length > 4 ? `<button class="btn ghost small" data-allmoves="${esc(q.ticker)}">${showAll ? "Show fewer" : `Show all ${moves.length} big moves`}</button>` : ""}
      <p class="fineprint">Explanations are generated automatically. They compare the stock's move with the market and its sector fund that day, check for earnings, and pull headlines published around the move. Treat them as leads and read the articles.</p>
    </div>
    <div class="card card-pad">
      <h2>Latest headlines</h2>
      ${news.length ? `<ul class="headlines">${news.slice(0, 12).map((h) => headlineHTML(h)).join("")}</ul>` : `<div class="empty">No recent headlines.</div>`}
      <div style="font-size:12.5px;margin-top:8px"><a href="https://news.google.com/search?q=${encodeURIComponent(q.ticker + " stock")}" target="_blank" rel="noopener">More on Google News ↗</a></div>
    </div>
  </div>`;
}
// moves for visible stocks within the last `days` trading days, newest first
function recentMoves(days) {
  const ds = S.hist.dates;
  const since = ds[Math.max(0, ds.length - days)] || "0000";
  const vis = visibleSet();
  const out = [];
  for (const [t, ms] of Object.entries(S.moves)) {
    if (!vis.has(t)) continue;
    for (const m of ms) if (m.date >= since) out.push({ t, m });
  }
  return out.sort((a, b) => b.m.date.localeCompare(a.m.date) || Math.abs(b.m.pct) - Math.abs(a.m.pct));
}
function recentMovesCard() {
  const list = recentMoves(5);
  if (!list.length) return "";
  const shown = list.slice(0, 6);
  return `<div class="card card-pad" style="margin-top:14px">
    <div class="chart-head"><h2>Big moves this week</h2><a href="#/news" class="chart-note">All moves and news →</a></div>
    <div class="moves-grid">${shown.map(({ t, m }) => `<div class="mini-move">
      <div class="move-head"><a class="tk" href="#/stock/${t}">${t}</a>
        <span class="move-pct ${m.pct >= 0 ? "pos" : "neg"}">${m.pct >= 0 ? "▲" : "▼"} ${Math.abs(m.pct).toFixed(1)}%</span>
        <span class="muted">${m.partial ? "today" : fmtDateShort(m.date)}</span></div>
      <p class="move-why">${esc(firstSentences(m.summary, 3))}</p>
      ${m.headlines?.[0] ? `<a class="mini-hl" href="${esc(safeUrl(m.headlines[0].link))}" target="_blank" rel="noopener">“${esc(m.headlines[0].title)}”</a>` : ""}
    </div>`).join("")}</div>
    ${list.length > shown.length ? `<div class="chart-note" style="margin-top:8px">+${list.length - shown.length} more on the <a href="#/news">News</a> page</div>` : ""}
  </div>`;
}
const firstSentences = (s, n) => (s.match(/[^.!?]+(?:\.\d+[^.!?]*)*[.!?]+/g) || [s]).slice(0, n).join("").trim();

function renderNews(app) {
  const vis = visibleSet();
  const days = { "1W": 5, "1M": 21, "3M": 63, "6M": 130 }[S.newsRange || "1M"];
  const moves = recentMoves(days);
  const s = S.search.trim().toLowerCase();
  const heads = Object.entries(S.news).filter(([t]) => vis.has(t))
    .flatMap(([t, items]) => items.map((h) => ({ t, h })))
    .filter(({ t, h }) => !s || t.toLowerCase().includes(s) || h.title.toLowerCase().includes(s))
    .sort((a, b) => (b.h.time || "").localeCompare(a.h.time || "")).slice(0, 60);
  const upcoming = visible().filter((q) => q.next_earnings && q.next_earnings >= asOf())
    .sort((a, b) => a.next_earnings.localeCompare(b.next_earnings));
  app.innerHTML = `
    <div class="page-head"><h1>News</h1><span class="sub">${esc(pageTitle())}</span></div>
    <div class="grid-2" style="margin-top:14px">
      <div class="card card-pad">
        <div class="chart-head"><h2>Big moves and why (${moves.length})</h2>
          <div class="seg" id="news-range">${["1W", "1M", "3M", "6M"].map((r) => `<button data-newsrange="${r}" class="${r === (S.newsRange || "1M") ? "on" : ""}">${r}</button>`).join("")}</div></div>
        ${moves.map(({ t, m }) => moveHTML(m, { ticker: t, compact: true })).join("") || `<div class="empty">No unusually large moves in this window.</div>`}
        <p class="fineprint">A “big move” is ${esc(S.moveRule || "an unusually large daily move")}. Explanations are automatic; read the articles before citing them.</p>
      </div>
      <div class="stack">
        <div class="card card-pad"><h2>Upcoming earnings</h2>
          ${upcoming.length ? `<table class="data compact"><tbody>${upcoming.slice(0, 15).map((q) => `<tr data-href="#/stock/${q.ticker}">
            <td><span class="tk">${q.ticker}</span></td><td>${fmtDate(q.next_earnings)}</td><td class="r muted">${daysUntil(q.next_earnings)}</td>${S.member ? "" : `<td class="muted">${esc(q.member)}</td>`}</tr>`).join("")}</tbody></table>`
            : `<div class="empty">No dates announced yet.</div>`}
        </div>
        <div class="card card-pad">
          <div class="chart-head"><h2>Latest headlines</h2><input type="search" id="news-search" placeholder="Filter…" value="${esc(S.search)}" style="width:160px"></div>
          ${heads.length ? `<ul class="headlines">${heads.map(({ t, h }) => headlineHTML({ ...h, summary: "" }, { ticker: t })).join("")}</ul>` : `<div class="empty">No headlines yet.</div>`}
        </div>
      </div>
    </div>`;
  $("#news-search").addEventListener("change", (e) => { S.search = e.target.value; render(); });
}

// ------------------------------------------------------------------ router
function render() {
  hideTip();
  const app = $("#app");
  const parts = (location.hash.replace(/^#\/?/, "") || "").split("/").filter(Boolean);
  const view = parts[0] || "portfolio";
  $$(".tabs a").forEach((a) => a.classList.toggle("active", a.dataset.route === (view === "stock" ? "portfolio" : view)));
  if (view === "stock") renderStock(app, decodeURIComponent(parts[1] || "").toUpperCase());
  else if (view === "sectors") renderSectors(app);
  else if (view === "notes") renderNotes(app);
  else if (view === "news") renderNews(app);
  else if (view === "alerts") renderAlerts(app);
  else renderPortfolio(app);
  updateBadge();
}

// ------------------------------------------------------------------ events (delegated)
document.addEventListener("click", async (e) => {
  const t = e.target;
  const row = t.closest("tr[data-href]");
  if (row && !t.closest("a")) { location.hash = row.dataset.href; return; }
  const sortTh = t.closest("th[data-sort]");
  if (sortTh) {
    const k = sortTh.dataset.sort;
    S.sort = S.sort.key === k ? { key: k, dir: -S.sort.dir } : { key: k, dir: ["ticker", "member", "sector"].includes(k) ? 1 : -1 };
    localStorage.setItem("simfund.sort", JSON.stringify(S.sort));
    renderTable(); return;
  }
  const pb = t.closest("button[data-period]");
  if (pb && !pb.disabled) { S.period = pb.dataset.period; localStorage.setItem("simfund.period", S.period); render(); return; }
  const nr = t.closest("button[data-newsrange]");
  if (nr) { S.newsRange = nr.dataset.newsrange; render(); return; }
  const am = t.closest("button[data-allmoves]");
  if (am) { S.showAllMoves = S.showAllMoves === am.dataset.allmoves ? null : am.dataset.allmoves; render(); return; }
  const tagb = t.closest("button[data-tag]");
  if (tagb) { S.noteTag = tagb.dataset.tag; render(); return; }

  const act = async (fn, okMsg) => {
    try { await fn(); if (okMsg) toast(okMsg); render(); }
    catch (err) { console.error(err); toast(err.message); }
  };
  if (t.dataset.delNote) {
    const id = +t.dataset.delNote;
    if (!confirm("Delete this note?")) return;
    return act(async () => { await S.store.deleteNote(id); S.notes = S.notes.filter((n) => n.id !== id); }, "Note deleted");
  }
  if (t.dataset.delAlert) {
    const id = +t.dataset.delAlert;
    return act(async () => { await S.store.deleteAlert(id); S.alerts = S.alerts.filter((a) => a.id !== id); }, "Alert deleted");
  }
  if (t.dataset.ack) {
    const id = +t.dataset.ack;
    return act(async () => { Object.assign(S.alerts.find((a) => a.id === id), await S.store.updateAlert(id, { acknowledged: true })); });
  }
  if (t.dataset.rearm) {
    const id = +t.dataset.rearm;
    return act(async () => {
      Object.assign(S.alerts.find((a) => a.id === id),
        await S.store.updateAlert(id, { active: true, acknowledged: false, triggered_at: null, triggered_price: null }));
    }, "Alert re-armed");
  }
});

document.addEventListener("change", (e) => {
  if (e.target.name === "kind") {
    const unit = e.target.form.querySelector(".kind-unit");
    if (unit) unit.textContent = ["above", "below"].includes(e.target.value) ? "$" : "%";
  }
});

document.addEventListener("submit", async (e) => {
  const f = e.target;
  if (!f.matches(".note-form, .alert-form")) return;
  e.preventDefault();
  const fd = new FormData(f);
  const ticker = f.dataset.ticker || fd.get("ticker");
  const btn = f.querySelector("button[type=submit]");
  btn.disabled = true;
  try {
    if (f.matches(".note-form")) {
      const rec = await S.store.addNote({ ticker, author: fd.get("author"), tag: fd.get("tag"), body: fd.get("body").trim() });
      S.notes.unshift(rec);
      toast("Note added");
    } else {
      const a = { ticker, member: fd.get("member"), kind: fd.get("kind"), threshold: Number(fd.get("threshold")),
        comment: (fd.get("comment") || "").trim() || null, notify_email: fd.get("notify_email") === "on" };
      const q = S.byT[ticker];
      if (alertHit(a, q) && !confirm(`${ticker} already meets this condition (now ${fmtPrice(q.price)}, ${fmtPct(q.change_pct)} today). It will trigger on the next check. Add anyway?`)) {
        btn.disabled = false; return;
      }
      S.alerts.unshift(await S.store.addAlert(a));
      if (!S.store.shared) await evaluateLocalAlerts();
      toast("Alert added");
    }
    render();
  } catch (err) {
    console.error(err); toast(err.message); btn.disabled = false;
  }
});

$("#member-select").addEventListener("change", (e) => setMember(e.target.value));
addEventListener("hashchange", () => { S.search = ""; render(); scrollTo(0, 0); });

// refresh prices every 5 minutes (skip while someone is typing)
async function refresh() {
  try {
    const prev = S.quotes?.updated_at;
    await loadPrices();
    if (S.store.shared) [S.notes, S.alerts] = await Promise.all([S.store.listNotes(), S.store.listAlerts()]);
    const typing = document.activeElement?.closest?.("#app form, #app input, #app textarea, #app select");
    renderHeader();
    if (!typing && (S.quotes.updated_at !== prev || S.store.shared)) render();
  } catch (e) { console.warn("refresh failed", e); }
}

// ------------------------------------------------------------------ boot
(async function boot() {
  const urlM = new URL(location.href).searchParams.get("m");
  try {
    await loadPrices();
  } catch (e) {
    $("#app").innerHTML = `<div class="empty" style="padding:60px">Couldn't load price data (${esc(e.message)}).<br>
      If you're running this locally, run <code>python scripts/update_data.py</code> first, then serve the folder with <code>python -m http.server</code>.</div>`;
    return;
  }
  const saved = urlM ?? localStorage.getItem("simfund.member") ?? "";
  S.member = S.members.find((m) => m.toLowerCase() === saved.toLowerCase()) || "";
  if (S.member && !urlM) { const u = new URL(location.href); u.searchParams.set("m", S.member); history.replaceState(null, "", u); }
  if (!S.store.shared) showBanner(`<b>Browser-only mode:</b> notes and alerts are saved on this device only. Connect Supabase in <code>assets/config.js</code> to share them with the team (see README).`);
  await loadShared();
  renderHeader();
  render();
  setInterval(refresh, 5 * 60 * 1000);
})();
