// split.ts — the Split feature: cut bodies in two with a plane (a default plane, a reference plane or a flat
// face), with a surface (a sheet body, or the faces of another part), or with the curves of a sketch carried
// along the sketch's normal; keeping both pieces as bodies or only the pieces on one side.
//
// Which piece keeps the body's id: the first kept piece on the front (the side the plane's normal, or the
// surface's, points to), else the first on the other side; the others become `<body id>.split<n>`.
// Names: the faces the body had keep their names (a face cut in two keeps it on both pieces); the new face on
// each piece is `<id>:cut` (`<id>:cut~2`, … when a piece has several).
import { defineFeature } from "../core/feature";
import { dot, sub, type PlaneRef } from "../core/geometry";
import type { Body, EvalContext, Shape } from "../kernel/types";
import { scoped } from "../kernel/ops/combine";
import { planeFace, reachPast, solidCentre } from "../kernel/ops/shapes";
import { bodyTools, sideOfTools, sketchTools } from "../kernel/ops/split-tools";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface SplitParams {
  [key: string]: any;
  /** what cuts: a plane, surfaces or parts (`tools`), or a sketch's curves (`sketch`) */
  splitWith?: "plane" | "surface" | "sketch";
  plane: PlaneRef;
  tools?: string[];
  sketch?: { sketch: string | null; regions: string[] | null } | null;
  /** leave the surfaces that cut in the model (a plane and a sketch always stay) */
  keepTools?: boolean;
  bodies: string[];
  keep: "both" | "front" | "back";
}

export default defineFeature<SplitParams>({
  type: "split",
  title: "Split",
  hint: "Cut parts in two with a plane, a surface or a sketch's curves, keeping both sides or one",
  keywords: "split cut divide part plane surface sketch curve parting halves trim",
  icon: '<path class="f" d="M3.5 6h9.2L8.3 18H3.5zM15.8 6h4.7v12h-9.1z"/><path d="M3.5 6h9.2L8.3 18H3.5zM15.8 6h4.7v12h-9.1z"/><path class="d t" d="M15.7 2.5l-7.4 19"/>',
  toolbarOrder: 43, toolbarSection: "combine", toolbarKeep: 68,
  defaults: () => ({ splitWith: "plane", plane: { kind: "plane", plane: "front" }, tools: [], sketch: null, keepTools: true, bodies: [], keep: "both" }),
  schema: [
    { key: "splitWith", label: "Split with", kind: "enum", options: [{ value: "plane", label: "Plane" }, { value: "surface", label: "Surface" }, { value: "sketch", label: "Sketch" }], hint: "Surface: a surface body or another part. Sketch: its curves, carried through the part along the sketch's normal." },
    { key: "plane", label: "Plane", kind: "plane", visible: (p) => !p.splitWith || p.splitWith === "plane" },
    { key: "tools", label: "Surfaces", kind: "bodies", hint: "The surfaces (or parts) that cut. They must pass right through what they split.", visible: (p) => p.splitWith === "surface" },
    { key: "sketch", label: "Sketch", kind: "profile", hint: "Its curves must cross the part from side to side, or close on themselves.", visible: (p) => p.splitWith === "sketch" },
    { key: "keepTools", label: "Keep the surfaces", kind: "boolean", visible: (p) => p.splitWith === "surface" },
    { key: "bodies", label: "Bodies", kind: "bodies", hint: "Leave empty for every body." },
    { key: "keep", label: "Keep", kind: "enum", options: [{ value: "both", label: "Both" }, { value: "front", label: "Front" }, { value: "back", label: "Back" }], hint: "Front is the side the plane's (or the surface's) normal points to." },
  ],

  evaluate(ctx: EvalContext, p: SplitParams) {
    const k = ctx.k, oc = ctx.oc as any, id = ctx.feature.id;
    const mode = p.splitWith || "plane";
    let bodies = scoped(ctx, p.bodies);
    let tools: Shape[], side: (s: Shape) => number, toolBodies: Body[] = [];
    if (mode === "plane") {
      const frame = ctx.frameOf(p.plane);
      if (!bodies.length) throw ctx.fail("There is no body to split.");
      tools = [planeFace(k, frame.origin, frame.normal, reachPast(k, bodies.map((b) => b.shape), frame.origin), ctx.own)];
      side = (s) => dot(sub(solidCentre(k, s), frame.origin), frame.normal);
    } else {
      if (mode === "surface") {
        const t = bodyTools(ctx, p.tools);
        tools = t.faces; toolBodies = t.bodies;
        bodies = bodies.filter((b) => !toolBodies.includes(b));
      } else {
        const sid = p.sketch && p.sketch.sketch;
        tools = sketchTools(ctx, sid, bodies.length ? reachPast(k, bodies.map((b) => b.shape), ctx.sketch(sid || "").frame.origin) : 100);
      }
      if (!bodies.length) throw ctx.fail("There is no body to split.");
      side = (s) => sideOfTools(ctx, tools, s);
    }
    const cut = `${id}:cut`;
    let split = 0;
    for (const body of bodies) {
      const mk = ctx.own(new oc.BRepAlgoAPI_Splitter());
      const args = ctx.tmp(new oc.NCollection_List_TopoDS_Shape()); args.Append(body.shape);
      const list = ctx.tmp(new oc.NCollection_List_TopoDS_Shape()); for (const t of tools) list.Append(t);
      mk.SetArguments(args); mk.SetTools(list);
      mk.Build(ctx.tmp(new oc.Message_ProgressRange()));
      if (!mk.IsDone() || mk.HasErrors()) throw ctx.fail(`${body.name} could not be split.`);
      const shape: Shape = ctx.own(mk.Shape());
      const pieces = k.solids(shape);
      if (pieces.length < 2) continue;   // the tool misses this body, or does not pass right through it
      split++;
      const carried = k.carryNames(shape, mk, [...body.topo.faces, ...tools.map((t) => ({ name: cut, shape: t }))], id);
      const names = (f: any, i: number) => { const n = carried(f, i); return n && n.startsWith(cut) ? cut : n; };
      const front = pieces.filter((s) => side(s) > 0), back = pieces.filter((s) => side(s) <= 0);
      const kept = p.keep === "front" ? front : p.keep === "back" ? back : [...front, ...back];
      if (!kept.length) { ctx.removeBody(body); continue; }
      const whole: Body = body;
      ctx.replaceBody(body, kept[0], names);
      kept.slice(1).forEach((s, n) => ctx.addBody(s, names, { suffix: `${whole.id}.split${n + 2}`, name: `${whole.name} (${n + 2})` }));
    }
    if (!split) throw ctx.fail(mode === "plane" ? "The plane does not cross any of the bodies." : mode === "surface" ? "The surface does not pass right through any of the bodies. Extend it past the part, or use Split face to mark the faces only." : "The sketch's curves do not cut any of the bodies in two. They must cross the part from side to side, or close on themselves.");
    if (mode === "surface" && p.keepTools === false) for (const t of toolBodies) { const now = ctx.body(t.id); if (now) ctx.removeBody(now); }
  },
});
