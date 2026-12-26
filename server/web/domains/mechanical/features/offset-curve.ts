// offset-curve.ts — the Offset curve feature: an edge or a curve that lies on a face, moved across the face by
// a distance, staying on the face's surface.  Every point of the curve moves square to the curve, and the
// distance is measured along the surface (on a cylinder the copy is the same distance round it, not through it).
// A straight curve on a flat face stays straight; any other result is a smooth curve through 49 moved points.
// The result may run past the face's own edges: it lies on the surface the face is cut from.
import { defineFeature } from "../core/feature";
import { cross, dot, normalize, sub, type Vec3 } from "../core/geometry";
import type { EvalContext, Shape } from "../kernel/types";
import { measured, walk } from "../kernel/ops/blend-sections";
import { segment, setCurve, splineThrough } from "../kernel/ops/curves";
import { curveOf } from "../kernel/ops/ref-geom";
import { distanceTo, normalNear } from "../kernel/ops/surface";
import type { RefTarget } from "./_refs";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface OffsetCurveParams { [key: string]: any; curves: RefTarget[]; face: RefTarget[]; distance: number; flip: boolean }

export default defineFeature<OffsetCurveParams>({
  type: "offset-curve",
  title: "Offset curve",
  hint: "Move an edge or a curve across the face it lies on, by a distance measured along the surface.",
  keywords: "offset curve on face parallel geodesic edge inset border",
  icon: '<path class="f" d="M3 17l9-5 9 5-9 4z"/><path d="M5 14c4-6 10-6 14 0"/><path class="d t" d="M7 17c3-4 7-4 10 0"/>',
  toolbarOrder: 64.6, toolbarSection: "reference", toolbarMenu: "Curve", toolbarKeep: 40,
  defaults: () => ({ curves: [], face: [], distance: 2, flip: false }),
  schema: [
    { key: "curves", label: "Curves", kind: "refs", of: ["edge"], datums: ["curve"], sketch: true, hint: "Edges of the face, or curves that lie on it." },
    { key: "face", label: "Face", kind: "refs", of: ["face"], single: true, hint: "The face the curves lie on." },
    { key: "distance", label: "Distance", kind: "number", unit: "mm", min: 0.001, step: 0.5, hint: "Measured along the surface." },
    { key: "flip", label: "Other side", kind: "boolean", hint: "An edge of the face is moved into the face; this moves it the other way." },
  ],

  evaluate(ctx: EvalContext, p: OffsetCurveParams) {
    const oc = ctx.oc as any, k = ctx.k;
    const picks = Array.isArray(p.curves) ? p.curves : [];
    const faceRef = Array.isArray(p.face) ? p.face[0] : p.face;
    if (!picks.length) throw ctx.fail("Pick the curves to offset.");
    if (!faceRef || (faceRef as any).kind !== "face") throw ctx.fail("Pick the face the curves lie on.");
    if (!(p.distance > 0)) throw ctx.fail("The distance must be more than zero.");
    const face = ctx.resolve(faceRef as any).shape;
    const flat = !!k.faceFrame(oc.TopoDS.Face(face));
    const out: Shape[] = [];
    for (const t of picks) {
      const curve = curveOf(ctx, t, "curve");
      for (const edge of curve.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_EDGE ? [curve] : k.sub(curve, "edge")) {
        const m = measured(ctx, edge);
        const mid = m.point((m.u0 + m.u1) / 2);
        if (distanceTo(ctx, mid.p, face) > 1e-3) throw ctx.fail("A curve does not lie on the face. Project it onto the face first.");
        // into the face: the side on which a small step stays on the face
        const side = normalize(cross(normalNear(ctx, face, mid.p), mid.t));
        const step = Math.max(1e-3, Math.min(p.distance, m.length) * 0.02);
        const plus = distanceTo(ctx, [mid.p[0] + side[0] * step, mid.p[1] + side[1] * step, mid.p[2] + side[2] * step], face);
        const minus = distanceTo(ctx, [mid.p[0] - side[0] * step, mid.p[1] - side[1] * step, mid.p[2] - side[2] * step], face);
        const s = (plus <= minus ? 1 : -1) * (p.flip ? -1 : 1);
        const straight = flat && oc.GeomAbs_CurveType.GeomAbs_Line === ctx.tmp(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge))).GetType();
        const n = straight ? 1 : 48, pts: Vec3[] = [];
        for (let i = 0; i <= n; i++) { const { p: at, t: dir } = m.point(m.u0 + ((m.u1 - m.u0) * i) / n); pts.push(walk(ctx, face, at, dir, s, p.distance).at); }
        const closed = !straight && Math.hypot(...sub(pts[0], pts[n])) < 1e-7;
        if (!closed && dot(sub(pts[n], pts[0]), sub(pts[n], pts[0])) < 1e-14) throw ctx.fail("The offset closes a curve up to nothing. Try a smaller distance.");
        out.push(straight ? segment(ctx, pts[0], pts[1]) : splineThrough(ctx, pts, { closed }));
      }
    }
    setCurve(ctx, out);
  },
});
