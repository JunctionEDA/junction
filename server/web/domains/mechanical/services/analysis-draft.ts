// analysis-draft.ts — draft analysis: how far each face leans back from a pull direction, per face and per
// mesh vertex (inspect/analysis.ts draftOfMesh).
//
//   await kernel.call("analysis-draft", { bodies?: [ids], direction?: [x, y, z] | "z", angle?: degrees, values?: true })
//   → { direction, angle, bodies: [{ body, rev, faces: [{ name, min, max, class }], counts, values? }] }
//
// Degrees: positive faces the pull, 0 is a wall parallel to it, negative is an undercut.  `class` is "positive"
// / "negative" (the whole face leans at least `angle` that way), "low" (less than `angle` somewhere), "split"
// (both ways).  `values` (asked for with values: true) is a Float32Array, one number per vertex of the body's
// mesh at that `rev`, in the mesh's order: a vertex attribute for a shader.  A shader can also work the same
// number out itself: asin(dot(normal, direction)).
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { defineService } from "../kernel/service";
import { draftOfMesh } from "../inspect/analysis";
import { bodiesAsked, directionOf, meshOf } from "./_analysis";

export default defineService({
  name: "analysis-draft",
  run(ctx, args) {
    const a = (args || {}) as { body?: string; bodies?: string[] | null; direction?: unknown; angle?: number; values?: boolean };
    const direction = directionOf(ctx, a.direction), angle = typeof a.angle === "number" && a.angle > 0 ? a.angle : 0;
    const l = Math.hypot(direction[0], direction[1], direction[2]);
    const bodies = bodiesAsked(ctx, a).map((body) => {
      const r = draftOfMesh(meshOf(ctx, body), direction, angle);
      return { body: body.id, rev: body.rev, faces: r.faces, counts: r.counts, ...(a.values ? { values: r.values } : {}) };
    });
    return { direction: direction.map((v) => v / l), angle, bodies } as unknown as Json;
  },
});
