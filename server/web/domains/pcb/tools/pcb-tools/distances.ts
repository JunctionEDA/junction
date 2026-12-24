// pcb-tools/distances.ts — copper shapes and the distances between them.
import type { Arc3, Box, CopperShape, PadInfo, PolyShape, Pt, RectShape } from "./types";
import { distSeg, pointInPoly } from "./hit";
import { K } from "./state";
import { rotator } from "./util";
import { readShape } from "../../fab/model";
import { customPolys } from "../../fab/plot";
import { union as unionPolys } from "../../fab/poly";

// ---------------------------------------------------------------- shapes and distances (copper geometry)
// A copper shape is a core (point, segment, polyline, axis-turned rectangle or polygon) plus an outward
// offset r: circle = point + r, track = segment + w/2, roundrect = shrunk rectangle + corner radius.  The gap
// between two shapes is the core distance less both offsets, clamped at zero when they overlap.
export function segsIntersect(p1: Pt, p2: Pt, p3: Pt, p4: Pt) {
  const o = (a: Pt, b: Pt, c: Pt) => { const v = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); return Math.abs(v) < 1e-12 ? 0 : Math.sign(v); };
  const on = (a: Pt, b: Pt, c: Pt) => Math.min(a[0], b[0]) - 1e-9 <= c[0] && c[0] <= Math.max(a[0], b[0]) + 1e-9 && Math.min(a[1], b[1]) - 1e-9 <= c[1] && c[1] <= Math.max(a[1], b[1]) + 1e-9;
  const o1 = o(p1, p2, p3), o2 = o(p1, p2, p4), o3 = o(p3, p4, p1), o4 = o(p3, p4, p2);
  if (o1 !== o2 && o3 !== o4 && o1 && o2 && o3 && o4) return true;
  return (o1 === 0 && on(p1, p2, p3)) || (o2 === 0 && on(p1, p2, p4)) || (o3 === 0 && on(p3, p4, p1)) || (o4 === 0 && on(p3, p4, p2));
}
export const dPS = (p: Pt, a: Pt, b: Pt) => distSeg(p[0], p[1], a[0], a[1], b[0], b[1]);
export function segSegDist(a: Pt, b: Pt, c: Pt, d: Pt) { return segsIntersect(a, b, c, d) ? 0 : Math.min(dPS(a, c, d), dPS(b, c, d), dPS(c, a, b), dPS(d, a, b)); }
/**
 * DRC_TEST_PROVIDER_COPPER_CLEARANCE::testZonesToZones' collision: walking P's outline edges in order, and for each
 * Q's in order, the first pair nearer than `clr` (its distance and the point on P's edge nearest Q's), else null.
 * Several outlines walk one after the other.
 */
export function firstEdgeConflict(P: Pt[][], Q: Pt[][], clr: number): { gap: number; p: Pt } | null {
  const segs: [Pt, Pt][] = []; for (const q of Q) for (let j = 0; j < q.length; j++) segs.push([q[j], q[(j + 1) % q.length]]);
  const cell = Math.max(clr * 2, 0.5), grid = new Map<string, number[]>(), big: number[] = [];
  segs.forEach(([c, e], j) => {
    const x0 = Math.floor((Math.min(c[0], e[0]) - clr) / cell), x1 = Math.floor((Math.max(c[0], e[0]) + clr) / cell), y0 = Math.floor((Math.min(c[1], e[1]) - clr) / cell), y1 = Math.floor((Math.max(c[1], e[1]) + clr) / cell);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 4096) { big.push(j); return; }
    for (let gx = x0; gx <= x1; gx++) for (let gy = y0; gy <= y1; gy++) { const k = gx + "," + gy; const l = grid.get(k); if (l) l.push(j); else grid.set(k, [j]); }
  });
  for (const poly of P) for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length]; const cand = new Set<number>(big);
    const x0 = Math.floor(Math.min(a[0], b[0]) / cell), x1 = Math.floor(Math.max(a[0], b[0]) / cell), y0 = Math.floor(Math.min(a[1], b[1]) / cell), y1 = Math.floor(Math.max(a[1], b[1]) / cell);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 4096) segs.forEach((_, j) => cand.add(j));
    else for (let gx = x0; gx <= x1; gx++) for (let gy = y0; gy <= y1; gy++) for (const j of grid.get(gx + "," + gy) || []) cand.add(j);
    for (const j of [...cand].sort((x, y) => x - y)) {
      // in whole nanometres, as KiCad measures
      const [c, e] = segs[j]; const d = segSegDist(a, b, c, e); if (!(Math.round(d * 1e6) < Math.round(clr * 1e6))) continue;
      // the point of P's edge nearest Q's edge
      const near = (p: Pt): Pt => { const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy; const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0; return [a[0] + t * dx, a[1] + t * dy]; };
      const pc = near(c), pe = near(e); const p = Math.hypot(pc[0] - c[0], pc[1] - c[1]) <= Math.hypot(pe[0] - e[0], pe[1] - e[1]) ? pc : pe;
      return { gap: d, p };
    }
  }
  return null;
}
/** Closed polygons (arrays of points): 0 when they touch or one holds the other, else the least vertex-to-edge gap. */
export function polyPolyDist(P: Pt[], Q: Pt[]) {
  if (P.some(([x, y]) => pointInPoly(Q, x, y)) || Q.some(([x, y]) => pointInPoly(P, x, y))) return 0;
  let d = Infinity;
  for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; for (let j = 0; j < Q.length; j++) { const c = Q[j], e = Q[(j + 1) % Q.length]; if (segsIntersect(a, b, c, e)) return 0; d = Math.min(d, dPS(a, c, e), dPS(c, a, b)); } }
  return d;
}
export function polySegDist(P: Pt[], a: Pt, b: Pt) {
  if (pointInPoly(P, a[0], a[1]) || pointInPoly(P, b[0], b[1])) return 0; let d = Infinity;
  for (let i = 0; i < P.length; i++) { const c = P[i], e = P[(i + 1) % P.length]; if (segsIntersect(a, b, c, e)) return 0; d = Math.min(d, dPS(a, c, e), dPS(b, c, e), dPS(c, a, b), dPS(e, a, b)); }
  return d;
}
/** Do two closed polygons share interior area (touching along an edge or at a corner does not count)? */
export function polysOverlap(P: Pt[], Q: Pt[]) {
  // inside and off every edge (polyPointDist is 0 for any point inside, so the edges are measured here)
  const edgeDist = (R: Pt[], p: Pt) => { let d = Infinity; for (let i = 0; i < R.length; i++) d = Math.min(d, dPS(p, R[i], R[(i + 1) % R.length])); return d; };
  const strictInside = (R: Pt[], p: Pt) => pointInPoly(R, p[0], p[1]) && edgeDist(R, p) > 1e-6;
  if (P.some((p: Pt) => strictInside(Q, p)) || Q.some((p: Pt) => strictInside(P, p))) return true;
  // equal-width boxes side by side meet only at corners on each other's edges: an edge's middle shows the overlap
  const mid = (R: Pt[], i: number): Pt => { const a = R[i], b = R[(i + 1) % R.length]; return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; };
  if (P.some((_p: Pt, i: number) => strictInside(Q, mid(P, i))) || Q.some((_q: Pt, i: number) => strictInside(P, mid(Q, i)))) return true;
  const o = (a: Pt, b: Pt, c: Pt) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; for (let j = 0; j < Q.length; j++) { const c = Q[j], d = Q[(j + 1) % Q.length]; if (o(a, b, c) * o(a, b, d) < -1e-12 && o(c, d, a) * o(c, d, b) < -1e-12) return true; } }
  return false;
}
export function polyPointDist(P: Pt[], p: Pt) { if (pointInPoly(P, p[0], p[1])) return 0; let d = Infinity; for (let i = 0; i < P.length; i++) d = Math.min(d, dPS(p, P[i], P[(i + 1) % P.length])); return d; }
/** The core of a rectangle shape as a polygon (the rounding radius taken off each side). */
export function rectCore(rc: Pick<RectShape, "x" | "y" | "w" | "h"> & { rot?: number; rr?: number }) { const R = rotator(rc.rot || 0); const hw = Math.max(rc.w / 2 - (rc.rr || 0), 0), hh = Math.max(rc.h / 2 - (rc.rr || 0), 0); return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([lx, ly]) => { const [dx, dy] = R(lx, ly); return [rc.x + dx, rc.y + dy]; }); }
export function rectPointDist(rc: RectShape, p: Pt) { const [lx, ly] = rotator(-(rc.rot || 0))(p[0] - rc.x, p[1] - rc.y); const hw = Math.max(rc.w / 2 - (rc.rr || 0), 0), hh = Math.max(rc.h / 2 - (rc.rr || 0), 0); return Math.hypot(Math.max(Math.abs(lx) - hw, 0), Math.max(Math.abs(ly) - hh, 0)); }
export const shapeOffset = (s: CopperShape) => s.t === "poly" ? 0 : s.t === "rect" ? (s.rr || 0) : (s.r || 0);
export const shapeSegs = (s: CopperShape): Pt[][] => s.t === "seg" ? [[s.a, s.b]] : s.t === "path" ? s.pts.slice(0, -1).map((p: Pt, i: number) => [p, s.pts[i + 1]]) : [];
/** Distance between two shape cores; 0 when they overlap. */
export function coreDist(s1: CopperShape, s2: CopperShape): number {
  const rank: Record<string, number> = { circle: 0, seg: 1, path: 1, rect: 2, poly: 3 };
  if (rank[s1.t] > rank[s2.t]) return coreDist(s2, s1);
  const a = s1.t, b = s2.t;
  if (a === "circle") {
    const p = [s1.x, s1.y];
    if (b === "circle") return Math.hypot(s2.x - s1.x, s2.y - s1.y);
    if (b === "seg" || b === "path") return Math.min(...shapeSegs(s2).map(([c, d]) => dPS(p, c, d)));
    if (b === "rect") return rectPointDist(s2, p);
    return polyPointDist(s2.pts, p);
  }
  if (a === "seg" || a === "path") {
    const segs = shapeSegs(s1);
    if (b === "seg" || b === "path") { let d = Infinity; for (const [p, q] of segs) for (const [c, e] of shapeSegs(s2)) { d = Math.min(d, segSegDist(p, q, c, e)); if (d === 0) return 0; } return d; }
    const P = b === "rect" ? rectCore(s2) : (s2 as PolyShape).pts; let d = Infinity; for (const [p, q] of segs) { d = Math.min(d, polySegDist(P, p, q)); if (d === 0) return 0; } return d;
  }
  if (a === "rect") return polyPolyDist(rectCore(s1), b === "rect" ? rectCore(s2) : (s2 as PolyShape).pts);
  if ((s1 as PolyShape).solid || (s2 as PolyShape).solid) return polyPolyDist((s1 as PolyShape).pts, (s2 as PolyShape).pts);
  return Infinity;   // zone against zone: the filler's business
}
export const shapeGap = (s1: CopperShape, s2: CopperShape) => Math.max(0, coreDist(s1, s2) - shapeOffset(s1) - shapeOffset(s2));
/** SEG::NearestPoint( p ): the point of a..b nearest p. */
export function nearestOnSeg(p: Pt, a: Pt, b: Pt): Pt {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy; const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return [a[0] + t * dx, a[1] + t * dy];
}
/** SEG::NearestPoint( SEG ): where the two cross, else the point of a..b nearest c..d (KiCad's four candidates in order). */
export function segNearestToSeg(a: Pt, b: Pt, c: Pt, d: Pt): { p: Pt; d2: number } {
  if (segsIntersect(a, b, c, d)) {
    const r = [b[0] - a[0], b[1] - a[1]], q = [d[0] - c[0], d[1] - c[1]], den = r[0] * q[1] - r[1] * q[0];
    if (Math.abs(den) > 1e-15) { const t = ((c[0] - a[0]) * q[1] - (c[1] - a[1]) * q[0]) / den; return { p: [a[0] + t * r[0], a[1] + t * r[1]], d2: 0 }; }
    // collinear overlap: the first of the four candidates that lies on the other segment
    for (const p of [a, b, c, d]) if (dPS(p, a, b) < 1e-9 && dPS(p, c, d) < 1e-9) return { p: p.slice() as Pt, d2: 0 };
  }
  const o0 = nearestOnSeg(a, c, d), o1 = nearestOnSeg(b, c, d), o2 = nearestOnSeg(c, a, b), o3 = nearestOnSeg(d, a, b);
  const outs: Pt[] = [a, b, o2, o3];
  const dist = [Math.hypot(o0[0] - a[0], o0[1] - a[1]), Math.hypot(o1[0] - b[0], o1[1] - b[1]), Math.hypot(o2[0] - c[0], o2[1] - c[1]), Math.hypot(o3[0] - d[0], o3[1] - d[1])];
  let k = 0; for (let i = 1; i < 4; i++) if (dist[i] < dist[k]) k = i;
  return { p: outs[k].slice() as Pt, d2: dist[k] * dist[k] };
}
/** A shape's core as segments (a point is a segment of no length; a rectangle or polygon its closed outline). */
function coreSegs(s: CopperShape): [Pt, Pt][] {
  if (s.t === "circle") return [[[s.x, s.y], [s.x, s.y]]];
  if (s.t === "seg") return [[s.a, s.b]];
  if (s.t === "path") return s.pts.slice(0, -1).map((p, i) => [p, s.pts[i + 1]] as [Pt, Pt]);
  const P = s.t === "rect" ? rectCore(s) : s.pts; return P.map((p, i) => [p, P[(i + 1) % P.length]] as [Pt, Pt]);
}
/**
 * SHAPE::NearestPoints: the closest pair of points of the two shapes' outlines — the closest points of their cores
 * (a segment pair's nearest points are an end of one and its projection on the other), each moved toward the other by
 * its own radius.  Used for a marker's two-point path (DRC_TEST_PROVIDER::reportTwoShapeGeometry).
 */
export function nearestPoints(s1: CopperShape, s2: CopperShape): [Pt, Pt] {
  let best: [Pt, Pt] = [[0, 0], [0, 0]], bd = Infinity;
  for (const [a, b] of coreSegs(s1)) for (const [c, d] of coreSegs(s2)) {
    if (segsIntersect(a, b, c, d) && !(a[0] === b[0] && a[1] === b[1]) && !(c[0] === d[0] && c[1] === d[1])) { const p = segNearestToSeg(a, b, c, d).p; return [p, p]; }
    for (const [p, q] of [[a, nearestOnSeg(a, c, d)], [b, nearestOnSeg(b, c, d)], [nearestOnSeg(c, a, b), c], [nearestOnSeg(d, a, b), d]] as [Pt, Pt][]) {
      const dd = Math.hypot(q[0] - p[0], q[1] - p[1]); if (dd < bd) { bd = dd; best = [p, q]; }
    }
  }
  const [p, q] = best, L = Math.hypot(q[0] - p[0], q[1] - p[1]); if (!(L > 0)) return [p.slice() as Pt, q.slice() as Pt];
  const r1 = shapeOffset(s1), r2 = shapeOffset(s2), ux = (q[0] - p[0]) / L, uy = (q[1] - p[1]) / L;
  return [[p[0] + ux * r1, p[1] + uy * r1], [q[0] - ux * r2, q[1] - uy * r2]];
}
/**
 * SHAPE::Collide's aLocation for item `s1` tested against `s2` (shape_collisions.cpp): two circles meet half way
 * between their centres; a circle reports the point of the other shape nearest its centre (SHAPE_CIRCLE::Collide( SEG )),
 * where its outline crosses a segment through the centre; any other shape reports the point of its own core nearest the
 * other (SEG::NearestPoint( SEG ): the crossing, else the nearest of the four end candidates).
 */
export function collisionPoint(s1: CopperShape, s2: CopperShape): Pt {
  if (s1.t === "circle" && s2.t === "circle") return [(s1.x + s2.x) / 2, (s1.y + s2.y) / 2];
  if (s1.t === "circle") {
    const c: Pt = [s1.x, s1.y]; let best: Pt = c, bd = Infinity;
    for (const [a, b] of coreSegs(s2)) {
      const pn = nearestOnSeg(c, a, b), d = Math.hypot(pn[0] - c[0], pn[1] - c[1]);
      if (d < bd) { bd = d; best = pn; }
    }
    if (bd < 1e-9 && s1.r > 0) {
      // Intersect( aSeg )[0]: the first point of the circle on the segment through its centre
      for (const [a, b] of coreSegs(s2)) {
        const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy); if (!(l > 0) || dPS(c, a, b) > 1e-9) continue;
        const ux = dx / l, uy = dy / l;
        for (const k of [-1, 1]) { const q: Pt = [c[0] + k * s1.r * ux, c[1] + k * s1.r * uy]; if (dPS(q, a, b) < 1e-9) return q; }
      }
    }
    return best;
  }
  let best: Pt | null = null, bd = Infinity;
  for (const [a, b] of coreSegs(s1)) for (const [c, d] of coreSegs(s2)) {
    const r = segNearestToSeg(a, b, c, d); if (r.d2 < bd) { bd = r.d2; best = r.p; if (bd === 0) return best; }
  }
  return best || [0, 0];
}
export function shapeBBox(s: CopperShape): Box {
  const o = shapeOffset(s); let pts: Pt[];
  if (s.t === "circle") pts = [[s.x, s.y]]; else if (s.t === "seg") pts = [s.a, s.b]; else if (s.t === "path" || s.t === "poly") pts = s.pts; else pts = rectCore(s);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return [x0 - o, y0 - o, x1 + o, y1 + o];
}
export const boxesTouch = (a: Box, b: Box, slop: number) => !(b[0] > a[2] + slop || b[2] < a[0] - slop || b[1] > a[3] + slop || b[3] < a[1] - slop);
/** Points along an arc from kicad-canvas's arcFrom3 result, start to end; chords stay within 0.1 µm of the arc. */
export function arcPoints(arc: Arc3, start: Pt, end: Pt) {
  let sweep = arc.anticlockwise ? arc.a0 - arc.a1 : arc.a1 - arc.a0; sweep = ((sweep % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI); if (sweep === 0) sweep = 2 * Math.PI;
  const step = arc.r > 1e-4 ? 2 * Math.acos(Math.max(-1, 1 - 1e-4 / arc.r)) : Math.PI / 24;
  const n = Math.min(4096, Math.max(4, Math.ceil(sweep / step))); const out = [start.slice()];
  for (let i = 1; i < n; i++) { const t = arc.a0 + (arc.anticlockwise ? -1 : 1) * sweep * i / n; out.push([arc.x + arc.r * Math.cos(t), arc.y + arc.r * Math.sin(t)]); }
  out.push(end.slice()); return out;
}
export function arcLength(arc: Pick<Arc3, "a0" | "a1" | "r" | "anticlockwise">) { let sweep = arc.anticlockwise ? arc.a0 - arc.a1 : arc.a1 - arc.a0; sweep = ((sweep % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI); return arc.r * sweep; }
/** The copper outline of a pad from padsOf: a disc, a stadium, or a (rounded) rectangle — trapezoids, chamfers and custom pads take their bounding rectangle. */
export function padShape(p0: Pick<PadInfo, "shape" | "x" | "y" | "w" | "h" | "rot"> & { node?: SNode; off?: number[] }): CopperShape {
  // PAD::ShapePos: the copper sits at the anchor (the hole) plus the drill offset turned with the pad
  let p = p0;
  if (p0.off && (p0.off[0] || p0.off[1])) { const d = rotator(p0.rot)(p0.off[0], p0.off[1]); p = Object.assign({}, p0, { x: p0.x + d[0], y: p0.y + d[1] }); }
  if (p.shape === "circle") return { t: "circle", x: p.x, y: p.y, r: Math.min(p.w, p.h) / 2 };
  if (p.shape === "oval") {
    const long = Math.max(p.w, p.h), short = Math.min(p.w, p.h); const half = (long - short) / 2; const d = rotator(p.rot)(p.w >= p.h ? half : 0, p.w >= p.h ? 0 : half);
    return half > 1e-9 ? { t: "seg", a: [p.x - d[0], p.y - d[1]], b: [p.x + d[0], p.y + d[1]], r: short / 2 } : { t: "circle", x: p.x, y: p.y, r: short / 2 };
  }
  let rr = 0; if (p.shape === "roundrect") { const n = p.node && K.kid(p.node, "roundrect_rratio"); rr = (n ? K.num(n[1]) : 0.25) * Math.min(p.w, p.h); }
  // the parser makes a roundrect with chamfered corners a CHAMFERED_RECT: cut corners, the others keep their rounding
  const ch = p.node && (p.shape === "roundrect" || p.shape === "rect") ? K.kid(p.node, "chamfer") : null;
  const cr = p.node && K.kid(p.node, "chamfer_ratio"); const cs = ch && cr ? K.num(cr[1], 0) * Math.min(p.w, p.h) : 0;
  if (ch && cs > 1e-9) {
    const cut = new Set(ch.slice(1).map((x) => K.str(x as SNode)));
    const hw = p.w / 2, hh = p.h / 2, R = rotator(p.rot), pts: Pt[] = [];
    const corners: [string, number, number, number][] = [["top_left", -hw, -hh, 180], ["top_right", hw, -hh, 270], ["bottom_right", hw, hh, 0], ["bottom_left", -hw, hh, 90]];
    for (const [name, cx, cy, a0] of corners) {
      const sx = Math.sign(cx), sy = Math.sign(cy);
      if (cut.has(name)) {
        // walk clockwise (y down): the point before the corner, then the one after
        const before: Pt = a0 === 180 ? [cx, cy + cs] : a0 === 270 ? [cx - cs, cy] : a0 === 0 ? [cx, cy - cs] : [cx + cs, cy];
        const after: Pt = a0 === 180 ? [cx + cs, cy] : a0 === 270 ? [cx, cy + cs] : a0 === 0 ? [cx - cs, cy] : [cx, cy - cs];
        pts.push(before, after);
      } else if (rr > 1e-9) {
        const r = Math.min(rr, hw, hh), ox = cx - sx * r, oy = cy - sy * r;
        for (let i = 0; i <= 8; i++) { const t = (a0 + 90 * i / 8) * Math.PI / 180; pts.push([ox + r * Math.cos(t), oy + r * Math.sin(t)]); }
      } else pts.push([cx, cy]);
    }
    return { t: "poly", solid: true, pts: pts.map(([x, y]) => { const [dx, dy] = R(x, y); return [p.x + dx, p.y + dy] as Pt; }) };
  }
  // custom pads (the anchor and its primitives merged) and trapezoids: their outline, turned and moved onto the board
  if (p.node && (p.shape === "custom" || p.shape === "trapezoid")) {
    const sh = readShape(p.node as never, p.shape, null); let local: Pt[] | null = null;
    if (sh.shape === "trapezoid") {
      const hx = sh.w / 2, hy = sh.h / 2, dx = sh.delta[0] / 2, dy = sh.delta[1] / 2;
      local = [[-hx - dy, hy + dx], [hx + dy, hy - dx], [hx - dy, -hy + dx], [-hx + dy, -hy - dx]];
    } else if (sh.shape === "custom") {
      let best = 0;
      for (const q of unionPolys(customPolys(sh)) as Pt[][]) { let a = 0; for (let i = 0; i < q.length; i++) { const u = q[i], v = q[(i + 1) % q.length]; a += u[0] * v[1] - v[0] * u[1]; } if (Math.abs(a) > best) { best = Math.abs(a); local = q; } }
      // without the points in line with their neighbours (on whole nanometres): Clipper2's ports keep different ones
      // where two primitives share an edge, and the outline is the same without them
      if (local) { const L = local, n = (v: number) => Math.round(v * 1e6); local = L.filter((u, i) => { const a = L[(i + L.length - 1) % L.length], b = L[(i + 1) % L.length]; return (n(u[0]) - n(a[0])) * (n(b[1]) - n(u[1])) - (n(u[1]) - n(a[1])) * (n(b[0]) - n(u[0])) !== 0; }); }
    }
    if (local && local.length >= 3) { const R = rotator(p.rot); return { t: "poly", solid: true, pts: local.map(([x, y]) => { const [dx, dy] = R(x, y); return [p.x + dx, p.y + dy] as Pt; }) }; }
  }
  return { t: "rect", x: p.x, y: p.y, w: p.w, h: p.h, rot: p.rot, rr };
}
export function padCopperLayers(p: Pick<PadInfo, "layers">, copper: string[]) { const out = new Set<string>(); for (const l of p.layers) { if (l === "*.Cu" || l === "F&B.Cu") for (const c of copper) out.add(c); else if (/\.Cu$/.test(l)) out.add(l); } return out; }
export function viaLayers(node: SNode, copper: string[]) {
  const ls = K.kid(node, "layers"); const pair = ls ? [K.str(ls[1]), K.str(ls[2])] : ["F.Cu", "B.Cu"];
  if (!node.includes("blind") && !node.includes("micro") && !node.includes("buried")) return new Set(copper);
  const i0 = copper.indexOf(pair[0]), i1 = copper.indexOf(pair[1]); return new Set(i0 >= 0 && i1 >= 0 ? copper.slice(Math.min(i0, i1), Math.max(i0, i1) + 1) : pair);
}
export const shareLayer = (a: Set<string>, b: Set<string>) => { for (const l of a) if (b.has(l)) return true; return false; };

/**
 * A uniform grid over item boxes (a broad phase like KiCad's DRC_RTREE): query(box, slop) gives the items whose
 * box may touch it, each once, in their original order.  Items spanning very many cells sit in one shared list.
 */
export function boxGrid<T>(items: T[], boxOf: (t: T) => Box, cell = 2): { query(b: Box, slop: number): T[] } {
  const cells = new Map<number, number[]>(); const big: number[] = []; const boxes = items.map(boxOf);
  const key = (cx: number, cy: number) => cx * 1048576 + cy;
  boxes.forEach((b, i) => {
    const x0 = Math.floor(b[0] / cell), x1 = Math.floor(b[2] / cell), y0 = Math.floor(b[1] / cell), y1 = Math.floor(b[3] / cell);
    if (!isFinite(x0 + x1 + y0 + y1) || (x1 - x0 + 1) * (y1 - y0 + 1) > 256) { big.push(i); return; }
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) { const k = key(x, y); const l = cells.get(k); if (l) l.push(i); else cells.set(k, [i]); }
  });
  return {
    query(b: Box, slop: number): T[] {
      const hit = new Set<number>(big);
      const x0 = Math.floor((b[0] - slop) / cell), x1 = Math.floor((b[2] + slop) / cell), y0 = Math.floor((b[1] - slop) / cell), y1 = Math.floor((b[3] + slop) / cell);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 4096) return items.slice();
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) { const l = cells.get(key(x, y)); if (l) for (const i of l) hit.add(i); }
      return [...hit].sort((p, q) => p - q).filter((i) => boxesTouch(boxes[i], b, slop)).map((i) => items[i]);
    },
  };
}

// ---------------------------------------------------------------- touch tests against big polygons (connectivity)
// clusterRoots asks of every pair of copper whose boxes meet whether they touch (shapeGap ≤ slop).  Against a zone
// fill — thousands of corners, its box over most of the board — the exact distances walk every edge for every pad and
// track under it.  shapesTouch answers the same question with the polygon's edges in a grid: only the edges near the
// other shape are measured, and point-in-polygon looks only at the edges of the point's row.  The answer is the
// same: an edge whose box is farther than the slop from the other shape can be neither crossed nor near enough.

interface PolyIndex { pts: Pt[]; x0: number; y0: number; cw: number; ch: number; nx: number; ny: number; cells: (number[] | undefined)[]; rows: number[][]; rh: number; stamp: Int32Array; tick: number }
const POLY_INDEX = new WeakMap<Pt[], PolyIndex>();
const INDEX_MIN = 48;   // smaller polygons are measured whole
function polyIndex(P: Pt[]): PolyIndex {
  let ix = POLY_INDEX.get(P); if (ix) return ix;
  const n = P.length; let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of P) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
  const side = Math.max(1, Math.ceil(Math.sqrt(n / 2)));
  const nx = side, ny = side, cw = Math.max((x1 - x0) / nx, 1e-9), ch = Math.max((y1 - y0) / ny, 1e-9);
  const cells: (number[] | undefined)[] = new Array(nx * ny);
  const NR = Math.max(1, Math.min(4096, n)), rh = Math.max((y1 - y0) / NR, 1e-9), rows: number[][] = []; for (let r = 0; r < NR; r++) rows.push([]);
  const cx = (x: number) => Math.min(nx - 1, Math.max(0, Math.floor((x - x0) / cw))), cy = (y: number) => Math.min(ny - 1, Math.max(0, Math.floor((y - y0) / ch)));
  const ry = (y: number) => Math.min(NR - 1, Math.max(0, Math.floor((y - y0) / rh)));
  for (let i = 0; i < n; i++) {
    const a = P[i], b = P[(i + 1) % n];
    const ax = cx(Math.min(a[0], b[0])), bx = cx(Math.max(a[0], b[0])), ay = cy(Math.min(a[1], b[1])), by = cy(Math.max(a[1], b[1]));
    for (let gx = ax; gx <= bx; gx++) for (let gy = ay; gy <= by; gy++) { const k = gy * nx + gx; (cells[k] || (cells[k] = [])).push(i); }
    // rows: the edge (P[j], P[i]) of pointInPoly's walk with j = i - 1 is edge i - 1 here; any edge spanning a row is in it
    const r0 = ry(Math.min(a[1], b[1])), r1 = ry(Math.max(a[1], b[1])); for (let r = r0; r <= r1; r++) rows[r].push(i);
  }
  ix = { pts: P, x0, y0, cw, ch, nx, ny, cells, rows, rh, stamp: new Int32Array(n), tick: 0 };
  POLY_INDEX.set(P, ix); return ix;
}
/** pointInPoly over the edges of the point's row only (the crossings it counts are edges that span y). */
function pipIndexed(ix: PolyIndex, x: number, y: number): boolean {
  const P = ix.pts, n = P.length; if (y < ix.y0 || y > ix.y0 + ix.rh * ix.rows.length) return false;
  const row = ix.rows[Math.min(ix.rows.length - 1, Math.max(0, Math.floor((y - ix.y0) / ix.rh)))];
  let inside = false;
  for (const e of row) { const a = P[(e + 1) % n], b = P[e]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside; }
  return inside;
}
/** The edges (index i: P[i]..P[i+1]) whose cells meet the box, each once. */
function edgesNear(ix: PolyIndex, bx0: number, by0: number, bx1: number, by1: number, out: number[]): number[] {
  out.length = 0;
  if (bx1 < ix.x0 - ix.cw || by1 < ix.y0 - ix.ch || bx0 > ix.x0 + ix.cw * (ix.nx + 1) || by0 > ix.y0 + ix.ch * (ix.ny + 1)) return out;
  const gx0 = Math.max(0, Math.floor((bx0 - ix.x0) / ix.cw)), gx1 = Math.min(ix.nx - 1, Math.floor((bx1 - ix.x0) / ix.cw));
  const gy0 = Math.max(0, Math.floor((by0 - ix.y0) / ix.ch)), gy1 = Math.min(ix.ny - 1, Math.floor((by1 - ix.y0) / ix.ch));
  const t = ++ix.tick; if (t > 2e9) { ix.stamp.fill(0); ix.tick = 1; }
  for (let gx = gx0; gx <= gx1; gx++) for (let gy = gy0; gy <= gy1; gy++) { const c = ix.cells[gy * ix.nx + gx]; if (c) for (const e of c) if (ix.stamp[e] !== ix.tick) { ix.stamp[e] = ix.tick; out.push(e); } }
  return out;
}
const NEAR: number[] = [];
/** polyPointDist(P, p) where it is ≤ reach (the same value), else some value > reach. */
function polyPointDistNear(P: Pt[], p: Pt, reach: number): number {
  if (P.length < INDEX_MIN) return polyPointDist(P, p);
  const ix = polyIndex(P); if (pipIndexed(ix, p[0], p[1])) return 0;
  let d = Infinity; const n = P.length;
  for (const e of edgesNear(ix, p[0] - reach, p[1] - reach, p[0] + reach, p[1] + reach, NEAR)) d = Math.min(d, dPS(p, P[e], P[(e + 1) % n]));
  return d;
}
/** polySegDist(P, a, b) where it is ≤ reach (the same value), else some value > reach. */
function polySegDistNear(P: Pt[], a: Pt, b: Pt, reach: number): number {
  if (P.length < INDEX_MIN) return polySegDist(P, a, b);
  const ix = polyIndex(P); if (pipIndexed(ix, a[0], a[1]) || pipIndexed(ix, b[0], b[1])) return 0;
  let d = Infinity; const n = P.length;
  for (const e of edgesNear(ix, Math.min(a[0], b[0]) - reach, Math.min(a[1], b[1]) - reach, Math.max(a[0], b[0]) + reach, Math.max(a[1], b[1]) + reach, NEAR)) {
    const c = P[e], f = P[(e + 1) % n]; if (segsIntersect(a, b, c, f)) return 0; d = Math.min(d, dPS(a, c, f), dPS(b, c, f), dPS(c, a, b), dPS(f, a, b));
  }
  return d;
}
/** polyPolyDist(S, P) for a small S against a big P where it is ≤ reach (the same value), else some value > reach. */
function polyPolyDistNear(S: Pt[], P: Pt[], reach: number): number {
  if (P.length < S.length) { const t = S; S = P; P = t; }
  if (P.length < INDEX_MIN) return polyPolyDist(S, P);
  const ix = polyIndex(P); const n = P.length;
  if (S.some(([x, y]) => pipIndexed(ix, x, y))) return 0;
  let sx0 = Infinity, sy0 = Infinity, sx1 = -Infinity, sy1 = -Infinity; for (const p of S) { if (p[0] < sx0) sx0 = p[0]; if (p[0] > sx1) sx1 = p[0]; if (p[1] < sy0) sy0 = p[1]; if (p[1] > sy1) sy1 = p[1]; }
  const near = edgesNear(ix, sx0 - reach, sy0 - reach, sx1 + reach, sy1 + reach, NEAR).slice();
  // a corner of P inside S lies inside S's box, so it starts one of the edges near it
  for (const e of near) { const q = P[e]; if (q[0] >= sx0 && q[0] <= sx1 && q[1] >= sy0 && q[1] <= sy1 && pointInPoly(S, q[0], q[1])) return 0; }
  let d = Infinity;
  for (let i = 0; i < S.length; i++) { const a = S[i], b = S[(i + 1) % S.length]; for (const e of near) { const c = P[e], f = P[(e + 1) % n]; if (segsIntersect(a, b, c, f)) return 0; d = Math.min(d, dPS(a, c, f), dPS(c, a, b)); } }
  return d;
}
/**
 * shapeGap(s1, s2) ≤ slop, with a polygon of many corners measured only near the other shape.  The same answer as
 * the exact gap: where that is within reach the nearby edges give it exactly; where it is not, they give more.
 */
export function shapesTouch(s1: CopperShape, s2: CopperShape, slop: number): boolean {
  if (s1.t !== "poly" && s2.t !== "poly") return shapeGap(s1, s2) <= slop;
  const o1 = shapeOffset(s1), o2 = shapeOffset(s2), reach = slop + o1 + o2 + 1e-6;
  const rank: Record<string, number> = { circle: 0, seg: 1, path: 1, rect: 2, poly: 3 };
  const [a, b] = rank[s1.t] > rank[s2.t] ? [s2, s1] : [s1, s2];
  let d: number;
  if (a.t === "circle") d = polyPointDistNear((b as PolyShape).pts, [a.x, a.y], reach);
  else if (a.t === "seg" || a.t === "path") { d = Infinity; for (const [p, q] of shapeSegs(a)) { d = Math.min(d, polySegDistNear((b as PolyShape).pts, p, q, reach)); if (d === 0) break; } }
  else if (a.t === "rect") d = polyPolyDistNear(rectCore(a), (b as PolyShape).pts, reach);
  else if ((a as PolyShape).solid || (b as PolyShape).solid) d = polyPolyDistNear((a as PolyShape).pts, (b as PolyShape).pts, reach);
  else d = Infinity;
  return Math.max(0, d - o1 - o2) <= slop;
}
