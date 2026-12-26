// sm-joint.ts — Make joint: join two walls of a sheet metal part that meet along an edge, with a bend or a rip.
//
// What to pick: one straight edge of each of the two walls, the two that run side by side along the corner
// where the walls meet (an edge on either face of the sheet will do, and so will the thin edge face between
// them).  Or pick one, and the wall beside it is found.  Edges of a bend are not edges of a wall.
//
// The walls need not touch.  Walls left apart by a rip (the model's minimal gap, and the corner a bend used to
// fill) are first grown, or cut back, to the line where their faces meet, and joined there; so Make joint puts
// back what Rip or Modify joint took out.  Walls further apart than a few bend radii are refused.
import { defineFeature } from "../core/feature";
import type { GeomRef, Vec2, Vec3 } from "../core/geometry";
import type { EvalContext } from "../kernel/types";
import { commit, minv, mpt, mvec, placements, poly2, sideAt, straightEdges, wallOf, type Side, type SMModel } from "../kernel/ops/sheetmetal";
import { cutWall, growWall, joinBend, ripTrim, touching } from "../kernel/ops/sheetmetal-ops";
import { bendFields, kOf, radiusOf, sideOfPick, SM_SECTION, wallPicks } from "./_sm";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface JointParams { [key: string]: any; edges: GeomRef[]; jointType: "bend" | "rip"; useModelRadius: boolean; radius: number; useModelK: boolean; kFactor: number }

const cross3 = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * Bring two walls that nearly meet to the line where their planes cross: each wall's edge is moved out (the
 * wall grown) or in (cut back) to that line.  Returns the model and the two edges on the line, or null when the
 * walls are parallel, the edges do not run along that line, or they are more than `reach` from it.
 */
function closeUp(ctx: EvalContext, m0: SMModel, sa: Side, sb: Side, reach: number): { m: SMModel; a: Side; b: Side; moved: number } | null {
  const k = ctx.k, { mat } = placements(m0);
  const WA = mat.get(sa.wall)!, WB = mat.get(sb.wall)!;
  const oA = mpt(WA, [0, 0, 0]), nA = mvec(WA, [0, 0, 1]), oB = mpt(WB, [0, 0, 0]), nB = mvec(WB, [0, 0, 1]);
  const dir = cross3(nA, nB), l2 = dot3(dir, dir);
  if (l2 < 1e-9) return null;   // the walls are parallel: no line to meet on
  // a point on both planes
  const hA = dot3(nA, oA), hB = dot3(nB, oB), c = dot3(nA, nB), den = 1 - c * c;
  const ca = (hA - hB * c) / den, cb = (hB - hA * c) / den;
  const P: Vec3 = [nA[0] * ca + nB[0] * cb, nA[1] * ca + nB[1] * cb, nA[2] * ca + nB[2] * cb];
  let m = m0, moved = 0;
  const bring = (s: Side, W: number[]): Side | null => {
    const inv = minv(W), p = mpt(inv, P), q = mpt(inv, [P[0] + dir[0], P[1] + dir[1], P[2] + dir[2]]);
    const L = Math.hypot(s.p1[0] - s.p0[0], s.p1[1] - s.p0[1]) || 1, d: Vec2 = [(s.p1[0] - s.p0[0]) / L, (s.p1[1] - s.p0[1]) / L];
    const ll = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
    if (Math.abs(d[0] * (q[1] - p[1]) - d[1] * (q[0] - p[0])) / ll > 1e-3) return null;   // the edge does not run along the line
    const out: Vec2 = [d[1], -d[0]];   // away from the wall, which is on the edge's left
    const by = (p[0] - s.p0[0]) * out[0] + (p[1] - s.p0[1]) * out[1];
    if (Math.abs(by) > reach) return null;
    const at = (base: Vec2, o: number): Vec2 => [base[0] + out[0] * o, base[1] + out[1] * o];
    // (outlines run anticlockwise, as the walls' own do: a strip drawn the other way round does not merge with its wall)
    if (by > 1e-6) m = growWall(k, m, s.wall, poly2(k, [at(s.p0, by), at(s.p1, by), at(s.p1, -1e-4), at(s.p0, -1e-4)], ctx.own), ctx.own);
    else if (by < -1e-6) { const box = [at(s.p0, 1e-4), at(s.p1, 1e-4), at(s.p1, by), at(s.p0, by)]; m = cutWall(k, m, s.wall, poly2(k, box, ctx.own), box, ctx.own); }
    moved = Math.max(moved, Math.abs(by));
    return { wall: s.wall, p0: at(s.p0, by), p1: at(s.p1, by) };
  };
  const a = bring(sa, WA), b = a && bring(sb, WB);
  return a && b ? { m, a, b, moved } : null;
}

export default defineFeature<JointParams>({
  type: "sm-joint",
  title: "Make joint",
  icon: '<path class="f" d="M4 19V8h3v8h10v3z"/><path d="M4 19V8h3v8M7 16h10v3H4"/><path class="t" d="M7 16a3 3 0 0 0 0 0"/>',
  hint: "Join two sheet metal walls that meet with a bend or a rip",
  keywords: "make joint bend rip join walls sheet metal",
  toolbarSection: SM_SECTION, toolbarOrder: 30, toolbarMenu: "Make joint", toolbarKeep: 46,
  defaults: () => ({ edges: [], jointType: "bend", useModelRadius: true, radius: 1, useModelK: true, kFactor: 0.45 }),
  schema: [
    { key: "edges", label: "Edges", kind: "refs", of: ["edge", "face"], hint: "One straight edge of each of the two walls, the two that run side by side along the corner where the walls meet (or nearly meet, after a rip): on either face of the sheet, or the thin edge face between. Pick only one and the wall beside it is found. Not the edges of a bend." },
    { key: "jointType", label: "Joint", kind: "enum", options: [{ value: "bend", label: "Bend" }, { value: "rip", label: "Rip" }] },
    ...bendFields.map((f) => ({ ...f, visible: (p: any) => p.jointType !== "rip" && (!f.visible || f.visible(p)) })),
  ],

  evaluate(ctx: EvalContext, p: JointParams) {
    const { model, picks } = wallPicks(ctx, p.edges, "Pick the edges where two walls meet: one straight edge of each wall, side by side along the corner.");
    if (picks.some((x) => !x.edge)) throw ctx.fail("Pick edges of walls (or their thin edge faces), not their flat faces.");
    if (picks.length > 2) throw ctx.fail("Pick one edge of each of the two walls: two edges, or one for the wall beside it to be found.");
    const k = ctx.k, sa = sideOfPick(ctx, model, picks[0]);
    const reach = 4 * (Math.max(model.radius, radiusOf(model, p)) + model.thickness) + model.gap;
    const make = (m: SMModel, a: Side, b: Side): SMModel => (p.jointType === "rip" ? ripTrim(k, m, a, b, model.gap, ctx.own) : joinBend(k, m, a, b, radiusOf(model, p), kOf(model, p), ctx.feature.id, ctx.own));
    /** Join at two edges: as they are when they already lie on one line, else closed up to the line where the walls' planes cross. */
    const join = (b: Side): SMModel => {
      if (touching(k, model, sa, b)) return make(model, sa, b);
      const near = closeUp(ctx, model, sa, b, reach);
      if (!near) throw ctx.fail(`Those two edges do not run along the corner where the two walls meet (or are more than ${Math.round(reach * 10) / 10} mm from it). Pick one straight edge of each wall, the two that lie side by side along the corner.`);
      return make(near.m, near.a, near.b);
    };
    if (picks[1]) {
      const sb = sideOfPick(ctx, model, picks[1]);
      if (sb.wall === sa.wall) throw ctx.fail("Both edges are on one wall. Pick one edge of each of the two walls to join.");
      commit(ctx, join(sb));
      return;
    }
    // one edge picked: the edges of the other walls that could meet it, the nearest first
    const found: { m: SMModel; moved: number }[] = [];
    let why: Error | null = null;
    for (const w of model.walls) {
      if (w.id === sa.wall) continue;
      for (const [a, b] of straightEdges(k, w.face)) {
        const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (L < 1e-4) continue;
        const s = sideAt(k, wallOf(model, w.id), [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], [(b[0] - a[0]) / L, (b[1] - a[1]) / L]);
        if (!s) continue;
        try {
          if (touching(k, model, sa, s)) { found.push({ m: make(model, sa, s), moved: 0 }); continue; }
          const near = closeUp(ctx, model, sa, s, reach);
          if (near && touching(k, near.m, near.a, near.b)) found.push({ m: make(near.m, near.a, near.b), moved: near.moved });
        } catch (e) { if (!(e instanceof Error) || e.name !== "FeatureError") throw e; why = why || e; }
      }
    }
    if (!found.length) throw ctx.fail(why ? why.message : "No other wall meets that edge. Pick one edge of each of the two walls, side by side along the corner.");
    found.sort((x, y) => x.moved - y.moved);
    commit(ctx, found[0].m);
  },
});
