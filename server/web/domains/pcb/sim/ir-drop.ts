// web/domains/pcb/sim/ir-drop — DC power integrity of one supply net: how far its voltage sags from the source to
// every load, and how densely the current crowds in its copper.
//
// The net's copper is a resistor network.  Every copper layer is cut into square cells (`cell` mm; chosen so the
// problem stays near 150 000 unknowns); a cell's share of copper (pours, pads, wide tracks and via rings, sampled 3 x 3
// inside it) sets the conductance to its neighbours, sigma * t * min(cover), so a strip of n cells across conducts
// exactly sigma * t * n whatever its length (R = rho L / (W t)).  A track narrower than four cells would be drawn
// badly by cells, so it is a resistor of its own, rho L / (w t), between the copper it joins, and only where it is
// not already over the net's pour.  A via or plated hole joins the layers it passes through with its barrel,
// rho l / (pi (d + tp) tp) for plating tp between adjacent copper layers.  Copper's resistivity is 1.724e-8 ohm m at
// 20 C (IACS) with +0.393 % per kelvin.
//
// The source pins (the regulator's output, or the connector's pin for an input rail) hold the net's voltage; each
// load pin draws its share of the current.  The network is solved for the drop below the source with preconditioned
// conjugate gradients (symmetric Gauss-Seidel), to 1e-9 of the injected current.  The answer: the voltage at each
// load and its drop, the current density in the copper (A/mm2, and A per mm of width), each narrow track's and each
// via's current against what IPC-2221 lets it carry for the allowed temperature rise, the power lost, and a map.
import type { FabContext } from "../fab";
import { boardHeader } from "../canvas/board-setup";
import { kid, str } from "../canvas/sexpr";
import { boardModel, type BoardModel, type Footprint, type Node, type Pad, type Track } from "../fab/model";
import { stadium } from "../fab/poly";
import { circlePoints, type Pt } from "../fab/prims";
import { isSupply } from "../router/netkind";
import { bare, boardStack, cuOf, inPolys, isGround, nearestOnTrack, padPolys, r2, r3, trackAt, trackLength } from "./integrity-base";

export interface IrOptions {
  /** the supply net (3V3, +5V, VBUS …) */
  net: string;
  /** the pads that set its voltage, "U2.5" or a whole part "U2" (default: a regulator's output, else the connector) */
  source?: string | string[];
  /** the net's voltage (default: from its name, 3V3 = 3.3) */
  volts?: number;
  /** what each load draws, A: a part ("U1": 0.25, shared by its pins on the net) or one pin ("U1.12": 0.05) */
  loads?: Record<string, number>;
  /** the total current when loads is not given, A, shared by the load pins (1) */
  current?: number;
  /** cell size, mm (default: chosen for the board) */
  cell?: number;
  /** via plating, mm (0.025) */
  plating?: number;
  /** copper temperature, C (25) */
  temp_c?: number;
  /** drop allowed, % of the voltage (3) */
  max_drop_pct?: number;
  /** temperature rise allowed for a track's or via's current (IPC-2221), K (10) */
  rise_c?: number;
  /** the copper's own temperature where it is, C (sim/thermal.ts couples the two): copper's resistance follows it,
   *  +0.393 % per kelvin, instead of the one temp_c everywhere */
  temp_at?: (layer: string, x: number, y: number) => number;
}

export interface IrLoad { pad: string; ref: string; amps: number; volts: number; drop_mv: number; drop_pct: number; at: [number, number] }
export interface IrTrack { at: [number, number]; layer: string; width: number; length: number; amps: number; j_a_mm2: number; limit_a: number; over: boolean; drop_mv: number }
export interface IrVia { at: [number, number]; amps: number; limit_a: number; over: boolean; drill: number }
/** a narrow track piece solved as one resistor: its ends' drop below the source (mV) and its current density */
export interface IrSegment { layer: string; x1: number; y1: number; x2: number; y2: number; w: number; mv1: number; mv2: number; j: number; /** its Joule heat, W */ p: number }
/** Joule heat at a point that is not a cell of the map (a via barrel, a joint of narrow tracks), W */
export interface IrHeatPoint { layer: string; x: number; y: number; w: number }
/** `heat`: the Joule heat of the net's copper in each cell, W (what sim/thermal.ts heats the board with) */
export interface IrLayerMap { layer: string; x0: number; y0: number; h: number; nx: number; ny: number; drop: Float32Array; j: Float32Array; heat: Float32Array }
export interface IrFinding { rule: "ir.drop" | "ir.density" | "ir.track" | "ir.via" | "ir.island" | "ir.source" | "zones.unfilled"; level: "error" | "warning" | "note"; text: string; at?: [number, number]; layer?: string }
export interface IrResult {
  ok: boolean; net: string; volts: number; current: number; source: string[];
  loads: IrLoad[]; worst: IrLoad | null;
  /** the largest current density in the copper and where; amps per mm of width there */
  peak_density: { a_mm2: number; a_per_mm: number; at: [number, number]; layer: string } | null;
  tracks: IrTrack[]; vias: IrVia[]; power_mw: number;
  cell_mm: number; unknowns: number; iterations: number; residual: number;
  assumed: string[]; findings: IrFinding[]; notes: string[];
  maps: IrLayerMap[];
  segments: IrSegment[];
  heat_points: IrHeatPoint[];
  resistivity: number;
  /** the hottest copper the resistance was taken at, C (temp_at given) */
  copper_max_c?: number;
}

export class IrError extends Error {}

const modelOf = (ctx: FabContext): BoardModel => boardModel(ctx.doc, typeof ctx.setup === "string" ? ((boardHeader(ctx.setup).setup as Node | null) || null) : (ctx.setup || null), ctx.variant);
const at2 = (x: number, y: number): [number, number] => [r2(x), r2(y)];
export const S = 3;   // samples per cell side

/** The voltage a rail's name says: 3V3, +3.3V, 1V8, VCC_5V, 12V; VBUS 5, VBAT 3.7.  null when it does not say. */
export function voltsOf(net: string): number | null {
  const n = bare(net).toUpperCase();
  let m = /(\d+)V(\d+)/.exec(n); if (m) return Number(`${m[1]}.${m[2]}`);
  m = /(\d+(?:\.\d+)?)\s*V\b/.exec(n) || /(\d+(?:\.\d+)?)V/.exec(n); if (m) return Number(m[1]);
  if (/VBUS|USB/.test(n)) return 5; if (/VBAT|BATT/.test(n)) return 3.7;
  return null;
}
/** Copper's resistivity at a temperature, ohm m. */
export const rhoCu = (tc: number): number => 1.7241e-8 * (1 + 0.00393 * (tc - 20));
/** IPC-2221's current for a conductor of cross-section `mm2` and a temperature rise (outer layers k 0.048, inner 0.024). */
export function ipc2221Amps(mm2: number, rise: number, inner: boolean): number {
  const mil2 = mm2 / (0.0254 * 0.0254);
  return (inner ? 0.024 : 0.048) * Math.pow(rise, 0.44) * Math.pow(mil2, 0.725);
}

const pinFn = (p: Pad): string => { const k = kid(p.node, "pinfunction"); return k ? str(k[1] as never) : ""; };
const padName = (p: Pad): string => `${p.fp.ref}.${p.number}`;
const isPassive = (f: Footprint): boolean => /^(R|C|L|FB|D|LED|TP|JP|SJ|NT|F)\d/i.test(f.ref);
const isConnector = (f: Footprint): boolean => /^(J|P|CN|X|BT|USB)\d/i.test(f.ref);
const isChip = (f: Footprint): boolean => /^(U|IC|M|MOD|A|Q|PS|VR|REG)\d/i.test(f.ref);
const OUT = /^(V?OUT\d*|VO\d*|OUTPUT|VREG|VDD_?OUT|LDO_?OUT|SW_?OUT|BUCK_?OUT|VSYS_?OUT|OUT[A-Z]?)$/i;
const REG = /regulator|ldo|buck|boost|converter|dc.?dc|ams1117|ap2112|tlv7|tps\d|lm11|lm3|xc62|mcp17|rt9|me62|ht7|mp\d|sy8|aox|lt\d|ncp1|ap7|tlv1117|lp2985|lp5907|tlv755/i;

interface Grid { x0: number; y0: number; h: number; nx: number; ny: number }

/** Mark the sub-cells (S x S per cell) a set of rings covers, even-odd within the set, OR-ed into `bits`. */
export function rasterRings(rings: Pt[][], g: Grid, bits: Uint8Array): void {
  const NX = g.nx * S, NY = g.ny * S, hs = g.h / S;
  let ymin = Infinity, ymax = -Infinity;
  for (const r of rings) for (const p of r) { if (p[1] < ymin) ymin = p[1]; if (p[1] > ymax) ymax = p[1]; }
  const j0 = Math.max(0, Math.floor((ymin - g.y0) / hs - 0.5)), j1 = Math.min(NY - 1, Math.ceil((ymax - g.y0) / hs));
  const xs: number[] = [];
  for (let j = j0; j <= j1; j++) {
    const y = g.y0 + (j + 0.5) * hs; xs.length = 0;
    for (const r of rings) { const n = r.length; for (let i = 0; i < n; i++) { const a = r[i], b = r[(i + 1) % n]; if ((a[1] > y) !== (b[1] > y)) xs.push(a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1])); } }
    if (xs.length < 2) continue; xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const i0 = Math.max(0, Math.ceil((xs[k] - g.x0) / hs - 0.5)), i1 = Math.min(NX - 1, Math.floor((xs[k + 1] - g.x0) / hs - 0.5));
      for (let i = i0; i <= i1; i++) bits[j * NX + i] = 1;
    }
  }
}

/** Pick the pads that hold the voltage. */
function findSources(m: BoardModel, net: string, pads: Pad[], o: IrOptions): { pads: Pad[]; why: string } {
  if (o.source) {
    const want = Array.isArray(o.source) ? o.source : [o.source]; const out: Pad[] = [];
    for (const w of want) {
      const s = String(w).trim(); const mm = /^([A-Za-z_]+\d+)(?:[.:](.+))?$/.exec(s); if (!mm) throw new IrError(`"${s}" is not a part or pad: write U2 or U2.5.`);
      const hit = pads.filter((p) => p.fp.ref === mm[1] && (!mm[2] || p.number === mm[2]));
      if (!hit.length) throw new IrError(`${s} has no pad on ${bare(net)}.`); out.push(...hit);
    }
    return { pads: out, why: "as given" };
  }
  const outs = pads.filter((p) => isChip(p.fp) && OUT.test(pinFn(p)));
  const regOuts = outs.filter((p) => REG.test(`${p.fp.lib} ${p.fp.value}`));
  if (regOuts.length) return { pads: regOuts, why: `the regulator's output (${Array.from(new Set(regOuts.map((p) => p.fp.ref))).join(", ")})` };
  if (outs.length) return { pads: outs, why: `the output pin of ${Array.from(new Set(outs.map((p) => p.fp.ref))).join(", ")}` };
  const conn = pads.filter((p) => isConnector(p.fp));
  if (conn.length) { const ref = conn[0].fp.ref; const all = conn.filter((p) => p.fp.ref === ref); return { pads: all, why: `the connector ${ref}, where the supply comes in` }; }
  void m;
  throw new IrError(`Nothing on ${bare(net)} looks like its source (a regulator's output pin or a connector). Pass source, for example "U2.5" or "U2".`);
}

export function irDrop(ctx: FabContext, o: IrOptions): IrResult { return irDropModel(modelOf(ctx), o); }

export function irDropModel(m: BoardModel, o: IrOptions): IrResult {
  if (!o || !o.net) throw new IrError("Name the supply net to check (net), for example 3V3.");
  const all = new Set<string>(); for (const f of m.footprints) for (const p of f.pads) if (p.net) all.add(p.net); for (const t of m.tracks) if (t.net) all.add(t.net);
  const net = Array.from(all).find((n) => n === o.net || bare(n) === bare(o.net)); if (!net) throw new IrError(`There is no net ${o.net} on the board.`);
  const stack = boardStack(m); const notes: string[] = [], assumed: string[] = [], findings: IrFinding[] = [];
  if (stack.assumed) assumed.push(`the stackup (none is set: ${stack.text})`);
  if (m.unfilledZones) findings.push({ rule: "zones.unfilled", level: "warning", text: `${m.unfilledZones} zone${m.unfilledZones > 1 ? "s are" : " is"} not filled, so their copper is left out. Fill the zones and run it again.` });
  const tc = typeof o.temp_c === "number" ? o.temp_c : 25; const rho = rhoCu(tc); const sigma = 1 / rho;
  const tp = (typeof o.plating === "number" && o.plating > 0 ? o.plating : 0.025);
  const rise = typeof o.rise_c === "number" && o.rise_c > 0 ? o.rise_c : 10;
  const maxPct = typeof o.max_drop_pct === "number" && o.max_drop_pct > 0 ? o.max_drop_pct : 3;
  let volts = typeof o.volts === "number" && o.volts > 0 ? o.volts : voltsOf(net);
  if (volts === null) { volts = isGround(net) ? 0 : 3.3; if (!isGround(net)) assumed.push("3.3 V (the net's name does not say; pass volts)"); }
  if (!isSupply(net) && !isGround(net)) notes.push(`${bare(net)} is not named like a supply; it is solved all the same.`);

  // ---- the net's copper
  const pads = m.footprints.flatMap((f) => f.pads.filter((p) => p.net === net));
  const tracks = m.tracks.filter((t) => t.net === net && m.copper.includes(t.layer));
  const vias = m.vias.filter((v) => v.net === net);
  const fills = m.fills.filter((f) => f.net === net && m.copper.includes(f.layer));
  const src = findSources(m, net, pads, o);
  // the loads
  const loadPads: { pad: Pad; amps: number }[] = [];
  const srcSet = new Set(src.pads);
  if (o.loads && Object.keys(o.loads).length) {
    for (const [k, a] of Object.entries(o.loads)) {
      if (!(typeof a === "number" && a >= 0)) throw new IrError(`The load of ${k} must be a current in amps.`);
      const mm = /^([A-Za-z_]+\d+)(?:[.:](.+))?$/.exec(k.trim()); if (!mm) throw new IrError(`"${k}" is not a part or pad.`);
      const hit = pads.filter((p) => p.fp.ref === mm[1] && (!mm[2] || p.number === mm[2]) && !srcSet.has(p)); if (!hit.length) throw new IrError(`${k} has no pad on ${bare(net)}.`);
      for (const p of hit) loadPads.push({ pad: p, amps: a / hit.length });
    }
  } else {
    const srcRefs = new Set(src.pads.map((p) => p.fp.ref));
    let cand = pads.filter((p) => !srcSet.has(p) && !srcRefs.has(p.fp.ref) && !isPassive(p.fp) && !isConnector(p.fp));
    if (!cand.length) cand = pads.filter((p) => !srcSet.has(p) && !srcRefs.has(p.fp.ref) && !/^(C|TP)\d/i.test(p.fp.ref));
    if (!cand.length) throw new IrError(`${bare(net)} has no load to draw current: only its source and passives are on it. Pass loads, for example {"U1": 0.2}.`);
    const total = typeof o.current === "number" && o.current > 0 ? o.current : 1;
    if (!(typeof o.current === "number" && o.current > 0)) assumed.push(`${total} A in all, shared by the ${cand.length} load pins (pass loads or current for the real figure)`);
    for (const p of cand) loadPads.push({ pad: p, amps: total / cand.length });
  }
  const current = loadPads.reduce((a, l) => a + l.amps, 0);

  // ---- the grid
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity, area = 0;
  const grow = (x: number, y: number, r: number) => { if (x - r < bx0) bx0 = x - r; if (y - r < by0) by0 = y - r; if (x + r > bx1) bx1 = x + r; if (y + r > by1) by1 = y + r; };
  for (const f of fills) { let a = 0; for (let i = 0, j = f.pts.length - 1; i < f.pts.length; j = i++) { a += (f.pts[j][0] - f.pts[i][0]) * (f.pts[j][1] + f.pts[i][1]); grow(f.pts[i][0], f.pts[i][1], 0); } area += Math.abs(a / 2); }
  for (const t of tracks) { grow(t.x1, t.y1, t.w); grow(t.x2, t.y2, t.w); if (t.arc) { const p = trackAt(t, 0.5); grow(p.x, p.y, t.w); } area += trackLength(t) * t.w; }
  for (const p of pads) { const r = Math.max(p.base.w, p.base.h); grow(p.x, p.y, r); area += p.base.w * p.base.h * Math.max(1, p.layers.size > 4 ? 2 : 1); }
  for (const v of vias) { grow(v.x, v.y, v.size); area += v.size * v.size; }
  if (!isFinite(bx0)) throw new IrError(`${bare(net)} has no copper.`);
  let h = typeof o.cell === "number" && o.cell > 0 ? o.cell : Math.max(0.05, Math.min(0.5, Math.sqrt(area / 150000)));
  h = Math.round(h * 200) / 200 || 0.05;
  const g: Grid = { x0: bx0 - h, y0: by0 - h, h, nx: Math.ceil((bx1 - bx0) / h) + 2, ny: Math.ceil((by1 - by0) / h) + 2 };
  if (g.nx * g.ny * m.copper.length > 40e6) throw new IrError(`The net spans ${r2(bx1 - bx0)} x ${r2(by1 - by0)} mm: too large for ${h} mm cells. Pass a larger cell.`);
  const NX = g.nx * S, NY = g.ny * S; const ncell = g.nx * g.ny;
  const layers = m.copper; const L = layers.length;
  const thick = layers.map((l) => (cuOf(stack, l)?.t ?? 0.035) * 1e-3);   // m
  const cover: Float32Array[] = []; const thin: { t: Track; li: number }[] = [];
  for (let li = 0; li < L; li++) {
    const layer = layers[li]; const bits = new Uint8Array(NX * NY);
    for (const f of fills) if (f.layer === layer) rasterRings([f.pts], g, bits);
    for (const p of pads) { const polys = padPolys(p, layer, m); if (polys.length) rasterRings(polys, g, bits); }
    for (const v of vias) if (v.layers.includes(layer)) rasterRings([circlePoints(v.x, v.y, v.size / 2, 0.005)], g, bits);
    for (const t of tracks) {
      if (t.layer !== layer) continue;
      if (t.w < 4 * h) { thin.push({ t, li }); continue; }
      if (!t.arc) rasterRings([stadium(t.x1, t.y1, t.x2, t.y2, t.w)], g, bits);
      else { const n = 24; let p = trackAt(t, 0); for (let i = 1; i <= n; i++) { const q = trackAt(t, i / n); rasterRings([stadium(p.x, p.y, q.x, q.y, t.w)], g, bits); p = q; } }
    }
    const cov = new Float32Array(ncell);
    for (let j = 0; j < NY; j++) { const cj = Math.floor(j / S) * g.nx; const row = j * NX; for (let i = 0; i < NX; i++) if (bits[row + i]) cov[cj + Math.floor(i / S)] += 1 / (S * S); }
    cover.push(cov);
  }
  // ---- nodes: covered cells, then the joints of narrow tracks that are not on covered copper
  const nodeOf: Int32Array[] = cover.map((c) => { const a = new Int32Array(ncell).fill(-1); return a; });
  let nn = 0; const nodeLayer: number[] = [], nodeCell: number[] = [], nodeX: number[] = [], nodeY: number[] = [];
  for (let li = 0; li < L; li++) for (let c = 0; c < ncell; c++) if (cover[li][c] > 1e-6) { nodeOf[li][c] = nn++; nodeLayer.push(li); nodeCell.push(c); nodeX.push(g.x0 + ((c % g.nx) + 0.5) * h); nodeY.push(g.y0 + (Math.floor(c / g.nx) + 0.5) * h); }
  // copper's conductivity where it is, relative to temp_c's (1 everywhere unless the temperature is given)
  const tAt = o.temp_at; let cuMax = -Infinity;
  const rel = (li: number, x: number, y: number): number => { if (!tAt) return 1; const t = tAt(layers[li], x, y); if (!isFinite(t)) return 1; if (t > cuMax) cuMax = t; return rho / rhoCu(t); };
  const relCell: Float32Array[] = cover.map((cov, li) => { const a = new Float32Array(ncell).fill(1); if (tAt) for (let c = 0; c < ncell; c++) if (cov[c] > 1e-6) a[c] = rel(li, g.x0 + ((c % g.nx) + 0.5) * h, g.y0 + (Math.floor(c / g.nx) + 0.5) * h); return a; });
  const cellAt = (x: number, y: number): number => { const i = Math.floor((x - g.x0) / h), j = Math.floor((y - g.y0) / h); return i < 0 || j < 0 || i >= g.nx || j >= g.ny ? -1 : j * g.nx + i; };
  const covered = (li: number, x: number, y: number): number => { const c = cellAt(x, y); return c >= 0 && cover[li][c] >= 0.5 ? nodeOf[li][c] : -1; };   // (a run over less is still drawn as a resistor; anyNode joins its ends)
  const anyNode = (li: number, x: number, y: number): number => {
    const c = cellAt(x, y); if (c < 0) return -1; if (nodeOf[li][c] >= 0 && cover[li][c] >= 0.25) return nodeOf[li][c];
    // the best covered cell next to it
    const i = c % g.nx, j = Math.floor(c / g.nx); let best = -1, bc = 0;
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) { const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= g.nx || jj >= g.ny) continue; const cc = jj * g.nx + ii; if (cover[li][cc] > bc) { bc = cover[li][cc]; best = nodeOf[li][cc]; } }
    return bc >= 0.25 ? best : -1;
  };
  const joints = new Map<string, number>(); const jointXY: [number, number, number][] = [];
  const jointAt = (li: number, x: number, y: number): number => {
    const n = anyNode(li, x, y); if (n >= 0) return n;
    const key = `${li}|${Math.round(x * 1000)}|${Math.round(y * 1000)}`; let id = joints.get(key);
    if (id === undefined) { id = nn++; joints.set(key, id); nodeLayer.push(li); nodeCell.push(-1); nodeX.push(x); nodeY.push(y); jointXY.push([id, x, y]); }
    return id;
  };
  // ---- conductances
  const ea: number[] = [], eb: number[] = [], eg: number[] = [];
  const alongTrack = new Set<number>();   // the edges that are narrow tracks: their heat is spread along them, not at their ends
  const edge = (a: number, b: number, gg: number): number => { if (a < 0 || b < 0 || a === b || !(gg > 0)) return -1; ea.push(a); eb.push(b); eg.push(gg); return ea.length - 1; };
  for (let li = 0; li < L; li++) {
    const cov = cover[li], no = nodeOf[li], gs = sigma * thick[li], rc = relCell[li];
    for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
      const c = j * g.nx + i; if (no[c] < 0) continue;
      if (i + 1 < g.nx && no[c + 1] >= 0) edge(no[c], no[c + 1], gs * Math.min(cov[c], cov[c + 1]) * 2 / (1 / rc[c] + 1 / rc[c + 1]));
      if (j + 1 < g.ny && no[c + g.nx] >= 0) edge(no[c], no[c + g.nx], gs * Math.min(cov[c], cov[c + g.nx]) * 2 / (1 / rc[c] + 1 / rc[c + g.nx]));
    }
  }
  // narrow tracks: the pieces that are not over the net's copper on their layer, split where another track's end lands on them
  // (what lands on a track: other narrow tracks' ends, vias and the net's pads it runs through; each with the distance
  // from the centre line it may be off and still touch)
  const ends = new Map<number, [number, number, number][]>();
  const endsOn = (li: number) => { let l = ends.get(li); if (!l) { l = []; ends.set(li, l); } return l; };
  for (const { t, li } of thin) endsOn(li).push([t.x1, t.y1, 0], [t.x2, t.y2, 0]);
  for (const v of vias) for (const l of v.layers) { const li = layers.indexOf(l); if (li >= 0) endsOn(li).push([v.x, v.y, v.size / 2]); }
  for (const p of pads) for (let li = 0; li < L; li++) if (p.layers.has(layers[li])) endsOn(li).push([p.x, p.y, Math.min(p.base.w, p.base.h) / 2]);
  // a T: the cut on the track and the end that lands on it are tied together (the end need not lie on the centre line)
  const ties: { li: number; a: [number, number]; b: [number, number] }[] = [];
  const trackRows: { t: Track; li: number; a: number; b: number; gg: number; len: number; p1: Pt; p2: Pt }[] = [];
  for (const { t, li } of thin) {
    const len = trackLength(t); if (len < 1e-6) continue;
    // the fractions where something joins it in the middle
    const cuts = new Set<number>([0, 1]);
    for (const p of ends.get(li) || []) {
      const n = nearestOnTrack(t, p[0], p[1]);
      if (n.u * len <= 1e-3 || (1 - n.u) * len <= 1e-3 || n.d > t.w / 2 + p[2] + 1e-3) continue;
      cuts.add(n.u); if (n.d > 1e-3) ties.push({ li, a: [n.x, n.y], b: [p[0], p[1]] });
    }
    const us = Array.from(cuts).sort((a, b) => a - b);
    for (let k = 0; k + 1 < us.length; k++) {
      const u0 = us[k], u1 = us[k + 1]; const seg = (u1 - u0) * len; const n = Math.max(2, Math.ceil(seg / (h / 2)));
      // walk it: runs off the covered copper become resistors between the copper (or joints) at their ends
      let runStart: number | null = null;
      const finish = (ua: number, ub: number) => {
        const pa = trackAt(t, ua), pb = trackAt(t, ub); const l = (ub - ua) * len; if (l < 1e-6) return;
        const a = jointAt(li, pa.x, pa.y), b = jointAt(li, pb.x, pb.y); const gg = sigma * thick[li] * (t.w * 1e-3) / (l * 1e-3) * rel(li, (pa.x + pb.x) / 2, (pa.y + pb.y) / 2);
        const k = edge(a, b, gg); if (k >= 0) alongTrack.add(k); trackRows.push({ t, li, a, b, gg, len: l, p1: [pa.x, pa.y], p2: [pb.x, pb.y] });
      };
      for (let s = 0; s <= n; s++) {
        const u = u0 + (u1 - u0) * s / n; const p = trackAt(t, u); const onCu = covered(li, p.x, p.y) >= 0;
        if (!onCu && runStart === null) runStart = s === 0 ? u : u0 + (u1 - u0) * (s - 0.5) / n;
        if ((onCu || s === n) && runStart !== null) { finish(runStart, onCu ? u0 + (u1 - u0) * (s - 0.5) / n : u); runStart = null; }
      }
    }
  }
  // barrels: vias and plated holes, between each pair of adjacent layers they pass
  const zMid = layers.map((l) => { const c = cuOf(stack, l); return c ? c.z + c.t / 2 : 0; });
  // the barrel meets each layer's copper all round its wall, not at a point: one node tied to every cell it touches
  // the cells where current enters or leaves through a pin or a via barrel: it spreads out radially there, so the peak
  // density (and IPC-2221's per-width limit, which is a track's) is looked for away from them
  const crowd = new Set<number>();
  const barrelNode = (li: number, x: number, y: number, r: number): number => {
    const reachR = Math.max(r, 0.75 * h); const cells: number[] = [];
    const i0 = Math.floor((x - reachR - g.x0) / h), i1 = Math.floor((x + reachR - g.x0) / h), j0 = Math.floor((y - reachR - g.y0) / h), j1 = Math.floor((y + reachR - g.y0) / h);
    for (let j = Math.max(0, j0); j <= Math.min(g.ny - 1, j1); j++) for (let i = Math.max(0, i0); i <= Math.min(g.nx - 1, i1); i++) {
      const c = j * g.nx + i; if (nodeOf[li][c] < 0) continue; const cx = g.x0 + (i + 0.5) * h, cy = g.y0 + (j + 0.5) * h; if (Math.hypot(cx - x, cy - y) <= reachR) cells.push(c);
    }
    if (!cells.length) return jointAt(li, x, y);
    const id = nn++; nodeLayer.push(li); nodeCell.push(-1); nodeX.push(x); nodeY.push(y); const gs = sigma * thick[li];
    for (const c of cells) { edge(id, nodeOf[li][c], gs * 20 * Math.max(cover[li][c], 0.05)); crowd.add(nodeOf[li][c]); }
    const jk = joints.get(`${li}|${Math.round(x * 1000)}|${Math.round(y * 1000)}`); if (jk !== undefined) edge(id, jk, gs * 20);
    return id;
  };
  const barrelRows: { x: number; y: number; drill: number; a: number; b: number; gg: number }[] = [];
  const holes: { x: number; y: number; drill: number; span: number[] }[] = [];
  for (const v of vias) holes.push({ x: v.x, y: v.y, drill: v.drill, span: v.layers.map((l) => layers.indexOf(l)).filter((i) => i >= 0).sort((a, b) => a - b) });
  for (const p of pads) if (p.type === "thru_hole" && p.drill) holes.push({ x: p.x, y: p.y, drill: Math.min(p.drill.w, p.drill.h), span: layers.map((_, i) => i) });
  for (const ho of holes) {
    const area = Math.PI * (ho.drill + tp) * tp * 1e-6;   // m2
    let prev = -1, prevLi = -1;
    for (const li of ho.span) {
      const n = barrelNode(li, ho.x, ho.y, ho.drill / 2 + tp);
      if (prev >= 0) { const len = Math.abs(zMid[li] - zMid[prevLi]) * 1e-3; const gg = sigma * area / Math.max(len, 1e-6) * (rel(li, ho.x, ho.y) + rel(prevLi, ho.x, ho.y)) / 2; edge(prev, n, gg); barrelRows.push({ x: ho.x, y: ho.y, drill: ho.drill, a: prev, b: n, gg }); }
      prev = n; prevLi = li;
    }
  }
  for (const tie of ties) edge(jointAt(tie.li, tie.a[0], tie.a[1]), jointAt(tie.li, tie.b[0], tie.b[1]), sigma * thick[tie.li] * 20);
  // ---- sources and loads on their nodes
  const padNodes = (p: Pad): { n: number; w: number }[] => {
    const out = new Map<number, number>();
    for (let li = 0; li < L; li++) {
      const layer = layers[li]; if (!p.layers.has(layer)) continue;
      const polys = padPolys(p, layer, m); if (!polys.length) continue;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const r of polys) for (const q of r) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
      const i0 = Math.max(0, Math.floor((x0 - g.x0) / h)), i1 = Math.min(g.nx - 1, Math.floor((x1 - g.x0) / h)), j0 = Math.max(0, Math.floor((y0 - g.y0) / h)), j1 = Math.min(g.ny - 1, Math.floor((y1 - g.y0) / h));
      if (i1 < i0 || j1 < j0) continue;
      // the pad alone, on the cells round it
      const lg: Grid = { x0: g.x0 + i0 * h, y0: g.y0 + j0 * h, h, nx: i1 - i0 + 1, ny: j1 - j0 + 1 }; const LNX = lg.nx * S;
      const bits = new Uint8Array(LNX * lg.ny * S); rasterRings(polys, lg, bits);
      for (let j = 0; j < lg.ny; j++) for (let i = 0; i < lg.nx; i++) {
        let k = 0; for (let sj = 0; sj < S; sj++) for (let si = 0; si < S; si++) k += bits[(j * S + sj) * LNX + i * S + si];
        const node = nodeOf[li][(j0 + j) * g.nx + i0 + i]; if (k && node >= 0) out.set(node, (out.get(node) || 0) + k);
      }
      if (p.type !== "thru_hole") break;   // a surface pad sits on its own layer only
    }
    if (!out.size) { const li = Math.max(0, layers.findIndex((l) => p.layers.has(l))); out.set(jointAt(li, p.x, p.y), 1); }
    const tot = Array.from(out.values()).reduce((a, b) => a + b, 0);
    return Array.from(out.entries()).map(([n, w]) => ({ n, w: w / tot }));
  };
  // a narrow track's joint inside a pad of the net is on the pad, however few cells the pad covers at this cell size
  for (const p of pads) {
    const r = Math.max(p.base.w, p.base.h);
    for (let li = 0; li < L; li++) {
      if (!p.layers.has(layers[li])) continue; let polys: Pt[][] | null = null; let mine: { n: number; w: number }[] | null = null;
      for (const [id, x, y] of jointXY) {
        if (nodeLayer[id] !== li || Math.abs(x - p.x) > r || Math.abs(y - p.y) > r) continue;
        polys = polys || padPolys(p, layers[li], m); if (Math.hypot(x - p.x, y - p.y) > 0.01 && !inPolys(polys, x, y)) continue;
        mine = mine || padNodes(p).filter(({ n }) => n !== id && nodeLayer[n] === li);
        for (const { n, w } of mine) edge(id, n, sigma * thick[li] * 20 * Math.max(w, 0.05));
      }
    }
  }
  const fixed = new Uint8Array(nn);
  for (const p of src.pads) for (const { n } of padNodes(p)) { fixed[n] = 1; crowd.add(n); }
  const inject = new Float64Array(nn);
  const loadNodes = loadPads.map((lp) => { const ns = padNodes(lp.pad); for (const { n, w } of ns) { inject[n] += lp.amps * w; crowd.add(n); } return ns; });
  // ---- connectivity from the source
  const N = nn; const deg = new Int32Array(N); for (let k = 0; k < ea.length; k++) { deg[ea[k]]++; deg[eb[k]]++; }
  const start = new Int32Array(N + 1); for (let i = 0; i < N; i++) start[i + 1] = start[i] + deg[i];
  const adj = new Int32Array(start[N]), adjG = new Float64Array(start[N]); const fillp = start.slice(0, N);
  for (let k = 0; k < ea.length; k++) { const a = ea[k], b = eb[k]; adj[fillp[a]] = b; adjG[fillp[a]++] = eg[k]; adj[fillp[b]] = a; adjG[fillp[b]++] = eg[k]; }
  const reach = new Uint8Array(N); const queue: number[] = []; for (let i = 0; i < N; i++) if (fixed[i]) { reach[i] = 1; queue.push(i); }
  if (!queue.length) throw new IrError("The source pads have no copper.");
  for (let q = 0; q < queue.length; q++) { const a = queue[q]; for (let k = start[a]; k < start[a + 1]; k++) { const b = adj[k]; if (!reach[b]) { reach[b] = 1; queue.push(b); } } }
  const cut: IrLoad[] = [];
  loadPads.forEach((lp, i) => { if (!loadNodes[i].some(({ n }) => reach[n])) { findings.push({ rule: "ir.island", level: "error", at: at2(lp.pad.x, lp.pad.y), text: `${padName(lp.pad)} is not joined to the source by ${bare(net)}'s copper (an unrouted connection or an island of pour). Route it before judging the drop.` }); cut.push({ pad: padName(lp.pad), ref: lp.pad.fp.ref, amps: lp.amps, volts: 0, drop_mv: NaN, drop_pct: NaN, at: at2(lp.pad.x, lp.pad.y) }); for (const { n } of loadNodes[i]) inject[n] = 0; } });
  // ---- unknowns: the reached nodes that are not held
  const uid = new Int32Array(N).fill(-1); let U = 0; for (let i = 0; i < N; i++) if (reach[i] && !fixed[i]) uid[i] = U++;
  // CSR of the reduced system (held nodes are at zero drop: they only add to the diagonal)
  const rs = new Int32Array(U + 1); for (let i = 0; i < N; i++) if (uid[i] >= 0) { let c = 1; for (let k = start[i]; k < start[i + 1]; k++) if (uid[adj[k]] >= 0) c++; rs[uid[i] + 1] = c; }
  for (let i = 0; i < U; i++) rs[i + 1] += rs[i];
  const ci = new Int32Array(rs[U]), cv = new Float64Array(rs[U]); const diag = new Float64Array(U); const b = new Float64Array(U);
  for (let i = 0; i < N; i++) {
    const r = uid[i]; if (r < 0) continue; let p = rs[r]; let d = 0;
    const row: [number, number][] = [];
    for (let k = start[i]; k < start[i + 1]; k++) { d += adjG[k]; const c = uid[adj[k]]; if (c >= 0) row.push([c, -adjG[k]]); }
    row.push([r, d]); row.sort((x, y) => x[0] - y[0]);
    for (const [c, v] of row) { ci[p] = c; cv[p++] = v; if (c === r) diag[r] = v; }
    b[r] = inject[i];
  }
  const x = new Float64Array(U); const { iterations, residual } = pcg(rs, ci, cv, diag, b, x);
  const drop = new Float64Array(N); for (let i = 0; i < N; i++) if (uid[i] >= 0) drop[i] = x[uid[i]];

  // ---- answers
  const loads: IrLoad[] = loadPads.map((lp, i) => {
    const ns = loadNodes[i].filter(({ n }) => reach[n]); if (!ns.length) return cut.find((c) => c.pad === padName(lp.pad))!;
    const d = ns.reduce((a, { n, w }) => a + drop[n] * w, 0) / ns.reduce((a, { w }) => a + w, 0);
    return { pad: padName(lp.pad), ref: lp.pad.fp.ref, amps: r3(lp.amps), volts: r3(volts! - d), drop_mv: r2(d * 1000), drop_pct: volts ? r2(100 * d / volts) : 0, at: at2(lp.pad.x, lp.pad.y) };
  });
  const live = loads.filter((l) => isFinite(l.drop_mv)); const worst = live.length ? live.reduce((a, l) => (l.drop_mv > a.drop_mv ? l : a)) : null;
  // Joule heat: g dV^2 on every resistor, half at each end (a narrow track's along its length, below)
  let power = 0; const heatCell: Float32Array[] = layers.map(() => new Float32Array(ncell)); const pts = new Map<string, IrHeatPoint>();
  const heatAt = (n: number, w: number) => {
    const c = nodeCell[n], li = nodeLayer[n]; if (c >= 0) { heatCell[li][c] += w; return; }
    const key = `${li}|${Math.round(nodeX[n] * 100)}|${Math.round(nodeY[n] * 100)}`; const e = pts.get(key);
    if (e) e.w += w; else pts.set(key, { layer: layers[li], x: r3(nodeX[n]), y: r3(nodeY[n]), w });
  };
  for (let k = 0; k < ea.length; k++) {
    const dv = drop[ea[k]] - drop[eb[k]]; const p = eg[k] * dv * dv; power += p;
    if (p > 0 && !alongTrack.has(k)) { heatAt(ea[k], p / 2); heatAt(eb[k], p / 2); }
  }
  // current density per cell: the edge currents through it, over the copper's cross-section
  const maps: IrLayerMap[] = []; let peak: IrResult["peak_density"] = null;
  for (let li = 0; li < L; li++) {
    const no = nodeOf[li], cov = cover[li]; const dm = new Float32Array(ncell).fill(NaN), jm = new Float32Array(ncell).fill(NaN); let any = false;
    const gs = sigma * thick[li]; const tmm = thick[li] * 1e3;
    for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
      const c = j * g.nx + i, n = no[c]; if (n < 0 || !reach[n]) continue; any = true; dm[c] = drop[n] * 1000;
      // the current density through each face of the cell, A/mm2 (the cover cancels: g and the cross-section both scale with it)
      const face = (cc: number, ok: boolean): number | null => (ok && no[cc] >= 0 && reach[no[cc]] ? gs * (drop[no[cc]] - drop[n]) / (h * tmm) : null);
      const comp = (minus: number | null, plus: number | null): number => (minus !== null && plus !== null ? (plus - minus) / 2 : plus !== null ? plus : minus !== null ? -minus : 0);
      const jx = comp(face(c - 1, i > 0), face(c + 1, i + 1 < g.nx)), jy = comp(face(c - g.nx, j > 0), face(c + g.nx, j + 1 < g.ny));
      const jj = Math.hypot(jx, jy); jm[c] = jj;
      const near = (cc: number, ok: boolean) => ok && no[cc] >= 0 && crowd.has(no[cc]);
      if (cov[c] >= 0.75 && !crowd.has(n) && !near(c - 1, i > 0) && !near(c + 1, i + 1 < g.nx) && !near(c - g.nx, j > 0) && !near(c + g.nx, j + 1 < g.ny) && (!peak || jj > peak.a_mm2)) peak = { a_mm2: jj, a_per_mm: jj * tmm, at: at2(g.x0 + (i + 0.5) * h, g.y0 + (j + 0.5) * h), layer: layers[li] };
    }
    if (any || trackRows.some((r) => r.li === li && reach[r.a])) maps.push({ layer: layers[li], x0: g.x0, y0: g.y0, h, nx: g.nx, ny: g.ny, drop: dm, j: jm, heat: heatCell[li] });
  }
  const trackOut: IrTrack[] = []; const segments: IrSegment[] = [];
  const inner = (li: number) => li > 0 && li < L - 1;
  for (const r of trackRows) {
    if (!reach[r.a] || !reach[r.b]) continue; const I = Math.abs(r.gg * (drop[r.a] - drop[r.b]));
    segments.push({ layer: layers[r.li], x1: r3(r.p1[0]), y1: r3(r.p1[1]), x2: r3(r.p2[0]), y2: r3(r.p2[1]), w: r.t.w, mv1: drop[r.a] * 1000, mv2: drop[r.b] * 1000, j: I / (r.t.w * thick[r.li] * 1e3), p: I * I / r.gg });
    if (I < 1e-6) continue;
    const xs = r.t.w * (thick[r.li] * 1e3); const lim = ipc2221Amps(xs, rise, inner(r.li)); const mid = trackAt(r.t, 0.5);
    trackOut.push({ at: at2(mid.x, mid.y), layer: layers[r.li], width: r3(r.t.w), length: r2(r.len), amps: r3(I), j_a_mm2: r2(I / xs), limit_a: r3(lim), over: I > lim, drop_mv: r2(Math.abs(drop[r.a] - drop[r.b]) * 1000) });
  }
  trackOut.sort((p, q) => q.amps / q.limit_a - p.amps / p.limit_a);
  const viaMap = new Map<string, IrVia>();
  for (const r of barrelRows) {
    if (!reach[r.a] || !reach[r.b]) continue; const I = Math.abs(r.gg * (drop[r.a] - drop[r.b])); const key = `${r3(r.x)}|${r3(r.y)}`;
    // IPC-2221 on the barrel's copper, as the harness's kh.calc.via_current
    const lim2 = ipc2221Amps(Math.PI * (r.drill + tp) * tp, rise, false);
    const e = viaMap.get(key); if (!e || I > e.amps) viaMap.set(key, { at: at2(r.x, r.y), amps: r3(I), limit_a: r2(lim2), over: I > lim2, drill: r.drill });
  }
  const viaOut = Array.from(viaMap.values()).filter((v) => v.amps > 1e-4).sort((p, q) => q.amps / q.limit_a - p.amps / p.limit_a);
  // ---- verdict
  if (worst && worst.drop_pct > maxPct) findings.push({ rule: "ir.drop", level: "error", at: worst.at, text: `${worst.pad} sees ${worst.volts} V: ${worst.drop_mv} mV (${worst.drop_pct} %) below the source, more than the ${maxPct} % allowed. Widen the copper between them (a pour instead of a track, more vias between layers) or move the load closer to the source.` });
  else if (worst && worst.drop_pct > maxPct / 2) findings.push({ rule: "ir.drop", level: "warning", at: worst.at, text: `${worst.pad} drops ${worst.drop_mv} mV (${worst.drop_pct} %), over half the ${maxPct} % allowed.` });
  for (const t of trackOut.filter((q) => q.over).slice(0, 8)) findings.push({ rule: "ir.track", level: "error", at: t.at, layer: t.layer, text: `The ${t.width} mm track on ${t.layer} near (${t.at[0]}, ${t.at[1]}) carries ${t.amps} A, more than the ${t.limit_a} A IPC-2221 allows it for a ${rise} K rise. Widen it to ${Math.ceil(widthFor(t.amps, rise, thick[layers.indexOf(t.layer)] * 1e3, inner(layers.indexOf(t.layer))) * 20) / 20} mm or pour the connection.` });
  for (const v of viaOut.filter((q) => q.over).slice(0, 8)) findings.push({ rule: "ir.via", level: "warning", at: v.at, text: `The via at (${v.at[0]}, ${v.at[1]}) carries ${v.amps} A, more than the ${v.limit_a} A one ${v.drill} mm via is good for (IPC-2221, ${rise} K). Add vias beside it.` });
  if (peak) {
    // a pour's neck carries what a track of the same width may, per mm of width
    const lim = ipc2221Amps(1 * (thick[layers.indexOf(peak.layer)] * 1e3), rise, inner(layers.indexOf(peak.layer)));
    if (peak.a_per_mm > lim) findings.push({ rule: "ir.density", level: "warning", at: peak.at, layer: peak.layer, text: `The copper on ${peak.layer} near (${peak.at[0]}, ${peak.at[1]}) carries ${r2(peak.a_per_mm)} A per mm of width (${r2(peak.a_mm2)} A/mm2), more than the ${r2(lim)} A/mm IPC-2221 allows a track for a ${rise} K rise: a neck in the pour. Widen it there.` });
  }
  if (src.why !== "as given") notes.push(`The source is ${src.why}.`);
  const ok = !findings.some((f) => f.level === "error");
  return { ok, net: bare(net), volts: volts!, current: r3(current), source: src.pads.map(padName), loads, worst, peak_density: peak ? { ...peak, a_mm2: r2(peak.a_mm2), a_per_mm: r3(peak.a_per_mm) } : null,
    tracks: trackOut.slice(0, 40), vias: viaOut.slice(0, 40), power_mw: r2(power * 1000), cell_mm: h, unknowns: U, iterations, residual, assumed, findings, notes, maps, segments, heat_points: Array.from(pts.values()).filter((q) => q.w > 0), resistivity: rho,
    copper_max_c: tAt && isFinite(cuMax) ? r2(cuMax) : undefined };
}

/** IPC-2221: the width that carries `amps` for the rise, copper `tmm` thick. */
function widthFor(amps: number, rise: number, tmm: number, inner: boolean): number {
  const k = inner ? 0.024 : 0.048; const mil2 = Math.pow(amps / (k * Math.pow(rise, 0.44)), 1 / 0.725);
  return mil2 * 0.0254 * 0.0254 / tmm;
}

/** Conjugate gradients with a symmetric Gauss-Seidel preconditioner on a CSR matrix (rows sorted by column). */
export function pcg(rs: Int32Array, ci: Int32Array, cv: Float64Array, diag: Float64Array, b: Float64Array, x: Float64Array): { iterations: number; residual: number } {
  const n = b.length; if (!n) return { iterations: 0, residual: 0 };
  const r = new Float64Array(n), z = new Float64Array(n), p = new Float64Array(n), q = new Float64Array(n);
  const mul = (v: Float64Array, out: Float64Array) => { for (let i = 0; i < n; i++) { let s = 0; for (let k = rs[i]; k < rs[i + 1]; k++) s += cv[k] * v[ci[k]]; out[i] = s; } };
  const prec = (v: Float64Array, out: Float64Array) => {
    // (D + L) y = v; then (D + U) z = D y
    for (let i = 0; i < n; i++) { let s = v[i]; for (let k = rs[i]; k < rs[i + 1]; k++) { const c = ci[k]; if (c >= i) break; s -= cv[k] * out[c]; } out[i] = s / diag[i]; }
    for (let i = n - 1; i >= 0; i--) { let s = diag[i] * out[i]; for (let k = rs[i + 1] - 1; k >= rs[i]; k--) { const c = ci[k]; if (c <= i) break; s -= cv[k] * out[c]; } out[i] = s / diag[i]; }
  };
  let bn = 0; for (let i = 0; i < n; i++) bn += b[i] * b[i]; bn = Math.sqrt(bn); if (bn === 0) return { iterations: 0, residual: 0 };
  mul(x, q); for (let i = 0; i < n; i++) r[i] = b[i] - q[i];
  prec(r, z); p.set(z); let rz = 0; for (let i = 0; i < n; i++) rz += r[i] * z[i];
  const tol = 1e-9 * bn, maxIt = Math.max(200, Math.min(20000, 4 * Math.sqrt(n) * 10)); let it = 0, rn = bn;
  for (; it < maxIt; it++) {
    mul(p, q); let pq = 0; for (let i = 0; i < n; i++) pq += p[i] * q[i]; if (!(pq > 0)) break;
    const a = rz / pq; rn = 0; for (let i = 0; i < n; i++) { x[i] += a * p[i]; r[i] -= a * q[i]; rn += r[i] * r[i]; } rn = Math.sqrt(rn);
    if (rn < tol) { it++; break; }
    prec(r, z); let rz2 = 0; for (let i = 0; i < n; i++) rz2 += r[i] * z[i]; const be = rz2 / rz; rz = rz2;
    for (let i = 0; i < n; i++) p[i] = z[i] + be * p[i];
  }
  return { iterations: it, residual: rn / bn };
}

// ---------------------------------------------------------------- the map as a picture

/** Turbo-like ramp from blue (0) through green and yellow to red (1). */
export function ramp(u: number): [number, number, number] {
  const t = Math.max(0, Math.min(1, u));
  const stops: [number, number, number, number][] = [[0, 48, 18, 160], [0.25, 30, 136, 229], [0.5, 46, 200, 110], [0.75, 245, 200, 40], [1, 205, 30, 30]];
  for (let i = 1; i < stops.length; i++) if (t <= stops[i][0]) { const a = stops[i - 1], b = stops[i]; const f = (t - a[0]) / (b[0] - a[0]); return [Math.round(a[1] + (b[1] - a[1]) * f), Math.round(a[2] + (b[2] - a[2]) * f), Math.round(a[3] + (b[3] - a[3]) * f)]; }
  return [205, 30, 30];
}

/** The layer a map of the result shows best: the one with the most of the net's copper. */
export function irBestLayer(res: IrResult): string | null {
  let best: string | null = null, most = -1;
  for (const mp of res.maps) {
    let n = 0; for (const v of mp.drop) if (isFinite(v)) n += mp.h * mp.h;
    for (const sg of res.segments) if (sg.layer === mp.layer) n += Math.hypot(sg.x2 - sg.x1, sg.y2 - sg.y1) * sg.w;
    if (n > most) { most = n; best = mp.layer; }
  }
  return best;
}

/** The range a map's colours span: the drop over every layer (so the layers compare), the density up to its 99.5th percentile. */
export function irRange(res: IrResult, what: "drop" | "density"): [number, number] {
  let lo = Infinity, hi = -Infinity; const all: number[] = [];
  for (const mp of res.maps) for (const v of what === "drop" ? mp.drop : mp.j) if (isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; if (what === "density") all.push(v); }
  for (const sg of res.segments) { const vs = what === "drop" ? [sg.mv1, sg.mv2] : [sg.j]; for (const v of vs) if (isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; if (what === "density") all.push(v); } }
  if (!isFinite(lo)) return [0, 0];
  if (what === "density") { all.sort((p, q) => p - q); return [0, all[Math.floor(all.length * 0.995)] || hi]; }
  return [Math.min(0, lo), hi];
}

/** One layer's drop (or current density) as SVG: cells as rectangles, run-length per row in `buckets` colours, the
 *  narrow tracks as strokes coloured by their middle, the board outline and the loads, with a scale. */
export function irMapSvg(res: IrResult, layer: string, what: "drop" | "density" = "drop", opts: { width?: number; outline?: Pt[][]; buckets?: number } = {}): string {
  const mp = res.maps.find((q) => q.layer === layer) || res.maps[0]; if (!mp) return "";
  const vals = what === "drop" ? mp.drop : mp.j; const [lo, hi] = irRange(res, what);
  if (!(hi > lo) && hi === 0 && lo === 0 && !res.segments.length) return "";
  const nb = opts.buckets || 24; const span = hi - lo || 1;
  // the frame: the outline when given, else the grid
  let fx0 = mp.x0, fy0 = mp.y0, fx1 = mp.x0 + mp.nx * mp.h, fy1 = mp.y0 + mp.ny * mp.h;
  if (opts.outline && opts.outline.length) { fx0 = fy0 = Infinity; fx1 = fy1 = -Infinity; for (const r of opts.outline) for (const q of r) { fx0 = Math.min(fx0, q[0]); fy0 = Math.min(fy0, q[1]); fx1 = Math.max(fx1, q[0]); fy1 = Math.max(fy1, q[1]); } }
  const pad = 1; fx0 -= pad; fy0 -= pad; fx1 += pad; fy1 += pad;
  const px = opts.width || 900; const sc = px / (fx1 - fx0); const legend = 76; const gh = (fy1 - fy0) * sc; const H = Math.max(gh, 160);
  const X = (x: number) => ((x - fx0) * sc).toFixed(1), Y = (y: number) => ((y - fy0) * sc).toFixed(1);
  const colour = (v: number) => { const [r, g, b] = ramp((Math.min(nb - 1, Math.max(0, Math.floor((v - lo) / span * nb))) + 0.5) / nb); return `rgb(${r},${g},${b})`; };
  // merge cells into blocks so a big board stays a small picture
  const k = Math.max(1, Math.ceil(Math.max(mp.nx, mp.ny) / 400));
  const rects: string[] = [];
  for (let j = 0; j < mp.ny; j += k) {
    let run: { b: number; i0: number; v: number } | null = null;
    const flush = (i: number) => { if (!run) return; rects.push(`<rect x="${X(mp.x0 + run.i0 * mp.h)}" y="${Y(mp.y0 + j * mp.h)}" width="${((i - run.i0) * mp.h * sc + 0.6).toFixed(1)}" height="${(k * mp.h * sc + 0.6).toFixed(1)}" fill="${colour(run.v)}"/>`); run = null; };
    for (let i = 0; i < mp.nx; i += k) {
      let v = NaN; for (let dj = 0; dj < k && j + dj < mp.ny; dj++) for (let di = 0; di < k && i + di < mp.nx; di++) { const q = vals[(j + dj) * mp.nx + i + di]; if (isFinite(q) && !(q <= v)) v = q; }
      if (!isFinite(v)) { flush(i); continue; }
      const bk = Math.min(nb - 1, Math.max(0, Math.floor((v - lo) / span * nb)));
      if (run && run.b !== bk) flush(i); if (!run) run = { b: bk, i0: i, v };
    }
    flush(mp.nx);
  }
  const segs = res.segments.filter((sg) => sg.layer === mp.layer).map((sg) => `<line x1="${X(sg.x1)}" y1="${Y(sg.y1)}" x2="${X(sg.x2)}" y2="${Y(sg.y2)}" stroke="${colour(what === "drop" ? (sg.mv1 + sg.mv2) / 2 : sg.j)}" stroke-width="${Math.max(1.5, sg.w * sc).toFixed(1)}" stroke-linecap="round"/>`).join("");
  const outline = (opts.outline || []).map((r) => `<path d="M${r.map((q) => `${X(q[0])},${Y(q[1])}`).join("L")}Z" fill="none" stroke="#9a9a9a" stroke-width="1"/>`).join("");
  const stops = Array.from({ length: 11 }, (_, i) => { const [r, g, b] = ramp(1 - i / 10); return `<stop offset="${i / 10}" stop-color="rgb(${r},${g},${b})"/>`; }).join("");
  const unit = what === "drop" ? "mV" : "A/mm²"; const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));
  const marks = res.loads.filter((l) => isFinite(l.drop_mv)).map((l) => `<circle cx="${X(l.at[0])}" cy="${Y(l.at[1])}" r="4" fill="none" stroke="#fff" stroke-width="1.5"/>`).join("");
  const title = `${res.net} ${what === "drop" ? "voltage drop" : "current density"}, ${mp.layer}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${(px + legend).toFixed(0)}" height="${H.toFixed(0)}" viewBox="0 0 ${(px + legend).toFixed(0)} ${H.toFixed(0)}" font-family="sans-serif" font-size="11">` +
    `<rect width="100%" height="100%" fill="#111"/>${outline}<g shape-rendering="crispEdges">${rects.join("")}</g>${segs}${marks}` +
    `<text x="6" y="14" fill="#ddd">${title.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</text>` +
    `<defs><linearGradient id="ir-g" x1="0" y1="0" x2="0" y2="1">${stops}</linearGradient></defs>` +
    `<rect x="${px + 12}" y="10" width="14" height="${(H - 30).toFixed(0)}" fill="url(#ir-g)"/>` +
    `<text x="${px + 30}" y="18" fill="#ddd">${fmt(hi)}</text><text x="${px + 30}" y="${(H - 22).toFixed(0)}" fill="#ddd">${fmt(lo)}</text>` +
    `<text x="${px + 12}" y="${(H - 6).toFixed(0)}" fill="#ddd">${unit}</text></svg>`;
}

/** A few sentences for the top of the answer. */
export function irSummary(r: IrResult): string[] {
  const out: string[] = [];
  out.push(`${r.net} at ${r.volts} V from ${r.source.join(", ")}, ${r.current} A to ${r.loads.length} load pin${r.loads.length === 1 ? "" : "s"}.`);
  if (r.worst) out.push(`Worst load: ${r.worst.pad} at ${r.worst.volts} V, ${r.worst.drop_mv} mV (${r.worst.drop_pct} %) down.`);
  if (r.peak_density) out.push(`Densest current: ${r.peak_density.a_mm2} A/mm² (${r.peak_density.a_per_mm} A per mm of width) on ${r.peak_density.layer} near (${r.peak_density.at[0]}, ${r.peak_density.at[1]}).`);
  out.push(`${r.power_mw} mW lost in the copper.`);
  return out;
}
