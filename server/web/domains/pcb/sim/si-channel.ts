// web/domains/pcb/sim/si-channel — channel compliance for a serial link or a fast bus: the routed channel's transfer
// function from the driver's source to the receiver's die, in the frequency domain (each line lossy: skin-effect
// conductor loss and the dielectric's loss tangent; vias, stubs, the other receivers and the terminations as the
// loads they are; or a Touchstone file of the channel from simulate_em or a lab), its pulse response, and the eye a
// long pseudo-random pattern opens at the receiver's latch after equalisation: a transmitter FFE (de-emphasis), a
// receiver CTLE and a DFE.  That is the statistical flow of IBIS-AMI (an Init call on the channel's impulse
// response): the equalisers are the algorithmic models, set from the arguments or from the parameters of the part's
// .ami file (its executable model cannot run here, so its taps and peaking are what is used).  The eye's height and
// width at the target bit error ratio (random jitter and noise added) are checked against the interface's mask.
//
// Touchstone (.sNp) files are read and written here too: simulate_em writes its feed's S-parameters as one.
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { BoardModel } from "../fab/model";
import { traceOn, zdiff } from "../router/impedance";
import { bare, r2, r3 } from "./integrity-base";
import { coupledRuns, netSections, netTopology, partnerNet, pathBetween, pathDelay, pickEnds, reached, TopologyError, type NetSection, type TEdge, type Topology } from "./si-topology";
import { esc, ifaceDefaults, type PinModel, type PinSpec, defaultPin, ibisPin } from "./si-wave";

type Cx = [number, number];
const cadd = (a: Cx, b: Cx): Cx => [a[0] + b[0], a[1] + b[1]];
const csub = (a: Cx, b: Cx): Cx => [a[0] - b[0], a[1] - b[1]];
const cmul = (a: Cx, b: Cx): Cx => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
const cdiv = (a: Cx, b: Cx): Cx => { const d = b[0] * b[0] + b[1] * b[1] || 1e-300; return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d]; };
const csqrt = (a: Cx): Cx => { const r = Math.hypot(a[0], a[1]); const re = Math.sqrt((r + a[0]) / 2); const im = Math.sign(a[1] || 1) * Math.sqrt(Math.max(0, (r - a[0]) / 2)); return [re, im]; };
const cexp = (a: Cx): Cx => { const e = Math.exp(a[0]); return [e * Math.cos(a[1]), e * Math.sin(a[1])]; };
const ccosh = (a: Cx): Cx => { const p = cexp(a), q = cexp([-a[0], -a[1]]); return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]; };
const csinh = (a: Cx): Cx => { const p = cexp(a), q = cexp([-a[0], -a[1]]); return [(p[0] - q[0]) / 2, (p[1] - q[1]) / 2]; };
const ONE: Cx = [1, 0];
const C0 = 299792458, MU0 = 4e-7 * Math.PI, RHO = 1.7241e-8;

// ---------------------------------------------------------------- the channel's transfer function

/** A line's ABCD at angular frequency w (per-unit-length R, L, G, C from its impedance, delay and loss). */
function lineAbcd(e: TEdge, w: number, zOverride?: number): [Cx, Cx, Cx, Cx] {
  const len = Math.max(1e-9, e.len / 1000); const z0 = zOverride ?? e.z0;
  const v = len / Math.max(1e-18, e.td); const Lp = z0 / v, Cp = 1 / (z0 * v);
  const f = w / (2 * Math.PI);
  const rdc = e.rdc / len; const wid = Math.max(1e-5, (e.w ?? 0.2) / 1000);
  const rac = e.what === "track" ? 1.3 * Math.sqrt(Math.PI * f * MU0 * RHO) / wid : 0;
  const R = Math.max(rdc, rac);
  const q = e.er > 1.001 ? Math.max(0, Math.min(1, (e.er * (e.eeff - 1)) / (e.eeff * (e.er - 1)))) : 1;
  const G = w * Cp * e.tand * (e.what === "via" ? 1 : q);
  const zs: Cx = [R, w * Lp], yp: Cx = [G, w * Cp];
  const gamma = csqrt(cmul(zs, yp)); const zc = w > 0 ? csqrt(cdiv(zs, yp)) : [z0, 0] as Cx;
  const gl: Cx = [gamma[0] * len, gamma[1] * len];
  const ch = ccosh(gl), sh = csinh(gl);
  return [ch, cmul(zc, sh), cdiv(sh, zc), ch];
}
function seriesZ(e: TEdge, w: number): Cx {
  if (e.C !== undefined) return [e.R || 0, w > 0 ? -1 / (w * e.C) : -1e12];
  if (e.L !== undefined) return [e.R || 0.01, w * e.L];
  return [Math.max(1e-3, e.R || 0), 0];
}

/** Admittance of a pin's package and die (C_comp and an on-die termination) at its pad. */
function pinY(m: PinModel, w: number): Cx {
  let ydie: Cx = [m.odt ? 1 / m.odt.R : 0, w * m.ccomp];
  const zp: Cx = [m.rpkg, w * m.lpkg];
  ydie = cdiv(ydie, cadd(ONE, cmul(zp, ydie)));
  return cadd(ydie, [0, w * m.cpkg]);
}

export interface ChannelEnds {
  t: Topology; driverNode: number; rxNode: number; driver: PinModel; rx: PinModel;
  /** every other pin on the net and what loads it */
  others: { node: number; model: PinModel }[];
  /** odd-mode impedance per edge for a differential pair (index = edge) */
  zodd?: Map<number, number>;
  /** a differential receiver's termination across the pair, Ω (each side sees half to the virtual ground) */
  diffTerm?: number;
}

/** H(f) = V(receiver die) / V(driver source, open circuit). */
export function channelH(c: ChannelEnds, f: number): Cx {
  const w = 2 * Math.PI * Math.max(f, 1); const t = c.t;
  const adj = new Map<number, number[]>(); t.edges.forEach((e, i) => { (adj.get(e.a) || adj.set(e.a, []).get(e.a)!).push(i); (adj.get(e.b) || adj.set(e.b, []).get(e.b)!).push(i); });
  const shunt = new Map<number, Cx>();
  const addY = (n: number, y: Cx) => shunt.set(n, cadd(shunt.get(n) || [0, 0], y));
  for (const l of t.loads) addY(l.node, l.C !== undefined ? [0, w * l.C] : l.L !== undefined ? cdiv(ONE, [0.05, w * l.L]) : [1 / Math.max(0.01, l.R || 0), 0]);
  for (const o of c.others) addY(o.node, pinY(o.model, w));
  const rxY = cadd(pinY(c.rx, w), c.diffTerm ? [2 / c.diffTerm, 0] : [0, 0]);
  addY(c.rxNode, rxY);
  // the admittance looking away from the driver at every node: children first (an iterative depth-first order)
  const order: { n: number; parent: number; via: number }[] = []; const seen = new Set([c.driverNode]); const stack = [{ n: c.driverNode, parent: -1, via: -1 }];
  while (stack.length) { const x = stack.pop()!; order.push(x); for (const ei of adj.get(x.n) || []) { const e = t.edges[ei]; const m = e.a === x.n ? e.b : e.a; if (seen.has(m)) continue; seen.add(m); stack.push({ n: m, parent: x.n, via: ei }); } }
  const Ydown = new Map<number, Cx>(); const abcd = new Map<number, [Cx, Cx, Cx, Cx]>();
  for (let i = order.length - 1; i >= 0; i--) {
    const x = order[i]; let y = shunt.get(x.n) || [0, 0];
    for (const ei of adj.get(x.n) || []) {
      if (ei === x.via) continue; const e = t.edges[ei]; const m = e.a === x.n ? e.b : e.a; const yl = Ydown.get(m); if (!yl) continue;
      const T = e.kind === "line" ? lineAbcd(e, w, c.zodd ? c.zodd.get(ei) : undefined) : [ONE, seriesZ(e, w), [0, 0], ONE] as [Cx, Cx, Cx, Cx]; abcd.set(ei, T);
      y = cadd(y, cdiv(cadd(T[2], cmul(T[3], yl)), cadd(T[0], cmul(T[1], yl))));
    }
    Ydown.set(x.n, y);
  }
  // the driver: its source through its output resistance onto the die, the package onto the pad
  const yPad = cadd(Ydown.get(c.driverNode) || [0, 0], [0, w * c.driver.cpkg]);
  const zp: Cx = [c.driver.rpkg, w * c.driver.lpkg];
  const yDieLoad = cadd([0, w * c.driver.ccomp], cdiv(yPad, cadd(ONE, cmul(zp, yPad))));
  const ron = c.driver.ron ?? 30;
  const vDie = cdiv(ONE, cadd(ONE, cmul([ron, 0], yDieLoad)));
  let v = cdiv(vDie, cadd(ONE, cmul(zp, yPad)));
  // down the path to the receiver
  const path = pathBetween(t, c.driverNode, c.rxNode); if (!path) return [0, 0];
  for (const p of path) {
    const e = t.edges[p.edge]; const child = p.fwd ? e.b : e.a; const T = abcd.get(p.edge)!; const yl = Ydown.get(child)!;
    v = cdiv(v, cadd(T[0], cmul(T[1], yl)));
  }
  // the receiver's package onto its die
  const ydie: Cx = cadd([c.rx.odt ? 1 / c.rx.odt.R : 0, w * c.rx.ccomp], c.diffTerm ? [2 / c.diffTerm, 0] : [0, 0]);
  return cdiv(v, cadd(ONE, cmul([c.rx.rpkg, w * c.rx.lpkg], ydie)));
}

// ---------------------------------------------------------------- FFT

function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (2 * Math.PI / len) * (inverse ? 1 : -1); const wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let k = 0; k < len / 2; k++) { const ur = re[i + k], ui = im[i + k]; const xr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, xi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr; re[i + k] = ur + xr; im[i + k] = ui + xi; re[i + k + len / 2] = ur - xr; im[i + k + len / 2] = ui - xi; const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } }
  }
}

// ---------------------------------------------------------------- IBIS-AMI parameters

export interface AmiParams { kind: "tx" | "rx" | "unknown"; ffe?: number[]; ctle_db?: number; dfe_taps?: number; dfe_limit?: number; params: Record<string, string | number>; executable?: string; notes: string[] }

/** The parameter tree of an .ami file, read for the equaliser settings it declares (taps, CTLE peaking, DFE). */
export function amiParams(text: string): AmiParams {
  const toks = text.replace(/\|[^\n]*/g, "").match(/\(|\)|"[^"]*"|[^\s()]+/g) || [];
  let i = 0; const read = (): any => { const t = toks[i++]; if (t === "(") { const l: any[] = []; while (i < toks.length && toks[i] !== ")") l.push(read()); i++; return l; } return t && t.startsWith('"') ? t.slice(1, -1) : t; };
  const root: any[] = []; while (i < toks.length) root.push(read());
  const params: Record<string, string | number> = {}; const out: AmiParams = { kind: "unknown", params, notes: [] };
  const valueOf = (node: any[]): string | number | undefined => {
    for (const k of ["Value", "Default", "Typ"]) { const c = node.find((x) => Array.isArray(x) && x[0] === k); if (c) { const n = Number(c[1]); return Number.isFinite(n) ? n : c[1]; } }
    const r = node.find((x) => Array.isArray(x) && (x[0] === "Range" || x[0] === "List")); if (r) { const n = Number(r[1]); return Number.isFinite(n) ? n : r[1]; }
    return undefined;
  };
  const walk = (node: any, path: string[]): void => {
    if (!Array.isArray(node)) return; const name = String(node[0] ?? "");
    const v = valueOf(node); if (v !== undefined && !node.slice(1).some((x: any) => Array.isArray(x) && Array.isArray(x[1]))) params[path.concat(name).slice(-2).join(".")] = v;
    for (const c of node.slice(1)) walk(c, path.concat(name));
  };
  for (const r of root) walk(r, []);
  const entries = Object.entries(params);
  const txLike = /tx|transmit|ffe|de.?emph|pre.?shoot|tap/i, rxLike = /rx|receiv|ctle|dfe|agc/i;
  const nm = String(root[0] && Array.isArray(root[0]) ? root[0][0] : "");
  out.kind = /tx/i.test(nm) ? "tx" : /rx/i.test(nm) ? "rx" : entries.some(([k]) => /dfe|ctle/i.test(k)) ? "rx" : entries.some(([k]) => txLike.test(k)) ? "tx" : "unknown";
  // Tx taps: tap-1 / tap0 / tap1 ..., tx_tap_m1, c(-1)
  const taps = new Map<number, number>();
  for (const [k, v] of entries) {
    if (typeof v !== "number") continue; const key = k.split(".").pop()!;
    const m = /^(?:tx_?)?(?:tap|c)[_ (]*(m|-|minus)?(\d+)\)?$/i.exec(key) || /^tap_?(pre|post)(\d*)$/i.exec(key);
    if (m && !/dfe/i.test(k)) { let idx = Number(m[2] || 1); if (/m|-|minus|pre/i.test(m[1] || "")) idx = -idx; taps.set(idx, v); }
    if (/ctle.*(db|peak|boost|gain)|(peak|boost).*db/i.test(k)) out.ctle_db = Math.abs(v);
    if (/dfe.*(taps|ntap|num)/i.test(k)) out.dfe_taps = Math.max(0, Math.round(v));
    if (/dfe.*(limit|max)/i.test(k)) out.dfe_limit = Math.abs(v);
  }
  if (taps.size >= 2) { const ks = Array.from(taps.keys()).sort((a, b) => a - b); out.ffe = ks.map((k) => taps.get(k)!); out.kind = out.kind === "unknown" ? "tx" : out.kind; }
  if (out.dfe_taps === undefined && entries.some(([k]) => /dfe/i.test(k))) out.dfe_taps = entries.filter(([k]) => /dfe.*tap\d|dfe\.tap/i.test(k)).length || 4;
  const exe = root.flat(3).find((x: any) => typeof x === "string" && /\.(dll|so)$/i.test(x)); if (exe) out.executable = exe;
  void rxLike;
  out.notes.push(`The .ami file's executable model${out.executable ? ` (${out.executable})` : ""} cannot run here: its declared ${out.ffe ? "FFE taps" : ""}${out.ctle_db !== undefined ? `${out.ffe ? ", " : ""}CTLE peaking` : ""}${out.dfe_taps ? `${out.ffe || out.ctle_db !== undefined ? ", " : ""}DFE tap count` : ""} set the built-in equalisers instead.`.replace(" declared  set", " parameters set"));
  return out;
}

// ---------------------------------------------------------------- Touchstone

export interface Touchstone { ports: number; z0: number; f: number[]; /** S[k][i][j] at f[k] */ s: Cx[][][] }

/** A Touchstone 1.x / 2.0 file (.s1p ... .s4p): units, format (RI, MA, DB) and reference impedance from its option line. */
export function parseTouchstone(text: string, name = ""): Touchstone {
  let ports = Number((/\.s(\d+)p$/i.exec(name) || [])[1]) || 0;
  let unit = 1e9, fmt = "MA", z0 = 50; const nums: number[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/!.*/, "").trim(); if (!line) continue;
    if (line.startsWith("#")) {
      const t = line.slice(1).trim().toUpperCase().split(/\s+/);
      for (let i = 0; i < t.length; i++) { const w = t[i]; if (w === "HZ") unit = 1; else if (w === "KHZ") unit = 1e3; else if (w === "MHZ") unit = 1e6; else if (w === "GHZ") unit = 1e9; else if (w === "RI" || w === "MA" || w === "DB") fmt = w; else if (w === "R") z0 = Number(t[++i]) || 50; }
      continue;
    }
    if (line.startsWith("[")) { const m = /^\[Number of Ports\]\s*(\d+)/i.exec(line); if (m) ports = Number(m[1]); continue; }
    for (const x of line.split(/\s+/)) { const n = Number(x); if (Number.isFinite(n)) nums.push(n); }
  }
  if (!ports) throw new TopologyError("The Touchstone file's port count is not known: name it .s1p, .s2p or .s4p, or give it a [Number of Ports] line.");
  const per = 1 + 2 * ports * ports; const f: number[] = [], s: Cx[][][] = [];
  for (let k = 0; k + per <= nums.length; k += per) {
    f.push(nums[k] * unit); const m: Cx[][] = Array.from({ length: ports }, () => Array.from({ length: ports }, () => [0, 0] as Cx));
    for (let q = 0; q < ports * ports; q++) {
      const a = nums[k + 1 + 2 * q], b = nums[k + 2 + 2 * q];
      // 2-port files list S11 S21 S12 S22; larger ones row by row
      const i = ports === 2 ? [0, 1, 0, 1][q] : Math.floor(q / ports), j = ports === 2 ? [0, 0, 1, 1][q] : q % ports;
      const c: Cx = fmt === "RI" ? [a, b] : fmt === "MA" ? [a * Math.cos(b * Math.PI / 180), a * Math.sin(b * Math.PI / 180)] : [10 ** (a / 20) * Math.cos(b * Math.PI / 180), 10 ** (a / 20) * Math.sin(b * Math.PI / 180)];
      m[i][j] = c;
    }
    s.push(m);
  }
  if (!f.length) throw new TopologyError("The Touchstone file has no data rows.");
  return { ports, z0, f, s };
}

/** A Touchstone 1.1 file, frequencies in GHz, real and imaginary parts. */
export function writeTouchstone(ts: Touchstone, comments: string[] = []): string {
  const out = comments.map((c) => `! ${c}`); out.push(`# GHZ S RI R ${ts.z0}`);
  const g = (v: number) => (Math.abs(v) < 1e-15 ? "0" : v.toExponential(9));
  ts.f.forEach((fr, k) => {
    const m = ts.s[k]; const cells: Cx[] = [];
    if (ts.ports === 2) cells.push(m[0][0], m[1][0], m[0][1], m[1][1]);
    else for (let i = 0; i < ts.ports; i++) for (let j = 0; j < ts.ports; j++) cells.push(m[i][j]);
    const row = [(fr / 1e9).toPrecision(10)].concat(cells.flatMap((c) => [g(c[0]), g(c[1])]));
    if (ts.ports <= 2) out.push(row.join(" "));
    else for (let i = 0; i < ts.ports; i++) out.push((i ? "  " : "") + (i === 0 ? row.slice(0, 1 + 2 * ts.ports) : row.slice(1 + 2 * ts.ports * i, 1 + 2 * ts.ports * (i + 1))).join(" "));
  });
  return out.join("\n") + "\n";
}

/** Two-port S (reference z0) to ABCD. */
function s2abcd(s: Cx[][], z0: number): [Cx, Cx, Cx, Cx] {
  const [s11, s12] = s[0], [s21, s22] = s[1]; const two21 = cmul([2, 0], s21); const p = cmul(s12, s21);
  const A = cdiv(cadd(cmul(cadd(ONE, s11), csub(ONE, s22)), p), two21);
  const B = cmul([z0, 0], cdiv(csub(cmul(cadd(ONE, s11), cadd(ONE, s22)), p), two21));
  const C = cmul([1 / z0, 0], cdiv(csub(cmul(csub(ONE, s11), csub(ONE, s22)), p), two21));
  const D = cdiv(cadd(cmul(csub(ONE, s11), cadd(ONE, s22)), p), two21);
  return [A, B, C, D];
}
/** The differential two-port of a four-port (ports in+, out+, in-, out- as given, 1-based). */
function mixedMode(s: Cx[][], p: number[]): Cx[][] {
  const [a, b, c, d] = p.map((x) => x - 1); const S = (i: number, j: number) => s[i][j];
  const dd = (i1: number, i2: number, j1: number, j2: number): Cx => { const v = csub(cadd(S(i1, j1), S(i2, j2)), cadd(S(i1, j2), S(i2, j1))); return [v[0] / 2, v[1] / 2]; };
  return [[dd(a, c, a, c), dd(a, c, b, d)], [dd(b, d, a, c), dd(b, d, b, d)]];
}
function interpS(ts: Touchstone, f: number, ports: number[] | null): Cx[][] | null {
  const F = ts.f; if (f > F[F.length - 1]) return null;
  let k = 0; while (k < F.length - 2 && F[k + 1] < f) k++;
  const u = F.length < 2 ? 0 : Math.max(0, Math.min(1, (f - F[k]) / (F[k + 1] - F[k] || 1)));
  const at = (q: number) => (ports && ts.ports === 4 ? mixedMode(ts.s[q], ports) : ts.s[q]);
  const A = at(k), B = at(Math.min(F.length - 1, k + 1));
  return A.map((row, i) => row.map((x, j) => [x[0] + (B[i][j][0] - x[0]) * u, x[1] + (B[i][j][1] - x[1]) * u] as Cx));
}
/** H(f) of a Touchstone channel between the driver and the receiver models. */
function touchstoneH(ts: Touchstone, f: number, d: PinModel, rx: PinModel, ports: number[] | null, diff: boolean): Cx {
  const s = interpS(ts, f, ports); if (!s) return [0, 0];
  const z0 = diff && ts.ports === 4 ? 2 * ts.z0 : ts.z0;
  const [A, B, C, D] = ts.ports === 1 ? [ONE, [0, 0] as Cx, [0, 0] as Cx, ONE] : s2abcd(s, z0);
  const w = 2 * Math.PI * Math.max(f, 1);
  const zs: Cx = [(d.ron ?? 30) * (diff ? 2 : 1) + d.rpkg, w * d.lpkg]; const yl = pinY(rx, w);
  const ylT = diff ? cadd([yl[0] / 2, yl[1] / 2], [0.01, 0]) : yl;  // a differential receiver: its 100 Ω across the pair
  // V2 / Vs = 1 / (A + B Yl + Zs (C + D Yl))
  return cdiv(ONE, cadd(cadd(A, cmul(B, ylT)), cmul(zs, cadd(C, cmul(D, ylT)))));
}

// ---------------------------------------------------------------- the eye

export interface EyeMask { height_mv: number; width_ui: number; source: string }
export const MASKS: Record<string, EyeMask> = {
  usb2: { height_mv: 150, width_ui: 0.3, source: "USB 2.0 high-speed receiver: 150 mV differential (its squelch threshold), 0.3 UI" },
  usb3: { height_mv: 100, width_ui: 0.3, source: "USB 3.2 Gen 1 receiver after the reference CTLE (rounded)" },
  pcie: { height_mv: 25, width_ui: 0.3, source: "PCIe 3.0 receiver latch after equalisation" },
  hdmi: { height_mv: 150, width_ui: 0.4, source: "HDMI 1.4 TMDS sink (rounded)" },
  sata: { height_mv: 240, width_ui: 0.4, source: "SATA 6 Gb/s receiver (rounded)" },
  ddr3: { height_mv: 350, width_ui: 0.15, source: "DDR3 AC175 input levels with tDS + tDH (no derating)" },
  ddr4: { height_mv: 136, width_ui: 0.2, source: "DDR4-2400 DQ receiver mask (VdIVW, TdIVW)" },
  lpddr4: { height_mv: 140, width_ui: 0.22, source: "LPDDR4 DQ receiver mask (rounded)" },
  ethernet: { height_mv: 200, width_ui: 0.4, source: "1000BASE-T receiver (rounded)" },
  mipi: { height_mv: 70, width_ui: 0.4, source: "MIPI D-PHY HS receiver (rounded)" },
  lvds: { height_mv: 100, width_ui: 0.4, source: "LVDS receiver threshold ±100 mV" },
};

export interface ChannelOptions {
  net: string; driver?: string; receiver?: string;
  /** the line rate, Gb/s (found from the interface) */
  rate_gbps?: number;
  models?: Record<string, PinSpec>;
  /** Tx FFE taps (precursors first, the main cursor the largest): [-0.1, 0.8, -0.1]; "auto" tries the usual presets */
  ffe?: number[] | "auto";
  /** CTLE peaking at Nyquist, dB; "auto" picks the best from 0 to 18 dB */
  ctle_db?: number | "auto";
  /** DFE taps (ideal decisions, each limited to dfe_limit of the main cursor) */
  dfe_taps?: number; dfe_limit?: number;
  /** an .ami file's text for the transmitter and the receiver: their declared equaliser settings are used */
  tx_ami?: string; rx_ami?: string;
  /** a Touchstone channel instead of the routing (its text and file name) and, for a 4-port, the ports in+, out+, in-, out- */
  touchstone?: { text: string; name: string; ports?: number[] };
  /** PRBS order (7, 9, 11, 15) and bits simulated */
  prbs?: number; bits?: number;
  /** random jitter (ps rms), deterministic jitter (UI peak to peak), noise (mV rms), target BER */
  rj_ps?: number; dj_ui?: number; noise_mv?: number; ber?: number;
  mask?: EyeMask | string;
  /** a differential pair: the partner net (found by name) */
  diff?: boolean;
  corner?: "typ" | "min" | "max";
}

export interface EyeResult {
  net: string; partner?: string; driver: string; receiver: string; rate_gbps: number; ui_ps: number;
  differential: boolean; source: "routing" | "touchstone";
  loss_db_nyquist: number; route_mm?: number; route_ns?: number;
  equalisation: { ffe: number[]; ctle_db: number; dfe: number[] };
  eye: { height_mv: number; width_ui: number; width_ps: number; height_at_ber_mv: number; width_at_ber_ui: number; centre_ps: number; level_mv: [number, number] };
  mask: EyeMask; pass: boolean; margin: { height_mv: number; width_ui: number };
  /** the interface the pins are modelled as (DDR3 SSTL15, USB 2.0 HS ...), and the receiver's termination in words */
  interface?: string; termination: string;
  /** the routed channel's sections from the driver to the receiver, then its side branches (none for a Touchstone file) */
  sections?: NetSection[];
  /** the DC level the receiver's termination holds the signal at, mV: the eye's levels are this much above their
   *  own (a DDR line terminated to VTT swings round VTT); 0 for a pair or an unterminated input */
  offset_mv: number;
  pulse: { t_ps: number[]; v: number[]; cursor_ps: number; main_mv: number; isi_mv: number };
  density: { nx: number; ny: number; v0: number; v1: number; counts: number[] };
  insertion: { f_ghz: number[]; db: number[] };
  findings: { level: "error" | "warning" | "note"; text: string }[];
  ami?: { tx?: AmiParams; rx?: AmiParams };
  notes: string[];
}

function prbs(order: number, n: number): Uint8Array {
  const taps: Record<number, [number, number]> = { 7: [7, 6], 9: [9, 5], 11: [11, 9], 15: [15, 14], 23: [23, 18], 31: [31, 28] };
  const [a, b] = taps[order] || taps[7]; let s = (1 << a) - 1; const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) { const bit = ((s >> (a - 1)) ^ (s >> (b - 1))) & 1; s = ((s << 1) | bit) & ((1 << a) - 1); out[i] = bit; }
  return out;
}

const Q_BER = (ber: number): number => { let lo = 0, hi = 10; const erfc = (x: number) => { const t = 1 / (1 + 0.5 * x); return t * Math.exp(-x * x - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277))))))))); }; for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (0.5 * erfc(m / Math.SQRT2) > ber) lo = m; else hi = m; } return (lo + hi) / 2; };

/** The eye at the receiver of a routed net (or a Touchstone channel). */
export function siChannel(m: BoardModel | null, o: ChannelOptions): EyeResult {
  const notes: string[] = []; const findings: EyeResult["findings"] = [];
  const ifc = ifaceDefaults(o.net);
  const iface = rateInterface(o.net);
  const given = o.rate_gbps && o.rate_gbps > 0 ? o.rate_gbps : undefined;
  if (!given && !iface.rate) throw new TopologyError(`${bare(o.net)} is not a serial link this knows by its name (USB, PCIe, HDMI, SATA, Ethernet, DDR, MIPI, LVDS ...): give its line rate (rate_gbps) for an eye.`);
  const rate = (given ?? iface.rate!) * 1e9; const UI = 1 / rate;
  let H: (f: number) => Cx; let driverName = o.driver || "driver", rxName = o.receiver || "receiver"; let routeMm: number | undefined, routeNs: number | undefined; let partner: string | undefined;
  let diff = false; let model: { d: PinModel; rx: PinModel }; let sections: NetSection[] | undefined;
  const spec = (name: string, ref: string) => (o.models ? o.models[name] || o.models[ref] || o.models["*"] || {} : {});
  const mk = (name: string, ref: string, pad: string): PinModel => { const s = spec(name, ref); const d = defaultPin(name, s, ifc); return s.ibis ? ibisPin(name, Object.assign({ corner: o.corner }, s), pad, d) : d; };
  if (o.touchstone) {
    const ts = parseTouchstone(o.touchstone.text, o.touchstone.name); diff = ts.ports === 4 && o.diff !== false;
    const d = mk(driverName, driverName, ""), rx = mk(rxName, rxName, "");
    const ports = ts.ports === 4 ? (o.touchstone.ports || [1, 2, 3, 4]) : null;
    if (ts.ports === 4 && !o.touchstone.ports) notes.push("Four-port channel: ports 1 and 3 taken as the pair's input, 2 and 4 as its output (pass ports to change that).");
    if (ts.ports === 1) throw new TopologyError("A one-port Touchstone file is a reflection only: the channel needs a two-port (or a four-port pair).");
    H = (f) => touchstoneH(ts, f, d, rx, ports, diff);
    notes.push(`Channel from ${o.touchstone.name}: ${ts.ports}-port, ${r2(ts.f[0] / 1e9)} to ${r2(ts.f[ts.f.length - 1] / 1e9)} GHz; nothing is passed above its last frequency.`);
    if (ts.f[ts.f.length - 1] < rate) findings.push({ level: "warning", text: `The Touchstone file stops at ${r2(ts.f[ts.f.length - 1] / 1e9)} GHz, under the line rate's ${r2(rate / 1e9)} GHz: the eye leaves out what happens above it.` });
    model = { d, rx };
  } else {
    if (!m) throw new TopologyError("No board to read the channel from.");
    const t = netTopology(m, o.net); const { driver, receivers } = pickEnds(t, o.driver, o.receiver ? [o.receiver] : undefined);
    const reach = reached(t, driver.node); const rxPin = receivers.find((r) => reach.has(r.node));
    if (!rxPin) throw new TopologyError(`No receiver is joined to ${driver.name} by the routing: finish the route first.`);
    driverName = driver.name; rxName = rxPin.name; sections = netSections(t, driver.node, [{ node: rxPin.node, name: rxPin.name }]);
    const d = mk(driver.name, driver.ref, driver.pad.number), rx = mk(rxPin.name, rxPin.ref, rxPin.pad.number);
    // the interface's default termination is at the receiver only: another pin of its connector (USB-C's A6 and B6),
    // an ESD part or another chip on the net is a load without it
    const others = receivers.filter((r) => r !== rxPin && reach.has(r.node)).map((p) => { const md = mk(p.name, p.ref, p.pad.number); return { node: p.node, model: (md as any).source === "ibis" ? md : Object.assign({}, md, { odt: undefined }) }; });
    const path = pathBetween(t, driver.node, rxPin.node)!; const pd = pathDelay(t, path); routeMm = r2(pd.len); routeNs = r3(pd.td * 1e9);
    const pn = partnerNet(m, t.nets[0]); diff = o.diff !== false && !!pn;
    let zodd: Map<number, number> | undefined; let diffTerm: number | undefined;
    if (diff && pn) {
      partner = bare(pn); zodd = new Map();
      const runs = coupledRuns(m, [t.nets[0]], { only: [pn], maxGap: 1.5 });
      const gapOf = new Map<string, number>(); for (const r of runs) gapOf.set(r.layer, Math.min(gapOf.get(r.layer) ?? Infinity, r.gap));
      t.edges.forEach((e, i) => { if (e.what !== "track" || !e.layer) return; const s = gapOf.get(e.layer); const tr = traceOn(t.stackup, e.layer); if (s !== undefined && tr) zodd!.set(i, zdiff(tr, e.w!, s) / 2); });
      diffTerm = 100; notes.push(`${bare(t.nets[0])} / ${partner} as a differential pair: the tracks at their odd-mode impedance where they run together, 100 Ω across the receiver, the swing doubled.`);
      if (!runs.length) findings.push({ level: "warning", text: `${bare(t.nets[0])} and ${partner} do not run together anywhere: the pair is not coupled.` });
    }
    const ce: ChannelEnds = { t, driverNode: driver.node, rxNode: rxPin.node, driver: d, rx: diff ? Object.assign({}, rx, { odt: undefined }) : rx, others, zodd, diffTerm };
    H = (f) => channelH(ce, f);
    notes.push(...t.notes);
    model = { d, rx };
  }
  const swing = (diff ? 2 : 1) * model.d.vdd;
  // the receiver's own termination (a pair's is the 100 ohm across it): it sets the levels the eye sits at
  const rxTerm = diff ? undefined : model.rx.odt;
  const termination = diff ? "100 Ω across the pair" : rxTerm ? `${r2(rxTerm.R)} Ω on die to ${r2(rxTerm.to)} V` : "unterminated";
  if (rxTerm) notes.push(`${rxName} is terminated on die: ${r2(rxTerm.R)} Ω to ${r2(rxTerm.to)} V (models odt / odt_to set it; odt 0 takes it off).`);
  if (model.d.source === "default") notes.push(`${driverName} has no IBIS model: a ${ifc.name} driver (${r2(model.d.vdd)} V swing, ${model.d.ron} Ω, ${r2(model.d.rise * 0.8 * 1e9)} ns edge).`);
  // equalisers from the .ami files, then the arguments
  const ami: EyeResult["ami"] = {};
  if (o.tx_ami) { ami.tx = amiParams(o.tx_ami); notes.push(...ami.tx.notes); }
  if (o.rx_ami) { ami.rx = amiParams(o.rx_ami); notes.push(...ami.rx.notes); }
  const spu = 32; const dt = UI / spu;
  const span = Math.max(64 * UI, 6 * ((routeNs ?? 1) * 1e-9) + 32 * UI);
  let N = 1; while (N * dt < span) N <<= 1; N = Math.min(N, 1 << 16);
  const Tw = N * dt; const tr = Math.max(model.d.rise * 0.8, 0.05 * UI);
  const fNyq = rate / 2;
  // H on the FFT's grid (cached across the equaliser settings)
  const Hk: Cx[] = []; for (let k = 0; k <= N / 2; k++) Hk.push(H(k / Tw));
  const ctleH = (f: number, db: number): Cx => { if (db <= 0) return ONE; const fp1 = fNyq, fp2 = 4 * fNyq, fz = fp1 / 10 ** (db / 20); const j = (x: number): Cx => [1, f / x]; return cdiv(j(fz), cmul(j(fp1), j(fp2))); };
  const sinc = (x: number) => (Math.abs(x) < 1e-12 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));
  const pulseFor = (db: number): Float64Array => {
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let k = 0; k <= N / 2; k++) {
      const f = k / Tw; const X: Cx = cmul([swing * UI * sinc(f * UI) * sinc(f * tr), 0], cexp([0, -Math.PI * f * (UI + tr)]));
      const Y = cmul(cmul(Hk[k], ctleH(f, db)), X); re[k] = Y[0]; im[k] = Y[1];
      if (k > 0 && k < N / 2) { re[N - k] = Y[0]; im[N - k] = -Y[1]; }
    }
    fft(re, im, true); const p = new Float64Array(N); for (let i = 0; i < N; i++) p[i] = re[i] / Tw; return p;
  };
  const presets: number[][] = o.ffe === "auto" ? [[1], [0.875, -0.125], [0.8, -0.2], [0.75, -0.25], [-0.1, 0.8, -0.1], [-0.083, 0.75, -0.167]] : [Array.isArray(o.ffe) ? o.ffe : ami.tx && ami.tx.ffe ? ami.tx.ffe : [1]];
  const ctles: number[] = o.ctle_db === "auto" ? Array.from({ length: 19 }, (_, i) => i) : [typeof o.ctle_db === "number" ? o.ctle_db : ami.rx && ami.rx.ctle_db !== undefined ? ami.rx.ctle_db : 0];
  const nDfe = Math.max(0, Math.min(12, o.dfe_taps ?? (ami.rx && ami.rx.dfe_taps) ?? 0)); const dfeLim = o.dfe_limit ?? (ami.rx && ami.rx.dfe_limit) ?? 0.5;
  const bits = prbs(o.prbs ?? (rate > 5e9 ? 15 : 9), Math.max(256, Math.min(20000, o.bits ?? 4000)));
  let best: ReturnType<typeof eyeOf> | null = null; let bestP: Float64Array | null = null; let bestDb = 0;
  for (const db of ctles) {
    const p0 = pulseFor(db);
    for (const c of presets) {
      const r = eyeOf(p0, c, nDfe, dfeLim, bits, spu, swing);
      if (!best || r.score > best.score * 1.0001) { best = r; bestP = p0; bestDb = db; }
    }
  }
  const e = best!;
  // insertion loss: |H| normalised to its low-frequency value, at the Nyquist frequency
  const h0 = Math.hypot(...Hk[1]) || 1; const offset = rxTerm ? rxTerm.to * Math.max(0, 1 - Math.hypot(...Hk[1])) : 0; const iN = Math.min(N / 2, Math.round(fNyq * Tw));
  const loss = -20 * Math.log10(Math.max(1e-9, Math.hypot(...Hk[iN]) / h0));
  const ilF: number[] = [], ilDb: number[] = []; const step = Math.max(1, Math.floor(Math.min(N / 2, Math.round(2 * rate * Tw)) / 200));
  for (let k = 1; k <= Math.min(N / 2, Math.round(2 * rate * Tw)); k += step) { ilF.push(r3(k / Tw / 1e9)); ilDb.push(Math.round(20 * Math.log10(Math.max(1e-9, Math.hypot(...Hk[k]) / h0)) * 100) / 100); }
  const ber = o.ber ?? 1e-12; const Q = Q_BER(ber); const rj = (o.rj_ps ?? (rate > 5e9 ? 1 : 3)) * 1e-12; const dj = (o.dj_ui ?? 0.05) * UI; const noise = (o.noise_mv ?? 2) / 1000;
  const hBer = e.height - 2 * Q * noise; const wBer = e.width * dt - 2 * Q * rj - dj;
  const mask: EyeMask = typeof o.mask === "object" && o.mask ? o.mask : MASKS[typeof o.mask === "string" ? o.mask : iface.name] || { height_mv: Math.round(swing * 100), width_ui: 0.3, source: "10 % of the swing and 0.3 UI (no mask is known for this interface: pass mask)" };
  const pass = hBer * 1000 >= mask.height_mv && wBer / UI >= mask.width_ui;
  if (!pass) findings.push({ level: "error", text: `The eye at ${rxName} is ${Math.round(hBer * 1000)} mV by ${r2(wBer / UI)} UI at BER ${ber}: the mask needs ${mask.height_mv} mV by ${mask.width_ui} UI (${mask.source}).` });
  if (loss > 20) findings.push({ level: "warning", text: `The channel loses ${r2(loss)} dB at Nyquist (${r2(fNyq / 1e9)} GHz): more than an unequalised receiver can open; use the CTLE and DFE (ctle_db: "auto", dfe_taps).` });
  if (e.width === 0) findings.push({ level: "error", text: "The eye is closed: no sampling phase separates the ones from the zeros." });
  // the pulse response, around the cursor
  const pr = bestP!; const p = applyFfe(pr, e.ffe, spu); const cur = e.cursor; const from = Math.max(0, cur - 4 * spu), to = Math.min(p.length, cur + 24 * spu);
  const pt: number[] = [], pv: number[] = []; for (let i = from; i < to; i += 2) { pt.push(Math.round((i - cur) * dt * 1e13) / 10); pv.push(Math.round(p[i] * 1e5) / 1e5); }
  return {
    net: bare(o.net), partner, driver: driverName, receiver: rxName, rate_gbps: r3(rate / 1e9), ui_ps: Math.round(UI * 1e13) / 10, differential: diff, source: o.touchstone ? "touchstone" : "routing",
    loss_db_nyquist: r2(loss), route_mm: routeMm, route_ns: routeNs,
    equalisation: { ffe: e.ffe.map(r3), ctle_db: bestDb, dfe: e.dfe.map((x) => Math.round(x * 1e4) / 1e4) },
    eye: { height_mv: Math.round(e.height * 1000), width_ui: r3(e.width * dt / UI), width_ps: Math.round(e.width * dt * 1e13) / 10, height_at_ber_mv: Math.round(hBer * 1000), width_at_ber_ui: r3(Math.max(0, wBer / UI)), centre_ps: Math.round(e.centre * dt * 1e13) / 10, level_mv: [Math.round(e.levels[0] * 1000), Math.round(e.levels[1] * 1000)] },
    mask, pass, margin: { height_mv: Math.round(hBer * 1000 - mask.height_mv), width_ui: r3(wBer / UI - mask.width_ui) },
    interface: ifc.name, termination, sections, offset_mv: Math.round(offset * 1000),
    pulse: { t_ps: pt, v: pv, cursor_ps: Math.round(cur * dt * 1e13) / 10, main_mv: Math.round(p[cur] * 1000), isi_mv: Math.round(e.isi * 1000) },
    density: e.density, insertion: { f_ghz: ilF, db: ilDb }, findings, ami: ami.tx || ami.rx ? ami : undefined, notes,
  };
}

function applyFfe(p: Float64Array, c: number[], spu: number): Float64Array {
  if (c.length === 1 && c[0] === 1) return p;
  const main = c.indexOf(c.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0)); const sum = c.reduce((s, x) => s + Math.abs(x), 0) || 1;
  const out = new Float64Array(p.length);
  c.forEach((ci, k) => { const sh = (k - main) * spu; const g = ci / sum; for (let i = 0; i < p.length; i++) { const j = i - sh; if (j >= 0 && j < p.length) out[i] += g * p[j]; } });
  return out;
}

/** The eye a bit pattern opens with a pulse response, FFE taps and a DFE: its height and width at the best phase. */
function eyeOf(p0: Float64Array, ffe: number[], nDfe: number, dfeLim: number, bits: Uint8Array, spu: number, swing: number): { score: number; height: number; width: number; centre: number; cursor: number; ffe: number[]; dfe: number[]; levels: [number, number]; isi: number; density: EyeResult["density"] } {
  const p = applyFfe(p0, ffe, spu);
  let cur = 0; for (let i = 1; i < p.length; i++) if (p[i] > p[cur]) cur = i;
  // the cursor: the middle of the pulse between its half-height points (a flat-topped pulse peaks early; its eye
  // is centred between the crossings, not at the peak)
  { const half = p[cur] / 2; let a = cur, b = cur; while (a > 0 && p[a - 1] >= half) a--; while (b < p.length - 1 && p[b + 1] >= half) b++; const mid = Math.round((a + b) / 2); if (b - a <= 1.5 * spu && p[mid] >= 0.8 * p[cur]) cur = mid; }
  const main = p[cur];
  // the pulse's cursors, spu apart, for every phase: pre-cursors to where it has died away
  // one more than the whole UIs before the cursor: the next bit still shows in the picture's second UI
  // one more than the whole UIs before the cursor: the next bit still shows in the picture's second UI
  const pre = Math.min(5, Math.floor(cur / spu) + 1); let post = 0; for (let k = 1; cur + k * spu < p.length && k < 400; k++) { if (Math.abs(p[cur + k * spu]) > 0.002 * Math.abs(main)) post = k; }
  post = Math.min(post + 1, Math.floor((p.length - cur - spu) / spu));
  const dfe = Array.from({ length: nDfe }, (_, k) => { const v = cur + (k + 1) * spu < p.length ? p[cur + (k + 1) * spu] : 0; return Math.max(-dfeLim * main, Math.min(dfeLim * main, v)); });
  const nb = bits.length; const lo1 = new Float64Array(spu).fill(Infinity), hi0 = new Float64Array(spu).fill(-Infinity);
  // the picture: fine columns over two UI (the traces interpolated between the samples), fine rows
  const ny = 240, nx = 400; const counts = new Uint32Array(nx * ny);
  // the voltage range for the picture
  let vmin = 0, vmax = swing; const vals: number[] = [];
  const sample = (n: number, ph: number): number => {
    // ph in [-spu, spu): the time cur + ph samples after bit n's cursor
    let y = 0; for (let k = -pre; k <= post; k++) { const b = n - k; if (b < 0 || b >= nb || !bits[b]) continue; const i = cur + ph + k * spu; if (i >= 0 && i < p.length) y += p[i]; }
    // the DFE subtracts the earlier decisions over the whole bit (sample and hold)
    const own = ph < -spu / 2 ? n - 1 : ph < spu / 2 ? n : n + 1; for (let k = 0; k < dfe.length; k++) { const b = own - 1 - k; if (b >= 0 && bits[b]) y -= dfe[k]; }
    return y;
  };
  const warm = pre + post + 2;
  for (let n = warm; n < nb - 2; n++) {
    for (let j = 0; j < spu; j++) { const ph = j - spu / 2; const y = sample(n, ph); if (bits[n]) lo1[j] = Math.min(lo1[j], y); else hi0[j] = Math.max(hi0[j], y); }
    if (n % 3 === 0 && vals.length < 40000) for (let j = 0; j < nx; j += 1) vals.push(sample(n, j - spu));
  }
  vmin = Math.min(...vals.slice(0, 20000), 0) - 0.05 * swing; vmax = Math.max(...vals.slice(0, 20000), swing * 0.5) + 0.05 * swing;
  // each bit's trace over two UI, drawn as a line: every row between one sample and the next is hit
  const row = (y: number) => Math.max(0, Math.min(ny - 1, Math.floor((y - vmin) / (vmax - vmin) * ny)));
  const yf = (y: number) => Math.max(0, Math.min(ny - 1e-6, (y - vmin) / (vmax - vmin) * ny));
  const tr = new Float64Array(2 * spu + 1);
  for (let n = warm, q = 0; n < nb - 2 && q < 2500; n++, q++) {
    for (let j = 0; j <= 2 * spu; j++) tr[j] = sample(n, j - spu);
    let prev = -1;
    for (let c = 0; c < nx; c++) {
      // the column's phase in samples, and the value there between its two samples
      const x = ((c + 0.5) / nx) * 2 * spu; const j = Math.min(2 * spu - 1, Math.floor(x)); const f = x - j;
      // a DFE's decision changes at the bit edges (+-spu/2 from the centre): the trace steps there, it is not joined
      const ph = j - spu; const step = dfe.length && (ph === -spu / 2 - 1 || ph === spu / 2 - 1) && f > 0;
      const y = step ? (f < 0.5 ? tr[j] : tr[j + 1]) : tr[j] + (tr[j + 1] - tr[j]) * f;
      const cur2 = yf(y);
      const lo = prev < 0 ? cur2 : Math.min(prev, cur2), hi = prev < 0 ? cur2 : Math.max(prev, cur2);
      for (let iy = Math.floor(lo); iy <= Math.floor(hi); iy++) counts[iy * nx + c]++;
      prev = cur2;
    }
  }
  // a light blur (a scope's persistence): the traces read as lines, not as steps of the grid
  const blurred = new Uint32Array(nx * ny);
  for (let iy = 0; iy < ny; iy++) for (let c = 0; c < nx; c++) {
    let acc = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const y2 = iy + dy, x2 = c + dx; if (y2 < 0 || y2 >= ny || x2 < 0 || x2 >= nx) continue; acc += counts[y2 * nx + x2] * (dx === 0 && dy === 0 ? 4 : dx === 0 || dy === 0 ? 2 : 1); }
    blurred[iy * nx + c] = Math.round(acc / 4);
  }
  counts.set(blurred);
  const open = Array.from({ length: spu }, (_, j) => lo1[j] - hi0[j]);
  let jb = 0; for (let j = 1; j < spu; j++) if (open[j] > open[jb]) jb = j;
  let a = jb, b = jb; if (open[jb] > 0) { while (a > 0 && open[a - 1] > 0) a--; while (b < spu - 1 && open[b + 1] > 0) b++; }
  const width = open[jb] > 0 ? b - a + 1 : 0;
  // the sampling point: the middle of the eye's opening (where a CDR samples), and the height there
  if (width > 0) jb = Math.round((a + b) / 2);
  const height = Math.max(0, open[jb]);
  let isi = 0; for (let k = -pre; k <= post; k++) if (k) { const i = cur + k * spu; if (i >= 0 && i < p.length) isi += Math.abs(p[i]); } for (const d of dfe) isi -= Math.abs(d);
  return { score: height * Math.max(1, width), height, width, centre: jb - spu / 2, cursor: cur, ffe, dfe, levels: [hi0[jb], lo1[jb]], isi: Math.max(0, isi), density: { nx, ny, v0: vmin, v1: vmax, counts: Array.from(counts) } };
}

export function rateInterface(net: string): { name: string; rate: number | null } {
  const u = bare(net).toUpperCase();
  const RATES: [RegExp, string, number][] = [[/PCIE|PERP|PETP|PER[NP]\d|PET[NP]\d/, "pcie", 8], [/USB3|SSTX|SSRX|SS_?TX|SS_?RX/, "usb3", 5], [/^(?!.*(CC\d|SBU|VBUS|_ID$|PWR|_EN|FLT|OC|DET|VCONN|_SEL)).*(USB|_D[PN]$|_DP$|_DM$|(^|[^A-Z])D[+-]$|\dD[+-]$)/, "usb2", 0.48], [/HDMI|TMDS/, "hdmi", 3.4], [/SATA/, "sata", 6],
    [/DDR4|LPDDR4/, /LPDDR4/.test(u) ? "lpddr4" : "ddr4", 2.4], [/DQ\d|DQS|DM\d|DDR/, "ddr3", 1.6], [/ETH|MDI|RGMII|RMII/, "ethernet", 0.25], [/MIPI|CSI|DSI/, "mipi", 1.5], [/LVDS/, "lvds", 1]];
  for (const [re, name, rate] of RATES) if (re.test(u)) return { name, rate };
  return { name: "", rate: null };
}

// ---------------------------------------------------------------- pictures

type Colors = { bg?: string; text?: string; grid?: string; ink?: string; muted?: string; frame?: string };
/** The 1-2-5 step that cuts a span into about n pieces. */
export function niceStep(span: number, n: number): number {
  const raw = span / Math.max(1, n); if (!(raw > 0)) return 1; const p = 10 ** Math.floor(Math.log10(raw));
  for (const k of [1, 2, 2.5, 5, 10]) if (k * p >= raw) return k * p;
  return 10 * p;
}
/** The persistence ramp: rare paths dim blue, the common ones through green and yellow to red. */
export const EYE_RAMP = ["", "#1e3a5f", "#22508a", "#2b6cb0", "#3182ce", "#319795", "#38a169", "#68a33a", "#b7a32a", "#d69e2e", "#dd6b20", "#e2531f", "#e53e3e"];

/**
 * The eye as a scope shows it: the density of every bit's trace over two UI (runs of one shade drawn as one rectangle),
 * time in ps from the bit's centre, the voltage at the receiver's die (round the level its termination holds), the
 * reference level, the mask, the eye's height and width marked, a title naming the net and its ends, and the verdict.
 * pcbnew/analysis/dialog_board_analysis.cpp SI_PLOT_PANEL draws the same picture natively.
 */
export function eyePlotSvg(r: EyeResult, o: { width?: number; colors?: Colors } = {}): string {
  const W = Math.max(480, o.width || 960), k = W / 960, H = Math.round(W * 0.62);
  const col = { bg: "#0b0f14", text: "#cbd5e0", grid: "#2d3748", ink: "#f7fafc", muted: "#8a96a8", frame: "#4a5568", ...(o.colors || {}) };
  const pass = r.pass ? "#68d391" : "#fc8181";
  const ml = Math.round(78 * k), mr = Math.round(28 * k), mt = Math.round(84 * k), mb = Math.round(84 * k);
  const pw = W - ml - mr, ph = H - mt - mb; const fs = (n: number) => (n * k).toFixed(1);
  const font = `font-family="Inter, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif"`;
  const T = (x: number, y: number, s: string, size: number, fill: string, anchor = "start", extra = "") => `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${fs(size)}" fill="${fill}" text-anchor="${anchor}"${extra}>${esc(s)}</text>`;
  const d = r.density; const off = r.differential ? -(r.eye.level_mv[0] + r.eye.level_mv[1]) / 2000 : (r.offset_mv || 0) / 1000; const v0 = d.v0 + off, v1 = d.v1 + off;
  const X = (ui: number) => ml + (ui / 2) * pw, Y = (v: number) => mt + ph - ((v - v0) / (v1 - v0 || 1)) * ph;
  const g: string[] = [`<rect width="${W}" height="${H}" fill="${col.bg}"/>`];
  // the grid under the traces: every quarter UI, and the voltage in 1-2-5 steps
  const quarter: string[] = [];
  for (let q = 0; q <= 8; q++) quarter.push(`<line x1="${X(q / 4).toFixed(1)}" y1="${mt}" x2="${X(q / 4).toFixed(1)}" y2="${mt + ph}" stroke="${col.grid}" stroke-opacity="${q % 2 ? 0.45 : 0.9}"/>`);
  const st = niceStep(v1 - v0, 7); const dec = Math.max(0, Math.min(3, -Math.floor(Math.log10(st) + 1e-9) + (st % (10 ** Math.floor(Math.log10(st))) ? 1 : 0)));
  const ys: number[] = []; for (let v = Math.ceil(v0 / st - 1e-9) * st; v <= v1 + 1e-9; v += st) ys.push(v);
  for (const v of ys) quarter.push(`<line x1="${ml}" y1="${Y(v).toFixed(1)}" x2="${ml + pw}" y2="${Y(v).toFixed(1)}" stroke="${col.grid}" stroke-opacity="0.7"/>`);
  g.push(...quarter);
  // the density
  const max = Math.max(1, ...d.counts); const cw = pw / d.nx, ch = ph / d.ny; const levels = EYE_RAMP.length - 1;
  const shade = (c: number): number => (c ? Math.min(levels, 1 + Math.floor((Math.log(1 + c) / Math.log(1 + max)) * levels)) : 0);
  g.push(`<defs><filter id="eye-soft" x="0" y="0" width="1" height="1"><feGaussianBlur stdDeviation="${(0.45 * Math.min(cw, ch)).toFixed(2)}"/></filter><clipPath id="eye-plot"><rect x="${ml}" y="${mt}" width="${pw}" height="${ph}"/></clipPath></defs><g clip-path="url(#eye-plot)"><g filter="url(#eye-soft)">`);
  for (let iy = 0; iy < d.ny; iy++) {
    let j = 0; while (j < d.nx) { const s = shade(d.counts[iy * d.nx + j]); let q = j + 1; while (q < d.nx && shade(d.counts[iy * d.nx + q]) === s) q++; if (s) g.push(`<rect x="${(ml + j * cw).toFixed(2)}" y="${(mt + ph - (iy + 1) * ch).toFixed(2)}" width="${((q - j) * cw + 0.35).toFixed(2)}" height="${(ch + 0.35).toFixed(2)}" fill="${EYE_RAMP[s]}"/>`); j = q; }
  }
  g.push("</g></g>", `<rect x="${ml}" y="${mt}" width="${pw}" height="${ph}" fill="none" stroke="${col.frame}"/>`);
  // the axes: time from the bit's centre in ps, the voltage in V
  for (let q = 0; q <= 8; q++) { const ps = Math.sign(q / 4 - 1) * Math.round(Math.abs(q / 4 - 1) * r.ui_ps); g.push(T(X(q / 4), mt + ph + 18 * k, `${ps > 0 ? "+" : ""}${ps}`, 11.5, q % 2 ? col.muted : col.text, "middle")); }
  for (const v of ys) g.push(T(ml - 8 * k, Y(v) + 4 * k, v.toFixed(dec), 11.5, col.text, "end"));
  g.push(T(ml + pw / 2, mt + ph + 40 * k, `Time from the bit centre (ps), 1 UI = ${r.ui_ps} ps`, 12.5, col.text, "middle"));
  const yTitle = r.differential ? "Differential voltage at the receiver (V)" : "Voltage at the receiver die (V)";
  g.push(`<text x="${(20 * k).toFixed(1)}" y="${(mt + ph / 2).toFixed(1)}" font-size="${fs(12.5)}" fill="${col.text}" text-anchor="middle" transform="rotate(-90 ${(20 * k).toFixed(1)} ${(mt + ph / 2).toFixed(1)})">${esc(yTitle)}</text>`);
  // the reference level, the mask, the eye's height and width
  const cx = 1 + r.eye.centre_ps / r.ui_ps; const lo = r.eye.level_mv[0] / 1000 + off, hi = r.eye.level_mv[1] / 1000 + off; const mid = (lo + hi) / 2;
  const hw = r.mask.width_ui / 2, hh = r.mask.height_mv / 2000;
  g.push(`<line x1="${ml}" y1="${Y(mid).toFixed(1)}" x2="${ml + pw}" y2="${Y(mid).toFixed(1)}" stroke="${col.ink}" stroke-opacity="0.55" stroke-dasharray="${fs(6)} ${fs(5)}"/>`);
  g.push(T(ml + pw - 8 * k, Y(mid) - 6 * k, `${r.differential ? "0 V" : `Vref ${mid.toFixed(2)} V`}`, 11.5, col.ink, "end"));
  g.push(`<path d="M${X(cx - hw).toFixed(1)} ${Y(mid).toFixed(1)}L${X(cx).toFixed(1)} ${Y(mid + hh).toFixed(1)}L${X(cx + hw).toFixed(1)} ${Y(mid).toFixed(1)}L${X(cx).toFixed(1)} ${Y(mid - hh).toFixed(1)}Z" fill="${pass}" fill-opacity="0.16" stroke="${pass}" stroke-width="${fs(2)}" stroke-linejoin="round"/>`);
  const arrow = (x1: number, y1: number, x2: number, y2: number) => {
    const a = Math.atan2(y2 - y1, x2 - x1), s = 7 * k, w = 0.42; const head = (x: number, y: number, b: number) => `M${(x - s * Math.cos(b - w)).toFixed(1)} ${(y - s * Math.sin(b - w)).toFixed(1)}L${x.toFixed(1)} ${y.toFixed(1)}L${(x - s * Math.cos(b + w)).toFixed(1)} ${(y - s * Math.sin(b + w)).toFixed(1)}`;
    return `<path d="M${x1.toFixed(1)} ${y1.toFixed(1)}L${x2.toFixed(1)} ${y2.toFixed(1)}${head(x2, y2, a)}${head(x1, y1, a + Math.PI)}" fill="none" stroke="${col.ink}" stroke-width="${fs(1.4)}" stroke-linecap="round" stroke-linejoin="round"/>`;
  };
  // a label over the traces gets a backing of the background, so it reads
  const backed = (x: number, y: number, s: string, size: number, fill: string, anchor = "start", extra = "") => {
    const w = s.length * size * 0.5 * k, h = size * 1.25 * k; const x0 = anchor === "middle" ? x - w / 2 : anchor === "end" ? x - w : x;
    return `<rect x="${(x0 - 4 * k).toFixed(1)}" y="${(y - h * 0.8).toFixed(1)}" width="${(w + 8 * k).toFixed(1)}" height="${h.toFixed(1)}" rx="${fs(3)}" fill="${col.bg}" fill-opacity="0.82"/>` + T(x, y, s, size, fill, anchor, extra);
  };
  if (r.eye.height_mv > 0 && r.eye.width_ui > 0) {
    const xa = X(cx); g.push(arrow(xa, Y(hi), xa, Y(lo)));
    const ty = (Y(hi) + Y(mid + hh)) / 2; g.push(backed(xa + 10 * k, ty, `${r.eye.height_mv} mV`, 13, col.ink, "start", ` font-weight="600"`), backed(xa + 10 * k, ty + 16 * k, `${r.eye.height_at_ber_mv} mV at the target BER`, 11, col.text));
    const wb = r.eye.width_at_ber_ui; if (wb > 0) {
      const yw = (Y(mid - hh) + Y(lo)) / 2; g.push(arrow(X(cx - wb / 2), yw, X(cx + wb / 2), yw));
      g.push(backed(X(cx) + 10 * k, yw + 18 * k, `${wb} UI (${Math.round(wb * r.ui_ps)} ps) at the target BER`, 11.5, col.ink), backed(X(cx) + 10 * k, yw + 34 * k, `${r.eye.width_ui} UI open`, 11, col.text));
    }
  }
  // the title: the net, its ends, the rate and how the pins are modelled; the verdict on the right
  g.push(T(ml, 30 * k, `${r.net}${r.partner ? ` / ${r.partner}` : ""}: eye at ${r.receiver}`, 18, col.ink, "start", ` font-weight="600"`));
  const eq = r.equalisation; const eqs = [eq.ffe.length > 1 ? `FFE ${eq.ffe.join(" / ")}` : "", eq.ctle_db ? `CTLE ${eq.ctle_db} dB` : "", eq.dfe.length ? `DFE ${eq.dfe.length} taps` : ""].filter(Boolean).join(", ") || "no equalisation";
  g.push(T(ml, 52 * k, [`${r.driver} to ${r.receiver}${r.route_mm !== undefined ? `, ${r.route_mm} mm` : ""}`, `${r.rate_gbps} Gb/s`, r.interface, r.termination, eqs].filter(Boolean).join("   ·   "), 12, col.text));
  const bw = 178 * k, bh = 46 * k, bx = W - mr - bw, by = 14 * k;
  g.push(`<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="${fs(7)}" fill="${pass}" fill-opacity="0.12" stroke="${pass}" stroke-opacity="0.8"/>`);
  g.push(T(bx + bw / 2, by + 19 * k, r.pass ? "Passes the mask" : "Fails the mask", 13.5, pass, "middle", ` font-weight="600"`));
  const sg = (v: number) => (v >= 0 ? "+" : "") + v; g.push(T(bx + bw / 2, by + 36 * k, `margin ${sg(r.margin.height_mv)} mV, ${sg(r.margin.width_ui)} UI`, 11, col.text, "middle"));
  // the legend: the mask, and the density's colours
  const ly = H - 16 * k; const mx = ml + 7 * k;
  g.push(`<path d="M${(mx - 6 * k).toFixed(1)} ${(ly - 4 * k).toFixed(1)}l${fs(6)} ${fs(-6)}l${fs(6)} ${fs(6)}l${fs(-6)} ${fs(6)}Z" fill="${pass}" fill-opacity="0.16" stroke="${pass}" stroke-width="${fs(1.5)}"/>`);
  const src = r.mask.source.length > 70 ? r.mask.source.slice(0, 68) + "..." : r.mask.source;
  g.push(T(mx + 12 * k, ly, `Mask ${r.mask.height_mv} mV x ${r.mask.width_ui} UI: ${src}`, 11, col.text));
  const sw = 13 * k, rx0 = W - mr - 50 * k - levels * sw; g.push(T(rx0 - 8 * k, ly, "rare", 11, col.muted, "end"));
  for (let i = 1; i <= levels; i++) g.push(`<rect x="${(rx0 + (i - 1) * sw).toFixed(1)}" y="${(ly - 9 * k).toFixed(1)}" width="${(sw + 0.4).toFixed(1)}" height="${fs(10)}" fill="${EYE_RAMP[i]}"/>`);
  g.push(T(rx0 + levels * sw + 8 * k, ly, "common", 11, col.muted));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" ${font}>${g.join("")}</svg>`;
}

export function channelSummary(r: EyeResult): string[] {
  const eq = r.equalisation; const eqs = [eq.ffe.length > 1 ? `FFE ${eq.ffe.join(" / ")}` : "", eq.ctle_db ? `CTLE ${eq.ctle_db} dB` : "", eq.dfe.length ? `DFE ${eq.dfe.length} taps` : ""].filter(Boolean).join(", ");
  return [`${r.driver} to ${r.receiver}${r.differential ? ` (pair with ${r.partner || "its partner"})` : ""} at ${r.rate_gbps} Gb/s (UI ${r.ui_ps} ps): ${r.loss_db_nyquist} dB loss at Nyquist${r.route_mm !== undefined ? `, ${r.route_mm} mm routed` : ""}.`,
    `Eye ${r.eye.height_mv} mV by ${r.eye.width_ui} UI; at the target BER ${r.eye.height_at_ber_mv} mV by ${r.eye.width_at_ber_ui} UI${eqs ? ` with ${eqs}` : " without equalisation"}.`,
    `${r.pass ? "Passes" : "Fails"} the mask (${r.mask.height_mv} mV by ${r.mask.width_ui} UI: ${r.mask.source}).`];
}
