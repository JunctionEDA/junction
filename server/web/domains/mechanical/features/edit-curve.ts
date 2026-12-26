// edit-curve.ts — the Edit curve feature: a copy of a curve, rebuilt as one smooth curve through a number of
// points spaced evenly along it, which can then be moved one by one and flattened onto a plane.  Fewer points
// simplify a curve (an imported edge of hundreds of pieces becomes one spline); moving a point reshapes it
// there.  The ends keep the original's directions unless they are moved or "Free ends" is on.
import { defineFeature } from "../core/feature";
import { add, cross, dot, length, normalize, scale, sub, type Vec3 } from "../core/geometry";
import type { EvalContext } from "../kernel/types";
import { curveEnd, setCurve, splineThrough } from "../kernel/ops/curves";
import { alongCurve, curveOf } from "../kernel/ops/ref-geom";
import type { RefTarget } from "./_refs";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface EditCurveParams { [key: string]: any; curve: RefTarget[]; points: number; moves: string; planar: boolean; freeEnds: boolean }

/** "2: 0 0 1.5; 4: 1 0 0" → moves by point number (from 1), or a sentence saying what is wrong. */
export function parseMoves(text: unknown, count: number): Map<number, Vec3> | string {
  const out = new Map<number, Vec3>();
  for (const part of String(text || "").split(/[;\n]+/)) {
    if (!part.trim()) continue;
    const m = part.trim().match(/^(\d+)\s*[:=]\s*(-?[0-9.]+)[\s,]+(-?[0-9.]+)[\s,]+(-?[0-9.]+)$/);
    if (!m) return `“${part.trim()}” is not a point and a move. Write them as “3: 0 0 1.5” (the point's number, then x y z in millimetres).`;
    const i = Number(m[1]);
    if (!(i >= 1 && i <= count)) return `There is no point ${i}: the curve has points 1 to ${count}.`;
    out.set(i, [Number(m[2]), Number(m[3]), Number(m[4])]);
  }
  return out;
}

/** The plane that fits points best: its normal is the direction the points spread least in. */
function fitPlane(pts: readonly Vec3[]): { origin: Vec3; normal: Vec3 } {
  const c = scale(pts.reduce((s, q) => add(s, q), [0, 0, 0] as Vec3), 1 / pts.length);
  // the normal that minimises the spread: start from the cross products of the spokes, then refine
  let n: Vec3 = [0, 0, 0];
  for (let i = 1; i < pts.length; i++) { const x = cross(sub(pts[i - 1], c), sub(pts[i], c)); n = add(n, dot(x, n) < 0 ? scale(x, -1) : x); }
  if (length(n) < 1e-12) n = [0, 0, 1];
  return { origin: c, normal: normalize(n) };
}

export default defineFeature<EditCurveParams>({
  type: "edit-curve",
  title: "Edit curve",
  hint: "Rebuild a curve through evenly spaced points, move the points, or flatten it onto a plane.",
  keywords: "edit curve control points approximate simplify rebuild planarize flatten move spline",
  icon: '<path d="M3 17c5-12 9 6 18-9"/><circle class="f" cx="3.5" cy="16.5" r="1.6"/><circle class="f" cx="9.5" cy="10.5" r="1.6"/><circle class="f" cx="14.5" cy="13.5" r="1.6"/><circle class="f" cx="20.5" cy="8.5" r="1.6"/><path class="t" d="M14.5 13.5v-6M12.8 9.2l1.7-1.7 1.7 1.7"/>',
  toolbarOrder: 64.8, toolbarSection: "reference", toolbarMenu: "Curve", toolbarKeep: 36,
  defaults: () => ({ curve: [], points: 6, moves: "", planar: false, freeEnds: false }),
  schema: [
    { key: "curve", label: "Curve", kind: "refs", of: ["edge"], single: true, datums: ["curve"], sketch: true },
    { key: "points", label: "Points", kind: "number", unit: "none", min: 2, max: 200, step: 1, hint: "How many points, evenly spaced along the curve, the new curve passes through." },
    { key: "moves", label: "Move points", kind: "text", hint: "A point's number (1 is the start) and how far to move it, as “3: 0 0 1.5; 5: 1 0 0” (x y z, millimetres)." },
    { key: "planar", label: "Flatten", kind: "boolean", hint: "Put every point on the plane that fits them best." },
    { key: "freeEnds", label: "Free ends", kind: "boolean", hint: "Let the ends leave in whatever direction is smoothest, instead of the original curve's." },
  ],

  evaluate(ctx: EvalContext, p: EditCurveParams) {
    const ref = Array.isArray(p.curve) ? p.curve[0] : p.curve;
    const curve = curveOf(ctx, ref as RefTarget, "curve");
    const n = Math.round(Number(p.points));
    if (!(n >= 2 && n <= 200)) throw ctx.fail("The number of points is from 2 to 200.");
    const moves = parseMoves(p.moves, n);
    if (typeof moves === "string") throw ctx.fail(moves);
    const a = curveEnd(ctx, curve, false), b = curveEnd(ctx, curve, true);
    const closed = length(sub(a.at, b.at)) < 1e-7;
    // a closed curve's points do not repeat its start
    let pts: Vec3[] = Array.from({ length: n }, (_, i) => alongCurve(ctx, curve, closed ? i / n : i / (n - 1)).at);
    if (p.planar) { const pl = fitPlane(pts); pts = pts.map((q) => sub(q, scale(pl.normal, dot(sub(q, pl.origin), pl.normal)))); }
    pts = pts.map((q, i) => (moves.has(i + 1) ? add(q, moves.get(i + 1)!) : q));
    if (closed) {
      if (n < 3) throw ctx.fail("A closed curve needs three or more points.");
      setCurve(ctx, [splineThrough(ctx, pts, { closed: true })]);
      return;
    }
    const keep = !p.freeEnds && !p.planar && n > 2;
    setCurve(ctx, [splineThrough(ctx, pts, keep ? { start: moves.has(1) ? null : scale(a.out, -1), end: moves.has(n) ? null : b.out } : {})]);
  },
});
