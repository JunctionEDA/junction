// frame-gusset.ts — Gusset: a plate in the corner where two straight frame members meet, lying in the plane of
// their axes against their inside faces: a triangle (its inner corner chamfered) or a rectangle (its outer
// corner chamfered), with a leg along each member, on the members' centre plane or flush with one of their sides.
import { defineFeature } from "../core/feature";
import type { Vec3 } from "../core/geometry";
import type { EvalContext } from "../kernel/types";
import { extentAlong, frameStore, setItems } from "../kernel/ops/frame";
import { FRAME_SECTION } from "./_frame";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface GussetParams { [key: string]: any; members: string[]; shape: "triangle" | "rectangle"; length: number; lengthB: number; thickness: number; chamfer: number; position: "centre" | "front" | "back"; offset: number; tag: string }

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3, s = 1): Vec3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a: Vec3): Vec3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

export default defineFeature<GussetParams>({
  type: "frame-gusset",
  title: "Gusset",
  icon: '<path class="f" d="M7 17V8l9 9z"/><path d="M4 20V4h3v13h13v3zM7 8l9 9"/>',
  hint: "Add a triangular plate where two frame members meet",
  keywords: "gusset plate corner brace frame weldment",
  toolbarSection: FRAME_SECTION, toolbarOrder: 30, toolbarKeep: 44,
  defaults: () => ({ members: [], shape: "triangle", length: 40, lengthB: 0, thickness: 5, chamfer: 5, position: "centre", offset: 0, tag: "" }),
  schema: [
    { key: "members", label: "Members", kind: "bodies", hint: "Two straight members that meet at a corner, by their ids or their part names." },
    { key: "shape", label: "Shape", kind: "enum", options: [{ value: "triangle", label: "Triangle" }, { value: "rectangle", label: "Rectangle" }] },
    { key: "length", label: "Length", kind: "number", unit: "mm", min: 0.1, step: 5, hint: "Along the first member, from the inside corner (along both when the second length is 0)." },
    { key: "lengthB", label: "Second length", kind: "number", unit: "mm", min: 0, step: 5, hint: "Along the second member. 0: the same as the first." },
    { key: "thickness", label: "Thickness", kind: "number", unit: "mm", min: 0.1, step: 0.5 },
    { key: "chamfer", label: "Corner chamfer", kind: "number", unit: "mm", min: 0, step: 1, hint: "A triangle's inside corner (clear of the weld), a rectangle's outside corner." },
    { key: "position", label: "Position", kind: "enum", options: [{ value: "centre", label: "Centre plane" }, { value: "front", label: "Flush with the front" }, { value: "back", label: "Flush with the back" }], hint: "Across the members: on the plane of their axes, or flush with their side faces on one side." },
    { key: "offset", label: "Offset", kind: "number", unit: "mm", step: 1, hint: "Move the plate from that position, square to it." },
    { key: "tag", label: "Tag", kind: "text", hint: "Printed in the cut list." },
  ],

  evaluate(ctx: EvalContext, p: GussetParams) {
    const k = ctx.k, oc = ctx.oc as any, store = frameStore(ctx);
    if (!p.members || p.members.length !== 2) throw ctx.fail("Pick the two frame members the gusset joins.");
    // a member is given by its body's id, or by its part name as the list of parts shows it ("Square tube 20×20×2 (Frame, 1)")
    const straight = ctx.bodies().filter((b) => store[b.id] && store[b.id].axis);
    const [A, B] = p.members.map((given) => {
      const b = ctx.body(given) || straight.find((x) => x.name === given) || straight.find((x) => x.name.toLowerCase() === String(given).trim().toLowerCase());
      const it = b && store[b.id];
      if (!b || !it || !it.axis) throw ctx.fail(`Pick straight members made by Frame${b ? `: ${b.name} is not one` : typeof given === "string" && given ? `: there is no member "${given}"` : ""}.${straight.length ? ` The straight members are: ${straight.map((x) => `${x.name} (${x.id})`).join(", ")}.` : ""}`);
      return { it, b };
    });
    if (A.b.id === B.b.id) throw ctx.fail("Pick two different members: the gusset goes in the corner between them.");
    const a0 = A.it.axis![0], a1 = A.it.axis![1], b0 = B.it.axis![0], b1 = B.it.axis![1];
    const da = unit(sub(a1, a0)), db = unit(sub(b1, b0));
    const n = cross(da, db);
    if (Math.hypot(...n) < 1e-6) throw ctx.fail("The members are parallel: there is no corner for a gusset.");
    // the corner: where the axes meet (the closest points of the two lines)
    const w = sub(a0, b0), aa = 1, bb = dot(da, db), cc = 1, dd = dot(da, w), ee = dot(db, w), den = aa * cc - bb * bb;
    const s = (bb * ee - cc * dd) / den, tt = (aa * ee - bb * dd) / den;
    const C = add(a0, da, s), CB = add(b0, db, tt);
    if (Math.hypot(...sub(C, CB)) > 1e-3) throw ctx.fail("The members' axes do not meet: pick two members that share a corner.");
    // each member runs away from the corner towards its far end
    const ua = Math.hypot(...sub(a0, C)) > Math.hypot(...sub(a1, C)) ? unit(sub(a0, C)) : unit(sub(a1, C));
    const ub = Math.hypot(...sub(b0, C)) > Math.hypot(...sub(b1, C)) ? unit(sub(b0, C)) : unit(sub(b1, C));
    // the inside faces: how far each member reaches towards the other
    const ha = extentAlong(k, A.b.shape, C, ub)[1], hb = extentAlong(k, B.b.shape, C, ua)[1];
    const sin = Math.hypot(...cross(ua, ub));
    const P0 = add(add(C, ub, ha / sin), ua, hb / sin), L = p.length, LB = p.lengthB > 0 ? p.lengthB : L, c = Math.max(0, Math.min(p.chamfer || 0, Math.min(L, LB) * 0.9));
    if (!(L > 0) || !(p.thickness > 0)) throw ctx.fail("The gusset's length and thickness must be more than zero.");
    const N = unit(cross(ua, ub)), base = N;
    // across the members: centred on the plane of their axes, or flush with the side of the narrower one
    let off = (p.offset || 0) - p.thickness / 2;
    if (p.position === "front" || p.position === "back") {
      const ea = extentAlong(k, A.b.shape, C, N), eb = extentAlong(k, B.b.shape, C, N);
      off = (p.position === "front" ? Math.min(ea[1], eb[1]) - p.thickness : Math.max(ea[0], eb[0])) + (p.offset || 0);
    }
    const far = add(add(P0, ua, L), ub, LB);
    const flat: Vec3[] = p.shape === "rectangle"
      ? (c > 0 ? [P0, add(P0, ua, L), add(far, ub, -c), add(far, ua, -c), add(P0, ub, LB)] : [P0, add(P0, ua, L), far, add(P0, ub, LB)])
      : (c > 0 ? [add(P0, ua, c), add(P0, ua, L), add(P0, ub, LB), add(P0, ub, c)] : [P0, add(P0, ua, L), add(P0, ub, LB)]);
    const pts: Vec3[] = flat.map((q) => add(q, base, off));
    const mw = ctx.tmp(new oc.BRepBuilderAPI_MakeWire());
    for (let i = 0; i < pts.length; i++) mw.Add(ctx.tmp(new oc.BRepBuilderAPI_MakeEdge(ctx.tmp(k.pnt(pts[i])), ctx.tmp(k.pnt(pts[(i + 1) % pts.length])))).Edge());
    const face = ctx.tmp(new oc.BRepBuilderAPI_MakeFace(mw.Wire(), true)).Face();
    const pr = ctx.tmp(new oc.BRepPrimAPI_MakePrism(face, ctx.tmp(k.vec([N[0] * p.thickness, N[1] * p.thickness, N[2] * p.thickness])), false, true));
    const shape = ctx.own(pr.Shape());
    const id = ctx.feature.id;
    const body = ctx.addBody(shape, (f) => { const fr = k.faceFrame(f as any); if (fr && Math.abs(dot(fr.normal, N)) > 0.99) return `${id}:${dot(fr.normal, N) > 0 ? "front" : "back"}`; return null; }, { name: `Gusset (${ctx.feature.name})` });
    const slope = p.shape === "rectangle" ? 0 : Math.round((Math.atan2(Math.min(L, LB), Math.max(L, LB)) * 180) / Math.PI * 10) / 10;
    setItems(ctx, [{ body: body.id, feature: id, kind: "gusset", label: `Gusset ${L}×${LB}×${p.thickness}${p.shape === "rectangle" ? " rectangle" : ""}`, length: Math.max(L, LB), angles: [slope, p.shape === "rectangle" ? 0 : 90 - slope], density: A.it.density || 7.85, tag: (p.tag || "").trim() || undefined }]);
  },
});
