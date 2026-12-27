// draft.ts — the Draft feature: tilt faces by an angle about a neutral plane, so a moulded or cast part
// releases from its tool.  The neutral plane is a flat face (or a default plane); the faces turn about where they
// cross it, and the pull direction is the plane's normal ("Opposite direction" reverses it).
//
// "Both sides" drafts about a parting plane: the part narrows away from the plane on either side of it, as the
// two halves of a mould release.  A face the plane crosses is then two faces, one each side.
//
// Names: a drafted face keeps its name (it is the same face, tilted); a face the parting plane divides keeps
// its name on one side and is `name~2` on the other.
import { defineFeature } from "../core/feature";
import { scale, type GeomRef, type PlaneRef } from "../core/geometry";
import { dot, sub } from "../core/geometry";
import type { Body, EvalContext, NamedShape, Shape } from "../kernel/types";
import { draftFaces } from "../kernel/ops/draft";
import { planeFace, reachPast, solidCentre } from "../kernel/ops/shapes";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface DraftParams { [key: string]: any; faces: GeomRef[]; neutral: PlaneRef; angle: number; flip: boolean; both?: boolean }

export default defineFeature<DraftParams>({
  type: "draft",
  title: "Draft",
  icon: '<path class="f" d="M4 20L8 5h8l4 15z"/><path d="M4 20L8 5h8l4 15z"/><path class="d t" d="M8 5v15M16 5v15"/>',
  toolbarOrder: 32, toolbarSection: "modify", toolbarKeep: 70,
  defaults: () => ({ faces: [], neutral: { kind: "plane", plane: "top" }, angle: 3, flip: false, both: false }),
  schema: [
    { key: "faces", label: "Faces to draft", kind: "refs", of: ["face"] },
    { key: "neutral", label: "Neutral plane", kind: "plane", hint: "The faces turn about where they meet this plane." },
    { key: "angle", label: "Angle", kind: "number", unit: "deg", min: 0.01, max: 89, step: 0.5, hint: "Up to 89°." },
    { key: "both", label: "Both sides (parting plane)", kind: "boolean", hint: "The part narrows away from the plane on both sides of it: the plane is the parting line of a two-part mould." },
    { key: "flip", label: "Opposite direction", kind: "boolean", hint: "Pull the other way: the part narrows toward the other side." , visible: (p) => !p.both },
  ],

  evaluate(ctx: EvalContext, p: DraftParams) {
    const k = ctx.k, id = ctx.feature.id;
    if (!p.faces || !p.faces.length) throw ctx.fail("Pick the faces to draft.");
    if (!(p.angle > 0 && p.angle <= 89)) throw ctx.fail("The angle must be between 0° and 89°.");
    const frame = ctx.frameOf(p.neutral);
    const byBody = new Map<Body, Shape[]>();
    for (const ref of p.faces) {
      const r = ctx.resolve(ref);
      if (r.kind !== "face") throw ctx.fail("Pick faces to draft.");
      byBody.set(r.body, [...(byBody.get(r.body) || []), r.shape]);
    }
    const pull = p.flip ? scale(frame.normal, -1) : frame.normal;
    for (const [body, faces] of byBody) {
      if (p.both) { partingDraft(ctx, body, faces, frame, p.angle); continue; }
      const r = draftFaces(k, body.shape, body.topo.faces, faces, pull, p.angle, { origin: frame.origin, normal: frame.normal }, id, ctx.own);
      const solids = k.solids(r.shape);
      if (solids.length !== 1) throw ctx.fail("The draft left a broken solid. Try a smaller angle.");
      ctx.replaceBody(body, solids[0], r.names);
    }
  },
});

/**
 * Draft about a parting plane: the body is cut at the plane, each half is drafted away from it, and the halves
 * are joined again.  A body the plane does not cross is drafted the plain way, away from the plane.
 */
function partingDraft(ctx: EvalContext, body: Body, faces: readonly Shape[], frame: { origin: [number, number, number]; normal: [number, number, number] }, angle: number): void {
  const k = ctx.k, oc = ctx.oc as any, id = ctx.feature.id;
  const neutral = { origin: frame.origin, normal: frame.normal };
  const chosen = new Set(body.topo.faces.filter((f) => faces.some((x) => x.IsSame(f.shape))).map((f) => f.name));
  const tool = planeFace(k, frame.origin, frame.normal, reachPast(k, [body.shape], frame.origin), ctx.own);
  const mk = ctx.own(new oc.BRepAlgoAPI_Splitter());
  const args = ctx.tmp(new oc.NCollection_List_TopoDS_Shape()); args.Append(body.shape);
  const tools = ctx.tmp(new oc.NCollection_List_TopoDS_Shape()); tools.Append(tool);
  mk.SetArguments(args); mk.SetTools(tools);
  mk.Build(ctx.tmp(new oc.Message_ProgressRange()));
  if (!mk.IsDone() || mk.HasErrors()) throw ctx.fail(`${body.name} could not be parted at the plane.`);
  const shape: Shape = ctx.own(mk.Shape());
  const PART = `${id}:parting`;
  const carried = k.carryNames(shape, mk, [...body.topo.faces, { name: PART, shape: tool }], id);
  const base = (n: string | null) => (n ? n.replace(/~\d+$/, "") : n);
  const halves = k.solids(shape).map((solid) => {
    const up = dot(sub(solidCentre(k, solid), frame.origin), frame.normal) > 0;
    const named: NamedShape[] = k.namedFaces(solid, (f, i) => base(carried(f, i)), id);
    const mine = named.filter((f) => chosen.has(f.name)).map((f) => f.shape);
    if (!mine.length) return { shape: solid, faces: named };
    const r = draftFaces(k, solid, named, mine, up ? frame.normal : [-frame.normal[0], -frame.normal[1], -frame.normal[2]], angle, neutral, id, ctx.own);
    const solids = k.solids(r.shape);
    if (solids.length !== 1) throw ctx.fail("The draft left a broken solid. Try a smaller angle.");
    return { shape: solids[0], faces: k.namedFaces(solids[0], r.names, id) };
  });
  let acc = halves[0];
  for (const h of halves.slice(1)) {
    const r = k.boolean("fuse", acc, h, id, ctx.own);
    acc = { shape: r.shape, faces: k.namedFaces(r.shape, (f, i) => base(r.names(f, i)), id) };
  }
  const solids = k.solids(acc.shape);
  if (solids.length !== 1) throw ctx.fail("The two drafted sides could not be joined again. Try a smaller angle.");
  const index = acc.faces;
  ctx.replaceBody(body, solids[0], (f) => { const hit = index.find((x) => x.shape.IsSame(f)); return hit ? base(hit.name) : null; });
}
