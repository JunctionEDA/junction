// web/domains/pcb/sim/si-topology — a routed net read out as the circuit a signal-integrity simulator solves: every
// track a transmission line with the impedance and delay its width and layer give on the board's stackup, every via
// barrel a short line between the layers it joins (the part past the last joined layer is the stub), the pads where
// the lines meet, the parts in series along the way (a series termination, an AC-coupling capacitor: the net beyond
// them is followed too) and the parts from the net to ground or a supply (terminations, pull-ups, filter caps).
// The waveform engine (si-wave.ts) and the channel engine (si-channel.ts) both work on this.  It also finds where
// the tracks of other nets run beside the net's own, for the crosstalk.
import { kid, kids, num, str } from "../canvas/sexpr";
import type { BoardModel, Footprint, Pad, Track, Via } from "../fab/model";
import { isSupply, pairName } from "../router/netkind";
import { stackupOf, traceOn, z0 as zTrace, type Stackup, type Trace } from "../router/impedance";
import { parseValue } from "./em-model";
import { voltsOf } from "./ir-drop";
import { bare, between, boardStack, distToTrack, inPolys, isGround, nearestOnTrack, padPolys, r2, r3, trackAt as trackAtPt, trackLength, type Stack } from "./integrity-base";

const C_MM_S = 299792458e3;
const RHO_CU = 1.7241e-8;

export interface TNode { id: number; x: number; y: number; layers: string[]; net: string; pad?: Pad; via?: Via; label: string }
export interface TEdge {
  a: number; b: number;
  kind: "line" | "series";
  /** a line: impedance (Ω), delay (s), DC resistance (Ω), length (mm), and what it is */
  z0: number; td: number; rdc: number; len: number;
  /** a via barrel's piece: which via it belongs to */
  via?: number;
  what: "track" | "via" | "part";
  layer?: string; w?: number; t?: number; eeff: number; er: number; tand: number;
  /** a microstrip or stripline track (for the coupling) and the height to its plane */
  trace?: Trace | null;
  /** a part in series: R / L / C in SI */
  ref?: string; R?: number; L?: number; C?: number;
}
export interface TLoad { node: number; ref: string; R?: number; C?: number; L?: number; /** the rail it goes to, volts (0: ground) */ rail: number; railNet: string }
export interface TPin { node: number; pad: Pad; name: string; ref: string; pintype: string; chip: boolean;
  /** what the part is: a chip, a connector, an ESD / TVS part, a crystal, a switch or a test point */
  role: PinRole }
export type PinRole = "chip" | "connector" | "protect" | "crystal" | "switch" | "test";
const PROTECT = /ESD|TVS|USBLC|PRTR|TPD\d|SRV05|IP42\d\d|RCLAMP|PESD|SP05|ESDA|NUP\d|SMF\d|SMBJ|SMAJ|D3V3|CDSOT/i;
export function roleOf(f: Footprint): PinRole {
  if (/^TP\d/i.test(f.ref)) return "test";
  if (/^SW\d/i.test(f.ref)) return "switch";
  if (/^(X|Y)\d/i.test(f.ref) && !/OSC|TCXO|XO\b|SIT\d|DSC\d/i.test(`${f.value} ${f.lib}`)) return "crystal";
  if (PROTECT.test(`${f.value} ${f.lib}`)) return "protect";
  if (/^(J|P|CN|CON|USB)\d/i.test(f.ref)) return "connector";
  return "chip";
}
export interface Topology {
  nets: string[]; nodes: TNode[]; edges: TEdge[]; loads: TLoad[]; pins: TPin[];
  stack: Stack; stackup: Stackup; notes: string[];
  /** the net carries copper the lines leave out (a pour): said in the notes */
  pours: string[];
}

export class TopologyError extends Error {}

const K = { kid: (n: unknown, k: string) => kid(n as never, k), kids: (n: unknown, k: string) => kids(n as never, k), num: (v: unknown, d: number) => num(v as never, d), str: (v: unknown) => str(v as never) };

const isChip = (f: Footprint): boolean => /^(U|IC|M|MOD|Q|J|P|CN|X|CON|USB|SW|TP)\d/i.test(f.ref) && !isPassive2(f);
const isPassive2 = (f: Footprint): boolean => /^(R|C|L|FB|JP|SJ|NT|RN)\d/i.test(f.ref) && f.pads.filter((p) => p.type !== "np_thru_hole" && p.number !== "").length === 2;
export const padName = (p: Pad): string => `${p.fp.ref}.${p.number}`;
export const pinType = (p: Pad): string => { const k = kid(p.node as never, "pintype"); return k ? String(str(k[1] as never) || "") : ""; };

/** eeff of a track (microstrip: Hammerstad's; stripline: the dielectric's own). */
function eeffOf(tr: Trace | null, w: number): number {
  if (!tr) return 3.4;
  if (tr.kind === "stripline") return tr.er;
  const u = w / Math.max(tr.h, 1e-3); return (tr.er + 1) / 2 + (tr.er - 1) / 2 / Math.sqrt(1 + 12 / u);
}

/** A via barrel's impedance: a coaxial line from the drill out to the antipad in the plane layers. */
export function viaZ(drill: number, size: number, er: number): number {
  const anti = size + 0.3; return Math.max(15, (60 / Math.sqrt(er)) * Math.log(anti / Math.max(0.05, drill)));
}

interface Pt3 { x: number; y: number; layer: string }
class UF { p: number[] = []; add(): number { this.p.push(this.p.length); return this.p.length - 1; } find(i: number): number { while (this.p[i] !== i) { this.p[i] = this.p[this.p[i]]; i = this.p[i]; } return i; } join(a: number, b: number): void { const x = this.find(a), y = this.find(b); if (x !== y) this.p[y] = x; } }

/** The nets reached from `net` through parts in series (a resistor, capacitor, inductor or ferrite with its other
 *  pad on a signal net), at most `hops` parts away. */
/** A part's value, also from a part-number style value (R0402_39R2_1%_0.063W: 39.2 ohm). */
export function partValue(raw: string, kind: "R" | "C" | "L"): number | null {
  const whole = parseValue(raw, kind); if (whole !== null && !/^[RCL]\d{4}/i.test(String(raw).trim())) return whole;
  for (const tok of String(raw || "").split(/[_\s,;/]+/)) {
    if (!tok || /^[RCL]\d{4}$|^\d{4}$|%$|^\d*\.?\d+(W|V|PPM)$/i.test(tok)) continue;     // a package, a tolerance, a rating
    const v = parseValue(tok, kind); if (v !== null && /\d/.test(tok)) return v;
  }
  return null;
}

/** A supply rail by name, also with dashes or dots in it (VTT_DDR4-PS). */
const railName = (n: string): boolean => isSupply(n) || isSupply(n.replace(/[-.]/g, "_")) || /^\/?(.*\/)?P\d+V\d*(_\w+)?$/i.test(n);   // and P1V2, P3V3

export function chainNets(m: BoardModel, net: string, hops = 3): { nets: string[]; series: Footprint[] } {
  // a net that many two-pin parts land on is a rail (a termination or pull-up rail) whatever its name
  const fan = new Map<string, number>();
  for (const f of m.footprints) if (isPassive2(f)) for (const p of f.pads) if (p.net) fan.set(p.net, (fan.get(p.net) || 0) + 1);
  // never across a termination into the other half of a pair (CK_P - 36R - C - 36R - CK_N)
  const partner = partnerNet(m, net);
  const nets = [net]; const series: Footprint[] = []; const seen = new Set(partner ? [net, partner] : [net]);
  for (let h = 0, frontier = [net]; h < hops && frontier.length; h++) {
    const next: string[] = [];
    for (const f of m.footprints) {
      if (!isPassive2(f) || f.dnp || series.includes(f)) continue;
      // a series part is a link, a ferrite, an AC coupling capacitor or a low resistor (a termination, up to
      // 120 ohm): a pull-up or an RC filter's 10 k is not where the signal goes on
      if (/^R/i.test(f.ref) && !/^RN/i.test(f.ref)) { const v = partValue(f.value, "R"); if (v !== null && v > 120) continue; }
      if (/^C/i.test(f.ref)) { const v = partValue(f.value, "C"); if (v !== null && v < 1e-9) continue; }
      const ps = f.pads.filter((p) => p.type !== "np_thru_hole" && p.number !== "");
      const [a, b] = ps; if (!a || !b) continue;
      for (const [x, y] of [[a, b], [b, a]] as [Pad, Pad][]) {
        if (!frontier.includes(x.net) || !y.net || seen.has(y.net) || isGround(y.net) || railName(y.net) || (fan.get(y.net) || 0) > 6 || /^\/?unconnected-/i.test(y.net)) continue;
        series.push(f); seen.add(y.net); nets.push(y.net); next.push(y.net);
      }
    }
    frontier = next;
  }
  return { nets, series };
}

/** The net (and the nets beyond its series parts) as lines, parts and pins. */
export function netTopology(m: BoardModel, net: string, o: { follow?: boolean } = {}): Topology {
  const all = new Set(m.footprints.flatMap((f) => f.pads.map((p) => p.net)).concat(m.tracks.map((t) => t.net || "")));
  if (!all.has(net)) { const alt = Array.from(all).find((n) => bare(n).toLowerCase() === bare(net).toLowerCase()); if (!alt) throw new TopologyError(`There is no net ${net} on the board.`); net = alt; }
  const stack = boardStack(m); const stackup = stackupOf(K, m.doc);
  const { nets, series } = o.follow === false ? { nets: [net], series: [] as Footprint[] } : chainNets(m, net);
  const netSet = new Set(nets);
  const notes: string[] = [];
  const uf = new UF(); const pts: Pt3[] = [];
  const point = (x: number, y: number, layer: string): number => { pts.push({ x, y, layer }); return uf.add(); };
  // pads: one point each (a through-hole pad joins every layer it is on)
  const padPt = new Map<Pad, number>();
  const padsOn: Pad[] = [];
  for (const f of m.footprints) for (const p of f.pads) if (netSet.has(p.net) && p.type !== "np_thru_hole") { padsOn.push(p); padPt.set(p, point(p.x, p.y, "*")); }
  // vias: a point per layer it spans
  const viaPts = new Map<Via, number[]>();
  const viasOn = m.vias.filter((v) => netSet.has(v.net));
  for (const v of viasOn) viaPts.set(v, v.layers.map((l) => point(v.x, v.y, l)));
  // tracks: their two ends
  const tracks = m.tracks.filter((t) => t.net && netSet.has(t.net));
  const ends: [number, number][] = tracks.map((t) => [point(t.x1, t.y1, t.layer), point(t.x2, t.y2, t.layer)]);
  const endXY = (t: Track, k: 0 | 1): [number, number] => (k === 0 ? [t.x1, t.y1] : [t.x2, t.y2]);
  // a track end on a pad (inside its copper on that layer), on a via, or on another track's end
  const polyCache = new Map<string, [number, number][][]>();
  const polysOf = (p: Pad, l: string) => { const k = `${padName(p)}|${p.x}|${p.y}|${l}`; let v = polyCache.get(k); if (!v) { v = padPolys(p, l, m) as [number, number][][]; polyCache.set(k, v); } return v; };
  const attached = new Set<number>();
  tracks.forEach((t, i) => {
    for (const k of [0, 1] as const) {
      const [x, y] = endXY(t, k); const id = ends[i][k];
      for (const p of padsOn) if (p.net === t.net && p.layers.has(t.layer) && (Math.hypot(p.x - x, p.y - y) < 0.01 || inPolys(polysOf(p, t.layer), x, y))) { uf.join(padPt.get(p)!, id); attached.add(id); }
      for (const v of viasOn) if (v.net === t.net) { const li = v.layers.indexOf(t.layer); if (li >= 0 && Math.hypot(v.x - x, v.y - y) <= v.size / 2 + 1e-3) { uf.join(viaPts.get(v)![li], id); attached.add(id); } }
    }
  });
  // track ends that meet (on one layer)
  const grid = new Map<string, number[]>(); const cell = (x: number, y: number) => `${Math.round(x / 0.05)}|${Math.round(y / 0.05)}`;
  tracks.forEach((t, i) => { for (const k of [0, 1] as const) { const [x, y] = endXY(t, k); const c = cell(x, y); const l = grid.get(c); if (l) l.push(ends[i][k]); else grid.set(c, [ends[i][k]]); } });
  tracks.forEach((t, i) => {
    for (const k of [0, 1] as const) {
      const id = ends[i][k]; const [x, y] = endXY(t, k); const cx = Math.round(x / 0.05), cy = Math.round(y / 0.05);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const o2 of grid.get(`${cx + dx}|${cy + dy}`) || []) {
        if (o2 === id) continue; const q = pts[o2]; if (q.layer === t.layer && Math.hypot(q.x - x, q.y - y) < Math.min(t.w / 2, 0.02) + 1e-3) { uf.join(id, o2); attached.add(id); attached.add(o2); }
      }
    }
  });
  // a track end landing on the middle of another track (a T), a via sitting on a track's middle, or a track running on
  // through a pad of its net: that track is cut there and joined to it.  A track end is cut into the track it lands on
  // even when it also meets other tracks there (two tracks leaving one point of a third), and arcs are cut too.
  const cuts = new Map<number, { u: number; pt: number }[]>();
  const cutAt = (j: number, u: number, join: number) => {
    const o2 = tracks[j]; const q = nearPt(o2, u); const pt = point(q.x, q.y, o2.layer); uf.join(pt, join);
    const l = cuts.get(j); if (l) l.push({ u, pt }); else cuts.set(j, [{ u, pt }]);
  };
  const nearPt = (t: Track, u: number) => trackAtPt(t, u);
  const inside = (t: Track, u: number) => { const L = trackLength(t); return u * L > 1e-3 && (1 - u) * L > 1e-3; };
  tracks.forEach((t, i) => {
    for (const k of [0, 1] as const) {
      const id = ends[i][k]; const [x, y] = endXY(t, k);
      tracks.forEach((o2, j) => {
        if (j === i || o2.layer !== t.layer || o2.net !== t.net) return;
        const n = nearestOnTrack(o2, x, y); if (n.d > o2.w / 2 + 1e-3 || !inside(o2, n.u)) return;
        cutAt(j, n.u, id);
      });
    }
  });
  tracks.forEach((t, j) => {
    for (const v of viasOn) {
      if (v.net !== t.net) continue; const li = v.layers.indexOf(t.layer); if (li < 0) continue;
      const n = nearestOnTrack(t, v.x, v.y); if (n.d > v.size / 2 + 1e-3 || !inside(t, n.u)) continue;
      cutAt(j, n.u, viaPts.get(v)![li]);
    }
    for (const p of padsOn) {
      if (p.net !== t.net || !p.layers.has(t.layer)) continue;
      const n = nearestOnTrack(t, p.x, p.y); if (!inside(t, n.u)) continue;
      if (n.d > 0.01 && !inPolys(polysOf(p, t.layer), n.x, n.y)) continue;
      cutAt(j, n.u, padPt.get(p)!);
    }
  });
  // cuts at one place along a track are one point
  for (const [j, l] of cuts) { const L = trackLength(tracks[j]); l.sort((p, q) => p.u - q.u); for (let a = 1; a < l.length; a++) if ((l[a].u - l[a - 1].u) * L < 1e-3) uf.join(l[a].pt, l[a - 1].pt); }
  // the nodes: one per joined set of points
  const nodeOf = new Map<number, number>(); const nodes: TNode[] = [];
  const nodeAt = (pt: number): number => {
    const r = uf.find(pt); let n = nodeOf.get(r);
    if (n === undefined) { const p = pts[r]; n = nodes.length; nodes.push({ id: n, x: p.x, y: p.y, layers: [], net: "", label: "" }); nodeOf.set(r, n); }
    const nd = nodes[n]; const p = pts[pt]; if (p.layer !== "*" && !nd.layers.includes(p.layer)) nd.layers.push(p.layer);
    return n;
  };
  for (const [p, pt] of padPt) { const n = nodeAt(pt); const nd = nodes[n]; nd.pad = nd.pad || p; nd.x = p.x; nd.y = p.y; nd.net = p.net; nd.label = padName(p); }
  for (const [v, list] of viaPts) list.forEach((pt, i) => { const n = nodeAt(pt); const nd = nodes[n]; if (!nd.pad) { nd.via = v; nd.x = v.x; nd.y = v.y; nd.label = `via (${r2(v.x)}, ${r2(v.y)}) ${v.layers[i]}`; } nd.net = nd.net || v.net; });
  const edges: TEdge[] = [];
  const lineOf = (t: Track, len: number): Omit<TEdge, "a" | "b"> => {
    const tr = traceOn(stackup, t.layer); const z = tr ? zTrace(tr, t.w) : 50; const ee = eeffOf(tr, t.w);
    const cu = stack.cu.find((c) => c.name === t.layer); const th = cu ? cu.t : 0.035;
    const tand = stack.diel.length ? stack.diel.reduce((s, d) => s + d.tand * d.t, 0) / Math.max(1e-9, stack.diel.reduce((s, d) => s + d.t, 0)) : 0.02;
    return { kind: "line", what: "track", z0: z, td: (len * Math.sqrt(ee)) / C_MM_S, rdc: (RHO_CU * (len / 1000)) / ((t.w / 1000) * (th / 1000)), len, layer: t.layer, w: t.w, t: th, eeff: ee, er: tr ? tr.er : 4.4, tand, trace: tr };
  };
  tracks.forEach((t, i) => {
    const L = trackLength(t);
    const cs = (cuts.get(i) || []).sort((p, q) => p.u - q.u);
    let prev = ends[i][0], u0 = 0;
    for (const c of cs.concat([{ u: 1, pt: ends[i][1] }])) {
      const a = nodeAt(prev), b = nodeAt(c.pt); const len = (c.u - u0) * L;
      if (a !== b && len > 1e-6) edges.push(Object.assign({ a, b }, lineOf(t, len)));
      prev = c.pt; u0 = c.u;
    }
  });
  for (const nd of nodes) if (!nd.label) { nd.label = `(${r2(nd.x)}, ${r2(nd.y)}) ${nd.layers.join("/")}`; }
  for (const nd of nodes) if (!nd.net) { const t = tracks.find((tt) => Math.hypot(tt.x1 - nd.x, tt.y1 - nd.y) < 0.05 || Math.hypot(tt.x2 - nd.x, tt.y2 - nd.y) < 0.05); nd.net = t && t.net ? t.net : net; }
  // via barrels: a line between each pair of layers it spans
  let viaNo = 0;
  for (const [v, list] of viaPts) {
    viaNo++;
    for (let i = 0; i + 1 < list.length; i++) {
      const a = nodeAt(list[i]), b = nodeAt(list[i + 1]); if (a === b) continue;
      const d = between(stack, v.layers[i], v.layers[i + 1]); const cu = stack.cu.find((c) => c.name === v.layers[i + 1]); const len = d.h + (cu ? cu.t : 0.035);
      const z = viaZ(v.drill, v.size, d.er);
      edges.push({ a, b, kind: "line", what: "via", z0: z, td: (len * Math.sqrt(d.er)) / C_MM_S, rdc: (RHO_CU * len / 1000) / (Math.PI * (v.drill / 1000) * 25e-6), len, eeff: d.er, er: d.er, tand: 0.02, layer: `${v.layers[i]}-${v.layers[i + 1]}`, via: viaNo });
    }
  }
  // parts in series, and from the net to ground or a supply
  const loads: TLoad[] = [];
  for (const f of m.footprints) {
    if (!isPassive2(f) || f.dnp) continue;
    const ps = f.pads.filter((p) => p.type !== "np_thru_hole" && p.number !== ""); const [a, b] = ps; if (!a || !b) continue;
    const kind = /^C/i.test(f.ref) ? "C" : /^(L|FB)/i.test(f.ref) ? "L" : "R";
    let val = /^(JP|SJ|NT)/i.test(f.ref) ? 0 : partValue(f.value, kind === "C" ? "C" : kind === "L" ? "L" : "R");
    if (/^FB/i.test(f.ref)) val = null;
    // a resistor to a rail whose value cannot be read is left out (a short to the rail would hold the net there)
    if (kind === "R" && val === null && !series.includes(f)) { if (netSet.has(a.net) || netSet.has(b.net)) { if (!notes.includes(`${f.ref}'s value "${f.value}" could not be read, so it is left out.`)) notes.push(`${f.ref}'s value "${f.value}" could not be read, so it is left out.`); } continue; }
    const vals = kind === "C" ? { C: val ?? 100e-9 } : kind === "L" ? (val === null ? { R: 0.1, L: 50e-9 } : { L: val }) : { R: val ?? 0 };
    if (series.includes(f)) {
      const na = padPt.get(a), nb = padPt.get(b); if (na === undefined || nb === undefined) continue;
      edges.push(Object.assign({ a: nodeAt(na), b: nodeAt(nb), kind: "series" as const, what: "part" as const, ref: f.ref, z0: 0, td: 0, rdc: 0, len: 0, eeff: 1, er: 1, tand: 0 }, vals));
      continue;
    }
    for (const [x, y] of [[a, b], [b, a]] as [Pad, Pad][]) {
      if (!netSet.has(x.net) || netSet.has(y.net) || !y.net) continue;
      const pt = padPt.get(x); if (pt === undefined) continue;
      const rail = isGround(y.net) ? 0 : railName(y.net) ? (voltsOf(y.net) ?? (/VTT/i.test(y.net) ? (/DDR4|LPDDR4|POD/i.test(y.net + " " + net) ? 0.6 : 0.75) : 0)) : null;   // a DDR termination rail: half of VDDQ
      if (rail === null) continue;
      loads.push(Object.assign({ node: nodeAt(pt), ref: f.ref, rail, railNet: bare(y.net) }, vals));
    }
  }
  const pins: TPin[] = [];
  for (const [p, pt] of padPt) if (isChip(p.fp)) { const role = roleOf(p.fp); pins.push({ node: nodeAt(pt), pad: p, name: padName(p), ref: p.fp.ref, pintype: pinType(p), chip: /^(U|IC|M|MOD|Q)\d/i.test(p.fp.ref) && role === "chip", role }); }
  const pours = Array.from(new Set(m.fills.filter((f) => f.net && netSet.has(f.net)).map((f) => f.layer)));
  if (pours.length) notes.push(`The net also has poured copper on ${pours.join(", ")}; it is left out of the lines.`);
  if (stack.assumed) notes.push("The board has no physical stackup: the usual build for its layer count is assumed.");
  if (nets.length > 1) notes.push(`Followed through ${series.map((f) => `${f.ref} ${f.value}`).join(", ")} to ${nets.slice(1).map(bare).join(", ")}.`);
  const topo: Topology = { nets, nodes, edges, loads, pins, stack, stackup, notes, pours };
  simplify(topo);
  return topo;
}

/** Track segments that run on with the same impedance through a bend are one line: fewer, longer lines, the same
 *  delay and impedance. */
function simplify(t: Topology): void {
  for (let pass = 0; pass < 4; pass++) {
    const deg = new Map<number, number[]>();
    t.edges.forEach((e, i) => { for (const n of [e.a, e.b]) { const l = deg.get(n); if (l) l.push(i); else deg.set(n, [i]); } });
    const busy = new Set<number>([...t.pins.map((p) => p.node), ...t.loads.map((l) => l.node)]);
    const gone = new Set<number>(); let merged = 0;
    for (const [n, list] of deg) {
      if (list.length !== 2 || busy.has(n) || t.nodes[n].pad || t.nodes[n].via) continue;
      const [i, j] = list; if (gone.has(i) || gone.has(j)) continue;
      const p = t.edges[i], q = t.edges[j];
      if (p.kind !== "line" || q.kind !== "line" || p.what !== "track" || q.what !== "track" || p.layer !== q.layer || Math.abs(p.z0 - q.z0) > 0.01 * p.z0) continue;
      const a = p.a === n ? p.b : p.a, b = q.a === n ? q.b : q.a; if (a === b) continue;
      t.edges[i] = Object.assign({}, p, { a, b, td: p.td + q.td, rdc: p.rdc + q.rdc, len: p.len + q.len });
      gone.add(j); merged++;
    }
    if (!merged) break;
    t.edges = t.edges.filter((_, i) => !gone.has(i));
  }
}

/** Which pins drive and which receive, from the arguments or else from the pads' pin types and the parts. */
export function pickEnds(t: Topology, driver?: string, receivers?: string[]): { driver: TPin; receivers: TPin[] } {
  const byName = (s: string): TPin | undefined => t.pins.find((p) => p.name.toLowerCase() === s.toLowerCase()) || t.pins.find((p) => p.ref.toLowerCase() === s.toLowerCase());
  let d: TPin | undefined;
  if (driver) { d = byName(driver); if (!d) throw new TopologyError(`${driver} is not a pin of ${t.nets.map(bare).join(" / ")} (its pins: ${t.pins.map((p) => p.name).slice(0, 12).join(", ")}).`); }
  if (!d) {
    // a chip before a connector (the board's own part drives the cable), an output before a pin that can drive,
    // and the net asked for before the nets past its series parts
    const rank = (p: TPin): number => (p.chip ? 0 : p.role === "connector" ? 10 : 20) + (/^output$|^tri_state$/.test(p.pintype) ? 0 : /bidirectional/.test(p.pintype) ? 1 : !/input|passive/.test(p.pintype) ? 2 : 3) + (p.pad.net === t.nets[0] ? 0 : 0.5);
    d = t.pins.slice().sort((p, q) => rank(p) - rank(q) || p.name.localeCompare(q.name))[0];
  }
  if (!d) throw new TopologyError(`${bare(t.nets[0])} has no chip or connector pin to drive it from.`);
  let rx: TPin[];
  if (receivers && receivers.length) rx = receivers.map((s) => { const p = byName(s); if (!p) throw new TopologyError(`${s} is not a pin of ${t.nets.map(bare).join(" / ")}.`); return p; });
  // by default the receivers are the chips and connectors: an ESD part, a crystal, a switch or a test point is a
  // load on the net (its pad and stub are in the lines) but nothing reads the signal there
  else { rx = t.pins.filter((p) => p !== d && (p.role === "chip" || p.role === "connector")); if (!rx.length) rx = t.pins.filter((p) => p !== d); }
  if (!rx.length) throw new TopologyError(`${bare(t.nets[0])} has only one pin (${d.name}): nothing receives it.`);
  return { driver: d, receivers: rx };
}

/** The nodes reached from `from` over the lines and parts: a net routed in pieces is said so. */
export function reached(t: Topology, from: number): Set<number> {
  const adj = new Map<number, number[]>(); for (const e of t.edges) { (adj.get(e.a) || adj.set(e.a, []).get(e.a)!).push(e.b); (adj.get(e.b) || adj.set(e.b, []).get(e.b)!).push(e.a); }
  const seen = new Set([from]); const q = [from];
  while (q.length) { const n = q.pop()!; for (const m of adj.get(n) || []) if (!seen.has(m)) { seen.add(m); q.push(m); } }
  return seen;
}

/** The path of edges from one node to another (breadth first), with the edges' directions. */
export function pathBetween(t: Topology, from: number, to: number): { edge: number; fwd: boolean }[] | null {
  const adj = new Map<number, { e: number; n: number }[]>();
  t.edges.forEach((e, i) => { (adj.get(e.a) || adj.set(e.a, []).get(e.a)!).push({ e: i, n: e.b }); (adj.get(e.b) || adj.set(e.b, []).get(e.b)!).push({ e: i, n: e.a }); });
  const prev = new Map<number, { e: number; n: number }>(); const q = [from]; const seen = new Set([from]);
  while (q.length) { const n = q.shift()!; if (n === to) break; for (const x of adj.get(n) || []) if (!seen.has(x.n)) { seen.add(x.n); prev.set(x.n, { e: x.e, n }); q.push(x.n); } }
  if (!seen.has(to)) return null;
  const out: { edge: number; fwd: boolean }[] = []; let c = to;
  while (c !== from) { const p = prev.get(c)!; out.unshift({ edge: p.e, fwd: t.edges[p.e].a === p.n }); c = p.n; }
  return out;
}

/** The delay of a path (s) and its length (mm). */
export function pathDelay(t: Topology, path: { edge: number }[]): { td: number; len: number; vias: number } {
  // a via is counted once, however many layer pairs of its barrel the path goes through
  let td = 0, len = 0; const vias = new Set<number>();
  for (const p of path) { const e = t.edges[p.edge]; td += e.td; len += e.what === "track" ? e.len : 0; if (e.what === "via") vias.add(e.via ?? -p.edge - 1); }
  return { td, len, vias: vias.size };
}

// ---------------------------------------------------------------- the tracks of other nets beside the net's own

export interface CoupledRun {
  aggressor: string; layer: string; len: number; gap: number; w: number; wa: number;
  /** where along the victim the run starts and ends, and the aggressor's point nearest the start */
  at: [number, number]; to: [number, number];
  trace: Trace | null;
}

/** Track pairs on one layer, parallel within 15 degrees, overlapping by `minLen` mm or more, closer than `maxGap`
 *  edge to edge (default: four dielectric heights, at least 0.5 mm), merged per aggressor net and layer. */
export function coupledRuns(m: BoardModel, victimNets: string[], o: { maxGap?: number; minLen?: number; only?: string[] } = {}): CoupledRun[] {
  const stackup = stackupOf(K, m.doc); const vs = new Set(victimNets); const minLen = o.minLen ?? 0.5;
  const mine = m.tracks.filter((t) => t.net && vs.has(t.net) && !t.arc);
  const others = m.tracks.filter((t) => t.net && !vs.has(t.net) && !t.arc && !isGround(t.net) && !isSupply(t.net) && !(o.only && !o.only.some((n) => bare(n).toLowerCase() === bare(t.net!).toLowerCase())));
  const byLayer = new Map<string, Track[]>(); for (const t of others) (byLayer.get(t.layer) || byLayer.set(t.layer, []).get(t.layer)!).push(t);
  const runs: CoupledRun[] = [];
  for (const v of mine) {
    const tr = traceOn(stackup, v.layer); const maxGap = o.maxGap ?? Math.max(0.5, 4 * (tr ? tr.h : 0.2));
    const dx = v.x2 - v.x1, dy = v.y2 - v.y1, L = Math.hypot(dx, dy); if (L < minLen) continue; const ux = dx / L, uy = dy / L;
    for (const a of byLayer.get(v.layer) || []) {
      const ax = a.x2 - a.x1, ay = a.y2 - a.y1, La = Math.hypot(ax, ay); if (La < 1e-6) continue;
      if (Math.abs(ux * ay - uy * ax) / La > Math.sin(Math.PI / 12)) continue;
      const s1 = (a.x1 - v.x1) * ux + (a.y1 - v.y1) * uy, s2 = (a.x2 - v.x1) * ux + (a.y2 - v.y1) * uy;
      const lo = Math.max(0, Math.min(s1, s2)), hi = Math.min(L, Math.max(s1, s2)); if (hi - lo < minLen) continue;
      const mid = (lo + hi) / 2; const px = v.x1 + ux * mid, py = v.y1 + uy * mid;
      const d = distToTrack(a, px, py) - (a.w + v.w) / 2; if (d > maxGap || d < 0) continue;
      runs.push({ aggressor: a.net!, layer: v.layer, len: hi - lo, gap: d, w: v.w, wa: a.w, at: [v.x1 + ux * lo, v.y1 + uy * lo], to: [v.x1 + ux * hi, v.y1 + uy * hi], trace: tr });
    }
  }
  // per aggressor and layer: lengths add, the nearest gap and its widths stand for the run
  const merged = new Map<string, CoupledRun>();
  for (const r of runs) {
    const k = `${r.aggressor}|${r.layer}|${Math.round(r.gap * 20)}`; const c = merged.get(k);
    if (!c) merged.set(k, Object.assign({}, r)); else { c.len += r.len; if (r.gap < c.gap) c.gap = r.gap; }
  }
  return Array.from(merged.values()).map((r) => Object.assign(r, { len: r3(r.len), gap: r3(r.gap) })).sort((p, q) => q.len / (1 + q.gap) - p.len / (1 + p.gap));
}

/** The pair partner of a net (USB_DP / USB_DN, CK_P / CK_N, D0+ / D0-), when the board has it. */
export function partnerNet(m: BoardModel, net: string): string | null {
  const p = pairName(net); if (!p) return null;
  const names = new Set(m.tracks.map((t) => t.net || "").concat(m.footprints.flatMap((f) => f.pads.map((x) => x.net))));
  for (const n of names) { if (n === net) continue; const q = pairName(n); if (q && q.base === p.base && q.pol !== p.pol) return n; }
  return null;
}

/** One stretch of a net as a signal sees it: a run of track of one layer and width, a via (all of its barrel the
 *  signal passes) or a part in series, with where it starts and ends, so an impedance step can be found on the board. */
export interface NetSection {
  /** "track", "via", "stub" (a via barrel past its last joined layer is in the via; a track leading nowhere is a stub) or "part" */
  what: string;
  /** which way the signal goes through it: the receiver it leads to, or "branch" for a side branch / stub */
  route: string;
  layer?: string; len_mm: number; width_mm?: number; z0: number; td_ps: number;
  from: [number, number]; to: [number, number];
  /** the change of impedance from the section before it on the way, % (more than 10 % reflects) */
  step_pct?: number;
  ref?: string;
}

/**
 * The net's sections in the order the signal meets them: from the driver to each receiver (the first receiver's
 * path, then what the others add), then the side branches.  Neighbouring pieces of track on one layer with one width
 * are one section; the pieces of one via's barrel are one section.
 */
export function netSections(t: Topology, from: number, receivers: { node: number; name: string }[]): NetSection[] {
  const out: NetSection[] = []; const used = new Set<number>();
  const deg = new Map<number, number>(); for (const e of t.edges) { deg.set(e.a, (deg.get(e.a) || 0) + 1); deg.set(e.b, (deg.get(e.b) || 0) + 1); }
  const xy = (n: number): [number, number] => [r3(t.nodes[n].x), r3(t.nodes[n].y)];
  const same = (s: NetSection, e: TEdge): boolean => (e.what === "track" && s.what === "track" && s.layer === e.layer && Math.abs((s.width_mm ?? -1) - (e.w ?? -2)) < 1e-6 && Math.abs(s.z0 - e.z0) < 0.05)
    || (e.what === "via" && s.what === "via" && (s as NetSection & { _via?: number })._via === e.via);
  const add = (list: NetSection[], e: TEdge, a: number, b: number, route: string, joinable: boolean): void => {
    const last = list[list.length - 1];
    // a via piece's layers in the order the signal passes them
    const layer = e.what === "via" && e.layer && a !== e.a ? e.layer.split("-").reverse().join("-") : e.layer;
    if (joinable && last && same(last, e)) {
      const l = last as NetSection & { _z?: number; _len?: number; _td?: number };
      l._len! += e.len; l._td! += e.td; l._z! += e.z0 * Math.max(e.len, 1e-6);
      l.to = xy(b); if (e.what === "via" && layer) l.layer = `${l.layer!.split("-")[0]}-${layer.split("-").pop()}`;
      return;
    }
    const s: NetSection & { _z?: number; _len?: number; _td?: number; _via?: number } = { what: e.kind === "series" ? "part" : e.what, route, layer, len_mm: 0, z0: 0, td_ps: 0, from: xy(a), to: xy(b) };
    if (e.what === "track" && e.w !== undefined) s.width_mm = r3(e.w);
    if (e.kind === "series") s.ref = e.ref;
    s._z = e.z0 * Math.max(e.len, 1e-6); s._len = e.len; s._td = e.td; s._via = e.what === "via" ? e.via : undefined;
    list.push(s);
  };
  const finish = (list: NetSection[]): void => {
    let prev: number | undefined;
    for (const s0 of list) {
      const s = s0 as NetSection & { _z?: number; _len?: number; _td?: number; _via?: number };
      s.len_mm = r2(s._len!); s.td_ps = Math.round(s._td! * 1e13) / 10; s.z0 = s.what === "part" ? 0 : Math.round(s._z! / Math.max(s._len!, 1e-6) * 10) / 10;
      if (s.what !== "part" && prev !== undefined && prev > 0) { const p = Math.round((s.z0 - prev) / prev * 100); if (p) s.step_pct = p; }
      if (s.what !== "part") prev = s.z0;
      delete s._z; delete s._len; delete s._td; delete s._via;
      if (s.width_mm === undefined) delete s.width_mm; if (s.ref === undefined) delete s.ref; if (s.layer === undefined) delete s.layer;
      out.push(s);
    }
  };
  // the ways to the receivers
  for (const r of receivers) {
    const path = pathBetween(t, from, r.node); if (!path) continue;
    const list: NetSection[] = []; let joinable = false;
    for (const p of path) {
      const e = t.edges[p.edge]; const a = p.fwd ? e.a : e.b, b = p.fwd ? e.b : e.a;
      if (used.has(p.edge)) { joinable = false; continue; }
      used.add(p.edge); add(list, e, a, b, r.name, joinable && (deg.get(a) === 2 || e.what === "via")); joinable = true;
    }
    finish(list);
  }
  // the side branches: walked out from where they leave the way, a stretch joined while it does not fork
  const adj = new Map<number, number[]>(); t.edges.forEach((e, i) => { (adj.get(e.a) || adj.set(e.a, []).get(e.a)!).push(i); (adj.get(e.b) || adj.set(e.b, []).get(e.b)!).push(i); });
  const onWay = new Set<number>(); for (const i of used) { onWay.add(t.edges[i].a); onWay.add(t.edges[i].b); } if (!used.size) onWay.add(from);
  const stack: number[] = Array.from(onWay); const seen = new Set(onWay);
  while (stack.length) {
    const n = stack.shift()!;
    for (const i of adj.get(n) || []) {
      if (used.has(i)) continue; const list: NetSection[] = []; let a = n, ei = i, joinable = false, tipNode = n;
      for (;;) {
        used.add(ei); const e = t.edges[ei]; const b = e.a === a ? e.b : e.a; add(list, e, a, b, "branch", joinable); tipNode = b;
        if (seen.has(b)) break; seen.add(b);
        const next = (adj.get(b) || []).filter((j) => !used.has(j));
        if (deg.get(b) !== 2 || next.length !== 1) { stack.push(b); break; }
        a = b; ei = next[0]; joinable = true;
      }
      // a track that leads to nothing (no pin, no part) is a stub
      const tip = list[list.length - 1];
      if (tip && tip.what === "track" && deg.get(tipNode) === 1 && !t.pins.some((p) => p.node === tipNode) && !t.loads.some((l) => l.node === tipNode)) tip.what = "stub";
      finish(list);
    }
  }
  return out;
}
