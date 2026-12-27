// analysis-thickness.ts — wall thickness: how much material is behind each point of the surface, straight in
// along its normal (inspect/analysis.ts thicknessOfMesh).
//
//   await kernel.call("analysis-thickness", { bodies?: [ids], values?: true, budget?: number })
//   → { bodies: [{ body, rev, min, at, face, sampled, of, values? }] }
//
// Millimetres.  `values` is a Float32Array, one number per vertex of the body's mesh at that `rev` (NaN where a
// vertex was not measured: a big mesh is sampled, `sampled` of `of` vertices).  Measured on the mesh, so it is
// good to about the mesh's chord tolerance.
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { defineService } from "../kernel/service";
import { thicknessOfMesh } from "../inspect/analysis";
import { bodiesAsked, meshOf } from "./_analysis";

export default defineService({
  name: "analysis-thickness",
  run(ctx, args) {
    const a = (args || {}) as { body?: string; bodies?: string[] | null; values?: boolean; budget?: number };
    const bodies = bodiesAsked(ctx, a).filter((b) => !b.sheet).map((body) => {
      const r = thicknessOfMesh(meshOf(ctx, body), typeof a.budget === "number" && a.budget > 0 ? a.budget : undefined);
      return { body: body.id, rev: body.rev, min: r.min, at: r.at, face: r.face, sampled: r.sampled, of: r.of, ...(a.values ? { values: r.values } : {}) };
    });
    return { bodies } as unknown as Json;
  },
});
