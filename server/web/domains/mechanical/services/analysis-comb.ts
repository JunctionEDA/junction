// analysis-comb.ts — the curvature comb of a curve: points along an edge of a body or a reference curve, with
// the curvature and the direction of bending at each (inspect/analysis.ts combOf).
//
//   await kernel.call("analysis-comb", { edge: { body, name } } | { curve: "<feature id>" }, samples?: 64)
//   → { points, tangents, normals, curvature, distance, length, maxCurvature, minRadius }
//
// points, tangents and normals are x y z after x y z; curvature is 1/mm; distance is mm from the start.  A
// tooth of the comb runs from a point to point − normal × curvature × a scale the view chooses.
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { defineService } from "../kernel/service";
import { combOf } from "../inspect/analysis";

export default defineService({
  name: "analysis-comb",
  run(ctx, args) {
    const a = (args || {}) as { edge?: { body?: string; name?: string }; curve?: string; samples?: number };
    let shape = null;
    if (a.curve) {
      const d = ctx.state.datums && ctx.state.datums[a.curve];
      if (!d || d.kind !== "curve" || !d.shape) throw ctx.fail("That curve no longer exists.");
      shape = d.shape;
    } else if (a.edge && a.edge.name) {
      const body = ctx.state.bodies.find((b) => b.id === a.edge!.body) || ctx.state.bodies.find((b) => b.topo.edges.some((e) => e.name === a.edge!.name));
      const e = body && body.topo.edges.find((x) => x.name === a.edge!.name);
      if (!e) throw ctx.fail("That edge no longer exists.");
      shape = e.shape;
    } else throw ctx.fail("Give an edge ({ body, name }) or a curve (the id of the feature that made it).");
    return combOf(ctx.k, shape, typeof a.samples === "number" ? a.samples : 64) as unknown as Json;
  },
});
