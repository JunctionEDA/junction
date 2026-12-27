// hole-place.ts — where a hole stands and how far it goes: the stretches of a line that lie in material, the
// part's face nearest a point along the drill's axis, the depth to a face, and the cosmetic curve of a thread.
// Used by the Hole and External thread features.
import { add, cross, dot, normalize, scale, sub, type Vec3 } from "../../core/geometry";
import type { EvalContext, Shape } from "../types";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

/**
 * The stretches of the line `origin + t dir` (|t| ≤ reach) that lie inside any of `shapes`, as [from, to]
 * pairs of t, in order, touching stretches joined.
 */
export function materialSpans(ctx: EvalContext, shapes: readonly Shape[], origin: Vec3, dir: Vec3, reach: number): [number, number][] {
  const oc = ctx.oc as Any, k = ctx.k;
  const a = add(origin, scale(dir, -reach)), b = add(origin, scale(dir, reach));
  const line = ctx.tmp(ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(ctx.tmp(k.pnt(a)), ctx.tmp(k.pnt(b)))).Edge());
  const spans: [number, number][] = [];
  for (const s of shapes) {
    let common: Any;
    try {
      common = ctx.tmp(new oc.BRepAlgoAPI_Common(line, s, ctx.tmp(new oc.Message_ProgressRange())));
      common.Build(ctx.tmp(new oc.Message_ProgressRange()));
    } catch { continue; }
    if (!common.IsDone()) continue;
    for (const e of k.sub(ctx.tmp(common.Shape()), "edge")) {
      const ts = k.sub(e, "vertex").map((v) => dot(sub(k.vertexPoint(v), origin), dir));
      if (ts.length < 2) continue;
      const lo = Math.min(...ts), hi = Math.max(...ts);
      if (hi - lo > 1e-7) spans.push([lo, hi]);
    }
  }
  spans.sort((p, q) => p[0] - q[0]);
  const out: [number, number][] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && s[0] <= last[1] + 1e-6) last[1] = Math.max(last[1], s[1]); else out.push([s[0], s[1]]);
  }
  return out;
}

/**
 * Where a drill going along `dir` through `at` enters the part nearest `at`: the t of that entry, and the
 * stretch of material it starts.  null when the axis meets no material.
 */
export function nearestEntry(spans: readonly [number, number][]): { t: number; span: [number, number]; index: number } | null {
  let best: { t: number; span: [number, number]; index: number } | null = null;
  spans.forEach((span, index) => { if (!best || Math.abs(span[0]) < Math.abs(best.t) - 1e-9) best = { t: span[0], span, index }; });
  return best;
}

/** How far along `dir` from `from` the axis meets a face: its plane when it is flat, the face itself otherwise.  null when it does not, or behind. */
export function depthToFace(ctx: EvalContext, face: Shape, from: Vec3, dir: Vec3, reach: number): number | null {
  const oc = ctx.oc as Any, k = ctx.k;
  const frame = k.faceFrame(oc.TopoDS.Face(face));
  if (frame) {
    const along = dot(dir, frame.normal);
    if (Math.abs(along) < 1e-9) return null;
    const t = dot(sub(frame.origin, from), frame.normal) / along;
    return t > 1e-7 ? t : null;
  }
  const line = ctx.tmp(ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(ctx.tmp(k.pnt(from)), ctx.tmp(k.pnt(add(from, scale(dir, reach)))))).Edge());
  const d = ctx.tmp(new oc.BRepExtrema_DistShapeShape());
  d.LoadS1(line); d.LoadS2(face);
  d.Perform(ctx.tmp(new oc.Message_ProgressRange()));
  if (!d.IsDone() || d.Value() > 1e-6) return null;
  let best: number | null = null;
  for (let i = 1; i <= d.NbSolution(); i++) {
    const p = d.PointOnShape1(i); const t = dot(sub(k.xyz(p), from), dir); p.delete();
    if (t > 1e-7 && (best === null || t < best)) best = t;
  }
  return best;
}

/** A direction square to `dir` that does not depend on how the caller found `dir`'s frame. */
export function squareTo(dir: Vec3, hint?: Vec3): Vec3 {
  for (const h of [hint, [1, 0, 0] as Vec3, [0, 1, 0] as Vec3, [0, 0, 1] as Vec3]) {
    if (!h) continue;
    const p = sub(h, scale(dir, dot(h, dir)));
    if (Math.hypot(p[0], p[1], p[2]) > 1e-6) return normalize(p);
  }
  return [1, 0, 0];
}

/**
 * The curve that marks a thread without modelling it: a helix of the thread's pitch on a cylinder of `radius`
 * about the axis from `origin` along `dir`, `length` long (one edge per turn, so it is drawn round), and a ring
 * where it ends.  Very fine threads are drawn with every n-th turn so that a long thread stays light.
 */
export function cosmeticThread(ctx: EvalContext, origin: Vec3, dir: Vec3, x: Vec3, radius: number, pitch: number, length: number, left: boolean, endRing: boolean): Shape[] {
  const oc = ctx.oc as Any, k = ctx.k;
  const out: Shape[] = [];
  if (!(length > 1e-6) || !(radius > 1e-6) || !(pitch > 1e-6)) return out;
  let lead = pitch;
  while (length / lead > 48) lead *= 2;
  const ax3 = ctx.tmp(new oc.gp_Ax3(ctx.tmp(k.pnt(origin)), ctx.tmp(k.dir(dir)), ctx.tmp(k.dir(x))));
  const surface = new oc.Geom_CylindricalSurface(ax3, radius);
  const du = (left ? -1 : 1) * 2 * Math.PI, step = Math.hypot(du, lead);
  const line = new oc.Geom2d_Line(ctx.tmp(new oc.gp_Pnt2d(0, 0)), ctx.tmp(new oc.gp_Dir2d(du, lead)));
  const turns = length / lead;
  for (let i = 0; i < turns - 1e-9; i++) {
    const mk = ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(line, surface, i * step, Math.min(i + 1, turns) * step));
    if (!mk.IsDone()) break;
    const e = ctx.own(mk.Edge());
    oc.BRepLib.BuildCurves3d(e);
    out.push(e);
  }
  if (endRing) {
    const ax2 = ctx.tmp(new oc.gp_Ax2(ctx.tmp(k.pnt(add(origin, scale(dir, length)))), ctx.tmp(k.dir(dir)), ctx.tmp(k.dir(cross(dir, x)))));
    out.push(ctx.own(ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(ctx.tmp(new oc.gp_Circ(ax2, radius)))).Edge()));
  }
  return out;
}
