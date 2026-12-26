// fillet.ts — the Fillet feature: round edges with a constant radius.  Pick edges, or faces to round every
// edge around them.  A chain of edges that meet smoothly (tangent) is rounded as one: picking one edge of a
// rounded outline rounds the whole outline.  The size is a radius, or (Onshape's "Width" measurement) the width
// of the rounding across the edge, from one face to the other: each edge then gets the radius that gives that
// width at its middle, from the angle between its two faces.
//
// Beyond that (kernel/ops/blend-sections.ts): a full round (the face between two side faces becomes a rounding
// that touches all three), a conic or curvature-continuous cross section, two radii, a rounding over part of
// an edge, and a rounding that stops at the picked edges instead of running on along tangent ones.
//
// Names: the faces the body had keep their names; each rounding face is `<id>:from(<the edge's name>)`, and a
// blend at a corner where several fillets meet is `<id>:from(<the vertex's name>)`.
import { defineFeature } from "../core/feature";
import { dot, type GeomRef } from "../core/geometry";
import type { EvalContext, Shape } from "../kernel/types";
import { edgesByBody } from "../kernel/ops/edges";
import { normalAt } from "../kernel/ops/cells";
import { facesOfEdge } from "../kernel/ops/shapes";
import { fullRound, sectionBlend, tangentChain, type BlendSection } from "../kernel/ops/blend-sections";
import { facesByBody } from "./delete-face";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface FilletParams {
  [key: string]: any; edges: GeomRef[]; measure?: "radius" | "width"; radius: number; width?: number;
  /** "full": a full round between `side1` and `side2` in place of `centre` */
  type?: "edge" | "full"; side1?: GeomRef[]; centre?: GeomRef[]; side2?: GeomRef[];
  /** the cross section; `rho` shapes a conic one */
  section?: BlendSection; rho?: number;
  /** a second radius for the other face of each edge */
  asymmetric?: boolean; radius2?: number; flip?: boolean;
  /** false: only the picked edges, not the edges that run on smoothly from them */
  propagate?: boolean;
  /** round only the stretch from `partialStart` to `partialEnd` (percent of each chain's length) */
  partial?: boolean; partialStart?: number; partialEnd?: number;
}

const isFull = (p: { [key: string]: any }): boolean => p.type === "full";
/** Whether the kernel's own builder cannot make what is asked, so the rounding is built section by section. */
const bySections = (p: { [key: string]: any }): boolean => (!!p.section && p.section !== "circular") || !!p.asymmetric || p.propagate === false || !!p.partial;

export default defineFeature<FilletParams>({
  type: "fillet",
  title: "Fillet",
  icon: '<path class="f" d="M4 20v-8a8 8 0 0 1 8-8h8v16z"/><path d="M4 20v-8a8 8 0 0 1 8-8h8M4 20h16V4"/><path class="d t" d="M4 11V4h7"/>',
  toolbarOrder: 30, toolbarSection: "modify", toolbarMenu: "Fillet", toolbarKeep: 94,
  defaults: () => ({ type: "edge", edges: [], measure: "radius", radius: 1, width: 1.5, section: "circular", rho: 0.5, asymmetric: false, radius2: 2, flip: false, propagate: true, partial: false, partialStart: 0, partialEnd: 100, side1: [], centre: [], side2: [] }),
  schema: [
    { key: "type", label: "Type", kind: "enum", options: [{ value: "edge", label: "Edge" }, { value: "full", label: "Full round" }], hint: "Full round: the face between two side faces becomes a rounding that touches all three. Its radius follows from the faces." },
    { key: "edges", label: "Edges or faces", kind: "refs", of: ["edge", "face"], hint: "A face rounds every edge around it.", visible: (p) => !isFull(p) },
    { key: "side1", label: "Side faces", kind: "refs", of: ["face"], hint: "The face on one side of the centre face.", visible: isFull },
    { key: "centre", label: "Centre faces", kind: "refs", of: ["face"], hint: "The face the rounding replaces.", visible: isFull },
    { key: "side2", label: "Opposite side faces", kind: "refs", of: ["face"], hint: "The face on the other side of the centre face.", visible: isFull },
    { key: "measure", label: "Measurement", kind: "enum", options: [{ value: "radius", label: "Radius" }, { value: "width", label: "Width" }], visible: (p) => !isFull(p) && !bySections(p) },
    { key: "radius", label: "Radius", kind: "number", unit: "mm", min: 0.001, step: 0.5, visible: (p) => !isFull(p) && (p.measure !== "width" || bySections(p)) },
    { key: "width", label: "Width", kind: "number", unit: "mm", min: 0.001, step: 0.5, hint: "Across the rounding, from where it leaves one face to where it meets the other.", visible: (p) => !isFull(p) && p.measure === "width" && !bySections(p) },
    { key: "section", label: "Cross section", kind: "enum", options: [{ value: "circular", label: "Circular" }, { value: "conic", label: "Conic" }, { value: "curvature", label: "Curvature" }], hint: "Conic: an ellipse, parabola or hyperbola by rho. Curvature: the rounding leaves flat faces with no jump in curvature. Both leave the faces where a circular rounding of the radius would.", visible: (p) => !isFull(p) },
    { key: "rho", label: "Rho", kind: "number", unit: "none", min: 0.05, max: 0.95, step: 0.05, hint: "Below 0.5 an ellipse, 0.5 a parabola, above 0.5 a hyperbola: the higher, the sharper the corner stays.", visible: (p) => !isFull(p) && p.section === "conic" },
    { key: "asymmetric", label: "Asymmetric", kind: "boolean", hint: "A second radius for the other face of each edge.", visible: (p) => !isFull(p) },
    { key: "radius2", label: "Second radius", kind: "number", unit: "mm", min: 0.001, step: 0.5, visible: (p) => !isFull(p) && !!p.asymmetric },
    { key: "flip", label: "Swap the radii", kind: "boolean", visible: (p) => !isFull(p) && !!p.asymmetric },
    { key: "propagate", label: "Tangent propagation", kind: "boolean", hint: "On: edges that run on smoothly from a picked edge are rounded with it. Off: only the picked edges.", visible: (p) => !isFull(p) },
    { key: "partial", label: "Partial", kind: "boolean", hint: "Round only a stretch of each edge.", visible: (p) => !isFull(p) },
    { key: "partialStart", label: "From (%)", kind: "number", unit: "none", min: 0, max: 100, step: 5, hint: "Where the rounding starts, as a percentage of the edge's length.", visible: (p) => !isFull(p) && !!p.partial },
    { key: "partialEnd", label: "To (%)", kind: "number", unit: "none", min: 0, max: 100, step: 5, visible: (p) => !isFull(p) && !!p.partial },
  ],

  evaluate(ctx: EvalContext, p: FilletParams) {
    const oc = ctx.oc as any, k = ctx.k, id = ctx.feature.id;
    if (isFull(p)) {
      const c = facesByBody(ctx, p.centre, "the rounding replaces");
      for (const [body, centre] of c) {
        const own = (refs: GeomRef[] | undefined, what: string) => { const m = facesByBody(ctx, refs, what).get(body); if (!m) throw ctx.fail(`Pick ${what} on the same part as the centre face.`); return m; };
        const r = fullRound(ctx, body, own(p.side1, "the side faces"), centre, own(p.side2, "the opposite side faces"));
        ctx.replaceBody(body, r.shape, r.names);
      }
      return;
    }
    if (!p.edges || !p.edges.length) throw ctx.fail("Pick the edges to round.");
    if (bySections(p)) {
      if (!(p.radius > 0)) throw ctx.fail("The radius must be more than zero.");
      if (p.asymmetric && !(Number(p.radius2) > 0)) throw ctx.fail("The second radius must be more than zero.");
      const section: BlendSection = p.section === "conic" || p.section === "curvature" ? p.section : "circular";
      if (section === "conic" && !(Number(p.rho) > 0 && Number(p.rho) < 1)) throw ctx.fail("Rho must be more than 0 and less than 1.");
      for (const [body, edges] of edgesByBody(ctx, p.edges)) {
        const list = p.propagate === false ? edges : tangentChain(ctx, body, edges);
        const r = sectionBlend(ctx, body, list, { section, radius: p.radius, radius2: p.asymmetric ? Number(p.radius2) : null, flip: !!p.flip, rho: Number(p.rho), from: p.partial ? Number(p.partialStart ?? 0) / 100 : 0, to: p.partial ? Number(p.partialEnd ?? 100) / 100 : 1 });
        ctx.replaceBody(body, r.shape, r.names);
      }
      return;
    }
    const byWidth = p.measure === "width";
    if (byWidth ? !(Number(p.width) > 0) : !(p.radius > 0)) throw ctx.fail(`The ${byWidth ? "width" : "radius"} must be more than zero.`);
    for (const [body, edges] of edgesByBody(ctx, p.edges)) {
      const mk = ctx.own(new oc.BRepFilletAPI_MakeFillet(body.shape, oc.ChFi3d_FilletShape.ChFi3d_Rational));
      for (const e of edges) mk.Add(byWidth ? radiusForWidth(ctx, body.topo.faces, e.shape, Number(p.width)) : p.radius, oc.TopoDS.Edge(e.shape));
      try { mk.Build(ctx.tmp(new oc.Message_ProgressRange())); } catch (x) { throw ctx.fail(`The fillet could not be built (${k.describe(x)}). Try a smaller radius.`); }
      if (!mk.IsDone()) throw ctx.fail(`The fillet on ${body.name} could not be built. Try a smaller radius, or fewer edges at once.`);
      const shape: Shape = ctx.own(mk.Shape());
      const solids = k.solids(shape);
      if (solids.length !== 1) throw ctx.fail("The fillet left a broken solid. Try a smaller radius.");
      const names = k.carryNames(shape, mk, body.topo.faces, id, [...edges, ...body.topo.vertices]);
      ctx.replaceBody(body, solids[0], names);
    }
  },
});

/** The radius that rounds an edge `width` across: the arc turns through the angle between the faces' normals. */
function radiusForWidth(ctx: EvalContext, faces: Parameters<typeof facesOfEdge>[1], edge: Shape, width: number): number {
  const oc = ctx.oc as any, k = ctx.k;
  const around = facesOfEdge(k, faces, edge);
  if (around.length < 2) throw ctx.fail("An edge to round does not lie between two faces.");
  const ad = ctx.tmp(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge)));
  const mid = ctx.tmp(ad.Value((ad.FirstParameter() + ad.LastParameter()) / 2));
  const n = around.slice(0, 2).map((f) => {
    const surface = oc.BRep_Tool.Surface(oc.TopoDS.Face(f.shape));
    const pr = ctx.tmp(new oc.GeomAPI_ProjectPointOnSurf(mid, surface, oc.Extrema_ExtAlgo.Extrema_ExtAlgo_Grad));
    if (!pr.NbPoints()) throw ctx.fail("The width of a rounding could not be measured on an edge.");
    const uv = pr.LowerDistanceParameters(0, 0);
    return normalAt(ctx, f.shape, [uv.U, uv.V]);
  });
  const turn = Math.acos(Math.max(-1, Math.min(1, dot(n[0], n[1]))));
  if (turn < 1e-3) throw ctx.fail("An edge to round is between faces that meet smoothly: it has no width to measure.");
  return width / (2 * Math.sin(turn / 2));
}
