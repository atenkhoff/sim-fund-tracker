// Small dependency-free SVG charts: line (with crosshair tooltip), sparkline,
// diverging horizontal bars, and the diverging color scale for the heatmap.

const NS = "http://www.w3.org/2000/svg";
const tip = () => document.getElementById("tooltip");
export const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const isDark = () => matchMedia("(prefers-color-scheme: dark)").matches;

function el(tag, attrs = {}, parent) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, v);
  if (parent) parent.appendChild(n);
  return n;
}

export function showTip(html, x, y) {
  const t = tip();
  t.innerHTML = html;
  t.hidden = false;
  const r = t.getBoundingClientRect();
  let left = x + 14, top = y + 14;
  if (left + r.width > innerWidth - 8) left = x - r.width - 14;
  if (top + r.height > innerHeight - 8) top = y - r.height - 14;
  t.style.left = `${Math.max(8, left)}px`;
  t.style.top = `${Math.max(8, top)}px`;
}
export const hideTip = () => { tip().hidden = true; };

export function niceTicks(min, max, count = 4) {
  if (min === max) { const pad = Math.abs(min) * 0.05 || 1; min -= pad; max += pad; }
  const raw = (max - min) / count;
  let step = 10 ** Math.floor(Math.log10(raw));
  const err = raw / step;
  if (err >= 7.5) step *= 10; else if (err >= 3.5) step *= 5; else if (err >= 1.5) step *= 2;
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(+v.toFixed(10));
  return { lo, hi, ticks, step };
}

function segments(values, x, y) {
  const segs = [];
  let cur = [];
  values.forEach((v, i) => {
    if (v == null) { if (cur.length) segs.push(cur); cur = []; }
    else cur.push([x(i), y(v)]);
  });
  if (cur.length) segs.push(cur);
  return segs;
}

/**
 * Line chart over an index axis (trading days or intraday bars, no weekend gaps).
 * opts: { series:[{name,color,values}], xLabel(i), xTick(i), yFmt(v), tipFmt(v,series),
 *         height, markers:[{index,text}], endLabels, area }
 */
export function lineChart(container, opts) {
  container.classList.add("chart");
  const draw = () => {
    container.innerHTML = "";
    const W = container.clientWidth || 600;
    const H = opts.height || 280;
    const n = Math.max(...opts.series.map((s) => s.values.length));
    const all = opts.series.flatMap((s) => s.values.filter((v) => v != null));
    if (!all.length || n < 2) {
      container.innerHTML = `<div class="empty">No price data for this range yet.</div>`;
      return;
    }
    const tickW = Math.max(...niceTicks(Math.min(...all), Math.max(...all)).ticks.map((t) => opts.yFmt(t).length)) * 6.6 + 10;
    const endW = opts.endLabels
      ? Math.max(...opts.series.map((s) => { const v = s.values.filter((x) => x != null).pop(); return `${s.name} ${opts.tipFmt(v, s)}`.length; })) * 6.8 + 14
      : 0;
    const m = { t: 10, r: Math.max(44, tickW) + endW, b: 24, l: 4 };
    const { lo, hi, ticks } = niceTicks(Math.min(...all), Math.max(...all));
    const pw = W - m.l - m.r, ph = H - m.t - m.b;
    const x = (i) => m.l + (n === 1 ? pw / 2 : (i * pw) / (n - 1));
    const y = (v) => m.t + ph - ((v - lo) / (hi - lo || 1)) * ph;
    const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": opts.ariaLabel || "Price chart" }, container);

    // grid + y ticks (right side)
    for (const t of ticks) {
      el("line", { x1: m.l, x2: m.l + pw, y1: y(t), y2: y(t), class: t === lo ? "baseline" : "gridline" }, svg);
      el("text", { x: W - 2, y: y(t) + 4, "text-anchor": "end", class: "tick" }, svg).textContent = opts.yFmt(t);
    }
    // x ticks
    const nt = Math.max(2, Math.min(6, Math.floor(pw / 110)));
    const seen = new Set();
    for (let k = 0; k < nt; k++) {
      const i = Math.round((k * (n - 1)) / (nt - 1));
      const label = opts.xTick(i);
      if (!label || seen.has(label)) continue;
      seen.add(label);
      const anchor = k === 0 ? "start" : k === nt - 1 ? "end" : "middle";
      el("text", { x: x(i), y: H - 6, "text-anchor": anchor, class: "tick" }, svg).textContent = label;
    }
    // markers (e.g. inception date)
    for (const mk of opts.markers || []) {
      if (mk.index < 0 || mk.index >= n) continue;
      el("line", { x1: x(mk.index), x2: x(mk.index), y1: m.t, y2: m.t + ph, class: "marker-line" }, svg);
      el("text", { x: x(mk.index) + 4, y: m.t + 11, class: "marker-text" }, svg).textContent = mk.text;
    }
    // series
    opts.series.forEach((s, si) => {
      const segs = segments(s.values, x, y);
      if (opts.area && opts.series.length === 1) {
        for (const seg of segs) {
          const d = `M${seg[0][0]},${m.t + ph}` + seg.map((p) => `L${p[0]},${p[1]}`).join("") + `L${seg[seg.length - 1][0]},${m.t + ph}Z`;
          el("path", { d, fill: s.color, "fill-opacity": 0.1, stroke: "none" }, svg);
        }
      }
      for (const seg of segs) {
        el("path", { d: "M" + seg.map((p) => p.join(",")).join("L"), class: "line", stroke: s.color }, svg);
      }
      // end dot + optional label
      const lastI = s.values.map((v, i) => (v != null ? i : -1)).filter((i) => i >= 0).pop();
      if (lastI != null) {
        el("circle", { cx: x(lastI), cy: y(s.values[lastI]), r: 4, fill: s.color, stroke: cssVar("--surface"), "stroke-width": 2 }, svg);
        if (opts.endLabels) {
          const other = opts.series.filter((_, j) => j !== si).map((o) => o.values[o.values.length - 1]).filter((v) => v != null);
          let ly = y(s.values[lastI]) + 4;
          for (const ov of other) if (Math.abs(y(ov) + 4 - ly) < 13) ly += (y(s.values[lastI]) < y(ov) ? -7 : 7);
          el("text", { x: x(lastI) + 8, y: ly, class: "endlabel" }, svg).textContent = `${s.name} ${opts.tipFmt(s.values[lastI], s)}`;
        }
      }
    });

    // hover layer
    const cross = el("line", { y1: m.t, y2: m.t + ph, class: "cross", visibility: "hidden" }, svg);
    const dots = opts.series.map((s) => el("circle", { r: 4, fill: s.color, stroke: cssVar("--surface"), "stroke-width": 2, visibility: "hidden" }, svg));
    const hit = el("rect", { x: m.l, y: m.t, width: pw, height: ph, fill: "transparent", style: "cursor:crosshair" }, svg);
    const move = (ev) => {
      const rect = svg.getBoundingClientRect();
      const px = ((ev.clientX - rect.left) / rect.width) * W;
      const i = Math.max(0, Math.min(n - 1, Math.round(((px - m.l) / pw) * (n - 1))));
      cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("visibility", "visible");
      let rows = "";
      opts.series.forEach((s, si) => {
        const v = s.values[i];
        if (v == null) { dots[si].setAttribute("visibility", "hidden"); return; }
        dots[si].setAttribute("cx", x(i)); dots[si].setAttribute("cy", y(v)); dots[si].setAttribute("visibility", "visible");
        rows += `<div class="tt-row">${opts.series.length > 1 ? `<i style="background:${s.color}"></i>` : ""}${opts.series.length > 1 ? s.name + " " : ""}<b>${opts.tipFmt(v, s)}</b></div>`;
      });
      showTip(`<div class="muted">${opts.xLabel(i)}</div>${rows}`, ev.clientX, ev.clientY);
    };
    hit.addEventListener("pointermove", move);
    hit.addEventListener("pointerdown", move);
    hit.addEventListener("pointerleave", () => {
      cross.setAttribute("visibility", "hidden"); dots.forEach((d) => d.setAttribute("visibility", "hidden")); hideTip();
    });
  };
  draw();
  observe(container, draw);
}

const observers = new WeakMap();
function observe(container, draw) {
  observers.get(container)?.disconnect();
  let w = container.clientWidth;
  const ro = new ResizeObserver(() => { if (Math.abs(container.clientWidth - w) > 4) { w = container.clientWidth; draw(); } });
  ro.observe(container);
  observers.set(container, ro);
}

/** Tiny inline sparkline (returns SVG markup). */
export function sparkline(values, { width = 88, height = 26 } = {}) {
  const vals = values.filter((v) => v != null);
  if (vals.length < 2) return `<svg width="${width}" height="${height}"></svg>`;
  const min = Math.min(...vals), max = Math.max(...vals);
  const x = (i) => 1 + (i * (width - 6)) / (vals.length - 1);
  const y = (v) => 3 + (height - 6) * (1 - (v - min) / (max - min || 1));
  const d = "M" + vals.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("L");
  const lx = x(vals.length - 1), ly = y(vals[vals.length - 1]);
  return `<svg width="${width}" height="${height}" aria-hidden="true" style="overflow:visible"><path d="${d}" fill="none" stroke="var(--series-1)" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${lx}" cy="${ly}" r="2.5" fill="var(--series-1)"/></svg>`;
}

/**
 * Horizontal diverging bars around zero.
 * rows: [{label, value, tip}], opts: { fmt, ref: {value, label}, onClick(row) }
 */
export function divergingBars(container, rows, opts) {
  container.classList.add("chart");
  const draw = () => {
    container.innerHTML = "";
    const W = container.clientWidth || 600;
    const rowH = 32, barH = 18, labelW = Math.min(190, W * 0.38), valW = 64;
    const H = rows.length * rowH + 26;
    const vals = rows.map((r) => r.value ?? 0).concat(opts.ref?.value ?? 0, 0);
    const maxAbs = Math.max(...vals.map(Math.abs)) || 1;
    const hasNeg = vals.some((v) => v < 0), hasPos = vals.some((v) => v > 0);
    const lo = hasNeg ? -maxAbs : 0, hi = hasPos ? maxAbs : 0;
    const px0 = labelW + (hasNeg ? valW : 8), px1 = W - (hasPos ? valW : 8);
    const x = (v) => px0 + ((v - lo) / (hi - lo || 1)) * (px1 - px0);
    const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": opts.ariaLabel || "Bar chart" }, container);
    const pos = cssVar("--series-1"), neg = cssVar("--down"), surface = cssVar("--surface");
    el("line", { x1: x(0), x2: x(0), y1: 0, y2: rows.length * rowH, class: "baseline" }, svg);
    rows.forEach((r, i) => {
      const cy = i * rowH + rowH / 2;
      el("text", { x: 0, y: cy + 4, class: "tick", style: "font-size:12.5px;fill:var(--ink)" }, svg).textContent = r.label;
      if (r.value == null) return;
      const x0 = x(0), x1 = x(r.value), w = Math.abs(x1 - x0), rr = Math.min(4, w);
      const top = cy - barH / 2, bot = cy + barH / 2;
      const d = r.value >= 0
        ? `M${x0},${top}H${x1 - rr}Q${x1},${top} ${x1},${top + rr}V${bot - rr}Q${x1},${bot} ${x1 - rr},${bot}H${x0}Z`
        : `M${x0},${top}H${x1 + rr}Q${x1},${top} ${x1},${top + rr}V${bot - rr}Q${x1},${bot} ${x1 + rr},${bot}H${x0}Z`;
      el("path", { d, fill: r.value >= 0 ? pos : neg }, svg);
      const t = el("text", { x: r.value >= 0 ? x1 + 6 : x1 - 6, y: cy + 4, "text-anchor": r.value >= 0 ? "start" : "end", class: "tick", style: "fill:var(--ink)" }, svg);
      t.textContent = opts.fmt(r.value);
      const hit = el("rect", { x: 0, y: i * rowH, width: W, height: rowH, fill: "transparent", style: opts.onClick ? "cursor:pointer" : "" }, svg);
      hit.addEventListener("pointermove", (ev) => showTip(r.tip, ev.clientX, ev.clientY));
      hit.addEventListener("pointerleave", hideTip);
      if (opts.onClick) hit.addEventListener("click", () => { hideTip(); opts.onClick(r); });
    });
    if (opts.ref && opts.ref.value != null) {
      const rx = x(opts.ref.value), yb = rows.length * rowH;
      el("line", { x1: rx, x2: rx, y1: 0, y2: yb + 4, stroke: cssVar("--ink-2"), "stroke-width": 1, "stroke-dasharray": "3 3" }, svg);
      el("text", { x: rx, y: yb + 18, "text-anchor": "middle", class: "tick" }, svg).textContent = `${opts.ref.label} ${opts.fmt(opts.ref.value)}`;
    }
    void surface;
  };
  draw();
  observe(container, draw);
}

// ---- diverging color scale (blue = up, red = down, gray = flat)
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
const lum = ([r, g, b]) => {
  const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
export function divergingColor(v, range) {
  const dark = isDark();
  const mid = hex(dark ? "#383838" : "#efefef");
  const up = hex(dark ? "#1b64be" : "#1757ac");
  const down = hex(dark ? "#b83132" : "#c8302f");
  if (v == null) return { bg: dark ? "#262626" : "#f6f6f6", fg: cssVar("--ink-2") };
  const t = Math.max(-1, Math.min(1, v / range));
  const c = mix(mid, t >= 0 ? up : down, Math.sqrt(Math.abs(t)));
  return { bg: `rgb(${c.join(",")})`, fg: lum(c) > 0.2 ? "#191919" : "#ffffff" };
}
export function divergingGradient(range, fmt) {
  const stops = [-1, -0.5, 0, 0.5, 1].map((t) => divergingColor(t * range, range).bg);
  return `<span class="heat-scale"><span>▼ ${fmt(-range)}</span><span class="bar" style="background:linear-gradient(90deg,${stops.join(",")})"></span><span>▲ ${fmt(range)}</span></span>`;
}
