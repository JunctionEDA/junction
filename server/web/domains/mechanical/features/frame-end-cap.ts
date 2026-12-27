// frame-end-cap.ts — End cap: close the open end of a frame member with a plate: outside, on the end face (the
// member's outline, grown or shrunk by an offset), or inside, filling the tube's bore (less a clearance) set
// back from the end.
import { defineFeature } from "../core/feature";
import type { GeomRef } from "../core/geometry";
import type { EvalContext } from "../kernel/types";
import { frameStore, setItems, type FrameItem } from "../kernel/ops/frame";
import { FRAME_SECTION } from "./_frame";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface EndCapParams { [key: string]: any; faces: GeomRef[]; capType: "external" | "internal"; thickness: number; inset: number; offset: number; tag: string }

export default defineFeature<EndCapParams>({
  type: "frame-end-cap",
  title: "End cap",
  icon: '<path class="f" d="M15 6h4v12h-4z"/><path d="M3 8h12v8H3zM15 6h4v12h-4z"/>',
  hint: "Close the open end of a frame member with a plate",
  keywords: "end cap plug plate tube frame",
  toolbarSection: FRAME_SECTION, toolbarOrder: 31, toolbarKeep: 40,
  defaults: () => ({ faces: [], capType: "external", thickness: 3, inset: 0, offset: 0, tag: "" }),
  schema: [
    { key: "faces", label: "End faces", kind: "refs", of: ["face"], hint: "The flat end faces of members." },
    { key: "capType", label: "Cap", kind: "enum", options: [{ value: "external", label: "External" }, { value: "internal", label: "Internal" }] },
    { key: "thickness", label: "Thickness", kind: "number", unit: "mm", min: 0.1, step: 0.5 },
    { key: "inset", label: "Inset", kind: "number", unit: "mm", min: 0, step: 0.5, visible: (p) => p.capType === "internal" },
    { key: "offset", label: "Size offset", kind: "number", unit: "mm", step: 0.5, hint: "External: the plate is this much larger than the member's outline all round (less than zero: smaller, room for a weld). Internal: the clearance between the plate and the bore." },
    { key: "tag", label: "Tag", kind: "text", hint: "Printed in the cut list." },
  ],

  evaluate(ctx: EvalContext, p: EndCapParams) {
    const k = ctx.k, oc = ctx.oc as any, id = ctx.feature.id;
    if (!p.faces || !p.faces.length) throw ctx.fail("Pick the end faces of members to cap.");
    if (!(p.thickness > 0)) throw ctx.fail("The thickness must be more than zero.");
    const items: FrameItem[] = [];
    p.faces.forEach((ref, i) => {
      const r = ctx.resolve(ref);
      const face = oc.TopoDS.Face(r.shape), fr = k.faceFrame(face);
      if (!fr) throw ctx.fail("Pick a flat end face.");
      const outer = oc.BRepTools.OuterWire(face);
      let cap: any, dir = fr.normal, from = 0;
      if (p.capType === "internal") {
        const inner = k.sub(face, "wire").filter((w) => !w.IsSame(outer));
        if (!inner.length) throw ctx.fail("That end is not open: an internal cap needs a tube.");
        cap = ctx.tmp(new oc.BRepBuilderAPI_MakeFace(oc.TopoDS.Wire(inner[0].Reversed()), true)).Face();
        dir = [-fr.normal[0], -fr.normal[1], -fr.normal[2]]; from = p.inset || 0;
      } else cap = ctx.tmp(new oc.BRepBuilderAPI_MakeFace(oc.TopoDS.Wire(outer), true)).Face();
      const by = p.capType === "internal" ? -Math.abs(p.offset || 0) : p.offset || 0;
      if (Math.abs(by) > 1e-9) cap = grown(ctx, cap, by);
      const mv = (s: any, by: number) => { const t = ctx.tmp(new oc.gp_Trsf()); t.SetTranslation(ctx.tmp(k.vec([dir[0] * by, dir[1] * by, dir[2] * by]))); return ctx.tmp(new oc.BRepBuilderAPI_Transform(s, t, true, false)).Shape(); };
      const base = from ? mv(cap, from) : cap;
      const pr = ctx.tmp(new oc.BRepPrimAPI_MakePrism(base, ctx.tmp(k.vec([dir[0] * p.thickness, dir[1] * p.thickness, dir[2] * p.thickness])), false, true));
      const shape = ctx.own(pr.Shape());
      const body = ctx.addBody(shape, (f) => { const g = k.faceFrame(f as any); return g && Math.abs(g.normal[0] * dir[0] + g.normal[1] * dir[1] + g.normal[2] * dir[2]) > 0.99 ? `${id}.c${i + 1}:${g.normal[0] * dir[0] + g.normal[1] * dir[1] + g.normal[2] * dir[2] > 0 ? "outside" : "inside"}` : null; }, { suffix: `c${i + 1}`, name: `End cap (${ctx.feature.name}, ${i + 1})` });
      items.push({ body: body.id, feature: id, kind: "end cap", label: `End cap ${p.capType === "internal" ? "internal" : "external"} t${p.thickness}`, length: p.thickness, angles: [0, 0], density: frameStore(ctx)[r.body.id]?.density || 7.85, tag: (p.tag || "").trim() || undefined });
    });
    setItems(ctx, items);
  },
});

/** A flat face with its outline moved out by `by` (in, when less than zero), corners kept sharp. */
function grown(ctx: EvalContext, face: any, by: number): any {
  const oc = ctx.oc as any, k = ctx.k;
  const area = (f: any): number => { const g = ctx.tmp(new oc.GProp_GProps()); oc.BRepGProp.SurfaceProperties(f, g, false, false); return g.Mass(); };
  const wire = ctx.own(oc.BRepTools.OuterWire(oc.TopoDS.Face(face))), was = area(face);
  const lost = () => ctx.fail(by < 0 ? "The cap would shrink to nothing at that offset. Make the offset smaller." : "The cap's outline could not be offset by that much.");
  const offset = (v: number) => {
    const mk = ctx.own(new oc.BRepOffsetAPI_MakeOffset(oc.TopoDS.Wire(wire), oc.GeomAbs_JoinType.GeomAbs_Intersection, false));
    try { mk.Perform(v, 0); } catch (x) { throw lost(); }
    const ws = mk.IsDone() ? k.sub(ctx.own(mk.Shape()), "wire") : [];
    if (ws.length !== 1) throw lost();
    const mf = ctx.own(new oc.BRepBuilderAPI_MakeFace(oc.TopoDS.Wire(ws[0]), true));
    if (!mf.IsDone()) throw lost();
    return ctx.own(mf.Face());
  };
  // which way is out depends on how the loop runs: try, and turn round when the area went the wrong way
  let f = offset(by);
  if ((area(f) > was) !== by > 0) f = offset(-by);
  if ((area(f) > was) !== by > 0) throw lost();
  return f;
}
