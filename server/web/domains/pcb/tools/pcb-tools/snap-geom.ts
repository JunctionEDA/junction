// pcb-tools/snap-geom.ts — INTERSECTABLE_GEOM (libs/kimath geometry/intersection.h) as the snap inference and the
// snap resolver use it: LINE, HALF_LINE, SEG, CIRCLE, SHAPE_ARC, SHAPE_ELLIPSE and BOX2I in board internal units,
// their NearestPoint / GetNearestPoint (geometry/nearest.cpp), snapManifoldDistance (libs/snap/snap_manifold.h) and
// the INTERSECTION_VISITOR.  The SEG / HALF_LINE / CIRCLE / SHAPE_ARC pairs are graphic-edit.ts's port of
// intersection.cpp; this module adds the infinite LINE and SHAPE_ELLIPSE (shape_ellipse.cpp).
import {
  arcCircle, circleCircle, circleLine, halfContains, lineDist, lineProject, makeArc, pair, sameQuadrant, segContains, segIntersect, segSqDist, sliceContains,
  type GeArc, type GeBox, type GeCircle, type GeGeom, type GeHalf, type GeSeg,
} from "./graphic-edit";

type V = [number, number];
export type SgLine = { t: "line"; a: V; b: V };
/** SHAPE_ELLIPSE: centre, radii (normalised: major >= minor >= 1), rotation and, for an arc, the start / end parameter angles (radians). */
export type SgEllipse = { t: "ellipse"; c: V; major: number; minor: number; rot: number; arc: boolean; start: number; end: number };
export type SnapGeom = GeGeom | SgLine | SgEllipse;
export type { GeArc, GeBox, GeCircle, GeHalf, GeSeg };

const kiRound = (v: number): number => (v < 0 ? -Math.round(-v) : Math.round(v)) || 0;
const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1]];
const eq = (a: V, b: V) => a[0] === b[0] && a[1] === b[1];
const dist = (a: V, b: V) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** SHAPE_ARC( start, mid, end, 0 ): m_center is the rounded centre, m_radius the start's distance from it. */
export function snapArc(p0: V, mid: V, p1: V): GeArc {
  const a = makeArc(p0, mid, p1), c: V = [kiRound(a.c[0]), kiRound(a.c[1])];
  return { t: "arc", p0, mid, p1, c, r: dist(p0, c) };
}
/** SHAPE_ELLIPSE's constructor and normalize(). Angles in degrees as the file stores them. */
export function snapEllipse(c: V, major: number, minor: number, rotDeg: number, startDeg?: number | null, endDeg?: number | null): SgEllipse {
  const arc = startDeg != null && endDeg != null;
  let a = Math.max(1, Math.round(major)), b = Math.max(1, Math.round(minor)), rot = rotDeg, s = arc ? startDeg! : 0, e = arc ? endDeg! : 0;
  if (a < b) { [a, b] = [b, a]; rot += 90; if (arc) { s -= 90; e -= 90; } }
  const R = Math.PI / 180;
  return { t: "ellipse", c, major: a, minor: b, rot: rot * R, arc, start: s * R, end: e * R };
}

// ---------------------------------------------------------------- nearest points
/** SEG::NearestPoint */
function segNearest(a: V, b: V, p: V): V {
  const d = sub(b, a), l2 = d[0] * d[0] + d[1] * d[1];
  if (!l2) return a;
  const t = (d[0] * (p[0] - a[0]) + d[1] * (p[1] - a[1]));
  if (t < 0) return a; if (t > l2) return b;
  return [a[0] + kiRound(t * d[0] / l2), a[1] + kiRound(t * d[1] / l2)];
}
/** HALF_LINE::NearestPoint: SEG's projection without the far end */
function halfNearest(h: { a: V; b: V }, p: V): V {
  const d = sub(h.b, h.a), l2 = d[0] * d[0] + d[1] * d[1];
  if (!l2) return h.a;
  const t = d[0] * (p[0] - h.a[0]) + d[1] * (p[1] - h.a[1]);
  if (t < 0) return h.a;
  return [h.a[0] + kiRound(t * d[0] / l2), h.a[1] + kiRound(t * d[1] / l2)];
}
/** CIRCLE::NearestPoint: VECTOR2I::Resize( Radius ) of the offset (x = 1 from the centre itself) */
function circleNearest(c: V, r: number, p: V): V {
  let v = sub(p, c); if (!v[0] && !v[1]) v = [1, 0];
  const l = Math.hypot(v[0], v[1]); return [c[0] + kiRound(v[0] * r / l), c[1] + kiRound(v[1] * r / l)];
}
/** SHAPE_ARC::NearestPoint (s_epsilon = 8) */
export function arcNearestPoint(a: GeArc, p: V): V {
  const n = circleNearest([a.c[0], a.c[1]], a.r, p);
  if ((n[0] - a.p0[0]) ** 2 + (n[1] - a.p0[1]) ** 2 <= 8) return a.p0;
  if ((n[0] - a.p1[0]) ** 2 + (n[1] - a.p1[1]) ** 2 <= 8) return a.p1;
  if (sliceContains(a, n)) return n;
  return (p[0] - a.p0[0]) ** 2 + (p[1] - a.p0[1]) ** 2 <= (p[0] - a.p1[0]) ** 2 + (p[1] - a.p1[1]) ** 2 ? a.p0 : a.p1;
}
/** SHAPE_ARC::Collide( point, clearance ): within the clearance of the drawn arc (an end when the sweep misses). */
export function arcCollide(a: GeArc, pt: readonly number[], clearance: number): boolean {
  const p = pt as V;
  if (a.r >= 2147483647 / 2) return Math.min(Math.sqrt(segSqDist(a.p0, a.mid, p)), Math.sqrt(segSqDist(a.mid, a.p1, p))) <= clearance;
  let d = kiRound(Math.abs(Math.hypot(p[0] - a.c[0], p[1] - a.c[1]) - a.r));
  if (!eq(a.p0, a.p1) && !sliceContains(a, p)) {
    const ds = Math.round(dist(p, a.p0)), de = Math.round(dist(p, a.p1)); d = Math.min(ds, de);
  }
  return d <= clearance;
}
/** KIGEOM::BoxToSegs */
export function boxSegs(b: GeBox): [V, V][] {
  const [x0, y0] = b.a, [x1, y1] = b.b;
  return [[[x0, y0], [x1, y0]], [[x1, y0], [x1, y1]], [[x1, y1], [x0, y1]], [[x0, y1], [x0, y0]]];
}

// ---------------------------------------------------------------- SHAPE_ELLIPSE
const elLocal = (e: SgEllipse, p: V): V => { const dx = p[0] - e.c[0], dy = p[1] - e.c[1], c = Math.cos(e.rot), s = Math.sin(e.rot); return [dx * c + dy * s, -dx * s + dy * c]; };
const elWorld = (e: SgEllipse, q: V): V => { const c = Math.cos(e.rot), s = Math.sin(e.rot); return [Math.round(e.c[0] + q[0] * c - q[1] * s), Math.round(e.c[1] + q[0] * s + q[1] * c)]; };
const elParam = (e: SgEllipse, t: number): V => [e.major * Math.cos(t), e.minor * Math.sin(t)];
/** ELLIPSE::GetPointAtAngle (integral) */
const elPointAt = (e: SgEllipse, t: number): V => { const ex = e.major * Math.cos(t), ey = e.minor * Math.sin(t), c = Math.cos(e.rot), s = Math.sin(e.rot); return [e.c[0] + kiRound(ex * c - ey * s), e.c[1] + kiRound(ex * s + ey * c)]; };
/** ELLIPSE::GetAngleAtPoint */
const elAngleAt = (e: SgEllipse, p: V): number => { const q = elLocal(e, p); return Math.atan2(q[1] / Math.max(1, e.minor), q[0] / Math.max(1, e.major)); };
function elSweep(e: SgEllipse): [number, number] {
  if (!e.arc) return [0, 2 * Math.PI];
  let s = e.start, en = e.end; const sw = en - s;
  if (sw >= 2 * Math.PI || sw <= -2 * Math.PI) en = s + 2 * Math.PI; else if (en < s) en += 2 * Math.PI;
  return [s, en];
}
/** SHAPE_ELLIPSE::isAngleInSweep */
function elInSweep(e: SgEllipse, t: number): boolean {
  const [s, en] = elSweep(e); while (t < s) t += 2 * Math.PI; while (t >= s + 2 * Math.PI) t -= 2 * Math.PI; return t <= en;
}
/** SHAPE_ELLIPSE::closestLocalPoint (Eberly's bisection) */
function elClosestLocal(e: SgEllipse, l: V): V {
  const lx = l[0], ly = l[1], a = e.major, b = e.minor, y0 = Math.abs(lx), y1 = Math.abs(ly);
  let x0 = 0, x1 = 0;
  if (y1 > 0) {
    if (y0 > 0) {
      const z0 = y0 / a, z1 = y1 / b, g = z0 * z0 + z1 * z1 - 1;
      if (g !== 0) {
        const r0 = (a / b) * (a / b), n0 = r0 * z0;
        let s0 = z1 - 1, s1 = g < 0 ? 0 : Math.sqrt(n0 * n0 + z1 * z1) - 1, s = 0;
        for (let it = 0; it < 64; ++it) {
          s = 0.5 * (s0 + s1); if (s === s0 || s === s1) break;
          const q0 = n0 / (s + r0), q1 = z1 / (s + 1), gs = q0 * q0 + q1 * q1 - 1;
          if (gs > 0) s0 = s; else if (gs < 0) s1 = s; else break;
        }
        x0 = r0 * y0 / (s + r0); x1 = y1 / (s + 1);
      } else { x0 = y0; x1 = y1; }
    } else { x0 = 0; x1 = b; }
  } else {
    const n0 = a * y0, d0 = a * a - b * b;
    if (n0 < d0) { const xd = n0 / d0; x0 = a * xd; x1 = b * Math.sqrt(Math.max(0, 1 - xd * xd)); } else { x0 = a; x1 = 0; }
  }
  const closest: V = [lx < 0 ? -x0 : x0, ly < 0 ? -x1 : x1];
  if (e.arc && !elInSweep(e, Math.atan2(closest[1] / b, closest[0] / a))) {
    const s = elParam(e, e.start), en = elParam(e, e.end);
    return (l[0] - s[0]) ** 2 + (l[1] - s[1]) ** 2 <= (l[0] - en[0]) ** 2 + (l[1] - en[1]) ** 2 ? s : en;
  }
  return closest;
}
const ROOT_EPS = 1e-12;
function quadraticRoots(A: number, B: number, C: number): number[] {
  if (Math.abs(A) < ROOT_EPS) return Math.abs(B) >= ROOT_EPS ? [-C / B] : [];
  const disc = B * B - 4 * A * C; if (disc < 0) return [];
  const sq = Math.sqrt(disc), q = -0.5 * (B + (B >= 0 ? sq : -sq)), out = [q / A];
  if (Math.abs(q) >= ROOT_EPS) out.push(C / q);
  return out;
}
function cubicRoots(A: number, B: number, C: number, D: number): number[] {
  if (Math.abs(A) < ROOT_EPS) return quadraticRoots(B, C, D);
  const b = B / A, c = C / A, d = D / A, shift = b / 3, p = c - b * b / 3, q = 2 * b * b * b / 27 - b * c / 3 + d;
  const disc = q * q / 4 + p * p * p / 27;
  if (Math.abs(p) < ROOT_EPS && Math.abs(q) < ROOT_EPS) return [-shift];
  if (disc > 0) { const sq = Math.sqrt(disc); return [Math.cbrt(-q / 2 + sq) + Math.cbrt(-q / 2 - sq) - shift]; }
  const r = 2 * Math.sqrt(-p / 3), arg = Math.min(1, Math.max(-1, 3 * q / (p * r))), phi = Math.acos(arg) / 3;
  return [0, 1, 2].map((k) => r * Math.cos(phi - 2 * Math.PI * k / 3) - shift);
}
function quarticRoots(A: number, B: number, C: number, D: number, E: number): number[] {
  if (Math.abs(A) < ROOT_EPS) return cubicRoots(B, C, D, E);
  const b = B / A, c = C / A, d = D / A, e = E / A, shift = b / 4;
  const p = c - 3 * b * b / 8, q = d - b * c / 2 + b * b * b / 8, r = e - b * d / 4 + b * b * c / 16 - 3 * b * b * b * b / 256;
  const out: number[] = [];
  if (Math.abs(q) < ROOT_EPS) { for (const y2 of quadraticRoots(1, p, r)) if (y2 >= 0) { const y = Math.sqrt(y2); out.push(y - shift, -y - shift); } return out; }
  let al2 = 0; for (const z of cubicRoots(1, 2 * p, p * p - 4 * r, -q * q)) if (z > al2) al2 = z;
  if (al2 <= 0) return out;
  const al = Math.sqrt(al2), beta = (p + al2 - q / al) / 2, gamma = (p + al2 + q / al) / 2;
  for (const y of quadraticRoots(1, al, beta)) out.push(y - shift);
  for (const y of quadraticRoots(1, -al, gamma)) out.push(y - shift);
  return out;
}
interface Conic { Axx: number; Axy: number; Ayy: number; Bx: number; By: number; C: number }
/** SHAPE_ELLIPSE::conicOf: the other curve's equation seen from this ellipse's local frame */
function conicOf(e: SgEllipse, c: V, A: number, B: number, rot: number): Conic {
  const dl = e.rot - rot, cd = Math.cos(dl), sd = Math.sin(dl), cr = Math.cos(rot), sr = Math.sin(rot);
  const wx = e.c[0] - c[0], wy = e.c[1] - c[1], dx = wx * cr + wy * sr, dy = -wx * sr + wy * cr, p = 1 / (A * A), q = 1 / (B * B);
  return { Axx: p * cd * cd + q * sd * sd, Axy: 2 * sd * cd * (q - p), Ayy: p * sd * sd + q * cd * cd, Bx: 2 * (p * dx * cd + q * dy * sd), By: 2 * (q * dy * cd - p * dx * sd), C: p * dx * dx + q * dy * dy - 1 };
}
/** SHAPE_ELLIPSE::conicRoots: the parameter angles where the conic meets this ellipse */
function conicRoots(e: SgEllipse, k: Conic): number[] {
  const a = e.major, b = e.minor, cA = k.Axx * a * a, cB = k.Axy * a * b, cC = k.Ayy * b * b, cD = k.Bx * a, cE = k.By * b, cF = k.C;
  const value = (t: number) => { const ct = Math.cos(t), st = Math.sin(t); return cA * ct * ct + cB * ct * st + cC * st * st + cD * ct + cE * st + cF; };
  const slope = (t: number) => { const ct = Math.cos(t), st = Math.sin(t); return 2 * (cC - cA) * ct * st + cB * (ct * ct - st * st) - cD * st + cE * ct; };
  const k4 = cA - cD + cF, k3 = 2 * (cE - cB), k2 = 2 * (cF - cA) + 4 * cC, k1 = 2 * (cB + cE), k0 = cA + cD + cF;
  const scale = Math.max(Math.abs(k4), Math.abs(k3), Math.abs(k2), Math.abs(k1), Math.abs(k0));
  if (scale === 0) return [];
  const params = quarticRoots(k4 / scale, k3 / scale, k2 / scale, k1 / scale, k0 / scale).map((u) => 2 * Math.atan(u));
  params.push(Math.PI);
  const out: number[] = [];
  for (let t of params) {
    for (let it = 0; it < 8; ++it) { const f = value(t), df = slope(t); if (df === 0) break; const st = f / df; t -= st; if (Math.abs(st) < 1e-15) break; }
    if (Math.abs(value(t)) > scale * 1e-9) continue;
    if (e.arc && !elInSweep(e, t)) continue;
    out.push(t);
  }
  return out;
}
const dedupe = (pts: V[]): V[] => { const s = pts.slice().sort((p, q) => p[0] !== q[0] ? p[0] - q[0] : p[1] - q[1]); return s.filter((p, i) => i === 0 || !eq(p, s[i - 1])); };
function elIntersectEllipse(e: SgEllipse, o: SgEllipse): V[] {
  const out: V[] = [];
  for (const t of conicRoots(e, conicOf(e, o.c, o.major, o.minor, o.rot))) { const w = elPointAt(e, t); if (o.arc && !elInSweep(o, elAngleAt(o, w))) continue; out.push(w); }
  return dedupe(out);
}
function elIntersectCircle(e: SgEllipse, c: V, r: number): V[] { return r <= 0 ? [] : dedupe(conicRoots(e, conicOf(e, c, r, r, 0)).map((t) => elPointAt(e, t))); }
/** SHAPE_ELLIPSE::Intersect( SEG, aTreatAsLine ) */
function elIntersectSeg(e: SgEllipse, a: V, b: V, asLine: boolean): V[] {
  const s = elLocal(e, a), en = elLocal(e, b), d: V = [en[0] - s[0], en[1] - s[1]];
  if (d[0] === 0 && d[1] === 0) return [];
  const out: V[] = [];
  for (const t of conicRoots(e, { Axx: 0, Axy: 0, Ayy: 0, Bx: d[1], By: -d[0], C: s[1] * d[0] - s[0] * d[1] })) { const w = elPointAt(e, t); if (asLine || segContains(a, b, w)) out.push(w); }
  return dedupe(out);
}
function ellipseWith(e: SgEllipse, o: SnapGeom, out: V[]): void {
  switch (o.t) {
    case "seg": out.push(...elIntersectSeg(e, o.a, o.b, false)); break;
    case "line": out.push(...elIntersectSeg(e, o.a, o.b, true)); break;
    case "half": for (const p of elIntersectSeg(e, o.a, o.b, true)) if (halfContains(o, p)) out.push(p); break;
    case "circle": out.push(...elIntersectCircle(e, o.c, o.r)); break;
    case "arc": for (const p of elIntersectCircle(e, [o.c[0], o.c[1]], o.r)) if (dist(arcNearestPoint(o, p), p) <= 4) out.push(p); break;   // SHAPE::MIN_PRECISION_IU
    case "ellipse": out.push(...elIntersectEllipse(e, o)); break;
    case "box": for (const [a, b] of boxSegs(o)) out.push(...elIntersectSeg(e, a, b, false)); break;
  }
}

// ---------------------------------------------------------------- the visitor
/** findIntersections for an infinite LINE and another shape (the LINE second in KiCad's argument order but where noted) */
function lineWith(L: SgLine, o: SnapGeom, out: V[]): void {
  switch (o.t) {
    case "seg": { const p = segIntersect(o.a, o.b, L.a, L.b, true); if (p && segContains(o.a, o.b, p)) out.push(p); break; }   // LINE::Intersect( SEG )
    case "line": { const p = segIntersect(L.a, L.b, o.a, o.b, true); if (p) out.push(p); break; }   // LINE::Intersect( LINE )
    case "half": { const p = segIntersect(o.a, o.b, L.a, L.b, true); if (p && halfContains(o, p)) out.push(p); break; }
    case "circle": out.push(...circleLine(o, L.a, L.b)); break;   // CIRCLE::IntersectLine
    case "arc": if (o.r < 2147483647 / 2) for (const p of circleLine({ t: "circle", c: [Math.round(o.c[0]), Math.round(o.c[1])], r: Math.trunc(o.r) }, L.a, L.b)) if (sliceContains(o, p)) out.push(p); break;
    case "ellipse": ellipseWith(o, L, out); break;
    case "box": for (const [a, b] of boxSegs(o)) lineWith(L, { t: "seg", a, b }, out); break;
  }
}
/** std::visit( INTERSECTION_VISITOR( aSecond, out ), aFirst ) */
export function intersectGeom(first: SnapGeom, second: SnapGeom): V[] {
  const out: V[] = [];
  if (first.t === "ellipse") ellipseWith(first, second, out);
  else if (second.t === "ellipse") { if (first.t === "box") for (const [a, b] of boxSegs(first)) ellipseWith(second, { t: "seg", a, b }, out); else ellipseWith(second, first, out); }
  else if (first.t === "line") lineWith(first, second, out);
  else if (second.t === "line") { if (first.t === "box") for (const [a, b] of boxSegs(first)) lineWith(second, { t: "seg", a, b }, out); else lineWith(second, first, out); }
  else pair(first, second, out, { overlapping: false });
  return out;
}
/** linearDirection: a straight shape's carrier direction */
export function linearDirection(g: SnapGeom): V | null { return g.t === "seg" || g.t === "line" || g.t === "half" ? sub(g.b, g.a) : null; }

/** NearestPoint / GetNearestPoint( NEARABLE_GEOM ) */
export function nearestPointOn(g: SnapGeom, pt: readonly number[]): V {
  const p = pt as V;
  switch (g.t) {
    case "seg": return segNearest(g.a, g.b, p);
    case "line": return eq(g.a, g.b) ? g.a : lineProject(g.a, g.b, p);
    case "half": return halfNearest(g, p);
    case "circle": return circleNearest(g.c, g.r, p);
    case "arc": return arcNearestPoint(g, p);
    case "ellipse": return elWorld(g, elClosestLocal(g, elLocal(g, p)));
    case "box": {
      let best: V = g.a, bd = Infinity;
      for (const [a, b] of boxSegs(g)) { const q = segNearest(a, b, p), d = dist(q, p); if (d <= bd) { best = q; bd = d; } }
      return best;
    }
  }
}
/** snapManifoldDistance (libs/snap/snap_manifold.h) */
export function snapManifoldDistance(g: SnapGeom, pt: readonly number[]): number {
  const p = pt as V;
  switch (g.t) {
    case "line": return lineDist(g.a, g.b, p);
    case "seg": return Math.sqrt(segSqDist(g.a, g.b, p));
    case "circle": return Math.abs(dist(g.c, p) - g.r);
    default: return dist(nearestPointOn(g, p), p);
  }
}
/** squaredDistanceTo (snap_inference.cpp) */
export function squaredDistanceTo(g: SnapGeom, pt: readonly number[]): number {
  const p = pt as V;
  if (g.t === "half" || g.t === "arc") { const q = nearestPointOn(g, p); return (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2; }
  if (g.t === "seg") return segSqDist(g.a, g.b, p);
  const d = snapManifoldDistance(g, p); return d * d;
}
/** The CIRCLE a POINT_ON_CIRCLE / POINT_ON_ARC manifold lies on (center, radius), or null. */
export function manifoldCircle(g: SnapGeom | null | undefined): { center: V; radius: number } | null {
  if (!g) return null;
  if (g.t === "circle") return { center: g.c, radius: g.r };
  if (g.t === "arc") return { center: [g.c[0], g.c[1]], radius: g.r };
  return null;
}
export { arcCircle, circleCircle, sameQuadrant };
