// web/domains/pcb/sim/pdn-ac — AC impedance of a supply's power delivery network as its load sees it (Sigrity
// PowerDC / OptimizePI, Altium's PDN Analyzer AC), against a target impedance, with the decoupling capacitors it
// would take to meet the target.
//
// A lumped model, solved at 40 points a decade from 10 kHz to 1 GHz:
//   the regulator     R_vrm + j w L_vrm (its output impedance; above its loop bandwidth the caps take over)
//   each capacitor    ESR + j w (ESL + L_mount + L_spread) + 1 / (j w C)
//     ESL by package (0201 0.3, 0402 0.45, 0603 0.6, 0805 0.75, 1206 0.9, 1210 1.0 nH; an "ESL" field wins),
//     ESR from the dielectric's usual curve for its value (an "ESR" field wins),
//     L_mount: each pad's run to its nearest via of the net (0.6 nH/mm as a surface trace over its plane; nothing
//     when the pad sits in the net's pour) plus the via from the pad's layer down to the plane, 0.2 h (ln(4 h / d) + 1)
//     nH (h, d in mm), the power and ground sides added, parallel vias divided,
//     L_spread: the plane pair between the capacitor and the load, mu0 h / (2 pi) ln(s^2 / (r_a r_b)) (s the distance,
//     r the via radii, h the dielectric between the net's plane and the ground plane); with no plane pair, the run is
//     a trace at 0.6 nH/mm
//   the plane pair    eps0 er A / h for the overlap of the net's pour and the ground pour on the facing layer, with
//     a small ESR
// all in parallel.  The target is the voltage times the allowed ripple over the transient current (Z = V r / I) unless
// target_ohm names it.  Every frequency where |Z| is over the target up to f_max is a violation; the suggestion adds,
// one at a time, the standard MLCC that removes the most violation (log |Z| / Z_t summed over the band), mounted as
// the board's own capacitors are, until the curve is under the target or 40 parts are added.
import type { BoardModel, Footprint, Pad } from "../fab/model";
import { IrError, voltsOf } from "./ir-drop";
import { bare, between, boardStack, cuOf, isGround, r2, r3 } from "./integrity-base";

export interface PdnOptions {
  net: string;
  /** |Z| allowed, ohm (default V * ripple / transient) */
  target_ohm?: number;
  volts?: number;
  /** ripple allowed, % of V (default 5) */
  ripple_pct?: number;
  /** the load's transient current step, A (default 1) */
  transient_a?: number;
  /** the load: a part U1 (default: the chips on the net that are not its source) */
  load?: string;
  vrm_r?: number; vrm_l_nh?: number;
  f_min?: number; f_max?: number;
  /** add decaps to meet the target (default true) */
  suggest?: boolean;
  /** extra capacitors to try as if placed: [{value: "100n", package: "0402", count}] */
  add?: { value: string | number; package?: string; count?: number }[];
}
export interface PdnCap { ref: string; value_f: number; package: string; esr: number; esl_nh: number; mount_nh: number; spread_nh: number; srf_hz: number; distance_mm: number; at: [number, number] }
export interface PdnSuggestion { value: string; package: string; count: number; why: string }
export interface PdnResult {
  net: string; volts: number; target_ohm: number; f_max: number; load: string[]; plane: { layer: string; ground: string; h_mm: number; er: number; area_mm2: number; c_nf: number } | null;
  caps: PdnCap[]; freqs: number[]; z: number[]; z_after: number[] | null;
  ok: boolean; over: { from_hz: number; to_hz: number; peak_ohm: number; at_hz: number }[]; peaks: { at_hz: number; ohm: number }[];
  suggestions: PdnSuggestion[]; ok_after: boolean | null; notes: string[];
}
export class PdnError extends IrError {}

const MU0 = 4e-7 * Math.PI, EPS0 = 8.854e-12;
type C = [number, number];
const cadd = (a: C, b: C): C => [a[0] + b[0], a[1] + b[1]];
const cinv = (a: C): C => { const d = a[0] * a[0] + a[1] * a[1] || 1e-300; return [a[0] / d, -a[1] / d]; };
const cabs = (a: C) => Math.hypot(a[0], a[1]);

/** "100n", "4.7uF", "10 µF", "1e-6", "0.1u": farads; null when it is not a capacitance. */
export function parseCap(v: string | number): number | null {
  if (typeof v === "number") return v > 0 ? v : null;
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*([pnuµμm]?)\s*(?:F|f)?(\d*)\b/.exec(String(v).replace(/\s+/g, " "));
  if (!m) { const n = Number(v); return isFinite(n) && n > 0 && n < 1 ? n : null; }
  const k: Record<string, number> = { "": 1, p: 1e-12, n: 1e-9, u: 1e-6, "µ": 1e-6, "μ": 1e-6, m: 1e-3 };
  let x = Number(m[1].replace(",", ".")) * (k[m[2]] ?? 1);
  if (m[3] && m[2]) x += Number("0." + m[3]) * (k[m[2]] ?? 1);   // 4u7
  if (!m[2] && x >= 1) return null;   // a bare 10 is not ten farads
  return x > 0 ? x : null;
}
const PKG_ESL: [RegExp, string, number][] = [[/0201|0603Metric/i, "0201", 0.3], [/0402|1005Metric/i, "0402", 0.45], [/0603|1608Metric/i, "0603", 0.6], [/0805|2012Metric/i, "0805", 0.75], [/1206|3216Metric/i, "1206", 0.9], [/1210|3225Metric/i, "1210", 1.0]];
export function packageOf(lib: string): { name: string; esl: number } {
  for (const [re, name, esl] of PKG_ESL) if (re.test(lib)) return { name, esl };
  return { name: /CP_|Elec|Tantal/i.test(lib) ? "electrolytic" : "unknown", esl: /CP_|Elec|Tantal/i.test(lib) ? 3 : 0.8 };
}
/** An X5R / X7R MLCC's usual ESR at its self-resonance for its capacitance. */
export const mlccEsr = (c: number): number => Math.min(0.5, Math.max(0.003, 0.012 * Math.pow(c / 1e-6, -0.45)));
const fieldNum = (f: Footprint, name: string, unit: number): number | null => { for (const [k, v] of f.props) if (k.toLowerCase() === name.toLowerCase()) { const m = /^\s*(\d+(?:[.,]\d+)?)\s*(m|n|p|u)?/i.exec(v); if (m) { const s: Record<string, number> = { m: 1e-3, n: 1e-9, p: 1e-12, u: 1e-6 }; return Number(m[1].replace(",", ".")) * (m[2] ? s[m[2].toLowerCase()] : unit); } } return null; };
/** Inductance of a via barrel h long, d across (Johnson's formula), nH. */
export const viaNh = (h: number, d: number): number => (h > 0 && d > 0 ? 0.2 * h * (Math.log((4 * h) / d) + 1) : 0);
/** Spreading inductance between two ports s apart in a plane pair h apart, H. */
export const spreadH = (h: number, s: number, ra: number, rb: number): number => (MU0 * h) / (2 * Math.PI) * Math.log(Math.max(1.0001, (s * s) / (ra * rb)));

const PASSIVE = /^(R|C|L|FB|D|LED|TP|JP|SW|Y|X)\d/i;
const isChipFp = (f: Footprint) => /^(U|IC|MOD|A)\d/i.test(f.ref);
const REG = /reg|ldo|buck|boost|dc-?dc|tps|lm\d|ams1117|ap2112|xc62|mp\d|rt\d|sy8|tlv7|mic5|ncp|ld1117/i;

/** The capacitors that decouple a net: one pad on it and another on ground. */
function decapsOf(m: BoardModel, net: string): { fp: Footprint; pwr: Pad; gnd: Pad; c: number }[] {
  const out: { fp: Footprint; pwr: Pad; gnd: Pad; c: number }[] = [];
  for (const f of m.footprints) {
    if (!/^C\d/i.test(f.ref) || f.dnp) continue;
    const pwr = f.pads.find((p) => bare(p.net) === bare(net)), gnd = f.pads.find((p) => isGround(p.net));
    if (!pwr || !gnd) continue; const c = parseCap(f.value); if (c) out.push({ fp: f, pwr, gnd, c });
  }
  return out;
}
function fillArea(pts: [number, number][]): number { let a = 0; for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; a += p[0] * q[1] - q[0] * p[1]; } return Math.abs(a) / 2; }

/** The AC impedance of the net's PDN and the decaps that would bring it under the target. */
export function pdnAc(m: BoardModel, o: PdnOptions): PdnResult {
  const net = String(o.net || ""); if (!net) throw new PdnError("Name the supply net (3V3, +1V8 …).");
  const onNet = m.footprints.flatMap((f) => f.pads.filter((p) => bare(p.net) === bare(net)));
  if (!onNet.length) throw new PdnError(`No pad is on ${bare(net)}.`);
  const volts = o.volts ?? voltsOf(net) ?? NaN; const notes: string[] = [];
  if (!(volts > 0) && !(o.target_ohm! > 0)) throw new PdnError(`The voltage of ${bare(net)} is not in its name: give volts or target_ohm.`);
  const ripple = (o.ripple_pct ?? 5) / 100, it = o.transient_a ?? 1;
  const target = o.target_ohm && o.target_ohm > 0 ? o.target_ohm : (volts * ripple) / it;
  const fMin = o.f_min ?? 1e4, fMax = o.f_max ?? 1e8;
  // the stack, the net's plane and the ground plane that faces it
  const s = boardStack(m);
  const area = new Map<string, number>(), gArea = new Map<string, number>();
  for (const f of m.fills) { if (!f.net) continue; const a = fillArea(f.pts as [number, number][]); if (bare(f.net) === bare(net)) area.set(f.layer, (area.get(f.layer) || 0) + a); else if (isGround(f.net)) gArea.set(f.layer, (gArea.get(f.layer) || 0) + a); }
  let plane: PdnResult["plane"] = null;
  for (const [layer, a] of [...area.entries()].sort((p, q) => q[1] - p[1])) {
    const cl = cuOf(s, layer); if (!cl || a < 25) continue;
    let best: { g: string; h: number; er: number } | null = null;
    for (const [g, ga] of gArea) { if (g === layer || ga < 25) continue; const b = between(s, layer, g); if (b.h > 0 && (!best || b.h < best.h)) best = { g, h: b.h, er: b.er }; }
    if (best) { const ov = Math.min(a, gArea.get(best.g)!); plane = { layer, ground: best.g, h_mm: r3(best.h), er: r2(best.er), area_mm2: Math.round(ov), c_nf: r3((EPS0 * best.er * ov * 1e-6) / (best.h * 1e-3) * 1e9) }; break; }
  }
  if (!plane) notes.push(`${bare(net)} has no pour facing a ground pour, so the capacitors reach the load through traces (0.6 nH/mm) and there is no plane capacitance. A plane pair lowers the impedance above about 50 MHz.`);
  // the load
  let loadPads: Pad[];
  if (o.load) { loadPads = onNet.filter((p) => p.fp.ref === o.load); if (!loadPads.length) throw new PdnError(`${o.load} has no pad on ${bare(net)}.`); }
  else { loadPads = onNet.filter((p) => isChipFp(p.fp) && !REG.test(`${p.fp.lib} ${p.fp.value}`)); if (!loadPads.length) loadPads = onNet.filter((p) => !PASSIVE.test(p.fp.ref) && !/^(J|P|CN|USB|BT)\d/i.test(p.fp.ref)); }
  if (!loadPads.length) throw new PdnError(`Nothing on ${bare(net)} looks like its load (a chip). Name it with load, for example "U1".`);
  const lx = loadPads.reduce((a, p) => a + p.x, 0) / loadPads.length, ly = loadPads.reduce((a, p) => a + p.y, 0) / loadPads.length;
  const loadRefs = [...new Set(loadPads.map((p) => p.fp.ref))];
  // mounting: a pad's run to the nearest via of its net, and the via down to the plane
  const viaFor = (p: Pad): { run: number; viaNh: number; n: number; r: number } => {
    const n = p.net; const layer = [...p.layers].find((l) => /\.Cu$/.test(l)) || "F.Cu";
    if (plane && (layer === plane.layer && bare(n) === bare(net) || isGround(n) && layer === plane.ground)) return { run: 0, viaNh: 0, n: 1, r: 0.2 };
    const near = m.vias.filter((v) => bare(v.net) === bare(n)).map((v) => ({ v, d: Math.hypot(v.x - p.x, v.y - p.y) })).filter((q) => q.d < 6).sort((a, b) => a.d - b.d);
    const target = isGround(n) ? (plane ? plane.ground : null) : (plane ? plane.layer : null);
    const depth = (() => { const a = cuOf(s, layer), b = target ? cuOf(s, target) : null; return a && b ? Math.abs(b.z - a.z) : s.total || 1.6; })();
    if (!near.length) return { run: plane ? 3 : 0, viaNh: viaNh(depth, 0.3), n: 1, r: 0.15 };
    const close = near.filter((q) => q.d <= near[0].d + 0.6).slice(0, 4);
    return { run: Math.max(0, near[0].d - Math.min(p.base.w, p.base.h) / 2), viaNh: viaNh(depth, close[0].v.drill || 0.3) / close.length, n: close.length, r: (close[0].v.drill || 0.3) / 2 };
  };
  const mounted = (pwr: Pad, gnd: Pad, x: number, y: number) => {
    const a = viaFor(pwr), b = viaFor(gnd); const mount = 0.6 * (a.run + b.run) + a.viaNh + b.viaNh + 0.15;   // + the pads' own loop
    const d = Math.hypot(x - lx, y - ly);
    const spread = plane ? spreadH(plane.h_mm * 1e-3, Math.max(d, 0.5) * 1e-3, Math.max(a.r, 0.1) * 1e-3, 0.25e-3) * 1e9 : 0.6 * d;
    return { mount, spread, d };
  };
  const caps: PdnCap[] = decapsOf(m, net).map(({ fp, pwr, gnd, c }) => {
    const pk = packageOf(fp.lib); const esl = fieldNum(fp, "ESL", 1e-9) ?? pk.esl * 1e-9; const esr = fieldNum(fp, "ESR", 1) ?? (pk.name === "electrolytic" ? 0.3 : mlccEsr(c));
    const mt = mounted(pwr, gnd, fp.x, fp.y); const L = esl + (mt.mount + mt.spread) * 1e-9;
    return { ref: fp.ref, value_f: c, package: pk.name, esr: r3(esr), esl_nh: r2(esl * 1e9), mount_nh: r2(mt.mount), spread_nh: r2(mt.spread), srf_hz: Math.round(1 / (2 * Math.PI * Math.sqrt(L * c))), distance_mm: r2(mt.d), at: [r2(fp.x), r2(fp.y)] };
  });
  if (!caps.length) notes.push(`${bare(net)} has no capacitor to ground on the board.`);
  // the median mounting of the board's caps: what an added cap is assumed to get, placed beside the load
  const med = (xs: number[], d: number) => { if (!xs.length) return d; const q = xs.slice().sort((a, b) => a - b); return q[Math.floor(q.length / 2)]; };
  const addMount = med(caps.map((c) => c.mount_nh), 1.2), addSpread = plane ? spreadH(plane.h_mm * 1e-3, 3e-3, 0.15e-3, 0.25e-3) * 1e9 : 1.8;
  // the sweep
  const freqs: number[] = []; for (let e = Math.log10(Math.min(fMin, 1e4)); e <= 9 + 1e-9; e += 1 / 40) freqs.push(Math.pow(10, e));
  const vrmR = o.vrm_r ?? 0.005, vrmL = (o.vrm_l_nh ?? 30) * 1e-9;
  type Br = { r: number; l: number; c: number };
  const branches: Br[] = caps.map((c) => ({ r: c.esr, l: (c.esl_nh + c.mount_nh + c.spread_nh) * 1e-9, c: c.value_f }));
  if (plane) branches.push({ r: 0.001, l: 0.01e-9, c: plane.c_nf * 1e-9 });
  const CANDS: { v: string; c: number; pkg: string; esl: number }[] = [["22u", 22e-6, "0805", 0.75], ["10u", 10e-6, "0603", 0.6], ["4.7u", 4.7e-6, "0603", 0.6], ["1u", 1e-6, "0402", 0.45], ["220n", 220e-9, "0402", 0.45], ["100n", 100e-9, "0402", 0.45], ["22n", 22e-9, "0402", 0.45], ["10n", 10e-9, "0201", 0.3], ["1n", 1e-9, "0201", 0.3]].map(([v, c, pkg, esl]) => ({ v: v as string, c: c as number, pkg: pkg as string, esl: esl as number }));
  const candBranch = (c: { c: number; esl: number; pkg: string }): Br => ({ r: mlccEsr(c.c), l: (c.esl + addMount + addSpread) * 1e-9, c: c.c });
  for (const a of o.add || []) { const c = parseCap(a.value); if (!c) throw new PdnError(`add: ${a.value} is not a capacitance.`); const pk = a.package ? packageOf(a.package) : { name: "0402", esl: 0.45 }; for (let i = 0; i < Math.max(1, a.count || 1); i++) branches.push(candBranch({ c, esl: pk.esl, pkg: pk.name })); }
  const zOf = (bs: Br[]): number[] => freqs.map((f) => { const w = 2 * Math.PI * f; let y: C = cinv([vrmR, w * vrmL]); for (const b of bs) y = cadd(y, cinv([b.r, w * b.l - 1 / (w * b.c)])); return cabs(cinv(y)); });
  const band = (i: number) => freqs[i] >= fMin && freqs[i] <= fMax;
  const badness = (z: number[]) => z.reduce((a, v, i) => a + (band(i) && v > target ? Math.log(v / target) : 0), 0);
  const z = zOf(branches);
  const overs = (zz: number[]) => { const out: PdnResult["over"] = []; let cur: PdnResult["over"][number] | null = null;
    zz.forEach((v, i) => { if (band(i) && v > target) { if (!cur) out.push(cur = { from_hz: Math.round(freqs[i]), to_hz: Math.round(freqs[i]), peak_ohm: v, at_hz: Math.round(freqs[i]) }); cur.to_hz = Math.round(freqs[i]); if (v > cur.peak_ohm) { cur.peak_ohm = v; cur.at_hz = Math.round(freqs[i]); } } else cur = null; });
    return out.map((q) => Object.assign(q, { peak_ohm: r3(q.peak_ohm) })); };
  const peaks: PdnResult["peaks"] = []; for (let i = 1; i < z.length - 1; i++) if (z[i] > z[i - 1] && z[i] >= z[i + 1] && freqs[i] <= 1e9) peaks.push({ at_hz: Math.round(freqs[i]), ohm: r3(z[i]) });
  // suggestions: greedy, one part at a time
  const suggestions: PdnSuggestion[] = []; let zAfter: number[] | null = null;
  if (o.suggest !== false && badness(z) > 0) {
    const cur = branches.slice(); const picked = new Map<string, number>(); let bad = badness(z);
    for (let n = 0; n < 40 && bad > 1e-9; n++) {
      let best: { k: typeof CANDS[number]; b: number } | null = null;
      for (const k of CANDS) { const b = badness(zOf([...cur, candBranch(k)])); if (!best || b < best.b - 1e-12) best = { k, b }; }
      if (!best || best.b >= bad - 1e-9) break;
      cur.push(candBranch(best.k)); picked.set(best.k.v, (picked.get(best.k.v) || 0) + 1); bad = best.b;
    }
    zAfter = zOf(cur);
    const range = (c: number) => { const L = (CANDS.find((k) => k.c === c)!.esl + addMount + addSpread) * 1e-9; return Math.round(1 / (2 * Math.PI * Math.sqrt(L * c))); };
    for (const [v, count] of picked) { const k = CANDS.find((q) => q.v === v)!; const f = range(k.c); suggestions.push({ value: `${v}F`, package: k.pkg, count, why: `resonates near ${f >= 1e6 ? r2(f / 1e6) + " MHz" : r2(f / 1e3) + " kHz"} mounted as the board's own capacitors are; place beside ${loadRefs.join(", ")}'s ${bare(net)} pins with a via to the plane at each pad` }); }
    suggestions.sort((a, b) => (parseCap(b.value) || 0) - (parseCap(a.value) || 0));
  }
  const over = overs(z);
  return { net: bare(net), volts: r3(volts), target_ohm: r3(target), f_max: fMax, load: loadRefs, plane, caps, freqs, z: z.map((v) => Number(v.toPrecision(4))), z_after: zAfter ? zAfter.map((v) => Number(v.toPrecision(4))) : null,
    ok: !over.length, over, peaks: peaks.slice(0, 8), suggestions, ok_after: zAfter ? badness(zAfter) < 1e-9 : null, notes };
}

/** |Z| against frequency, log-log, with the target. */
export function pdnPlotSvg(r: PdnResult, o: { width?: number; colors?: { line?: string; after?: string; target?: string; grid?: string; text?: string; bg?: string } } = {}): string {
  const W = o.width || 900, H = Math.round(W * 0.5), ml = 64, mr = 16, mt = 16, mb = 40; const col = { line: "#2b6cb0", after: "#2f855a", target: "#c53030", grid: "#d0d0d0", text: "#333", bg: "#ffffff", ...(o.colors || {}) };
  const zs = [...r.z, ...(r.z_after || []), r.target_ohm]; const lo = Math.floor(Math.log10(Math.max(1e-5, Math.min(...zs)))), hi = Math.ceil(Math.log10(Math.max(...zs)));
  const f0 = Math.log10(r.freqs[0]), f1 = Math.log10(r.freqs[r.freqs.length - 1]);
  const X = (f: number) => ml + ((Math.log10(f) - f0) / (f1 - f0)) * (W - ml - mr), Y = (z: number) => mt + ((hi - Math.log10(Math.max(z, 1e-9))) / (hi - lo || 1)) * (H - mt - mb);
  const g: string[] = [`<rect width="${W}" height="${H}" fill="${col.bg}"/>`];
  const unit = (f: number) => (f >= 1e9 ? `${f / 1e9}G` : f >= 1e6 ? `${f / 1e6}M` : f >= 1e3 ? `${f / 1e3}k` : `${f}`);
  for (let e = Math.ceil(f0); e <= f1; e++) { const x = X(10 ** e); g.push(`<line x1="${x}" y1="${mt}" x2="${x}" y2="${H - mb}" stroke="${col.grid}"/>`, `<text x="${x}" y="${H - mb + 16}" font-size="12" text-anchor="middle" fill="${col.text}">${unit(10 ** e)}Hz</text>`); }
  for (let e = lo; e <= hi; e++) { const y = Y(10 ** e); g.push(`<line x1="${ml}" y1="${y}" x2="${W - mr}" y2="${y}" stroke="${col.grid}"/>`, `<text x="${ml - 6}" y="${y + 4}" font-size="12" text-anchor="end" fill="${col.text}">${10 ** e >= 1 ? 10 ** e : (10 ** e).toPrecision(1)} Ω</text>`); }
  const path = (zz: number[]) => zz.map((v, i) => `${i ? "L" : "M"}${X(r.freqs[i]).toFixed(1)} ${Y(v).toFixed(1)}`).join("");
  g.push(`<line x1="${ml}" y1="${Y(r.target_ohm)}" x2="${X(r.f_max)}" y2="${Y(r.target_ohm)}" stroke="${col.target}" stroke-width="1.5" stroke-dasharray="6 4"/>`, `<text x="${X(r.f_max) - 4}" y="${Y(r.target_ohm) - 6}" font-size="12" text-anchor="end" fill="${col.target}">target ${r.target_ohm} Ω</text>`);
  g.push(`<path d="${path(r.z)}" fill="none" stroke="${col.line}" stroke-width="2"/>`);
  if (r.z_after) g.push(`<path d="${path(r.z_after)}" fill="none" stroke="${col.after}" stroke-width="2" stroke-dasharray="3 3"/>`, `<text x="${ml + 8}" y="${mt + 30}" font-size="12" fill="${col.after}">with the suggested capacitors</text>`);
  g.push(`<text x="${ml + 8}" y="${mt + 14}" font-size="12" fill="${col.line}">|Z| of ${r.net} at ${r.load.join(", ")}</text>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="sans-serif">${g.join("")}</svg>`;
}

/** The answer without the curve's samples. */
export function pdnBrief(r: PdnResult): Record<string, unknown> {
  const f = (hz: number) => (hz >= 1e6 ? `${r2(hz / 1e6)} MHz` : `${r2(hz / 1e3)} kHz`);
  return { net: r.net, volts: r.volts, target_ohm: r.target_ohm, load: r.load, ok: r.ok, plane: r.plane,
    over_target: r.over.map((o) => `${f(o.from_hz)} to ${f(o.to_hz)}, peak ${o.peak_ohm} Ω at ${f(o.at_hz)}`),
    anti_resonances: r.peaks.map((p) => `${p.ohm} Ω at ${f(p.at_hz)}`),
    capacitors: r.caps.map((c) => ({ ref: c.ref, value: c.value_f, package: c.package, esr_ohm: c.esr, esl_nh: c.esl_nh, mount_nh: c.mount_nh, spread_nh: c.spread_nh, resonance: f(c.srf_hz), from_load_mm: c.distance_mm })),
    suggestions: r.suggestions.length ? r.suggestions : undefined, meets_target_with_suggestions: r.ok_after ?? undefined, notes: r.notes.length ? r.notes : undefined };
}
