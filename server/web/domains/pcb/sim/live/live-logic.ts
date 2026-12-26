// sim/live/live-logic.ts — the Simulate pane's pure logic, without the page: the short analysis forms and their
// commands, values at the plot cursor, the pin currents handed to the engine's wire-current solver, what a click on the
// canvas probes, and how readouts and current arrows are written.  No simulation result is made up here: every number
// is read from ngspice's vectors or the engine's answer.
import {
  acCommand, dcCommand, fftCommand, findVector, formatValue, magnitudeToDb, noiseCommand, parseCommand, tranCommand,
  type RawPlot, type RawVector, type Scale, type SimType,
} from "../sim-logic";

// ---------------------------------------------------------------- the analysis strip
export type LiveType = "OP" | "DC" | "AC" | "TRAN" | "NOISE" | "FFT";
export const LIVE_TYPES: { type: LiveType; label: string }[] = [
  { type: "OP", label: "Operating point" }, { type: "TRAN", label: "Transient" }, { type: "DC", label: "DC sweep" },
  { type: "AC", label: "AC" }, { type: "NOISE", label: "Noise" }, { type: "FFT", label: "FFT" },
];
export interface LiveForm {
  type: LiveType;
  tran: { step: string; stop: string };
  dc: { source: string; start: string; stop: string; incr: string };
  ac: { scale: Scale; points: string; fStart: string; fStop: string };
  noise: { out: string; ref: string; source: string; points: string; fStart: string; fStop: string };
}
export function defaultForm(): LiveForm {
  return {
    type: "OP", tran: { step: "1u", stop: "1m" }, dc: { source: "", start: "0", stop: "5", incr: "0.1" },
    ac: { scale: "dec", points: "10", fStart: "10", fStop: "1Meg" }, noise: { out: "", ref: "", source: "", points: "10", fStart: "10", fStop: "1Meg" },
  };
}
/** The form a schematic's own simulation directive fills (the first analysis the pane offers). */
export function formFromDirective(cmd: string, base: LiveForm = defaultForm()): LiveForm {
  const f: LiveForm = JSON.parse(JSON.stringify(base)) as LiveForm;
  if (!cmd.trim()) return f;
  const p = parseCommand(cmd);
  if (p.type === "OP") f.type = "OP";
  else if (p.type === "TRAN" && p.tran) { f.type = "TRAN"; f.tran = { step: p.tran.step, stop: p.tran.final }; }
  else if (p.type === "DC" && p.dc && p.dc.src1.type !== "TEMP") { f.type = "DC"; f.dc = { source: p.dc.src1.source, start: p.dc.src1.start, stop: p.dc.src1.stop, incr: p.dc.src1.incr }; }
  else if (p.type === "AC" && p.ac) { f.type = "AC"; f.ac = { ...p.ac }; }
  else if (p.type === "NOISE" && p.noise) { f.type = "NOISE"; f.noise = { out: p.noise.meas, ref: p.noise.ref, source: p.noise.src, points: p.noise.points, fStart: p.noise.fStart, fStop: p.noise.fStop }; }
  return f;
}
/** The SPICE command of the form; for FFT the transient run it is taken from (`fft` names the signals afterwards). */
export function commandOf(f: LiveForm): string | { error: string } {
  switch (f.type) {
    case "OP": return ".op";
    case "TRAN": case "FFT":
      if (!f.tran.step.trim() || !f.tran.stop.trim()) return { error: "Enter the time step and the stop time." };
      return tranCommand({ step: f.tran.step, final: f.tran.stop, initial: "", maxStep: "", uic: false }).trim();
    case "DC": return dcCommand({ src1: { type: /^i/i.test(f.dc.source) ? "I" : "V", source: f.dc.source, start: f.dc.start, stop: f.dc.stop, incr: f.dc.incr }, src2: null });
    case "AC": return acCommand(f.ac);
    case "NOISE":
      if (!f.noise.out || !f.noise.source) return { error: "Pick the output net and the input source." };
    {
      const c = noiseCommand({ meas: f.noise.out, ref: f.noise.ref, src: f.noise.source, scale: "dec", points: f.noise.points, fStart: f.noise.fStart, fStop: f.noise.fStop, saveAll: false });
      return typeof c === "string" ? c.trim() : c;
    }
  }
}
/** FFT's commands after the transient run: every net's voltage, linearized first (fftCommand). */
export function fftCommands(nets: string[]): string[] {
  const sig = nets.filter((n) => n && n !== "0" && !/^gnd$/i.test(n) && !n.startsWith("unconnected-_")).map((n) => `v(${n})`);
  return sig.length ? fftCommand({ signals: sig, linearize: true }).split("\n") : [];
}
export const simTypeOf = (t: LiveType): SimType => t;

// ---------------------------------------------------------------- values at the cursor
/** The scale (time, frequency, swept value) of a plot; null for an operating point. */
export function scaleOf(plot: RawPlot | null): Float64Array | null {
  if (!plot || !plot.vectors.length) return null;
  const v = plot.vectors[0], n = v.name.toLowerCase();
  return /^(time|frequency|v-sweep|i-sweep|temp-sweep|res-sweep|sweep)$/.test(n) || v.re.length > 1 ? v.re : null;
}
/** The sample nearest to x on a sorted scale. */
export function nearestIndex(xs: ArrayLike<number>, x: number): number {
  const n = xs.length; if (!n) return 0; if (x <= xs[0]) return 0; if (x >= xs[n - 1]) return n - 1;
  let lo = 0, hi = n - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xs[m] <= x) lo = m; else hi = m; }
  return x - xs[lo] <= xs[hi] - x ? lo : hi;
}
/** A reading: the real value (a transient, DC or OP value) or a phasor (AC, FFT). */
export interface Reading { value: number; phase?: number }
/** A vector's value at the cursor: interpolated on a real scale, the nearest sample of a complex one. */
export function readAt(vec: RawVector, xs: Float64Array | null, x: number | null): Reading | null {
  const n = vec.re.length; if (!n) return null;
  if (!xs || x === null || n === 1) {
    const re = vec.re[0], im = vec.im ? vec.im[0] : 0;
    return vec.im ? { value: Math.hypot(re, im), phase: (Math.atan2(im, re) * 180) / Math.PI } : { value: re };
  }
  if (vec.im) { const i = nearestIndex(xs, x); return { value: Math.hypot(vec.re[i], vec.im[i]), phase: (Math.atan2(vec.im[i], vec.re[i]) * 180) / Math.PI }; }
  if (x <= xs[0]) return { value: vec.re[0] }; if (x >= xs[n - 1]) return { value: vec.re[n - 1] };
  let lo = 0, hi = n - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xs[m] <= x) lo = m; else hi = m; }
  const t = (x - xs[lo]) / ((xs[hi] - xs[lo]) || 1);
  return { value: vec.re[lo] + t * (vec.re[hi] - vec.re[lo]) };
}
/** A signal's reading at the cursor (V(net), I(...), P(...), a raw vector name); null when the run made no such vector. */
export function signalAt(plot: RawPlot | null, signal: string, x: number | null): Reading | null {
  if (!plot) return null;
  const vec = findVector(plot, signal); if (!vec) return null;
  return readAt(vec, scaleOf(plot), x);
}
/** What a trace plots of a vector: the real values, or for a complex one the magnitude in dB. */
export function traceValues(vec: RawVector): Float64Array {
  if (!vec.im) return vec.re;
  const out = new Float64Array(vec.re.length);
  for (let i = 0; i < out.length; i++) out[i] = magnitudeToDb(Math.hypot(vec.re[i], vec.im[i]));
  return out;
}

// ---------------------------------------------------------------- the netlist's items and their pins
/** The part of SimItemInfo this file needs (spice-netlist.ts): the item's name, its currents and its model pins. */
export interface ItemPins { ref: string; name: string; currents: string[]; pins: { symbolPin: string; modelPin: string }[] }
/**
 * The current flowing INTO each symbol pin ("REF:pin" → A) at the cursor, from the run's current vectors: a two-pin
 * item's one current (ngspice's i(x) flows into its first node) is +I on its first pin and -I on the second; an item
 * with a current per model pin gives each pin its own.  Pins the run has no current for are left out.
 */
export function pinCurrents(items: ItemPins[], read: (signal: string) => Reading | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const it of items) {
    if (!it.currents.length || !it.pins.length) continue;
    if (it.currents.length === 1 && it.pins.length === 2) {
      const r = read(it.currents[0]); if (!r || !Number.isFinite(r.value)) continue;
      out[`${it.ref}:${it.pins[0].symbolPin}`] = r.value; out[`${it.ref}:${it.pins[1].symbolPin}`] = -r.value;
      continue;
    }
    it.pins.forEach((p, k) => { const name = it.currents[k]; if (!name) return; const r = read(name); if (r && Number.isFinite(r.value)) out[`${it.ref}:${p.symbolPin}`] = r.value; });
  }
  return out;
}
/** The parts the netlister gave no model (no device, no model pins): their netlist line would stop ngspice. */
export function unmodelled(items: (ItemPins & { device?: string; enabled?: boolean })[]): string[] {
  return items.filter((it) => it.enabled !== false && !it.device && !it.pins.length).map((it) => it.ref);
}
/** The current signal of one symbol pin (SCH_EDITOR_CONTROL::SimProbe's FindModelPinIndex): null when it has none. */
export function pinSignal(item: ItemPins | undefined, symbolPin: string): { signal: string; sign: 1 | -1 } | null {
  if (!item || !item.currents.length) return null;
  if (item.currents.length === 1) { const second = item.pins.length === 2 && item.pins[1].symbolPin === symbolPin; return { signal: item.currents[0], sign: second ? -1 : 1 }; }
  const k = item.pins.findIndex((p) => p.symbolPin === symbolPin);
  return k >= 0 && k < item.currents.length ? { signal: item.currents[k], sign: 1 } : null;
}

// ---------------------------------------------------------------- probes
export type ProbeKind = "V" | "I" | "P" | "W";
export interface Probe {
  /** "V(net)", "I(R1)", "P(R1)", or "W(<segment uuid>)" for a wire segment's current */
  signal: string; label: string; kind: ProbeKind; color: string;
  /** a pin current read with the opposite sign (the second pin of a two-pin part) */
  sign?: 1 | -1;
  /** the part this probe reads is an estimated model */
  estimated?: boolean;
  /** a wire segment's current at each sample, from the engine (W probes) */
  samples?: Float64Array;
  /** the scale values of those samples */
  sampleXs?: Float64Array;
}
export const unitOf = (k: ProbeKind): string => (k === "V" ? "V" : k === "P" ? "W" : "A");
/** The next trace colour of SIM_PLOT_COLORS not yet used. */
export function nextColor(used: string[], palette: readonly string[]): string {
  const u = new Set(used.map((c) => c.toUpperCase()));
  for (const c of palette) if (!u.has(c.toUpperCase())) return c;
  return palette[used.length % palette.length];
}
/** Adding a probe twice keeps the first; returns the list and whether it changed. */
export function addProbe(list: Probe[], p: Probe): { list: Probe[]; added: boolean } {
  if (list.some((q) => q.signal.toLowerCase() === p.signal.toLowerCase() && (q.sign || 1) === (p.sign || 1))) return { list, added: false };
  return { list: [...list, p], added: true };
}

// ---------------------------------------------------------------- writing values
/** A value with its unit as the OP overlay writes it (3 significant digits, the SI prefix that fits), "~" for an
 *  estimated model's, the phase after an AC magnitude. */
export function formatReading(r: Reading | null, unit: string, estimated = false): string {
  if (!r || !Number.isFinite(r.value)) return "--";
  const s = formatValue(r.value, { precision: 3, range: "~" + unit });
  const ph = r.phase !== undefined && Number.isFinite(r.phase) ? ` ∠${r.phase.toFixed(1)}°` : "";
  return (estimated ? "~" : "") + s + ph;
}
/** The cursor's position as the scrubber writes it (s, Hz, V or A swept). */
export function formatX(x: number | null, type: LiveType, sweepUnit = "V"): string {
  if (x === null || !Number.isFinite(x)) return "";
  const unit = type === "TRAN" ? "s" : type === "DC" ? sweepUnit : "Hz";
  return formatValue(x, { precision: 4, range: "~" + unit });
}
/** The estimator's source as a reader is told it: "estimated from datasheet p.4" / "estimated from typical values". */
export function estimateNote(source: string | undefined): string {
  const s = (source || "").trim();
  if (!s || /^typical/i.test(s)) return "estimated from typical values";
  return "estimated from " + s;
}

// ---------------------------------------------------------------- the states of a net (the engine's net_states)
/** One state as the readout and the probe list write it. */
export interface StateLine { name: string; value: string; reads: string; now: boolean; estimated: boolean; title: string }
interface StateLike {
  name: string; kind: string; voltage: number | null; vmin?: number; vmax?: number; estimated: boolean; source: string; matches?: boolean;
  readings: { label: string; reads: string }[]; conditions: string[]; currents: { pin: string; current: number; note?: string }[];
}
/** The value of a state: its voltage, an analog range, or what it is when it has none ("floating"). Typical figures: "~". */
export function stateValue(s: StateLike): string {
  const t = s.estimated ? "~" : "";
  if (s.vmin !== undefined && s.vmax !== undefined && Number.isFinite(s.vmin) && Number.isFinite(s.vmax) && (s.voltage === null || s.vmin !== s.vmax))
    return `${t}${formatValue(s.vmin, { precision: 3, range: "~V" })} to ${formatValue(s.vmax, { precision: 3, range: "~V" })}`;
  if (s.voltage === null || !Number.isFinite(s.voltage)) return s.kind === "floating" ? "floating" : "--";
  return t + formatValue(s.voltage, { precision: 3, range: "~V" });
}
/** What the inputs read in a state, short: "reads 1" when they all agree, else each "U2 SDA 1". */
export function stateReads(s: StateLike): string {
  const r = s.readings.filter((q) => q.reads && q.reads !== "unknown");
  if (!r.length) return "";
  const all = r.every((q) => q.reads === r[0].reads);
  if (all) return r[0].reads === "undefined" ? "reads undefined" : /range/.test(r[0].reads) ? r[0].reads : `reads ${r[0].reads}`;
  return r.map((q) => `${q.label} ${q.reads}`).join(", ");
}
/** The lines of a net's states, the one that agrees with the run first; at most `max`. */
export function stateLines(states: StateLike[] | null | undefined, max = 8): { lines: StateLine[]; more: number } {
  if (!states || !states.length) return { lines: [], more: 0 };
  const order = states.map((s, i) => ({ s, i })).sort((a, b) => (a.s.matches ? 0 : 1) - (b.s.matches ? 0 : 1) || a.i - b.i);
  const lines = order.slice(0, max).map(({ s }) => {
    const cur = s.currents.filter((c) => c.current !== 0).slice(0, 4).map((c) => `${c.pin} ${formatValue(c.current, { precision: 3, range: "~A" })}${c.note ? ` (${c.note})` : ""}`);
    const title = [s.name, ...s.conditions, cur.length ? "into pins: " + cur.join(", ") : "", s.estimated ? estimateNote(s.source) : s.source ? "from " + s.source : ""].filter(Boolean).join("\n");
    return { name: s.name, value: stateValue(s), reads: stateReads(s), now: !!s.matches, estimated: s.estimated, title };
  });
  return { lines, more: Math.max(0, states.length - max) };
}
/** The net a probe reads (V(net), a segment of a net, a pin's net as "REF:pin"); null for a part's power. */
export function probeNet(p: { kind: string; label: string }): string | null {
  const m = /^[VI]\((.+)\)$/.exec(p.label); if (!m) return null;
  if (p.kind === "V") return m[1];
  if (p.kind === "W") return m[1].replace(/ segment$/, "");
  if (p.kind === "I" && /^[^:()]+:[^:()]+$/.test(m[1])) return m[1];
  return null;
}

// ---------------------------------------------------------------- current arrows
/** A segment's stroke on screen: hairline for the smallest current of its net, up to 3 px for the largest. */
export function arrowWidth(current: number, maxAbs: number): number {
  if (!(maxAbs > 0) || !Number.isFinite(current)) return 0.75;
  return 0.75 + 2.25 * Math.min(1, Math.abs(current) / maxAbs);
}
/** The way current flows along a segment: the unit vector start → end times dir and the current's sign; null when
 *  no current flows (below 1 pA) or the segment has no length. */
export function flowDirection(seg: { start: [number, number]; end: [number, number]; current: number; dir: 1 | -1 }): [number, number] | null {
  const dx = seg.end[0] - seg.start[0], dy = seg.end[1] - seg.start[1], l = Math.hypot(dx, dy);
  if (!(l > 1e-9) || !(Math.abs(seg.current) > 1e-12)) return null;
  const s = seg.dir * Math.sign(seg.current);
  return [(dx / l) * s, (dy / l) * s];
}
/** The distance from a point to a segment (hover picking of a wire segment). */
export function distToSegment(p: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const u = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(a[0] + u * dx - p[0], a[1] + u * dy - p[1]);
}
/** At most `max` sample indices spread over n samples (a wire segment's trace asks the engine once per index). */
export function sampleIndices(n: number, max: number): number[] {
  if (n <= max) return Array.from({ length: n }, (_, i) => i);
  const out: number[] = []; for (let k = 0; k < max; k++) out.push(Math.round((k * (n - 1)) / (max - 1)));
  return Array.from(new Set(out));
}
