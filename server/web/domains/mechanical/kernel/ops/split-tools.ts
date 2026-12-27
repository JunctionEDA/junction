// split-tools.ts — what Split and Split face cut with besides a plane: surfaces (the faces of sheet bodies, or
// of parts) and sketch curves carried along their sketch's normal into sheets; which side of such a tool a
// piece lies on; and the imprint of a tool onto chosen faces of a solid, leaving the solid in one piece.
import { dot, sub, type Vec3 } from "../../core/geometry";
import { ShapeIndex, type NamedResult } from "../occ";
import type { Body, EvalContext, NamedShape, Shape } from "../types";
import { chainEdges, sweptSheet } from "./curves";
import { distanceTo, normalNear, pointsInFace, sewNamed } from "./surface";
import { sketchCurves } from "./surface-sweeps";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

/** The faces of the bodies picked as cutting tools. */
export function bodyTools(ctx: EvalContext, ids: readonly string[] | null | undefined): { faces: Shape[]; bodies: Body[] } {
  if (!ids || !ids.length) throw ctx.fail("Pick the surface or part to split with.");
  const bodies = ids.map((id) => { const b = ctx.body(id); if (!b) throw ctx.fail("A surface to split with is gone. Edit the feature and pick it again."); return b; });
  return { faces: bodies.flatMap((b) => b.topo.faces.map((f) => f.shape)), bodies };
}

/** The curves of a sketch (construction curves aside) carried `reach` each way along its normal: sheets that cut where the curves are drawn. */
export function sketchTools(ctx: EvalContext, sketchId: string | null | undefined, reach: number): Shape[] {
  if (!sketchId) throw ctx.fail("Pick the sketch whose curves split.");
  const s = ctx.sketch(sketchId);
  const curves = sketchCurves(ctx, sketchId, null);
  if (!curves.length) throw ctx.fail("The sketch has no curve to split with.");
  const out: Shape[] = [];
  for (const wire of chainEdges(ctx, curves.map((c) => c.edge))) out.push(...ctx.k.sub(sweptSheet(ctx, wire, s.frame.normal, reach), "face"));
  return out;
}

/**
 * Which side of the tool faces a piece lies on: +1 where the nearest tool face's normal points, -1 the other.
 * Judged at the point of the piece's own faces that is furthest from the tools (its centre of mass may lie in
 * a hole the tool cut, on the other side).
 */
export function sideOfTools(ctx: EvalContext, tools: readonly Shape[], piece: Shape): number {
  const oc = ctx.oc as Any, k = ctx.k;
  const nearest = (p: Vec3): { d: number; face: Shape; at: Vec3 } | null => {
    let best: { d: number; face: Shape; at: Vec3 } | null = null;
    const v = ctx.tmp(ctx.tmp(new oc.BRepBuilderAPI_MakeVertex(ctx.tmp(k.pnt(p)))).Vertex());
    for (const face of tools) {
      const d = ctx.tmp(new oc.BRepExtrema_DistShapeShape());
      d.LoadS1(v); d.LoadS2(face);
      d.Perform(ctx.tmp(new oc.Message_ProgressRange()));
      if (!d.IsDone() || !d.NbSolution()) continue;
      if (!best || d.Value() < best.d) { const q = d.PointOnShape2(1); best = { d: d.Value(), face, at: k.xyz(q) }; q.delete(); }
    }
    return best;
  };
  let far: { p: Vec3; hit: { d: number; face: Shape; at: Vec3 } } | null = null;
  const samples: Vec3[] = [...k.sub(piece, "vertex").map((v) => k.vertexPoint(v)), ...k.sub(piece, "face").slice(0, 40).flatMap((f) => pointsInFace(ctx, f, 3).slice(0, 2))];
  for (const p of samples) { const hit = nearest(p); if (hit && (!far || hit.d > far.hit.d)) far = { p, hit }; }
  if (!far || far.hit.d < 1e-7) return 1;
  return dot(sub(far.p, far.hit.at), normalNear(ctx, far.hit.face, far.hit.at)) >= 0 ? 1 : -1;
}

/**
 * Imprint the tools onto the faces of `body` named in `chosen`: each such face the tools cross becomes several
 * (the first keeps the name, the others get `name~2`, …: settled by the caller's replaceBody), every other face
 * stays whole, and the solid stays one solid.  Returns null when no chosen face is crossed.
 */
export function imprint(ctx: EvalContext, body: Body, tools: readonly Shape[], chosen: ReadonlySet<string>): NamedResult | null {
  const oc = ctx.oc as Any, k = ctx.k, id = ctx.feature.id;
  const CUT = `${id}:cut`;
  const mk = ctx.own(new oc.BRepAlgoAPI_Splitter());
  const args = ctx.tmp(new oc.NCollection_List_TopoDS_Shape()); args.Append(body.shape);
  const list = ctx.tmp(new oc.NCollection_List_TopoDS_Shape()); for (const t of tools) list.Append(t);
  mk.SetArguments(args); mk.SetTools(list);
  mk.Build(ctx.tmp(new oc.Message_ProgressRange()));
  if (!mk.IsDone() || mk.HasErrors()) throw ctx.fail(`The faces of ${body.name} could not be split.`);
  const split: Shape = ctx.own(mk.Shape());
  const carried = k.carryNames(split, mk, [...body.topo.faces, ...tools.map((t) => ({ name: CUT, shape: t }))], id);
  // the outside of the pieces, without the faces the tools left inside the solid
  const seen = new ShapeIndex<true>(k);
  const outer: NamedShape[] = [];
  const count = new Map<string, number>();
  k.sub(split, "face").forEach((f, i) => {
    if (seen.has(f)) return;
    seen.add(f, true);
    const name = carried(f as Any, i);
    if (!name || name.startsWith(CUT)) return;
    const base = name.replace(/~\d+$/, "");
    outer.push({ name: base, shape: f });
    count.set(base, (count.get(base) || 0) + 1);
  });
  if (![...chosen].some((n) => (count.get(n) || 0) > 1)) return null;
  const sheets = sewNamed(ctx, outer);
  const shell = sheets.length === 1 ? k.sub(sheets[0].shape, "shell")[0] : null;
  if (!shell || !oc.BRep_Tool.IsClosed(shell)) throw ctx.fail(`The faces of ${body.name} could not be split: the solid did not close again.`);
  const ms = ctx.tmp(new oc.BRepBuilderAPI_MakeSolid(oc.TopoDS.Shell(shell)));
  if (!ms.IsDone()) throw ctx.fail(`The faces of ${body.name} could not be split.`);
  const solid: Shape = ctx.own(ms.Solid());
  oc.BRepLib.OrientClosedSolid(solid);
  const named: NamedShape[] = k.sub(solid, "face").map((f, i) => ({ name: sheets[0].names(f as Any, i) || `${id}:new`, shape: f }));

  // join again what the tools split but was not asked for: an edge stays when it lies between faces of
  // different names or on a chosen face; a vertex stays when the body had it or a staying new edge ends there
  const faceOf = new ShapeIndex<string[]>(k);
  for (const f of named) for (const e of k.sub(f.shape, "edge")) { const have = faceOf.get(e); if (have) have.push(f.name); else faceOf.add(e, [f.name]); }
  const had = new Set(body.topo.vertices.map((v) => k.vertexPoint(v.shape).map((x) => Math.round(x * 1e5)).join(",")));
  const un = ctx.own(new oc.ShapeUpgrade_UnifySameDomain(solid, true, true, false));
  const doneE = new ShapeIndex<true>(k), doneV = new ShapeIndex<true>(k);
  for (const f of named) for (const e of k.sub(f.shape, "edge")) {
    if (doneE.has(e)) continue;
    doneE.add(e, true);
    const around = faceOf.get(e) || [];
    const stays = around.length !== 2 || around[0] !== around[1] || chosen.has(around[0]);
    if (stays) un.KeepShape(e);
    for (const v of k.sub(e, "vertex")) {
      if (doneV.has(v)) continue;
      const old = had.has(k.vertexPoint(v).map((x) => Math.round(x * 1e5)).join(","));
      if (old || (stays && around.length === 2 && around[0] === around[1])) { doneV.add(v, true); un.KeepShape(v); }
    }
  }
  un.Build();
  const whole: Shape = ctx.own(un.Shape());
  const solids = k.solids(whole);
  if (solids.length !== 1 || Math.abs(k.volume(solids[0]) - k.volume(body.shape)) > 1e-6 * Math.max(1, k.volume(body.shape))) throw ctx.fail(`The faces of ${body.name} could not be split.`);
  // a face the joining left alone is the face it was; a joined one is named after a face that lies on it
  const index = new ShapeIndex<string>(k);
  for (const f of named) index.add(f.shape, f.name);
  const loose = named.map((f) => ({ name: f.name, at: null as Vec3[] | null, shape: f.shape }));
  const names = (face: Shape): string | null => {
    const hit = index.get(face);
    if (hit !== undefined) return hit;
    for (const f of loose) {
      if (!f.at) f.at = pointsInFace(ctx, f.shape, 3).slice(0, 2);
      if (f.at.length && f.at.every((p) => distanceTo(ctx, p, face) < 1e-6)) return f.name;
    }
    return null;
  };
  return { shape: solids[0], names: (f) => names(f) };
}
