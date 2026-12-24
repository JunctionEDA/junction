// sch-shape-box.ts — SCH_SHAPE::GetBoundingBox (EDA_SHAPE::getBoundingBox, common/eda_shape.cpp) in integer IU for
// every shape the parser reads, on the sheet and inside library symbols (parseXY( true ) there: Y negated):
// rectangles (GetRectCorners), circles (centre grown by GetRadius), polylines (their points), arcs
// (SCH_SHAPE::SetArcOrLine: IsStraightArc → a two-point POLY, else EDA_SHAPE::SetArcGeometry with trigo.cpp's
// CalcArcCenter in 128-bit integers, the pre-7.0 180 degree fix-ups, then computeArcBBox), beziers (the points of
// BEZIER_POLY::GetPoly at the schematic's m_MaxError, libs/kimath/src/bezier_curves.cpp) and ellipses
// (SHAPE_ELLIPSE::BBox( 0 ), libs/kimath/src/geometry/shape_ellipse.cpp); then Inflate( max( 0, width ) / 2 ).
import { BOX2I, DEG2RAD, angCos, angSin, i32, idiv, kiRound, normDeg, rotateAbout } from "./sch-text-box";

const K = (): KiCadCanvasApi => (globalThis as unknown as { KiCadCanvas: KiCadCanvasApi }).KiCadCanvas;
const iu = (mm: unknown): number => kiRound(Number(mm) * 1e4);
export interface ShapeCtx { maxError: number; version: number; /** inside a library symbol (Y negated) */ lib: boolean }
type P = [number, number];

// ---------------------------------------------------------------- EDA_ANGLE( VECTOR2D )
export function angleOf(x: number, y: number): number {
  if (x === 0 && y === 0) return 0;
  if (y === 0) return x >= 0 ? 0 : -180;
  if (x === 0) return y >= 0 ? 90 : -90;
  if (x === y) return x >= 0 ? 45 : -180 + 45;
  if (x === -y) return x >= 0 ? -45 : 180 - 45;
  return Math.atan2(y, x) / DEG2RAD;
}

// ---------------------------------------------------------------- CalcArcCenter (libs/kimath/src/trigo.cpp)
const kClusterExtent = 5.0, kCoincidentRadiusSquared = 4.0, kSnapRadiusTolerance = 1.0, kCollinearRadius = 1e17, kMaxExactInteger = 9007199254740992.0;
const kMinArcCenter = -2147483648 + 100.0, kMaxArcCenter = 2147483647 - 100.0;
const hypot = (x: number, y: number): number => Math.hypot(x, y);
function degenerateArcCenter(s: P, m: P, e: P): P | null {
  const minX = Math.min(s[0], m[0], e[0]), maxX = Math.max(s[0], m[0], e[0]), minY = Math.min(s[1], m[1], e[1]), maxY = Math.max(s[1], m[1], e[1]);
  if (maxX - minX < kClusterExtent && maxY - minY < kClusterExtent) return [(s[0] + m[0] + e[0]) / 3.0, (s[1] + m[1] + e[1]) / 3.0];
  const coincident = (a: P, b: P): boolean => { const dx = a[0] - b[0], dy = a[1] - b[1]; return dx * dx + dy * dy < kCoincidentRadiusSquared; };
  if (coincident(s, m) || coincident(m, e)) return [(s[0] + e[0]) / 2.0, (s[1] + e[1]) / 2.0];
  if (coincident(s, e)) return [(s[0] + m[0]) / 2.0, (s[1] + m[1]) / 2.0];
  return null;
}
/** VECTOR2D::Resize */
function resize(x: number, y: number, len: number): P {
  if (x === 0 && y === 0) return [0, 0];
  const n = hypotD(x, y);
  return [x * len / n, y * len / n];
}
/** VECTOR2<double>::EuclideanNorm: the 45 degree shortcut, the axis shortcuts, else std::hypot */
function hypotD(x: number, y: number): number {
  if (Math.abs(x) === Math.abs(y)) return Math.abs(x) * Math.SQRT2;
  if (x === 0) return Math.abs(y);
  if (y === 0) return Math.abs(x);
  return hypot(x, y);
}
function collinearArcCenter(s: P, e: P): P {
  const cx = e[0] - s[0], cy = e[1] - s[1];
  const [rx, ry] = resize(cy, -cx, kCollinearRadius);
  return [(s[0] + e[0]) / 2.0 + rx, (s[1] + e[1]) / 2.0 + ry];
}
function snapArcCenter(c: P, s: P, m: P, e: P): P {
  if (!(Math.abs(c[0]) < kMaxExactInteger) || !(Math.abs(c[1]) < kMaxExactInteger)) return c;
  const agree = (q: P): boolean => {
    const rs = hypotD(q[0] - s[0], q[1] - s[1]), rm = hypotD(q[0] - m[0], q[1] - m[1]), re = hypotD(q[0] - e[0], q[1] - e[1]);
    return Math.max(rs, rm, re) - Math.min(rs, rm, re) <= kSnapRadiusTolerance;
  };
  for (const grid of [100.0, 10.0]) {
    const q: P = [Math.floor(c[0] / grid + 0.5) * grid, Math.floor(c[1] / grid + 0.5) * grid];
    if (agree(q)) return q;
  }
  return c;
}
function unclampedArcCenter(s: P, m: P, e: P): P {
  const deg = degenerateArcCenter(s, m, e); if (deg) return deg;
  const B = BigInt;
  const bx = B(m[0] - s[0]), by = B(m[1] - s[1]), cx = B(e[0] - s[0]), cy = B(e[1] - s[1]);
  const b2 = bx * bx + by * by, c2 = cx * cx + cy * cy;
  const d = (bx * cy - by * cx) * 2n;
  if (d === 0n) return collinearArcCenter(s, e);
  const dd = Number(d);
  const ux = Number(B(s[0]) * d + b2 * cy - c2 * by) / dd;
  const uy = Number(B(s[1]) * d + c2 * bx - b2 * cx) / dd;
  return snapArcCenter([ux, uy], s, m, e);
}
/** CalcArcCenter( VECTOR2I start, mid, end ) */
export function calcArcCenter(s: P, m: P, e: P): P {
  const c = unclampedArcCenter(s, m, e);
  const cl = (v: number): number => Math.min(kMaxArcCenter, Math.max(kMinArcCenter, v));
  return [kiRound(cl(c[0])), kiRound(cl(c[1]))];
}
/** IsStraightArc */
export function isStraightArc(s: P, m: P, e: P): boolean {
  if (s[0] === e[0] && s[1] === e[1]) return false;
  const B = BigInt;
  if ((B(m[0]) - B(s[0])) * (B(e[1]) - B(s[1])) - (B(m[1]) - B(s[1])) * (B(e[0]) - B(s[0])) === 0n) return true;
  const c = unclampedArcCenter(s, m, e);
  return !(c[0] >= kMinArcCenter && c[0] <= kMaxArcCenter && c[1] >= kMinArcCenter && c[1] <= kMaxArcCenter);
}
/** CalcArcCenter( VECTOR2D start, end, angle ) as the int overload's caller converts it back (KiROUND per axis) */
function calcArcCenterByAngle(s0: P, e0: P, angle0: number): P {
  let angle = angle0, s = s0, e = e0;
  if (angle < 0) { [s, e] = [e, s]; angle = -angle; }
  if (angle > 180) { [s, e] = [e, s]; angle = 360 - angle; }
  const chord = hypotD(s[0] - e[0], s[1] - e[1]);
  const sinHalf = angSin(angle / 2.0);
  let c: P;
  if (sinHalf === 0.0) c = [(s[0] + e[0]) / 2.0, (s[1] + e[1]) / 2.0];
  else {
    let d = (chord / 2.0) * angCos(angle / 2.0) / sinHalf;
    if (!isFinite(d)) d = 0.0;
    let v2 = resize(e[0] - s[0], e[1] - s[1], d);
    const vc = resize(e[0] - s[0], e[1] - s[1], chord / 2);
    v2 = rotateD(v2[0], v2[1], -90);
    c = [s[0] + vc[0] + v2[0], s[1] + vc[1] + v2[1]];
  }
  return [kiRound(c[0]), kiRound(c[1])];
}
/** RotatePoint( double* x, double* y, angle ) */
function rotateD(x: number, y: number, deg: number): P {
  const a = normDeg(deg);
  if (a === 0) return [x, y]; if (a === 90) return [y, -x]; if (a === 180) return [-x, -y]; if (a === 270) return [-y, x];
  const s = angSin(a), c = angCos(a);
  return [y * s + x * c, y * c - x * s];
}

// ---------------------------------------------------------------- EDA_SHAPE arcs
export interface Arc { start: P; end: P; center: P }
/** EDA_SHAPE::CalcArcAngles */
export function arcAngles(a: Arc): [number, number] {
  const s = angleOf(i32(a.start[0] - a.center[0]), i32(a.start[1] - a.center[1]));
  let e = angleOf(i32(a.end[0] - a.center[0]), i32(a.end[1] - a.center[1]));
  if (e === s) e = s + 360;
  while (e < s) e += 360;
  return [s, e];
}
/** EDA_SHAPE::GetRadius for an arc: max( 1, KiROUND( |centre - start| ) ) */
const arcRadius = (a: Arc): number => {
  let r = hypotD(a.start[0] - a.center[0], a.start[1] - a.center[1]);
  if (r > 2147483647 / 2.0) r = 2147483647 / 2.0;
  return Math.max(1, kiRound(r));
};
/** SCH_SHAPE::SetArcOrLine( start, mid, end ): null for a straight "arc" (a two-point POLY) */
export function arcOrLine(s: P, m: P, e: P): Arc | null {
  if (isStraightArc(s, m, e)) return null;
  // EDA_SHAPE::SetArcGeometry
  const a: Arc = { start: s, end: e, center: calcArcCenter(s, m, e) };
  // GetArcMid() with m_arcMidData cleared (all zero): the cached mid (0, 0) when start, end and centre are all 0
  let mid: P;
  if (s[0] === 0 && s[1] === 0 && e[0] === 0 && e[1] === 0 && a.center[0] === 0 && a.center[1] === 0) mid = [0, 0];
  else { const [as, ae] = arcAngles(a); mid = rotateAbout(s[0], s[1], a.center[0], a.center[1], -(ae - as) / 2.0); }
  const dx = mid[0] - m[0], dy = mid[1] - m[1], d2x = mid[0] - a.center[0], d2y = mid[1] - a.center[1];
  if (dx * dx + dy * dy > d2x * d2x + d2y * d2y) { a.start = e; a.end = s; }
  return a;
}
/** EDA_SHAPE::computeArcBBox */
export function arcBox(a: Arc, filled: boolean): BOX2I {
  const b = new BOX2I().setOrigin(a.start[0], a.start[1]);
  b.mergePt(a.end[0], a.end[1]);
  if (filled) b.mergePt(a.center[0], a.center[1]);
  const r = arcRadius(a);
  let [t1, t2] = arcAngles(a);
  t1 = normDeg(t1); t2 = normDeg(t2);
  const [cx, cy] = a.center;
  if (t2 > t1) {
    if (t1 < 0 && t2 > 0) b.mergePt(i32(cx + r), cy);
    if (t1 < 90 && t2 > 90) b.mergePt(cx, i32(cy + r));
    if (t1 < 180 && t2 > 180) b.mergePt(i32(cx - r), cy);
    if (t1 < 270 && t2 > 270) b.mergePt(cx, i32(cy - r));
  } else {
    if (t1 < 0 || t2 > 0) b.mergePt(i32(cx + r), cy);
    if (t1 < 90 || t2 > 90) b.mergePt(cx, i32(cy + r));
    if (t1 < 180 || t2 > 180) b.mergePt(i32(cx - r), cy);
    if (t1 < 270 || t2 > 270) b.mergePt(cx, i32(cy - r));
  }
  return b;
}

// ---------------------------------------------------------------- BEZIER_POLY (libs/kimath/src/bezier_curves.cpp)
type Ctrl = [P, P, P, P];
const cross = (a: P, b: P): number => a[0] * b[1] - a[1] * b[0];
const dot = (a: P, b: P): number => a[0] * b[0] + a[1] * b[1];
const sub = (a: P, b: P): P => [a[0] - b[0], a[1] - b[1]];
const lerp = (a: P, b: P, t: number): P => [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
function isFlat(c: Ctrl, maxError: number): boolean {
  const delta = sub(c[3], c[0]), D21 = sub(c[1], c[0]), D31 = sub(c[2], c[0]);
  const cross1 = cross(delta, D21), cross2 = cross(delta, D31);
  const invDeltaSq = 1.0 / (delta[0] * delta[0] + delta[1] * delta[1]);
  const d1 = (cross1 * cross1) * invDeltaSq, d2 = (cross2 * cross2) * invDeltaSq;
  const factor = (cross1 * cross2 > 0.0) ? 3.0 / 4.0 : 4.0 / 9.0;
  const f2 = factor * factor, tol = maxError * maxError;
  return d1 * f2 <= tol && d2 * f2 <= tol;
}
function evalB(c: Ctrl, t: number): P {
  const omt = 1.0 - t, omt2 = omt * omt, omt3 = omt * omt2, t2 = t * t, t3 = t * t2;
  const k0 = omt3, k1 = 3.0 * t * omt2, k2 = 3.0 * t2 * omt, k3 = t3;
  return [k0 * c[0][0] + k1 * c[1][0] + k2 * c[2][0] + k3 * c[3][0], k0 * c[0][1] + k1 * c[1][1] + k2 * c[2][1] + k3 * c[3][1]];
}
function subdivide(c: Ctrl, t: number): [Ctrl, Ctrl] {
  const l1 = lerp(c[0], c[1], t), tmp = lerp(c[1], c[2], t), l2 = lerp(l1, tmp, t);
  const r2 = lerp(c[2], c[3], t), r1 = lerp(tmp, r2, t), shared = lerp(l2, r1, t);
  return [[c[0], l1, l2, shared], [shared, r1, r2, c[3]]];
}
function numberOfInflectionPoints(c: Ctrl): number {
  const D21 = sub(c[1], c[0]), D32 = sub(c[2], c[1]), D43 = sub(c[3], c[2]);
  const cross1 = cross(D21, D32) * cross(D32, D43), cross2 = cross(D21, D32) * cross(D21, D43);
  if (cross1 < 0.0) return 1;
  else if (cross2 > 0.0) return 0;
  const b1 = dot(D21, D32) > 0.0, b2 = dot(D32, D43) > 0.0;
  if (b1 !== b2) return 0;
  return -1;
}
function thirdControlPointDeviation(c: Ctrl): number {
  const delta = sub(c[1], c[0]), lenSq = delta[0] * delta[0] + delta[1] * delta[1];
  if (lenSq < 1e-6) return 0.0;
  const len = Math.sqrt(lenSq);
  const r = (c[1][1] - c[0][1]) / len, s = (c[0][0] - c[1][0]) / len, u = (c[1][0] * c[0][1] - c[0][0] * c[1][1]) / len;
  return Math.abs(r * c[2][0] + s * c[2][1] + u);
}
function recursiveSegmentation(c0: Ctrl, out: P[], th: number): void {
  const stack: Ctrl[] = [c0];
  while (stack.length) {
    const b = stack[stack.length - 1];
    if (b[3][0] === b[0][0] && b[3][1] === b[0][1]) stack.pop();
    else if (isFlat(b, th)) { out.push(b[3]); stack.pop(); }
    else { const [l, r] = subdivide(b, 0.5); stack[stack.length - 1] = r; stack.push(l); }
  }
}
function findInflectionPoints(c: Ctrl): { n: number; t1: number; t2: number } {
  const A: P = [-c[0][0] + 3 * c[1][0] - 3 * c[2][0] + c[3][0], -c[0][1] + 3 * c[1][1] - 3 * c[2][1] + c[3][1]];
  const Bv: P = [3 * c[0][0] - 6 * c[1][0] + 3 * c[2][0], 3 * c[0][1] - 6 * c[1][1] + 3 * c[2][1]];
  const C: P = [-3 * c[0][0] + 3 * c[1][0], -3 * c[0][1] + 3 * c[1][1]];
  const a = 3 * cross(A, Bv), b = 3 * cross(A, C), cc = cross(Bv, C);
  const r2 = b * b - 4 * a * cc;
  if (r2 >= 0.0 && a !== 0.0) {
    const r = Math.sqrt(r2);
    let t1 = (-b + r) / (2 * a), t2 = (-b - r) / (2 * a);
    if ((t1 > 0.0 && t1 < 1.0) && (t2 > 0.0 && t2 < 1.0)) {
      if (t1 > t2) [t1, t2] = [t2, t1];
      return { n: t2 - t1 > 0.00001 ? 2 : 1, t1, t2 };
    } else if (t1 > 0.0 && t1 < 1.0) return { n: 1, t1, t2: 0 };
    else if (t2 > 0.0 && t2 < 1.0) return { n: 1, t1: t2, t2: 0 };
    return { n: 0, t1: 0, t2: 0 };
  }
  return { n: 0, t1: 0, t2: 0 };
}
const isNaNCtrl = (c: Ctrl): boolean => c.some((p) => Number.isNaN(p[0]) || Number.isNaN(p[1]));
function cubicParabolicApprox(c0: Ctrl, out: P[], maxError: number): void {
  let c = c0;
  for (;;) {
    if (isNaNCtrl(c)) break;
    if (isFlat(c, maxError)) { out.push(c[3]); break; }
    const d = thirdControlPointDeviation(c);
    if (d === 0.0) { recursiveSegmentation(c, out, maxError); break; }
    const t = 2 * Math.sqrt(maxError / (3.0 * d));
    if (t > 1.0) { recursiveSegmentation(c, out, maxError); break; }
    const [b1, b2] = subdivide(c, t);
    if (isFlat(b1, maxError)) out.push(b1[3]);
    else recursiveSegmentation(b1, out, maxError);
    c = b2;
  }
}
/** BEZIER_POLY::GetPoly( std::vector<VECTOR2I>&, int aMaxError ) of a cubic */
export function bezierPoly(ctrl: [P, P, P, P], maxError0: number): P[] {
  let maxError = maxError0;
  if (maxError <= 0.0) maxError = 10.0;
  const c: Ctrl = ctrl.map((p) => [p[0], p[1]] as P) as Ctrl;
  const out: P[] = [c[0]];
  if (numberOfInflectionPoints(c) === 0) cubicParabolicApprox(c, out, maxError);
  else {
    const f = findInflectionPoints(c);
    if (f.n === 2) {
      const [sub1, tmp1] = subdivide(c, f.t1);
      cubicParabolicApprox(sub1, out, maxError);
      const g = findInflectionPoints(tmp1);
      if (g.n === 2 || g.n === 1) {
        const [sub2, sub3] = subdivide(tmp1, g.t1);
        recursiveSegmentation(sub2, out, maxError);
        cubicParabolicApprox(sub3, out, maxError);
      } else out.push(tmp1[3]);
    } else if (f.n === 1) {
      const [sub1, sub2] = subdivide(c, f.t1);
      cubicParabolicApprox(sub1, out, maxError);
      cubicParabolicApprox(sub2, out, maxError);
    } else cubicParabolicApprox(c, out, maxError);
  }
  return out.map((p) => [kiRound(p[0]), kiRound(p[1])] as P);
}

// ---------------------------------------------------------------- SHAPE_ELLIPSE::BBox( 0 )
export interface Ellipse { center: P; major: number; minor: number; rotation: number; start?: number; end?: number }
/** SHAPE_ELLIPSE's normalize() then BBox( 0 ); angles in degrees */
export function ellipseBox(e0: Ellipse): BOX2I {
  let major = Math.max(1, e0.major), minor = Math.max(1, e0.minor), rot = e0.rotation, sa = e0.start, ea = e0.end;
  const isArc = sa !== undefined && ea !== undefined;
  if (major < minor) { [major, minor] = [minor, major]; rot += 90; if (isArc) { sa = (sa as number) - 90; ea = (ea as number) - 90; } }
  // updateCache: std::sin / std::cos of Rotation.AsRadians() (not EDA_ANGLE::Sin's exact eighths)
  const sinRot = Math.sin(rot * DEG2RAD), cosRot = Math.cos(rot * DEG2RAD);
  const a = major, b = minor;
  const [cx, cy] = e0.center;
  if (!isArc) {
    const cos2 = cosRot * cosRot, sin2 = sinRot * sinRot;
    const dx = Math.sqrt(a * a * cos2 + b * b * sin2), dy = Math.sqrt(a * a * sin2 + b * b * cos2);
    const idx = Math.trunc(Math.ceil(dx)), idy = Math.trunc(Math.ceil(dy));
    return BOX2I.of(cx - idx, cy - idy, 2 * idx, 2 * idy);
  }
  const ev = (th: number): P => { const ct = Math.cos(th), st = Math.sin(th); return [a * ct * cosRot - b * st * sinRot, a * ct * sinRot + b * st * cosRot]; };
  const p0 = ev((sa as number) * DEG2RAD), p1 = ev((ea as number) * DEG2RAD);
  let minX = Math.min(p0[0], p1[0]), maxX = Math.max(p0[0], p1[0]), minY = Math.min(p0[1], p1[1]), maxY = Math.max(p0[1], p1[1]);
  const thetaX = Math.atan2(-b * sinRot, a * cosRot), thetaY = Math.atan2(b * cosRot, a * sinRot);
  const [tStart, tEnd] = sweepRange(sa as number, ea as number);
  const inSweep = (r: number): boolean => { let t = r; while (t < tStart) t += 2.0 * Math.PI; while (t >= tStart + 2.0 * Math.PI) t -= 2.0 * Math.PI; return t <= tEnd; };
  for (const c of [thetaX, thetaX + Math.PI, thetaY, thetaY + Math.PI]) {
    if (!inSweep(c)) continue;
    const p = ev(c);
    minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
  }
  const iMinX = Math.trunc(Math.floor(minX)), iMaxX = Math.trunc(Math.ceil(maxX)), iMinY = Math.trunc(Math.floor(minY)), iMaxY = Math.trunc(Math.ceil(maxY));
  return BOX2I.of(cx + iMinX, cy + iMinY, iMaxX - iMinX, iMaxY - iMinY);
}
/** SHAPE_ELLIPSE::sweepRange of an arc (radians) */
function sweepRange(sa: number, ea: number): [number, number] {
  const twoPi = 2.0 * Math.PI;
  const s = sa * DEG2RAD; let e = ea * DEG2RAD;
  const sweep = e - s;
  if (sweep >= twoPi || sweep <= -twoPi) e = s + twoPi;
  else if (e < s) e += twoPi;
  return [s, e];
}

// ---------------------------------------------------------------- the shapes
const yesFill = (g: SNode): boolean => { const f = K().kid(g, "fill"), t = f ? K().kid(f, "type") : null; return !!t && String(t[1]) !== "none"; };
/** The stroke width as read: the parsers SetStroke only on a (stroke …), so without one the width stays the
 *  SCH_SHAPE constructor's aLineWidth = 0 (sch_shape.h; the local STROKE_PARAMS default of 6 mils is never applied). */
export function shapeWidth(g: SNode): number {
  const st = K().kid(g, "stroke"); if (!st) return 0;
  // a (stroke …) is parsed into the parser's STROKE_PARAMS( MilsToIU( DEFAULT_LINE_WIDTH_MILS ) ): 6 mils without (width …)
  const w = K().kid(st, "width"); return w ? iu(w[1]) : 6 * 254;
}
/** SCH_SHAPE::GetBoundingBox of a (rectangle|circle|polyline|arc|bezier|ellipse|ellipse_arc …); null for other nodes. */
export function libShapeBox(g: SNode, ctx: ShapeCtx): BOX2I | null {
  const k = String(g[0]);
  const yf = ctx.lib ? -1 : 1;
  const pt = (n: SNode | null): P => (n ? [iu(n[1]), yf * iu(n[2])] : [0, 0]);
  const width = shapeWidth(g);
  let b: BOX2I | null = null;
  if (k === "rectangle") {
    const s = pt(K().kid(g, "start")), e = pt(K().kid(g, "end"));
    b = new BOX2I(); for (const [x, y] of [s, [e[0], s[1]], e, [s[0], e[1]]] as P[]) b.mergePt(x, y);
  } else if (k === "circle") {
    const c = pt(K().kid(g, "center")), r = Math.max(1, Math.abs(iu((K().kid(g, "radius") || [])[1] ?? 0)));
    b = BOX2I.of(c[0], c[1]).inflate(r);
  } else if (k === "polyline") {
    const xy = K().kids(K().kid(g, "pts") || [], "xy"); if (!xy.length) return null;
    b = new BOX2I(); for (const q of xy) { const [x, y] = pt(q); b.mergePt(x, y); }
  } else if (k === "arc") {
    const s = pt(K().kid(g, "start")), e = pt(K().kid(g, "end")), mN = K().kid(g, "mid");
    let a: Arc | null;
    if (mN) {
      const m = pt(mN);
      a = arcOrLine(s, m, e);
      if (!a) { b = new BOX2I().mergePt(s[0], s[1]).mergePt(e[0], e[1]); }
      else if (ctx.lib && ctx.version <= 20230121) {
        // parseArc: versions before 7.0 swap an arc of more than 180 degrees to its complement, and move the centre of
        // a 180 degree one to a 179.5 degree arc's
        const [as, ae] = arcAngles(a), ang = ae - as;
        if (ang > 180) a = { start: e, end: s, center: calcArcCenterByAngle(e, s, 360 - ang) };
        else if (ang === 180) a = { ...a, center: calcArcCenterByAngle(a.start, a.end, 179.5) };
      }
    } else {
      // (radius (at …) (length …) (angles …)): the oldest library arcs, ends swapped (LibEdit's winding), kept if > 180
      const rN = K().kid(g, "radius"), c = pt(rN ? K().kid(rN, "at") : null);
      a = { start: e, end: s, center: c };
      const [as, ae] = arcAngles(a);
      if (ae - as > 180) a = { start: s, end: e, center: c };
    }
    if (a) b = arcBox(a, yesFill(g));
  } else if (k === "bezier") {
    const xy = K().kids(K().kid(g, "pts") || [], "xy"); if (xy.length < 4) return null;
    const pts = bezierPoly([pt(xy[0]), pt(xy[1]), pt(xy[2]), pt(xy[3])], ctx.maxError);
    b = new BOX2I(); for (const [x, y] of pts) b.mergePt(x, y);
  } else if (k === "ellipse" || k === "ellipse_arc") {
    const c = pt(K().kid(g, "center"));
    // parseEllipseCommon: defaults 1 / 1 IU radii, rotation 0, angles 0 and 90; the angles and the rotation as written
    const rv = (key: string, d: number): number => { const q = K().kid(g, key); return q ? Number(q[1]) : d; };
    const major = K().kid(g, "major_radius") ? iu((K().kid(g, "major_radius") as SNode)[1]) : 1;
    const minor = K().kid(g, "minor_radius") ? iu((K().kid(g, "minor_radius") as SNode)[1]) : 1;
    const rot = rv("rotation_angle", 0);
    if (k === "ellipse") b = ellipseBox({ center: c, major, minor, rotation: rot });
    else b = ellipseBox({ center: c, major, minor, rotation: rot, start: rv("start_angle", 0), end: rv("end_angle", 90) });
  } else return null;
  if (!b) return null;
  b.inflate(idiv(Math.max(0, width), 2));
  return b.normalize();
}
