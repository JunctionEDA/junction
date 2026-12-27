// sm-finish.ts — Finish sheet metal model: the parts of a sheet metal model become ordinary parts.  Sheet metal
// features after it no longer change them; the flat pattern stays as it was at the finish.
//
// Before it lets go, it checks what a shop would send back (unless told not to): a flat pattern that overlaps
// itself (it cannot be cut from one sheet), a bend tighter than the sheet can take, a wall too short for the
// tool to hold beside its bend, and a hole so near a bend that bending will pull it out of round.  Each is a
// warning with the numbers; the finish itself still happens.
import { defineFeature } from "../core/feature";
import type { EvalContext } from "../kernel/types";
import { EXTRA, storeOf, type SMModel } from "../kernel/ops/sheetmetal";
import { flatPattern } from "../kernel/ops/sheetmetal-ops";
import { openModels, SM_SECTION } from "./_sm";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface FinishParams { [key: string]: any; models: string[]; check: boolean; minRadius: number; minFlange: number }

export default defineFeature<FinishParams>({
  type: "sm-finish",
  title: "Finish sheet metal",
  icon: '<path d="M3 17l6-3h12l-6 3zM3 17V9h12v8"/><path class="t" d="M14 6l2.5 2.5L21 4"/>',
  hint: "Finish a sheet metal model: its parts become ordinary parts",
  keywords: "finish sheet metal model done close",
  toolbarSection: SM_SECTION, toolbarOrder: 90, toolbarKeep: 38,
  defaults: () => ({ models: [], check: true, minRadius: 0.5, minFlange: 2.5 }),
  schema: [
    { key: "models", label: "Sheet metal models", kind: "features", types: ["sm-model"], hint: "Leave empty for every open model." },
    { key: "check", label: "Check for the shop", kind: "boolean", hint: "Warn when the flat pattern overlaps itself, a bend is too tight, a wall beside a bend is too short to hold, or a hole is too near a bend." },
    { key: "minRadius", label: "Least bend radius", kind: "number", unit: "none", min: 0, step: 0.1, hint: "× the thickness. A bend tighter than this is reported.", visible: (p) => p.check !== false },
    { key: "minFlange", label: "Least flange", kind: "number", unit: "none", min: 0, step: 0.5, hint: "× the thickness, plus the bend radius: a wall shorter than this beside a bend is reported, and a hole nearer a bend than this.", visible: (p) => p.check !== false },
  ],

  evaluate(ctx: EvalContext, p: FinishParams) {
    const open = openModels(ctx).filter((m) => !p.models || !p.models.length || p.models.includes(m.id));
    if (!open.length) throw ctx.fail("There is no open sheet metal model to finish.");
    const store = { ...storeOf(ctx) };
    for (const m of open) store[m.id] = { ...m, finished: true };
    ctx.setExtra(EXTRA, store);
    // (a finish made before the check existed has no `check`, and stays as quiet as it was)
    if (p.check !== true) return;
    const n = (v: number): number => Math.round(v * 100) / 100;
    for (const m of open) for (const note of shopCheck(ctx, m, p.minRadius ?? 0.5, p.minFlange ?? 2.5)) ctx.warn(note);
    const pieces = open.flatMap((m) => flatPattern(ctx.k, m, ctx.own).map((x) => `${m.name}${Object.keys(m.roots).length + (m.rolls || []).length > 1 ? ` (${x.root})` : ""} ${n(x.bbox[2] - x.bbox[0])} × ${n(x.bbox[3] - x.bbox[1])} mm, ${x.bends.length} ${x.bends.length === 1 ? "bend" : "bends"}`));
    ctx.info(`Flat ${pieces.length === 1 ? "pattern" : "patterns"}: ${pieces.join("; ")}.`);
  },
});

/** What a shop would send a sheet metal model back for. */
export function shopCheck(ctx: EvalContext, m: SMModel, minRadius: number, minFlange: number): string[] {
  const k = ctx.k, oc = ctx.oc as any, t = m.thickness, out: string[] = [], n = (v: number): number => Math.round(v * 100) / 100;
  for (const piece of flatPattern(k, m, ctx.own)) if (piece.overlap > 0) out.push(`The flat pattern of ${m.name} overlaps itself by ${n(piece.overlap)} mm²: it cannot be cut from one sheet. Shorten a flange, mitre the flanges that meet, or rip the part in two.`);
  const tight = m.bends.filter((b) => b.radius < minRadius * t - 1e-9);
  if (tight.length) out.push(`${tight.length} ${tight.length === 1 ? "bend has" : "bends have"} an inside radius under ${n(minRadius)} × the thickness (${n(minRadius * t)} mm): ${tight.slice(0, 6).map((b) => `${b.id} (${n(b.radius)} mm)`).join(", ")}. The sheet may crack there.`);
  for (const b of m.bends) {
    // (a rolled wall's radius is not a press brake's: what must be held is judged by the model's bend radius at most)
    const need = Math.min(b.radius, m.radius) + minFlange * t;
    for (const s of [b.a, b.b]) {
      if (!s) continue;
      const w = m.walls.find((x) => x.id === s.wall);
      if (!w) continue;
      const L = Math.hypot(s.p1[0] - s.p0[0], s.p1[1] - s.p0[1]) || 1, d = [(s.p1[0] - s.p0[0]) / L, (s.p1[1] - s.p0[1]) / L], inw = [-d[1], d[0]];
      // how far the wall reaches from the bend line, and how near its nearest hole comes
      let reach = 0, hole = Infinity;
      const outer = oc.BRepTools.OuterWire(oc.TopoDS.Face(w.face));
      for (const wire of k.sub(w.face, "wire")) {
        const isOuter = wire.IsSame(outer);
        for (const v of k.sub(wire, "vertex")) {
          const q = k.vertexPoint(v), along = (q[0] - s.p0[0]) * d[0] + (q[1] - s.p0[1]) * d[1], off = (q[0] - s.p0[0]) * inw[0] + (q[1] - s.p0[1]) * inw[1];
          if (isOuter) reach = Math.max(reach, off);
          else if (along > -1e-6 && along < L + 1e-6) hole = Math.min(hole, off);
        }
        if (!isOuter) for (const e of k.sub(wire, "edge")) {
          // a round hole has one vertex: measure to its rim
          const ad = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(e));
          try {
            if (ad.GetType() !== oc.GeomAbs_CurveType.GeomAbs_Circle) continue;
            const c = ad.Circle(), loc = c.Location(), cx = loc.X(), cy = loc.Y(), r = c.Radius();
            loc.delete(); c.delete();
            const along = (cx - s.p0[0]) * d[0] + (cy - s.p0[1]) * d[1];
            if (along > -r && along < L + r) hole = Math.min(hole, (cx - s.p0[0]) * inw[0] + (cy - s.p0[1]) * inw[1] - r);
          } finally { ad.delete(); }
        }
      }
      outer.delete();
      if (reach > 0.03 && reach < need - 1e-6) out.push(`The wall ${w.id} is ${n(reach)} mm long beside the bend ${b.id}: under the bend radius + ${n(minFlange)} × the thickness (${n(need)} mm), which a press brake needs to hold it.`);
      if (hole < need - 1e-6 && hole > -1e-6) out.push(`A hole in the wall ${w.id} is ${n(hole)} mm from the bend ${b.id}: nearer than the bend radius + ${n(minFlange)} × the thickness (${n(need)} mm), so bending will pull it out of shape. Move it, or add a relief.`);
    }
  }
  return Array.from(new Set(out)).slice(0, 12);
}
