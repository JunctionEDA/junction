// pcb-tools/snap-inference.ts — SNAP_INFERENCE_PROVIDER (libs/snap/snap_inference.cpp): the snap candidates the
// objects around the cursor infer.  The editor's grid helper adds the visible items' paths (their INTERSECTABLE_GEOM),
// their layout bounds and the pad centres; the four collectors then propose points on and crossings of the paths
// (CollectObjectGeometry), tangent and normal contacts on arcs and circles from a fixed leg (CollectTangentNormal),
// edge / centre alignment of the moving bounds with other bounds (CollectAlignment) and the equal-gap and copied-gap
// placements between neighbouring bounds (CollectEqualSpacing).  Board internal units throughout.
import type { Pt } from "./types";
import { intersectGeom as intersectGeomPts, linearDirection, nearestPointOn, snapManifoldDistance, squaredDistanceTo, arcCollide, type SnapGeom } from "./snap-geom";
import {
  TIER, axisXCandidate, axisYCandidate, compareSnapId, lineCandidate, makeDerivedSnapId, makeIntersectionSnapId, pointCandidate,
  type SnapBox, type SnapCandidate, type SnapGuide, type SnapIdKind, type SnapSourceContext,
} from "./snap-resolver";

/** SNAP_OBJECT_PATH */
export interface SnapObjectPath { id: string; geometry: SnapGeom; intrinsic?: boolean; activeExtension?: boolean }
/** SNAP_OBJECT_BOUNDS: the parent is the owning item's target (a footprint's uuid), when there is one */
export interface SnapObjectBounds { id: string; bounds: SnapBox; parent?: string | null }
/** SNAP_ALIGNMENT_POINT: a named point a parent offers for alignment (a pad centre) */
export interface SnapAlignmentPoint { id: string; position: Pt; parent?: string | null }

const kiRound = (v: number): number => (v < 0 ? -Math.round(-v) : Math.round(v)) || 0;
const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
/** std::tuple ordering helper */
const cmp = (...pairs: [number | string | boolean, number | string | boolean][]): number => {
  for (const [a, b] of pairs) { if (a < b) return -1; if (a > b) return 1; }
  return 0;
};
/** The target part of an item-geometry id (SNAP_STABLE_ID::target), the moving item's identity */
const targetOf = (id: string) => { const k = id.indexOf("|"), e = id.indexOf("|", k + 1); return k >= 0 && e > k ? id.slice(k + 1, e) : id; };

/** extendedGeometry: an active extension takes a segment's or ray's whole line */
function extendedGeometry(p: SnapObjectPath, active: boolean): SnapGeom {
  if (active && (p.geometry.t === "seg" || p.geometry.t === "half")) return { t: "line", a: p.geometry.a, b: p.geometry.b };
  return p.geometry;
}
/** parallelLinearGeometry */
function parallelLinear(a: SnapGeom, b: SnapGeom): boolean {
  const d1 = linearDirection(a), d2 = linearDirection(b);
  return !!d1 && !!d2 && d1[0] * d2[1] - d1[1] * d2[0] === 0;
}
/** pathCandidate */
function pathCandidate(path: SnapObjectPath, src: Pt, radius: number, ext: boolean): SnapCandidate {
  const g = path.geometry, R = Math.max(1, radius);
  let c: SnapCandidate;
  if (g.t === "seg") {
    c = lineCandidate(path.id, TIER.OBJECT, ext ? "ACTIVE_EXTENSION" : "FINITE_MANIFOLD", g.a, [g.b[0] - g.a[0], g.b[1] - g.a[1]], snapManifoldDistance(g, src) / R);
    c.relation = ext ? "POINT_ON_LINE" : "POINT_ON_SEGMENT"; c.finite = !ext; c.domainStart = 0; c.domainEnd = 1;
    c.manifold = ext ? { t: "line", a: g.a, b: g.b } : g;
  } else if (g.t === "line") {
    c = lineCandidate(path.id, TIER.OBJECT, "ACTIVE_EXTENSION", g.a, [g.b[0] - g.a[0], g.b[1] - g.a[1]], snapManifoldDistance(g, src) / R);
    c.manifold = g;
  } else if (g.t === "half") {
    const q = nearestPointOn(g, src);
    c = lineCandidate(path.id, TIER.OBJECT, "ACTIVE_EXTENSION", g.a, [g.b[0] - g.a[0], g.b[1] - g.a[1]], dist(q, src) / R);
    c.relation = "POINT_ON_RAY"; c.manifold = g;
  } else {
    const q = nearestPointOn(g, src);
    c = pointCandidate(path.id, TIER.OBJECT, "FINITE_MANIFOLD", q, dist(q, src) / R);
    c.consumedDof = 1; c.manifold = g;
    if (g.t === "circle") c.relation = "POINT_ON_CIRCLE"; else if (g.t === "arc") c.relation = "POINT_ON_ARC";
  }
  if (path.intrinsic) c.subtype = "INTRINSIC_ANCHOR"; else if (ext) c.subtype = "ACTIVE_EXTENSION";
  return c;
}

/** AXIS_DESCRIPTOR<IsX> over a [left, top, right, bottom] box */
interface Axis {
  index: 0 | 1; boundsKind: SnapIdKind; anchorPointKind: SnapIdKind; equalGapKind: SnapIdKind; copyGapKind: SnapIdKind;
  coord(p: Pt): number; perpCoord(p: Pt): number; low(b: SnapBox): number; high(b: SnapBox): number; size(b: SnapBox): number;
  perpLow(b: SnapBox): number; perpHigh(b: SnapBox): number; preferred(pref: { horizontalFeature: number; verticalFeature: number }): number;
  point(c: number, perp: number): Pt; offset(d: number): Pt; candidate(id: string, c: number, residual: number): SnapCandidate;
}
/** BOX2I::Centre: the integer half-size added to the origin */
const centre = (b: SnapBox): Pt => [b[0] + Math.trunc((b[2] - b[0]) / 2), b[1] + Math.trunc((b[3] - b[1]) / 2)];
const AXES: Axis[] = [true, false].map((isX) => ({
  index: isX ? 0 : 1,
  boundsKind: isX ? "BOUNDS_X" : "BOUNDS_Y", anchorPointKind: isX ? "ANCHOR_POINT_X" : "ANCHOR_POINT_Y", equalGapKind: isX ? "EQUAL_GAP_X" : "EQUAL_GAP_Y", copyGapKind: isX ? "COPY_GAP_X" : "COPY_GAP_Y",
  coord: (p: Pt) => (isX ? p[0] : p[1]), perpCoord: (p: Pt) => (isX ? p[1] : p[0]),
  low: (b: SnapBox) => (isX ? b[0] : b[1]), high: (b: SnapBox) => (isX ? b[2] : b[3]), size: (b: SnapBox) => (isX ? b[2] - b[0] : b[3] - b[1]),
  perpLow: (b: SnapBox) => (isX ? b[1] : b[0]), perpHigh: (b: SnapBox) => (isX ? b[3] : b[2]),
  preferred: (pref: { horizontalFeature: number; verticalFeature: number }) => (isX ? pref.horizontalFeature : pref.verticalFeature),
  point: (c: number, perp: number): Pt => (isX ? [c, perp] : [perp, c]), offset: (d: number): Pt => (isX ? [d, 0] : [0, d]),
  candidate: (id: string, c: number, residual: number) => (isX ? axisXCandidate : axisYCandidate)(id, TIER.OBJECT, "BBOX_LAYOUT", c, residual),
}) as Axis);
const features = (ax: Axis, b: SnapBox): [number, number, number] => [ax.low(b), ax.coord(centre(b)), ax.high(b)];
const offsetBox = (b: SnapBox, d: Pt): SnapBox => [b[0] + d[0], b[1] + d[1], b[2] + d[0], b[3] + d[1]];

/** SNAP_INFERENCE_PROVIDER */
export class SnapInferenceProvider {
  private paths: SnapObjectPath[] = [];
  private bounds: SnapObjectBounds[] = [];
  private alignmentPoints: SnapAlignmentPoint[] = [];
  private activeExtensions: string[] = [];
  addPath(p: SnapObjectPath): void { this.paths.push(p); }
  addBounds(b: SnapObjectBounds): void { this.bounds.push(b); }
  addAlignmentPoint(p: SnapAlignmentPoint): void { this.alignmentPoints.push(p); }
  clear(): void { this.paths = []; this.bounds = []; this.alignmentPoints = []; this.activeExtensions = []; }
  activateExtension(id: string): void { if (!this.activeExtensions.includes(id)) this.activeExtensions.push(id); }
  clearExtensions(): void { this.activeExtensions = []; }

  private eligibleId(ctx: SnapSourceContext, id: string): boolean { return !(ctx.movingFeatures || []).includes(id); }
  private eligibleOwned(ctx: SnapSourceContext, o: { id: string; parent?: string | null }): boolean {
    if (!this.eligibleId(ctx, o.id)) return false;
    return !ctx.movingItem || !o.parent || o.parent !== targetOf(ctx.movingItem);
  }

  /** CollectObjectGeometry: up to 64 paths in range (intrinsic first, then nearest), and the crossings of the first 12 */
  collectObjectGeometry(ctx: SnapSourceContext, radius: number): SnapCandidate[] {
    const src = ctx.sourcePoint, r2 = radius * radius, R = Math.max(1, radius);
    const found: { path: SnapObjectPath; extension: boolean; expand: boolean; d2: number }[] = [];
    for (const path of this.paths) {
      if (!this.eligibleId(ctx, path.id)) continue;
      const expand = this.activeExtensions.includes(path.id), extension = !!path.activeExtension || expand;
      const g = expand ? extendedGeometry(path, true) : path.geometry, d2 = squaredDistanceTo(g, src);
      if (d2 > r2) continue;
      found.push({ path, extension, expand, d2 });
    }
    // the bounded heap keeps the 64 best by ( !intrinsic, distance², id ), sort_heap leaves them best first
    found.sort((a, b) => cmp([!a.path.intrinsic, !b.path.intrinsic], [a.d2, b.d2]) || compareSnapId(a.path.id, b.path.id));
    const paths = found.slice(0, 64), out = paths.map((p) => pathCandidate(p.path, src, radius, p.extension));
    const nx = Math.min(paths.length, 12), geo = paths.slice(0, nx).map((p) => extendedGeometry(p.path, p.expand));
    for (let i = 0; i < nx; ++i) for (let j = i + 1; j < nx; ++j) {
      if (parallelLinear(geo[i], geo[j])) continue;
      const pts = intersectAll(geo[i], geo[j]);
      pts.forEach((q, branch) => {
        if (dist(q, src) > radius) return;
        out.push(pointCandidate(makeIntersectionSnapId(paths[i].path.id, paths[j].path.id, branch), TIER.OBJECT, "INTERSECTION", q, dist(q, src) / R));
      });
    }
    return out;
  }

  /** CollectTangentNormal: from the stationary leg, the tangent and normal contacts on each arc and circle in range */
  collectTangentNormal(ctx: SnapSourceContext, radius: number, tangentEnabled: boolean, normalEnabled: boolean): SnapCandidate[] {
    const out: SnapCandidate[] = [], leg = ctx.stationarySourceLeg, R = Math.max(1, radius);
    if (!leg) return out;
    for (const path of this.paths) {
      if (!this.eligibleId(ctx, path.id)) continue;
      const g = path.geometry; if (g.t !== "circle" && g.t !== "arc") continue;
      const center: Pt = [g.c[0], g.c[1]], rad = g.r, delta: Pt = [leg[0] - center[0], leg[1] - center[1]], d2 = delta[0] ** 2 + delta[1] ** 2;
      if (d2 === 0) continue;
      const featureIndex = +((path.id.split("|")[2]) || 0) || 0;
      const addContact = (contact: Pt, relation: "TANGENT" | "NORMAL", branch: number) => {
        const q: Pt = [kiRound(contact[0]), kiRound(contact[1])];
        if (dist(q, ctx.sourcePoint) > radius || (g.t === "arc" && !arcCollide(g, q, 2))) return;
        const c = pointCandidate(makeDerivedSnapId(relation, path.id, featureIndex, branch), TIER.OBJECT, "TANGENT_NORMAL", q, dist(q, ctx.sourcePoint) / R);
        c.relation = relation; c.guides.push({ start: [leg[0], leg[1]], end: q, style: "SNAP_LINE" });
        out.push(c);
      };
      if (tangentEnabled && d2 >= rad * rad) {
        const rr = rad * rad, base = rr / d2, perp = rad * Math.sqrt(Math.max(0, d2 - rr)) / d2, n: Pt = [-delta[1], delta[0]];
        addContact([center[0] + delta[0] * base + n[0] * perp, center[1] + delta[1] * base + n[1] * perp], "TANGENT", 0);
        addContact([center[0] + delta[0] * base - n[0] * perp, center[1] + delta[1] * base - n[1] * perp], "TANGENT", 1);
      }
      if (normalEnabled) {
        const len = Math.sqrt(d2), rv: Pt = [delta[0] * rad / len, delta[1] * rad / len];
        addContact([center[0] + rv[0], center[1] + rv[1]], "NORMAL", 0);
        addContact([center[0] - rv[0], center[1] - rv[1]], "NORMAL", 1);
      }
    }
    return out;
  }

  /** CollectAlignment: each axis's best 64 edge / centre alignments of the moving bounds, and (anchor-point reference) the pad centres */
  collectAlignment(ctx: SnapSourceContext, radius: number): SnapCandidate[] {
    const MAX = 64, R = Math.max(1, radius), out: SnapCandidate[] = [];
    if (!ctx.movingBounds) return out;
    const src = ctx.sourcePoint, pref = ctx.referencePreference || { kind: "NONE", horizontalFeature: -1, verticalFeature: -1 };
    const moving = ctx.movingReferencePoint ? offsetBox(ctx.movingBounds, [src[0] - ctx.movingReferencePoint[0], src[1] - ctx.movingReferencePoint[1]]) : ctx.movingBounds;
    type Proposal = { target: SnapObjectBounds; sourceFeature: number; targetFeature: number; affinity: number; coordinate: number; targetCoordinate: number; displacement: number };
    const key = (a: Proposal, b: Proposal) => cmp([a.affinity, b.affinity], [a.displacement, b.displacement]) || compareSnapId(a.target.id, b.target.id) || cmp([a.sourceFeature, b.sourceFeature], [a.targetFeature, b.targetFeature]);
    const queues: Proposal[][] = [[], []];
    const affinity = (ax: Axis, sf: number, tf: number) => {
      if (pref.kind === "NONE") return 0;
      if (pref.kind !== "BOUNDS_FEATURE") return 1;
      const p = ax.preferred(pref); return sf === p && tf === p ? 0 : 1;
    };
    const movingFeatures = AXES.map((ax) => features(ax, moving));
    for (const target of this.bounds) {
      if (!this.eligibleOwned(ctx, target)) continue;
      for (const ax of AXES) {
        const tf = features(ax, target.bounds);
        for (let s = 0; s < 3; ++s) for (let t = 0; t < 3; ++t) {
          const resolved = ax.coord(src) + tf[t] - movingFeatures[ax.index][s], displacement = Math.abs(resolved - ax.coord(src));
          if (displacement <= radius) queues[ax.index].push({ target, sourceFeature: s, targetFeature: t, affinity: affinity(ax, s, t), coordinate: resolved, targetCoordinate: tf[t], displacement });
        }
      }
    }
    const cands: SnapCandidate[][] = [[], []];
    for (const ax of AXES) {
      // the bounded priority queue keeps the 64 smallest keys; ordered() sorts them
      const retained = queues[ax.index].sort(key).slice(0, MAX);
      for (const p of retained) {
        const c = ax.candidate(makeDerivedSnapId(ax.boundsKind, p.target.id, p.sourceFeature * 3 + p.targetFeature), p.coordinate, p.displacement / R);
        c.referenceAffinity = p.affinity; c.relation = "BBOX_ALIGNMENT";
        c.guides.push({ start: ax.point(p.targetCoordinate, Math.min(ax.perpLow(moving), ax.perpLow(p.target.bounds))), end: ax.point(p.targetCoordinate, Math.max(ax.perpHigh(moving), ax.perpHigh(p.target.bounds))), style: "SNAP_LINE" });
        cands[ax.index].push(c);
      }
    }
    if (pref.kind === "ANCHOR_POINT") {
      for (const point of this.alignmentPoints) {
        if (!this.eligibleOwned(ctx, point)) continue;
        for (const ax of AXES) {
          const coordinate = ax.coord(point.position), displacement = Math.abs(coordinate - ax.coord(src));
          if (displacement > radius) continue;
          const c = ax.candidate(makeDerivedSnapId(ax.anchorPointKind, point.id), coordinate, displacement / R);
          c.relation = "BBOX_ALIGNMENT";
          c.guides.push({ start: ax.point(coordinate, Math.min(ax.perpLow(moving), ax.perpCoord(point.position))), end: ax.point(coordinate, Math.max(ax.perpHigh(moving), ax.perpCoord(point.position))), style: "SNAP_LINE" });
          cands[ax.index].push(c);
        }
      }
    }
    const best = (list: SnapCandidate[]) => list.sort((a, b) => cmp([a.referenceAffinity, b.referenceAffinity], [a.normalizedScreenResidual, b.normalizedScreenResidual]) || compareSnapId(a.id, b.id)).slice(0, MAX);
    return out.concat(best(cands[0]), best(cands[1]));
  }

  /** CollectEqualSpacing: the gap between two neighbouring bounds of one parent, matched in the middle or copied to either side */
  collectEqualSpacing(ctx: SnapSourceContext, radius: number): SnapCandidate[] {
    const MAX = 128, R = Math.max(1, radius);
    if (!ctx.movingBounds) return [];
    const src = ctx.sourcePoint;
    const moving = ctx.movingReferencePoint ? offsetBox(ctx.movingBounds, [src[0] - ctx.movingReferencePoint[0], src[1] - ctx.movingReferencePoint[1]]) : ctx.movingBounds;
    const better = (a: SnapCandidate, b: SnapCandidate) => cmp([a.normalizedScreenResidual, b.normalizedScreenResidual]) || compareSnapId(a.id, b.id);
    const result: SnapCandidate[] = [];
    const overlaps = (s1: number, e1: number, s2: number, e2: number) => s1 < e2 && s2 < e1;
    const aligned: SnapObjectBounds[][] = [[], []];
    for (const b of this.bounds) {
      if (!this.eligibleOwned(ctx, b)) continue;
      for (const ax of AXES) if (overlaps(ax.perpLow(b.bounds), ax.perpHigh(b.bounds), ax.perpLow(moving), ax.perpHigh(moving))) aligned[ax.index].push(b);
    }
    for (const ax of AXES) aligned[ax.index].sort((a, b) => cmp([ax.low(a.bounds), ax.low(b.bounds)]) || compareSnapId(a.id, b.id));
    const add = (ax: Axis, pairId: [string, string], branch: number, kind: SnapIdKind, resolvedSource: number, first: SnapObjectBounds, second: SnapObjectBounds) => {
      const residual = Math.abs(resolvedSource - ax.coord(src));
      if (residual > radius) return;
      const resolved = offsetBox(moving, ax.offset(resolvedSource - ax.coord(src)));
      // aId.kind = aKind: the pair's intersection id re-kinded
      const id = makeIntersectionSnapId(pairId[0], pairId[1], branch).replace(/^INTERSECTION\|/, `${kind}|`);
      const c = ax.candidate(id, resolvedSource, residual / R);
      c.relation = "BBOX_EQUAL_GAP";
      const perp = Math.max(ax.perpHigh(first.bounds), ax.perpHigh(second.bounds));
      const guide = (s: number, e: number) => c.guides.push({ start: ax.point(s, perp), end: ax.point(e, perp), style: "DIMENSION_BRACKET" } as SnapGuide);
      if (branch < 0) { guide(ax.high(resolved), ax.low(first.bounds)); guide(ax.high(first.bounds), ax.low(second.bounds)); }
      else if (branch > 0) { guide(ax.high(first.bounds), ax.low(second.bounds)); guide(ax.high(second.bounds), ax.low(resolved)); }
      else { guide(ax.high(first.bounds), ax.low(resolved)); guide(ax.high(resolved), ax.low(second.bounds)); }
      // the bounded heap keeps the 128 best by ( residual, id )
      result.push(c);
    };
    for (const ax of AXES) {
      const list = aligned[ax.index], sourceOffset = ax.coord(src) - ax.coord(centre(moving));
      for (let i = 1; i < list.length; ++i) {
        if ((list[i - 1].parent || null) !== (list[i].parent || null)) continue;
        const available = ax.low(list[i].bounds) - ax.high(list[i - 1].bounds);
        if (available < 0) continue;
        const ids: [string, string] = [list[i - 1].id, list[i].id];
        if (available >= ax.size(moving)) {
          const center = kiRound((ax.high(list[i - 1].bounds) + ax.low(list[i].bounds)) / 2);
          add(ax, ids, 0, ax.equalGapKind, center + sourceOffset, list[i - 1], list[i]);
        }
        if (i + 1 === list.length || ax.high(list[i].bounds) + available + ax.size(moving) <= ax.low(list[i + 1].bounds)) {
          const low = ax.high(list[i].bounds) + available;
          add(ax, ids, 1, ax.copyGapKind, ax.coord(src) + low - ax.low(moving), list[i - 1], list[i]);
        }
        if (i === 1 || ax.high(list[i - 2].bounds) + available + ax.size(moving) <= ax.low(list[i - 1].bounds)) {
          const high = ax.low(list[i - 1].bounds) - available;
          add(ax, ids, -1, ax.copyGapKind, ax.coord(src) + high - ax.high(moving), list[i - 1], list[i]);
        }
      }
    }
    return result.sort(better).slice(0, MAX);
  }
}

/** The INTERSECTION_VISITOR's points of two paths, sorted by ( x, y ) and unique */
function intersectAll(a: SnapGeom, b: SnapGeom): Pt[] {
  const pts = intersectGeomPts(a, b).slice().sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  return pts.filter((p, i) => i === 0 || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1]);
}
