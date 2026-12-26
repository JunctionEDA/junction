// pcbdialogs/point-probe-model — what the Point Analysis pane shows, worked out from the engine's answer and nothing
// else: the request it sends (kind "point_probe", pcbnew/analysis/point_probe.cpp through the shared engine), the
// answer's generic `values` rows grouped and formatted, the header line, the profile plot's series and 1-2-5 ticks,
// and the deltas between two pinned probes.  No physics here: every number comes from the solvers (TS is UI only).
// Pure (no DOM), so point-probe-model.test.ts runs it under node.
import { niceStep, TRACE_COLORS } from "../../sim/plot";

export type ProbeGroup = "where" | "stackup" | "line" | "dc" | "states" | "thermal" | "si";
/** One display-ready row of the answer (spec: `values`). */
export interface ProbeValue { group: string; name: string; value: number | string | boolean | null; unit?: string; from?: string; estimated?: boolean; note?: string }
export interface ProbeSeries { name: string; unit?: string; values: (number | null)[] }
export interface ProbeProfile { s_mm: number[]; probe_s_mm?: number; layers?: string[]; series: ProbeSeries[]; path?: [number, number][] }
export interface ProbeAnswer {
  ok?: boolean; error?: string;
  at?: { x: number; y: number; layer?: string };
  item?: { type?: string; uuid?: string; net?: string; ref?: string; pad?: string; width_mm?: number; drill_mm?: number; length_mm?: number };
  net?: { name?: string; class?: string; volts?: number; interface?: string; pair?: string };
  stackup?: Record<string, unknown>; line?: Record<string, unknown>; dc?: Record<string, unknown>; thermal?: Record<string, unknown>; si?: Record<string, unknown>;
  profile?: ProbeProfile;
  values?: ProbeValue[];
  assumed?: string[]; notes?: string[];
}
export interface ProbeRequestIn { x: number; y: number; layer?: string; item?: string; net?: string; current?: number; analyses?: string[] }

/** The request the pane sends (the MCP's simulate_power mode "point" sends the same keys). */
export function probeRequest(p: ProbeRequestIn): { kind: string; [k: string]: unknown } {
  const r = (v: number): number => Math.round(v * 1e4) / 1e4;
  const rq: { kind: string; [k: string]: unknown } = { kind: "point_probe", x: r(p.x), y: r(p.y), profile: true };
  if (p.layer) rq.layer = p.layer;
  if (p.item) rq.item = p.item;
  if (p.net) rq.net = p.net;
  if (typeof p.current === "number" && isFinite(p.current) && p.current > 0) rq.current = p.current;
  if (p.analyses && p.analyses.length) rq.analyses = p.analyses.slice();
  return rq;
}

/** What went wrong, in words, or null when the answer can be shown. */
export function answerError(a: ProbeAnswer | null | undefined): string | null {
  if (!a) return "The board engine gave no answer for this point.";
  if (typeof a.error === "string" && a.error) return a.error;
  if (a.ok === false) return "The board engine could not analyse this point.";
  return null;
}

// ---------------------------------------------------------------- rows
export const GROUP_ORDER: ProbeGroup[] = ["where", "stackup", "line", "dc", "states", "thermal", "si"];
export const GROUP_TITLES: Record<string, string> = { where: "Where", stackup: "Stackup here", line: "Line", dc: "DC", states: "Possible states", thermal: "Thermal", si: "Signal" };

/** A number to three significant figures (whole numbers from 1000 up), without trailing zeros; text as it is. */
export function formatNumber(v: number): string {
  if (!isFinite(v)) return v > 0 ? "∞" : v < 0 ? "-∞" : "-";
  if (v === 0) return "0";
  const a = Math.abs(v);
  if (a >= 1000) return String(Math.round(v));
  let t = v.toPrecision(3);
  if (/e/.test(t)) t = String(Number(t));
  if (t.includes(".")) t = t.replace(/0+$/, "").replace(/\.$/, "");
  return t;
}
export function formatValue(v: ProbeValue["value"]): string {
  if (v === null || v === undefined) return "-";
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "number") return formatNumber(v);
  return String(v);
}
/** The Source column: where the number came from ("computed", "stackup", "datasheet p.4", "typical", "assumed", "given"). */
export function sourceText(from: string | undefined): string { return from && from.trim() ? from.trim() : "computed"; }

export interface DisplayRow { key: string; group: string; name: string; value: string; unit: string; source: string; estimated: boolean; tip: string; raw: ProbeValue["value"] }
/** One row as the pane shows it: an estimate's value starts with "~" and its tooltip names its source. */
export function displayRow(v: ProbeValue): DisplayRow {
  const est = !!v.estimated, source = sourceText(v.from);
  const tipParts = [est ? `Estimated: ${source}` : `From: ${source}`]; if (v.note) tipParts.push(v.note);
  return { key: rowKey(v), group: v.group, name: displayName(v.name), value: (est ? "~" : "") + formatValue(v.value), unit: v.unit || "", source, estimated: est, tip: tipParts.join(". "), raw: v.value };
}
/** The engine names rows in lower case ("drop", "solid reference"); the pane starts them with a capital (Z0, Er stay). */
export const displayName = (n: string): string => (n ? n.charAt(0).toUpperCase() + n.slice(1) : n);
export const rowKey = (v: { group: string; name: string }): string => `${v.group}\u0000${v.name}`;

export interface RowGroup { group: string; title: string; rows: DisplayRow[] }
/** The rows grouped in the spec's order (Where, Stackup here, Line, DC, Thermal, Signal), then any other group as named. */
export function groupRows(values: ProbeValue[] | undefined): RowGroup[] {
  const by = new Map<string, DisplayRow[]>();
  for (const v of values || []) {
    if (!v || typeof v.name !== "string") continue;
    const g = typeof v.group === "string" && v.group ? v.group : "where";
    if (!by.has(g)) by.set(g, []);
    by.get(g)!.push(displayRow(Object.assign({}, v, { group: g })));
  }
  const order = [...GROUP_ORDER.filter((g) => by.has(g)), ...Array.from(by.keys()).filter((g) => !GROUP_ORDER.includes(g as ProbeGroup))];
  return order.map((g) => ({ group: g, title: GROUP_TITLES[g] || g.charAt(0).toUpperCase() + g.slice(1), rows: by.get(g)! }));
}

// ---------------------------------------------------------------- header
const TYPE_NAMES: Record<string, string> = { track: "Track", arc: "Arc", via: "Via", pad: "Pad", zone: "Zone", board: "Board" };
/** The item the point landed on, as the header names it ("Pad U1.3", "Track", "Board"). */
export function itemLabel(a: ProbeAnswer): string {
  const it = a.item; if (!it || !it.type) return "Board";
  const base = TYPE_NAMES[it.type] || it.type;
  if (it.type === "pad" && it.ref) return `${base} ${it.ref}${it.pad ? "." + it.pad : ""}`;
  if (it.ref) return `${base} (${it.ref})`;
  return base;
}
export interface Header { item: string; net: string; layer: string; at: string }
export function headerOf(a: ProbeAnswer, fallback?: { x: number; y: number; layer?: string }): Header {
  const at = a.at || fallback;
  return {
    item: itemLabel(a),
    net: (a.net && a.net.name) || (a.item && a.item.net) || "",
    layer: (a.at && a.at.layer) || (fallback && fallback.layer) || "",
    at: at ? `${formatCoord(at.x)}, ${formatCoord(at.y)} mm` : "",
  };
}
const formatCoord = (v: number): string => (isFinite(v) ? (Math.round(v * 1000) / 1000).toFixed(3).replace(/0+$/, "").replace(/\.$/, "") : "-");

// ---------------------------------------------------------------- profile plot
/** One colour per quantity, from the simulator's trace colours (SIM_PLOT_COLORS), never yellow on white. */
const SERIES_COLOUR: Record<string, string> = { V: TRACE_COLORS[0], I: TRACE_COLORS[1], T: TRACE_COLORS[4], Z0: TRACE_COLORS[2] };
const SPARE = [TRACE_COLORS[3], TRACE_COLORS[6], TRACE_COLORS[7], TRACE_COLORS[10]];
const SERIES_TITLE: Record<string, string> = { V: "Voltage", I: "Current", T: "Temperature", Z0: "Impedance" };
export interface PlotSeries { name: string; title: string; unit: string; colour: string; xs: number[]; ys: (number | null)[]; min: number; max: number; ticks: number[] }
export interface PlotModel { s: number[]; sMin: number; sMax: number; sTicks: number[]; probe: number | null; series: PlotSeries[] }

/** Tick positions at a 1, 2 or 5 × 10ⁿ step covering [lo, hi] with about `n` ticks, and the range widened to them. */
export function ticks(lo: number, hi: number, n = 4): { min: number; max: number; ticks: number[] } {
  if (!isFinite(lo) || !isFinite(hi)) return { min: 0, max: 1, ticks: [0, 1] };
  if (hi < lo) [lo, hi] = [hi, lo];
  if (hi - lo < 1e-12 * Math.max(1, Math.abs(hi))) { const d = Math.abs(hi) > 0 ? Math.abs(hi) * 0.05 : 1; lo -= d; hi += d; }
  const step = niceStep(hi - lo, n);
  const min = Math.floor(lo / step + 1e-9) * step, max = Math.ceil(hi / step - 1e-9) * step;
  const out: number[] = []; for (let v = min, i = 0; v <= max + step * 1e-6 && i < 50; v += step, i++) out.push(Math.abs(v) < step * 1e-9 ? 0 : +v.toPrecision(12));
  return { min, max, ticks: out };
}

/** The profile block as the plot draws it: one strip per series sharing the distance axis, or null with nothing to draw. */
export function plotModel(p: ProbeProfile | undefined | null): PlotModel | null {
  if (!p || !Array.isArray(p.s_mm) || p.s_mm.length < 2 || !Array.isArray(p.series)) return null;
  const s = p.s_mm.filter((v) => typeof v === "number");
  if (s.length !== p.s_mm.length) return null;
  const sx = ticks(Math.min(...s), Math.max(...s), 6);
  let spare = 0;
  const series: PlotSeries[] = [];
  for (const se of p.series) {
    if (!se || !Array.isArray(se.values)) continue;
    const ys = s.map((_, i) => { const v = se.values[i]; return typeof v === "number" && isFinite(v) ? v : null; });
    const finite = ys.filter((v): v is number => v !== null); if (!finite.length) continue;
    const yt = ticks(Math.min(...finite), Math.max(...finite), 3);
    series.push({ name: se.name, title: SERIES_TITLE[se.name] || se.name, unit: se.unit || "", colour: SERIES_COLOUR[se.name] || SPARE[spare++ % SPARE.length], xs: s, ys, min: yt.min, max: yt.max, ticks: yt.ticks });
  }
  if (!series.length) return null;
  const probe = typeof p.probe_s_mm === "number" && isFinite(p.probe_s_mm) ? p.probe_s_mm : null;
  return { s, sMin: sx.min, sMax: sx.max, sTicks: sx.ticks, probe, series };
}
/** The value of a series at distance `at` (linear between samples), for the cursor readout. */
export function seriesAt(se: PlotSeries, at: number): number | null {
  const xs = se.xs; if (!xs.length) return null;
  for (let i = 1; i < xs.length; i++) {
    if (at <= xs[i] || i === xs.length - 1) {
      const a = se.ys[i - 1], b = se.ys[i]; if (a === null || b === null) return a ?? b;
      const t = xs[i] === xs[i - 1] ? 0 : Math.max(0, Math.min(1, (at - xs[i - 1]) / (xs[i] - xs[i - 1])));
      return a + (b - a) * t;
    }
  }
  return se.ys[0];
}

// ---------------------------------------------------------------- pinned probes and their deltas
export interface Delta { key: string; group: string; name: string; unit: string; a: number; b: number; delta: string }
/** The numeric rows two probes share (same group, name and unit), with B − A, in the rows' group order. */
export function deltas(a: ProbeValue[] | undefined, b: ProbeValue[] | undefined): Delta[] {
  const bm = new Map<string, ProbeValue>(); for (const v of b || []) if (v && typeof v.value === "number") bm.set(rowKey(v), v);
  const out: Delta[] = [];
  for (const v of a || []) {
    if (!v || typeof v.value !== "number") continue;
    const w = bm.get(rowKey(v)); if (!w || typeof w.value !== "number" || (w.unit || "") !== (v.unit || "")) continue;
    if (v.group === "where") continue;   // positions and widths are not compared
    const d = w.value - v.value;
    out.push({ key: rowKey(v), group: v.group, name: v.name, unit: v.unit || "", a: v.value, b: w.value, delta: (d > 0 ? "+" : "") + formatNumber(d) });
  }
  const rank = (g: string): number => { const i = GROUP_ORDER.indexOf(g as ProbeGroup); return i < 0 ? 99 : i; };
  return out.map((d, i) => ({ d, i })).sort((x, y) => rank(x.d.group) - rank(y.d.group) || x.i - y.i).map((x) => x.d);
}

/** The short readout shown at the cursor over copper of a probed net: V, I, T, Z0 from that probe's rows. */
export function hoverText(a: ProbeAnswer): string {
  const pick = (groups: string[], names: RegExp): DisplayRow | null => {
    for (const v of a.values || []) if (groups.includes(v.group) && names.test(v.name) && v.value !== null && v.value !== undefined) return displayRow(v);
    return null;
  };
  const parts: string[] = [];
  const net = (a.net && a.net.name) || (a.item && a.item.net); if (net) parts.push(net);
  for (const [g, re] of [[["dc"], /^(voltage|v)\b/i], [["dc"], /^(current|i)\b/i], [["thermal", "dc"], /^(temperature|copper temperature|t)\b/i], [["line"], /^(z0|impedance)/i]] as [string[], RegExp][]) {
    const r = pick(g, re); if (r) parts.push(`${r.value}${r.unit ? " " + r.unit : ""}`);
  }
  return parts.join("  ");
}

/** The board point at distance `at` along the drawn path (the profile's s range spread over the path's length), for
 *  "click the plot to go there". */
export function pointAlong(path: [number, number][] | undefined, s: number[], at: number): [number, number] | null {
  if (!path || path.length < 2 || s.length < 2) return null;
  const seg: number[] = []; let total = 0;
  for (let i = 1; i < path.length; i++) { const d = Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]); seg.push(d); total += d; }
  const s0 = s[0], s1 = s[s.length - 1];
  let want = Math.max(0, Math.min(1, s1 === s0 ? 0 : (at - s0) / (s1 - s0))) * total;
  for (let i = 0; i < seg.length; i++) {
    if (want <= seg[i] || i === seg.length - 1) { const t = seg[i] ? Math.min(1, want / seg[i]) : 0; return [path[i][0] + (path[i + 1][0] - path[i][0]) * t, path[i][1] + (path[i + 1][1] - path[i][1]) * t]; }
    want -= seg[i];
  }
  return null;
}
