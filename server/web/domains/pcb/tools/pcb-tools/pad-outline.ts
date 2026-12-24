// pcb-tools/pad-outline.ts — PAD::TransformShapeToPolygon (pad.cpp) for a pad with no clearance, as PAD::Recombine
// asks for it (ERROR_INSIDE, the board's maximum error): the shape-building helpers of
// libs/kimath/src/convert_basic_shapes_to_polygon.cpp ported in internal units (nm), then back to mm.
//
//   circle                 TransformCircleToPolygon (16 segments at least, rounded up to a multiple of 8)
//   oval                   TransformOvalToPolygon: a stadium (the segment between the two arc centres, half the
//                          shorter side as radius); an oval with equal sides is a circle
//   rect / trapezoid       TransformTrapezoidToPolygon (the rect_delta skews the sides)
//   roundrect / chamfered  TransformRoundChamferedRectToPolygon (corner radius = rratio x shorter side; chamfered
//                          corners cut by chamfer_ratio x shorter side, the others rounded)
import type { Pt } from "./types";
import { K } from "./state";
import { degOf, kiRound, rescaleBig, resizeI, rotatePointI, roundedHypot } from "../arc-geom";
import { ClipType, Clipper64, FillRule, PolyTree64, type Path64 } from "clipper2-ts";

type V = [number, number];
const IU = 1e6;
/** BOARD_DESIGN_SETTINGS::m_MaxError default (ARC_HIGH_DEF): 0.005 mm. */
export const MAX_ERROR_IU = 5000;
const MIN_SEGCOUNT_FOR_CIRCLE = 8;
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));
const num = (v: unknown) => { const x = Number(v); return isNaN(x) ? 0 : x; };
const rnd = kiRound;
const D2R = Math.PI / 180;   // EDA_ANGLE::DEGREES_TO_RADIANS

/** GetArcToSegmentCount (geometry_utils.cpp). */
export function arcToSegmentCount(radius: number, errorMax: number, arcDeg: number): number {
  radius = Math.max(1, Math.trunc(radius)); errorMax = Math.max(1, Math.trunc(errorMax));
  const rel = errorMax / radius;
  let inc = 180 / Math.PI * Math.acos(1 - rel) * 2;
  inc = Math.min(360 / MIN_SEGCOUNT_FOR_CIRCLE, inc);
  return Math.max(rnd(Math.abs(arcDeg) / inc), 2);
}
/** RotatePoint( VECTOR2I&, angle ) (trigo.cpp), KiCad's y-down convention. */
const rot = (p: V, deg: number): V => rotatePointI(p, deg) as V;
/** VECTOR2I::Resize( int ): the double length truncated as the int parameter takes it. */
const resize = (v: V, len: number): V => resizeI(v, Math.trunc(len)) as V;
const perp = (v: V): V => [-v[1], v[0]];   // VECTOR2::Perpendicular
/** SEG( a, b ).ReflectPoint( p ). */
function reflect(a: V, b: V, p: V): V {
  const dx = BigInt(b[0] - a[0]), dy = BigInt(b[1] - a[1]), l2 = dx * dx + dy * dy; if (l2 === 0n) return [2 * p[0] - p[0], 2 * p[1] - p[1]];
  const t = dx * BigInt(p[0] - a[0]) + dy * BigInt(p[1] - a[1]);
  const c: V = [a[0] + Number(rescaleBig(t, dx, l2)), a[1] + Number(rescaleBig(t, dy, l2))];
  return [2 * c[0] - p[0], 2 * c[1] - p[1]];
}
/** SHAPE_LINE_CHAIN::Append( VECTOR2I ): a point equal to the last one is not added again. */
const app = (out: V[], p: V): void => { const l = out[out.length - 1]; if (!l || l[0] !== p[0] || l[1] !== p[1]) out.push(p); };

/** TransformCircleToPolygon( SHAPE_POLY_SET ), ERROR_INSIDE: the corners from delta / 2 round, then the first again. */
export function circleToPolygon(c: V, radius: number, error: number, minSeg: number): V[] {
  let n = Math.max(minSeg, arcToSegmentCount(radius, error, 360)); n = Math.floor((n + 7) / 8) * 8;
  const delta = 360 / n; const out: V[] = [];
  for (let a = delta / 2; a < 360; a += delta) { const p = rot([radius, 0], a); app(out, [p[0] + c[0], p[1] + c[1]]); }
  const f = rot([radius, 0], delta / 2); app(out, [f[0] + c[0], f[1] + c[1]]);
  return out;
}
/** SHAPE_LINE_CHAIN::Area( false ): negative for an anti-clockwise ring. */
function chainArea(pts: V[]): number {
  let area = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) area += (pts[j][0] + pts[i][0]) * (pts[j][1] - pts[i][1]);
  return -area * 0.5;
}
/** SHAPE_LINE_CHAIN::convertToClipper2( aRequiredOrientation = true ): an outline reversed unless Area( false ) >= 0. */
const toClipper = (pts: V[]): Path64 => (chainArea(pts) >= 0 ? pts : pts.slice().reverse()).map(([x, y]) => ({ x, y, z: 0 }));
/**
 * SHAPE_POLY_SET::BooleanIntersection of one outline with another (booleanOp: Clipper64, the subject and the clip
 * oriented by convertToClipper2, Execute( Intersection, NonZero ) into a PolyTree64, importTree's first outline): the
 * ring Clipper gives back, starting at the vertex it starts at.  SHAPE_LINE_CHAIN( Path64 ) appends the points,
 * dropping a repeat of the one before.
 */
export function intersectOutline(subject: V[], clip: V[]): V[] {
  const c = new Clipper64();
  c.addSubject([toClipper(subject)]); c.addClip([toClipper(clip)]);
  const tree = new PolyTree64();
  c.execute(ClipType.Intersection, FillRule.NonZero, tree);
  for (let i = 0; i < tree.count; i++) {
    const n = tree.child(i);
    if (n.isHole || !n.polygon) continue;
    const out: V[] = []; for (const p of n.polygon) app(out, [p.x, p.y]);
    return out;
  }
  return [];
}
/**
 * TransformOvalToPolygon, ERROR_INSIDE: the stadium built along +X, clamped by BooleanIntersection to the segment's
 * box (which removes nothing then, but the ring comes back in Clipper's vertex order), turned and moved.
 */
export function ovalToPolygon(start: V, end: V, width: number, error: number, minSeg: number): V[] {
  const radius = Math.trunc(width / 2);
  let n = Math.max(minSeg, arcToSegmentCount(radius, error, 360)); n = Math.floor((n + 7) / 8) * 8;
  const delta = 360 / n;
  let endp: V = [end[0] - start[0], end[1] - start[1]], startp = start;
  if (endp[0] < 0) { endp = [start[0] - end[0], start[1] - end[1]]; startp = end; }
  const ang = degOf(endp); const len = roundedHypot(endp[0], endp[1]);   // EDA_ANGLE( endp ), EuclideanNorm
  const poly: V[] = []; app(poly, [len, radius]);
  for (let a = delta / 2; a < 180; a += delta) { const p = rot([0, radius], a); app(poly, [p[0] + len, p[1]]); }
  app(poly, [len, -radius]); app(poly, [0, -radius]);
  for (let a = delta / 2; a < 180; a += delta) app(poly, rot([0, -radius], a));
  app(poly, [0, radius]);
  // the bbox: the exact segment width high, a little wider than the shape ("to avoid creating useless corner at
  // segment ends"), then polyshape.BooleanIntersection( bbox )
  const halfwidth = Math.trunc(width / 2);
  const bbox: V[] = [[-radius - 2, halfwidth], [-radius - 2, -halfwidth], [radius + len + 2, -halfwidth], [radius + len + 2, halfwidth]];
  const clamped = intersectOutline(poly, bbox);
  // polyshape.Rotate( -delta_angle ); Move( startp )
  return clamped.map((p) => { const q = rot(p, -ang); return [q[0] + startp[0], q[1] + startp[1]] as V; });
}

interface Corner { p: V; r: number }
/** CornerListToPolygon, no inflation, ERROR_INSIDE. */
function cornerListToPolygon(cs: Corner[], error: number): V[] {
  const out: V[] = []; let incoming: V = [cs[0].p[0] - cs[cs.length - 1].p[0], cs[0].p[1] - cs[cs.length - 1].p[1]];
  for (let i = 0; i < cs.length; i++) {
    const cur = cs[i], next = cs[(i + 1) % cs.length]; const outgoing: V = [next.p[0] - cur.p[0], next.p[1] - cur.p[1]];
    if (!cur.r) app(out, cur.p);
    else {
      const radius = cur.r; let endAngle: number, tan2: number;
      if ((incoming[0] === 0 && outgoing[1] === 0) || (incoming[1] === 0 && outgoing[0] === 0)) { endAngle = 90; tan2 = 1; }
      else {
        const cosNum = incoming[0] * outgoing[0] + incoming[1] * outgoing[1];
        const cosDen = roundedHypot(incoming[0], incoming[1]) * roundedHypot(outgoing[0], outgoing[1]);
        const a = Math.acos(cosNum / cosDen); tan2 = Math.tan((Math.PI - a) / 2); endAngle = a / D2R;   // EDA_ANGLE( angle, RADIANS_T )
      }
      const numSegs = Math.max(16, arcToSegmentCount(radius, error, 360)); const angDelta = 360 / numSegs;
      let lastSeg = endAngle;
      if (lastSeg > 0) { while (lastSeg > angDelta) lastSeg -= angDelta; } else { while (lastSeg < -angDelta) lastSeg += angDelta; }
      let angPos = lastSeg === 0 ? angDelta : (angDelta + lastSeg) / 2;   // EDA_ANGLE::IsZero
      const dist = tan2 > 0 ? radius / tan2 : 0;
      const r1 = resize(incoming, dist); const arcStart: V = [cur.p[0] - r1[0], cur.p[1] - r1[1]];
      const r2 = resize(perp(incoming), radius); const center: V = [arcStart[0] + r2[0], arcStart[1] + r2[1]];
      const arcEnd = reflect(cur.p, center, arcStart); const origin: V = [arcStart[0] - center[0], arcStart[1] - center[1]];
      app(out, arcStart);
      for (; angPos < endAngle; angPos += angDelta) { const q = rot(origin, -angPos); app(out, [q[0] + center[0], q[1] + center[1]]); }
      app(out, arcEnd);
    }
    incoming = outgoing;
  }
  return out;
}
function removeDuplicates(cs: Corner[]): void {
  let prev = cs[0].p;
  for (let i = cs.length - 1; i >= 0; i--) { if (cs[i].p[0] === prev[0] && cs[i].p[1] === prev[1]) cs.splice(i, 1); else prev = cs[i].p; }
}
/** TransformTrapezoidToPolygon, no inflation (pad frame, unrotated). */
export function trapezoidToPolygon(size: V, ddx: number, ddy: number, error: number): V[] {
  const s: V = [Math.trunc(size[0] / 2), Math.trunc(size[1] / 2)];
  const cs: Corner[] = [{ p: [-s[0] + ddy, -s[1] - ddx], r: 0 }, { p: [s[0] - ddy, -s[1] + ddx], r: 0 }, { p: [s[0] + ddy, s[1] - ddx], r: 0 }, { p: [-s[0] - ddy, s[1] + ddx], r: 0 }];
  if (Math.abs(ddy) === Math.abs(s[0]) || Math.abs(ddx) === Math.abs(s[1])) removeDuplicates(cs);
  return cornerListToPolygon(cs, error);
}
const CHAMFER_BITS: Record<string, number> = { top_left: 1, top_right: 2, bottom_left: 4, bottom_right: 8 };
/** TransformRoundChamferedRectToPolygon, no inflation (pad frame, unrotated). */
export function roundChamferedRectToPolygon(size: V, radius: number, chamferRatio: number, chamferCorners: number, error: number): V[] {
  const s: V = [Math.trunc(size[0] / 2), Math.trunc(size[1] / 2)];
  const cs: Corner[] = [{ p: [-s[0], -s[1]], r: radius }, { p: [s[0], -s[1]], r: radius }, { p: [s[0], s[1]], r: radius }, { p: [-s[0], s[1]], r: radius }];
  if (chamferCorners) {
    const shorter = Math.min(size[0], size[1]); const chamfer = Math.max(0, rnd(chamferRatio * shorter));
    const chamId = [CHAMFER_BITS.top_left, CHAMFER_BITS.top_right, CHAMFER_BITS.bottom_right, CHAMFER_BITS.bottom_left];
    const sign = [0, 1, -1, 0, 0, -1, 1, 0];
    for (let cc = 0, pos = 0; cc < 4; cc++, pos++) {
      if (!(chamferCorners & chamId[cc])) continue;
      cs[pos].r = 0;
      if (chamfer === 0) continue;
      cs.splice(pos + 1, 0, { p: [cs[pos].p[0], cs[pos].p[1]], r: 0 });
      cs[pos].p = [cs[pos].p[0] + sign[(2 * cc) & 7] * chamfer, cs[pos].p[1] + sign[(2 * cc - 2) & 7] * chamfer];
      cs[pos + 1].p = [cs[pos + 1].p[0] + sign[(2 * cc + 1) & 7] * chamfer, cs[pos + 1].p[1] + sign[(2 * cc - 1) & 7] * chamfer];
      pos++;
    }
    let cnt = 0; for (const b of chamId) if (chamferCorners & b) cnt++;
    if (cnt > 1 && 2 * chamfer >= shorter) removeDuplicates(cs);
  }
  return cornerListToPolygon(cs, error);
}

/**
 * PAD::TransformShapeToPolygon( aClearance 0, ERROR_INSIDE ) of a non-custom pad, in the footprint frame (mm): the
 * outline about ShapePos, turned by the pad's orientation.  `shapePos` is the pad's shape position (mm).
 */
export function padShapePolygon(pad: SNode, shapePos: Pt, maxError = MAX_ERROR_IU): Pt[] {
  const at = K.kid(pad, "at") || []; const orient = num(at[3]);
  const sz = K.kid(pad, "size"); const w = rnd(num(sz && sz[1]) * IU), h = rnd(num(sz && sz[2]) * IU);
  const minSeg = 16;   // pad_min_seg_per_circle_count
  const mm = (p: V): Pt => [r6mm(p[0]) + shapePos[0], r6mm(p[1]) + shapePos[1]];
  // the parser's shape: (chamfer_ratio > 0) or any (chamfer …) corner makes a CHAMFERED_RECT whatever the token
  const ch = K.kid(pad, "chamfer"); let bits = 0; for (const c of ch ? ch.slice(1) : []) bits |= CHAMFER_BITS[str(c)] || 0;
  const cr = K.kid(pad, "chamfer_ratio"); const ratio = cr ? num(cr[1]) : 0.2;   // PAD(): SetChamferRatio( 0.2 )
  const shape = (cr && ratio > 0) || bits ? "chamfered_rect" : str(pad[3]);
  const dx = Math.trunc(w / 2), dy = Math.trunc(h / 2);
  if (shape === "circle" || shape === "oval") {
    // TransformCircleToPolygon at ShapePos: never turned
    if (dx === dy || shape === "circle") return circleToPolygon([0, 0], dx, maxError, minSeg).map(mm);
    // the stadium's segment is computed already turned (RotatePoint( delta, GetOrientation() )), so no turn after
    const half = Math.min(dx, dy); const dd = rot([dx - half, dy - half], orient);
    return ovalToPolygon([-dd[0], -dd[1]], dd, half * 2, maxError, minSeg).map(mm);
  }
  let local: V[];
  if (shape === "rect" || shape === "trapezoid") {
    const d = shape === "trapezoid" ? K.kid(pad, "rect_delta") : null;
    const ddx = d ? Math.trunc(rnd(num(d[1]) * IU) / 2) : 0, ddy = d ? Math.trunc(rnd(num(d[2]) * IU) / 2) : 0;
    local = trapezoidToPolygon([w, h], ddx, ddy, maxError);
  } else {
    // ROUNDRECT and CHAMFERED_RECT: GetRoundRectCornerRadius = KiROUND( min( size ) x ratio ), the ratio 0.25 by
    // default (PAD()) and held to [0, 0.5] (SetRoundRectRadiusRatio)
    const rr = K.kid(pad, "roundrect_rratio"); const rratio = Math.min(0.5, Math.max(0, rr ? num(rr[1]) : 0.25));
    const radius = rnd(Math.min(w, h) * rratio), chamfered = shape === "chamfered_rect";
    local = roundChamferedRectToPolygon([w, h], radius, chamfered ? ratio : 0, chamfered ? bits : 0, maxError);
  }
  // outline.Rotate( aRotation ) unless it is zero, then Move( aPosition )
  return local.map((p) => mm(orient ? rot(p, orient) : p));
}
const r6mm = (iu: number) => +(iu / IU).toFixed(6);
