// sweep-sections.ts — what Sweep adds to a plain sweep (kernel/ops/sweep-pipe.ts): how the profile is held as
// it travels (following the path, keeping its orientation, with one direction locked, or turned towards a guide
// curve), a twist and a change of size along the path, and a thin wall.
//
// Orientation alone is the kernel's own (MakePipeShell's modes).  Twist and scale are not: the profile is
// placed at stations along the path (moved, turned and scaled there) and one solid is put through the copies.
// A straight path with no twist takes two stations and is exact; anything else takes 16 per curve of the path.
import { cross, dot, length, normalize, scale, sub, type Vec3 } from "../../core/geometry";
import { ShapeIndex, type NamedResult } from "../occ";
import type { EvalContext, NamedShape, Shape, SketchRegion } from "../types";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

export type SweepOrientation = "normal" | "keep" | "lock" | "guide";
export interface SweepControl {
  orientation: SweepOrientation;
  /** "lock": the direction that stays put */
  lock?: Vec3 | null;
  /** "guide": the curve the profile stays turned towards */
  guide?: Shape | null;
  /** degrees the profile has turned about the path by its end */
  twist: number;
  /** the profile's size at the end of the path, relative to its start */
  scale: number;
}

export const plainControl = (c: SweepControl): boolean => c.orientation === "normal" && !c.twist && Math.abs(c.scale - 1) < 1e-12;
export const needsSections = (c: SweepControl): boolean => !!c.twist || Math.abs(c.scale - 1) > 1e-12;

/** Set a pipe shell's mode from the orientation asked for (`origin`, `normal`: the profile's plane). */
export function applyMode(ctx: EvalContext, ps: Any, c: SweepControl, origin: Vec3, normal: Vec3): void {
  const oc = ctx.oc as Any, k = ctx.k;
  if (c.orientation === "keep") ps.SetMode(ctx.tmp(new oc.gp_Ax2(ctx.tmp(k.pnt(origin)), ctx.tmp(k.dir(normal)))));
  else if (c.orientation === "lock") {
    if (!c.lock) throw ctx.fail("Pick the direction to lock: a straight edge, an axis or a flat face.");
    ps.SetMode(ctx.tmp(k.dir(normalize(c.lock))));
  } else if (c.orientation === "guide") {
    if (!c.guide) throw ctx.fail("Pick the guide curve.");
    ps.SetMode(oc.TopoDS.Wire(c.guide), false, oc.BRepFill_TypeOfContact.BRepFill_NoContact);
  } else ps.SetMode(false);
}

/** Stations along a path: the point and the direction of travel at each, and how far along (0 … 1). */
function stations(ctx: EvalContext, spine: Shape, perEdge: (straight: boolean) => number): { p: Vec3; t: Vec3; s: number }[] {
  const oc = ctx.oc as Any, k = ctx.k;
  const out: { p: Vec3; t: Vec3; d: number }[] = [];
  const ad = ctx.tmp(new oc.BRepAdaptor_CompCurve(oc.TopoDS.Wire(spine), false));
  // the composite curve's parameter runs edge by edge; each edge gets its own spans
  const edges = k.sub(spine, "edge");
  const P = ctx.tmp(new oc.gp_Pnt(0, 0, 0)), V = ctx.tmp(new oc.gp_Vec(0, 0, 0));
  const u0 = ad.FirstParameter(), u1 = ad.LastParameter();
  // edge boundaries in the composite parameter: found by length, as the wire's order is the adaptor's
  const lens = edges.map((e) => { const a = ctx.tmp(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(e))); return { span: a.LastParameter() - a.FirstParameter(), straight: a.GetType() === oc.GeomAbs_CurveType.GeomAbs_Line }; });
  const total = lens.reduce((s, l) => s + l.span, 0) || 1;
  let u = u0, dist = 0, last: Vec3 | null = null;
  const push = (x: number) => { ad.D1(x, P, V); const p = k.xyz(P); if (last) dist += length(sub(p, last)); last = p; out.push({ p, t: normalize(k.xyz(V)), d: dist }); };
  push(u0);
  for (const l of lens) {
    const n = perEdge(l.straight), du = ((u1 - u0) * l.span) / total;
    for (let i = 1; i <= n; i++) push(u + (du * i) / n);
    u += du;
  }
  return out.map((x) => ({ p: x.p, t: x.t, s: dist > 0 ? x.d / dist : 0 }));
}

/** Rotation-minimising frames along stations: at each, the rotation (3 × 3, rows) from the first station's frame. */
function frames(st: readonly { p: Vec3; t: Vec3 }[], keep: boolean): Vec3[][] {
  const I: Vec3[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  if (keep) return st.map(() => I);
  const t0 = st[0].t;
  let r: Vec3 = normalize(cross(Math.abs(t0[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0], t0));
  const basis = (t: Vec3, x: Vec3): Vec3[] => [x, cross(t, x), t];   // columns e1, e2, e3 as rows of the list
  const B0 = basis(t0, r);
  const out: Vec3[][] = [];
  for (let i = 0; i < st.length; i++) {
    if (i > 0) {
      // double reflection (Wang et al. 2008)
      const v1 = sub(st[i].p, st[i - 1].p), c1 = dot(v1, v1);
      if (c1 > 1e-18) {
        const rL = sub(r, scale(v1, (2 / c1) * dot(v1, r))), tL = sub(st[i - 1].t, scale(v1, (2 / c1) * dot(v1, st[i - 1].t)));
        const v2 = sub(st[i].t, tL), c2 = dot(v2, v2);
        r = c2 > 1e-18 ? sub(rL, scale(v2, (2 / c2) * dot(v2, rL))) : rL;
      }
      r = normalize(sub(r, scale(st[i].t, dot(r, st[i].t))));
    }
    const B = basis(st[i].t, r);
    // R = B · B0ᵀ : takes the first frame's axes to this one's
    const R: Vec3[] = [0, 1, 2].map((row) => [0, 1, 2].map((col) => B[0][row] * B0[0][col] + B[1][row] * B0[1][col] + B[2][row] * B0[2][col]) as Vec3);
    out.push(R);
  }
  return out;
}

/** One closed region swept with a twist and / or a scale: copies of it along the path, and a solid through them. */
export function sweepSections(ctx: EvalContext, spine: Shape, r: SketchRegion, c: SweepControl): NamedResult {
  const oc = ctx.oc as Any, k = ctx.k, id = ctx.feature.id;
  if (c.orientation === "lock" || c.orientation === "guide") throw ctx.fail("A twist or a scale goes with a profile that follows the path or keeps its orientation, not with a locked direction or a guide.");
  if (!(c.scale > 0)) throw ctx.fail("The scale at the end must be more than zero.");
  const twisting = !!c.twist;
  let st = stations(ctx, spine, (straight) => (straight && !twisting ? 1 : 16));
  // the sweep starts at the end of the path the profile stands at
  const at = k.centre(r.face, "face");
  if (length(sub(st[st.length - 1].p, at)) < length(sub(st[0].p, at)) - 1e-9) st = st.slice().reverse().map((x) => ({ p: x.p, t: scale(x.t, -1), s: 1 - x.s }));
  if (st.length > 400) throw ctx.fail("The path has too many curves to sweep with a twist or a scale.");
  const R = frames(st, c.orientation === "keep");
  const p0 = st[0].p, t0 = st[0].t;
  const place = (wire: Shape, i: number): Shape => {
    if (i === 0) return wire;
    const s = st[i].s, a = (c.twist * Math.PI * s) / 180, f = 1 + (c.scale - 1) * s;
    const tw = ctx.tmp(new oc.gp_Trsf());
    if (a) tw.SetRotation(ctx.tmp(new oc.gp_Ax1(ctx.tmp(k.pnt(p0)), ctx.tmp(k.dir(t0)))), a);
    const sc = ctx.tmp(new oc.gp_Trsf());
    if (Math.abs(f - 1) > 1e-12) sc.SetScale(ctx.tmp(k.pnt(p0)), f);
    // x → p_i + R (x − p0)
    const M = R[i], q = st[i].p;
    const mv = ctx.tmp(new oc.gp_Trsf());
    const off: Vec3 = [q[0] - dot(M[0], p0), q[1] - dot(M[1], p0), q[2] - dot(M[2], p0)];
    mv.SetValues(M[0][0], M[0][1], M[0][2], off[0], M[1][0], M[1][1], M[1][2], off[1], M[2][0], M[2][1], M[2][2], off[2]);
    mv.Multiply(tw); mv.Multiply(sc);
    return ctx.own(ctx.tmp(new oc.BRepBuilderAPI_Transform(wire, mv, true, false)).Shape());
  };
  const named = new ShapeIndex<string>(k);
  const smooth = st.length > 2;
  const through = (wire: Shape, caps: boolean): Shape => {
    const ts = ctx.tmp(new oc.BRepOffsetAPI_ThruSections(true, !smooth, 1e-6));
    ts.CheckCompatibility(false);
    for (let i = 0; i < st.length; i++) ts.AddWire(oc.TopoDS.Wire(place(wire, i)));
    try { ts.Build(ctx.tmp(new oc.Message_ProgressRange())); } catch (x) { throw ctx.fail(`The profile could not be swept along the path (${k.describe(x)}). Try less twist, or a smoother path.`); }
    if (!ts.IsDone()) throw ctx.fail("The profile could not be swept along the path. Try less twist, or a smoother path.");
    const shape: Shape = ctx.own(ts.Shape());
    if (caps) for (const [s, name] of [[ts.FirstShape(), `${id}:start:${r.id}`], [ts.LastShape(), `${id}:end:${r.id}`]] as const) if (s && !s.IsNull()) named.add(ctx.own(s), name);
    for (const e of r.edges) { let sides: Shape[] = []; try { sides = k.list(ts.Generated(e.edge)); } catch (x) { /* not a curve of this loop */ } for (const f of sides) if (!named.has(f)) named.add(f, `${id}:side:${e.entity}`); }
    const solids = k.solids(shape);
    if (solids.length !== 1 || !(Math.abs(k.volume(solids[0])) > 1e-9)) throw ctx.fail("The sweep has no volume. Put the profile across the start of the path.");
    return k.volume(solids[0]) < 0 ? ctx.own(solids[0].Reversed()) : solids[0];
  };
  const outer: Shape = ctx.own(oc.BRepTools.OuterWire(r.face));
  let current: NamedResult = { shape: through(outer, true), names: (f) => named.get(f) ?? null };
  for (const hole of k.sub(r.face, "wire").filter((w) => !w.IsSame(outer))) {
    const tool = through(hole, false);
    const faces: NamedShape[] = k.sub(tool, "face").map((f, i) => ({ name: named.get(f) ?? `${id}:hole#${i + 1}`, shape: f }));
    current = k.boolean("cut", { shape: current.shape, faces: k.namedFaces(current.shape, current.names, id) }, { shape: tool, faces }, id, ctx.own);
  }
  return current;
}

/** A flat closed loop moved `thickness` into itself; `from(edge)` gives what an edge of the loop became. */
export function insetWire(ctx: EvalContext, outer: Shape, thickness: number): { wire: Shape; solid: Shape; from(edge: Shape): Shape[] } {
  const oc = ctx.oc as Any, k = ctx.k;
  if (!(thickness > 0)) throw ctx.fail("The wall thickness must be more than zero.");
  const solid: Shape = ctx.own(ctx.tmp(new oc.BRepBuilderAPI_MakeFace(oc.TopoDS.Wire(outer), true)).Face());
  const full = flatArea(ctx, solid);
  for (const d of [-thickness, thickness]) {
    try {
      const mo = ctx.own(new oc.BRepOffsetAPI_MakeOffset(oc.TopoDS.Face(solid), oc.GeomAbs_JoinType.GeomAbs_Intersection, false));
      mo.Perform(d, 0);
      if (!mo.IsDone()) continue;
      const wires = k.sub(ctx.own(mo.Shape()), "wire");
      if (wires.length !== 1) continue;
      const a = flatArea(ctx, ctx.tmp(ctx.tmp(new oc.BRepBuilderAPI_MakeFace(oc.TopoDS.Wire(wires[0]), true)).Face()));
      if (a < full - 1e-9) return { wire: wires[0], solid, from: (edge) => { try { return k.list(mo.Generated(edge)); } catch (x) { return []; } } };
    } catch (x) { /* the other sign */ }
  }
  throw ctx.fail("The wall is too thick for this profile: nothing is left inside it.");
}
function flatArea(ctx: EvalContext, s: Shape): number { const oc = ctx.oc as Any; const g = ctx.tmp(new oc.GProp_GProps()); oc.BRepGProp.SurfaceProperties(s, g, false, false); return Math.abs(g.Mass()); }

/**
 * A region as a thin wall: its outline, and the outline moved `thickness` into it, as a ring.  The inner curves
 * are edges of the result named `<entity>:inner`, so what they sweep is `<id>:side:<entity>:inner`.  Holes of
 * the region are left out: the wall follows the outline.
 */
export function thinRegion(ctx: EvalContext, r: SketchRegion, thickness: number): SketchRegion {
  const oc = ctx.oc as Any, k = ctx.k;
  const outer: Shape = ctx.own(oc.BRepTools.OuterWire(r.face));
  const inset = insetWire(ctx, outer, thickness);
  const full = flatArea(ctx, inset.solid);
  let face: Shape | null = null;
  for (const w of [ctx.own(inset.wire.Reversed()), inset.wire]) {
    const mf = ctx.tmp(new oc.BRepBuilderAPI_MakeFace(oc.TopoDS.Face(inset.solid)));
    mf.Add(oc.TopoDS.Wire(w));
    if (!mf.IsDone()) continue;
    const f: Shape = ctx.own(mf.Face());
    if (flatArea(ctx, f) < full - 1e-9 && flatArea(ctx, f) > 1e-9) { face = f; break; }
  }
  if (!face) throw ctx.fail("The thin wall could not be built from this profile.");
  const edges = r.edges.filter((e) => k.sub(outer, "edge").some((x) => x.IsSame(e.edge)));
  const extra: SketchRegion["edges"] = [];
  const innerEdges = k.sub(face, "edge");
  for (const e of edges) for (const g of inset.from(e.edge)) { const hit = innerEdges.find((x) => x.IsSame(g)); if (hit) extra.push({ entity: `${e.entity}:inner`, edge: hit as Any }); }
  return { ...r, face: face as Any, edges: [...edges, ...extra] };
}
