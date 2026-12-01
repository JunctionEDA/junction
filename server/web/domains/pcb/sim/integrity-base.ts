// web/domains/pcb/sim/integrity-base — what the signal and power integrity checks (si-check.ts, ir-drop.ts) read off a
// board, besides the fabrication model (fab/model.ts) they share with the writers and the openEMS model: the
// stackup as heights (every copper and dielectric layer with its thickness, top face down from the top of the board,
// its relative permittivity), the zone fills of each layer as a point index (which net's pour lies under a point),
// which copper layers a via is really joined on, and KiCad's drill depth of a backdrill.  Read-only.
import { type BoardModel, type Footprint, type Pad, type Track, type Via, type ZoneFill, expandLayers } from "../fab/model";
import { PlotLog, geomPrims, padPrims } from "../fab/plot";
import { primPolys } from "../fab/poly";
import { type Prim, type Pt, arcPoints, circlePoints } from "../fab/prims";
import { kid, kids, num, polyPtsOf, str } from "../canvas/sexpr";
import { stackupOf } from "../router/impedance";

export const r2 = (v: number): number => Math.round(v * 100) / 100;
export const r3 = (v: number): number => Math.round(v * 1000) / 1000;
export const bare = (n: string): string => n.replace(/^\//, "");
const GND = /^\/?(GND|AGND|DGND|PGND|GNDA|GNDD|GNDPWR|VSS|EARTH|0)$/i;
export const isGround = (n: string): boolean => GND.test(n) || /^\/?(A|D|P)?GND[_\-A-Z0-9]*$/i.test(n);

// ---------------------------------------------------------------- the stackup as heights

export interface CuLayer { name: string; index: number; t: number; z: number }
export interface DielLayer { name: string; t: number; er: number; z: number; tand: number }
export interface Stack {
  cu: CuLayer[]; diel: DielLayer[];
  /** every layer top to bottom, copper and dielectric */
  items: ({ kind: "cu"; l: CuLayer } | { kind: "diel"; l: DielLayer })[];
  total: number; assumed: boolean;
  /** "F.Cu 0.035, prepreg 0.2 er 4.4, In1.Cu 0.035 …" */
  text: string;
}
const sexprK = { kid: (n: unknown, k: string) => kid(n as SNode, k), kids: (n: unknown, k: string) => kids(n as SNode, k), num: (v: unknown, d: number) => num(v as never, d), str: (v: unknown) => str(v as never) };

/** Board Setup > Physical Stackup (or the usual build for the layer count, as router/impedance.ts assumes it). */
export function boardStack(m: BoardModel): Stack {
  const doc = m.doc as unknown as { stackup?: SNode | null };
  const st = stackupOf(sexprK, m.doc);
  const tand = new Map<string, number>();
  if (doc.stackup) for (const l of kids(doc.stackup, "layer")) { const lt = kid(l, "loss_tangent"); if (lt) tand.set(str(l[1] as never), num(lt[1] as never, 0.02)); }
  const cu: CuLayer[] = [], diel: DielLayer[] = [], items: Stack["items"] = []; let z = 0;
  // the board's copper layers in the stackup's order; a stackup that names layers the board does not have is read as it is
  for (const l of st.layers) {
    if (l.copper) { const c = { name: l.name, index: cu.length, t: l.thickness > 0 ? l.thickness : 0.035, z }; cu.push(c); items.push({ kind: "cu", l: c }); z += c.t; }
    else { const d = { name: l.name, t: l.thickness, er: l.er || 4.4, z, tand: tand.get(l.name) ?? 0.02 }; diel.push(d); items.push({ kind: "diel", l: d }); z += d.t; }
  }
  // the model's copper order is the authority on which layers exist
  if (m.copper.length && (cu.length !== m.copper.length || cu.some((c, i) => c.name !== m.copper[i]))) {
    const keep = cu.filter((c) => m.copper.includes(c.name));
    if (keep.length === m.copper.length) keep.forEach((c, i) => { c.index = i; });
  }
  const text = items.map((it) => (it.kind === "cu" ? `${it.l.name} ${r3(it.l.t)}` : `${it.l.name} ${r3(it.l.t)} er ${it.l.er}`)).join(", ");
  return { cu, diel, items, total: z, assumed: st.assumed, text };
}
export const cuOf = (s: Stack, name: string): CuLayer | null => s.cu.find((c) => c.name === name) || null;

/** Dielectric between two copper layers (the faces that look at each other): thickness and thickness-weighted er. */
export function between(s: Stack, a: string, b: string): { h: number; er: number } {
  const ca = cuOf(s, a), cb = cuOf(s, b); if (!ca || !cb) return { h: 0, er: 4.4 };
  const [top, bot] = ca.z <= cb.z ? [ca, cb] : [cb, ca];
  let h = 0, e = 0;
  for (const d of s.diel) if (d.z >= top.z + top.t - 1e-9 && d.z + d.t <= bot.z + 1e-9) { h += d.t; e += d.t * d.er; }
  return { h, er: h > 0 ? e / h : 4.4 };
}

/** A via barrel's length past copper layer `from` to the far face of copper layer `to` (`from` itself not counted),
 *  and the thickness-weighted er of the dielectric along it: a stub's electrical length. */
export function barrel(s: Stack, from: string, to: string): { len: number; er: number } {
  const a = cuOf(s, from), b = cuOf(s, to); if (!a || !b || a === b) return { len: 0, er: 4.4 };
  const down = b.z > a.z; let len = 0, e = 0, de = 0;
  for (const it of s.items) {
    const z0 = it.l.z, z1 = it.l.z + it.l.t;
    const inside = down ? z0 >= a.z + a.t - 1e-9 && z1 <= b.z + b.t + 1e-9 : z0 >= b.z - 1e-9 && z1 <= a.z + 1e-9;
    if (!inside) continue; len += it.l.t; if (it.kind === "diel") { e += it.l.t * it.l.er; de += it.l.t; }
  }
  return { len, er: de > 0 ? e / de : 4.4 };
}

/** BOARD_STACKUP::GetDrillDepth( start, end ): from the drilling side's face through `end`'s copper and half the
 *  dielectric past it, as KiCad writes a backdrill's depth (and the "stub" of its drill file comments). */
export function drillDepth(s: Stack, start: string, end: string): number {
  const fromTop = (cuOf(s, start)?.z ?? 0) <= (cuOf(s, end)?.z ?? 0);
  const list = fromTop ? s.items : s.items.slice().reverse();
  let total = 0, half = false;
  for (const it of list) {
    total += half ? it.l.t / 2 : it.l.t;
    if (half) return total;
    if (it.kind === "cu" && it.l.name === end) half = true;
  }
  return total;
}

// ---------------------------------------------------------------- which pour lies under a point

interface Ring { net: string; pts: Pt[]; x0: number; y0: number; x1: number; y1: number; rows: Map<number, number[]> }
const ROW = 0.5;
/** The zone fills of one copper layer, indexed for "whose copper is at (x, y)" (even-odd on KiCad's fractured outlines). */
export class FillIndex {
  private rings: Ring[] = [];
  constructor(fills: ZoneFill[]) {
    for (const f of fills) {
      if (!f.net || f.pts.length < 3) continue;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of f.pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      const rows = new Map<number, number[]>(); const n = f.pts.length;
      for (let i = 0; i < n; i++) {
        const a = f.pts[i], b = f.pts[(i + 1) % n]; const lo = Math.floor(Math.min(a[1], b[1]) / ROW), hi = Math.floor(Math.max(a[1], b[1]) / ROW);
        for (let r = lo; r <= hi; r++) { const l = rows.get(r); if (l) l.push(i); else rows.set(r, [i]); }
      }
      this.rings.push({ net: f.net, pts: f.pts, x0, y0, x1, y1, rows });
    }
  }
  get empty(): boolean { return !this.rings.length; }
  /** The net whose fill covers the point, "" when none does. */
  netAt(x: number, y: number): string {
    for (const r of this.rings) {
      if (x < r.x0 || x > r.x1 || y < r.y0 || y > r.y1) continue;
      const edges = r.rows.get(Math.floor(y / ROW)); if (!edges) continue;
      let c = false; const p = r.pts, n = p.length;
      for (const i of edges) { const a = p[i], b = p[(i + 1) % n]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c; }
      if (c) return r.net;
    }
    return "";
  }
  nets(): Set<string> { return new Set(this.rings.map((r) => r.net)); }
}
export function fillIndexes(m: BoardModel): Map<string, FillIndex> {
  const out = new Map<string, FillIndex>();
  for (const l of m.copper) out.set(l, new FillIndex(m.fills.filter((f) => f.layer === l)));
  return out;
}

// ---------------------------------------------------------------- tracks, pads and the layers a via is joined on

/** The point of a track (or a track arc) at fraction u of its length, and its direction there. */
export function trackAt(t: Track, u: number): { x: number; y: number; dx: number; dy: number } {
  if (t.arc) {
    const a = t.arc; let sweep = a.a1 - a.a0;
    // the canvas's convention: anticlockwise (acw) runs a0 -> a1 decreasing on screen
    if (a.acw) { while (sweep > 0) sweep -= 2 * Math.PI; } else { while (sweep < 0) sweep += 2 * Math.PI; }
    const ang = a.a0 + sweep * u; const s = sweep >= 0 ? 1 : -1;
    return { x: a.cx + a.r * Math.cos(ang), y: a.cy + a.r * Math.sin(ang), dx: -Math.sin(ang) * s, dy: Math.cos(ang) * s };
  }
  const L = Math.hypot(t.x2 - t.x1, t.y2 - t.y1) || 1;
  return { x: t.x1 + (t.x2 - t.x1) * u, y: t.y1 + (t.y2 - t.y1) * u, dx: (t.x2 - t.x1) / L, dy: (t.y2 - t.y1) / L };
}
export function trackLength(t: Track): number {
  if (!t.arc) return Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
  let s = 0; let p = trackAt(t, 0); for (let i = 1; i <= 48; i++) { const q = trackAt(t, i / 48); s += Math.hypot(q.x - p.x, q.y - p.y); p = q; } return s;
}

/** Distance from a point to a track's centre line. */
export function distToTrack(t: Track, x: number, y: number): number {
  if (t.arc) { let best = Infinity, p = trackAt(t, 0); for (let i = 1; i <= 48; i++) { const q = trackAt(t, i / 48); best = Math.min(best, segDist(p.x, p.y, q.x, q.y, x, y)); p = q; } return best; }
  return segDist(t.x1, t.y1, t.x2, t.y2, x, y);
}
/** The point of a track (or track arc) nearest to (x, y): its fraction u along the track, the point and the distance
 *  from the centre line. */
export function nearestOnTrack(t: Track, x: number, y: number): { u: number; x: number; y: number; d: number } {
  if (!t.arc) {
    const vx = t.x2 - t.x1, vy = t.y2 - t.y1, L2 = vx * vx + vy * vy;
    const u = L2 > 0 ? Math.max(0, Math.min(1, ((x - t.x1) * vx + (y - t.y1) * vy) / L2)) : 0;
    const px = t.x1 + vx * u, py = t.y1 + vy * u; return { u, x: px, y: py, d: Math.hypot(px - x, py - y) };
  }
  // an arc: the nearest of 96 samples, then a golden-section search between its neighbours
  let bu = 0, bd = Infinity;
  for (let i = 0; i <= 96; i++) { const p = trackAt(t, i / 96); const d = Math.hypot(p.x - x, p.y - y); if (d < bd) { bd = d; bu = i / 96; } }
  let lo = Math.max(0, bu - 1 / 96), hi = Math.min(1, bu + 1 / 96); const gr = (Math.sqrt(5) - 1) / 2;
  const dAt = (u: number) => { const p = trackAt(t, u); return Math.hypot(p.x - x, p.y - y); };
  for (let k = 0; k < 40; k++) { const a = hi - gr * (hi - lo), b = lo + gr * (hi - lo); if (dAt(a) < dAt(b)) hi = b; else lo = a; }
  const u = (lo + hi) / 2, p = trackAt(t, u); return { u, x: p.x, y: p.y, d: Math.hypot(p.x - x, p.y - y) };
}
function segDist(x1: number, y1: number, x2: number, y2: number, x: number, y: number): number {
  const vx = x2 - x1, vy = y2 - y1; const L2 = vx * vx + vy * vy;
  const u = L2 > 0 ? Math.max(0, Math.min(1, ((x - x1) * vx + (y - y1) * vy) / L2)) : 0;
  return Math.hypot(x1 + vx * u - x, y1 + vy * u - y);
}

/** A pad's copper on a layer as polygons (none when the pad is not on that layer). */
export function padPolys(pad: Pad, layer: string, m: BoardModel): Pt[][] {
  if (!pad.layers.has(layer)) return [];
  const out: Prim[] = []; padPrims(pad, layer, m, out);
  return out.filter((p) => !p.clear).flatMap(primPolys);
}
function insideRing(pts: Pt[], x: number, y: number): boolean {
  let c = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const [xi, yi] = pts[i], [xj, yj] = pts[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; }
  return c;
}
export function inPolys(polys: Pt[][], x: number, y: number): boolean { let n = 0; for (const p of polys) if (insideRing(p, x, y)) n++; return n % 2 === 1; }

// ---------------------------------------------------------------- keep-outs and antennas

/** A rule area (keep-out) of the board or of a footprint: its outline, the copper layers it is on, and whether it
 *  keeps zone fills out (a plane voided on purpose: under an antenna, or under an RF feed to reach a deeper reference). */
export interface Keepout { pts: Pt[]; layers: Set<string>; noPour: boolean; noTracks: boolean; box: [number, number, number, number] }
export function keepouts(m: BoardModel): Keepout[] {
  const out: Keepout[] = [];
  const read = (z: SNode, tf: ((x: number, y: number) => Pt) | null): void => {
    const ko = kid(z, "keepout"); if (!ko) return;
    const rule = (k: string): boolean => { const e = kid(ko, k); return !!e && str(e[1]) === "not_allowed"; };
    const one = kid(z, "layer"), many = kid(z, "layers");
    const layers = new Set(expandLayers(one ? [str(one[1])] : many ? many.slice(1).map(str) : ["F.Cu"], m.copper).filter((l) => m.copper.includes(l)));
    for (const poly of kids(z, "polygon") as SNode[]) {
      let pts = polyPtsOf(poly) as Pt[]; if (pts.length < 3) continue; if (tf) pts = pts.map((p) => tf(p[0], p[1]));
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      out.push({ pts, layers, noPour: rule("copperpour"), noTracks: rule("tracks"), box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] });
    }
  };
  for (const item of m.doc.items.values()) if (item.kind === "zone") read(item.node as SNode, null);
  for (const f of m.footprints) for (const z of kids(f.node as SNode, "zone") as SNode[]) read(z, f.tf);
  return out;
}
export const inKeepout = (k: Keepout, x: number, y: number): boolean => x >= k.box[0] && x <= k.box[2] && y >= k.box[1] && y <= k.box[3] && insideRing(k.pts, x, y);

const isCoax = (f: Footprint): boolean => /u\.?fl|sma\b|sma[-_]|ipex|mmcx|mhf|coax|w\.?fl|hirose_u/i.test(f.lib + " " + f.value);
/** A radiating antenna (a chip, PCB trace or wire antenna), not a coax connector or an NFC / wireless-charging loop. */
export const isAntenna = (f: Footprint): boolean => (/^(AE|ANT)\d/i.test(f.ref) || /antenna/i.test(f.lib + " " + f.value)) && !isCoax(f) && !/NFC|RFID|13\.56|QI\b|WPC|LOOP/i.test(f.lib + " " + f.value);

/** Where an antenna radiates: the antenna's own copper (its pads, 0.3 mm round) and every keep-out that clears pours
 *  under it.  No plane belongs there, so a track inside is part of the antenna, not a line over a gap. */
export function antennaAreas(m: BoardModel, kos: Keepout[]): ((x: number, y: number) => boolean) {
  const boxes: [number, number, number, number][] = []; const zones: Keepout[] = [];
  for (const f of m.footprints) {
    if (!isAntenna(f)) continue;
    const pads = f.pads.filter((p) => p.type !== "np_thru_hole");
    for (const p of pads) { const r = Math.max(p.base.w, p.base.h) / 2 + 0.3; boxes.push([p.x - r, p.y - r, p.x + r, p.y + r]); }
    for (const k of kos) if (k.noPour && !zones.includes(k) && (inKeepout(k, f.x, f.y) || pads.some((p) => inKeepout(k, p.x, p.y)))) zones.push(k);
  }
  return (x, y) => boxes.some((b) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]) || zones.some((k) => inKeepout(k, x, y));
}

export interface NetCopper {
  tracks: Map<string, Track[]>; pads: Map<string, Pad[]>; vias: Map<string, Via[]>;
}
export function netCopper(m: BoardModel): NetCopper {
  const tracks = new Map<string, Track[]>(), pads = new Map<string, Pad[]>(), vias = new Map<string, Via[]>();
  const push = <T>(mp: Map<string, T[]>, k: string, v: T) => { const l = mp.get(k); if (l) l.push(v); else mp.set(k, [v]); };
  for (const t of m.tracks) if (t.net) push(tracks, t.net, t);
  for (const f of m.footprints) for (const p of f.pads) if (p.net) push(pads, p.net, p);
  for (const v of m.vias) if (v.net) push(vias, v.net, v);
  return { tracks, pads, vias };
}

/** The copper layers a via (or a plated hole at x, y) is joined on: a track of its net ending on it (or passing
 *  over it), a pad of its net under it, or its net's pour covering it. */
export function joinedLayers(m: BoardModel, nc: NetCopper, fills: Map<string, FillIndex>, net: string, x: number, y: number, r: number, span: string[]): Set<string> {
  const out = new Set<string>();
  for (const t of nc.tracks.get(net) || []) if (span.includes(t.layer) && distToTrack(t, x, y) <= r + t.w / 2 + 1e-4) out.add(t.layer);
  for (const p of nc.pads.get(net) || []) for (const l of span) if (!out.has(l) && p.layers.has(l) && (Math.hypot(p.x - x, p.y - y) < 1e-3 || inPolys(padPolys(p, l, m), x, y))) out.add(l);
  for (const l of span) {
    if (out.has(l)) continue; const fi = fills.get(l); if (!fi) continue;
    // the pour round the hole (its own pad's ring is inside the fill's knockout, so look just past the ring)
    let hits = 0; for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4; if (fi.netAt(x + Math.cos(a) * (r + 0.05), y + Math.sin(a) * (r + 0.05)) === net) hits++; }
    if (hits >= 2) out.add(l);
  }
  return out;
}

/** (backdrill (size s) (layers start end)) and (tertiary_drill …) on a via or pad node. */
export interface Backdrill { key: "backdrill" | "tertiary_drill"; size: number; start: string; end: string }
export function backdrillsOf(node: SNode | null | undefined): Backdrill[] {
  const out: Backdrill[] = []; if (!node) return out;
  for (const key of ["backdrill", "tertiary_drill"] as const) {
    const d = kid(node, key); if (!d) continue; const ls = kid(d, "layers"), s = kid(d, "size");
    const size = s ? num(s[1] as never, 0) : 0, start = ls ? str(ls[1] as never) : "", end = ls ? str(ls[2] as never) : "";
    if (start && end && size > 0) out.push({ key, size, start, end });
  }
  return out;
}
export const viaNodeOf = (m: BoardModel, v: Via): SNode | null => (v.id ? ((m.doc.items.get(v.id) || { node: null }).node as SNode | null) : null);

/** The board's Edge.Cuts drawings as polylines, for drawing the outline under a map. */
export function edgeLines(m: BoardModel): Pt[][] {
  const prims: Prim[] = [], knock: Prim[] = []; const log = new PlotLog();
  for (const it of m.doc.items.values()) {
    if (it.kind === "footprint" || it.kind === "zone") continue;
    for (const g of it.geom) if (g.layer === "Edge.Cuts" && g.t !== "text") geomPrims(Object.assign({}, g, { dash: false, w: 0.001, fill: null }) as KGeom, prims, knock, log);
  }
  const out: Pt[][] = [];
  for (const p of prims) {
    if (p.k === "seg") out.push([[p.x1, p.y1], [p.x2, p.y2]]);
    else if (p.k === "arc") out.push(arcPoints(p.cx, p.cy, p.r, p.a0, p.a1, p.acw, 0.02));
    else if (p.k === "circle") { const c = circlePoints(p.x, p.y, p.d / 2, 0.02); out.push(c.concat([c[0]])); }
    else if (p.k === "region") out.push(p.pts.concat([p.pts[0]]));
  }
  return out;
}
