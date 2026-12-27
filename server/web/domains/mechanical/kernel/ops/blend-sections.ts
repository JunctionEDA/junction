// blend-sections.ts — roundings the kernel's own fillet builder cannot make: a conic or curvature-continuous
// cross section, two different radii, a rounding over part of an edge, a rounding that does not run on along
// tangent edges, and the full round between two side faces.
//
// The kernel's builder (BRepFilletAPI_MakeFillet) makes circular sections over whole tangent chains only.  Here
// the rounding is made as a tool instead: at stations along the edge the cross section is worked out in the
// plane square to the edge (where the rounding leaves each face, the corner between, the curve from one to the
// other), each section is closed round the outside of the corner into a loop, the loops are joined into a
// solid, and that solid is cut from the part (an outside corner) or added to it (an inside corner).  Only the
// curved face of the tool stays on the part: `<id>:from(<the edge's name>)`, or `<id>:from(<the centre face's
// name>)` for a full round.
//
// Exact for straight edges between flat faces.  Round a curved edge and the tool passes through 17 exact
// sections per edge with a smooth surface between them.
import { add, cross, dot, length, normalize, scale, sub, type Vec3 } from "../../core/geometry";
import { ShapeIndex, type NamedResult } from "../occ";
import type { Body, EvalContext, NamedShape, Shape } from "../types";
import { facesOfEdge } from "./shapes";
import { chains, distanceTo, edgeEnds, normalNear } from "./surface";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

export type BlendSection = "circular" | "conic" | "curvature";

export interface BlendOptions {
  section: BlendSection;
  /** where the rounding leaves the faces: as a circular rounding of this radius would */
  radius: number;
  /** a second radius, for the other face of each edge (asymmetric) */
  radius2?: number | null;
  /** which face gets `radius2`: false the second by name, true the first */
  flip?: boolean;
  /** conic only: 0 … 1, how far the section is pulled towards the corner (0.5: a parabola) */
  rho?: number;
  /** partial: the stretch of each chain that is rounded, as fractions of its length */
  from?: number; to?: number;
}

const lerp = (a: Vec3, b: Vec3, f: number): Vec3 => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
const CURVED = 16;   // spans along a curved edge

/** A point projected onto a face's surface. */
function onSurface(ctx: EvalContext, face: Shape, p: Vec3): Vec3 {
  const oc = ctx.oc as Any, k = ctx.k;
  const surf = ctx.tmp(oc.BRep_Tool.Surface(oc.TopoDS.Face(face)));
  const pr = ctx.tmp(new oc.GeomAPI_ProjectPointOnSurf(ctx.tmp(k.pnt(p)), surf, oc.Extrema_ExtAlgo.Extrema_ExtAlgo_Grad));
  if (!pr.IsDone() || !pr.NbPoints()) return p;
  const q = pr.NearestPoint(); const out = k.xyz(q); q.delete();
  return out;
}

const isFlat = (ctx: EvalContext, face: Shape): boolean => !!ctx.k.faceFrame((ctx.oc as Any).TopoDS.Face(face));
const isLine = (ctx: EvalContext, edge: Shape): boolean => {
  const oc = ctx.oc as Any;
  return ctx.tmp(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge))).GetType() === oc.GeomAbs_CurveType.GeomAbs_Line;
};

/** An edge's parameter range with a table of length along it, to turn a fraction of its length into a parameter. */
export function measured(ctx: EvalContext, edge: Shape): { u0: number; u1: number; length: number; at(f: number): number; point(u: number): { p: Vec3; t: Vec3 } } {
  const oc = ctx.oc as Any, k = ctx.k;
  const ad = ctx.tmp(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge)));
  const u0 = ad.FirstParameter(), u1 = ad.LastParameter(), N = 64;
  const P = ctx.tmp(new oc.gp_Pnt(0, 0, 0)), V = ctx.tmp(new oc.gp_Vec(0, 0, 0));
  const point = (u: number) => { ad.D1(u, P, V); return { p: k.xyz(P), t: normalize(k.xyz(V)) }; };
  const cum = [0]; let last = point(u0).p;
  for (let i = 1; i <= N; i++) { const q = point(u0 + ((u1 - u0) * i) / N).p; cum.push(cum[i - 1] + length(sub(q, last))); last = q; }
  const total = cum[N];
  const at = (f: number) => {
    const s = Math.max(0, Math.min(1, f)) * total;
    let i = 1; while (i < N && cum[i] < s) i++;
    const span = cum[i] - cum[i - 1] || 1;
    return u0 + ((u1 - u0) * (i - 1 + (s - cum[i - 1]) / span)) / N;
  };
  return { u0, u1, length: total, at, point };
}

/** A closed loop of edges through the given edges, in order. */
function loop(ctx: EvalContext, edges: readonly Shape[]): Shape {
  const oc = ctx.oc as Any;
  const mw = ctx.tmp(new oc.BRepBuilderAPI_MakeWire());
  for (const e of edges) mw.Add(oc.TopoDS.Edge(e));
  if (!mw.IsDone()) throw ctx.fail("A cross section of the rounding could not be built. Try a smaller radius.");
  return ctx.own(mw.Wire());
}
const line = (ctx: EvalContext, a: Vec3, b: Vec3): Shape => {
  const oc = ctx.oc as Any, k = ctx.k;
  return ctx.own(ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(ctx.tmp(k.pnt(a)), ctx.tmp(k.pnt(b)))).Edge());
};
function bezier(ctx: EvalContext, poles: readonly Vec3[], weights?: readonly number[]): Shape {
  const oc = ctx.oc as Any, k = ctx.k;
  const arr = ctx.tmp(new oc.NCollection_Array1_gp_Pnt(1, poles.length));
  poles.forEach((p, i) => arr.SetValue(i + 1, ctx.tmp(k.pnt(p))));
  let curve: Any;
  if (weights) {
    const w = ctx.tmp(new oc.NCollection_Array1_double(1, weights.length));
    weights.forEach((x, i) => w.SetValue(i + 1, x));
    curve = new oc.Geom_BezierCurve(arr, w);
  } else curve = new oc.Geom_BezierCurve(arr);
  const mk = ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(curve));
  if (!mk.IsDone()) throw ctx.fail("A cross section of the rounding could not be built.");
  return ctx.own(mk.Edge());
}

/** A solid through section loops (each loop's first edge is the curve that stays); its faces from those curves. */
function throughSections(ctx: EvalContext, sections: readonly { wire: Shape; keep: Shape[] }[], smooth: boolean): { shape: Shape; kept: ShapeIndex<true> } {
  const oc = ctx.oc as Any, k = ctx.k;
  const ts = ctx.tmp(new oc.BRepOffsetAPI_ThruSections(true, !smooth, 1e-6));
  ts.CheckCompatibility(false);
  for (const s of sections) ts.AddWire(oc.TopoDS.Wire(s.wire));
  try { ts.Build(ctx.tmp(new oc.Message_ProgressRange())); } catch (x) { throw ctx.fail(`The rounding could not be built (${k.describe(x)}). Try a smaller radius.`); }
  if (!ts.IsDone()) throw ctx.fail("The rounding could not be built. Try a smaller radius.");
  let shape: Shape = ctx.own(ts.Shape());
  const kept = new ShapeIndex<true>(k);
  for (const s of sections) for (const e of s.keep) { try { for (const f of k.list(ts.Generated(e))) kept.add(f, true); } catch (x) { /* not a generating edge */ } }
  if (k.volume(shape) < 0) shape = ctx.own(shape.Reversed());
  return { shape, kept };
}

interface EdgeSetup { edge: NamedShape; A: NamedShape; B: NamedShape; sA: number; sB: number; convex: boolean }

/** The two faces of an edge, which way each lies from it, and whether the corner is an outside one. */
function setup(ctx: EvalContext, body: Body, edge: NamedShape, common: string | null, flip: boolean): EdgeSetup {
  const k = ctx.k;
  const around = facesOfEdge(k, body.topo.faces, edge.shape);
  if (around.length !== 2) throw ctx.fail("An edge to round does not lie between two faces.");
  // the face a whole chain runs along is the first; otherwise the first by name, so it holds over rebuilds
  around.sort((a, b) => (a.name === common ? -1 : b.name === common ? 1 : a.name < b.name ? -1 : 1));
  const [A, B] = flip ? [around[1], around[0]] : around;
  const m = measured(ctx, edge.shape);
  const { p, t } = m.point((m.u0 + m.u1) / 2);
  const step = Math.max(1e-4, Math.min(0.05, m.length * 0.01));
  const side = (f: NamedShape): number => {
    const n = normalNear(ctx, f.shape, p), d = normalize(cross(n, t));
    const plus = distanceTo(ctx, onSurface(ctx, f.shape, add(p, scale(d, step))), f.shape), minus = distanceTo(ctx, onSurface(ctx, f.shape, add(p, scale(d, -step))), f.shape);
    return plus <= minus ? 1 : -1;
  };
  const sA = side(A), sB = side(B);
  const nA = normalNear(ctx, A.shape, p), nB = normalNear(ctx, B.shape, p);
  const dA = scale(normalize(cross(nA, t)), sA), dB = scale(normalize(cross(nB, t)), sB);
  if (length(add(dA, dB)) < 0.05) throw ctx.fail("An edge to round is between faces that meet smoothly: there is nothing to round.");
  return { edge, A, B, sA, sB, convex: dot(dB, nA) < 0 };
}

/** Along a face from a point of its edge, square to the edge, by a distance: where it ends and which way it was going. */
export function walk(ctx: EvalContext, face: Shape, P: Vec3, t: Vec3, s: number, distance: number): { at: Vec3; going: Vec3 } {
  const flat = isFlat(ctx, face), steps = flat ? 1 : 8;
  let p = P;
  for (let i = 0; i < steps; i++) {
    const d = scale(normalize(cross(normalNear(ctx, face, p), t)), s);
    const q = flat ? add(p, scale(d, distance / steps)) : onSurface(ctx, face, add(p, scale(d, distance / steps)));
    p = sub(q, scale(t, dot(sub(q, P), t)));   // kept in the section's plane
  }
  return { at: p, going: scale(normalize(cross(normalNear(ctx, face, p), t)), s) };
}

/** One cross section of an edge rounding: the loop and the curve of it that stays on the part. */
function section(ctx: EvalContext, s: EdgeSetup, P: Vec3, t: Vec3, o: BlendOptions): { wire: Shape; keep: Shape[] } {
  const nA = normalNear(ctx, s.A.shape, P), nB = normalNear(ctx, s.B.shape, P);
  const dA = scale(normalize(cross(nA, t)), s.sA), dB = scale(normalize(cross(nB, t)), s.sB);
  const theta = Math.acos(Math.max(-1, Math.min(1, dot(dA, dB))));
  if (theta < 0.02 || theta > Math.PI - 0.02) throw ctx.fail("An edge to round is between faces that meet too flatly or too sharply here.");
  const tan = Math.tan(theta / 2);
  const rA = o.radius, rB = o.radius2 && o.radius2 > 0 ? o.radius2 : o.radius;
  const a = walk(ctx, s.A.shape, P, t, s.sA, rA / tan), b = walk(ctx, s.B.shape, P, t, s.sB, rB / tan);
  // the corner the curve is pulled towards: where the two faces' directions at its ends meet
  let Q = P;
  {
    const e1 = a.going, e2 = normalize(cross(t, e1)), w = sub(b.at, a.at);
    const bx = dot(b.going, e1), by = dot(b.going, e2);
    // a.at - x·a.going = b.at - y·b.going, in the plane (e1, e2)
    if (Math.abs(by) > 1e-9) { const y = dot(w, e2) / by, x = y * bx - dot(w, e1); if (x > 0 && y > 0) Q = sub(a.at, scale(a.going, x)); }
  }
  const uA = normalize(sub(a.at, Q)), uB = normalize(sub(b.at, Q));
  const beta = normalize(add(uA, uB)), half = Math.sqrt(Math.max(1e-9, (1 - dot(uA, uB)) / 2));
  const m = Math.max(1e-3, 0.05 * Math.max(length(sub(a.at, Q)), length(sub(b.at, Q))));
  const away = (u: Vec3): Vec3 => normalize(sub(scale(u, dot(beta, u)), beta));
  const X = sub(Q, scale(beta, m / half)), Ax = add(a.at, scale(away(uA), m)), Bx = add(b.at, scale(away(uB), m));
  let curve: Shape;
  if (o.section === "curvature") curve = bezier(ctx, [a.at, lerp(a.at, Q, 0.4), lerp(a.at, Q, 0.8), lerp(b.at, Q, 0.8), lerp(b.at, Q, 0.4), b.at]);
  else {
    const rho = o.section === "conic" ? Math.max(0.05, Math.min(0.95, Number(o.rho) || 0.5)) : half / (1 + half);
    curve = bezier(ctx, [a.at, Q, b.at], [1, rho / (1 - rho), 1]);
  }
  return { wire: loop(ctx, [curve, line(ctx, b.at, Bx), line(ctx, Bx, X), line(ctx, X, Ax), line(ctx, Ax, a.at)]), keep: [curve] };
}

/** Cut the tools from the part, or add them, one after another; the faces in `kept` take `name`. */
function applyTools(ctx: EvalContext, start: { shape: Shape; faces: readonly NamedShape[] }, tools: readonly { shape: Shape; kept: ShapeIndex<true>; name: string; add: boolean }[]): NamedResult {
  const k = ctx.k, id = ctx.feature.id;
  let current: { shape: Shape; faces: readonly NamedShape[] } = start, names: NamedResult | null = null;
  for (const t of tools) {
    const faces = k.namedFaces(t.shape, (f) => (t.kept.has(f) ? t.name : null), id);
    let r: NamedResult;
    try { r = k.boolean(t.add ? "fuse" : "cut", current, { shape: t.shape, faces }, id, ctx.own); } catch (x) { throw ctx.fail("The rounding could not be put on the part. Try a smaller radius."); }
    names = r;
    current = { shape: r.shape, faces: k.namedFaces(r.shape, r.names, id) };
  }
  if (!names) throw ctx.fail("There is nothing to round.");
  const solids = k.solids(names.shape);
  if (solids.length !== 1) throw ctx.fail("The rounding left a broken solid. Try a smaller radius.");
  return { shape: solids[0], names: names.names };
}

/** Round edges of one body section by section.  `edges` are rounded as picked: nothing is added to them. */
export function sectionBlend(ctx: EvalContext, body: Body, edges: readonly NamedShape[], o: BlendOptions): NamedResult {
  const k = ctx.k, id = ctx.feature.id;
  const from = Math.max(0, Math.min(1, o.from ?? 0)), to = Math.max(0, Math.min(1, o.to ?? 1));
  if (!(to - from > 1e-6)) throw ctx.fail("The rounded stretch has no length: its end must come after its start.");
  const index = new ShapeIndex<NamedShape>(k);
  for (const e of edges) index.add(e.shape, e);
  const tools: { shape: Shape; kept: ShapeIndex<true>; name: string; add: boolean }[] = [];
  for (const chain of chains(ctx, edges.map((e) => e.shape))) {
    const list = chain.edges.map((e) => index.get(e)!);
    // the face every edge of the chain lies on, if there is one
    const sets = list.map((e) => facesOfEdge(k, body.topo.faces, e.shape).map((f) => f.name));
    const common = sets.length > 1 ? sets[0].find((n) => sets.every((s) => s.includes(n))) ?? null : null;
    const lengths = list.map((e) => measured(ctx, e.shape));
    const total = lengths.reduce((s, m) => s + m.length, 0);
    let tip = chain.start, done = 0;
    list.forEach((edge, i) => {
      const m = lengths[i], ends = edgeEnds(ctx, edge.shape);
      const forward = length(sub(ends[0], tip)) <= length(sub(ends[1], tip));
      tip = forward ? ends[1] : ends[0];
      // the stretch of this edge inside [from, to] of the chain, as fractions of the edge the way it runs
      const lo = (from * total - done) / m.length, hi = (to * total - done) / m.length;
      done += m.length;
      let f0 = Math.max(0, lo), f1 = Math.min(1, hi);
      if (!(f1 - f0 > 1e-9)) return;
      if (!forward) [f0, f1] = [1 - f1, 1 - f0];
      const s = setup(ctx, body, edge, common, !!o.flip);
      const exact = isLine(ctx, edge.shape) && isFlat(ctx, s.A.shape) && isFlat(ctx, s.B.shape);
      const closed = length(sub(ends[0], ends[1])) < 1e-7 && f0 < 1e-9 && f1 > 1 - 1e-9;
      // a closed edge is rounded in two halves: a solid through sections cannot end where it started
      for (const [g0, g1] of closed ? [[0, 0.5], [0.5, 1]] : [[f0, f1]]) {
        const n = exact ? 1 : CURVED;
        const sections = [];
        for (let j = 0; j <= n; j++) { const { p, t } = m.point(m.at(g0 + ((g1 - g0) * j) / n)); sections.push(section(ctx, s, p, t, o)); }
        const tool = throughSections(ctx, sections, !exact);
        tools.push({ ...tool, name: `${id}:from(${edge.name})`, add: !s.convex });
      }
    });
  }
  return applyTools(ctx, { shape: body.shape, faces: body.topo.faces }, tools);
}

/**
 * The edges that run on smoothly from the picked ones (the chains the kernel's own builder would round), on
 * one body: what "tangent propagation" adds.
 */
export function tangentChain(ctx: EvalContext, body: Body, picked: readonly NamedShape[]): NamedShape[] {
  const oc = ctx.oc as Any, k = ctx.k;
  const ends = body.topo.edges.map((e) => {
    const ad = ctx.tmp(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(e.shape)));
    return [ad.FirstParameter(), ad.LastParameter()].map((u, which) => {
      const p = ctx.tmp(new oc.gp_Pnt(0, 0, 0)), v = ctx.tmp(new oc.gp_Vec(0, 0, 0));
      ad.D1(u, p, v);
      return { p: k.xyz(p), away: scale(normalize(k.xyz(v)), which ? -1 : 1) };
    });
  });
  const out = new Set<number>();
  const todo: number[] = [];
  for (const e of picked) { const i = body.topo.edges.findIndex((x) => x.name === e.name); if (i >= 0) todo.push(i); }
  while (todo.length) {
    const i = todo.pop()!;
    if (out.has(i)) continue;
    out.add(i);
    for (const a of ends[i]) ends.forEach((other, j) => {
      if (j === i || out.has(j)) return;
      for (const b of other) if (length(sub(a.p, b.p)) < 1e-6 && dot(a.away, b.away) < -Math.cos(0.02)) todo.push(j);
    });
  }
  return Array.from(out).sort((a, b) => a - b).map((i) => body.topo.edges[i]);
}

// ---------------------------------------------------------------------------------------------- full round

/** Solve a 3 × 3 linear system (Cramer); null when it has no single answer. */
function solve3(m: number[][], r: number[]): number[] | null {
  const det = (a: number[][]) => a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
  const d = det(m);
  if (Math.abs(d) < 1e-12) return null;
  return [0, 1, 2].map((c) => det(m.map((row, i) => row.map((v, j) => (j === c ? r[i] : v)))) / d);
}

/**
 * Full round: each centre face is replaced by a rounding that touches it and the side faces either side of it
 * (a rib's flat top becomes a half cylinder).  The radius follows from the faces.
 */
export function fullRound(ctx: EvalContext, body: Body, side1: readonly NamedShape[], centre: readonly NamedShape[], side2: readonly NamedShape[]): NamedResult {
  const oc = ctx.oc as Any, k = ctx.k, id = ctx.feature.id;
  const tools: { shape: Shape; kept: ShapeIndex<true>; name: string; add: boolean }[] = [];
  const shared = (c: NamedShape, sides: readonly NamedShape[]): { edge: Shape; face: NamedShape }[] => {
    const out: { edge: Shape; face: NamedShape }[] = [];
    for (const e of k.sub(c.shape, "edge")) for (const f of sides) if (k.sub(f.shape, "edge").some((x) => x.IsSame(e))) out.push({ edge: e, face: f });
    return out;
  };
  for (const c of centre) {
    const first = shared(c, side1), second = shared(c, side2);
    if (!first.length || !second.length) throw ctx.fail("A centre face must touch a face of each side. Pick the two faces either side of it.");
    // the far side as points with the face they are on, to find where each section crosses it
    const far: { p: Vec3; face: NamedShape }[] = [];
    for (const s of second) { const m = measured(ctx, s.edge); for (let i = 0; i <= 96; i++) far.push({ p: m.point(m.u0 + ((m.u1 - m.u0) * i) / 96).p, face: s.face }); }
    for (const s of first) {
      const m = measured(ctx, s.edge);
      const exact = isLine(ctx, s.edge) && isFlat(ctx, s.face.shape) && isFlat(ctx, c.shape) && second.every((x) => isFlat(ctx, x.face.shape));
      const n = exact ? 1 : CURVED;
      const sections: { wire: Shape; keep: Shape[] }[] = [];
      for (let j = 0; j <= n; j++) {
        const { p: E, t } = m.point(m.u0 + ((m.u1 - m.u0) * j) / n);
        // where this section's plane crosses the far side: the far point nearest the plane, then nearest E
        let best: { p: Vec3; face: NamedShape } | null = null, score = Infinity;
        for (const f of far) { const off = Math.abs(dot(sub(f.p, E), t)), sc = off * 1e3 + length(sub(f.p, E)); if (sc < score) { score = sc; best = f; } }
        if (!best) throw ctx.fail("The far side of the full round could not be found.");
        const F = sub(best.p, scale(t, dot(sub(best.p, E), t)));
        const flatten = (v: Vec3): Vec3 => normalize(sub(v, scale(t, dot(v, t))));
        const mA = flatten(normalNear(ctx, s.face.shape, E)), mC = flatten(normalNear(ctx, c.shape, E)), mB = flatten(normalNear(ctx, best.face.shape, best.p));
        // the circle inside all three: its centre is one radius behind each face
        const e1 = mC, e2 = normalize(cross(t, e1));
        const row = (mN: Vec3, through: Vec3) => ({ m: [dot(mN, e1), dot(mN, e2), 1], r: dot(mN, sub(through, E)) });
        const rows = [row(mA, E), row(mC, E), row(mB, F)];
        const sol = solve3(rows.map((x) => x.m), rows.map((x) => x.r));
        if (!sol || !(sol[2] > 1e-6)) throw ctx.fail("No rounding touches these three faces here. The side faces must face away from each other across the centre face.");
        const r = sol[2], centreAt = add(E, add(scale(e1, sol[0]), scale(e2, sol[1])));
        const P0 = add(centreAt, scale(mA, r)), T = add(centreAt, scale(mC, r)), P2 = add(centreAt, scale(mB, r));
        const arc = ctx.tmp(new oc.GC_MakeArcOfCircle(ctx.tmp(k.pnt(P0)), ctx.tmp(k.pnt(T)), ctx.tmp(k.pnt(P2))));
        const curve: Shape = ctx.own(ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(arc.Value())).Edge());
        // closed over the top of the centre face, outside the part
        const mgn = Math.max(1e-3, 0.05 * r);
        const rise = (q: Vec3) => dot(sub(T, q), mC) + mgn;
        const Ax = add(P0, scale(mA, mgn)), Bx = add(P2, scale(mB, mgn));
        const At = add(Ax, scale(mC, rise(Ax))), Bt = add(Bx, scale(mC, rise(Bx)));
        sections.push({ wire: loop(ctx, [curve, line(ctx, P2, Bx), line(ctx, Bx, Bt), line(ctx, Bt, At), line(ctx, At, Ax), line(ctx, Ax, P0)]), keep: [curve] });
      }
      const closed = length(sub(m.point(m.u0).p, m.point(m.u1).p)) < 1e-7;
      const parts = closed ? [sections.slice(0, n / 2 + 1), sections.slice(n / 2)] : [sections];
      for (const part of parts) tools.push({ ...throughSections(ctx, part, !exact), name: `${id}:from(${c.name})`, add: false });
    }
  }
  return applyTools(ctx, { shape: body.shape, faces: body.topo.faces }, tools);
}
