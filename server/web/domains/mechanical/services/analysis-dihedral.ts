// analysis-dihedral.ts — how two faces meet along the edge between them: the angle between their normals at
// points along the edge, and whether they bend alike across it (inspect/analysis.ts dihedralOf).
//
//   await kernel.call("analysis-dihedral", { edge: { body, name }, samples?: 16 })           one edge, with its points
//   await kernel.call("analysis-dihedral", { bodies?: [ids] })                                every edge, summarised
//   → one edge:  { edge, faces: [a, b], points, angle, curvatureGap, min, max, maxCurvatureGap, continuity, convex }
//   → all edges: { bodies: [{ body, rev, edges: [{ name, faces, min, max, continuity, convex }], counts: { sharp, tangent, curvature } }] }
//
// Angles in degrees: 0 where the faces meet smoothly.  continuity is "sharp", "tangent" (G1) or "curvature" (G2).
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { defineService } from "../kernel/service";
import { dihedralOf } from "../inspect/analysis";
import { facesOfEdge } from "../kernel/ops/shapes";
import { bodiesAsked } from "./_analysis";

export default defineService({
  name: "analysis-dihedral",
  run(ctx, args) {
    const a = (args || {}) as { edge?: { body?: string; name?: string }; body?: string; bodies?: string[] | null; samples?: number };
    const k = ctx.k;
    if (a.edge && a.edge.name) {
      const body = ctx.state.bodies.find((b) => b.id === a.edge!.body) || ctx.state.bodies.find((b) => b.topo.edges.some((e) => e.name === a.edge!.name));
      const e = body && body.topo.edges.find((x) => x.name === a.edge!.name);
      if (!body || !e) throw ctx.fail("That edge no longer exists.");
      const faces = facesOfEdge(k, body.topo.faces, e.shape);
      if (faces.length !== 2) throw ctx.fail("That edge is not between two faces.");
      return { edge: e.name, faces: faces.map((f) => f.name), ...dihedralOf(k, e.shape, faces[0].shape, faces[1].shape, typeof a.samples === "number" ? a.samples : 16) } as unknown as Json;
    }
    const bodies = bodiesAsked(ctx, a).map((body) => {
      const counts = { sharp: 0, tangent: 0, curvature: 0 };
      const edges = [];
      for (const e of body.topo.edges) {
        const faces = facesOfEdge(k, body.topo.faces, e.shape);
        if (faces.length !== 2) continue;   // a seam, or the free edge of a surface
        const d = dihedralOf(k, e.shape, faces[0].shape, faces[1].shape, 4);
        counts[d.continuity]++;
        edges.push({ name: e.name, faces: faces.map((f) => f.name), min: d.min, max: d.max, continuity: d.continuity, convex: d.convex });
      }
      return { body: body.id, rev: body.rev, edges, counts };
    });
    return { bodies } as unknown as Json;
  },
});
