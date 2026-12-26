// sweep-pipe.ts — one closed sketch region swept along a path, with its faces named.  `mode` sets how the
// profile is held as it travels (kernel/ops/sweep-sections.ts applyMode); without it the profile follows the path.
//
// A smooth path goes through MakePipe, which sweeps the region's face in one go.  A path with sharp corners (a
// polyline drawn with the line tool) makes MakePipe fail, so it falls back to MakePipeShell, which sweeps each
// loop of the region with a transition at every corner (rounded or mitred) and closes it into a solid; holes
// are then cut from the outer loop's solid.  Faces: `<id>:start:<region>`, `<id>:end:<region>`, and
// `<id>:side:<entity>` for what each profile curve swept (`~2`, `~3` past each corner).
import { length, sub, type Vec3 } from "../../core/geometry";
import { ShapeIndex, type NamedResult } from "../occ";
import type { EvalContext, NamedShape, Shape, SketchRegion } from "../types";

/* eslint-disable @typescript-eslint/no-explicit-any */

const solidOk = (ctx: EvalContext, s: Shape | null) => !!s && !s.IsNull() && ctx.k.volume(s) > 1e-9;

export function sweepRegion(ctx: EvalContext, spine: Shape, r: SketchRegion, corners: "round" | "sharp", mode?: (pipeShell: any) => void): NamedResult {
  const oc = ctx.oc as any, k = ctx.k, id = ctx.feature.id;
  const named = new ShapeIndex<string>(k);
  const sideNames = (history: any) => { for (const e of r.edges) for (const side of k.list(history.Generated(e.edge))) if (!named.has(side)) named.add(side, `${id}:side:${e.entity}`); };

  // a closed path is swept from where the profile stands, wherever its curves happen to start
  spine = startNear(ctx, spine, k.centre(r.face, "face"));

  // smooth paths: one pipe of the whole face.  Not for a path with a sharp corner: MakePipe may "succeed" there
  // with the profile not turned at the corner, so the legs past it are flat sheets with no volume.
  let pipe: any = null;
  if (!mode && !hasCorner(ctx, spine)) try {
    pipe = ctx.tmp(new oc.BRepOffsetAPI_MakePipe(oc.TopoDS.Wire(spine), r.face));
    pipe.Build(ctx.tmp(new oc.Message_ProgressRange()));
  } catch (e) { pipe = null; }
  if (pipe && pipe.IsDone()) {
    const shape = ctx.own(pipe.Shape());
    if (solidOk(ctx, shape)) {
      named.add(ctx.own(pipe.FirstShape()), `${id}:start:${r.id}`);
      named.add(ctx.own(pipe.LastShape()), `${id}:end:${r.id}`);
      sideNames(pipe);
      return { shape, names: (f) => named.get(f) ?? null };
    }
  }

  // paths with corners: each loop on its own, with a transition at the corners
  const transition = corners === "sharp" ? oc.BRepBuilderAPI_TransitionMode.BRepBuilderAPI_RightCorner : oc.BRepBuilderAPI_TransitionMode.BRepBuilderAPI_RoundCorner;
  const outer = oc.BRepTools.OuterWire(r.face);
  const loops = k.sub(r.face, "wire");
  const sweepLoop = (wire: Shape): Shape => {
    const ps = ctx.tmp(new oc.BRepOffsetAPI_MakePipeShell(oc.TopoDS.Wire(spine)));
    if (mode) mode(ps); else ps.SetMode(false);
    ps.SetTransitionMode(transition);
    ps.Add(wire, false, false);
    ps.Build(ctx.tmp(new oc.Message_ProgressRange()));
    if (!ps.IsDone() || !ps.MakeSolid()) throw ctx.fail("The profile could not be swept along the path. Try a smaller profile, or round the path's corners.");
    sideNames(ps);
    let s = ctx.own(ps.Shape());
    if (k.volume(s) < 0) { const rev = ctx.own(s.Reversed()); s = rev; }
    return s;
  };
  let shape = sweepLoop(outer);
  if (!solidOk(ctx, shape)) throw ctx.fail("The sweep has no volume. Put the profile across the start of the path.");
  // the two caps: the faces nobody named, the one nearer the path's start is the start
  const ends = pathEnds(ctx, spine);
  const capNames = (s: Shape) => {
    for (const f of k.sub(s, "face")) {
      if (named.has(f)) continue;
      const c = k.centre(f, "face");
      named.add(f, length(sub(c, ends[0])) <= length(sub(c, ends[1])) ? `${id}:start:${r.id}` : `${id}:end:${r.id}`);
    }
  };
  capNames(shape);
  let current: NamedResult = { shape, names: (f) => named.get(f) ?? null };
  for (const hole of loops.filter((w) => !w.IsSame(outer))) {
    const tool = sweepLoop(hole);
    const toolFaces: NamedShape[] = k.sub(tool, "face").map((f, i) => ({ name: named.get(f) ?? `${id}:hole#${i + 1}`, shape: f }));
    current = k.boolean("cut", { shape: current.shape, faces: k.namedFaces(current.shape, current.names, id) }, { shape: tool, faces: toolFaces }, id, ctx.own);
  }
  return current;
}

/** Whether a path turns sharply where two of its curves join (the joint of a closed path too). */
export function hasCorner(ctx: EvalContext, spine: Shape): boolean {
  const oc = ctx.oc as any, k = ctx.k;
  // every end of every edge: where it is, and which way the edge leaves it
  const ends: { edge: number; p: Vec3; away: Vec3 }[] = [];
  k.sub(spine, "edge").forEach((e, edge) => {
    const ad = ctx.tmp(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(e)));
    [ad.FirstParameter(), ad.LastParameter()].forEach((u, which) => {
      const p = ctx.tmp(new oc.gp_Pnt(0, 0, 0)), v = ctx.tmp(new oc.gp_Vec(0, 0, 0));
      ad.D1(u, p, v);
      const t = k.xyz(v), n = (length(t) || 1) * (which ? -1 : 1);
      ends.push({ edge, p: k.xyz(p), away: [t[0] / n, t[1] / n, t[2] / n] });
    });
  });
  // at a smooth joint the two edges leave in opposite directions
  for (let i = 0; i < ends.length; i++) for (let j = i + 1; j < ends.length; j++) {
    const a = ends[i], b = ends[j];
    if (length(sub(a.p, b.p)) > 1e-6) continue;
    if (a.edge === b.edge && length(a.away) < 0.5) continue;
    if (a.away[0] * b.away[0] + a.away[1] * b.away[1] + a.away[2] * b.away[2] > -Math.cos(1e-3)) return true;
  }
  return false;
}

/**
 * A closed path as a wire that starts (and ends) at its point nearest `at`: the curve that point is on is cut
 * in two there.  An open path, or a closed one that already starts there, comes back as it is.
 */
export function startNear(ctx: EvalContext, spine: Shape, at: Vec3): Shape {
  const oc = ctx.oc as any, k = ctx.k;
  const edges = k.sub(spine, "edge");
  if (!edges.length) return spine;
  const ads = edges.map((e) => ctx.tmp(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(e))));
  const pt = (ad: any, u: number): Vec3 => { const q = ad.Value(u); const out = k.xyz(q); q.delete(); return out; };
  const [first, last] = pathEnds(ctx, spine);
  if (length(sub(first, last)) > 1e-6) return spine;
  // the nearest point: a coarse walk along every curve, then a search between its neighbours
  let best = { i: 0, u: 0, d: Infinity };
  ads.forEach((ad, i) => {
    const a = ad.FirstParameter(), b = ad.LastParameter(), N = 64;
    const dist = (u: number) => length(sub(pt(ad, u), at));
    let u0 = a, d0 = Infinity;
    for (let j = 0; j <= N; j++) { const u = a + ((b - a) * j) / N, d = dist(u); if (d < d0) { d0 = d; u0 = u; } }
    let lo = Math.max(a, u0 - (b - a) / N), hi = Math.min(b, u0 + (b - a) / N);
    for (let j = 0; j < 60; j++) { const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3; if (dist(m1) < dist(m2)) hi = m2; else lo = m1; }
    const u = (lo + hi) / 2, d = dist(u);
    if (d < best.d - 1e-9) best = { i, u, d };
  });
  const ad = ads[best.i], a = ad.FirstParameter(), b = ad.LastParameter();
  const q = pt(ad, best.u);
  const atEnd = length(sub(q, pt(ad, a))) < 1e-6 || length(sub(q, pt(ad, b))) < 1e-6;
  if (atEnd && length(sub(q, first)) < 1e-6) return spine;
  let cut: Shape[] = [];
  if (!atEnd) {
    // the two halves of the curve, on the curve itself (put back where the edge is, if it was moved)
    const type = ad.GetType(), T = oc.GeomAbs_CurveType;
    if (type === T.GeomAbs_Line) {
      cut = [[q, pt(ad, b)], [pt(ad, a), q]].map(([m, n]) => ctx.own(ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(ctx.tmp(k.pnt(m)), ctx.tmp(k.pnt(n)))).Edge()));
    } else {
      try {
        const curve = ctx.tmp(ctx.tmp(ad.Curve()).Curve()), trsf = ctx.tmp(ad.Trsf());
        cut = [[best.u, b], [a, best.u]].map(([m, n]) => {
          const e = ctx.tmp(ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(curve, m, n)).Edge());
          return ctx.own(ctx.tmp(new oc.BRepBuilderAPI_Transform(e, trsf, true)).Shape());
        });
      } catch (x) { return spine; }
    }
  }
  // from the cut, round the loop: each curve starts where the one before ended
  const rest = edges.filter((_, i) => atEnd || i !== best.i).map((e) => { const d = ctx.tmp(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(e))); return { e, ends: [pt(d, d.FirstParameter()), pt(d, d.LastParameter())] as [Vec3, Vec3] }; });
  const order: Shape[] = cut.length ? [cut[0]] : [];
  let tip: Vec3 = cut.length ? pt(ad, b) : q;
  while (rest.length) {
    const j = rest.findIndex((x) => length(sub(x.ends[0], tip)) < 1e-5 || length(sub(x.ends[1], tip)) < 1e-5);
    if (j < 0) return spine;
    const x = rest.splice(j, 1)[0];
    order.push(x.e);
    tip = length(sub(x.ends[0], tip)) < 1e-5 ? x.ends[1] : x.ends[0];
  }
  if (cut.length) order.push(cut[1]);
  const mw = ctx.tmp(new oc.BRepBuilderAPI_MakeWire());
  for (const e of order) { mw.Add(oc.TopoDS.Edge(e)); if (!mw.IsDone()) return spine; }
  return ctx.own(mw.Wire());
}

function pathEnds(ctx: EvalContext, spine: Shape): [Vec3, Vec3] {
  const oc = ctx.oc as any, k = ctx.k;
  const ad = ctx.tmp(new oc.BRepAdaptor_CompCurve(oc.TopoDS.Wire(spine), true));
  const a = ad.Value(ad.FirstParameter()), b = ad.Value(ad.LastParameter());
  const out: [Vec3, Vec3] = [k.xyz(a), k.xyz(b)]; a.delete(); b.delete();
  return out;
}
