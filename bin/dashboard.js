#!/usr/bin/env node
// Builds a self-contained HTML dashboard from the hub's call log (logs/calls.jsonl).
//
//   npm run dashboard                       writes logs/dashboard.html
//   npm run dashboard -- --open             ...and opens it in the default browser
//   npm run dashboard -- --prompts          include the first 500 characters of each prompt
//   npm run dashboard -- --log <file> --out <file>
//
// Prompts are left out by default, so the page can be shared without them. Folders show their last
// two parts only. Everything stays on this machine: the page loads nothing from the network.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { LOG_DIR } from "../src/runner.js";

const argv = process.argv.slice(2);
const option = (name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };
const logFile = resolve(option("--log") ?? join(LOG_DIR, "calls.jsonl"));
const outFile = resolve(option("--out") ?? join(LOG_DIR, "dashboard.html"));
const withPrompts = argv.includes("--prompts");

/** What happened to a call: answered, refused, cancelled, timeout or failed. */
export function outcome(entry) {
  if (entry.refused) return "refused";
  if (entry.cancelled) return "cancelled";
  if (entry.timedOut) return "timeout";
  if (entry.failed || (entry.exitCode != null && entry.exitCode !== 0)) return "failed";
  return "answered";
}

function shortFolder(path) {
  return typeof path === "string" ? path.split(/[\\/]+/).filter(Boolean).slice(-2).join("/") : "";
}

/** The fields the page needs, nothing more. */
export function toRows(text, { prompts = false } = {}) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== "object" || typeof e.at !== "string" || Number.isNaN(Date.parse(e.at))) continue;
    rows.push({
      t: Date.parse(e.at),
      caller: String(e.caller ?? "unknown"),
      agent: String(e.agent ?? "unknown"),
      ro: e.readOnly === true ? 1 : e.readOnly === false ? 0 : null,
      ms: Number.isFinite(e.ms) ? e.ms : null,
      out: outcome(e),
      depth: Number.isFinite(e.depth) ? e.depth : 0,
      worker: e.worker != null,
      reused: e.reused === true,
      chars: Number.isFinite(e.outputChars) ? e.outputChars : null,
      folder: shortFolder(e.project ?? e.cwd),
      why: String(e.refused ?? e.error ?? "").slice(0, 300),
      ...(prompts && typeof e.prompt === "string" ? { prompt: e.prompt.slice(0, 500) } : {}),
    });
  }
  return rows.sort((a, b) => a.t - b.t);
}

/** JSON that is safe inside a <script> element. */
function embed(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function render(rows, agentOrder, { prompts = withPrompts } = {}) {
  const data = { rows, agents: agentOrder, generated: Date.now(), prompts };
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>agent-hub calls</title>
<style>${CSS}</style>
</head>
<body>
<div class="viz-root">
  <header>
    <h1>agent-hub calls</h1>
    <p class="sub" id="subtitle"></p>
  </header>
  <div class="filters" role="group" aria-label="Filters">
    <label>Time <select id="f-range">
      <option value="24">Last 24 hours</option><option value="168">Last 7 days</option>
      <option value="720">Last 30 days</option><option value="0" selected>All time</option>
    </select></label>
    <label>Agent <select id="f-agent"><option value="">All agents</option></select></label>
    <label>Caller <select id="f-caller"><option value="">All callers</option></select></label>
    <label>Mode <select id="f-mode">
      <option value="">Edit and read-only</option><option value="1">Read-only</option><option value="0">Edit</option>
    </select></label>
  </div>
  <section class="kpis" id="kpis" aria-label="Summary"></section>
  <div class="grid">
    <section class="card wide"><h2>Calls over time</h2><p class="note" id="time-note"></p><div class="legend" id="legend-agents"></div><div class="chart" id="c-time"></div></section>
    <section class="card"><h2>Outcome by agent</h2><div class="legend" id="legend-outcomes"></div><div class="chart" id="c-outcome"></div></section>
    <section class="card"><h2>Who asks whom</h2><p class="note">Calls from each caller (rows) to each agent (columns).</p><div class="chart" id="c-matrix"></div></section>
    <section class="card wide"><h2>Time per call</h2><p class="note">Each dot is one call, on a log scale. Filled: answered. Ring: refused, failed, timed out or cancelled. The tick marks the median.</p><div class="chart" id="c-time-per-call"></div></section>
    <section class="card wide"><h2>By agent</h2><div class="table-wrap"><table id="t-agents"></table></div></section>
    <section class="card wide"><h2>Recent calls</h2><div class="table-wrap"><table id="t-recent"></table></div></section>
  </div>
  <p class="empty" id="empty" hidden>No calls match these filters.</p>
</div>
<div class="tooltip" id="tooltip" role="status" hidden></div>
<script type="application/json" id="hub-data">${embed(data)}</script>
<script>${CLIENT}</script>
</body>
</html>
`;
}

const CSS = `
.viz-root {
  color-scheme: light;
  --page: #f9f9f9; --surface: #ffffff; --ink: #191919; --ink-2: #666666;
  --grid: #e7e7e7; --axis: #c2c2c2; --ring: rgba(11,11,11,0.10);
  --s1: #257de0; --s2: #f47230; --s3: #00b894; --s4: #f2a600; --s5: #ee7fac; --s6: #008a17; --s7: #6a4ce2; --s8: #ec4647;
  --other: #a3a3a3;
  --good: #0aac23; --warning: #fbb315; --serious: #f18a59; --critical: #dc3c3d; --neutral: #a3a3a3;
  --q1: #cce3fd; --q2: #9dc8f7; --q3: #6aabf1; --q4: #338ced; --q5: #2370cd; --q6: #1757ac; --q7: #0e3d7e;
}
@media (prefers-color-scheme: dark) {
  :root:where(:not([data-theme="light"])) .viz-root {
    color-scheme: dark;
    --page: #0b0b0b; --surface: #191919; --ink: #efefef; --ink-2: #9c9c9c;
    --grid: #303030; --axis: #474747; --ring: rgba(255,255,255,0.10);
    --s1: #338ced; --s2: #e76624; --s3: #00a888; --s4: #d28e05; --s5: #e24d8b; --s6: #0aac23; --s7: #9887ef; --s8: #eb6263;
    --other: #6b6b6b; --neutral: #6b6b6b;
  }
}
:root[data-theme="dark"] .viz-root {
  color-scheme: dark;
  --page: #0b0b0b; --surface: #191919; --ink: #efefef; --ink-2: #9c9c9c;
  --grid: #303030; --axis: #474747; --ring: rgba(255,255,255,0.10);
  --s1: #338ced; --s2: #e76624; --s3: #00a888; --s4: #d28e05; --s5: #e24d8b; --s6: #0aac23; --s7: #9887ef; --s8: #eb6263;
  --other: #6b6b6b; --neutral: #6b6b6b;
}
* { box-sizing: border-box; }
body { margin: 0; }
.viz-root { min-height: 100vh; background: var(--page); color: var(--ink); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; padding: 24px; }
header h1 { font-size: 22px; margin: 0; font-weight: 600; }
.sub, .note { color: var(--ink-2); margin: 4px 0 0; }
.note { font-size: 13px; margin: 0 0 8px; }
.filters { display: flex; flex-wrap: wrap; gap: 12px; margin: 20px 0 16px; }
.filters label { color: var(--ink-2); font-size: 13px; display: flex; align-items: center; gap: 6px; }
.filters select { font: inherit; color: var(--ink); background: var(--surface); border: 1px solid var(--ring); border-radius: 8px; padding: 5px 8px; }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(106px, 1fr)); gap: 12px; margin-bottom: 16px; }
.kpi { background: var(--surface); border: 1px solid var(--ring); border-radius: 12px; padding: 14px 16px; }
.kpi .label { color: var(--ink-2); font-size: 13px; }
.kpi .value { font-size: 28px; font-weight: 600; margin-top: 2px; }
.kpi .detail { color: var(--ink-2); font-size: 12px; }
.grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.card { background: var(--surface); border: 1px solid var(--ring); border-radius: 12px; padding: 16px 18px; min-width: 0; }
.card.wide { grid-column: 1 / -1; }
@media (max-width: 900px) { .grid { grid-template-columns: minmax(0, 1fr); } }
.card h2 { font-size: 15px; font-weight: 600; margin: 0 0 4px; }
.legend { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 6px 0 8px; color: var(--ink-2); font-size: 13px; }
.legend span { display: inline-flex; align-items: center; gap: 6px; }
.legend i { width: 10px; height: 10px; border-radius: 3px; display: inline-block; }
.chart svg { display: block; width: 100%; height: auto; overflow: visible; }
.chart text { fill: var(--ink-2); font-size: 12px; }
.chart text.ink { fill: var(--ink); }
.chart .hit { fill: transparent; }
.chart .mark { transition: opacity 120ms; }
.chart .mark.dim { opacity: 0.35; }
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 13px; }
th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid var(--grid); vertical-align: top; }
th { color: var(--ink-2); font-weight: 500; white-space: nowrap; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
td.why { color: var(--ink-2); max-width: 420px; overflow-wrap: anywhere; }
td.nowrap, th.nowrap { white-space: nowrap; }
.status { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.status b { display: inline-grid; place-items: center; width: 16px; height: 16px; border-radius: 50%; color: #fff; font-size: 11px; font-weight: 700; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; }
.tooltip { position: fixed; pointer-events: none; z-index: 10; background: var(--surface); color: var(--ink); border: 1px solid var(--ring);
  border-radius: 8px; padding: 8px 10px; font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; box-shadow: 0 4px 16px rgba(0,0,0,0.12); max-width: 320px; }
.tooltip .v { font-weight: 600; font-size: 14px; }
.tooltip .k { color: var(--ink-2); }
.tooltip .row { display: flex; align-items: center; gap: 6px; }
.tooltip .key { width: 12px; height: 2px; border-radius: 1px; display: inline-block; }
.empty { color: var(--ink-2); text-align: center; padding: 40px; }
@media (forced-colors: active) { .chart .mark { stroke: CanvasText; stroke-width: 1px; } }
`;

// Runs in the page. Data arrives as JSON; every name and message is inserted with textContent.
const CLIENT = String.raw`
"use strict";
const DATA = JSON.parse(document.getElementById("hub-data").textContent);
const SVGNS = "http://www.w3.org/2000/svg";
const OUTCOMES = [
  { id: "answered", label: "Answered", color: "var(--good)", icon: "✓" },
  { id: "refused", label: "Refused", color: "var(--warning)", icon: "!", dark: true },
  { id: "cancelled", label: "Cancelled", color: "var(--neutral)", icon: "–" },
  { id: "timeout", label: "Timed out", color: "var(--serious)", icon: "⌛" },
  { id: "failed", label: "Failed", color: "var(--critical)", icon: "✕" },
];
const OUTCOME = Object.fromEntries(OUTCOMES.map((o) => [o.id, o]));

// Colour follows the agent, in config order, never its rank in the current filter.
const agentOrder = [...DATA.agents];
for (const r of DATA.rows) if (!agentOrder.includes(r.agent)) agentOrder.push(r.agent);
const agentColor = (name) => { const i = agentOrder.indexOf(name); return i >= 0 && i < 8 ? "var(--s" + (i + 1) + ")" : "var(--other)"; };

const $ = (id) => document.getElementById(id);
function el(tag, attrs = {}, text) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text != null) node.textContent = text;
  return node;
}
function svgEl(tag, attrs = {}, text) {
  const node = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text != null) node.textContent = text;
  return node;
}

// --- numbers ---
const fmtInt = new Intl.NumberFormat();
function fmtMs(ms) {
  if (ms == null) return "-";
  if (ms < 1000) return Math.round(ms) + " ms";
  const s = ms / 1000;
  if (s < 60) return (s < 10 ? s.toFixed(1) : Math.round(s)) + " s";
  const m = Math.floor(s / 60);
  return m + " min " + Math.round(s - m * 60) + " s";
}
function quantile(values, q) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
const pct = (n, d) => (d ? Math.round((100 * n) / d) + "%" : "-");
function niceMax(v) {
  if (v <= 5) return Math.max(1, Math.ceil(v));
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
const dtf = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const hourFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

// --- tooltip ---
const tip = $("tooltip");
function showTip(event, lines) {
  tip.replaceChildren();
  for (const line of lines) {
    const row = el("div", { class: "row" });
    if (line.key) row.append(el("span", { class: "key", style: "background:" + line.key }));
    if (line.value != null) row.append(el("span", { class: "v" }, line.value));
    if (line.label != null) row.append(el("span", { class: "k" }, line.label));
    tip.append(row);
  }
  tip.hidden = false;
  const box = tip.getBoundingClientRect();
  let x = event.clientX + 14, y = event.clientY + 14;
  if (x + box.width > innerWidth - 8) x = event.clientX - box.width - 14;
  if (y + box.height > innerHeight - 8) y = event.clientY - box.height - 14;
  tip.style.left = Math.max(8, x) + "px";
  tip.style.top = Math.max(8, y) + "px";
}
function hideTip() { tip.hidden = true; }
function hoverable(node, lines, mark) {
  node.setAttribute("tabindex", "0");
  const on = (e) => {
    const point = e.clientX != null ? e : (() => { const b = node.getBoundingClientRect(); return { clientX: b.right, clientY: b.top }; })();
    showTip(point, lines());
    if (mark) mark.style.filter = "brightness(1.12)";
  };
  const off = () => { hideTip(); if (mark) mark.style.filter = ""; };
  node.addEventListener("pointermove", on);
  node.addEventListener("focus", on);
  node.addEventListener("pointerleave", off);
  node.addEventListener("blur", off);
}

// Bar with rounded corners only at its data end.
function barPath(x, y, w, h, r, end) {
  r = Math.max(0, Math.min(r, w / 2, h));
  if (end === "top") return "M" + x + "," + (y + h) + "V" + (y + r) + "Q" + x + "," + y + " " + (x + r) + "," + y + "H" + (x + w - r) + "Q" + (x + w) + "," + y + " " + (x + w) + "," + (y + r) + "V" + (y + h) + "Z";
  if (end === "right") return "M" + x + "," + y + "H" + (x + w - r) + "Q" + (x + w) + "," + y + " " + (x + w) + "," + (y + r) + "V" + (y + h - r) + "Q" + (x + w) + "," + (y + h) + " " + (x + w - r) + "," + (y + h) + "H" + x + "Z";
  return "M" + x + "," + y + "h" + w + "v" + h + "h" + -w + "Z";
}

// --- filters ---
const state = { range: 0, agent: "", caller: "", mode: "" };
function fillSelect(select, values) {
  for (const v of values) select.append(el("option", { value: v }, v));
}
fillSelect($("f-agent"), agentOrder.filter((a) => DATA.rows.some((r) => r.agent === a)));
fillSelect($("f-caller"), [...new Set(DATA.rows.map((r) => r.caller))].sort());
for (const [id, key] of [["f-range", "range"], ["f-agent", "agent"], ["f-caller", "caller"], ["f-mode", "mode"]]) {
  $(id).addEventListener("change", (e) => { state[key] = key === "range" ? Number(e.target.value) : e.target.value; draw(); });
}
function filtered() {
  const since = state.range ? Date.now() - state.range * 3600e3 : -Infinity;
  return DATA.rows.filter((r) => r.t >= since && (!state.agent || r.agent === state.agent) &&
    (!state.caller || r.caller === state.caller) && (state.mode === "" || String(r.ro) === state.mode));
}

// --- pieces ---
function kpis(rows) {
  const done = rows.filter((r) => r.out === "answered");
  const times = done.map((r) => r.ms).filter((v) => v != null);
  const ro = rows.filter((r) => r.ro === 1).length;
  const known = rows.filter((r) => r.ro != null).length;
  const count = (o) => rows.filter((r) => r.out === o).length;
  const tiles = [
    ["Calls", fmtInt.format(rows.length), (new Set(rows.map((r) => r.agent)).size === 1 ? "1 agent" : new Set(rows.map((r) => r.agent)).size + " agents")],
    ["Answered", pct(done.length, rows.length), fmtInt.format(done.length) + " calls"],
    ["Median time", fmtMs(quantile(times, 0.5)), "p90 " + fmtMs(quantile(times, 0.9))],
    ["Failed", fmtInt.format(count("failed")), "plus " + count("timeout") + " timed out, " + count("cancelled") + " cancelled"],
    ["Refused", fmtInt.format(count("refused")), "by the depth, in-flight or edit-lock guard"],
    ["Read-only", pct(ro, known), known < rows.length ? "of " + known + " calls; " + (rows.length - known) + " older ones did not record it" : "of calls"],
  ];
  $("kpis").replaceChildren(...tiles.map(([label, value, detail]) => {
    const tile = el("div", { class: "kpi" });
    tile.append(el("div", { class: "label" }, label), el("div", { class: "value" }, value), el("div", { class: "detail" }, detail));
    return tile;
  }));
}

function legend(target, items, shape) {
  $(target).replaceChildren(...items.map((item) => {
    const span = el("span");
    const swatch = el("i", { style: "background:" + item.color + (shape === "line" ? ";height:2px" : "") });
    span.append(swatch, document.createTextNode(item.label));
    return span;
  }));
}

function chartBox(id, height) {
  const host = $(id);
  const width = Math.max(320, host.clientWidth || 600);
  const svg = svgEl("svg", { viewBox: "0 0 " + width + " " + height, role: "img" });
  host.replaceChildren(svg);
  return { svg, width, height };
}

function timeChart(rows) {
  const agents = agentOrder.filter((a) => rows.some((r) => r.agent === a));
  legend("legend-agents", agents.map((a) => ({ label: a, color: agentColor(a) })));
  const { svg, width, height } = chartBox("c-time", 240);
  svg.setAttribute("aria-label", "Calls over time, stacked by agent");
  if (!rows.length) return;
  const first = rows[0].t, last = rows[rows.length - 1].t;
  const span = Math.max(1, last - first);
  const unit = span <= 72 * 3600e3 ? 3600e3 : span <= 120 * 86400e3 ? 86400e3 : 7 * 86400e3;
  const floorTo = (t) => { const d = new Date(t); if (unit === 3600e3) d.setMinutes(0, 0, 0); else { d.setHours(0, 0, 0, 0); if (unit > 86400e3) d.setDate(d.getDate() - d.getDay()); } return d.getTime(); };
  const start = floorTo(first);
  const buckets = [];
  for (let t = start; t <= last; t += unit) buckets.push({ t, counts: {} });
  for (const r of rows) {
    const b = buckets[Math.min(buckets.length - 1, Math.floor((r.t - start) / unit))];
    b.counts[r.agent] = (b.counts[r.agent] || 0) + 1;
  }
  $("time-note").textContent = "Calls per " + (unit === 3600e3 ? "hour" : unit === 86400e3 ? "day" : "week") + ", by agent.";
  const m = { l: 36, r: 8, t: 8, b: 26 };
  const plotW = width - m.l - m.r, plotH = height - m.t - m.b;
  const max = niceMax(Math.max(...buckets.map((b) => Object.values(b.counts).reduce((a, c) => a + c, 0))));
  const y = (v) => m.t + plotH - (v / max) * plotH;
  for (const v of [0, max / 2, max]) {
    svg.append(svgEl("line", { x1: m.l, x2: width - m.r, y1: y(v), y2: y(v), stroke: v === 0 ? "var(--axis)" : "var(--grid)", "stroke-width": 1 }));
    svg.append(svgEl("text", { x: m.l - 6, y: y(v) + 4, "text-anchor": "end" }, fmtInt.format(v)));
  }
  const step = plotW / buckets.length;
  const barW = Math.max(2, Math.min(28, step * 0.7));
  const labelEvery = Math.ceil(buckets.length / Math.max(1, Math.floor(plotW / 70)));
  buckets.forEach((b, i) => {
    const x = m.l + i * step + (step - barW) / 2;
    let acc = 0;
    const present = agents.filter((a) => b.counts[a]);
    present.forEach((a, j) => {
      const v = b.counts[a];
      const top = y(acc + v), bottom = y(acc);
      const gap = j > 0 ? 2 : 0; // surface gap between stacked segments
      const h = Math.max(1, bottom - top - gap);
      const path = svgEl("path", { class: "mark", d: barPath(x, top, barW, h, 4, j === present.length - 1 ? "top" : "none"), fill: agentColor(a) });
      svg.append(path);
      acc += v;
    });
    const total = present.reduce((s, a) => s + b.counts[a], 0);
    const hit = svgEl("rect", { class: "hit", x: m.l + i * step, y: m.t, width: step, height: plotH });
    hoverable(hit, () => [
      { value: fmtInt.format(total) + " calls", label: unit === 3600e3 ? dtf.format(b.t) : dayFmt.format(b.t) },
      ...present.map((a) => ({ key: agentColor(a), value: fmtInt.format(b.counts[a]), label: a })),
    ]);
    svg.append(hit);
    if (i % labelEvery === 0) {
      svg.append(svgEl("text", { x: m.l + i * step + step / 2, y: height - 8, "text-anchor": "middle" }, unit === 3600e3 ? hourFmt.format(b.t) : dayFmt.format(b.t)));
    }
  });
}

function outcomeChart(rows) {
  const present = OUTCOMES.filter((o) => rows.some((r) => r.out === o.id));
  legend("legend-outcomes", present.map((o) => ({ label: o.icon + " " + o.label, color: o.color })));
  const agents = agentOrder.filter((a) => rows.some((r) => r.agent === a));
  const rowH = 30;
  const { svg, width } = chartBox("c-outcome", Math.max(60, agents.length * rowH + 10));
  svg.setAttribute("aria-label", "Outcome of calls by agent");
  const labelW = 96, countW = 44;
  const plotW = width - labelW - countW;
  const max = Math.max(1, ...agents.map((a) => rows.filter((r) => r.agent === a).length));
  agents.forEach((a, i) => {
    const mine = rows.filter((r) => r.agent === a);
    const y = 6 + i * rowH;
    svg.append(svgEl("text", { x: 0, y: y + 15, class: "ink" }, a));
    let x = labelW;
    const parts = present.map((o) => [o, mine.filter((r) => r.out === o.id).length]).filter(([, n]) => n);
    parts.forEach(([o, n], j) => {
      const w = Math.max(2, (n / max) * plotW - (j < parts.length - 1 ? 2 : 0));
      const mark = svgEl("path", { class: "mark", d: barPath(x, y + 4, w, 16, 4, j === parts.length - 1 ? "right" : "none"), fill: o.color });
      svg.append(mark);
      const hit = svgEl("rect", { class: "hit", x, y, width: Math.max(w, 8), height: 24 });
      hoverable(hit, () => [{ key: o.color, value: fmtInt.format(n) + " " + o.label.toLowerCase(), label: a + " · " + pct(n, mine.length) }], mark);
      svg.append(hit);
      x += w + 2;
    });
    svg.append(svgEl("text", { x: x + 4, y: y + 16, class: "ink" }, fmtInt.format(mine.length)));
  });
}

function matrixChart(rows) {
  const agents = agentOrder.filter((a) => rows.some((r) => r.agent === a));
  const callers = [...new Set(rows.map((r) => r.caller))].sort((a, b) => rows.filter((r) => r.caller === b).length - rows.filter((r) => r.caller === a).length);
  const cellH = 30, top = 22, labelW = 110;
  const { svg, width } = chartBox("c-matrix", top + callers.length * cellH + 6);
  svg.setAttribute("aria-label", "Calls from each caller to each agent");
  if (!agents.length) return;
  const cellW = Math.max(40, (width - labelW) / agents.length);
  const counts = (c, a) => rows.filter((r) => r.caller === c && r.agent === a).length;
  const max = Math.max(1, ...callers.flatMap((c) => agents.map((a) => counts(c, a))));
  agents.forEach((a, j) => svg.append(svgEl("text", { x: labelW + j * cellW + cellW / 2, y: 14, "text-anchor": "middle" }, a)));
  callers.forEach((c, i) => {
    const y = top + i * cellH;
    svg.append(svgEl("text", { x: 0, y: y + 19, class: "ink" }, c.length > 14 ? c.slice(0, 13) + "…" : c));
    agents.forEach((a, j) => {
      const n = counts(c, a);
      const x = labelW + j * cellW;
      const step = n ? Math.min(7, 1 + Math.floor((n / max) * 6.999)) : 0;
      const cell = svgEl("rect", { class: "mark", x: x + 1, y: y + 1, width: cellW - 2, height: cellH - 2, rx: 4, fill: step ? "var(--q" + step + ")" : "var(--grid)", "fill-opacity": step ? 1 : 0.5 });
      svg.append(cell);
      if (n) svg.append(svgEl("text", { x: x + cellW / 2, y: y + 19, "text-anchor": "middle", style: "fill:" + (step >= 4 ? "#ffffff" : "#191919") }, fmtInt.format(n)));
      hoverable(cell, () => [{ value: fmtInt.format(n) + " calls", label: c + " → " + a }], cell);
    });
  });
}

function durationChart(rows) {
  const agents = agentOrder.filter((a) => rows.some((r) => r.agent === a && r.ms != null));
  const rowH = 34, m = { l: 96, r: 12, t: 6, b: 26 };
  const { svg, width, height } = chartBox("c-time-per-call", m.t + agents.length * rowH + m.b);
  svg.setAttribute("aria-label", "Duration of each call by agent, log scale");
  const timed = rows.filter((r) => r.ms != null && agents.includes(r.agent));
  if (!timed.length) return;
  const TICKS = [[100, "0.1 s"], [1000, "1 s"], [10000, "10 s"], [60000, "1 min"], [600000, "10 min"], [3600000, "1 h"], [36000000, "10 h"]];
  // Not Math.min(...values): a call takes only about 100,000 arguments, and the log keeps growing.
  const lo = Math.max(100, timed.reduce((least, r) => Math.min(least, r.ms), Infinity));
  const hi = timed.reduce((most, r) => Math.max(most, r.ms), 0);
  const from = [...TICKS].reverse().find(([v]) => v <= lo) ?? TICKS[0];
  const to = TICKS.find(([v]) => v >= hi) ?? TICKS[TICKS.length - 1];
  const top = Math.max(to[0], from[0] * 10);
  const minLog = Math.log10(from[0]), maxLog = Math.log10(top);
  const plotW = width - m.l - m.r;
  const x = (ms) => m.l + ((Math.log10(Math.min(Math.max(ms, from[0]), top)) - minLog) / (maxLog - minLog)) * plotW;
  for (const [v, label] of TICKS.filter(([v]) => v >= from[0] && v <= top)) {
    svg.append(svgEl("line", { x1: x(v), x2: x(v), y1: m.t, y2: height - m.b, stroke: "var(--grid)" }));
    svg.append(svgEl("text", { x: x(v), y: height - 8, "text-anchor": "middle" }, label));
  }
  agents.forEach((a, i) => {
    const cy = m.t + i * rowH + rowH / 2;
    svg.append(svgEl("text", { x: 0, y: cy + 4, class: "ink" }, a));
    const mine = timed.filter((r) => r.agent === a);
    const color = agentColor(a);
    mine.forEach((r, k) => {
      const jitter = ((k * 7919) % 13 - 6) * 1.2; // fixed spread, so a redraw does not move dots
      const answered = r.out === "answered";
      const dot = svgEl("circle", { class: "mark", cx: x(r.ms), cy: cy + jitter, r: 4.5,
        fill: answered ? color : "var(--surface)", stroke: answered ? "var(--surface)" : color, "stroke-width": 2 });
      svg.append(dot);
      const hit = svgEl("circle", { class: "hit", cx: x(r.ms), cy: cy + jitter, r: 10 });
      hoverable(hit, () => [
        { key: color, value: fmtMs(r.ms), label: a + " · " + OUTCOME[r.out].label },
        { label: dtf.format(r.t) + " · from " + r.caller + (r.ro === 1 ? " · read-only" : r.ro === 0 ? " · edit" : "") },
      ], dot);
      svg.append(hit);
    });
    const median = quantile(mine.filter((r) => r.out === "answered").map((r) => r.ms), 0.5);
    if (median != null) svg.append(svgEl("line", { x1: x(median), x2: x(median), y1: cy - 12, y2: cy + 12, stroke: "var(--ink)", "stroke-width": 2, "stroke-linecap": "round" }));
  });
}

function statusCell(out) {
  const o = OUTCOME[out];
  const cell = el("span", { class: "status" });
  cell.append(el("b", { style: "background:" + o.color + (o.dark ? ";color:#0b0b0b" : "") }, o.icon), document.createTextNode(o.label));
  return cell;
}

function table(id, head, body) {
  const t = $(id);
  const thead = el("thead"), tr = el("tr");
  for (const [label, cls] of head) tr.append(el("th", cls ? { class: cls } : {}, label));
  thead.append(tr);
  const tbody = el("tbody");
  for (const cells of body) {
    const row = el("tr");
    cells.forEach((cell, i) => {
      const td = el("td", head[i][1] ? { class: head[i][1] } : {});
      if (cell instanceof Node) td.append(cell); else td.textContent = cell;
      row.append(td);
    });
    tbody.append(row);
  }
  t.replaceChildren(thead, tbody);
}

function agentTable(rows) {
  const agents = agentOrder.filter((a) => rows.some((r) => r.agent === a));
  table("t-agents", [["Agent", "nowrap"], ["Calls", "num"], ["Answered", "num"], ["Failed", "num"], ["Timed out", "num"], ["Refused", "num"],
    ["Median", "num"], ["p90", "num"], ["Read-only", "num"], ["Worker reused", "num"]], agents.map((a) => {
    const mine = rows.filter((r) => r.agent === a);
    const n = (o) => mine.filter((r) => r.out === o).length;
    const times = mine.filter((r) => r.out === "answered" && r.ms != null).map((r) => r.ms);
    const pooled = mine.filter((r) => r.worker);
    const name = el("span");
    name.append(el("span", { class: "swatch", style: "background:" + agentColor(a) }), document.createTextNode(a));
    return [name, fmtInt.format(mine.length), pct(n("answered"), mine.length), fmtInt.format(n("failed")), fmtInt.format(n("timeout")),
      fmtInt.format(n("refused")), fmtMs(quantile(times, 0.5)), fmtMs(quantile(times, 0.9)),
      pct(mine.filter((r) => r.ro === 1).length, mine.filter((r) => r.ro != null).length),
      pooled.length ? pct(pooled.filter((r) => r.reused).length, pooled.length) : "-"];
  }));
}

function recentTable(rows) {
  const recent = rows.slice(-60).reverse();
  const head = [["When", "nowrap"], ["Caller → agent"], ["Mode", "nowrap"], ["Time", "num"], ["Outcome"], ["Folder"], ["Error or refusal", "why"]];
  if (DATA.prompts) head.push(["Prompt", "why"]);
  table("t-recent", head, recent.map((r) => {
    const cells = [dtf.format(r.t), r.caller + " → " + r.agent + (r.depth ? " (depth " + r.depth + ")" : ""),
      r.ro === 1 ? "read-only" : r.ro === 0 ? "edit" : "-", fmtMs(r.ms), statusCell(r.out), r.folder, r.why];
    if (DATA.prompts) cells.push(r.prompt ?? "");
    return cells;
  }));
}

function draw() {
  const rows = filtered();
  const empty = !rows.length;
  $("empty").hidden = !empty;
  document.querySelector(".grid").hidden = empty;
  $("kpis").hidden = empty;
  const all = DATA.rows;
  $("subtitle").textContent = all.length
    ? fmtInt.format(all.length) + " calls logged from " + dtf.format(all[0].t) + " to " + dtf.format(all[all.length - 1].t) + ". Built " + dtf.format(DATA.generated) + "."
    : "The call log is empty.";
  if (empty) return;
  kpis(rows);
  timeChart(rows);
  outcomeChart(rows);
  matrixChart(rows);
  durationChart(rows);
  agentTable(rows);
  recentTable(rows);
}
let resizeTimer;
addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(draw, 150); });
draw();
`;

// --- main ---
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (!existsSync(logFile)) {
    console.error(`No call log at ${logFile} yet. Make a hub call first.`);
    process.exit(1);
  }
  const rows = toRows(readFileSync(logFile, "utf8"), { prompts: withPrompts });
  const agentOrder = Object.keys(loadConfig().agents);
  writeFileSync(outFile, render(rows, agentOrder));
  console.log(`Wrote ${outFile} (${rows.length} calls${withPrompts ? ", with prompts" : ""}).`);
  if (argv.includes("--open")) {
    const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", outFile]]
      : process.platform === "darwin" ? ["open", [outFile]] : ["xdg-open", [outFile]];
    spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
  }
}
