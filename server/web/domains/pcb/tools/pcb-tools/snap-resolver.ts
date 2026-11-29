// snap-resolver — SNAP_RESOLVER (libs/snap/snap_resolver.cpp): the grid helper's snap candidates, ranked and accepted
// one by one while the point keeps degrees of freedom, each trial either solved here (the relations' linear equations
// and circle manifolds) or put to a feasibility callback (a constraint session's ResolveCandidates).  Coordinates are
// board internal units (nm), as KiCad's are; the ids are strings where KiCad hashes SNAP_STABLE_IDs.
import type { Pt } from "./types";

/** SNAP_SCREEN_RADIUS, SNAP_DEFAULT_RANKING_HYSTERESIS */
export const SNAP_SCREEN_RADIUS = 25.0;
export const SNAP_DEFAULT_RANKING_HYSTERESIS = 5.0 / SNAP_SCREEN_RADIUS;
const LINE_TOLERANCE_IU = 2.0, RANK_EPSILON = 1e-12;

/** SNAP_PRIORITY_TIER, in rank order */
export const TIER = { AUTHORED_INTRINSIC: 0, ANGLE: 1, OBJECT: 2, GRID: 3, CURSOR: 4 } as const;
export type SnapTier = typeof TIER[keyof typeof TIER];
export type SnapSubtype = "INTRINSIC_ANCHOR" | "CONSTRUCTED_POINT" | "INTERSECTION" | "TANGENT_NORMAL" | "BBOX_LAYOUT" | "FINITE_MANIFOLD" | "ACTIVE_EXTENSION" | "ANGLE_BRANCH" | "GRID_AXIS" | "CURSOR";
export type SnapRelation = "COINCIDENCE" | "X_COORDINATE" | "Y_COORDINATE" | "POINT_ON_LINE" | "POINT_ON_RAY" | "POINT_ON_SEGMENT" | "POINT_ON_CIRCLE" | "POINT_ON_ARC"
  | "ANGLE" | "TANGENT" | "NORMAL" | "BBOX_ALIGNMENT" | "BBOX_EQUAL_GAP" | "GRID_X" | "GRID_Y";
export type SnapStatus = "SUCCESS" | "BASE_CONFLICT" | "INCOMPATIBLE" | "NONCONVERGENT" | "INVALID_GEOMETRY" | "BUDGET_EXHAUSTED";
/** INTERSECTABLE_GEOM, as far as the web's candidates carry one: a circle (an arc is its circle with `arc` set) */
export interface SnapManifold { center: Pt; radius: number }

/** SNAP_CANDIDATE */
export interface SnapCandidate {
  id: string; priority: SnapTier; subtype: SnapSubtype; relation: SnapRelation;
  origin: Pt; direction: Pt; normalizedScreenResidual: number; referenceAffinity: number; consumedDof: number;
  finite: boolean; domainStart: number; domainEnd: number; manifold: SnapManifold | null;
}
/** SNAP_SOURCE_CONTEXT, the part the resolver and the sessions read */
export interface SnapSourceContext { sourcePoint: Pt }
/** SNAP_RESULT */
export interface SnapResult { status: SnapStatus; accepted: string[]; position: Pt; remainingDof: number; quantizedResiduals: number[] }
export type SnapFeasibilityCallback = (ctx: SnapSourceContext, candidates: SnapCandidate[]) => SnapResult;

const base = (id: string, priority: SnapTier, subtype: SnapSubtype, residual: number): SnapCandidate =>
  ({ id, priority, subtype, relation: "COINCIDENCE", origin: [0, 0], direction: [0, 0], normalizedScreenResidual: residual, referenceAffinity: 0, consumedDof: 0, finite: false, domainStart: 0, domainEnd: 0, manifold: null });
/** SNAP_CANDIDATE::Point */
export function pointCandidate(id: string, priority: SnapTier, subtype: SnapSubtype, p: Pt, residual: number): SnapCandidate {
  return Object.assign(base(id, priority, subtype, residual), { relation: "COINCIDENCE" as SnapRelation, origin: [p[0], p[1]] as Pt, consumedDof: 2 });
}
/** SNAP_CANDIDATE::Line */
export function lineCandidate(id: string, priority: SnapTier, subtype: SnapSubtype, origin: Pt, direction: Pt, residual: number): SnapCandidate {
  return Object.assign(base(id, priority, subtype, residual), { relation: (priority === TIER.ANGLE ? "ANGLE" : "POINT_ON_LINE") as SnapRelation, origin: [origin[0], origin[1]] as Pt, direction: [direction[0], direction[1]] as Pt, consumedDof: 1 });
}
/** SNAP_CANDIDATE::AxisX */
export function axisXCandidate(id: string, priority: SnapTier, subtype: SnapSubtype, x: number, residual: number): SnapCandidate {
  return Object.assign(base(id, priority, subtype, residual), { relation: (priority === TIER.GRID ? "GRID_X" : "X_COORDINATE") as SnapRelation, origin: [x, 0] as Pt, direction: [1, 0] as Pt, consumedDof: 1 });
}
/** SNAP_CANDIDATE::AxisY */
export function axisYCandidate(id: string, priority: SnapTier, subtype: SnapSubtype, y: number, residual: number): SnapCandidate {
  return Object.assign(base(id, priority, subtype, residual), { relation: (priority === TIER.GRID ? "GRID_Y" : "Y_COORDINATE") as SnapRelation, origin: [0, y] as Pt, direction: [0, 1] as Pt, consumedDof: 1 });
}
/** A point-on-circle candidate (CollectObjectGeometry's manifold point) */
export function circleCandidate(id: string, priority: SnapTier, subtype: SnapSubtype, m: SnapManifold, residual: number): SnapCandidate {
  return Object.assign(base(id, priority, subtype, residual), { relation: "POINT_ON_CIRCLE" as SnapRelation, origin: [m.center[0], m.center[1]] as Pt, manifold: m, consumedDof: 1 });
}

const SUBTYPE_RANK: Record<SnapSubtype, number> = { INTRINSIC_ANCHOR: 0, CONSTRUCTED_POINT: 1, INTERSECTION: 1, TANGENT_NORMAL: 2, BBOX_LAYOUT: 3, FINITE_MANIFOLD: 4, ACTIVE_EXTENSION: 5, ANGLE_BRANCH: 0, GRID_AXIS: 0, CURSOR: 0 };
const kiRound = (v: number): number => (v < 0 ? -Math.round(-v) : Math.round(v)) || 0;   // KiROUND rounds halves away from zero (and to an int: no -0)
const layoutAxis = (c: SnapCandidate): boolean | null => (c.subtype !== "BBOX_LAYOUT" ? null : Math.abs(c.direction[0]) >= Math.abs(c.direction[1]));

interface Equation { a: number; b: number; c: number; exact: boolean }
function equations(cands: SnapCandidate[]): Equation[] {
  const out: Equation[] = [];
  for (const c of cands) {
    switch (c.relation) {
      case "COINCIDENCE": case "TANGENT": case "NORMAL": out.push({ a: 1, b: 0, c: c.origin[0], exact: true }, { a: 0, b: 1, c: c.origin[1], exact: true }); break;
      case "X_COORDINATE": case "GRID_X": out.push({ a: 1, b: 0, c: c.origin[0], exact: true }); break;
      case "Y_COORDINATE": case "GRID_Y": out.push({ a: 0, b: 1, c: c.origin[1], exact: true }); break;
      case "BBOX_ALIGNMENT": case "BBOX_EQUAL_GAP":
        if (c.direction[0] !== 0) out.push({ a: 1, b: 0, c: c.origin[0], exact: true }); else if (c.direction[1] !== 0) out.push({ a: 0, b: 1, c: c.origin[1], exact: true });
        break;
      case "POINT_ON_LINE": case "POINT_ON_RAY": case "POINT_ON_SEGMENT": case "ANGLE": {
        const a = -c.direction[1], b = c.direction[0]; out.push({ a, b, c: a * c.origin[0] + b * c.origin[1], exact: false }); break;
      }
      default: break;
    }
  }
  return out;
}
/** nearestOnManifold for a circle */
function nearestOnCircle(m: SnapManifold, p: Pt): Pt {
  const dx = p[0] - m.center[0], dy = p[1] - m.center[1], l = Math.hypot(dx, dy);
  if (l <= 0) return [kiRound(m.center[0] + m.radius), kiRound(m.center[1])];
  return [kiRound(m.center[0] + dx * m.radius / l), kiRound(m.center[1] + dy * m.radius / l)];
}
/** manifoldIntersections: a line (from an equation) and a circle, or two circles, nearest the source first */
function lineCircle(e: Equation, m: SnapManifold): Pt[] {
  // equationLine: an integer origin and a 1e6-long direction along the line
  const o: Pt = Math.abs(e.a) > Math.abs(e.b) ? [e.c / e.a, 0] : [0, e.c / e.b];
  let d: Pt = [e.b, -e.a]; const len = Math.hypot(d[0], d[1]); d = [d[0] * 1e6 / len, d[1] * 1e6 / len];
  const A: Pt = [kiRound(o[0]), kiRound(o[1])], B: Pt = [kiRound(o[0] + d[0]), kiRound(o[1] + d[1])];
  const dir: Pt = [B[0] - A[0], B[1] - A[1]], div = dir[0] * dir[0] + dir[1] * dir[1];
  const t = ((m.center[0] - A[0]) * dir[0] + (m.center[1] - A[1]) * dir[1]) / div;
  const pr: Pt = [A[0] + dir[0] * t, A[1] + dir[1] * t];
  const perp2 = (pr[0] - m.center[0]) ** 2 + (pr[1] - m.center[1]) ** 2, r2 = m.radius * m.radius;
  if (perp2 > r2) return [];
  const off = Math.sqrt(Math.max(0, r2 - perp2) / div);
  return [[kiRound(pr[0] + dir[0] * off), kiRound(pr[1] + dir[1] * off)], [kiRound(pr[0] - dir[0] * off), kiRound(pr[1] - dir[1] * off)]];
}
function circleCircle(a: SnapManifold, b: SnapManifold): Pt[] {
  const dx = b.center[0] - a.center[0], dy = b.center[1] - a.center[1], d = Math.hypot(dx, dy);
  if (d <= 0 || d > a.radius + b.radius || d < Math.abs(a.radius - b.radius)) return [];
  const l = (a.radius * a.radius - b.radius * b.radius + d * d) / (2 * d), h = Math.sqrt(Math.max(0, a.radius * a.radius - l * l));
  const mx = a.center[0] + dx * l / d, my = a.center[1] + dy * l / d;
  return [[kiRound(mx + h * dy / d), kiRound(my - h * dx / d)], [kiRound(mx - h * dy / d), kiRound(my + h * dx / d)]];
}
const sortFrom = (pts: Pt[], src: Pt): Pt[] => {
  const d2 = (p: Pt) => (p[0] - src[0]) ** 2 + (p[1] - src[1]) ** 2;
  const s = pts.slice().sort((p, q) => d2(p) - d2(q) || p[0] - q[0] || p[1] - q[1]);
  return s.filter((p, i) => i === 0 || p[0] !== s[i - 1][0] || p[1] !== s[i - 1][1]);
};

/** solve: the point every accepted candidate allows, nearest the source; false when they do not meet in whole IU. */
export function solveCandidates(ctx: SnapSourceContext, cands: SnapCandidate[]): { ok: boolean; position: Pt; remainingDof: number; residuals: number[] } {
  const constraints = equations(cands), nonlinear = cands.filter((c) => c.manifold).map((c) => c.manifold!);
  let first: Equation | null = null, second: Equation | null = null;
  const fail = { ok: false, position: ctx.sourcePoint, remainingDof: 2, residuals: [] as number[] };
  for (const e of constraints) {
    if (Math.hypot(e.a, e.b) <= RANK_EPSILON) return fail;
    if (!first) { first = e; continue; }
    if (Math.abs(first.a * e.b - e.a * first.b) > RANK_EPSILON) { second = e; break; }
  }
  let x = ctx.sourcePoint[0], y = ctx.sourcePoint[1], dof = 2;
  if (first && second) {
    const det = first.a * second.b - second.a * first.b;
    x = (first.c * second.b - second.c * first.b) / det; y = (first.a * second.c - second.a * first.c) / det; dof = 0;
  } else if (first) {
    const div = first.a * first.a + first.b * first.b, delta = (first.c - first.a * x - first.b * y) / div;
    x += delta * first.a; y += delta * first.b; dof = 1;
  }
  if (!second && nonlinear.length) {
    let pts: Pt[];
    if (first) pts = sortFrom(lineCircle(first, nonlinear[0]), ctx.sourcePoint);
    else if (nonlinear.length >= 2) pts = sortFrom(circleCircle(nonlinear[0], nonlinear[1]), ctx.sourcePoint);
    else pts = [nearestOnCircle(nonlinear[0], ctx.sourcePoint)];
    if (!pts.length) return fail;
    x = pts[0][0]; y = pts[0][1]; dof = first || nonlinear.length >= 2 ? 0 : 1;
  }
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 2147483647 || Math.abs(y) > 2147483647) return fail;
  const pos: Pt = [kiRound(x), kiRound(y)], residuals: number[] = [];
  for (const e of constraints) {
    const r = Math.abs(e.a * pos[0] + e.b * pos[1] - e.c) / Math.hypot(e.a, e.b); residuals.push(r);
    if (e.exact ? r !== 0 : r > LINE_TOLERANCE_IU) return { ...fail, residuals };
  }
  for (const c of cands) {
    if (c.manifold && Math.abs(Math.hypot(pos[0] - c.manifold.center[0], pos[1] - c.manifold.center[1]) - c.manifold.radius) > LINE_TOLERANCE_IU) return { ...fail, residuals };
    if (!c.finite) continue;
    const div = c.direction[0] ** 2 + c.direction[1] ** 2; if (div <= RANK_EPSILON) return { ...fail, residuals };
    const t = ((pos[0] - c.origin[0]) * c.direction[0] + (pos[1] - c.origin[1]) * c.direction[1]) / div;
    if (t < c.domainStart || t > c.domainEnd) return { ...fail, residuals };
  }
  return { ok: true, position: pos, remainingDof: dof, residuals };
}

export interface ResolveOptions {
  retained?: string | null; sticky?: string[]; rankingHysteresis?: number; feasibility?: SnapFeasibilityCallback | null;
  /** m_clock / m_deadline (8 ms): past it only one late grid candidate per axis is still tried */
  clock?: () => number; deadlineMs?: number;
}
/** SNAP_RESOLVER::Resolve */
export function resolveSnap(candidates: SnapCandidate[], ctx: SnapSourceContext, opt: ResolveOptions = {}): SnapResult {
  const sticky = new Set(opt.sticky || []), hyst = opt.rankingHysteresis ?? SNAP_DEFAULT_RANKING_HYSTERESIS;
  const ranked = candidates.map((c) => { const h = sticky.has(c.id); return { c, rank: SUBTYPE_RANK[c.subtype], h, eff: Math.max(0, c.normalizedScreenResidual - (h ? hyst : 0)) }; });
  ranked.sort((A, B) => {
    const a = A.c, b = B.c;
    return a.priority - b.priority || A.rank - B.rank || (-a.consumedDof) - (-b.consumedDof) || a.referenceAffinity - b.referenceAffinity
      || A.eff - B.eff || (A.h === B.h ? 0 : A.h ? -1 : 1) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  let result: SnapResult = { status: "SUCCESS", accepted: [], position: [ctx.sourcePoint[0], ctx.sourcePoint[1]], remainingDof: 2, quantizedResiduals: [] };
  const accepted: SnapCandidate[] = [], processed = ranked.map(() => false);
  const clock = opt.clock || (() => (typeof performance !== "undefined" ? performance.now() : Date.now())), start = clock(), deadline = opt.deadlineMs ?? 8;
  let budgetExhausted = false;
  if (opt.feasibility) {
    result = opt.feasibility(ctx, []);
    if (result.status !== "SUCCESS") return result;
  }
  const trial = (c: SnapCandidate): SnapResult | null => {
    accepted.push(c);
    let r: SnapResult | null;
    if (opt.feasibility) { const t = opt.feasibility(ctx, accepted.slice()); r = t.status === "SUCCESS" ? t : null; }
    else { const s = solveCandidates(ctx, accepted); r = s.ok ? { status: "SUCCESS", accepted: [], position: s.position, remainingDof: s.remainingDof, quantizedResiduals: s.residuals } : null; }
    accepted.pop();
    return r;
  };
  const acceptAt = (i: number): void => { const r = trial(ranked[i].c); if (r) { accepted.push(ranked[i].c); result = r; } processed[i] = true; };
  for (let i = 0; i < ranked.length && result.remainingDof > 0; ++i) if (ranked[i].c.priority === TIER.AUTHORED_INTRINSIC) acceptAt(i);
  let angleAt = -1, angleResult: SnapResult | null = null;
  for (let i = 0; i < ranked.length && result.remainingDof > 0; ++i) {
    if (ranked[i].c.priority !== TIER.ANGLE) continue;
    const r = trial(ranked[i].c); if (r && angleAt < 0) { angleAt = i; angleResult = r; }
    processed[i] = true;
  }
  if (angleAt >= 0) { accepted.push(ranked[angleAt].c); result = angleResult!; }
  for (let i = 0; i < ranked.length && result.remainingDof > 0; ++i) if (!processed[i] && ranked[i].c.subtype === "INTRINSIC_ANCHOR") { acceptAt(i); break; }
  if (opt.retained) for (let i = 0; i < ranked.length && result.remainingDof > 0; ++i) if (!processed[i] && ranked[i].c.id === opt.retained) { acceptAt(i); break; }
  let lateX = false, lateY = false;
  for (let i = 0; i < ranked.length; ++i) {
    const c = ranked[i].c;
    if (processed[i]) continue;
    if (result.remainingDof === 0) break;
    if (clock() - start >= deadline) {
      // every caller relies on grid snap, so one grid candidate per axis still runs late
      const late = c.relation === "GRID_X" ? "x" : c.relation === "GRID_Y" ? "y" : null;
      if (!late || (late === "x" ? lateX : lateY)) { budgetExhausted = true; continue; }
      if (late === "x") lateX = true; else lateY = true;
    }
    const axis = layoutAxis(c);
    if (axis !== null && accepted.some((a) => layoutAxis(a) === axis)) { processed[i] = true; continue; }
    acceptAt(i);
  }
  result = { ...result, accepted: accepted.map((c) => c.id) };
  if (budgetExhausted) result.status = "BUDGET_EXHAUSTED";
  return result;
}
