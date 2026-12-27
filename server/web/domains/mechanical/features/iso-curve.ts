// iso-curve.ts — the Isoparametric curve feature: curves that run along a face in one of its surface's two
// directions (round a cylinder or along it; along either family of a lofted or swept face), at a place across
// the face given as a fraction, or several evenly spaced.  Each is a smooth curve through 49 points of the
// surface (a straight one stays straight), cut to the face where the face is trimmed.
import { defineFeature } from "../core/feature";
import { cross, length, sub, type Vec3 } from "../core/geometry";
import type { EvalContext, Shape } from "../kernel/types";
import { segment, setCurve, splineThrough } from "../kernel/ops/curves";
import { distanceTo } from "../kernel/ops/surface";
import type { RefTarget } from "./_refs";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface IsoCurveParams { [key: string]: any; face: RefTarget[]; direction: "u" | "v"; position: number; count: number }

export default defineFeature<IsoCurveParams>({
  type: "iso-curve",
  title: "Isoparametric curve",
  hint: "Curves along a face in one of its surface's own two directions.",
  keywords: "isoparametric isocurve iso curve u v flow line surface direction",
  icon: '<path class="f" d="M3 16l9-5 9 5-9 5z"/><path d="M3 16l9-5 9 5-9 5z"/><path class="t" d="M7.5 13.5l9 5M12 11l9 5M16.5 13.5l-9 5"/>',
  toolbarOrder: 64.7, toolbarSection: "reference", toolbarMenu: "Curve", toolbarKeep: 38,
  defaults: () => ({ face: [], direction: "u", position: 50, count: 1 }),
  schema: [
    { key: "face", label: "Face", kind: "refs", of: ["face"], single: true },
    { key: "direction", label: "Direction", kind: "enum", options: [{ value: "u", label: "First" }, { value: "v", label: "Second" }], hint: "Which of the surface's two directions the curves run in." },
    { key: "position", label: "Position (%)", kind: "number", unit: "none", min: 0, max: 100, step: 5, hint: "Where across the face the curve is, for one curve.", visible: (p) => !(Number(p.count) > 1) },
    { key: "count", label: "Number of curves", kind: "number", unit: "none", min: 1, max: 50, step: 1, hint: "More than one: evenly spaced across the face, its two edges left out." },
  ],

  evaluate(ctx: EvalContext, p: IsoCurveParams) {
    const oc = ctx.oc as any, k = ctx.k;
    const ref = Array.isArray(p.face) ? p.face[0] : p.face;
    if (!ref || (ref as any).kind !== "face") throw ctx.fail("Pick the face.");
    const face = ctx.resolve(ref as any).shape, f = oc.TopoDS.Face(face);
    const count = Math.max(1, Math.min(50, Math.round(Number(p.count) || 1)));
    const b = oc.BRepTools.UVBounds(f, 0, 0, 0, 0);
    const ad = ctx.tmp(new oc.BRepAdaptor_Surface(f, true));
    const at = (u: number, v: number): Vec3 => { const q = ad.Value(u, v); const out = k.xyz(q); q.delete(); return out; };
    const alongV = p.direction !== "v";   // "First": the first parameter is held, the curve runs along the second
    const places = count > 1 ? Array.from({ length: count }, (_, i) => (i + 1) / (count + 1)) : [Math.max(0, Math.min(100, Number(p.position) ?? 50)) / 100];
    const out: Shape[] = [];
    for (const w of places) {
      const N = 48, pts: Vec3[] = [];
      for (let i = 0; i <= N; i++) pts.push(alongV ? at(b.UMin + (b.UMax - b.UMin) * w, b.VMin + ((b.VMax - b.VMin) * i) / N) : at(b.UMin + ((b.UMax - b.UMin) * i) / N, b.VMin + (b.VMax - b.VMin) * w));
      const d = sub(pts[N], pts[0]), l = length(d);
      if (pts.every((q, i) => i === 0 || length(sub(q, pts[i - 1])) < 1e-9)) continue;   // a pole: the curve is a point
      const straight = l > 1e-9 && pts.every((q) => length(cross(sub(q, pts[0]), d)) / l < 1e-7 * Math.max(1, l));
      const edge = straight ? segment(ctx, pts[0], pts[N]) : splineThrough(ctx, pts, { closed: l < 1e-7 });
      // on a trimmed face only the part inside its edges is kept
      if (pts.every((q) => distanceTo(ctx, q, face) < 1e-5)) { out.push(edge); continue; }
      try {
        const cm = ctx.tmp(new oc.BRepAlgoAPI_Common(edge, face, ctx.tmp(new oc.Message_ProgressRange())));
        cm.Build(ctx.tmp(new oc.Message_ProgressRange()));
        const parts = cm.IsDone() ? k.sub(ctx.own(cm.Shape()), "edge") : [];
        out.push(...parts);
      } catch (x) { /* nothing of this curve is on the face */ }
    }
    if (!out.length) throw ctx.fail("No curve in that direction lies on the face there. Try the other direction, or another position.");
    setCurve(ctx, out);
  },
});
