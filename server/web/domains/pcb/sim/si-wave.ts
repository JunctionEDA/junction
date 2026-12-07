// web/domains/pcb/sim/si-wave — reflections and crosstalk on a routed net, in the time domain, the way a board-level
// SI simulator (HyperLynx, SIwave's SI, Allegro Sigrity) does it: the net read out as transmission lines
// (si-topology.ts) solved by the method of characteristics (Bergeron: each line a pair of history sources one delay
// apart, exact for a lossless line), the parts and the pins' packages as companion models (backward Euler), and the
// driver and receivers from their IBIS models (kibis.ts parses them): the pullup and pulldown V-I tables switched by
// the [Ramp] (as KIBIS's getKuKdNoWaveform does), the clamps and C_comp, the package's R, L and C.  A pin without a
// model gets a CMOS driver (an output resistance and an edge rate) and a receiver with diode clamps.  Each step's
// nodes joined by parts are solved together, by Newton's method where a pin's tables make them nonlinear.
//
// The answer is the waveform at every receiver with its delay, overshoot, undershoot, ringback and settling against
// the input thresholds, and the crosstalk the tracks of other nets beside it put on it: each aggressor simulated the
// same way, its edge at the coupled run turned into near- and far-end noise by the coupling coefficients a 2D field
// solve of the cross-section gives (si-coupling.ts), as the weak-coupling theory of coupled lines has it.
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { BoardModel } from "../fab/model";
import type { IbisModelData, IvEntry, KibisFile } from "./kibis";
import { parseKibis } from "./kibis";
import { coupling } from "./si-coupling";
import { bare, r2, r3 } from "./integrity-base";
import { coupledRuns, netSections, netTopology, pathBetween, pathDelay, pickEnds, reached, TopologyError, type CoupledRun, type NetSection, type Topology, type TPin } from "./si-topology";

export { TopologyError };
const C_MM_S = 299792458e3;

// ---------------------------------------------------------------- pin models

type Curve = { V: number[]; I: number[] };
/** A V-I table at one corner (0 typ, 1 min, 2 max), NA rows dropped; current into the pin. */
function curve(t: IvEntry[], c: number): Curve | null {
  const rows = t.map((e) => [e.V, Number.isNaN(e.I[c]) ? e.I[0] : e.I[c]]).filter(([v, i]) => Number.isFinite(v) && Number.isFinite(i)).sort((p, q) => p[0] - q[0]);
  return rows.length >= 2 ? { V: rows.map((r) => r[0]), I: rows.map((r) => r[1]) } : null;
}
/** The table's current and slope at v (linear between rows, the end slopes beyond). */
function evalCurve(k: Curve, v: number): [number, number] {
  const n = k.V.length; let i = 0;
  if (v <= k.V[0]) i = 0; else if (v >= k.V[n - 1]) i = n - 2; else { let lo = 0, hi = n - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (k.V[m] <= v) lo = m; else hi = m; } i = lo; }
  const dv = k.V[i + 1] - k.V[i] || 1e-12; const g = (k.I[i + 1] - k.I[i]) / dv; return [k.I[i] + g * (v - k.V[i]), g];
}

export interface PinModel {
  name: string; source: "ibis" | "default";
  /** supply (V), die capacitance (F), package (Ω, H, F) */
  vdd: number; ccomp: number; rpkg: number; lpkg: number; cpkg: number;
  /** a driver: its tables or its output resistance, and the edges (s, 0 to 100 %) */
  pullup?: Curve | null; pulldown?: Curve | null; ron?: number; rise: number; fall: number;
  gndClamp?: Curve | null; powerClamp?: Curve | null;
  /** an input's thresholds, V */
  vih: number; vil: number;
  /** the IBIS test load the delay is measured into (Rref to Vref, at Vmeas) */
  rref: number; vref: number; vmeas: number;
  /** an on-die termination (to vterm) */
  odt?: { R: number; to: number };
  type: string; notes: string[];
}

export interface PinSpec {
  /** an IBIS file's text, the component and the model (or the pin: its [Pin] row names the model) */
  ibis?: { text: string; file?: string; component?: string; model?: string; pin?: string };
  /** otherwise, or over the model: supply, output resistance, edge (10-90 %), C_comp, thresholds */
  vdd?: number; ron?: number; rise_ns?: number; c_pf?: number; vih?: number; vil?: number; odt?: number; odt_to?: number;
  corner?: "typ" | "min" | "max";
}

const fileCache = new Map<string, KibisFile>();
function parsed(text: string): KibisFile { let f = fileCache.get(text); if (!f) { f = parseKibis(text); fileCache.set(text, f); if (fileCache.size > 8) fileCache.delete(fileCache.keys().next().value as string); } return f; }

/** The usual CMOS pin of a supply: what the simulation uses for a pin with no model. */
export function defaultPin(name: string, s: PinSpec, iface: { vdd: number; ron: number; rise: number; c: number; vih?: number; vil?: number; odt?: number; odtTo?: number }): PinModel {
  const vdd = s.vdd ?? iface.vdd; const rise = s.rise_ns !== undefined ? s.rise_ns * 1e-9 / 0.8 : iface.rise;
  const odt = s.odt ?? iface.odt;
  return { name, source: "default", vdd, ccomp: (s.c_pf ?? iface.c) * 1e-12, rpkg: 0.2, lpkg: 1.5e-9, cpkg: 0.3e-12, ron: s.ron ?? iface.ron, rise, fall: rise,
    vih: s.vih ?? iface.vih ?? 0.7 * vdd, vil: s.vil ?? iface.vil ?? 0.3 * vdd, rref: 50, vref: vdd / 2, vmeas: vdd / 2,
    odt: odt ? { R: odt, to: s.odt_to ?? iface.odtTo ?? vdd / 2 } : undefined, type: "default", notes: [] };
}

/** A pin from its IBIS model (the [Pin] row's model, a [Model Selector]'s first entry, or the model named). */
export function ibisPin(name: string, s: PinSpec, padNumber: string, fallback: PinModel): PinModel {
  const ib = s.ibis!; const f = parsed(ib.text); const c = s.corner === "min" ? 1 : s.corner === "max" ? 2 : 0;
  const comp = (ib.component ? f.components.find((x) => x.name.toLowerCase() === ib.component!.toLowerCase()) : null) || f.components[0];
  const pin = comp ? comp.pins.find((p) => p.number === (ib.pin || padNumber)) || null : null;
  let modelName = ib.model || (pin ? pin.model : "");
  if (modelName && f.selectors.has(modelName)) modelName = f.selectors.get(modelName)![0];
  const model: IbisModelData | undefined = f.models.find((m) => m.name.toLowerCase() === modelName.toLowerCase()) || (!modelName ? f.models[0] : undefined);
  if (!model) throw new TopologyError(`${ib.file || "the IBIS file"} has no model ${modelName || "(none named)"}${comp ? ` for pin ${ib.pin || padNumber} of ${comp.name}` : ""}.`);
  const pick = (t: [number, number, number]): number => (Number.isNaN(t[c]) ? t[0] : t[c]);
  const pkg = (k: "R" | "L" | "C"): number => { const v = pin ? pin[k] : NaN; return Number.isFinite(v) ? v : comp ? pick(comp[k]) : NaN; };
  const vdd = Number.isFinite(pick(model.voltageRange)) ? pick(model.voltageRange) : fallback.vdd;
  const ramp = (r: { dv: number; dt: number }[]): number => { const d = r[c] && Number.isFinite(r[c].dt) ? r[c] : r[0]; return d && Number.isFinite(d.dt) && d.dt > 0 ? d.dt / 0.6 : fallback.rise; };
  const p = model.params || {};
  const notes: string[] = [];
  if (model.rising.length || model.falling.length) notes.push(`${model.name}: the [Ramp] sets the edges (the V-T waveforms are not used for the switching here).`);
  const pm: PinModel = {
    name, source: "ibis", vdd, ccomp: Number.isFinite(pick(model.cComp)) ? pick(model.cComp) : fallback.ccomp,
    rpkg: Number.isFinite(pkg("R")) ? pkg("R") : 0, lpkg: Number.isFinite(pkg("L")) ? pkg("L") : 0, cpkg: Number.isFinite(pkg("C")) ? pkg("C") : 0,
    pullup: curve(model.pullup, c), pulldown: curve(model.pulldown, c), gndClamp: curve(model.gndClamp, c), powerClamp: curve(model.powerClamp, c),
    rise: ramp(model.rampR), fall: ramp(model.rampF),
    vih: s.vih ?? p.vinh ?? fallback.vih, vil: s.vil ?? p.vinl ?? fallback.vil,
    rref: p.rref ?? 50, vref: p.vref ?? vdd / 2, vmeas: p.vmeas ?? vdd / 2, odt: fallback.odt,
    type: model.type, notes,
  };
  if (!pm.pullup && !pm.pulldown) pm.ron = undefined;
  return pm;
}

// ---------------------------------------------------------------- the network and its solve

interface Line { a: number; b: number; z: number; n: number; ra: Float64Array; rb: Float64Array }
interface Two { a: number; b: number; kind: "R" | "C" | "RL"; v: number; L?: number; prev: number }
interface Rail { a: number; g: number; v: number }
interface Dev { node: number; f: (v: number, t: number) => [number, number] }

export interface Circuit {
  n: number; labels: string[]; lines: Line[]; twos: Two[]; rails: Rail[]; devs: Dev[];
  /** the pad node each pin model hangs on, and its die node */
  dies: Map<string, number>;
}

/** The driver's pull-up / pull-down weights at t: one rising edge at t1 and one falling at t2 (or a bit pattern). */
export interface Stimulus { edges: { t: number; up: boolean }[]; startHigh?: boolean }
function weight(st: Stimulus, rise: number, fall: number, t: number): number {
  // each edge ramps from where the last one had got to at its start (KIBIS's KU / KD, linear over the ramp)
  let v = st.startHigh ? 1 : 0, from = -Infinity, dir = 0, rate = 1;
  const at = (x: number): number => (dir === 0 ? v : Math.max(0, Math.min(1, v + (dir * (x - from)) / rate)));
  for (const e of st.edges) { if (t <= e.t) break; v = at(e.t); from = e.t; dir = e.up ? 1 : -1; rate = e.up ? rise : fall; }
  return at(t);
}

function driverDev(m: PinModel, die: number, st: Stimulus): Dev {
  const vdd = m.vdd;
  if (m.pullup || m.pulldown) {
    const pu = m.pullup, pd = m.pulldown, gc = m.gndClamp, pc = m.powerClamp;
    return { node: die, f: (v, t) => {
      const ku = weight(st, m.rise, m.fall, t), kd = 1 - ku; let i = 0, g = 0;
      if (pu) { const [a, b] = evalCurve(pu, vdd - v); i += ku * a; g -= ku * b; }
      if (pd) { const [a, b] = evalCurve(pd, v); i += kd * a; g += kd * b; }
      if (gc) { const [a, b] = evalCurve(gc, v); i += a; g += b; }
      if (pc) { const [a, b] = evalCurve(pc, vdd - v); i += a; g -= b; }
      return [i, g];
    } };
  }
  const ron = m.ron || 30;
  return { node: die, f: (v, t) => { const vs = vdd * weight(st, m.rise, m.fall, t); return [(v - vs) / ron, 1 / ron]; } };
}

function receiverDev(m: PinModel, die: number): Dev {
  const vdd = m.vdd; const gc = m.gndClamp, pc = m.powerClamp;
  if (gc || pc) return { node: die, f: (v) => { let i = 0, g = 0; if (gc) { const [a, b] = evalCurve(gc, v); i += a; g += b; } if (pc) { const [a, b] = evalCurve(pc, vdd - v); i += a; g -= b; } return [i, g]; } };
  // diode clamps: off inside the rails, 5 Ω past 0.6 V beyond them
  return { node: die, f: (v) => { if (v > vdd + 0.6) return [(v - vdd - 0.6) / 5, 0.2]; if (v < -0.6) return [(v + 0.6) / 5, 0.2]; return [0, 1e-9]; } };
}

/** The circuit of a topology with a model on the driver pin and on each receiver pin. */
export function buildCircuit(t: Topology, dt: number, driver: { pin: TPin; model: PinModel } | null, receivers: { pin: TPin; model: PinModel }[], st: Stimulus): Circuit {
  const labels = t.nodes.map((n) => n.label); let n = t.nodes.length;
  const lines: Line[] = [], twos: Two[] = [], rails: Rail[] = [], devs: Dev[] = []; const dies = new Map<string, number>();
  for (const e of t.edges) {
    if (e.kind === "line") { const k = Math.max(1, Math.round(e.td / dt)); lines.push({ a: e.a, b: e.b, z: e.z0, n: k, ra: new Float64Array(k), rb: new Float64Array(k) }); }
    else if (e.C !== undefined) twos.push({ a: e.a, b: e.b, kind: "C", v: e.C, prev: 0 });
    else if (e.L !== undefined) twos.push({ a: e.a, b: e.b, kind: "RL", v: e.R || 0.01, L: e.L, prev: 0 });
    else twos.push({ a: e.a, b: e.b, kind: "R", v: Math.max(0.01, e.R || 0), prev: 0 });
  }
  const vMid = (driver ? driver.model.vdd : 3.3) / 2;
  for (const l of t.loads) {
    // a large capacitor (an AC termination's) is a short at these speeds, charged to the signal's average level
    if (l.C !== undefined && l.C >= 1e-9) rails.push({ a: l.node, g: 1 / 0.05, v: vMid });
    else if (l.C !== undefined) twos.push({ a: l.node, b: -1, kind: "C", v: l.C, prev: 0 });
    else if (l.L !== undefined) twos.push({ a: l.node, b: -1, kind: "RL", v: 0.05, L: l.L, prev: 0 });
    else rails.push({ a: l.node, g: 1 / Math.max(0.01, l.R || 0), v: l.rail });
  }
  const hang = (p: TPin, m: PinModel, drive: boolean): void => {
    const die = n++; labels.push(`${p.name} die`); dies.set(p.name, die);
    twos.push({ a: die, b: -1, kind: "C", v: Math.max(1e-15, m.ccomp), prev: 0 });
    if (m.cpkg > 0) twos.push({ a: p.node, b: -1, kind: "C", v: m.cpkg, prev: 0 });
    twos.push(m.lpkg > 0 ? { a: die, b: p.node, kind: "RL", v: Math.max(1e-3, m.rpkg), L: m.lpkg, prev: 0 } : { a: die, b: p.node, kind: "R", v: Math.max(1e-3, m.rpkg), prev: 0 });
    devs.push(drive ? driverDev(m, die, st) : receiverDev(m, die));
    // on-die termination is the receiver's (a driver's own termination is its output resistance)
    if (m.odt && !drive) rails.push({ a: die, g: 1 / m.odt.R, v: m.odt.to });
  };
  if (driver) hang(driver.pin, driver.model, true);
  for (const r of receivers) hang(r.pin, r.model, false);
  return { n, labels, lines, twos, rails, devs, dies };
}

/** Solve the circuit from t = -pre to t1 in steps of dt, recording the nodes asked for. */
export function transient(c: Circuit, dt: number, pre: number, t1: number, record: number[]): { t: Float64Array; v: Float64Array[] } {
  // nodes joined by parts are solved together
  const parent = Array.from({ length: c.n }, (_, i) => i); const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  for (const w of c.twos) if (w.b >= 0) { const x = find(w.a), y = find(w.b); if (x !== y) parent[y] = x; }
  const groups = new Map<number, number[]>(); for (let i = 0; i < c.n; i++) { const r = find(i); (groups.get(r) || groups.set(r, []).get(r)!).push(i); }
  const clusters = Array.from(groups.values()); const where = new Int32Array(c.n); const pos = new Int32Array(c.n);
  clusters.forEach((g, k) => g.forEach((nd, i) => { where[nd] = k; pos[nd] = i; }));
  const cl = clusters.map(() => ({ twos: [] as Two[], rails: [] as Rail[], devs: [] as Dev[], lineEnds: [] as { line: Line; end: 0 | 1 }[] }));
  for (const w of c.twos) cl[where[w.a]].twos.push(w);
  for (const r of c.rails) cl[where[r.a]].rails.push(r);
  for (const d of c.devs) cl[where[d.node]].devs.push(d);
  for (const l of c.lines) { cl[where[l.a]].lineEnds.push({ line: l, end: 0 }); cl[where[l.b]].lineEnds.push({ line: l, end: 1 }); }
  const V = new Float64Array(c.n); const steps = Math.ceil((t1 + pre) / dt);
  const keep = Math.max(1, Math.ceil(steps / 4000)); const nrec = Math.floor(steps / keep) + 1;
  const tt = new Float64Array(nrec); const vv = record.map(() => new Float64Array(nrec)); let ri = 0;
  const J = new Float64Array(c.n);
  for (let k = 0; k <= steps; k++) {
    const time = -pre + k * dt;
    J.fill(0);
    for (const l of c.lines) { const idx = k % l.n; J[l.a] += l.rb[idx]; J[l.b] += l.ra[idx]; }
    for (let ci = 0; ci < clusters.length; ci++) {
      const g = clusters[ci], q = cl[ci], m = g.length;
      const A = new Float64Array(m * m), rhs = new Float64Array(m);
      const base = (): void => {
        A.fill(0); rhs.fill(0);
        for (let i = 0; i < m; i++) { rhs[i] = J[g[i]]; A[i * m + i] = 1e-9; }   // a node joined to nothing still has a value
        for (const e of q.lineEnds) { const nd = e.end === 0 ? e.line.a : e.line.b; const i = pos[nd]; A[i * m + i] += 1 / e.line.z; }
        for (const r of q.rails) { const i = pos[r.a]; A[i * m + i] += r.g; rhs[i] += r.g * r.v; }
        for (const w of q.twos) {
          const i = pos[w.a], j = w.b >= 0 ? pos[w.b] : -1; let G: number, Ih: number;
          if (w.kind === "R") { G = 1 / w.v; Ih = 0; } else if (w.kind === "C") { G = w.v / dt; Ih = -G * w.prev; } else { const lt = w.L! / dt; G = 1 / (w.v + lt); Ih = G * lt * w.prev; }
          // the current a to b is G (Va - Vb) + Ih
          A[i * m + i] += G; rhs[i] -= Ih; if (j >= 0) { A[j * m + j] += G; A[i * m + j] -= G; A[j * m + i] -= G; rhs[j] += Ih; }
        }
      };
      const solve = (M: Float64Array, b: Float64Array): Float64Array => {
        const x = new Float64Array(m); if (m === 1) { x[0] = b[0] / M[0]; return x; }
        const a = M.slice(), y = b.slice();
        for (let p = 0; p < m; p++) {
          let best = p; for (let r = p + 1; r < m; r++) if (Math.abs(a[r * m + p]) > Math.abs(a[best * m + p])) best = r;
          if (best !== p) { for (let cc = 0; cc < m; cc++) { const tmp = a[p * m + cc]; a[p * m + cc] = a[best * m + cc]; a[best * m + cc] = tmp; } const tmp = y[p]; y[p] = y[best]; y[best] = tmp; }
          const d = a[p * m + p] || 1e-18;
          for (let r = p + 1; r < m; r++) { const f = a[r * m + p] / d; if (!f) continue; for (let cc = p; cc < m; cc++) a[r * m + cc] -= f * a[p * m + cc]; y[r] -= f * y[p]; }
        }
        for (let p = m - 1; p >= 0; p--) { let s = y[p]; for (let cc = p + 1; cc < m; cc++) s -= a[p * m + cc] * x[cc]; x[p] = s / (a[p * m + p] || 1e-18); }
        return x;
      };
      base();
      if (!q.devs.length) { const x = solve(A, rhs); for (let i = 0; i < m; i++) V[g[i]] = x[i]; }
      else {
        const A0 = A.slice(), r0 = rhs.slice(); const x = new Float64Array(m); for (let i = 0; i < m; i++) x[i] = V[g[i]];
        for (let it = 0; it < 30; it++) {
          A.set(A0); rhs.set(r0);
          for (const d of q.devs) { const i = pos[d.node]; const [cur, gd] = d.f(x[i], time); const gg = Math.max(gd, 1e-12); A[i * m + i] += gg; rhs[i] -= cur - gg * x[i]; }
          const nx = solve(A, rhs); let delta = 0;
          for (let i = 0; i < m; i++) { let d = nx[i] - x[i]; if (d > 0.5) d = 0.5; else if (d < -0.5) d = -0.5; x[i] += d; delta = Math.max(delta, Math.abs(d)); }
          if (delta < 1e-6) break;
        }
        for (let i = 0; i < m; i++) V[g[i]] = x[i];
      }
      // the parts' state for the next step
      for (const w of q.twos) {
        const v = V[w.a] - (w.b >= 0 ? V[w.b] : 0);
        if (w.kind === "C") w.prev = v; else if (w.kind === "RL") { const lt = w.L! / dt; w.prev = (v + lt * w.prev) / (w.v + lt); }
      }
    }
    for (const l of c.lines) { const idx = k % l.n; const ja = l.rb[idx], jb = l.ra[idx]; l.ra[idx] = 2 * V[l.a] / l.z - ja; l.rb[idx] = 2 * V[l.b] / l.z - jb; }
    if (time >= 0 && k % keep === 0 && ri < nrec) { tt[ri] = time; record.forEach((nd, i) => { vv[i][ri] = V[nd]; }); ri++; }
  }
  return { t: tt.slice(0, ri), v: vv.map((x) => x.slice(0, ri)) };
}

// ---------------------------------------------------------------- the waveform answer

export interface WaveOptions {
  net: string;
  /** the driving pin, "U1.12" (found: an output pin of a chip on the net) and the receiving pins (every other pin) */
  driver?: string; receivers?: string[];
  /** pin models by pin name ("U1.12") or part ("U1"); "*" for every pin without its own */
  models?: Record<string, PinSpec>;
  /** a pulse (default, a rising then a falling edge) or a clock at this frequency, Hz */
  freq?: number;
  /** simulated time after the first edge, s (found from the net's delay) */
  duration?: number;
  /** the tracks of other nets checked as aggressors (found: those within four dielectric heights), and how many */
  crosstalk?: boolean; aggressors?: string[]; max_aggressors?: number;
  corner?: "typ" | "min" | "max";
  /** the time step, s (found: a fiftieth of the fastest edge, 0.5 to 5 ps) */
  dt?: number;
}

export interface RxResult {
  pin: string; model: string;
  delay_rise_ns: number | null; delay_fall_ns: number | null;
  /** electrical length of the route to it, ns and mm, and the vias on the way */
  route_ns: number; route_mm: number; vias: number;
  overshoot_v: number; undershoot_v: number;
  /** after the input threshold is crossed: how far it rings back towards it (negative: into the threshold band) */
  ringback_margin_v: number | null; ringback_margin_fall_v: number | null;
  settle_ns: number | null; monotonic: boolean; vmax: number; vmin: number;
  crosstalk_mv?: number;
  ok: boolean;
}
export interface XtalkResult { aggressor: string; layer: string; coupled_mm: number; gap_mm: number; kb: number; kf: number; next_mv: number; fext_mv: number; at_receiver_mv: number; at: [number, number] }
export interface WaveFinding { level: "error" | "warning" | "note"; rule: string; text: string; at?: [number, number]; pin?: string }
export interface WaveResult {
  net: string; nets: string[]; driver: { pin: string; model: string; vdd: number; ron_ohm?: number; rise_ns: number; fall_ns: number; source: string };
  receivers: RxResult[]; crosstalk: XtalkResult[];
  lines: { what: string; layer?: string; len_mm: number; z0: number; td_ps: number }[];
  /** the net's sections in the order the signal meets them, with where each starts and ends (si-topology netSections) */
  sections: NetSection[];
  stubs: { at: string; len_mm: number; td_ps: number; z0: number }[];
  waves: { t: number[]; series: { name: string; v: number[]; dashed?: boolean }[]; vih: number; vil: number; vdd: number };
  xtalk_wave?: { t: number[]; v: number[] };
  findings: WaveFinding[]; ok: boolean; dt_ps: number; notes: string[];
}

/** The usual pin of a net's interface: supply, output resistance, edge, C_comp, thresholds and termination. */
/** USB nets that are not the data pair: configuration, sideband, power, ID and the switches. */
export const USB_SLOW = /CC\d|SBU|VBUS|_ID$|PWR|_EN|FLT|OC|DET|VCONN|_SEL/;
export function ifaceDefaults(net: string): { vdd: number; ron: number; rise: number; c: number; vih?: number; vil?: number; odt?: number; odtTo?: number; name: string } {
  const u = bare(net).toUpperCase(); const tail = u.replace(/^.*[/.]/, "");
  // a memory bus net: by its name (DQ3, DQS0_P, MA4), or any bus pin under a DDR prefix or sheet (DDR_A0, /DDR4-PS.CK_P)
  const ddrPrefix = /(^|[/._-])(LP)?DDR\d?L?([_.-]|$)|SDRAM|DRAM/.test(u);
  const bus = /^(DQ\d|DQS|DM\d|MA\d|BA\d|BG\d)/.test(tail) || (ddrPrefix && /^(?:(?:LP)?DDR\d?L?_?|MEM_?)?(DQ\d+|DQS\w*|DM\d*|A\d+|MA\d+|BA\d|BG\d|RAS\W?N?|CAS\W?N?|WE\W?N?|CS\d*\W?N?|CKE\d*|ODT\d*|ACT\W?N?|PAR(ITY)?|CK\w*|CLK\w*)$/.test(tail));
  if (bus) {
    const ddr4 = /DDR4/.test(u); const vdd = ddr4 ? 1.2 : /DDR2/.test(u) ? 1.8 : /DDR3L/.test(u) ? 1.35 : 1.5; const data = /^(?:(?:LP)?DDR\d?L?_?|MEM_?)?(DQ|DM)/.test(tail);
    return { name: ddr4 ? "DDR4 POD12" : vdd === 1.8 ? "DDR2 SSTL18" : vdd === 1.35 ? "DDR3L SSTL135" : "DDR3 SSTL15", vdd, ron: 34, rise: 0.25e-9, c: 1.4, vih: vdd / 2 + (ddr4 ? 0.1 : 0.175), vil: vdd / 2 - (ddr4 ? 0.1 : 0.175), odt: data ? (ddr4 ? 48 : 60) : undefined, odtTo: ddr4 ? vdd : vdd / 2 };
  }
  // a high-speed USB driver is 17.78 mA into its own 45 ohm: 0.8 V behind 45 ohm; the far end is terminated by 45 ohm to ground
  // Ethernet's MDI pairs: a voltage-mode line driver, about 1 V each way into 50 ohm, terminated at the far end
  if (/MDI|TRD\d|TRX\d|TR\d_?[PN]|ETH\w*_(TX|RX|TD|RD)\w*[PN]$|^(TX|RX|TD|RD)\d?_?[PN]$/.test(u.replace(/^.*[/.]/, "")) && /ETH|MDI|TRD|TRX|PHY|LAN|RJ45/.test(u))
    return { name: "Ethernet MDI", vdd: 2, ron: 50, rise: 3e-9, c: 2, vih: 1.15, vil: 0.85, odt: 50, odtTo: 1 };
  if (/USB|_D[PN]$|_DP|_DM|(^|[^A-Z])D[+-]$|\dD[+-]$/.test(u) && !USB_SLOW.test(u)) return { name: "USB 2.0 HS", vdd: 0.8, ron: 45, rise: 0.5e-9, c: 2, vih: 0.25, vil: 0.15, odt: 45, odtTo: 0 };
  if (/1V8|_18$/.test(u)) return { name: "LVCMOS18", vdd: 1.8, ron: 40, rise: 0.8e-9, c: 3 };
  return { name: "LVCMOS33", vdd: 3.3, ron: 30, rise: 1e-9, c: 3 };
}

function specFor(models: Record<string, PinSpec> | undefined, p: TPin): PinSpec {
  if (!models) return {};
  const hit = models[p.name] || models[p.name.toUpperCase()] || models[p.ref] || models["*"];
  return hit || {};
}
function modelFor(p: TPin, spec: PinSpec, net: string, corner: WaveOptions["corner"]): PinModel {
  const d = defaultPin(p.name, spec, ifaceDefaults(net));
  if (!spec.ibis) return d;
  return ibisPin(p.name, Object.assign({ corner }, spec), p.pad.number, d);
}

/** Crossings of a level in [t0, t1): the first and the last. */
function crossings(t: Float64Array, v: Float64Array, lvl: number, t0: number, t1: number, up: boolean): { first: number | null; last: number | null; count: number } {
  let first: number | null = null, last: number | null = null, count = 0;
  for (let i = 1; i < t.length; i++) {
    if (t[i] < t0 || t[i - 1] >= t1) continue;
    const a = v[i - 1] - lvl, b = v[i] - lvl;
    if (up ? a < 0 && b >= 0 : a > 0 && b <= 0) { const x = t[i - 1] + (t[i] - t[i - 1]) * (a / (a - b)); if (first === null) first = x; last = x; count++; }
  }
  return { first, last, count };
}
const peak = (t: Float64Array, v: Float64Array, t0: number, t1: number, max: boolean): number => { let r = max ? -Infinity : Infinity; for (let i = 0; i < t.length; i++) if (t[i] >= t0 && t[i] < t1) r = max ? Math.max(r, v[i]) : Math.min(r, v[i]); return r; };

/** The time the driver's own pin, into its IBIS test load alone, crosses Vmeas after each edge. */
function referenceTimes(m: PinModel, st: Stimulus, dt: number, t1: number): { rise: number | null; fall: number | null } {
  const c: Circuit = { n: 2, labels: ["pin", "die"], lines: [], twos: [], rails: [{ a: 0, g: 1 / m.rref, v: m.vref }], devs: [], dies: new Map() };
  c.twos.push({ a: 1, b: -1, kind: "C", v: Math.max(1e-15, m.ccomp), prev: 0 });
  c.twos.push(m.lpkg > 0 ? { a: 1, b: 0, kind: "RL", v: Math.max(1e-3, m.rpkg), L: m.lpkg, prev: 0 } : { a: 1, b: 0, kind: "R", v: Math.max(1e-3, m.rpkg), prev: 0 });
  if (m.cpkg > 0) c.twos.push({ a: 0, b: -1, kind: "C", v: m.cpkg, prev: 0 });
  c.devs.push(driverDev(m, 1, st));
  const r = transient(c, dt, 2e-9, t1, [0]);
  const e1 = st.edges[0], e2 = st.edges[1];
  const up = crossings(r.t, r.v[0], m.vmeas, e1.t, e2 ? e2.t : t1, true), dn = e2 ? crossings(r.t, r.v[0], m.vmeas, e2.t, t1, false) : { first: null };
  return { rise: up.first, fall: dn.first };
}

const ns = (s: number | null): number | null => (s === null ? null : Math.round(s * 1e12) / 1000);

/** Reflections (and crosstalk) on one routed net. */
export function siWaveform(m: BoardModel, o: WaveOptions): WaveResult {
  const t = netTopology(m, o.net);
  const { driver, receivers } = pickEnds(t, o.driver, o.receivers);
  const notes = t.notes.slice(); const findings: WaveFinding[] = [];
  const reach = reached(t, driver.node);
  const cut = receivers.filter((r) => !reach.has(r.node));
  for (const r of cut) findings.push({ level: "error", rule: "route.open", pin: r.name, text: `${r.name} is not joined to ${driver.name} by the routing: finish the route before simulating it.`, at: [t.nodes[r.node].x, t.nodes[r.node].y] });
  const rx = receivers.filter((r) => reach.has(r.node));
  const dm = modelFor(driver, specFor(o.models, driver), t.nets[0], o.corner);
  const rms = rx.map((p) => ({ pin: p, model: modelFor(p, specFor(o.models, p), t.nets[0], o.corner) }));
  // a connector's pins on one net (USB-C's A6 and B6) lead to one cable and one far-end termination
  // and an interface's default termination (USB's 45 ohm, DDR's ODT) is at one end only: the connector if there is
  // one, else the first chip; ESD parts, test points and the other receivers are loads without it
  { const def = rms.filter((r) => r.model.odt && r.model.source === "default");
    const keep = def.find((r) => r.pin.role === "connector") || def.find((r) => r.pin.role === "chip");
    for (const r of def) if (r !== keep) r.model = Object.assign({}, r.model, { odt: undefined }); }
  for (const x of [dm, ...rms.map((r) => r.model)]) for (const n of x.notes) if (!notes.includes(n)) notes.push(n);
  const fastest = Math.min(dm.rise, dm.fall);
  const dt = o.dt ?? Math.max(0.5e-12, Math.min(5e-12, fastest / 50));
  const paths = rx.map((r) => pathBetween(t, driver.node, r.node));
  const worst = Math.max(0, ...paths.map((p) => (p ? pathDelay(t, p).td : 0)));
  const settle = Math.max(4 * worst + 2 * Math.max(dm.rise, dm.fall), 2e-9);
  const half = o.freq ? 0.5 / o.freq : Math.max(settle, 3e-9);
  const st: Stimulus = { edges: [{ t: 0.2e-9, up: true }, { t: 0.2e-9 + half, up: false }] };
  if (o.freq) for (let k = 1; k < 4 && (k * 2 + 1) * half < 60e-9; k++) st.edges.push({ t: 0.2e-9 + 2 * k * half, up: true }, { t: 0.2e-9 + (2 * k + 1) * half, up: false });
  const tEnd = o.duration ?? st.edges[st.edges.length - 1].t + half;
  const c = buildCircuit(t, dt, { pin: driver, model: dm }, rms, st);
  const rec = [driver.node, ...rx.map((r) => r.node)];
  // long enough for the line to settle at its low level before the first edge (a lightly damped fly-by rings for ns)
  const pre = Math.min(20e-9, Math.max(4e-9, 12 * worst + 2e-9));
  const sim = transient(c, dt, pre, tEnd, rec);
  const ref = referenceTimes(dm, st, dt, tEnd);
  const e1 = st.edges[0].t, e2 = st.edges[1].t;
  const out: RxResult[] = rms.map((r, i) => {
    const v = sim.v[i + 1]; const mm = r.model; const path = paths[i]!; const pd = pathDelay(t, path);
    const vdd = dm.vdd;
    const up = crossings(sim.t, v, mm.vmeas > 0 ? Math.min(mm.vih, Math.max(mm.vil, (mm.vih + mm.vil) / 2)) : vdd / 2, e1, e2, true);
    const dn = crossings(sim.t, v, (mm.vih + mm.vil) / 2, e2, tEnd, false);
    const vmax = peak(sim.t, v, e1, e2, true), vmin = peak(sim.t, v, e2, tEnd, false);
    // the levels it settles at (a termination holds them inside the rails): overshoot is measured from them
    const at_ = (x: number): number => { let k = 0; while (k < sim.t.length - 1 && sim.t[k + 1] <= x) k++; return v[k]; };
    // (a line still ringing at the next edge reads as the rail)
    const vHigh = Math.min(vdd, at_(e2 - dt)), vLow = Math.max(0, at_(tEnd - dt)); const span = Math.max(1e-3, vHigh - vLow);
    const ihUp = crossings(sim.t, v, mm.vih, e1, e2, true); const ilDn = crossings(sim.t, v, mm.vil, e2, tEnd, false);
    const ringUp = ihUp.first !== null ? peak(sim.t, v, ihUp.first + dt * 2, e2, false) - mm.vih : null;
    const ringDn = ilDn.first !== null ? mm.vil - peak(sim.t, v, ilDn.first + dt * 2, tEnd, true) : null;
    const ilUp = crossings(sim.t, v, mm.vil, e1, e2, true);
    // monotonic: no dip of more than 3 % of the swing between the low and the high threshold on the way up
    let mono = true; if (ilUp.first !== null && ihUp.last !== null) { let hi = -Infinity; for (let k = 0; k < sim.t.length; k++) { if (sim.t[k] < ilUp.first || sim.t[k] > ihUp.last) continue; hi = Math.max(hi, v[k]); if (hi - v[k] > 0.03 * span) { mono = false; break; } } }
    // settling: the last time it is more than 5 % of the swing from where it ends up
    const fin = v[Math.max(0, sim.t.findIndex((x) => x >= e2) - 1)]; let last = e1;
    for (let k = 0; k < sim.t.length && sim.t[k] < e2; k++) if (sim.t[k] > e1 && Math.abs(v[k] - fin) > 0.05 * span) last = sim.t[k];
    const settleNs = last >= e2 - 2 * dt ? null : ns(last - e1);
    const res: RxResult = { pin: r.pin.name, model: mm.source === "ibis" ? `IBIS ${mm.type}` : `${ifaceDefaults(t.nets[0]).name} input (no model)`,
      delay_rise_ns: up.first !== null && ref.rise !== null ? ns(up.first - ref.rise) : null, delay_fall_ns: dn.first !== null && ref.fall !== null ? ns(dn.first - ref.fall) : null,
      route_ns: ns(pd.td)!, route_mm: r2(pd.len), vias: pd.vias, overshoot_v: r3(Math.max(0, vmax - vHigh)), undershoot_v: r3(Math.max(0, vLow - vmin)),
      ringback_margin_v: ringUp === null ? null : r3(ringUp), ringback_margin_fall_v: ringDn === null ? null : r3(ringDn), settle_ns: settleNs, monotonic: mono, vmax: r3(vmax), vmin: r3(vmin), ok: true };
    const at: [number, number] = [r2(t.nodes[r.pin.node].x), r2(t.nodes[r.pin.node].y)];
    const bad = (level: WaveFinding["level"], rule: string, text: string): void => { findings.push({ level, rule, text, at, pin: r.pin.name }); if (level === "error") res.ok = false; };
    if (up.first === null) bad("error", "edge.no_switch", `${r.pin.name} never crosses its threshold on the rising edge (it reaches ${r2(vmax)} V of ${r2(vdd)} V).`);
    if (ihUp.first === null && up.first !== null) bad("error", "edge.vih", `${r.pin.name} does not reach VIH (${r2(mm.vih)} V) on the rising edge: highest ${r2(vmax)} V.`);
    if (ilDn.first === null && dn.first !== null) bad("error", "edge.vil", `${r.pin.name} does not fall below VIL (${r2(mm.vil)} V): lowest ${r2(vmin)} V.`);
    if (ringUp !== null && ringUp < 0) bad("error", "ringback", `${r.pin.name} rings back ${r2(-ringUp)} V into the threshold band after crossing VIH: it can switch twice.`);
    if (ringDn !== null && ringDn < 0) bad("error", "ringback", `${r.pin.name} rings back ${r2(-ringDn)} V into the threshold band after crossing VIL on the falling edge.`);
    const osLim = Math.max(0.15 * span, Math.min(0.3, 0.1 * vdd));
    if (vmax - vHigh > osLim) bad("warning", "overshoot", `${r.pin.name} overshoots by ${r2(vmax - vHigh)} V (${Math.round((vmax - vHigh) / span * 100)} % of the swing): a series resistor at the driver or a termination would tame it.`);
    if (vLow - vmin > osLim) bad("warning", "undershoot", `${r.pin.name} undershoots to ${r2(vmin)} V (${Math.round((vLow - vmin) / span * 100)} % of the swing).`);
    if (vmax > vdd + 0.5 || vmin < -0.5) bad("warning", "abs_max", `${r.pin.name} swings to ${r2(vmax)} / ${r2(vmin)} V, past the usual absolute maximum of the rail plus 0.5 V: the input's clamps carry the excess.`);
    if (!mono) bad("warning", "monotonic", `${r.pin.name}'s rising edge is not monotonic through the threshold band (a stub or a load partway along).`);
    if (settleNs === null && up.first !== null) bad("warning", "settle", `${r.pin.name} is still ringing (more than 5 % of the swing) when the next edge comes.`);
    return res;
  });
  // the lines the net is made of, and its stubs: line ends that lead to nothing
  const deg = new Map<number, number>(); for (const e of t.edges) { deg.set(e.a, (deg.get(e.a) || 0) + 1); deg.set(e.b, (deg.get(e.b) || 0) + 1); }
  const pinNodes = new Set(t.pins.map((p) => p.node).concat(t.loads.map((l) => l.node)));
  const stubs = t.edges.filter((e) => e.kind === "line" && ((deg.get(e.a) === 1 && !pinNodes.has(e.a)) || (deg.get(e.b) === 1 && !pinNodes.has(e.b))))
    .map((e) => ({ at: t.nodes[deg.get(e.a) === 1 ? e.a : e.b].label, len_mm: r3(e.len), td_ps: Math.round(e.td * 1e13) / 10, z0: Math.round(e.z0 * 10) / 10 }));
  for (const s of stubs) if (s.td_ps > Math.min(dm.rise, dm.fall) * 1e12 / 6) findings.push({ level: "warning", rule: "stub", text: `A ${s.len_mm} mm stub (${s.td_ps} ps) at ${s.at} is longer than a sixth of the edge: it shows as a step on the edge.` });
  // the impedance along the way: a step of more than 15 % is a reflection
  const zs = t.edges.filter((e) => e.what === "track").map((e) => e.z0); if (zs.length) { const lo = Math.min(...zs), hi = Math.max(...zs); if (hi / lo > 1.3) findings.push({ level: "note", rule: "impedance.step", text: `The tracks of the net range from ${Math.round(lo)} to ${Math.round(hi)} Ω (different widths or layers): each step reflects ${Math.round((hi - lo) / (hi + lo) * 100)} %.` }); }
  // crosstalk
  let xt: XtalkResult[] = []; let xwave: { t: number[]; v: number[] } | undefined;
  if (o.crosstalk !== false && rx.length) {
    const r = crosstalk(m, t, driver, rx, o, dt, dm);
    xt = r.list; xwave = r.wave; notes.push(...r.notes);
    for (const x of xt) {
      const pct = x.at_receiver_mv / (dm.vdd * 1000) * 100;
      if (pct > 10) findings.push({ level: "error", rule: "crosstalk", text: `${x.aggressor} puts ${Math.round(x.at_receiver_mv)} mV (${Math.round(pct)} % of the swing) on the receiver over ${x.coupled_mm} mm at ${x.gap_mm} mm on ${x.layer}: move it to 3 widths away or route a ground between.`, at: x.at });
      else if (pct > 5) findings.push({ level: "warning", rule: "crosstalk", text: `${x.aggressor} puts ${Math.round(x.at_receiver_mv)} mV (${Math.round(pct)} %) on the receiver over ${x.coupled_mm} mm at ${x.gap_mm} mm on ${x.layer}.`, at: x.at });
    }
    if (xt.length) for (const o2 of out) o2.crosstalk_mv = Math.round(xt.reduce((s, x) => s + x.at_receiver_mv, 0));
  }
  const pick = (arr: Float64Array): number[] => { const n = arr.length; const step = Math.max(1, Math.floor(n / 600)); const o2: number[] = []; for (let i = 0; i < n; i += step) o2.push(Math.round(arr[i] * 1e4) / 1e4); return o2; };
  const lines = t.edges.filter((e) => e.kind === "line").map((e) => ({ what: e.what, layer: e.layer, len_mm: r3(e.len), z0: Math.round(e.z0 * 10) / 10, td_ps: Math.round(e.td * 1e13) / 10 }));
  if (dm.source === "default") notes.push(`${driver.name} has no IBIS model: it is a ${ifaceDefaults(t.nets[0]).name} driver (${r2(dm.vdd)} V, ${dm.ron} Ω, ${r2(dm.rise * 0.8 * 1e9)} ns edge). Give it its part's IBIS file for its own tables.`);
  notes.push("Lines are lossless here (on a board their loss is small at these edges); the channel analysis adds conductor and dielectric loss.");
  return {
    net: bare(t.nets[0]), nets: t.nets.map(bare),
    driver: { pin: driver.name, model: dm.source === "ibis" ? `IBIS ${dm.type}` : ifaceDefaults(t.nets[0]).name, vdd: dm.vdd, ron_ohm: dm.ron, rise_ns: r3(dm.rise * 1e9), fall_ns: r3(dm.fall * 1e9), source: dm.source },
    receivers: out, crosstalk: xt, lines, sections: netSections(t, driver.node, rx.map((r) => ({ node: r.node, name: r.name }))), stubs,
    waves: { t: pick(Float64Array.from(sim.t, (x) => x * 1e9)), series: [{ name: `${driver.name} (driver)`, v: pick(sim.v[0]), dashed: true }, ...rms.map((r, i) => ({ name: r.pin.name, v: pick(sim.v[i + 1]) }))],
      vih: rms[0] ? rms[0].model.vih : dm.vih, vil: rms[0] ? rms[0].model.vil : dm.vil, vdd: dm.vdd },
    xtalk_wave: xwave, findings, ok: !findings.some((f) => f.level === "error"), dt_ps: Math.round(dt * 1e13) / 10, notes,
  };
}

/** The aggressors' noise on the victim (weak coupling: each aggressor's own simulated edge at the run). */
function crosstalk(m: BoardModel, t: Topology, driver: TPin, rx: TPin[], o: WaveOptions, dt: number, dm: PinModel): { list: XtalkResult[]; wave?: { t: number[]; v: number[] }; notes: string[] } {
  const notes: string[] = [];
  const runs = coupledRuns(m, t.nets, { only: o.aggressors });
  const byNet = new Map<string, CoupledRun[]>(); for (const r of runs) (byNet.get(r.aggressor) || byNet.set(r.aggressor, []).get(r.aggressor)!).push(r);
  const ranked = Array.from(byNet.entries()).sort((p, q) => q[1].reduce((s, r) => s + r.len / (1 + r.gap), 0) - p[1].reduce((s, r) => s + r.len / (1 + r.gap), 0)).slice(0, o.max_aggressors ?? 6);
  if (!ranked.length) return { list: [], notes };
  const nearest = (tp: Topology, p: [number, number]): number => { let b = 0, d = Infinity; tp.nodes.forEach((n, i) => { const x = Math.hypot(n.x - p[0], n.y - p[1]); if (x < d) { d = x; b = i; } }); return b; };
  const delayTo = (tp: Topology, from: number, to: number): number => { const p = pathBetween(tp, from, to); return p ? pathDelay(tp, p).td : Infinity; };
  const list: XtalkResult[] = []; const tEnd = 6e-9; let sum: Float64Array | null = null; let tAxis: Float64Array | null = null;
  const rxDelay = Math.min(...rx.map((r) => delayTo(t, driver.node, r.node)));
  for (const [agg, rs] of ranked) {
    let at: Topology; try { at = netTopology(m, agg, { follow: false }); } catch { continue; }
    let ends; try { ends = pickEnds(at); } catch { notes.push(`${bare(agg)} runs beside the net but has no pin to drive it from: left out of the crosstalk.`); continue; }
    const am = modelFor(ends.driver, specFor(o.models, ends.driver), agg, o.corner);
    const ams = ends.receivers.filter((r) => reached(at, ends.driver.node).has(r.node)).map((p) => ({ pin: p, model: modelFor(p, specFor(o.models, p), agg, o.corner) }));
    const st: Stimulus = { edges: [{ t: 0.2e-9, up: true }] };
    // one simulation of the aggressor, recording its upstream end of every run
    const use = rs.filter((r) => r.trace).slice(0, Math.max(0, Math.min(3, 12 - list.length)));
    const ups = use.map((run) => { const na = nearest(at, run.at), nb = nearest(at, run.to); const aUp = delayTo(at, ends.driver.node, na) <= delayTo(at, ends.driver.node, nb); return { aUp, node: aUp ? na : nb }; });
    if (!use.length) continue;
    const c = buildCircuit(at, dt, { pin: ends.driver, model: am }, ams, st);
    const sim = transient(c, dt, 1e-9, tEnd, ups.map((x) => x.node));
    for (let ri = 0; ri < use.length; ri++) {
      const run = use[ri]; const aUp = ups[ri].aUp; if (!run.trace) continue;
      const cpl = coupling(run.trace, (run.w + run.wa) / 2, Math.max(0.02, run.gap));
      const va = sim.v[ri]; const T = sim.t; const n = T.length; const step = T.length > 1 ? T[1] - T[0] : dt;
      const ee = run.trace.kind === "stripline" ? run.trace.er : (run.trace.er + 1) / 2 + (run.trace.er - 1) / 2 / Math.sqrt(1 + 12 * run.trace.h / run.w);
      const tdc = run.len * Math.sqrt(ee) / C_MM_S; const k2 = Math.max(1, Math.round(2 * tdc / step)), k1 = Math.max(1, Math.round(tdc / step));
      const next = new Float64Array(n), fext = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        next[i] = cpl.kb * (va[i] - (i >= k2 ? va[i - k2] : va[0]));
        const j = i - k1; fext[i] = j > 0 ? cpl.kf * tdc * (va[j] - va[j - 1]) / step : 0;
      }
      // which of the two reaches the victim's receiver: the far-end wave runs on with the aggressor, the near-end one back
      const vn1 = nearest(t, run.at), vn2 = nearest(t, run.to);
      const vUp = delayTo(t, driver.node, vn1) <= delayTo(t, driver.node, vn2);
      const toRx = vUp === aUp ? fext : next;
      // an unterminated (CMOS) input doubles the arriving wave; one with on-die termination about matches it
      const rxm = modelFor(rx[0], specFor(o.models, rx[0]), t.nets[0], o.corner); const gain = rxm.odt ? 1 : 2;
      const pk = (a: Float64Array) => a.reduce((s, x) => Math.max(s, Math.abs(x)), 0) * 1000;
      const atRx = pk(toRx) * gain;
      list.push({ aggressor: bare(agg), layer: run.layer, coupled_mm: run.len, gap_mm: run.gap, kb: r3(cpl.kb), kf: r3(cpl.kf), next_mv: Math.round(pk(next)), fext_mv: Math.round(pk(fext)), at_receiver_mv: Math.round(atRx), at: [r2(run.at[0]), r2(run.at[1])] });
      if (!sum) { sum = new Float64Array(n); tAxis = T; }
      const shift = Math.round(rxDelay / step);
      for (let i = 0; i < Math.min(n, sum.length); i++) { const j = i - shift; if (j >= 0) sum[i] += gain * toRx[j]; }
    }
  }
  if (list.length) notes.push(`Crosstalk: ${list.length} coupled run${list.length > 1 ? "s" : ""} from ${new Set(list.map((x) => x.aggressor)).size} aggressor net${list.length > 1 ? "s" : ""}, every aggressor switching at once (the worst case); the victim's driver holds it low. ${dm.source === "default" ? "" : ""}`.trim());
  let wave: { t: number[]; v: number[] } | undefined;
  if (sum && tAxis) { const step = Math.max(1, Math.floor(sum.length / 600)); const tt: number[] = [], vv: number[] = []; for (let i = 0; i < sum.length; i += step) { tt.push(Math.round(tAxis[i] * 1e13) / 1e4); vv.push(Math.round(sum[i] * 1e5) / 1e5); } wave = { t: tt, v: vv }; }
  return { list: list.sort((p, q) => q.at_receiver_mv - p.at_receiver_mv), wave, notes };
}

// ---------------------------------------------------------------- pictures

type Colors = { bg?: string; text?: string; grid?: string; lines?: string[] };
const PALETTE = ["#2b6cb0", "#c05621", "#2f855a", "#6b46c1", "#b83280", "#2c7a7b", "#975a16"];

/** Volts against nanoseconds, every series, with the thresholds. */
export function wavePlotSvg(w: WaveResult["waves"], o: { width?: number; title?: string; colors?: Colors; xtalk?: { t: number[]; v: number[] } } = {}): string {
  const W = o.width || 900, H = Math.round(W * 0.48), ml = 56, mr = 16, mt = 26, mb = 38;
  const col = { bg: "#ffffff", text: "#333", grid: "#d0d0d0", ...(o.colors || {}) }; const pal = (o.colors && o.colors.lines) || PALETTE;
  const all = w.series.flatMap((s) => s.v); const lo = Math.min(-0.1 * w.vdd, ...all), hi = Math.max(1.1 * w.vdd, ...all);
  const t0 = w.t[0] || 0, t1 = w.t[w.t.length - 1] || 1;
  const X = (t: number) => ml + ((t - t0) / (t1 - t0 || 1)) * (W - ml - mr), Y = (v: number) => mt + ((hi - v) / (hi - lo || 1)) * (H - mt - mb);
  const g: string[] = [`<rect width="${W}" height="${H}" fill="${col.bg}"/>`];
  const tick = (span: number) => { const raw = span / 8; const p = 10 ** Math.floor(Math.log10(raw)); return [1, 2, 5, 10].map((k) => k * p).find((k) => k >= raw) || raw; };
  const dx = tick(t1 - t0); for (let x = Math.ceil(t0 / dx) * dx; x <= t1 + 1e-9; x += dx) g.push(`<line x1="${X(x)}" y1="${mt}" x2="${X(x)}" y2="${H - mb}" stroke="${col.grid}"/>`, `<text x="${X(x)}" y="${H - mb + 15}" font-size="11" text-anchor="middle" fill="${col.text}">${+x.toFixed(3)}</text>`);
  const dy = tick(hi - lo); for (let y = Math.ceil(lo / dy) * dy; y <= hi + 1e-9; y += dy) g.push(`<line x1="${ml}" y1="${Y(y)}" x2="${W - mr}" y2="${Y(y)}" stroke="${col.grid}"/>`, `<text x="${ml - 6}" y="${Y(y) + 4}" font-size="11" text-anchor="end" fill="${col.text}">${+y.toFixed(2)}</text>`);
  g.push(`<text x="${(W + ml) / 2}" y="${H - 6}" font-size="11" text-anchor="middle" fill="${col.text}">ns</text>`, `<text x="12" y="${mt - 8}" font-size="11" fill="${col.text}">V</text>`);
  for (const [v, name] of [[w.vih, "VIH"], [w.vil, "VIL"]] as [number, string][]) g.push(`<line x1="${ml}" y1="${Y(v)}" x2="${W - mr}" y2="${Y(v)}" stroke="#c53030" stroke-dasharray="5 4"/>`, `<text x="${W - mr - 4}" y="${Y(v) - 4}" font-size="11" text-anchor="end" fill="#c53030">${name} ${+v.toFixed(3)}</text>`);
  const path = (v: number[], tt = w.t) => v.map((y, i) => `${i ? "L" : "M"}${X(tt[i]).toFixed(1)} ${Y(y).toFixed(1)}`).join("");
  w.series.forEach((s, i) => { g.push(`<path d="${path(s.v)}" fill="none" stroke="${pal[i % pal.length]}" stroke-width="${s.dashed ? 1.3 : 1.8}"${s.dashed ? ' stroke-dasharray="4 3"' : ""}/>`); g.push(`<text x="${ml + 8 + (i % 4) * 190}" y="${mt - 10 + Math.floor(i / 4) * 0}" font-size="11" fill="${pal[i % pal.length]}">${esc(s.name)}</text>`); });
  if (o.title) g.push(`<text x="${W - mr}" y="${mt - 10}" font-size="11" text-anchor="end" fill="${col.text}">${esc(o.title)}</text>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="sans-serif">${g.join("")}</svg>`;
}
export const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The crosstalk on the victim's receiver, mV against ns. */
export function xtalkPlotSvg(x: { t: number[]; v: number[] }, o: { width?: number; colors?: Colors } = {}): string {
  const mv = x.v.map((v) => v * 1000); const pk = Math.max(1, ...mv.map(Math.abs));
  return wavePlotSvg({ t: x.t, series: [{ name: "crosstalk at the receiver (mV)", v: mv }], vih: pk, vil: -pk, vdd: pk }, { width: o.width, colors: o.colors });
}

export function waveSummary(r: WaveResult): string[] {
  const out: string[] = [];
  out.push(`${r.driver.pin} drives ${r.receivers.length} receiver${r.receivers.length === 1 ? "" : "s"} over ${r.lines.length} line sections (${r.driver.model}, ${r.driver.rise_ns} ns edge).`);
  for (const x of r.receivers) out.push(`${x.pin}: delay ${x.delay_rise_ns ?? "-"} / ${x.delay_fall_ns ?? "-"} ns, overshoot ${x.overshoot_v} V, undershoot ${x.undershoot_v} V, ringback margin ${x.ringback_margin_v ?? "-"} V${x.settle_ns !== null ? `, settles in ${x.settle_ns} ns` : ""}.`);
  if (r.crosstalk.length) out.push(`Crosstalk: worst ${r.crosstalk[0].at_receiver_mv} mV from ${r.crosstalk[0].aggressor}; all together ${r.receivers[0] ? r.receivers[0].crosstalk_mv : 0} mV.`);
  const e = r.findings.filter((f) => f.level === "error").length, w = r.findings.filter((f) => f.level === "warning").length;
  out.push(e || w ? `${e} error${e === 1 ? "" : "s"}, ${w} warning${w === 1 ? "" : "s"}.` : "Clean edges at every receiver.");
  return out;
}
