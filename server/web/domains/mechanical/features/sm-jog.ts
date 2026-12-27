// sm-jog.ts — Jog: step a flat sheet metal wall along a sketch line drawn across it.  Two bends, one up and one
// back down, the same angle and radius, leave the far side of the wall parallel to where it was, `offset` away.
// The sheet keeps its length: the flat pattern is the wall as it was, with two bend lines on it.
//
// With bends of angle a and mid-sheet radius R (inside radius + half the thickness), the flat between the two
// bends is (offset − 2·R·(1 − cos a)) / sin a long; an offset smaller than 2·R·(1 − cos a) cannot be made.
import { defineFeature } from "../core/feature";
import type { Vec2 } from "../core/geometry";
import type { EvalContext } from "../kernel/types";
import { commit, minv, mpt, placements, rad } from "../kernel/ops/sheetmetal";
import { bendAlong } from "../kernel/ops/sheetmetal-ops";
import type { RefTarget } from "./_refs";
import { bendFields, kOf, pickedLines, radiusOf, SM_SECTION, wallAtPoint } from "./_sm";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface JogParams { [key: string]: any; line: RefTarget[]; offset: number; angle: number; flip: boolean; fixed: "larger" | "left" | "right"; useModelRadius: boolean; radius: number; useModelK: boolean; kFactor: number }

export default defineFeature<JogParams>({
  type: "sm-jog",
  title: "Jog",
  icon: '<path d="M3 17h7l4-10h7"/><path class="t" d="M10 21v-8M14 11V3"/>',
  hint: "Step a sheet metal wall along a sketch line: two opposite bends that leave the far side parallel, an offset away",
  keywords: "jog joggle step offset z bend two bends sheet metal",
  toolbarSection: SM_SECTION, toolbarOrder: 24.5, toolbarKeep: 46,
  defaults: () => ({ line: [], offset: 5, angle: 90, flip: false, fixed: "larger", useModelRadius: true, radius: 1, useModelK: true, kFactor: 0.45 }),
  schema: [
    { key: "line", label: "Jog line", kind: "refs", of: ["edge"], sketch: true, single: false, hint: "A sketch line across a wall, on one of its faces: where the first bend is centred." },
    { key: "offset", label: "Offset", kind: "number", unit: "mm", min: 0.01, step: 1, hint: "How far the far side is moved, face to the same face. At least 2 × (bend radius + half the thickness) × (1 − cos angle)." },
    { key: "angle", label: "Angle", kind: "number", unit: "deg", min: 1, max: 135, step: 5, hint: "Of both bends." },
    { key: "flip", label: "Opposite direction", kind: "boolean" },
    { key: "fixed", label: "Fixed side", kind: "enum", options: [{ value: "larger", label: "The larger side" }, { value: "left", label: "Left of the line" }, { value: "right", label: "Right of the line" }] },
    ...bendFields,
  ],

  evaluate(ctx: EvalContext, p: JogParams) {
    const lines = pickedLines(ctx, p.line);
    if (lines.length !== 1) throw ctx.fail("Pick one sketch line across a wall.");
    const [a, b] = lines[0];
    const hit = wallAtPoint(ctx, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]);
    const m = hit.model, W = minv(placements(m).mat.get(hit.wall.id)!);
    const u = mpt(W, a), v = mpt(W, b);
    const sign = (hit.top ? 1 : -1) * (p.flip ? -1 : 1);
    const deg = Math.max(1, Math.min(135, p.angle || 90)), th = rad(deg), r = radiusOf(m, p), kf = kOf(m, p), t = m.thickness;
    if (!(p.offset > 0)) throw ctx.fail("The offset must be more than zero.");
    const least = 2 * (r + t / 2) * (1 - Math.cos(th)), between = (p.offset - least) / Math.sin(th);
    if (between < -1e-9) throw ctx.fail(`An offset of ${p.offset} mm is too small for two ${deg}° bends of radius ${r} mm in ${t} mm sheet: the least is ${(Math.ceil(least * 1000) / 1000).toFixed(3)} mm. Make the offset larger, or the angle or the radius smaller.`);
    const ba = th * (r + kf * t);
    // the first bend, centred on the line
    const first = bendAlong(ctx.k, m, hit.wall.id, [u[0], u[1]], [v[0], v[1]], sign * deg, r, kf, p.fixed === "left" ? true : p.fixed === "right" ? false : null, ctx.feature.id, ctx.own);
    // the second, on the side that moved: its centre line lies a flat and one bend allowance further on
    const bend = first.bends[first.bends.length - 1], s = bend.b!;
    const L = Math.hypot(s.p1[0] - s.p0[0], s.p1[1] - s.p0[1]) || 1, d: Vec2 = [(s.p1[0] - s.p0[0]) / L, (s.p1[1] - s.p0[1]) / L], inward: Vec2 = [-d[1], d[0]];
    const by = Math.max(between, 0) + ba / 2;
    const u2: Vec2 = [s.p0[0] + inward[0] * by, s.p0[1] + inward[1] * by], v2: Vec2 = [s.p1[0] + inward[0] * by, s.p1[1] + inward[1] * by];
    let out;
    try { out = bendAlong(ctx.k, first, s.wall, u2, v2, -sign * deg, r, kf, false, ctx.feature.id, ctx.own); }
    catch (e) { if (e instanceof Error && e.name === "FeatureError") throw ctx.fail(`The jog does not fit on the wall: its second bend, ${(Math.round((by + ba / 2) * 100) / 100)} mm past the line, runs off it. Move the line, or make the offset smaller.`); throw e; }
    commit(ctx, out);
  },
});
