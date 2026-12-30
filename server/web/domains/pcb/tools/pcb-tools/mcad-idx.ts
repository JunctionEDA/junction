// pcb-tools/mcad-idx.ts — incremental board exchange with MCAD tools in the ProStep iViP ECAD/MCAD collaboration
// format (IDX, "EDMD"): the board's mechanical view (outline with its thickness, cutouts, mounting and other large
// holes, components with their place, side, outline and height, and keep-out areas) is sent once as a baseline;
// after that only what changed goes back and forth as proposals, and each side answers a proposal by accepting or
// rejecting each change, so neither side has to re-import the whole board.
//
// The model is kept in board coordinates (mm, Y down, as the .kicad_pcb).  The writer turns it into IDX (Y up, a
// part's outline in its own frame with the placement as the instance transformation); the reader is tolerant: it
// matches elements by local name, so it reads both namespace-qualified and plain files, IDX 3.x (geometryType on the
// item) and 4.x (ItemType assembly/single with geometryType on the definition), curves as PolyLine, CircleCenter,
// Circle3Point, Arc and CompositeCurve, and lengths in mm, inch, mil or micrometre.
//
// The exchange state (the baseline as both sides last agreed it, and the proposal waiting for an answer) is kept in
// the project file under junction.mcad_exchange, so a later export sends only what changed since.
import type { BoardDoc, PcbChange, Pt } from "./types";
import { addedChange, removedChange, replacedChange } from "./changes";
import { arcPoints } from "./distances";
import { chainLoops, edgeShapes } from "./drc";
import { flipFootprintNode, rotateFootprintNode, setFootprintAt } from "./footprint";
import { statedHeight } from "./mcad-heights";
import { padsOf } from "./route-geom";
import { K } from "./state";
import { clone, isList, norm180 } from "./util";
import { parseAreaName } from "./rigid-flex";

// ---------------------------------------------------------------- the model

export type IdxKind = "board" | "cutout" | "component" | "hole" | "keepout";
export type KeepoutType = "component" | "route" | "via" | "other";
/** One mechanical item.  Coordinates in mm on the board (Y down); a component's outline is in its own frame. */
export interface IdxItem {
  key: string; kind: IdxKind; name: string;
  poly?: Pt[];                                     // board, cutout, keepout: board coordinates; component: its own frame
  x?: number; y?: number; rot?: number; side?: "top" | "bottom";   // component and hole place
  height?: number; heightGuess?: boolean; pkg?: string;             // component
  heightFrom?: "model"; heightWas?: number;        // component: its 3D model gave the height; the estimate sent before that was known
  d?: number; plated?: boolean; owner?: string;    // hole: diameter, plated, the footprint it belongs to
  keepout?: KeepoutType; z0?: number; z1?: number; // keepout: what it keeps out, and its height band (board top = 0)
  thickness?: number;                              // board
}
/** inbox: a proposal an MCAD add-in (Fusion 360, FreeCAD) or the Onshape link sent to Junction, kept until someone here
 *  takes or rejects it; doc: the board it is about (its document id), when a project has several. */
export interface IdxInbox { file: string; date: string; from: string; by?: string; doc?: string; changes: number; idx: string }
/** What became of a proposal of the live Onshape link, kept for its next sync: the add-ins get a response file, Onshape hears it there (mcp/onshape-sync.ts).  file, date and from are the inbox's. */
export interface IdxAnswer { file: string; date: string; from: string; decided: { id: string; key: string; name: string; kind: "added" | "changed" | "removed"; accepted: boolean; comment?: string }[] }
export interface IdxState { version: 1; baseline: { date: string; sequence: number; items: IdxItem[] } | null; pending: { file: string; date: string; items: IdxItem[]; removed: string[] } | null; sequence: number; inbox?: IdxInbox | null; answer?: IdxAnswer | null; reviewed?: IdxAnswer | null }
export const EMPTY_STATE: IdxState = { version: 1, baseline: null, pending: null, sequence: 0 };

const r4 = (v: number): number => { const x = Math.round(v * 1e4) / 1e4; return x === 0 ? 0 : x; };
const rp = (p: Pt): Pt => [r4(p[0]), r4(p[1])];
const area = (P: Pt[]): number => { let a = 0; for (let i = 0; i < P.length; i++) { const p = P[i], q = P[(i + 1) % P.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; };
const centroid = (P: Pt[]): Pt => { let x = 0, y = 0; for (const p of P) { x += p[0]; y += p[1]; } return [x / (P.length || 1), y / (P.length || 1)]; };
function inPoly(p: Pt, P: Pt[]): boolean { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const a = P[i], b = P[j]; if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; }
/** Drop points that lie on the straight line between the points kept beside them (an arc's chord points stay), and edges
 *  shorter than 0.001 mm.  Measured from the last point kept, so a curve given as very many points keeps its shape. */
function simplify(P0: Pt[]): Pt[] {
  const P: Pt[] = []; for (const p of P0) if (!P.length || Math.hypot(P[P.length - 1][0] - p[0], P[P.length - 1][1] - p[1]) > 1e-3) P.push(p);
  while (P.length > 1 && Math.hypot(P[0][0] - P[P.length - 1][0], P[0][1] - P[P.length - 1][1]) <= 1e-3) P.pop();   // a closed polyline ends where it starts
  const n = P.length; if (n < 4) return P.map(rp);
  const off = (a: Pt, b: Pt, c: Pt): boolean => { const cr = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]), l = Math.hypot(c[0] - a[0], c[1] - a[1]) || 1; return Math.abs(cr) / l > 1e-4; };
  let first = 0; while (first < n && !off(P[(first + n - 1) % n], P[first], P[(first + 1) % n])) first++;
  if (first === n) first = 0;
  const out: Pt[] = [rp(P[first])]; let last = first;
  for (let i = first + 1; i < first + n; i++) {
    let keep = i - last > 1000; for (let k = last + 1; k <= i && !keep; k++) keep = off(P[last % n], P[k % n], P[(i + 1) % n]);
    if (keep) { out.push(rp(P[i % n])); last = i; }
  }
  return out.length >= 3 ? out : P.map(rp);
}
const ccw = (P: Pt[]): Pt[] => (area(P) < 0 ? P.slice().reverse() : P.slice());   // Y down: negative area is clockwise on screen

/** The points of a node's (pts …) list, a side that is an arc cut into chords as the outline's own arcs are; an arc that
 *  ends where it starts is a whole circle (KiCad writes round areas so). */
function ringPts(node: SNode | null | undefined): Pt[] {
  const pts = node ? K.kid(node, "pts") : null, out: Pt[] = []; if (!pts) return out;
  for (const c of pts.slice(1)) {
    if (!isList(c)) continue; if (c[0] === "xy") { out.push([K.num(c[1]), K.num(c[2])]); continue; } if (c[0] !== "arc") continue;
    const at = (k: string): Pt | null => { const q = K.kid(c, k); return q ? [K.num(q[1]), K.num(q[2])] : null; }, a = at("start"), m = at("mid"), b = at("end"); if (!a || !m || !b) continue;
    if (dist(a, b) < 1e-6 && dist(a, m) > 1e-6) { const x = (a[0] + m[0]) / 2, y = (a[1] + m[1]) / 2, t = Math.atan2(a[1] - y, a[0] - x); out.push(...arcPoints({ x, y, r: dist(a, m) / 2, a0: t, a1: t, anticlockwise: false }, a, b)); continue; }
    const g = K.arcFrom3(a, m, b); out.push(...(g ? arcPoints(g, a, b) : [a, b]));
  }
  return out;
}
const hasArcs = (node: SNode): boolean => { const pts = K.kid(node, "pts"); return !!pts && pts.some((c) => isList(c) && c[0] === "arc"); };
/** Whether a loop lies inside another one: by its first point that is not on the other's edge (outlines do not cross). */
const inside = (l: Pt[], o: Pt[]): boolean => { const p = l.find((q) => !o.some((a, i) => segD(q, a, o[(i + 1) % o.length]) < 0.01)); return p ? inPoly(p, o) : Math.abs(area(l)) < Math.abs(area(o)); };
/** The board outline and the cutouts inside it, as Edge.Cuts closed loops, with the items each loop is made of. */
export function edgeLoops(doc: BoardDoc): { outline: Pt[] | null; cutouts: Pt[][]; others: Pt[][]; open: boolean; itemsOf: (loop: Pt[]) => string[]; partsOf: (loop: Pt[]) => string[] } {
  const { chains, ids } = edgeShapes(doc);
  // a polygon with round sides: edgeShapes reads its corners only
  for (const it of doc.items.values()) {
    if (it.kind !== "gr_poly" || !hasArcs(it.node) || sideLayer(it.node) !== "Edge.Cuts") continue; const p = ringPts(it.node), at = ids.indexOf(it.id); if (p.length < 3) continue;
    if (at >= 0) chains[at] = p.concat([p[0]]); else { chains.push(p.concat([p[0]])); ids.push(it.id); }
  }
  const { loops, dangling } = chainLoops(chains); let best = -1, bestA = 0;
  loops.forEach((l, i) => { const a = Math.abs(area(l)); if (a > bestA) { bestA = a; best = i; } });
  const outline = best >= 0 ? loops[best] : null;
  // a loop inside the outline is a cutout; one inside a cutout is a piece of board again, and no item of its own
  const depth = (l: Pt[], i: number): number => loops.reduce((d, o, k) => d + (k !== i && inside(l, o) ? 1 : 0), 0);
  const cutouts = outline ? loops.filter((l, i) => i !== best && Math.abs(area(l)) > 1e-3 && inside(l, outline) && depth(l, i) % 2 === 1) : [];
  const others = loops.filter((l, i) => i !== best && outline && !inside(l, outline));   // further boards beside this one
  // an Edge.Cuts item belongs to the loop that runs through its points; a footprint may draw a part of one too
  const drawn = (loop: Pt[], parts: boolean): string[] => {
    const on = (p: Pt): boolean => loop.some((q, i) => { const r = loop[(i + 1) % loop.length]; return segD(p, q, r) < 0.02; });
    const out = new Set<string>();
    chains.forEach((c, i) => { const id = ids[i]; if (!id) return; const it = doc.items.get(id); if (!it || (it.kind === "footprint") !== parts) return; if (c.every(on)) out.add(id); });
    return Array.from(out);
  };
  return { outline, cutouts, others, open: dangling, itemsOf: (l) => drawn(l, false), partsOf: (l) => drawn(l, true) };
}
const sideLayer = (n: SNode): string => { const l = K.kid(n, "layer"); return l ? K.str(l[1]) : ""; };
function segD(p: Pt, a: Pt, b: Pt): number { const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy; const t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0; return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy); }

const refOf = (it: KItem): string => { for (const p of K.kids(it.node, "property")) if (K.str(p[1]) === "Reference") return K.str(p[2]); const t = K.kids(it.node, "fp_text").find((x) => K.str(x[1]) === "reference"); return t ? K.str(t[2]) : String((it as { ref?: string }).ref || ""); };
const sideOf = (node: SNode): "top" | "bottom" => { const l = K.kid(node, "layer"); return l && K.str(l[1]).startsWith("B.") ? "bottom" : "top"; };

/** A footprint's outline in its own frame: its courtyard, else its fabrication outline, else the box round its pads. */
export function localOutline(fp: KItem): Pt[] {
  const n = fp.node, side = sideOf(n);
  for (const want of [side === "bottom" ? "B.CrtYd" : "F.CrtYd", side === "bottom" ? "B.Fab" : "F.Fab"]) {
    const chains: Pt[][] = [];
    for (const g of n) {
      if (!isList(g) || !/^fp_(line|rect|circle|arc|poly|curve)$/.test(g[0] as string)) continue; const l = K.kid(g, "layer"); if (!l || K.str(l[1]) !== want) continue;
      const kind = (g[0] as string).slice(3), P = (k: string): Pt | null => { const q = K.kid(g, k); return q ? [K.num(q[1]), K.num(q[2])] : null; };
      if (kind === "line") { const a = P("start"), b = P("end"); if (a && b) chains.push([a, b]); }
      else if (kind === "rect") { const a = P("start"), b = P("end"); if (a && b) chains.push([a, [b[0], a[1]], b, [a[0], b[1]], a]); }
      else if (kind === "circle") { const c = P("center"), e = P("end"); if (c && e) { const r = Math.hypot(e[0] - c[0], e[1] - c[1]); const pts: Pt[] = []; for (let i = 0; i < 24; i++) pts.push([c[0] + r * Math.cos(i * Math.PI / 12), c[1] + r * Math.sin(i * Math.PI / 12)]); chains.push(pts.concat([pts[0]])); } }
      else if (kind === "arc") { const a = P("start"), m = P("mid"), b = P("end"), c = a && m && b ? K.arcFrom3(a, m, b) : null; if (a && m && b) chains.push(c ? arcPts([c.x, c.y], a, b, m) : [a, b]); }
      else if (kind === "poly") { const pts = K.ptsOf(g) as Pt[]; if (pts.length > 2) chains.push(pts.concat([pts[0]])); }
      else if (kind === "curve") { const pts = K.bezierPts(K.ptsOf(g) as Pt[]) as Pt[]; if (pts.length > 1) chains.push(pts); }
    }
    const { loops } = chainLoops(chains, 0.02); let best: Pt[] | null = null, bestA = 0;
    for (const l of loops) { const a = Math.abs(area(l)); if (a > bestA) { bestA = a; best = l; } }
    if (best && bestA > 0.01) return simplify(ccw(best));
  }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of K.kids(n, "pad")) { const at = K.kid(p, "at"), sz = K.kid(p, "size"); if (!at || !sz) continue; const x = K.num(at[1]), y = K.num(at[2]), w = K.num(sz[1]) / 2, h = K.num(sz[2]) / 2, r = Math.max(w, h); x0 = Math.min(x0, x - r); y0 = Math.min(y0, y - r); x1 = Math.max(x1, x + r); y1 = Math.max(y1, y + r); }
  if (!isFinite(x0)) { x0 = -0.5; y0 = -0.5; x1 = 0.5; y1 = 0.5; }
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map((p) => rp(p as Pt));
}

/** A footprint's height: the one someone gave it (mm), else its 3D model's (mcad-heights.ts realHeights), else a guess from its kind (shown as a guess in the exchange). */
export function heightOf(fp: KItem, heights?: Map<string, number>): { h: number; guess: boolean; from?: "model" } {
  const given = statedHeight(fp); if (given !== null) return { h: given, guess: false };
  const real = heights && heights.get(fp.id); if (real) return { h: real, guess: false, from: "model" };
  const lib = K.str(fp.node[1]).toLowerCase();
  // left out of the parts list and of placement, and no model: a solder jumper, a logo, pads for a cable; nothing is mounted there
  const attr = (K.kid(fp.node, "attr") || []).map(K.str); if (attr.includes("exclude_from_bom") && attr.includes("exclude_from_pos_files") && !K.kid(fp.node, "model")) return { h: 0, guess: true };
  const guess = /mountinghole|testpoint|fiducial|solderjumper|nettie/.test(lib) ? 0 : /usb|rj45|connector|header|pinheader|pinsocket|jst|terminal|barrel/.test(lib) ? 3.5 : /inductor|_l_|crystal|xtal|electrolytic|cp_elec|relay|switch|button|sw_/.test(lib) ? 2.5 : /qfn|dfn|bga|lga|wlcsp/.test(lib) ? 1.0 : /qfp|soic|sop|tssop|ssop|sot|to-|dpak/.test(lib) ? 1.8 : /0201|0402|0603/.test(lib) ? 0.6 : /0805|1206|1210/.test(lib) ? 1.0 : 1.5;
  return { h: guess, guess: true };
}

const isMountingHole = (fp: KItem): boolean => { const pads = K.kids(fp.node, "pad"); return /mountinghole/i.test(K.str(fp.node[1])) || (pads.length > 0 && pads.every((p) => K.str(p[2]) === "np_thru_hole")); };

/** An oblong hole of w x h turned by rot degrees (as a pad is), round at its narrow ends. */
function slotPts(x: number, y: number, w: number, h: number, rot: number): Pt[] {
  const r = Math.min(w, h) / 2, l = Math.max(w, h) / 2 - r, up = h > w ? 90 : 0, t = -(rot + up) * Math.PI / 180, c = Math.cos(t), s = Math.sin(t), P = (u: number, v: number): Pt => [x + u * c - v * s, y + u * s + v * c];
  return arcPts(P(l, 0), P(l, -r), P(l, r), P(l + r, 0)).concat(arcPts(P(-l, 0), P(-l, r), P(-l, -r), P(-l - r, 0)));
}

/** The board's mechanical view: outline, cutouts, components, holes (non-plated, and plated ones of 2 mm or more), keep-outs.
 *  heights: the parts' real heights by footprint id (from their 3D models), taken where a part has no Height field. */
export function idxItems(doc: BoardDoc, o: { thickness?: number; heights?: Map<string, number> } = {}): IdxItem[] {
  const out: IdxItem[] = []; const thickness = o.thickness || Number((doc as { thickness?: number }).thickness) || 1.6;
  const { outline, cutouts } = edgeLoops(doc), rings = (outline ? [outline, ...cutouts] : []).map(simplify);
  // whether a hole (points it covers, and how far it reaches round them) is drilled in the board: one that cuts through the board's edge (castellated), or lies beside the board or in a cutout, is not a hole of its own
  const drills = (P: Pt[], r: number): boolean => !rings.length || P.every((q) => inPoly(q, rings[0]) && !rings.some((l, k) => (k > 0 && inPoly(q, l)) || (r > 0 && l.some((a, i) => segD(q, a, l[(i + 1) % l.length]) < r))));
  if (outline) out.push({ key: "BOARD", kind: "board", name: "Board", poly: simplify(ccw(outline)), thickness: r4(thickness) });
  cutouts.map((c) => simplify(ccw(c))).sort((a, b) => centroid(a)[0] - centroid(b)[0] || centroid(a)[1] - centroid(b)[1])
    .forEach((c, i) => out.push({ key: `CUTOUT_${i + 1}`, kind: "cutout", name: `Cutout ${i + 1}`, poly: c }));
  for (const it of doc.items.values()) {
    if (it.kind === "footprint") {
      const [x, y, rot] = K.atOf(it.node), side = sideOf(it.node), ref = refOf(it), hole = isMountingHole(it);
      if (!hole) { const ht = heightOf(it, o.heights); out.push({ key: it.id, kind: "component", name: ref, x: r4(x), y: r4(y), rot: r4(norm180(rot)), side, height: r4(ht.h), heightGuess: ht.guess || undefined, heightFrom: ht.from, pkg: K.str(it.node[1]), poly: localOutline(it) }); }
      const seen = new Map<string, number>();   // two pads may share a number (a connector's shield): the later ones get ~2, ~3
      for (const p of padsOf(it)) {
        const dr = K.kid(p.node, "drill"); if (!dr || p.type === "smd" || p.type === "connect") continue;
        const size = dr.filter((v, i) => i > 0 && (typeof v === "number" || /^[\d.]+$/.test(String(v)))).map((v) => K.num(v)), d = size[0], d2 = dr.includes("oval") && size[1] > 0 ? size[1] : d, plated = p.type !== "np_thru_hole";
        if (!(d > 0) || (plated && Math.min(d, d2) < 2)) continue;
        const slot = Math.abs(d - d2) > 1e-6 ? simplify(ccw(slotPts(p.x, p.y, d, d2, p.rot))) : null; if (!drills(slot || [[p.x, p.y]], slot ? 0 : d / 2 - 0.01)) continue;
        const base = `${it.id}#${p.number || p.index}${slot ? "~slot" : ""}`, c = (seen.get(base) || 0) + 1; seen.set(base, c);
        const key = c > 1 ? `${base}~${c}` : base, nm = `${ref}${p.number ? "-" + p.number : ""}`;
        if (slot) out.push({ key, kind: "cutout", name: `${nm} slot`, poly: slot, owner: it.id });
        else out.push({ key, kind: "hole", name: nm, x: r4(p.x), y: r4(p.y), d: r4(d), plated, owner: it.id });
      }
    } else if (it.kind === "zone" && K.kid(it.node, "keepout")) {
      const nm = K.kid(it.node, "name"), name = nm ? K.str(nm[1]) : ""; if (parseAreaName(name)) continue;   // rigid-flex areas go to the fab, not the MCAD keep-outs
      const ko = K.kid(it.node, "keepout")!, no = (k: string): boolean => { const e = K.kid(ko, k); return !!e && K.str(e[1]) === "not_allowed"; };
      const poly = ringPts(K.kid(it.node, "polygon")); if (poly.length < 3 || Math.abs(area(poly)) < 1e-3) continue;
      const type: KeepoutType = no("footprints") ? "component" : no("tracks") || no("copperpour") ? "route" : no("vias") ? "via" : "other";
      const lay = K.kid(it.node, "layers") || K.kid(it.node, "layer"); const ls = lay ? lay.slice(1).map(K.str) : [];
      const top = ls.some((l) => l === "F.Cu" || l === "*.Cu" || l === "F&B.Cu"), bot = ls.some((l) => l === "B.Cu" || l === "*.Cu" || l === "F&B.Cu");
      out.push({ key: it.id, kind: "keepout", name: name || `Keepout ${out.filter((x) => x.kind === "keepout").length + 1}`, poly: simplify(ccw(poly)), keepout: type, z0: bot && !top ? -thickness - 25 : top && !bot ? 0 : -thickness - 25, z1: top || !bot ? 25 : -thickness });
    }
  }
  return out;
}

/** What the person should know about the board before it goes out: no closed outline, or things that are left out. */
export function boardNotes(doc: BoardDoc): string[] {
  const L = edgeLoops(doc), out: string[] = [], n = L.others.length;
  if (!L.outline) out.push(L.open ? "The board outline on Edge.Cuts is not closed, so only the parts, holes and keep-outs go out." : "The board has no outline on Edge.Cuts yet, so only the parts, holes and keep-outs go out.");
  else if (L.open) out.push("Some lines on Edge.Cuts do not form a closed shape; they are left out.");
  if (n) out.push(`${n === 1 ? "One more outline lies" : `${n} more outlines lie`} beside the board; only the largest one goes out.`);
  return out;
}

// ---------------------------------------------------------------- arcs, found again from their chords
//
// Outlines travel as points: an arc of the board is there as short chords (0.0001 mm off the arc at most), a circle as
// 48 chords, a round courtyard as 24.  A CAD model wants the arc back: one round face instead of a hundred flat ones.
// The add-ins' cadmath.segments (mcad/junction_mcad/cadmath.py) is the same function, step for step, so both sides find
// the same arcs.

/** A piece of an outline: a line, an arc through m, or a whole circle. */
export type Seg = { k: "line"; a: Pt; b: Pt } | { k: "arc"; a: Pt; m: Pt; b: Pt } | { k: "circle"; c: Pt; r: number };
const ROUNDING = 1e-4;      // the points were rounded to this
const MIN_CHORDS = 4;       // fewer chords say too little to call them an arc
const dist = (a: Pt, b: Pt): number => { const dx = a[0] - b[0], dy = a[1] - b[1]; return Math.sqrt(dx * dx + dy * dy); };
const r6 = (v: number): number => { const x = Math.floor(v * 1e6 + 0.5) / 1e6; return x === 0 ? 0 : x; };

/** A closed outline as lines, arcs and circles, in the outline's own direction.  Four or more chords that turn by the
 *  same small angle, with their points on one circle (within tol), are an arc.  A polygon stays a polygon: a hexagon
 *  turns by 60 degrees at each corner, a flattened arc by 7.5 at most (by 15 in a full circle of 24 points, and by up to
 *  24 where the chords are less than 0.02 mm off the arc). */
export function segments(poly: Pt[], tol = 0.005): Seg[] {
  const P: Pt[] = []; for (const p of poly) if (!P.length || dist(P[P.length - 1], p) > 1e-6) P.push([p[0], p[1]]);
  while (P.length > 1 && dist(P[0], P[P.length - 1]) <= 1e-6) P.pop();
  const n = P.length; if (n < 2) return [];
  const ln = P.map((p, i) => dist(p, P[(i + 1) % n]));   // chord i runs from point i to point i + 1
  // the sine of the turn at point i; 0 where no arc goes on
  const turn = P.map((b, i) => {
    const a = P[(i + n - 1) % n], c = P[(i + 1) % n], ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1], la = ln[(i + n - 1) % n], lb = ln[i];
    const s = (ux * vy - uy * vx) / (la * lb), flat = Math.abs(s) * Math.min(la, lb) < ROUNDING / 2;
    return flat || ux * vx + uy * vy <= 0 || Math.abs(s) > 0.42 ? 0 : s;
  });
  // chord i goes on from chord i - 1 as the next chord of the same arc would
  const goesOn = (i: number): boolean => { const la = ln[(i + n - 1) % n], lb = ln[i % n]; return turn[i % n] !== 0 && Math.abs(la - lb) <= 0.03 * Math.max(la, lb) + 3 * ROUNDING; };
  // the turns at points i - 1 and i are the same, as far as rounded points can tell
  const alike = (i: number): boolean => { const s = turn[(i + n - 1) % n], t = turn[i % n]; return s * t > 0 && Math.abs(s - t) <= 0.25 * Math.max(Math.abs(s), Math.abs(t)) + 6 * ROUNDING / ln[(i + n - 1) % n]; };
  /** The circle that chords a .. b - 1 are cut from, or null. */
  const fit = (a: number, b: number, near: number): { c: Pt; r: number } | null => {
    const count = b - a === n ? b - a : b - a + 1; let mx = 0, my = 0;
    for (let k = 0; k < count; k++) { const q = P[(a + k) % n]; mx += q[0]; my += q[1]; }
    mx /= count; my /= count; let suu = 0, svv = 0, suv = 0, su3 = 0, sv3 = 0;
    for (let k = 0; k < count; k++) { const q = P[(a + k) % n], u = q[0] - mx, v = q[1] - my, w = u * u + v * v; suu += u * u; svv += v * v; suv += u * v; su3 += u * w; sv3 += v * w; }
    const det = suu * svv - suv * suv; if (det <= 1e-12 * (suu + svv) * (suu + svv)) return null;
    const uc = (su3 * svv - sv3 * suv) / (2 * det), vc = (sv3 * suu - su3 * suv) / (2 * det), c: Pt = [mx + uc, my + vc], r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / count);
    for (let k = 0; k < count; k++) if (Math.abs(dist(P[(a + k) % n], c) - r) > near) return null;
    for (let k = a; k < b; k++) { const x = ln[k % n] / r; if (!(x <= 0.135 || (x <= 0.42 && ln[k % n] * x / 8 <= 0.02) || (b - a === n && x <= 0.265))) return null; }
    for (let k = b - a === n ? a : a + 1; k < b; k++) { const la = ln[(k + n - 1) % n], lb = ln[k % n], want = (la + lb) / (2 * r); if (Math.abs(Math.abs(turn[k % n]) - want) > 0.15 * want + 3 * ROUNDING / Math.min(la, lb)) return null; }
    return { c, r };
  };
  const whole = (g: { c: Pt; r: number }): Seg[] => [{ k: "circle", c: [r4(g.c[0]), r4(g.c[1])], r: r4(g.r) }];
  // where the outline certainly does not go on as one arc; nowhere: a circle, or one smooth curve
  let start = 0; while (start < n && goesOn(start) && alike(start)) start++;
  if (start === n) { const g = fit(0, n, tol); if (g) return whole(g); start = 0; }
  interface Piece { a: number; b: number; g: { c: Pt; r: number } | null }   // first chord, chord after the last, the circle of an arc
  const pieces: Piece[] = [], end = start + n;
  for (let i = start; i < end;) {
    let j = i + 1; while (j < end && goesOn(j) && (j === i + 1 || alike(j))) j++;
    const one = j - i >= MIN_CHORDS ? fit(i, j, tol) : null;
    if (one) pieces.push({ a: i, b: j, g: one });
    // not one arc: the longest exact arcs in it (two arcs that run into each other), the rest as it is
    else for (let a = i; a < j;) {
      let b = a + 2 * MIN_CHORDS, g = b <= j ? fit(a, b, 3 * ROUNDING) : null;
      if (!g) { pieces.push({ a, b: a + 1, g: null }); a++; continue; }
      let step = 2 * MIN_CHORDS, bad = j + 1;
      while (b < j) { const to = Math.min(j, b + step), more = fit(a, to, 3 * ROUNDING); if (!more) { bad = to; break; } b = to; g = more; step *= 2; }
      while (bad - b > 1) { const to = Math.floor((b + bad) / 2), more = to <= j ? fit(a, to, 3 * ROUNDING) : null; if (more) { b = to; g = more; } else bad = to; }
      pieces.push({ a, b, g }); a = b;
    }
    i = j;
  }
  // arcs of one circle that follow each other are one arc (a circle drawn as two halves)
  for (let i = 0; pieces.length > 1 && i < pieces.length;) {
    const at = (i + 1) % pieces.length, one = pieces[i], two = pieces[at], to = one.b + two.b - two.a, g = one.g && two.g ? fit(one.a, to, 3 * ROUNDING) : null;
    if (g) { one.b = to; one.g = g; pieces.splice(at, 1); if (at === 0) i--; } else i++;
  }
  if (pieces.length === 1 && pieces[0].g && pieces[0].b - pieces[0].a === n) return whole(pieces[0].g);
  // start with the piece that holds the first chord
  const first = pieces.findIndex((p) => p.a % n === 0 || p.a % n + p.b - p.a > n), out: Seg[] = [];
  for (const { a, b, g } of pieces.slice(first).concat(pieces.slice(0, first))) {
    if (!g) { out.push({ k: "line", a: P[a % n], b: P[b % n] }); continue; }
    // three points hold an arc badly when its ends nearly touch: two halves then
    const cuts = dist(P[a % n], P[b % n]) < g.r / 4 ? [a, Math.floor((a + b) / 2), b] : [a, b];
    for (let c = 0; c + 1 < cuts.length; c++) {
      const q = P[Math.floor((cuts[c] + cuts[c + 1]) / 2) % n], s = P[Math.floor((cuts[c] + cuts[c + 1] + 1) / 2) % n], x = (q[0] + s[0]) / 2 - g.c[0], y = (q[1] + s[1]) / 2 - g.c[1], f = g.r / Math.sqrt(x * x + y * y);
      out.push({ k: "arc", a: P[cuts[c] % n], m: [r6(g.c[0] + x * f), r6(g.c[1] + y * f)], b: P[cuts[c + 1] % n] });
    }
  }
  return out;
}

// ---------------------------------------------------------------- comparing

const near = (a: number | undefined, b: number | undefined, t: number): boolean => (a === undefined && b === undefined) || (a !== undefined && b !== undefined && Math.abs(a - b) <= t);
/** Two outlines the same within 0.01 mm, whatever point they start at and whichever way they run. */
export function samePoly(A: Pt[] | undefined, B: Pt[] | undefined, tol = 0.01): boolean {
  if (!A || !B) return !A && !B;
  // every point of P near an edge of Q; the search goes on from the edge found last, as both run along the same line
  const along = (P: Pt[], Q: Pt[]): boolean => {
    const n = Q.length; let at = 0;
    return P.every((p) => { for (let k = 0; k <= n >> 1; k++) for (const i of k ? [(at + k) % n, (at + n - k) % n] : [at]) if (segD(p, Q[i], Q[(i + 1) % n]) <= tol) { at = i; return true; } return false; });
  };
  return along(A, B) && along(B, A);
}
/** An outline with its arcs cut anew, 0.001 mm off at most. */
function fineArcs(P: Pt[]): Pt[] | null {
  const segs = segments(P); if (!segs.some((s) => s.k !== "line")) return null; const out: Pt[] = [];
  const cut = (c: Pt, r: number, a0: number, sweep: number, end: boolean): void => { const n = Math.max(2, Math.ceil(Math.abs(sweep) / (2 * Math.acos(Math.max(0, 1 - 1e-3 / r))))); for (let i = 0; i < (end ? n + 1 : n); i++) out.push([c[0] + r * Math.cos(a0 + sweep * i / n), c[1] + r * Math.sin(a0 + sweep * i / n)]); };
  for (const s of segs) {
    if (s.k === "circle") { cut(s.c, s.r, 0, 2 * Math.PI, false); continue; }
    const g = s.k === "arc" ? K.arcFrom3(s.a, s.m, s.b) : null; if (s.k === "line" || !g) { out.push(s.a, s.b); continue; }
    const t = 2 * Math.PI, turn = g.anticlockwise ? -((((g.a0 - g.a1) % t) + t) % t) : (((g.a1 - g.a0) % t) + t) % t; cut([g.x, g.y], g.r, g.a0, turn, true);
  }
  return out;
}
/** Two outlines the same within tol, however their arcs are cut into chords: a CAD tool gives a true arc back, or cuts it
 *  its own way, and 48 chords of a 100 mm circle are 0.1 mm off it. */
export function sameShape(A: Pt[] | undefined, B: Pt[] | undefined, tol = 0.01): boolean {
  if (!A || !B || samePoly(A, B, tol)) return samePoly(A, B, tol);
  const a = fineArcs(A), b = fineArcs(B); return !!(a || b) && samePoly(a || A, b || B, tol);
}
const angDiff = (a: number, b: number): number => Math.abs(norm180(a - b));
/** What changed between two versions of one item, in words; [] when they are the same. */
export function itemDiff(a: IdxItem, b: IdxItem): string[] {
  const out: string[] = [], f = (v: number | undefined): string => String(r4(v || 0));
  if (a.kind === "component" || a.kind === "hole") {
    if (!near(a.x, b.x, 0.001) || !near(a.y, b.y, 0.001)) out.push(`moved from (${f(a.x)}, ${f(a.y)}) to (${f(b.x)}, ${f(b.y)}) mm`);
    if (a.kind === "component" && angDiff(a.rot || 0, b.rot || 0) > 0.01) out.push(`turned from ${f(a.rot)}° to ${f(b.rot)}°`);
    if (a.kind === "component" && (a.side || "top") !== (b.side || "top")) out.push(`to the ${b.side} side`);
    // an estimate says nothing about the height, and a 3D model's in place of an estimate is not a change somebody made
    if (a.kind === "component" && !near(a.height, b.height, 0.01) && !b.heightGuess && !(a.heightGuess && b.heightFrom === "model")) out.push(`height ${f(a.height)} → ${f(b.height)} mm`);
    if (a.kind === "hole" && !near(a.d, b.d, 0.001)) out.push(`diameter ${f(a.d)} → ${f(b.d)} mm`);
  } else {
    if (!sameShape(a.poly, b.poly)) out.push("outline changed");
    if (a.kind === "board" && !near(a.thickness, b.thickness, 0.001)) out.push(`thickness ${f(a.thickness)} → ${f(b.thickness)} mm`);
    if (a.kind === "keepout" && (a.keepout !== b.keepout || !near(a.z0, b.z0, 0.01) || !near(a.z1, b.z1, 0.01))) out.push("keep-out kind or height changed");
  }
  return out;
}
export interface IdxDiff { added: IdxItem[]; removed: IdxItem[]; changed: { was: IdxItem; now: IdxItem; what: string[] }[] }
/** Every key once: in a list made before two pads of one number were told apart, the later hole gets the key it has now. */
function oneKeyEach(list: IdxItem[]): IdxItem[] {
  const seen = new Map<string, number>(); let twice = false;
  const out = list.map((i) => { const c = (seen.get(i.key) || 0) + 1; seen.set(i.key, c); if (c === 1) return i; twice = true; return { ...i, key: `${i.key}~${c}` }; });
  return twice ? out : list;
}
/** The board's items under the keys of the agreed ones.  Cutouts are numbered from left to right, so one more (or one
 *  that moved) gives the others new numbers: here each keeps the key of the agreed cutout it is (the same shape, else the
 *  one it was before it moved or was reshaped), and only a new one gets a new key.  Everything else has a key for good. */
export function agreedKeys(was: IdxItem[], now: IdxItem[]): IdxItem[] {
  const free = (i: IdxItem): boolean => i.kind === "cutout" && !i.owner, old = was.filter(free), mine = now.filter(free); if (!old.length || !mine.length) return now;
  const to = new Map<IdxItem, IdxItem | null>(), left = new Set(old);
  for (const m of mine) for (const o of left) if (sameShape(o.poly, m.poly)) { to.set(m, o); left.delete(o); break; }
  const box = (P: Pt[]): number[] => [Math.min(...P.map((p) => p[0])), Math.min(...P.map((p) => p[1])), Math.max(...P.map((p) => p[0])), Math.max(...P.map((p) => p[1]))];
  for (const m of mine) {
    if (to.has(m)) continue; const a = box(m.poly!), c = centroid(m.poly!); let best: IdxItem | null = null, bestD = Infinity;
    for (const o of left) {
      const b = box(o.poly!), touch = a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3], size = Math.abs(area(o.poly!)), alike = Math.abs(Math.abs(area(m.poly!)) - size) <= 0.01 * size, q = centroid(o.poly!), d = Math.hypot(q[0] - c[0], q[1] - c[1]);
      if ((touch || alike) && d < bestD) { best = o; bestD = d; }
    }
    to.set(m, best); if (best) left.delete(best);
  }
  const used = new Set(was.map((i) => i.key)); let n = 0;
  return now.map((i) => { if (!to.has(i)) return i; const o = to.get(i); if (o) return { ...i, key: o.key, name: o.name }; do n++; while (used.has(`CUTOUT_${n}`)); return { ...i, key: `CUTOUT_${n}`, name: `Cutout ${n}` }; });
}
/** The changes from one model to another, by key. */
export function diffItems(was0: IdxItem[], now0: IdxItem[]): IdxDiff {
  const was = oneKeyEach(was0), now = agreedKeys(was, oneKeyEach(now0));
  const W = new Map(was.map((i) => [i.key, i])), N = new Map(now.map((i) => [i.key, i]));
  const out: IdxDiff = { added: [], removed: [], changed: [] };
  for (const n of now) { const w = W.get(n.key); if (!w) out.added.push(n); else { const what = itemDiff(w, n); if (what.length) out.changed.push({ was: w, now: n, what }); } }
  for (const w of was) if (!N.has(w.key)) out.removed.push(w);
  return out;
}

/** `items` with the height `from` has for a part in place of an estimate; the estimate is remembered when it was sent. */
function realOver(items: IdxItem[], from: IdxItem[], ok: (i: IdxItem, f: IdxItem) => boolean, sent: boolean): IdxItem[] {
  const F = new Map(from.map((i) => [i.key, i]));
  return items.map((i) => { const f = i.heightGuess ? F.get(i.key) : undefined; return f && f.height !== undefined && !f.heightGuess && ok(i, f) ? { ...i, height: f.height, heightGuess: undefined, heightFrom: f.heightFrom, ...(sent ? { heightWas: i.height } : {}) } : i; });
}
/** The agreed items with the heights the parts' 3D models give now in place of estimates: nobody has to agree to those, the value is simply taken. */
export const takeHeights = (agreed: IdxItem[], now: IdxItem[]): IdxItem[] => realOver(agreed, now, (_, n) => n.heightFrom === "model", true);
/** The board's items, where a part with only an estimate now (its 3D model could not be had this time) keeps the real height that was agreed. */
export const keepHeights = (now: IdxItem[], agreed: IdxItem[]): IdxItem[] => realOver(now, agreed, (n, a) => n.pkg === a.pkg, false);

// ---------------------------------------------------------------- the project file

export function exchangeState(pro: unknown): IdxState {
  let j: { junction?: { mcad_exchange?: Partial<IdxState> } } | null = null;
  try { j = typeof pro === "string" ? JSON.parse(pro) : (pro as typeof j); } catch { j = null; }
  const s = j && j.junction && j.junction.mcad_exchange; if (!s || typeof s !== "object") return { ...EMPTY_STATE };
  const inbox = s.inbox && typeof s.inbox === "object" && typeof s.inbox.idx === "string" ? s.inbox : null;
  const said = (a: unknown): IdxAnswer | null => a && typeof a === "object" && Array.isArray((a as IdxAnswer).decided) ? a as IdxAnswer : null;
  const answer = said(s.answer), reviewed = said(s.reviewed);
  return { version: 1, baseline: s.baseline && Array.isArray(s.baseline.items) ? s.baseline : null, pending: s.pending && Array.isArray(s.pending.items) ? s.pending : null, sequence: Number(s.sequence) || 0, ...(inbox ? { inbox } : {}), ...(answer ? { answer } : {}), ...(reviewed ? { reviewed } : {}) };
}

// ---------------------------------------------------------------- writing IDX

const NS = { foundation: "http://www.prostep.org/EDMD/Foundation", pdm: "http://www.prostep.org/EDMD/PDM", d2: "http://www.prostep.org/EDMD/2D", property: "http://www.prostep.org/EDMD/Property", computational: "http://www.prostep.org/EDMD/Computational", administration: "http://www.prostep.org/EDMD/Administration", xsi: "http://www.w3.org/2001/XMLSchema-instance" };
const esc = (s: string): string => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const num = (v: number): string => String(r4(v));
/** A number of the placement matrix: 9 decimals (4, as files had before, turn 30 degrees into 30.0007). */
const dir = (v: number): string => v.toFixed(9).replace(/\.?0+$/, "").replace(/^-0$/, "0");

export interface IdxChangeOut { id?: string; item?: IdxItem; was?: IdxItem; deleted?: IdxItem; accepted?: boolean; comment?: string; refs?: { newItem?: string; predecessor?: string; deleted?: string } }
export interface IdxWriteOptions {
  kind: "baseline" | "changes" | "response";
  items: IdxItem[];                 // baseline: every item; changes: the new versions of what changed
  changes?: IdxChangeOut[];
  creator?: string; system?: string; description?: string; date?: Date; project?: string;
}

/** An IDX (EDMD) data set: a baseline (SendInformation), or proposed changes or an answer to them (SendChanges). */
export function writeIdx(o: IdxWriteOptions): string {
  const L: string[] = []; let n = 0; const id = (p: string): string => `${p}_${++n}`;
  const date = (o.date || new Date()).toISOString().replace(/\.\d+Z$/, "Z");
  const sys = o.system || "Junction (KiCad 10)";
  const val = (tag: string, v: number): string => `<${tag}><property:Value>${num(v)}</property:Value></${tag}>`;
  const ident = (num_: string, ver = 1): string => `<foundation:Identifier xsi:type="foundation:EDMDIdentifier"><foundation:SystemScope>${esc(sys)}</foundation:SystemScope><foundation:Number>${esc(num_)}</foundation:Number><foundation:Version>${ver}</foundation:Version><foundation:Revision>0</foundation:Revision><foundation:Sequence>${o.kind === "baseline" ? 0 : 1}</foundation:Sequence></foundation:Identifier>`;
  const body: string[] = [];
  const point = (p: Pt): string => { const i = id("CARTESIAN_POINT"); body.push(`    <foundation:CartesianPoint id="${i}" xsi:type="d2:EDMDCartesianPoint">${val("d2:X", p[0])}${val("d2:Y", -p[1])}</foundation:CartesianPoint>`); return i; };
  const polyline = (P: Pt[]): string => { const pts = P.concat([P[0]]).map(point); const i = id("POLYLINE"); body.push(`    <foundation:PolyLine id="${i}" xsi:type="d2:EDMDPolyLine">${pts.map((p) => `<d2:Point>${p}</d2:Point>`).join("")}</foundation:PolyLine>`); return i; };
  const circle = (c: Pt, d: number): string => { const cp = point(c); const i = id("CIRCLE"); body.push(`    <foundation:CircleCenter id="${i}" xsi:type="d2:EDMDCircleCenter"><d2:CenterPoint>${cp}</d2:CenterPoint>${val("d2:Diameter", d)}</foundation:CircleCenter>`); return i; };
  const curveSet = (curve: string, z0: number, z1: number): string => { const i = id("CURVE_SET"); body.push(`    <foundation:CurveSet2d id="${i}" xsi:type="d2:EDMDCurveSet2d"><pdm:ShapeDescriptionType>GeometricModel</pdm:ShapeDescriptionType>${val("d2:LowerBound", z0)}${val("d2:UpperBound", z1)}<d2:DetailedGeometricModelElement>${curve}</d2:DetailedGeometricModelElement></foundation:CurveSet2d>`); return i; };
  const shape = (cs: string, inverted = false): string => { const i = id("SHAPE_ELEMENT"); body.push(`    <foundation:ShapeElement id="${i}" xsi:type="pdm:EDMDShapeElement"><pdm:ShapeElementType>FeatureShapeElement</pdm:ShapeElementType><pdm:Inverted>${inverted}</pdm:Inverted><pdm:DefiningShape>${cs}</pdm:DefiningShape></foundation:ShapeElement>`); return i; };
  const prop = (k: string, v: string): string => `<foundation:UserProperty xsi:type="property:EDMDUserSimpleProperty"><property:Key><foundation:SystemScope>${esc(sys)}</foundation:SystemScope><foundation:ObjectName>${esc(k)}</foundation:ObjectName></property:Key><property:Value>${esc(v)}</property:Value></foundation:UserProperty>`;
  const geomType = (it: IdxItem): string => it.kind === "board" ? "BOARD_OUTLINE" : it.kind === "cutout" ? "BOARD_AREA_CUTOUT" : it.kind === "component" ? "COMPONENT" : it.kind === "hole" ? (it.plated ? "HOLE_PLATED" : "HOLE_NON_PLATED")
    : it.keepout === "component" ? "KEEPOUT_AREA_COMPONENT" : it.keepout === "route" ? "KEEPOUT_AREA_ROUTE" : it.keepout === "via" ? "KEEPOUT_AREA_VIA" : "KEEPOUT_AREA_OTHER";
  const thickness = (o.items.find((i) => i.kind === "board") || { thickness: 1.6 }).thickness || 1.6;
  const itemIds = new Map<string, string>();
  const item = (it: IdxItem): string => {
    // the definition (shape) and the occurrence (placement), as IDX 4 has them: an assembly item with one instance
    let shapes: string[] = []; let tx = 0, ty = 0, rot = 0, zOff = 0; let side = "";
    if (it.kind === "board") shapes = [shape(curveSet(polyline(it.poly!), 0, it.thickness || thickness))];
    else if (it.kind === "cutout") shapes = [shape(curveSet(polyline(it.poly!), 0, thickness), true)];
    else if (it.kind === "keepout") shapes = [shape(curveSet(polyline(it.poly!), it.z0 ?? -thickness, it.z1 ?? 25))];
    else if (it.kind === "hole") shapes = [shape(curveSet(circle([it.x!, it.y!], it.d!), 0, thickness), true)];
    else {
      shapes = [shape(curveSet(polyline(it.poly!), 0, it.height || 0))];
      tx = it.x!; ty = -it.y!; rot = it.rot || 0; side = it.side === "bottom" ? "BOTTOM" : "TOP"; zOff = it.side === "bottom" ? 0 : thickness;
    }
    const def = id("ITEM_DEF"), inst = id("ITEM_INSTANCE"), asm = id("ITEM");
    body.push(`    <foundation:Item id="${def}" geometryType="${geomType(it)}" xsi:type="pdm:EDMDItem"><foundation:Name>${esc(it.name)}</foundation:Name>${ident(it.key + "_DEF")}<pdm:ItemType>single</pdm:ItemType>${shapes.map((s) => `<pdm:Shape>${s}</pdm:Shape>`).join("")}${it.pkg ? `<pdm:PackageName><foundation:SystemScope>${esc(sys)}</foundation:SystemScope><foundation:ObjectName>${esc(it.pkg)}</foundation:ObjectName></pdm:PackageName>` : ""}</foundation:Item>`);
    const c = Math.cos(rot * Math.PI / 180), s = Math.sin(rot * Math.PI / 180);
    const props = [it.kind === "component" ? prop("REFDES", it.name) : "", it.pkg ? prop("PACKAGE", it.pkg) : "", it.heightGuess ? prop("HEIGHT_ESTIMATED", "true") : "", it.owner ? prop("OWNER", it.owner) : ""].join("");
    body.push(`    <foundation:Item id="${asm}" geometryType="${geomType(it)}" xsi:type="pdm:EDMDItem"><foundation:Name>${esc(it.name)}</foundation:Name>${ident(it.key)}<pdm:ItemType>assembly</pdm:ItemType>`
      + `<pdm:ItemInstance id="${inst}" xsi:type="pdm:EDMDItemInstance"><pdm:Item>${def}</pdm:Item><foundation:InstanceName><foundation:SystemScope>${esc(sys)}</foundation:SystemScope><foundation:ObjectName>${esc(it.name)}</foundation:ObjectName></foundation:InstanceName>`
      + `<pdm:Transformation><pdm:TransformationType>d2</pdm:TransformationType><pdm:xx>${dir(c)}</pdm:xx><pdm:xy>${dir(-s)}</pdm:xy><pdm:yx>${dir(s)}</pdm:yx><pdm:yy>${dir(c)}</pdm:yy>${val("pdm:tx", tx)}${val("pdm:ty", ty)}${it.kind === "component" ? val("pdm:zOffset", zOff) : ""}</pdm:Transformation>${props}</pdm:ItemInstance>`
      + `${side ? `<pdm:AssembleToName>${side}</pdm:AssembleToName>` : ""}<pdm:ReferenceName>${esc(it.key)}</pdm:ReferenceName>${o.kind === "baseline" ? "<pdm:BaseLine>true</pdm:BaseLine>" : ""}</foundation:Item>`);
    itemIds.set(it.key, asm); return asm;
  };
  for (const it of o.items) item(it);
  // a change's old version goes in as well, so the other side can tell what it replaces
  const changes: string[] = [];
  for (const c of o.changes || []) {
    const cid = c.id || id("CHANGE");
    const nw = c.refs && c.refs.newItem ? c.refs.newItem : c.item ? (itemIds.get(c.item.key) || item(c.item)) : "";
    const old = c.refs && c.refs.predecessor ? c.refs.predecessor : c.was ? item({ ...c.was, key: c.was.key }) : "";
    const del = c.refs && c.refs.deleted ? c.refs.deleted : c.deleted ? item(c.deleted) : "";
    changes.push(`      <computational:Change id="${esc(cid)}" xsi:type="computational:EDMDChange">${nw ? `<computational:NewItem>${nw}</computational:NewItem>` : ""}${old ? `<computational:PredecessorItem>${old}</computational:PredecessorItem>` : ""}${del ? `<computational:DeletedItem>${del}</computational:DeletedItem>` : ""}${c.accepted !== undefined ? `<computational:Accepted>${c.accepted}</computational:Accepted>` : ""}${c.comment ? `<foundation:Description>${esc(c.comment)}</foundation:Description>` : ""}</computational:Change>`);
  }
  L.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  L.push(`<foundation:EDMDDataSet ${Object.entries(NS).map(([k, v]) => `xmlns:${k}="${v}"`).join(" ")}>`);
  L.push(`  <foundation:Header xsi:type="foundation:EDMDHeader"><foundation:Description>${esc(o.description || (o.kind === "baseline" ? "ECAD baseline" : o.kind === "response" ? "ECAD response" : "ECAD changes"))}</foundation:Description><foundation:CreatorName>${esc(o.creator || "")}</foundation:CreatorName><foundation:CreatorCompany></foundation:CreatorCompany><foundation:CreatorSystem>${esc(sys)}</foundation:CreatorSystem><foundation:PostProcessor>Junction</foundation:PostProcessor><foundation:PostProcessorVersion>1</foundation:PostProcessorVersion><foundation:Creator></foundation:Creator><foundation:GlobalUnitLength>UNIT_MM</foundation:GlobalUnitLength><foundation:CreationDateTime>${date}</foundation:CreationDateTime><foundation:ModifiedDateTime>${date}</foundation:ModifiedDateTime></foundation:Header>`);
  L.push(`  <foundation:Body xsi:type="foundation:EDMDDataSetBody">`, ...body, `  </foundation:Body>`);
  if (o.kind === "baseline") L.push(`  <foundation:ProcessInstruction xsi:type="computational:EDMDProcessInstructionSendInformation"/>`);
  else L.push(`  <foundation:ProcessInstruction xsi:type="computational:EDMDProcessInstructionSendChanges">`, `    <computational:Changes>`, ...changes, `    </computational:Changes>`, `  </foundation:ProcessInstruction>`);
  L.push(`</foundation:EDMDDataSet>`, "");
  return L.join("\n");
}

// ---------------------------------------------------------------- reading XML (no DOM: the tools run in node too)

export interface XEl { name: string; attrs: Record<string, string>; kids: XEl[]; text: string }
const local = (n: string): string => n.slice(n.indexOf(":") + 1);
const unesc = (s: string): string => s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (m, e: string) => e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ({ lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'" } as Record<string, string>)[e.toLowerCase()]);
/** A small XML reader: elements by local name (namespace prefixes dropped), attributes the same, text joined. */
export function parseXml(src: string): XEl {
  const root: XEl = { name: "#root", attrs: {}, kids: [], text: "" }; const stack: XEl[] = [root]; let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) { stack[stack.length - 1].text += unesc(src.slice(i)); break; }
    if (lt > i) stack[stack.length - 1].text += unesc(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) { const e = src.indexOf("-->", lt); i = e < 0 ? src.length : e + 3; continue; }
    if (src.startsWith("<![CDATA[", lt)) { const e = src.indexOf("]]>", lt); stack[stack.length - 1].text += src.slice(lt + 9, e < 0 ? src.length : e); i = e < 0 ? src.length : e + 3; continue; }
    if (src[lt + 1] === "?" || src[lt + 1] === "!") { const e = src.indexOf(">", lt); i = e < 0 ? src.length : e + 1; continue; }
    const gt = src.indexOf(">", lt); if (gt < 0) throw new Error("The file is not complete XML (an element is cut off).");
    const tag = src.slice(lt + 1, gt);
    if (tag[0] === "/") { const nm = local(tag.slice(1).trim()); while (stack.length > 1) { const e = stack.pop()!; if (e.name === nm) break; } i = gt + 1; continue; }
    const self = tag.endsWith("/"); const body = self ? tag.slice(0, -1) : tag;
    const m = /^([^\s/>]+)/.exec(body); const el: XEl = { name: local(m ? m[1] : ""), attrs: {}, kids: [], text: "" };
    for (const a of body.slice(m ? m[1].length : 0).matchAll(/([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) el.attrs[local(a[1])] = unesc(a[3] ?? a[4] ?? "");
    stack[stack.length - 1].kids.push(el); if (!self) stack.push(el); i = gt + 1;
  }
  return root;
}
const kid = (e: XEl | undefined, n: string): XEl | undefined => e ? e.kids.find((k) => k.name === n) : undefined;
const kidsOf = (e: XEl | undefined, n: string): XEl[] => e ? e.kids.filter((k) => k.name === n) : [];
const textOf = (e: XEl | undefined): string => !e ? "" : (e.text.trim() || e.kids.map(textOf).join("")).trim();
const numOf = (e: XEl | undefined): number => { const v = parseFloat(textOf(e)); return isFinite(v) ? v : NaN; };
function walk(e: XEl, fn: (e: XEl) => void): void { fn(e); for (const k of e.kids) walk(k, fn); }

// ---------------------------------------------------------------- reading IDX

export interface IdxChangeIn { id: string; kind: "added" | "changed" | "removed"; item: IdxItem | null; was: IdxItem | null; refs: { newItem?: string; predecessor?: string; deleted?: string }; accepted?: boolean; comment?: string }
export interface IdxFile { kind: "baseline" | "changes"; system: string; creator: string; date: string; description: string; items: IdxItem[]; changes: IdxChangeIn[]; warnings: string[] }

/** Read an IDX file: its items in board coordinates, and its changes (for a SendChanges file). */
export function readIdx(src: string): IdxFile {
  const doc = parseXml(src); const ds = doc.kids.find((k) => k.name === "EDMDDataSet") || doc.kids[0];
  if (!ds || !/EDMD|DataSet/i.test(ds.name)) throw new Error("This is not an IDX (EDMD) file: its root element is not an EDMDDataSet.");
  const warnings: string[] = [];
  const header = kid(ds, "Header"), body = kid(ds, "Body") || ds, pi = kidsOf(ds, "ProcessInstruction")[0];
  const unit = textOf(kid(header, "GlobalUnitLength")).toUpperCase();
  const scale = /INCH/.test(unit) ? 25.4 : /MIL|THOU/.test(unit) ? 0.0254 : /MICRO|UM\b/.test(unit) ? 0.001 : /CM/.test(unit) ? 10 : /\bM$|METER|METRE/.test(unit) && !/MILLI/.test(unit) ? 1000 : 1;
  const byId = new Map<string, XEl>(); walk(ds, (e) => { if (e.attrs.id) byId.set(e.attrs.id, e); });
  const ref = (e: XEl | undefined): XEl | undefined => { const t = textOf(e); return t ? byId.get(t) : undefined; };
  const L = (e: XEl | undefined): number => numOf(e) * scale;
  const pt = (e: XEl | undefined): Pt | null => { if (!e) return null; const x = L(kid(e, "X")), y = L(kid(e, "Y")); return isFinite(x) && isFinite(y) ? [x, -y] : null; };
  // a curve as points (board coordinates); circles as 48 points, with their centre and diameter kept
  const curve = (e: XEl | undefined, depth = 0): { pts: Pt[]; circle?: { c: Pt; d: number } } => {
    if (!e || depth > 8) return { pts: [] }; const t = e.name.replace(/^EDMD/, "");
    if (t === "PolyLine") return { pts: kidsOf(e, "Point").map((p) => pt(ref(p))).filter((p): p is Pt => !!p) };
    if (t === "CircleCenter" || t === "Circle") {
      const c = pt(ref(kid(e, "CenterPoint"))); const d = L(kid(e, "Diameter")) || 2 * L(kid(e, "Radius")); if (!c || !(d > 0)) return { pts: [] };
      const pts: Pt[] = []; for (let i = 0; i < 48; i++) pts.push([c[0] + d / 2 * Math.cos(i * Math.PI / 24), c[1] + d / 2 * Math.sin(i * Math.PI / 24)]); return { pts, circle: { c, d } };
    }
    if (t === "Circle3Point") {
      const P = ["Point1", "Point2", "Point3"].map((k) => pt(ref(kid(e, k)))); if (P.some((p) => !p)) return { pts: [] };
      const a = K.arcFrom3(P[0]!, P[1]!, P[2]!) as { x: number; y: number; r: number } | null; if (!a) return { pts: [] };
      const c: Pt = [a.x, a.y]; const pts: Pt[] = []; for (let i = 0; i < 48; i++) pts.push([c[0] + a.r * Math.cos(i * Math.PI / 24), c[1] + a.r * Math.sin(i * Math.PI / 24)]); return { pts, circle: { c, d: 2 * a.r } };
    }
    if (t === "Arc") {
      const s = pt(ref(kid(e, "StartPoint"))), m = pt(ref(kid(e, "MidPoint"))), en = pt(ref(kid(e, "EndPoint"))), c = pt(ref(kid(e, "CenterPoint")));
      if (s && en && m) { const a = K.arcFrom3(s, m, en) as { x: number; y: number; r: number } | null; if (!a) return { pts: [s, en] }; return { pts: arcPts([a.x, a.y], s, en, m) }; }
      const ang = numOf(kid(e, "Angle")); if (s && c && isFinite(ang)) { const r = Math.hypot(s[0] - c[0], s[1] - c[1]), a0 = Math.atan2(s[1] - c[1], s[0] - c[0]); const n = Math.max(2, Math.ceil(Math.abs(ang) / 7.5)); const pts: Pt[] = []; for (let i = 0; i <= n; i++) { const a = a0 - ang * Math.PI / 180 * i / n; pts.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]); } return { pts }; }
      return { pts: [s, en].filter((p): p is Pt => !!p) };
    }
    if (t === "CompositeCurve") { const pts: Pt[] = []; for (const c of kidsOf(e, "Curve")) for (const p of curve(ref(c), depth + 1).pts) { if (!pts.length || Math.hypot(pts[pts.length - 1][0] - p[0], pts[pts.length - 1][1] - p[1]) > 1e-6) pts.push(p); } return { pts }; }
    return { pts: [] };
  };
  // the shapes of an item: each curve set with its height band and whether it is a hole (inverted)
  interface Sh { pts: Pt[]; circle?: { c: Pt; d: number }; z0: number; z1: number; inverted: boolean }
  const shapesOf = (e: XEl, depth = 0, inverted = false): Sh[] => {
    const out: Sh[] = []; if (depth > 6) return out; const t = e.name.replace(/^EDMD/, "");
    if (t === "CurveSet2d") {
      const z0 = L(kid(e, "LowerBound")), z1 = L(kid(e, "UpperBound"));
      for (const g of kidsOf(e, "DetailedGeometricModelElement")) { const c = curve(ref(g)); if (c.pts.length) out.push({ ...c, z0: isFinite(z0) ? z0 : 0, z1: isFinite(z1) ? z1 : 0, inverted }); }
      return out;
    }
    const inv = textOf(kid(e, "Inverted")).toLowerCase() === "true" ? !inverted : inverted;
    for (const k of e.kids) { const r = byId.get(textOf(k)); if (r && r !== e && k.kids.length === 0) out.push(...shapesOf(r, depth + 1, inv)); else if (k.kids.length && /Shape|Stratum|Element/.test(k.name)) out.push(...shapesOf(k, depth + 1, inv)); }
    return out;
  };
  const userProps = (e: XEl): Record<string, string> => { const o: Record<string, string> = {}; walk(e, (x) => { if (x.name === "UserProperty") { const k = textOf(kid(kid(x, "Key"), "ObjectName")) || textOf(kid(x, "Key")); const v = textOf(kid(x, "Value")); if (k) o[k.toUpperCase()] = v; } }); return o; };
  const items: IdxItem[] = []; const xmlIdOf = new Map<string, IdxItem>();
  const top = body.kids.filter((k) => k.name === "Item");
  const isDefOnly = new Set<XEl>(); for (const it of top) for (const inst of kidsOf(it, "ItemInstance")) { const d = ref(kid(inst, "Item")); if (d) isDefOnly.add(d); }
  for (const it of top) {
    if (isDefOnly.has(it) && !kidsOf(it, "ItemInstance").length) continue;   // a definition: read through its instance
    const insts = kidsOf(it, "ItemInstance"); const occ = insts.length ? insts : [null];
    for (const inst of occ) {
      const def = inst ? ref(kid(inst, "Item")) || it : it;
      const gt = (def.attrs.geometryType || it.attrs.geometryType || textOf(kid(def, "GeometryType")) || textOf(kid(it, "GeometryType")) || "").toUpperCase();
      const idn = kid(it, "Identifier"); const key = textOf(kid(it, "ReferenceName")) || textOf(kid(idn, "Number")) || textOf(kid(kid(inst || it, "InstanceName"), "ObjectName")) || it.attrs.id;
      const props = { ...userProps(def), ...userProps(it) };
      const name = props.REFDES || textOf(kid(kid(inst || it, "InstanceName"), "ObjectName")) || textOf(kid(it, "Name")) || textOf(kid(def, "Name")) || key;
      const shapes = kidsOf(def, "Shape").flatMap((s) => { const r = ref(s); return r ? shapesOf(r) : s.kids.length ? shapesOf(s) : []; });
      const tf = inst ? kid(inst, "Transformation") : undefined;
      const xx = tf ? numOf(kid(tf, "xx")) : 1, xy = tf ? numOf(kid(tf, "xy")) : 0, yx = tf ? numOf(kid(tf, "yx")) : 0, yy = tf ? numOf(kid(tf, "yy")) : 1;
      const tx = tf ? L(kid(tf, "tx")) || 0 : 0, ty = tf ? L(kid(tf, "ty")) || 0 : 0, zo = tf ? L(kid(tf, "zOffset")) : NaN;
      const place = (p: Pt): Pt => { const X = p[0], Y = -p[1]; return [xx * X + xy * Y + tx, -(yx * X + yy * Y + ty)]; };   // into board coordinates
      const asm = textOf(kid(it, "AssembleToName")).toUpperCase();
      let kind: IdxKind | null = /BOARD_OUTLINE|^BOARD$|PCB/.test(gt) ? "board" : /CUTOUT|MILL/.test(gt) ? "cutout" : /COMPONENT|PART/.test(gt) && !/KEEPOUT|KEEPIN/.test(gt) ? "component" : /HOLE|VIA$/.test(gt) && !/KEEPOUT/.test(gt) ? "hole" : /KEEPOUT/.test(gt) ? "keepout" : null;
      if (!kind && key === "BOARD") kind = "board";
      if (!kind) { if (gt) warnings.push(`${name}: ${gt} items are not exchanged (left out)`); continue; }
      let item: IdxItem | null = null;
      if (kind === "board") {
        const outer = shapes.filter((s) => !s.inverted).sort((a, b) => Math.abs(area(b.pts)) - Math.abs(area(a.pts)))[0];
        if (!outer) { warnings.push("The board item has no outline."); continue; }
        item = { key: key || "BOARD", kind, name: "Board", poly: simplify(ccw(outer.pts.map(place).map(rp))), thickness: r4(Math.abs(outer.z1 - outer.z0) || 1.6) };
        // cutouts given as inverted shapes of the board item
        shapes.filter((s) => s.inverted).forEach((s, i) => items.push({ key: `${key || "BOARD"}_CUTOUT_${i + 1}`, kind: "cutout", name: `Cutout ${i + 1}`, poly: simplify(ccw(s.pts.map(place).map(rp))) }));
      } else if (kind === "cutout" || kind === "keepout") {
        const s = shapes[0]; if (!s) continue;
        item = { key, kind, name, poly: simplify(ccw(s.pts.map(place).map(rp))), owner: (kind === "cutout" && props.OWNER) || undefined };
        if (kind === "keepout") { item.keepout = /COMPONENT|PLACE/.test(gt) ? "component" : /ROUTE|TRACE/.test(gt) ? "route" : /VIA/.test(gt) ? "via" : "other"; item.z0 = r4(s.z0); item.z1 = r4(s.z1); }
      } else if (kind === "hole") {
        const s = shapes[0]; if (!s) continue; const c = s.circle ? place(s.circle.c) : place(centroid(s.pts));
        const d = s.circle ? s.circle.d : Math.sqrt(Math.abs(area(s.pts)) * 4 / Math.PI);
        item = { key, kind, name, x: r4(c[0]), y: r4(c[1]), d: r4(d), plated: /NON|NPTH|UNPLATED/.test(gt) ? false : /PLATED/.test(gt), owner: props.OWNER || undefined };
      } else {
        const s = shapes.filter((x) => !x.inverted)[0]; let rot = norm180(Math.atan2(yx, xx) * 180 / Math.PI);
        // a matrix with 4 decimals or fewer knows the turn to 0.004 degrees: the nearest hundredth is the angle meant
        if (tf && ["xx", "xy", "yx", "yy"].every((k) => /^-?\d*(\.\d{0,4})?$/.test(textOf(kid(tf, k))))) rot = norm180(Math.round(rot * 100) / 100);
        const bottom = /BOT/.test(asm) || (tf && xx * yy - xy * yx < 0) || false;
        item = { key, kind, name, x: r4(tx), y: r4(-ty), rot: r4(Number.isFinite(rot) ? rot : 0), side: bottom ? "bottom" : "top", height: s ? r4(Math.abs(s.z1 - s.z0)) : undefined, heightGuess: props.HEIGHT_ESTIMATED === "true" || undefined, pkg: props.PACKAGE || textOf(kid(kid(def, "PackageName"), "ObjectName")) || undefined, poly: s ? simplify(ccw(s.pts.map(rp))) : undefined };
        void zo;
      }
      if (item) { items.push(item); xmlIdOf.set(it.attrs.id, item); if (inst && inst.attrs.id) xmlIdOf.set(inst.attrs.id, item); if (def.attrs.id) xmlIdOf.set(def.attrs.id, item); }
    }
  }
  const changes: IdxChangeIn[] = []; const isChanges = !!pi && /SendChanges/i.test(pi.attrs.type || "");
  if (pi) walk(pi, (e) => {
    if (!/Change$/.test(e.name) || e.name === "Changes") return;
    const one = (names: string[]): string | undefined => { for (const n of names) { const k = kid(e, n); if (k && textOf(k)) return textOf(k); } return undefined; };
    const refs = { newItem: one(["NewItem", "Item", "ChangedItem"]), predecessor: one(["PredecessorItem", "OldItem", "BaselineItem", "Predecessor"]), deleted: one(["DeletedItem", "RemovedItem"]) };
    const nw = refs.newItem ? xmlIdOf.get(refs.newItem) || null : null, was = refs.predecessor ? xmlIdOf.get(refs.predecessor) || null : null, del = refs.deleted ? xmlIdOf.get(refs.deleted) || null : null;
    const acc = one(["Accepted", "Accept", "IsAccepted"]);
    changes.push({ id: e.attrs.id || `CHANGE_${changes.length + 1}`, kind: del && !nw ? "removed" : was ? "changed" : "added", item: nw, was: was || del, refs, accepted: acc === undefined ? undefined : /^(true|1|yes)$/i.test(acc), comment: one(["Description", "Comment"]) });
  });
  // the items a change file carries as old versions are not the board as proposed
  const olds = new Set(changes.map((c) => c.was).filter(Boolean)); const shown = items.filter((i) => !olds.has(i));
  return { kind: isChanges ? "changes" : "baseline", system: textOf(kid(header, "CreatorSystem")), creator: textOf(kid(header, "CreatorName")), date: textOf(kid(header, "ModifiedDateTime")) || textOf(kid(header, "CreationDateTime")), description: textOf(kid(header, "Description")), items: shown, changes, warnings };
}
function arcPts(c: Pt, s: Pt, e: Pt, m: Pt): Pt[] {
  const r = Math.hypot(s[0] - c[0], s[1] - c[1]); const a0 = Math.atan2(s[1] - c[1], s[0] - c[0]); let a1 = Math.atan2(e[1] - c[1], e[0] - c[0]); const am = Math.atan2(m[1] - c[1], m[0] - c[0]);
  const norm = (a: number): number => ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  let sweep = norm(a1 - a0); if (norm(am - a0) > sweep) sweep -= 2 * Math.PI; a1 = a0 + sweep;
  const n = Math.max(2, Math.ceil(Math.abs(sweep) / (Math.PI / 24))); const out: Pt[] = []; for (let i = 0; i <= n; i++) { const a = a0 + sweep * i / n; out.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]); } return out;
}

// ---------------------------------------------------------------- an incoming proposal, against the board

export interface Proposal {
  id: string; kind: "added" | "changed" | "removed"; itemKind: IdxKind; name: string; text: string;
  item: IdxItem | null; was: IdxItem | null; applicable: boolean; why?: string; refs: IdxChangeIn["refs"]; target?: string;
}
const KIND_WORD: Record<IdxKind, string> = { board: "Board outline", cutout: "Cutout", component: "Component", hole: "Hole", keepout: "Keep-out" };

/** The changes an MCAD file proposes for the board as it is now: for a change file its changes, for a full file every
 *  difference (items the file leaves out are not taken as deleted).  Each says whether it can be applied here.
 *  `base` is what both sides agreed on last: a height the file only repeats from it is not a proposal. */
export function proposalsFor(doc: BoardDoc, f: IdxFile, base?: IdxItem[] | null, o: { heights?: Map<string, number> } = {}): Proposal[] {
  const agreed = new Map((base || []).map((i) => [i.key, i]));
  const now = base ? keepHeights(agreedKeys(base, idxItems(doc, o)), base) : idxItems(doc, o), byKey = new Map(now.map((i) => [i.key, i])), byRef = new Map(now.filter((i) => i.kind === "component").map((i) => [i.name, i]));
  const match = (it: IdxItem): IdxItem | undefined => byKey.get(it.key) || (it.kind === "component" ? byRef.get(it.name) : undefined) || (it.kind === "board" ? now.find((x) => x.kind === "board") : undefined)
    || (it.kind === "cutout" || it.kind === "hole" ? now.find((x) => x.kind === it.kind && (it.kind === "hole" ? Math.hypot((x.x || 0) - (it.x || 0), (x.y || 0) - (it.y || 0)) < 0.01 : sameShape(x.poly, it.poly, 0.05))) : undefined);
  // the parts whose footprints draw (some of) an edge
  let L: ReturnType<typeof edgeLoops> | null = null;
  const drawnBy = (poly: Pt[] | undefined): string[] => { L = L || edgeLoops(doc); const l = [L.outline, ...L.cutouts].find((q): q is Pt[] => !!q && samePoly(q, poly, 0.02)); return l ? L.partsOf(l).map((id) => refOf(doc.items.get(id)!)) : []; };
  // a cutout has only a number for a key: the one meant is the one that looks like the change's old version
  const meant = (it: IdxItem, was: IdxItem | null): IdxItem | undefined => (it.kind === "cutout" && was && was.poly ? now.find((x) => x.kind === "cutout" && sameShape(x.poly, was.poly, 0.05)) : undefined) || match(it);
  // the MCAD side's version of a part of ours, with our height where the MCAD side did not set one: it gives none, says that it is an estimate, or repeats what was agreed or sent
  const ours = (it: IdxItem, cur: IdxItem): IdxItem => { const a = agreed.get(cur.key), n: IdxItem = { ...it, key: cur.key, owner: cur.owner }; return it.kind === "component" && (it.height === undefined || it.heightGuess || (!!a && (near(it.height, a.height, 0.01) || near(it.height, a.heightWas, 0.01)))) ? { ...n, height: cur.height, heightGuess: cur.heightGuess, heightFrom: cur.heightFrom } : n; };
  const out: Proposal[] = [];
  const push = (kind: Proposal["kind"], item: IdxItem | null, was: IdxItem | null, refs: IdxChangeIn["refs"], id: string, comment?: string): void => {
    const it = item || was!; const p: Proposal = { id, kind, itemKind: it.kind, name: it.name, text: "", item, was, applicable: true, refs, target: was ? was.key : undefined };
    if (kind === "changed" && was && item) { const what = itemDiff(was, item); if (!what.length) return; p.text = `${KIND_WORD[it.kind]} ${it.kind === "board" ? "" : it.name + " "}${what.join(", ")}`.replace(/^(Board outline|Cutout \S+|Keep-out .+?) outline changed/, "$1 changed").replace(/\s+/g, " "); }
    else if (kind === "added") p.text = `New ${KIND_WORD[it.kind].toLowerCase()} ${it.name}${it.kind === "hole" ? ` (${r4(it.d || 0)} mm at ${r4(it.x || 0)}, ${r4(it.y || 0)})` : ""}`;
    else p.text = `Remove ${KIND_WORD[it.kind].toLowerCase()} ${it.name}`;
    if (comment) p.text += ` — "${comment}"`;
    // what this side can take: a component is added or removed in the schematic; a hole of a part moves with its part
    if (it.kind === "component" && kind !== "changed") { p.applicable = false; p.why = kind === "added" ? "Components are added in the schematic (then Update PCB from Schematic)." : "Components are removed in the schematic."; }
    if (was && was.kind === "cutout" && was.owner) { const fp = doc.items.get(was.owner); p.applicable = false; p.why = `This slot is a pad of ${fp ? refOf(fp) : "a part"}: move or change the part instead.`; }
    if ((it.kind === "board" || it.kind === "cutout") && was && !was.owner && (kind === "removed" || !sameShape(was.poly, it.poly))) {
      const by = drawnBy(was.poly); if (by.length) { p.applicable = false; p.why = `This edge is drawn in the footprint of ${by.join(", ")}: change it there.`; }
    }
    if (it.kind === "hole" && kind !== "added" && was && was.owner) { const fp = doc.items.get(was.owner); if (fp && !isMountingHole(fp)) { p.applicable = false; p.why = `This hole is a pad of ${refOf(fp)}: move or change the part instead.`; } }
    if (it.kind === "component" && kind === "changed" && was && !doc.items.get(was.key)) { p.applicable = false; p.why = "The part is no longer on the board."; }
    out.push(p);
  };
  if (f.kind === "changes" && f.changes.length) {
    for (const c of f.changes) {
      if (c.kind === "removed") { const cur = c.was ? meant(c.was, c.was) : undefined; if (cur) push("removed", null, cur, c.refs, c.id, c.comment); continue; }
      if (!c.item) continue; const cur = meant(c.item, c.was);
      if (cur) push("changed", ours(c.item, cur), cur, c.refs, c.id, c.comment); else push("added", c.item, null, c.refs, c.id, c.comment);
    }
  } else {
    for (const it of f.items) { const cur = match(it); if (cur) push("changed", ours(it, cur), cur, {}, `ITEM_${it.key}`); else push("added", it, null, {}, `ITEM_${it.key}`); }
  }
  return out;
}

// ---------------------------------------------------------------- applying accepted changes to the board

/** An outline as Edge.Cuts drawings: a polygon when it has straight sides only, else its lines, arcs and circles. */
function edgeNodes(poly: Pt[]): SNode[] {
  const tail = (): SNode[] => [["stroke", ["width", 0.05], ["type", "solid"]], ["layer", "Edge.Cuts"], ["uuid", K.newUuid()]], at = (k: string, p: Pt): SNode => [k, p[0], p[1]];
  const segs = segments(poly.map(rp)); if (segs.every((s) => s.k === "line")) return [["gr_poly", ["pts", ...poly.map((p) => ["xy", r4(p[0]), r4(p[1])] as SNode)], ["stroke", ["width", 0.05], ["type", "solid"]], ["fill", "no"], ["layer", "Edge.Cuts"], ["uuid", K.newUuid()]]];
  return segs.map((s) => s.k === "line" ? ["gr_line", at("start", s.a), at("end", s.b), ...tail()] : s.k === "arc" ? ["gr_arc", at("start", s.a), at("mid", s.m), at("end", s.b), ...tail()]
    : ["gr_circle", at("center", s.c), at("end", [r4(s.c[0] + s.r), s.c[1]]), ["stroke", ["width", 0.05], ["type", "solid"]], ["fill", "no"], ["layer", "Edge.Cuts"], ["uuid", K.newUuid()]]);
}
function keepoutNode(doc: BoardDoc, it: IdxItem): SNode {
  const cu = (doc.copper as string[]) || ["F.Cu", "B.Cu"]; const t = it.keepout || "other";
  const top = (it.z1 ?? 1) > 0, bot = (it.z0 ?? -1) < -0.01; const ls = top && !bot ? [cu[0]] : bot && !top ? [cu[cu.length - 1]] : cu;
  const a = (k: boolean): string => (k ? "not_allowed" : "allowed");
  return ["zone", ...(ls.length === 1 ? [["layer", ls[0]] as SNode] : [["layers", ...ls] as SNode]), ["uuid", K.newUuid()], ["name", it.name], ["hatch", "edge", 0.5], ["connect_pads", ["clearance", 0]], ["min_thickness", 0.25],
    ["keepout", ["tracks", a(t === "route")], ["vias", a(t === "route" || t === "via")], ["pads", a(false)], ["copperpour", a(t === "route")], ["footprints", a(t === "component" || t === "other")]],
    ["fill", ["thermal_gap", 0.5], ["thermal_bridge_width", 0.5]], ["polygon", ["pts", ...it.poly!.map((p) => ["xy", r4(p[0]), r4(p[1])] as SNode)]]];
}
function holeNode(it: IdxItem): SNode {
  const d = r4(it.d || 3.2);
  return ["footprint", "MountingHole:MountingHole_MCAD", ["layer", "F.Cu"], ["uuid", K.newUuid()], ["at", r4(it.x || 0), r4(it.y || 0)],
    ["property", "Reference", "H?", ["at", 0, -(d / 2 + 1)], ["layer", "F.SilkS"], ["hide", "yes"], ["uuid", K.newUuid()], ["effects", ["font", ["size", 1, 1], ["thickness", 0.15]]]],
    ["property", "Value", `MountingHole_${d}mm`, ["at", 0, d / 2 + 1], ["layer", "F.Fab"], ["uuid", K.newUuid()], ["effects", ["font", ["size", 1, 1], ["thickness", 0.15]]]],
    ["attr", "exclude_from_pos_files", "exclude_from_bom"],
    ["fp_circle", ["center", 0, 0], ["end", r4(d / 2 + 0.25), 0], ["stroke", ["width", 0.05], ["type", "solid"]], ["fill", "no"], ["layer", "F.CrtYd"], ["uuid", K.newUuid()]],
    ["pad", "", "np_thru_hole", "circle", ["at", 0, 0], ["size", d, d], ["drill", d], ["layers", "*.Cu", "*.Mask"], ["uuid", K.newUuid()]]];
}

/** The board changes for the accepted proposals, and the ones that could not be made (with why). */
export function applyProposals(doc: BoardDoc, ps: Proposal[]): { changes: PcbChange[]; skipped: { p: Proposal; why: string }[] } {
  const changes: PcbChange[] = [], skipped: { p: Proposal; why: string }[] = []; const loops = edgeLoops(doc); const gone = new Set<string>();
  const loopOf = (poly: Pt[] | undefined): Pt[] | undefined => [loops.outline, ...loops.cutouts].find((l): l is Pt[] => !!l && sameShape(simplify(ccw(l)), poly, 0.02));
  const removeLoop = (loop: Pt[] | undefined): void => { if (loop) for (const id of loops.itemsOf(loop)) { if (gone.has(id)) continue; const it = doc.items.get(id); if (it) { gone.add(id); changes.push(removedChange(it)); } } };
  // the board as it is now, not as it was when the proposal was listed: somebody else may have taken it meanwhile
  let items: IdxItem[] | null = null; const now = (): IdxItem[] => (items = items || idxItems(doc));
  for (const p of ps) {
    if (!p.applicable) { skipped.push({ p, why: p.why || "Not applicable" }); continue; }
    const it = p.item, was = p.was;
    try {
      if (p.itemKind === "board" || p.itemKind === "cutout") {
        const old = was ? loopOf(was.poly) : undefined, reshape = p.kind !== "removed" && !!it && !!it.poly && (!was || !sameShape(was.poly, it.poly));
        if (reshape && loopOf(it!.poly)) continue;   // the board has it already
        if (was && !old && (reshape || p.kind === "removed")) { if (p.kind !== "removed") skipped.push({ p, why: "This edge of the board has changed since: send the change again from the CAD tool." }); continue; }
        if (reshape || p.kind === "removed") removeLoop(old);
        if (reshape) for (const node of edgeNodes(it!.poly!)) changes.push(addedChange(doc, node));
        if (p.itemKind === "board" && it && was && it.thickness && !near(it.thickness, was.thickness, 0.001)) skipped.push({ p, why: `Board thickness ${it.thickness} mm: set it in Board Setup > Physical Stackup${reshape ? " (the outline was taken)" : ""}.` });
      } else if (p.itemKind === "keepout") {
        const cur = was ? doc.items.get(was.key) : undefined;
        if (p.kind === "removed") { if (cur) changes.push(removedChange(cur)); }
        else if (p.kind === "added" || !cur) { if (!now().some((i) => i.kind === "keepout" && i.keepout === it!.keepout && sameShape(i.poly, it!.poly))) changes.push(addedChange(doc, keepoutNode(doc, it!))); }
        else {
          const node = clone(cur.node); const poly = K.kid(node, "polygon"); if (poly) { const i = node.indexOf(poly); node[i] = ["polygon", ["pts", ...it!.poly!.map((q) => ["xy", r4(q[0]), r4(q[1])] as SNode)]]; } for (const f of K.kids(node, "filled_polygon")) node.splice(node.indexOf(f), 1);
          // on another side, or for something else ("other" says nothing of that): as a new one like it would be.  A rule area has no height.
          const like = keepoutNode(doc, it!), take = (...names: string[]): void => { const is = (c: SNode[number]): boolean => isList(c) && names.includes(K.str(c[0])), i = node.findIndex(is), by = like.find(is); if (i >= 0 && by) node[i] = by; }, sides = (k: IdxItem): string => `${(k.z1 ?? 1) > 0} ${(k.z0 ?? -1) < -0.01}`;
          if (sides(was!) !== sides(it!)) take("layer", "layers"); if (it!.keepout && it!.keepout !== "other" && it!.keepout !== was!.keepout) take("keepout");
          changes.push(replacedChange(cur, node));
        }
      } else if (p.itemKind === "hole") {
        const fp = was && was.owner ? doc.items.get(was.owner) : undefined;
        if (p.kind === "added") { if (!now().some((i) => i.kind === "hole" && Math.hypot(i.x! - it!.x!, i.y! - it!.y!) < 0.01 && near(i.d, it!.d, 0.01))) changes.push(addedChange(doc, holeNode(it!))); }
        else if (p.kind === "removed") { if (fp) changes.push(removedChange(fp)); }
        else if (fp && it) {
          const node = clone(fp.node), [x, y, a] = K.atOf(node), at = now().find((i) => i.key === was!.key) || was!; setFootprintAt(node, r4(x + (it.x! - at.x!)), r4(y + (it.y! - at.y!)), a);
          if (it.d && was && !near(it.d, was.d, 0.001)) for (const pad of K.kids(node, "pad")) { const dr = K.kid(pad, "drill"), sz = K.kid(pad, "size"); if (dr) dr[1] = it.d; if (sz && K.str(pad[2]) === "np_thru_hole") { sz[1] = it.d; sz[2] = it.d; } }
          changes.push(replacedChange(fp, node));
        }
      } else if (p.itemKind === "component" && it && was) {
        const fp = doc.items.get(was.key); if (!fp) { skipped.push({ p, why: "The part is no longer on the board." }); continue; }
        if ((K.kid(fp.node, "locked") || fp.node.includes("locked"))) { skipped.push({ p, why: `${was.name} is locked: unlock it to take the move.` }); continue; }
        let node = clone(fp.node);
        if ((it.side || "top") !== (was.side || "top")) node = flipFootprintNode(node);
        const [, , a0] = K.atOf(node); rotateFootprintNode(node, norm180((it.rot || 0) - a0));
        const [, , a1] = K.atOf(node); setFootprintAt(node, r4(it.x!), r4(it.y!), a1);
        if (!near(it.height, was.height, 0.01) && it.height !== undefined && !it.heightGuess) setField(node, "Height", String(r4(it.height)));
        changes.push(replacedChange(fp, node));
      }
    } catch (e) { skipped.push({ p, why: (e as Error).message }); }
  }
  return { changes, skipped };
}
function setField(node: SNode, name: string, value: string): void {
  const p = K.kids(node, "property").find((q) => K.str(q[1]) === name);
  if (p) { p[2] = value; return; }
  const [x, y] = K.atOf(node);
  node.push(["property", name, value, ["at", 0, 0, 0], ["layer", "F.Fab"], ["hide", "yes"], ["uuid", K.newUuid()], ["effects", ["font", ["size", 1, 1], ["thickness", 0.15]]]]);
  void x; void y;
}

// ---------------------------------------------------------------- the exchange, step by step

/** The baseline to send: every item, and the state that records it as agreed. */
export function baselineExport(doc: BoardDoc, state: IdxState, o: { date?: Date; thickness?: number; creator?: string; heights?: Map<string, number> } = {}): { xml: string; file: string; state: IdxState; items: IdxItem[] } {
  const items = keepHeights(idxItems(doc, o), state.baseline ? state.baseline.items : []); const date = (o.date || new Date()).toISOString();
  const xml = writeIdx({ kind: "baseline", items, date: o.date, creator: o.creator });
  // what waits from the link to Onshape, or was answered to it, has nothing to do with the baseline
  const link = { ...(state.inbox && state.inbox.from === "Onshape" ? { inbox: state.inbox } : {}), ...(state.answer ? { answer: state.answer } : {}) };
  return { xml, file: "ECAD Baseline.idx", items, state: { version: 1, baseline: { date, sequence: 0, items }, pending: null, sequence: 0, ...link } };
}
/** The baseline both sides last agreed, as a file (for an MCAD add-in that starts from it); null when there is none.
 *  With the board's items as they are `now`, parts that were agreed with an estimated height come with their real one. */
export function agreedBaseline(state: IdxState, o: { date?: Date; creator?: string; now?: IdxItem[] } = {}): { xml: string; file: string; items: IdxItem[] } | null {
  if (!state.baseline) return null; const items = takeHeights(state.baseline.items, o.now || []);
  return { xml: writeIdx({ kind: "baseline", items, date: o.date, creator: o.creator, description: "ECAD agreed baseline" }), file: "ECAD Agreed Baseline.idx", items };
}
/** An MCAD proposal kept for review here (an add-in sent it); its changes are counted, the file kept as sent. */
export function holdProposal(state: IdxState, f: IdxFile, idx: string, o: { file?: string; by?: string; date?: Date } = {}): IdxState {
  const n = f.changes.length || f.items.length;
  return { ...state, inbox: { file: o.file || `${f.system || "MCAD"} proposal.idx`, date: (o.date || new Date()).toISOString(), from: f.system || "MCAD", by: o.by || f.creator || undefined, changes: n, idx } };
}

/** The changes since the agreed baseline as an incremental proposal; null when nothing changed. */
export function changesExport(doc: BoardDoc, state: IdxState, o: { date?: Date; thickness?: number; creator?: string; heights?: Map<string, number> } = {}): { xml: string; file: string; state: IdxState; diff: IdxDiff } | null {
  if (!state.baseline) return null;
  const now = keepHeights(idxItems(doc, o), state.baseline.items); const diff = diffItems(state.baseline.items, now);
  if (!diff.added.length && !diff.removed.length && !diff.changed.length) return null;
  const seq = state.sequence + 1; const changes: IdxChangeOut[] = [];
  for (const it of diff.added) changes.push({ item: it, comment: `New ${KIND_WORD[it.kind].toLowerCase()} ${it.name}` });
  for (const c of diff.changed) changes.push({ item: c.now, was: c.was, comment: `${c.now.name}: ${c.what.join(", ")}` });
  for (const it of diff.removed) changes.push({ deleted: it, comment: `Removed ${KIND_WORD[it.kind].toLowerCase()} ${it.name}` });
  const xml = writeIdx({ kind: "changes", items: [], changes, date: o.date, creator: o.creator, description: `ECAD changes ${seq}` });
  const file = `ECAD Changes ${seq}.idx`;
  return { xml, file, diff, state: { ...state, baseline: { ...state.baseline, items: takeHeights(state.baseline.items, now) }, sequence: seq, pending: { file, date: (o.date || new Date()).toISOString(), items: diff.added.concat(diff.changed.map((c) => c.now)), removed: diff.removed.map((i) => i.key) } } };
}
/** Merge accepted changes into the agreed baseline (by key; removed keys dropped). */
export function mergeBaseline(base: IdxItem[], items: IdxItem[], removed: string[]): IdxItem[] {
  const m = new Map(oneKeyEach(base).map((i) => [i.key, i])); for (const k of removed) m.delete(k); for (const i of items) m.set(i.key, i); return Array.from(m.values());
}
/** The MCAD side's answer to our proposal: which changes it took.  Accepted ones join the baseline; rejected ones are listed. */
export function takeResponse(state: IdxState, f: IdxFile): { state: IdxState; accepted: string[]; rejected: { name: string; comment?: string }[] } {
  if (!state.pending || !state.baseline) return { state, accepted: [], rejected: [] };
  const acc: IdxItem[] = [], rem: string[] = [], accepted: string[] = [], rejected: { name: string; comment?: string }[] = [];
  const pend = new Map(state.pending.items.map((i) => [i.key, i]));
  for (const c of f.changes) {
    const it = c.item || c.was; if (!it) continue; const key = it.key; const ok = c.accepted !== false;
    // what the MCAD side took is what its answer says: two people may pull at once, and the board may have moved on since
    if (ok) { if (c.kind === "removed" || state.pending.removed.includes(key) && !c.item) rem.push(key); else acc.push({ ...pend.get(key), ...it }); accepted.push(it.name); }
    else rejected.push({ name: it.name, comment: c.comment });
  }
  // a response that names no change answers the whole proposal
  if (!f.changes.length) { acc.push(...state.pending.items); rem.push(...state.pending.removed); accepted.push(...state.pending.items.map((i) => i.name)); }
  return { state: { ...state, baseline: { ...state.baseline, date: new Date().toISOString(), sequence: state.sequence, items: mergeBaseline(state.baseline.items, acc, rem) }, pending: null }, accepted, rejected };
}
/** Our answer to an MCAD proposal: each change accepted or rejected (with why), naming their items by their ids. */
export function responseExport(f: IdxFile, decided: { p: Proposal; accepted: boolean; comment?: string }[], seq: number, o: { date?: Date; creator?: string } = {}): { xml: string; file: string } {
  const changes: IdxChangeOut[] = decided.map((d) => ({ id: d.p.id, accepted: d.accepted, comment: d.comment, refs: d.p.refs.newItem || d.p.refs.predecessor || d.p.refs.deleted ? d.p.refs : undefined, item: d.p.refs.newItem ? undefined : d.p.item || undefined, deleted: d.p.refs.deleted || d.p.kind !== "removed" ? undefined : d.p.was || undefined }));
  return { xml: writeIdx({ kind: "response", items: [], changes, date: o.date, creator: o.creator, description: `ECAD response ${seq} to ${f.system || "MCAD"}` }), file: `ECAD Response ${seq}.idx` };
}
/** After taking an MCAD proposal: what was accepted joins the baseline (as the board now has it).  The Onshape link keeps
 *  what it agreed with Onshape by itself, so a proposal of its leaves the add-ins' baseline alone and gets its answer here.
 *  An add-in's proposal leaves `reviewed`: its next pull tells the person there what was turned down, and why. */
export function afterProposal(doc: BoardDoc, state: IdxState, decided: { p: Proposal; accepted: boolean; comment?: string }[], o: { heights?: Map<string, number> } = {}): IdxState {
  const box = state.inbox;
  const said: IdxAnswer | null = box ? { file: box.file, date: box.date, from: box.from, decided: decided.map(({ p, accepted, comment }) => ({ id: p.id, key: p.was ? p.was.key : p.item ? p.item.key : "", name: p.name, kind: p.kind, accepted, ...(comment ? { comment } : {}) })) } : null;
  if (box && box.from === "Onshape") return { ...state, inbox: null, answer: said };
  if (said) state = { ...state, reviewed: said };
  const seq = state.sequence + 1; if (!state.baseline) return { ...state, inbox: null, sequence: seq };
  const items = keepHeights(agreedKeys(state.baseline.items, idxItems(doc, o)), state.baseline.items), now = new Map(items.map((i) => [i.key, i])); const acc: IdxItem[] = [], rem: string[] = [];
  for (const d of decided) { if (!d.accepted) continue; const k = d.p.was ? d.p.was.key : d.p.item ? d.p.item.key : ""; if (d.p.kind === "removed") rem.push(k); else { const it = now.get(k); if (it) acc.push(it); } }
  // a new item (an MCAD hole or keep-out) has a new key on the board: take every item the baseline does not know yet
  for (const it of now.values()) if (!state.baseline.items.some((b) => b.key === it.key) && decided.some((d) => d.accepted && d.p.kind === "added" && d.p.itemKind === it.kind)) acc.push(it);
  return { ...state, inbox: null, sequence: seq, baseline: { ...state.baseline, date: new Date().toISOString(), items: mergeBaseline(takeHeights(state.baseline.items, items), acc, rem) } };
}

/** The board items a proposal is about, to highlight while it is looked at. */
export function proposalIds(doc: BoardDoc, p: Proposal): string[] {
  const w = p.was; if (!w) return [];
  if (w.kind === "component" || w.kind === "keepout") return doc.items.has(w.key) ? [w.key] : [];
  if (w.kind === "hole") return w.owner && doc.items.has(w.owner) ? [w.owner] : [];
  const L = edgeLoops(doc); const loop = [L.outline, ...L.cutouts].find((l): l is Pt[] => !!l && samePoly(simplify(ccw(l)), w.poly, 0.02));
  return loop ? L.itemsOf(loop) : [];
}
/** Where a proposal is, to bring into view. */
export function proposalAt(p: Proposal): Pt | null {
  const it = p.item || p.was; if (!it) return null;
  if (it.x !== undefined && it.y !== undefined) return [it.x, it.y];
  return it.poly && it.poly.length ? centroid(it.poly) : null;
}
