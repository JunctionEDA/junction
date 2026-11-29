// pcb-tools/corner-geom.ts — the kimath pieces the corner routines are built from, in internal units (nm) with the
// same integer rounding as KiCad: SEG (Intersect, LineProject, NearestPoint, Contains, Angle, ApproxCollinear),
// VECTOR2I::Resize, RotatePoint, EDA_ANGLE( VECTOR2 ), CIRCLE::Intersect( SEG ), HALF_LINE::Intersect( SEG ),
// SHAPE_ARC's tangent-arc constructor SHAPE_ARC( SEG, SEG, radius ) and its central angle, and ComputeDogbone
// (libs/kimath/src/geometry/corner_operations.cpp).  64-bit products go through BigInt as ecoord does.
import type { Pt } from "./types";
import { kiRound } from "../arc-geom";
import { kiResize, kiRotate } from "./dimensions";

export const MIN_PRECISION_IU = 4;   // SHAPE::MIN_PRECISION_IU
const B = (v: number): bigint => BigInt(Math.round(v));
/** rescale( int64 numerator, int64 value, int64 denominator ): numerator * value / denominator, halves away from zero. */
export function rescale(n: bigint, v: bigint, d: bigint): bigint {
  const num = n * v, half = d / 2n;
  return (num < 0n) !== (d < 0n) ? (num - half) / d : (num + half) / d;
}
export const same = (a: Pt, b: Pt): boolean => a[0] === b[0] && a[1] === b[1];
export const sub = (a: Pt, b: Pt): Pt => [a[0] - b[0], a[1] - b[1]];
export const add = (a: Pt, b: Pt): Pt => [a[0] + b[0], a[1] + b[1]];
/** VECTOR2I::EuclideanNorm (rounded to an int). */
export const norm = (v: Pt): number => kiRound(Math.hypot(v[0], v[1]));
export const segLength = (a: Pt, b: Pt): number => norm(sub(b, a));

/** EDA_ANGLE( VECTOR2 ) in degrees, with its exact cases. */
export function vecAngle(v: Pt): number {
  const [x, y] = v;
  if (x === 0 && y === 0) return 0;
  if (y === 0) return x >= 0 ? 0 : -180;
  if (x === 0) return y >= 0 ? 90 : -90;
  if (x === y) return x >= 0 ? 45 : -180 + 45;
  if (x === -y) return x >= 0 ? -45 : 180 - 45;
  return Math.atan2(y, x) * 180 / Math.PI;
}
/** EDA_ANGLE::Normalize180: (-180, 180]. */
export function normalize180(a: number): number { a = a % 720; while (a <= -180) a += 360; while (a > 180) a -= 360; return a; }
/** EDA_ANGLE::Normalize: [0, 360). */
export function normalize360(a: number): number { a = a % 720; while (a < 0) a += 360; while (a >= 360) a -= 360; return a; }
const angSin = (deg: number): number => { const t = normalize360(deg); return t === 0 || t === 180 ? 0 : t === 45 || t === 135 ? Math.SQRT1_2 : t === 225 || t === 315 ? -Math.SQRT1_2 : t === 90 ? 1 : t === 270 ? -1 : Math.sin(deg * Math.PI / 180); };
const angCos = (deg: number): number => { const t = normalize360(deg); return t === 0 ? 1 : t === 180 ? -1 : t === 90 || t === 270 ? 0 : t === 45 || t === 315 ? Math.SQRT1_2 : t === 135 || t === 225 ? -Math.SQRT1_2 : Math.cos(deg * Math.PI / 180); };
/** SEG::Angle( other ): |Normalize180( angle( A - B ) - angle( other.A - other.B ) )|. */
export function segAngle(a0: Pt, a1: Pt, b0: Pt, b1: Pt): number {
  return Math.abs(normalize180(normalize180(vecAngle(sub(a0, a1))) - normalize180(vecAngle(sub(b0, b1)))));
}
/** EDA_ANGLE::IsHorizontal on SEG::Angle: the lines are parallel. */
export const segsParallel = (a0: Pt, a1: Pt, b0: Pt, b1: Pt): boolean => { const t = segAngle(a0, a1, b0, b1); return t === 0 || t === 180; };
/** RotatePoint( p, centre, angle ) */
export const rotateAbout = (p: Pt, c: Pt, deg: number): Pt => add(kiRotate(sub(p, c), deg), c);
export const resize = (v: Pt, len: number): Pt => kiResize(v, len);

/** SEG::NearestPoint( P ) */
export function nearestPoint(a: Pt, b: Pt, p: Pt): Pt {
  const dx = B(b[0] - a[0]), dy = B(b[1] - a[1]), l2 = dx * dx + dy * dy;
  if (l2 === 0n) return a.slice();
  const t = dx * B(p[0] - a[0]) + dy * B(p[1] - a[1]);
  if (t < 0n) return a.slice();
  if (t > l2) return b.slice();
  return [a[0] + Number(rescale(t, dx, l2)), a[1] + Number(rescale(t, dy, l2))];
}
/** SEG::LineProject( P ): the foot of the perpendicular on the infinite line. */
export function lineProject(a: Pt, b: Pt, p: Pt): Pt {
  const dx = B(b[0] - a[0]), dy = B(b[1] - a[1]), l2 = dx * dx + dy * dy;
  if (l2 === 0n) return a.slice();
  const t = dx * B(p[0] - a[0]) + dy * B(p[1] - a[1]);
  return [a[0] + Number(rescale(t, dx, l2)), a[1] + Number(rescale(t, dy, l2))];
}
/** SEG::SquaredDistance( P ) (as a double: the comparisons it feeds are against small thresholds). */
export function segDist2(a: Pt, b: Pt, p: Pt): number {
  const abx = b[0] - a[0], aby = b[1] - a[1], apx = p[0] - a[0], apy = p[1] - a[1];
  const e = apx * abx + apy * aby;
  if (e <= 0) return apx * apx + apy * apy;
  const f = abx * abx + aby * aby;
  if (e >= f) { const bx = p[0] - b[0], by = p[1] - b[1]; return bx * bx + by * by; }
  const cross = Number(B(abx) * B(apy) - B(aby) * B(apx));
  return cross * cross / f;
}
/** SEG::Contains( P, threshold 3 ) */
export const segContains = (a: Pt, b: Pt, p: Pt, sq = 3): boolean => segDist2(a, b, p) <= sq;
/** SEG::intersects with aLines: the crossing of the two infinite lines (collinear lines: the midpoint of the starts). */
export function lineIntersect(a0: Pt, a1: Pt, b0: Pt, b1: Pt): Pt | null {
  const d1x = B(a1[0] - a0[0]), d1y = B(a1[1] - a0[1]), d2x = B(b1[0] - b0[0]), d2y = B(b1[1] - b0[1]);
  const ox = B(b0[0] - a0[0]), oy = B(b0[1] - a0[1]);
  const det = d2x * d1y - d2y * d1x;
  if (det === 0n) {
    if (d1x * oy - d1y * ox !== 0n) return null;
    if (same(b0, b1)) return b0.slice();
    if (same(a0, a1)) return a0.slice();
    return [kiRound((a0[0] + b0[0]) / 2), kiRound((a0[1] + b0[1]) / 2)];   // ( A + aSeg.A ) / 2
  }
  const p1 = d1x * oy - d1y * ox;
  return [b0[0] + Number(rescale(p1, d2x, det)), b0[1] + Number(rescale(p1, d2y, det))];
}
/** SEG::ApproxCollinear( other, 1 ) via mutualDistanceSquared */
export function approxCollinear(a0: Pt, a1: Pt, b0: Pt, b1: Pt, thr = 1): boolean {
  let A0 = a0, A1 = a1, B0 = b0, B1 = b1;
  const l2 = (p: Pt, q: Pt): bigint => { const x = B(q[0] - p[0]), y = B(q[1] - p[1]); return x * x + y * y; };
  if (l2(A0, A1) < l2(B0, B1)) { [A0, A1, B0, B1] = [B0, B1, A0, A1]; }
  const p = B(A0[1] - A1[1]), q = B(A1[0] - A0[0]), r = -p * B(A0[0]) - q * B(A0[1]), l = p * p + q * q;
  if (l === 0n) return false;
  const det1 = p * B(B0[0]) + q * B(B0[1]) + r, det2 = p * B(B1[0]) + q * B(B1[1]) + r;
  const d1 = rescale(det1, det1, l), d2 = rescale(det2, det2, l), t = B(thr) * B(thr);
  return (d1 < 0n ? -d1 : d1) <= t && (d2 < 0n ? -d2 : d2) <= t;
}
/** CalcArcCenter( start, mid, end ) */
export function arcCenter(s: Pt, m: Pt, e: Pt): Pt {
  const ax = m[0] - s[0], ay = m[1] - s[1], bx = e[0] - s[0], by = e[1] - s[1];
  const d = 2 * (ax * by - ay * bx);
  if (d === 0) return [kiRound((s[0] + e[0]) / 2), kiRound((s[1] + e[1]) / 2)];
  const a2 = ax * ax + ay * ay, b2 = bx * bx + by * by;
  return [kiRound(s[0] + (by * a2 - ay * b2) / d), kiRound(s[1] + (ax * b2 - bx * a2) / d)];
}
/** SHAPE_ARC::GetCentralAngle in degrees (negative: clockwise). */
export function arcCentralAngle(s: Pt, m: Pt, e: Pt): number {
  if (same(s, e)) return 360;
  const c = arcCenter(s, m, e);
  let a = vecAngle(sub(e, c)) - vecAngle(sub(s, c));
  const v1x = e[0] - m[0], v1y = e[1] - m[1], v2x = s[0] - m[0], v2y = s[1] - m[1];
  const ccw = B(v1x) * B(v2y) - B(v1y) * B(v2x) > 0n;
  if (ccw) { if (a < 0) a += 360; } else if (a > 0) a -= 360;
  return a;
}

/** The arc SHAPE_ARC( segA, segB, radius ) builds tangent to both lines: start on segA's line, end on segB's. */
export function tangentArc(a0: Pt, a1: Pt, b0: Pt, b1: Pt, radius: number): { start: Pt; mid: Pt; end: Pt } {
  const p = lineIntersect(a0, a1, b0, b1);
  if (!p || same(a0, a1) || same(b0, b1)) {
    // a 180 degree arc around segment A
    const c: Pt = [a0[0] + kiRound((a1[0] - a0[0]) / 2), a0[1] + kiRound((a1[1] - a0[1]) / 2)];   // SEG::Center
    return { start: a0.slice(), end: a1.slice(), mid: rotateAbout(a0, c, 90) };
  }
  let pToA = sub(a1, p), pToB = sub(b1, p);
  if (norm(pToA) === 0) pToA = sub(a0, p);
  if (norm(pToB) === 0) pToB = sub(b0, p);
  const angA = vecAngle(pToA), angB = vecAngle(pToB);
  const alpha = normalize180(angA - angB);
  const distPC = radius / Math.abs(Math.sin(alpha * Math.PI / 180 / 2));
  const angPC = angA - alpha / 2;
  const c: Pt = [p[0] + kiRound(distPC * angCos(angPC)), p[1] + kiRound(distPC * angSin(angPC))];
  const start = lineProject(a0, a1, c), end = lineProject(b0, b1, c);
  const rot = normalize180(vecAngle(sub(start, c)) - vecAngle(sub(end, c))) / 2;
  return { start, end, mid: rotateAbout(start, c, rot) };
}

/** KIGEOM::GetSharedEndpoint */
export function sharedEndpoint(a0: Pt, a1: Pt, b0: Pt, b1: Pt): Pt | null {
  if (same(a0, b0) || same(a0, b1)) return a0.slice();
  if (same(a1, b0) || same(a1, b1)) return a1.slice();
  return null;
}
/** KIGEOM::GetOtherEnd */
const otherEnd = (a0: Pt, a1: Pt, p: Pt): Pt => (same(a0, p) ? a1 : a0);
/** CIRCLE::IntersectLine then SEG::Contains: where the circle crosses the segment. */
export function circleSegIntersect(c: Pt, r: number, a: Pt, b: Pt): Pt[] {
  const m = lineProject(a, b, c), om = norm(sub(m, c));
  if (om > r + MIN_PRECISION_IU) return [];
  let pts: Pt[];
  if (om >= r - MIN_PRECISION_IU) pts = [m];
  else {
    const d = Math.trunc(Math.sqrt(r * r - om * om)), v = resize(sub(b, a), d);
    pts = [add(v, m), add([-v[0], -v[1]], m)];
  }
  return pts.filter((p) => segContains(a, b, p));
}
const sameQuadrant = (a: Pt, b: Pt): boolean => (a[0] >= 0) === (b[0] >= 0) && (a[1] >= 0) === (b[1] >= 0);
/** HALF_LINE( start, through ).Intersect( SEG ) */
export function halfLineIntersect(s: Pt, through: Pt, a: Pt, b: Pt): Pt | null {
  const x = lineIntersect(a, b, s, through); if (!x) return null;
  if (!sameQuadrant(sub(through, s), sub(x, s))) return null;
  if (!segContains(a, b, x)) return null;
  return x;
}
/** The bisector's end at aLength from the corner (GetBisectorOfCornerSegments, the "parallelogram" method). */
function bisectorEnd(a0: Pt, a1: Pt, b0: Pt, b1: Pt, corner: Pt, len: number): Pt {
  const away = (s0: Pt, s1: Pt): Pt => (norm(sub(s0, corner)) < norm(sub(s1, corner)) ? sub(s1, s0) : sub(s0, s1));
  const maxLen = Math.max(segLength(a0, a1), segLength(b0, b1));
  const bis = add(resize(away(a0, a1), maxLen), resize(away(b0, b1), maxLen));
  return add(corner, resize(bis, len));
}
export interface DogboneResult { arc: { start: Pt; mid: Pt; end: Pt }; segA: [Pt, Pt] | null; segB: [Pt, Pt] | null; smallMouth: boolean }
/** ComputeDogbone( segA, segB, radius, addSlots ): null when the corner cannot take one. */
export function computeDogbone(a0: Pt, a1: Pt, b0: Pt, b1: Pt, radius: number, addSlots: boolean): DogboneResult | null {
  const corner = sharedEndpoint(a0, a1, b0, b1);
  if (!corner || segsParallel(a0, a1, b0, b1)) return null;
  const center = bisectorEnd(a0, a1, b0, b1, corner, radius);
  const notOnCorner = (pts: Pt[]): Pt | null => { for (const p of pts) if (Math.hypot(p[0] - corner[0], p[1] - corner[1]) > 8) return p; return null; };
  const onA = notOnCorner(circleSegIntersect(center, radius, a0, a1)), onB = notOnCorner(circleSegIntersect(center, radius, b0, b1));
  if (!onA || !onB) return null;
  const arc = { start: onA, mid: corner.slice(), end: onB };
  const oA = otherEnd(a0, a1, corner), oB = otherEnd(b0, b1, corner);
  const small = Math.abs(arcCentralAngle(arc.start, arc.mid, arc.end)) > 180 + 1e-3;
  if (!small || !addSlots) return { arc, segA: same(oA, onA) ? null : [oA, onA], segB: same(oB, onB) ? null : [oB, onB], smallMouth: small };
  // the arc pulled back to 180 degrees, its ends run along the bisector to the lines (slots)
  const slot = { start: rotateAbout(corner, center, 90), mid: corner.slice(), end: rotateAbout(corner, center, -90) };
  if (!(sub(arc.start, center)[0] * sub(slot.start, center)[0] + sub(arc.start, center)[1] * sub(slot.start, center)[1] > 0)) { const t = slot.start; slot.start = slot.end; slot.end = t; }
  const dir = sub(center, corner);
  const xa = halfLineIntersect(slot.start, add(slot.start, dir), a0, a1), xb = halfLineIntersect(slot.end, add(slot.end, dir), b0, b1);
  if (!xa || !xb) return null;
  return { arc: slot, segA: same(oA, xa) ? null : [oA, xa], segB: same(oB, xb) ? null : [oB, xb], smallMouth: small };
}
