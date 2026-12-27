// shell.ts — the Shell feature: hollow a body into walls of one thickness, opening it where faces are removed.
// The walls go inside the body's faces (the outside stays where it was) or outside them.  Flat faces may be
// given a thickness of their own ("Other thickness": a thicker floor, a thinner lid seat): the wall behind each
// of them is then that thick, the rest as before.
//
// Names: the outer faces keep theirs; each wall face is `<id>:from(<the face it is offset from>)`; the rim
// of an opening keeps the name of the face that was removed there.
import { defineFeature } from "../core/feature";
import { add, scale, type GeomRef, type Vec3 } from "../core/geometry";
import type { Body, EvalContext, Shape } from "../kernel/types";
import { thickWall } from "../kernel/ops/thick";
import { planeFace, reachPast, trsfOf } from "../kernel/ops/shapes";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface ShellParams { [key: string]: any; faces: GeomRef[]; thickness: number; outward: boolean; bodies: string[]; otherFaces?: GeomRef[]; otherThickness?: number }

export default defineFeature<ShellParams>({
  type: "shell",
  title: "Shell",
  icon: '<path class="f" d="M3.5 4.5h4v12h9v-12h4v16h-17z"/><path d="M3.5 4.5h4v12h9v-12h4v16h-17z"/>',
  toolbarOrder: 33, toolbarSection: "modify", toolbarKeep: 86,
  defaults: () => ({ faces: [], thickness: 2, outward: false, bodies: [], otherFaces: [], otherThickness: 4 }),
  schema: [
    { key: "faces", label: "Faces to remove", kind: "refs", of: ["face"], hint: "The openings. Leave empty and pick a body for a closed hollow body." },
    { key: "bodies", label: "Hollow body", kind: "bodies", hint: "Only when no face is removed: the bodies to hollow.", visible: (p) => !(Array.isArray(p.faces) && p.faces.length) },
    { key: "thickness", label: "Thickness", kind: "number", unit: "mm", min: 0.001, step: 0.5 },
    { key: "outward", label: "Walls outside", kind: "boolean", hint: "Grow the walls out from the faces instead of in." },
    { key: "otherFaces", label: "Faces with another thickness", kind: "refs", of: ["face"], hint: "Flat faces whose wall gets the other thickness (a thicker floor).", visible: (p) => !p.outward },
    { key: "otherThickness", label: "Other thickness", kind: "number", unit: "mm", min: 0.001, step: 0.5, visible: (p) => !p.outward && Array.isArray(p.otherFaces) && p.otherFaces.length > 0 },
  ],

  evaluate(ctx: EvalContext, p: ShellParams) {
    const k = ctx.k, id = ctx.feature.id;
    if (!(p.thickness > 0)) throw ctx.fail("The thickness must be more than zero.");
    const open = new Map<Body, Shape[]>();
    for (const ref of p.faces || []) {
      const r = ctx.resolve(ref);
      if (r.kind !== "face") throw ctx.fail("Pick faces to remove.");
      open.set(r.body, [...(open.get(r.body) || []), r.shape]);
    }
    if (!open.size) {
      if (!p.bodies || !p.bodies.length) throw ctx.fail("Pick the faces to remove, or a body to hollow.");
      for (const b of p.bodies) { const body = ctx.body(b); if (!body) throw ctx.fail("A body to hollow is gone. Pick it again."); open.set(body, []); }
    }
    // flat faces whose wall has a thickness of its own (inward walls only)
    const other = new Map<Body, { name: string; origin: Vec3; normal: Vec3 }[]>();
    const t2 = Number(p.otherThickness);
    if (!p.outward) for (const ref of p.otherFaces || []) {
      const r = ctx.resolve(ref);
      const frame = r.kind === "face" ? k.faceFrame(r.shape as any) : null;
      if (!frame) throw ctx.fail("A face with another thickness must be flat.");
      if (!(t2 > 0)) throw ctx.fail("The other thickness must be more than zero.");
      if (!open.has(r.body)) throw ctx.fail("A face with another thickness is on a body this feature does not hollow.");
      other.set(r.body, [...(other.get(r.body) || []), { name: r.name, origin: k.centre(r.shape, "face"), normal: frame.normal }]);
    }
    for (const [body, faces] of open) {
      const was = { shape: body.shape, faces: body.topo.faces };
      let r = thickWall(k, body.shape, body.topo.faces, faces, p.outward ? p.thickness : -p.thickness, id, ctx.own);
      for (const f of other.get(body) || []) {
        if (Math.abs(t2 - p.thickness) < 1e-9) continue;
        // the hollow: what the shell took out of the part
        const shell = { shape: r.shape, faces: k.namedFaces(r.shape, r.names, id) };
        const hollow = k.boolean("cut", was, shell, id, ctx.own);
        const hollowFaces = k.namedFaces(hollow.shape, hollow.names, id);
        const wall = `${id}:from(${f.name})`;
        if (t2 < p.thickness) {
          // thinner: the hollow, moved towards the face, is taken out of the wall
          const oc = ctx.oc as any;
          const mk = ctx.own(new oc.BRepBuilderAPI_Transform(hollow.shape, trsfOf(k, { translate: scale(f.normal, p.thickness - t2) }, ctx.own), true, false));
          const moved = { shape: ctx.own(mk.Shape()) as Shape, faces: hollowFaces.map((x) => ({ name: x.name, shape: ctx.own(mk.ModifiedShape(x.shape)) as Shape })) };
          r = k.boolean("cut", shell, moved, id, ctx.own);
        } else {
          // thicker: the part of the hollow within the other thickness of the face is filled again
          const oc = ctx.oc as any;
          const at = add(f.origin, scale(f.normal, -t2));
          const cap = planeFace(k, at, f.normal, reachPast(k, [body.shape], at), ctx.own);
          const half: Shape = ctx.own(ctx.own(new oc.BRepPrimAPI_MakeHalfSpace(oc.TopoDS.Face(cap), ctx.own(k.pnt(f.origin)))).Solid());
          const fill = k.boolean("common", { shape: hollow.shape, faces: hollowFaces }, { shape: half, faces: k.sub(half, "face").map((x) => ({ name: `${wall}:top`, shape: x })) }, id, ctx.own);
          if (!k.solids(fill.shape).length) continue;
          // the wall face the fill buries gives its name to the fill's top
          const under = { shape: shell.shape, faces: shell.faces.map((x) => (x.name === wall ? { name: `${wall}:under`, shape: x.shape } : x)) };
          r = k.boolean("fuse", under, { shape: fill.shape, faces: k.namedFaces(fill.shape, fill.names, id).map((x) => ({ name: x.name === `${wall}:top` ? wall : x.name === wall ? `${wall}:under` : x.name, shape: x.shape })) }, id, ctx.own);
        }
        const solids = k.solids(r.shape);
        if (solids.length !== 1) throw ctx.fail("The wall with another thickness could not be made. Try a thickness nearer the others.");
        r = { shape: solids[0], names: r.names };
      }
      ctx.replaceBody(body, r.shape, r.names);
    }
  },
});
