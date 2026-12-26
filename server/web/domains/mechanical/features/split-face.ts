// split-face.ts — the Split face feature: divide faces of a part along a sketch's curves (carried onto the
// faces along the sketch's normal), a plane, or a surface, without cutting the part.  What it is for: a face
// that takes a different colour, draft, load or mate on each side of a line; a parting line; a label's outline.
//
// Names (CONTRACT.md "Geometry names"): a face that is split into several keeps its name on the first piece
// (in the fixed geometric order) and the others are `name~2`, `name~3`, …; every other face keeps its name.
import { defineFeature } from "../core/feature";
import type { GeomRef, PlaneRef } from "../core/geometry";
import type { Body, EvalContext, Shape } from "../kernel/types";
import { planeFace, reachPast } from "../kernel/ops/shapes";
import { bodyTools, imprint, sketchTools } from "../kernel/ops/split-tools";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface SplitFaceParams {
  [key: string]: any;
  faces: GeomRef[];
  splitWith: "sketch" | "plane" | "surface";
  sketch: { sketch: string | null; regions: string[] | null } | null;
  plane: PlaneRef;
  tools: string[];
}

export default defineFeature<SplitFaceParams>({
  type: "split-face",
  title: "Split face",
  hint: "Divide faces along a sketch's curves, a plane or a surface without cutting the part: new faces to colour, draft or refer to",
  keywords: "split face imprint divide line parting project curve onto face scribe",
  icon: '<path class="f" d="M3.5 5.5h17v13h-17z"/><path d="M3.5 5.5h17v13h-17z"/><path class="d" d="M7 18.5c1-6 4-9 10-13"/>',
  toolbarOrder: 44, toolbarSection: "combine", toolbarKeep: 30,
  defaults: () => ({ faces: [], splitWith: "sketch", sketch: null, plane: { kind: "plane", plane: "front" }, tools: [] }),
  schema: [
    { key: "faces", label: "Faces to split", kind: "refs", of: ["face"] },
    { key: "splitWith", label: "Split with", kind: "enum", options: [{ value: "sketch", label: "Sketch" }, { value: "plane", label: "Plane" }, { value: "surface", label: "Surface" }], hint: "Sketch: its curves, carried onto the faces along the sketch's normal." },
    { key: "sketch", label: "Sketch", kind: "profile", hint: "Its curves must cross each face from edge to edge, or close on the face.", visible: (p) => !p.splitWith || p.splitWith === "sketch" },
    { key: "plane", label: "Plane", kind: "plane", visible: (p) => p.splitWith === "plane" },
    { key: "tools", label: "Surfaces", kind: "bodies", visible: (p) => p.splitWith === "surface" },
  ],

  evaluate(ctx: EvalContext, p: SplitFaceParams) {
    const k = ctx.k;
    if (!p.faces || !p.faces.length) throw ctx.fail("Pick the faces to split.");
    const byBody = new Map<Body, Set<string>>();
    for (const ref of p.faces) {
      const r = ctx.resolve(ref);
      if (r.kind !== "face") throw ctx.fail("Pick faces to split.");
      byBody.set(r.body, (byBody.get(r.body) || new Set()).add(r.name));
    }
    const shapes = [...byBody.keys()].map((b) => b.shape);
    const mode = p.splitWith || "sketch";
    let tools: Shape[];
    if (mode === "plane") { const f = ctx.frameOf(p.plane); tools = [planeFace(k, f.origin, f.normal, reachPast(k, shapes, f.origin), ctx.own)]; }
    else if (mode === "surface") tools = bodyTools(ctx, p.tools).faces;
    else { const sid = p.sketch && p.sketch.sketch; tools = sketchTools(ctx, sid, reachPast(k, shapes, ctx.sketch(sid || "").frame.origin)); }
    let done = 0;
    for (const [body, chosen] of byBody) {
      const r = imprint(ctx, body, tools, chosen);
      if (!r) continue;
      done++;
      ctx.replaceBody(body, r.shape, r.names);
    }
    if (!done) throw ctx.fail(mode === "sketch" ? "The sketch's curves do not divide the picked faces. They must cross a face from edge to edge, or close on it." : "That does not divide the picked faces. It must cross a face from edge to edge.");
  },
});
