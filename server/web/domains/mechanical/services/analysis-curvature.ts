// analysis-curvature.ts — surface curvature: Gaussian and mean curvature and the tightest radius of every
// face, and one of them per mesh vertex (inspect/analysis.ts curvatureOf).
//
//   await kernel.call("analysis-curvature", { bodies?: [ids], kind?: "gaussian" | "mean" | "max" | "min" | "radius", values?: true })
//   → { kind, bodies: [{ body, rev, faces: [{ name, type, gaussian: [min, max], mean: [min, max], minRadius, at }],
//                        minRadius, at, face, values? }] }
//
// Gaussian in 1/mm², mean, max and min in 1/mm, radius in mm.  Positive where the surface bulges out of the
// material.  `values` is a Float32Array of `kind`, one number per vertex of the body's mesh at that `rev`
// (NaN at a pole or an apex; a radius is Infinity on a flat face).
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { defineService } from "../kernel/service";
import { curvatureOf, type CurvatureKind } from "../inspect/analysis";
import { bodiesAsked, meshOf } from "./_analysis";

const KINDS: CurvatureKind[] = ["gaussian", "mean", "max", "min", "radius"];

export default defineService({
  name: "analysis-curvature",
  run(ctx, args) {
    const a = (args || {}) as { body?: string; bodies?: string[] | null; kind?: string; values?: boolean };
    const kind = (a.kind || "gaussian") as CurvatureKind;
    if (!KINDS.includes(kind)) throw ctx.fail(`kind is one of ${KINDS.join(", ")}.`);
    const bodies = bodiesAsked(ctx, a).map((body) => {
      const r = curvatureOf(ctx.k, body.topo.faces, meshOf(ctx, body), kind);
      return { body: body.id, rev: body.rev, faces: r.faces, minRadius: r.minRadius, at: r.at, face: r.face, ...(a.values ? { values: r.values } : {}) };
    });
    return { kind, bodies } as unknown as Json;
  },
});
