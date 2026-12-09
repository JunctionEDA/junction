// keepout-layer.ts — shapes as keep-outs, Altium's Keep-Out layer (Junction).
//
// Name a user layer "Keep-Out" in Board Setup > Board Editor Layers and every graphic shape drawn on it keeps
// copper out of the shape on every copper layer: tracks, vias, pads and copper pours.  A rectangle, a circle or a
// polygon keeps copper out of its whole area (filled or not); a line, an arc or a curve is a barrier as wide as its
// stroke.  "F.Keep-Out" / "Top Keep-Out" limits the layer to the front copper, "B.Keep-Out" / "Bottom Keep-Out" to
// the back, "In1.Cu Keep-Out" to that one layer.  The name is part of the board file, so the setting travels with
// the board and every engine reads it the same way: the DRC (items_not_allowed), the interactive router, the
// autorouter and the zone filler all treat these shapes like rule areas that allow none of those.
//
// Pure: it reads the board's items and layer names and returns polygons.  Lengths are in mm.
import { isList, kid, kids, num, str, atOf } from "./sexpr";

type Pt = [number, number];
type Node = unknown[];
export interface KeepoutShape {
  /** the shape's item id (a footprint's id for a shape inside a footprint) */
  id: string;
  /** the keep-out layer it is on ("User.9") and the copper layers it keeps clear */
  layer: string; layers: Set<string>;
  /** the area it keeps clear: a closed polygon */
  pts: Pt[];
  /** "area" for a rectangle, circle or polygon; "barrier" for a line, arc or curve */
  what: "area" | "barrier";
  /** a footprint's shape: the footprint's own pads are not kept out */
  fpId?: string;
}
interface Item { id: string; kind: string; node: Node }
interface DocLike { items: Map<string, Item> | Iterable<[string, Item]>; layers?: Map<string, { userName?: string }>; copper?: string[] }

const KO = /^keep[\s_-]?outs?(?:\s+layer)?$/i;
/**
 * The copper layers a user layer keeps clear, from its user name: "Keep-Out" (any spelling: Keepout, Keep Out,
 * KEEP_OUT) is every copper layer; "F."/"Top" or "B."/"Bottom" before it one side; a copper layer's name before it
 * that layer.  Null when the layer is not a keep-out layer.
 */
export function keepoutTargets(userName: string, copper: readonly string[]): string[] | null {
  const n = userName.trim(); if (!n) return null;
  if (KO.test(n)) return copper.slice();
  const m = /^(.+?)[\s._-]+(keep[\s_-]?outs?(?:\s+layer)?)$/i.exec(n); if (!m || !KO.test(m[2])) return null;
  const side = m[1].trim(), lower = side.toLowerCase();
  if (lower === "f" || lower === "top" || lower === "front") return copper.includes("F.Cu") ? ["F.Cu"] : [];
  if (lower === "b" || lower === "bottom" || lower === "back") return copper.includes("B.Cu") ? ["B.Cu"] : [];
  const cu = copper.find((c) => c.toLowerCase() === lower || c.toLowerCase() === lower + ".cu");
  return cu ? [cu] : null;
}
/** The board's keep-out layers: layer name → the copper layers it keeps clear. */
export function keepoutLayers(doc: DocLike): Map<string, string[]> {
  const out = new Map<string, string[]>(); if (!doc.layers) return out;
  const copper = doc.copper && doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"];
  for (const [name, l] of doc.layers) { if (/\.Cu$/.test(name)) continue; const t = l && l.userName ? keepoutTargets(l.userName, copper) : null; if (t && t.length) out.set(name, t); }
  return out;
}

const pt = (n: Node, k: string): Pt | null => { const c = kid(n, k); return c ? [num(c[1]), num(c[2])] : null; };
const ptsOf = (n: Node): Pt[] => { const p = kid(n, "pts"); return p ? kids(p, "xy").map((x) => [num(x[1]), num(x[2])] as Pt) : []; };
function arcCentre(a: Pt, m: Pt, b: Pt): Pt | null {
  const d = 2 * (a[0] * (m[1] - b[1]) + m[0] * (b[1] - a[1]) + b[0] * (a[1] - m[1])); if (Math.abs(d) < 1e-12) return null;
  const s = (p: Pt) => p[0] * p[0] + p[1] * p[1];
  return [(s(a) * (m[1] - b[1]) + s(m) * (b[1] - a[1]) + s(b) * (a[1] - m[1])) / d, (s(a) * (b[0] - m[0]) + s(m) * (a[0] - b[0]) + s(b) * (m[0] - a[0])) / d];
}
/** Points along a circle's arc, about every 0.1 mm (16 to 128 of them for a whole circle). */
function arcPts(c: Pt, r: number, a0: number, sweep: number): Pt[] {
  const n = Math.max(4, Math.min(128, Math.ceil(Math.abs(sweep) * r / 0.1), Math.ceil(Math.abs(sweep) / (2 * Math.PI) * 128)));
  const out: Pt[] = []; for (let i = 0; i <= n; i++) { const t = a0 + (sweep * i) / n; out.push([c[0] + r * Math.cos(t), c[1] + r * Math.sin(t)]); } return out;
}
/** A polyline as a band of its stroke width (each piece a quad), for a barrier. */
function band(path: Pt[], w: number): Pt[][] {
  const h = Math.max(w, 0.01) / 2, out: Pt[][] = [];
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy); if (l < 1e-9) continue;
    const ux = dx / l * h, uy = dy / l * h;   // along, grown by the half width at both ends (a round cap, roughly)
    out.push([[a[0] - ux - uy, a[1] - uy + ux], [b[0] + ux - uy, b[1] + uy + ux], [b[0] + ux + uy, b[1] + uy - ux], [a[0] - ux + uy, a[1] - uy - ux]]);
  }
  return out;
}
/** One graphic shape's keep-out polygons in its own coordinates: an area, or the bands of a barrier. */
export function shapePolys(n: Node): { what: "area" | "barrier"; polys: Pt[][] } | null {
  const head = String(n[0]).replace(/^(gr|fp)_/, ""); const st = kid(n, "stroke"), sw = st ? kid(st, "width") : kid(n, "width"); const w = sw ? num(sw[1], 0) : 0;
  switch (head) {
    case "rect": { const a = pt(n, "start"), b = pt(n, "end"); if (!a || !b) return null; return { what: "area", polys: [[[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]]] }; }
    case "circle": { const c = pt(n, "center"), e = pt(n, "end"); if (!c || !e) return null; const r = Math.hypot(e[0] - c[0], e[1] - c[1]); if (r <= 0) return null; const p = arcPts(c, r, 0, 2 * Math.PI); p.pop(); return { what: "area", polys: [p] }; }
    case "poly": { const p = ptsOf(n); return p.length >= 3 ? { what: "area", polys: [p] } : null; }
    case "line": { const a = pt(n, "start"), b = pt(n, "end"); return a && b ? { what: "barrier", polys: band([a, b], w) } : null; }
    case "arc": {
      let a = pt(n, "start"), b = pt(n, "end"); const m = pt(n, "mid"); if (!a || !m || !b) return null;
      let c = arcCentre(a, m, b); if (!c) return { what: "barrier", polys: band([a, b], w) };
      const ang = (p: Pt) => Math.atan2(p[1] - c![1], p[0] - c![0]);
      const norm = (x: number) => ((x % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
      const sweepOf = (p: Pt, q: Pt) => { const s0 = norm(ang(q) - ang(p)); return norm(ang(m) - ang(p)) > s0 ? s0 - 2 * Math.PI : s0; };   // the way through the midpoint
      if (sweepOf(a, b) < 0) { [a, b] = [b, a]; c = arcCentre(a, m, b)!; }   // KiCad keeps an arc running the positive way (EDA_SHAPE::SetArcGeometry)
      const a0 = ang(a), sweep = sweepOf(a, b);
      return { what: "barrier", polys: band(arcPts(c, Math.hypot(a[0] - c[0], a[1] - c[1]), a0, sweep), w) };
    }
    case "curve": {
      const p = ptsOf(n); if (p.length !== 4) return null; const path: Pt[] = [];
      for (let i = 0; i <= 24; i++) { const t = i / 24, u = 1 - t; path.push([u * u * u * p[0][0] + 3 * u * u * t * p[1][0] + 3 * u * t * t * p[2][0] + t * t * t * p[3][0], u * u * u * p[0][1] + 3 * u * u * t * p[1][1] + 3 * u * t * t * p[2][1] + t * t * t * p[3][1]]); }
      return { what: "barrier", polys: band(path, w) };
    }
  }
  return null;
}
/**
 * One graphic shape on a copper layer as the copper it is, in its own coordinates: the bands of its stroke round its
 * outline (a rectangle, circle or polygon closed), and, when it is filled (solid or hatched), its area too.  The
 * desktop twin is ar_model.cpp copperPolys.
 */
export function copperPolys(n: Node): Pt[][] | null {
  const g = shapePolys(n); if (!g) return null;
  if (g.what === "barrier") return g.polys;
  const st = kid(n, "stroke"), sw = st ? kid(st, "width") : kid(n, "width"); const w = sw ? num(sw[1], 0) : 0;
  const fl = kid(n, "fill"); const ft = fl && (isList(fl[1]) ? kid(fl, "type") : fl); const filled = !!ft && ["yes", "solid", "hatch", "reverse_hatch", "cross_hatch"].includes(str(ft[1]));
  const ring = g.polys[0]; const out = band([...ring, ring[0]], w); if (filled) out.unshift(ring); return out;
}
export const SHAPE_HEADS = new Set(["rect", "circle", "poly", "line", "arc", "curve"]);
/** Every keep-out shape of the board, as polygons in board coordinates (the shapes of footprints included). */
export function keepoutShapes(doc: DocLike): KeepoutShape[] {
  const layers = keepoutLayers(doc); if (!layers.size) return [];
  const out: KeepoutShape[] = [];
  const take = (n: Node, id: string, tf: ((p: Pt) => Pt) | null, fpId?: string): void => {
    const lc = kid(n, "layer"); const layer = lc ? str(lc[1]) : ""; const targets = layers.get(layer); if (!targets) return;
    const g = shapePolys(n); if (!g) return;
    for (const poly of g.polys) out.push({ id, layer, layers: new Set(targets), pts: tf ? poly.map(tf) : poly, what: g.what, ...(fpId ? { fpId } : {}) });
  };
  const items = doc.items instanceof Map ? doc.items.values() : Array.from(doc.items as Iterable<[string, Item]>, (e) => e[1]);
  for (const it of items) {
    const head = String(it.kind || "");
    if (head.startsWith("gr_") && SHAPE_HEADS.has(head.slice(3))) take(it.node, it.id, null);
    else if (head === "footprint") {
      const [fx, fy, frot] = atOf(it.node); const r = (-frot * Math.PI) / 180, cs = Math.cos(r), sn = Math.sin(r);
      const tf = (p: Pt): Pt => [fx + p[0] * cs - p[1] * sn, fy + p[0] * sn + p[1] * cs];
      for (const g of it.node) if (isList(g) && typeof g[0] === "string" && g[0].startsWith("fp_") && SHAPE_HEADS.has(g[0].slice(3))) take(g as Node, it.id, tf, it.id);
    }
  }
  return out;
}

/** What a keep-out layer keeps clear, in a request: every copper layer, one side, or one copper layer. */
export type KeepoutTarget = "all" | "top" | "bottom" | string;
const targetName = (t: KeepoutTarget): string => (t === "all" ? "Keep-Out" : t === "top" ? "F.Keep-Out" : t === "bottom" ? "B.Keep-Out" : `${t} Keep-Out`);
const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));
/**
 * The keep-out layer for `target`: an existing one that keeps exactly those copper layers clear, else a new user
 * layer (the first free User.N) named for it.  `add` is the user layer to add to the board's layer list, or null.
 */
export function keepoutLayerFor(doc: DocLike, target: KeepoutTarget): { layer: string; add: { name: string; n: number; userName: string } | null } | { error: string } {
  const copper = doc.copper && doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"];
  const want = target === "all" ? copper.slice() : target === "top" ? ["F.Cu"] : target === "bottom" ? ["B.Cu"] : copper.includes(target) ? [target] : null;
  if (!want) return { error: `"${target}" is not a copper layer of the board (${copper.join(", ")}); give all, top, bottom or one of those` };
  for (const [name, t] of keepoutLayers(doc)) if (sameSet(t, want)) return { layer: name, add: null };
  const used = new Set(doc.layers ? Array.from(doc.layers.keys()) : []);
  for (let n = 1; n <= 45; n++) { const name = `User.${n}`; if (!used.has(name)) return { layer: name, add: { name, n, userName: targetName(target) } }; }
  return { error: "the board has no free user layer left for a keep-out layer" };
}
