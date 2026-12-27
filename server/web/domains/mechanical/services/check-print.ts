// check-print.ts — the "check-print" service: is a body printable, and which way up?  Overhangs against the build
// direction, flat spans, the support it would need, thin walls, small holes, what rests on the bed, the
// printer's volume, the best way up, and the gaps between bodies for a print-in-place assembly
// (services/_manufacture.ts printCheck).
//
//   await kernel.call("check-print", { bodies?: [ids], direction?: [x, y, z] | "z", max_overhang?, max_bridge?, nozzle?,
//                                      min_wall?, min_hole?, printer?: [x, y, z], min_clearance?, orient?, values?: true })
//   → { direction, limits, bodies: [{ body, rev, faces: [{ name, kind, area, max_angle, span?, at }], overhang_area,
//       support_volume, bed_area, longest_bridge, size, fits, min_wall, min_wall_at, small_holes, orientations,
//       findings: [{ kind, severity, text, face?, at?, value?, limit? }], values? }],
//       clearances: [{ a, b, distance, at }], findings }
//
// Millimetres and degrees.  `values` (asked for with values: true) is a Float32Array, one number per vertex of the
// body's mesh at that `rev`, in the mesh's order: the degrees the surface leans past upright looking down (0 where
// nothing is needed under it, 90 for a ceiling), for a shader.  `findings` at the top are those between bodies.
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { defineService } from "../kernel/service";
import { bodiesAsked, directionOf, meshOf } from "./_analysis";
import { printCheck, type Finding, type PrintOptions } from "./_manufacture";
import { minDistance } from "./_measure-kernel";

export default defineService({
  name: "check-print",
  run(ctx, args) {
    const a = (args || {}) as PrintOptions & { body?: string; bodies?: string[] | null; values?: boolean; min_clearance?: number; direction?: unknown };
    const direction = directionOf(ctx, a.direction);
    const asked = bodiesAsked(ctx, a).filter((b) => !b.sheet);
    const bodies = asked.map((body) => {
      const { values, ...r } = printCheck(meshOf(ctx, body), { ...a, direction });
      return { body: body.id, rev: body.rev, ...r, ...(a.values ? { values } : {}) };
    });
    // print-in-place: bodies printed together must stay apart, or they fuse
    const gap = typeof a.min_clearance === "number" && a.min_clearance > 0 ? a.min_clearance : 0.3;
    const clearances: { a: string; b: string; distance: number; at: number[] }[] = [], findings: Finding[] = [];
    for (let i = 0; i < asked.length && clearances.length < 40; i++) for (let j = i + 1; j < asked.length && clearances.length < 40; j++) {
      const d = minDistance(ctx.k, asked[i].shape, asked[j].shape);
      if (!d || d.distance > 5) continue;
      const row = { a: asked[i].id, b: asked[j].id, distance: Math.round(d.distance * 1e3) / 1e3, at: d.a.map((v) => Math.round(v * 1e3) / 1e3) };
      clearances.push(row);
      if (row.distance < gap - 1e-9) findings.push({ kind: "clearance", severity: "problem", at: row.at as [number, number, number], value: row.distance, limit: gap, text: `${asked[i].name} and ${asked[j].name} are ${row.distance} mm apart near [${row.at.join(", ")}]: printed together they fuse under ${gap} mm.` });
    }
    return { direction: bodies[0] ? bodies[0].direction : direction, limits: bodies[0] ? bodies[0].limits : null, bodies, clearances, findings } as unknown as Json;
  },
});
