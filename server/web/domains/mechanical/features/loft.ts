// loft.ts — the Loft feature: a solid (or a surface) through two or more profiles, in order, as a new body,
// added, or removed.  A profile is a sketch's closed region (the first, or the one a picked curve belongs to),
// a flat face of a part (before or after the sketches), or a point (a point feature, or a sketch that holds
// only a point) as the first or last.  Profiles need not have the same number of curves (a square lofts to a
// circle: the kernel divides the curves so they pair up).  Holes are lofted too, and cut from the solid, when
// every profile has the same number of them; otherwise they are ignored, with a warning.
// Ruled joins the profiles with straight sections; smooth passes one surface through all of them.
//
// Beyond that: guides (curves the surface follows between the profiles), a direction to leave the first profile
// and arrive at the last in (kernel/ops/loft-sections.ts), a path the profiles are carried along, a loft that
// closes back onto its first profile, and a thin wall.
//
// Faces: `<id>:start`, `<id>:end` (the first and last profile), and `<id>:side:<entity>` for the face that
// leaves each curve of the first profile (a hole's curves too; `…:inner` for the inside of a thin wall).
import { defineFeature } from "../core/feature";
import { ShapeIndex, type NamedResult } from "../kernel/occ";
import { length, sub, toWorld, type GeomRef, type Vec3 } from "../core/geometry";
import type { EvalContext, NamedShape, Shape } from "../kernel/types";
import { bbox, facesOfEdge } from "../kernel/ops/shapes";
import { applyOperation, operationFields, type Operation } from "../kernel/ops/sweep-apply";
import { isSurface, loftSurface, loftWire, withSurfaceType } from "../kernel/ops/surface-sweeps";
import { loftSections, type LoftCondition } from "../kernel/ops/loft-sections";
import { faceRegion } from "../kernel/ops/profile";
import { addSheets, sewNamed } from "../kernel/ops/surface";
import { insetWire } from "../kernel/ops/sweep-sections";
import { pathWire } from "../kernel/ops/sweep-path";
import type { RefTarget } from "./_refs";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface LoftParams {
  [key: string]: any;
  /** "surface": a sheet through the sketches' curves (kernel/ops/surface-sweeps.ts) */
  bodyType?: "solid" | "surface";
  /** sketches (and points, first or last), in order */
  profiles: string[];
  /** a flat face of a part as the profile before the sketches, and one after them */
  startFace?: GeomRef[]; endFace?: GeomRef[];
  /** a curve of the region to use, for a sketch with several regions */
  pick?: RefTarget[];
  ruled: boolean;
  /** how the curves of one profile are paired with the next's: "corners" pairs them as drawn, corner to corner */
  match?: "auto" | "corners";
  /** the loft comes back to its first profile */
  closed?: boolean;
  guides?: RefTarget[];
  /** a centreline the profiles are carried along */
  path?: RefTarget[];
  startCondition?: LoftCondition; startMagnitude?: number;
  endCondition?: LoftCondition; endMagnitude?: number;
  thin?: boolean; thickness?: number;
  operation: Operation; targets: string[];
}

interface Section {
  /** the outline (or the open chain of curves, for a surface), or null for a point */
  wire: Shape | null;
  point?: Vec3;
  /** the flat face the outline bounds, with its holes */
  face?: Shape;
  edges: { entity: string; edge: Shape }[];
  /** a profile that is a face of a part: the face beside each of its edges */
  beside?: (edge: Shape) => Shape | null;
}

const conditions = [{ value: "none", label: "None" }, { value: "normal", label: "Normal to profile" }, { value: "tangent", label: "Tangent to faces" }];
const shaped = (p: { [key: string]: any }): boolean => (Array.isArray(p.guides) && p.guides.length > 0) || (!!p.startCondition && p.startCondition !== "none") || (!!p.endCondition && p.endCondition !== "none");
const onPath = (p: { [key: string]: any }): boolean => Array.isArray(p.path) && p.path.length > 0;

export default defineFeature<LoftParams>({
  type: "loft",
  title: "Loft",
  icon: '<path class="f" d="M3 17.5L8.5 6h7L21 17.5c0 1.7-4 3-9 3s-9-1.3-9-3z"/><path d="M3 17.5L8.5 6M21 17.5L15.5 6"/><ellipse cx="12" cy="17.5" rx="9" ry="3"/><ellipse cx="12" cy="6" rx="3.5" ry="1.6"/>',
  toolbarOrder: 25, toolbarSection: "solid", toolbarKeep: 78,
  defaults: () => ({ bodyType: "solid", profiles: [], startFace: [], endFace: [], pick: [], ruled: false, match: "auto", closed: false, guides: [], path: [], startCondition: "none", startMagnitude: 1, endCondition: "none", endMagnitude: 1, thin: false, thickness: 1, operation: "new", targets: [] }),
  schema: withSurfaceType([
    { key: "profiles", label: "Profiles", kind: "features", types: ["sketch", "point"], hint: "Two or more sketches, in the order the loft passes through them. A point may be the first or the last." },
    { key: "startFace", label: "Face before them", kind: "refs", of: ["face"], single: true, hint: "A flat face of a part as the first profile." },
    { key: "endFace", label: "Face after them", kind: "refs", of: ["face"], single: true, hint: "A flat face of a part as the last profile." },
    { key: "pick", label: "Regions", kind: "refs", of: [], sketch: true, hint: "For a sketch with several regions: a curve of the region to use. Without one, the first region." },
    { key: "ruled", label: "Ruled", kind: "boolean", hint: "Straight between profiles, instead of one smooth surface through them.", visible: (p) => !shaped(p) && !onPath(p) },
    { key: "match", label: "Connections", kind: "enum", options: [{ value: "auto", label: "Automatic" }, { value: "corners", label: "Corner to corner" }], hint: "Corner to corner: the curves of each profile are paired in the order they were drawn, so the corners line up as drawn. Needs as many curves in every profile.", visible: (p) => !shaped(p) && !onPath(p) },
    { key: "closed", label: "Closed", kind: "boolean", hint: "The loft carries on from the last profile back to the first. Needs three or more profiles.", visible: (p) => !shaped(p) && !onPath(p) },
    { key: "guides", label: "Guides", kind: "refs", of: ["edge"], datums: ["curve"], sketch: true, hint: "Curves the loft follows between the profiles. Each must touch every profile.", visible: (p) => !onPath(p) },
    { key: "path", label: "Path", kind: "refs", of: ["edge"], datums: ["curve"], sketch: true, hint: "A centreline: the profiles are carried along it, each where it stands on it.", visible: (p) => !shaped(p) },
    { key: "startCondition", label: "Start", kind: "enum", options: conditions, hint: "How the loft leaves the first profile. Tangent to faces carries on the faces around a face used as the profile.", visible: (p) => !onPath(p) },
    { key: "startMagnitude", label: "Start magnitude", kind: "number", unit: "none", min: 0.01, step: 0.25, hint: "How far the start direction reaches (1: as far as a straight loft).", visible: (p) => !onPath(p) && !!p.startCondition && p.startCondition !== "none" },
    { key: "endCondition", label: "End", kind: "enum", options: conditions, visible: (p) => !onPath(p) },
    { key: "endMagnitude", label: "End magnitude", kind: "number", unit: "none", min: 0.01, step: 0.25, visible: (p) => !onPath(p) && !!p.endCondition && p.endCondition !== "none" },
    { key: "thin", label: "Thin", kind: "boolean", hint: "A wall along the profiles' outlines instead of a solid.", visible: (p) => !shaped(p) && !onPath(p) },
    { key: "thickness", label: "Wall thickness", kind: "number", unit: "mm", min: 0.001, step: 0.5, hint: "Measured into each profile.", visible: (p) => !!p.thin && !shaped(p) && !onPath(p) },
    ...operationFields,
  ], ["operation", "targets", "thin", "thickness"]),

  evaluate(ctx: EvalContext, p: LoftParams) {
    const oc = ctx.oc as any, k = ctx.k, id = ctx.feature.id;
    const surface = isSurface(p);
    const ids = Array.isArray(p.profiles) ? p.profiles : [];
    const one = <T,>(v: T[] | T | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);
    const startFace = one(p.startFace), endFace = one(p.endFace);
    const picks = (Array.isArray(p.pick) ? p.pick : []).filter((t): t is RefTarget & { kind: "sketch"; feature: string; entity: string } => !!t && (t as any).kind === "sketch");
    const guides = Array.isArray(p.guides) ? p.guides : [];
    const path = Array.isArray(p.path) ? p.path : [];
    const start = { kind: (p.startCondition || "none") as LoftCondition, magnitude: Number(p.startMagnitude ?? 1) };
    const end = { kind: (p.endCondition || "none") as LoftCondition, magnitude: Number(p.endMagnitude ?? 1) };
    const withShape = guides.length > 0 || start.kind !== "none" || end.kind !== "none";
    if (withShape && path.length) throw ctx.fail("A loft follows guides and end conditions, or a path, not both.");

    // a surface through plain sketches is the code it always was
    const pointOfSketch = (sid: string): Vec3 | null => {
      let d: any = null;
      try { d = ctx.datum(sid); } catch (x) { d = null; }
      if (d && d.kind === "point" && d.at) return d.at as Vec3;
      if (d) throw ctx.fail("A profile must be a sketch or a point.");
      const s = ctx.sketch(sid);
      const curves = Object.values(s.data.entities).filter((e: any) => e.type !== "point" && !e.construction);
      if (curves.length) return null;
      const pt = Object.values(s.data.entities).find((e: any) => e.type === "point") as any;
      if (!pt) throw ctx.fail("A sketch to loft through is empty.");
      return toWorld(s.frame, [pt.x, pt.y]);
    };
    const points = ids.map(pointOfSketch);
    const plain = !startFace && !endFace && !picks.length && !withShape && !path.length && !p.closed && !p.thin && (p.match || "auto") === "auto" && points.every((q) => !q);
    if (surface && plain) return loftSurface(ctx, p);

    // ---- the profiles
    const fromFace = (ref: GeomRef): Section => {
      const r = faceRegion(ctx, ref, "loft"), body = r.from!.body;
      return {
        wire: ctx.own(oc.BRepTools.OuterWire(r.face)), face: r.face, edges: r.edges,
        beside: (edge) => facesOfEdge(k, body.topo.faces, edge).find((f) => !f.shape.IsSame(r.face))?.shape ?? null,
      };
    };
    const sections: Section[] = [];
    if (startFace) sections.push(fromFace(startFace));
    ids.forEach((sid, i) => {
      if (points[i]) { sections.push({ wire: null, point: points[i]!, edges: [] }); return; }
      const s = ctx.sketch(sid);
      if (!s.regions.length) {
        if (!surface) throw ctx.fail("A sketch to loft through has no closed region.");
        const wire = loftWire(ctx, sid);
        sections.push({ wire, edges: k.sub(wire, "edge").map((edge, n) => ({ entity: String(n + 1), edge })) });
        return;
      }
      const wanted = picks.filter((t) => t.feature === sid).map((t) => t.entity);
      let region = s.regions[0];
      if (wanted.length) {
        const hits = s.regions.filter((r) => r.edges.some((e) => wanted.includes(e.entity)));
        if (!hits.length) throw ctx.fail("A curve picked to choose a region is not on a closed region of its sketch.");
        region = hits.reduce((a, b) => (Math.abs(b.region.outer.area) < Math.abs(a.region.outer.area) ? b : a));
      } else if (s.regions.length > 1) ctx.warn("A sketch has several regions: the loft uses the first. Pick a curve of the one you want under Regions.");
      sections.push({ wire: ctx.own(oc.BRepTools.OuterWire(region.face)), face: region.face, edges: region.edges });
    });
    if (endFace) sections.push(fromFace(endFace));
    if (sections.filter((s) => s.wire).length < 2 && !(sections.length >= 2 && sections.some((s) => s.wire))) throw ctx.fail("Pick two or more profiles to loft through.");
    if (sections.length < 2) throw ctx.fail("Pick two or more profiles to loft through.");
    if (sections.some((s, i) => !s.wire && i > 0 && i < sections.length - 1)) throw ctx.fail("A point can only be the first or the last profile.");
    if (sections.every((s) => !s.wire)) throw ctx.fail("A loft needs a profile that is not a point.");
    const hasPoint = sections.some((s) => !s.wire);
    if (hasPoint && (withShape || path.length || p.closed || p.thin)) throw ctx.fail("A loft to a point is a plain loft: without guides, end conditions, a path, Closed or Thin.");
    if (p.closed && sections.length < 3) throw ctx.fail("A closed loft needs three or more profiles.");
    if (p.thin && surface) throw ctx.fail("A surface has no wall thickness.");

    const named = new ShapeIndex<string>(k);
    const count = (w: Shape) => k.sub(w, "edge").length;
    const nameSides = (history: any, edges: readonly { entity: string; edge: Shape }[], suffix = "") => {
      for (const e of edges) {
        let sides: Shape[] = [];
        try { sides = k.list(history.Generated(e.edge)); } catch (x) { /* not a curve of this loop */ }
        for (const side of sides) if (!named.has(side)) named.add(side, `${id}:side:${e.entity}${suffix}`);
      }
    };
    const finish = (shape: Shape, solid: boolean): Shape | null => {
      if (!solid) return k.sub(shape, "face").length ? shape : null;
      const solids = k.solids(shape);
      if (solids.length !== 1 || !(Math.abs(k.volume(solids[0])) > 1e-9)) return null;
      return k.volume(solids[0]) < 0 ? ctx.own(solids[0].Reversed()) : solids[0];
    };

    /** One body through a loop of each profile; `caps` names its ends (the outer loops' are the loft's). */
    const through = (list: { wire: Shape | null; point?: Vec3 }[], caps: boolean, solid: boolean, edges: readonly { entity: string; edge: Shape }[], suffix = ""): Shape => {
      // curves that pair up one to one are lofted as drawn (their faces keep the curves' names exactly); other
      // profiles are first made to match: the kernel divides their curves and lines up where they start
      const wires = list.filter((s) => s.wire).map((s) => s.wire!);
      const same = wires.every((w) => count(w) === count(wires[0]));
      if (p.match === "corners" && !same) throw ctx.fail("Corner to corner needs as many curves in every profile. Choose Automatic, or split the curves so they pair up.");
      let last = "";
      for (const compatible of p.match === "corners" ? [false] : same ? [false, true] : [true]) {
        const ts = ctx.tmp(new oc.BRepOffsetAPI_ThruSections(solid, !!p.ruled, 1e-6));
        ts.CheckCompatibility(compatible);
        for (const s of list) {
          if (s.wire) ts.AddWire(oc.TopoDS.Wire(s.wire));
          else ts.AddVertex(ctx.tmp(ctx.tmp(new oc.BRepBuilderAPI_MakeVertex(ctx.tmp(k.pnt(s.point!)))).Vertex()));
        }
        if (p.closed) ts.AddWire(oc.TopoDS.Wire(wires[0]));
        try { ts.Build(ctx.tmp(new oc.Message_ProgressRange())); } catch (x) { last = k.describe(x); continue; }
        if (!ts.IsDone()) continue;
        const shape = finish(ctx.own(ts.Shape()), solid);
        if (!shape) continue;
        if (caps && solid && !p.closed) for (const [s, name] of [[ts.FirstShape(), `${id}:start`], [ts.LastShape(), `${id}:end`]] as const) if (s && !s.IsNull()) named.add(ctx.own(s), name);
        nameSides(ts, edges, suffix);
        return shape;
      }
      const flat = sameplane(wires);
      throw ctx.fail(flat
        ? "The loft has no volume: its profiles lie on the same plane. Put each profile on its own plane."
        : `The loft could not be built through these profiles${last ? ` (${last})` : ""}. Profiles drawn the same way round, with their corners roughly in line, loft best; try Ruled, or fewer profiles.`);
    };
    /** Whether every loop lies on the first one's plane (then there is nothing between them). */
    const sameplane = (wires: Shape[]): boolean => {
      const first = sections.find((s) => s.face);
      const f = first && k.faceFrame(first.face as any);
      if (!f) return false;
      return wires.every((w) => { const b = bbox(k, [w]); if (!b) return false; return [[b[0], b[1], b[2]], [b[3], b[4], b[5]], [b[0], b[4], b[2]], [b[3], b[1], b[5]]].every((q) => Math.abs((q[0] - f.origin[0]) * f.normal[0] + (q[1] - f.origin[1]) * f.normal[1] + (q[2] - f.origin[2]) * f.normal[2]) < 1e-6); });
    };
    const result = (shape: Shape): NamedResult => ({ shape, names: (f) => named.get(f) ?? null });
    const deliver = (tool: NamedResult) => {
      if (!surface) { applyOperation(ctx, [tool], p.operation, p.targets); return; }
      const faces = k.namedFaces(tool.shape, tool.names, id);
      if (!faces.length) throw ctx.fail("The loft made no surface. Put the curves on different planes.");
      addSheets(ctx, sewNamed(ctx, faces));
    };
    const holesIgnored = () => { if (sections.some((s) => s.face && k.sub(s.face, "wire").length > 1)) ctx.warn("Holes in the profiles are not lofted with guides, end conditions or a path: the loft is solid. Cut the hole with a second loft set to Remove."); };

    // ---- carried along a path
    if (path.length) {
      const spine = pathWire(ctx, path);
      const ps = ctx.tmp(new oc.BRepOffsetAPI_MakePipeShell(oc.TopoDS.Wire(spine)));
      ps.SetMode(false);
      for (const s of sections) ps.Add(s.wire!, false, false);
      try { ps.Build(ctx.tmp(new oc.Message_ProgressRange())); } catch (x) { throw ctx.fail(`The loft could not be carried along the path (${k.describe(x)}). Each profile must stand across the path.`); }
      if (!ps.IsDone() || (!surface && !ps.MakeSolid())) throw ctx.fail("The loft could not be carried along the path. Each profile must stand across the path, in order along it.");
      const shape = finish(ctx.own(ps.Shape()), !surface);
      if (!shape) throw ctx.fail("The loft along the path has no volume. Put each profile across the path.");
      if (!surface) for (const [s, name] of [[ps.FirstShape(), `${id}:start`], [ps.LastShape(), `${id}:end`]] as const) if (s && !s.IsNull()) named.add(ctx.own(s), name);
      nameSides(ps, sections[0].edges);
      holesIgnored();
      return deliver(result(shape));
    }

    // ---- shaped by guides or by how it leaves its ends: through sections worked out between the profiles
    if (withShape) {
      const guideWires = guides.map((g) => pathWire(ctx, [g]));
      const made = loftSections(ctx, sections.map((s) => ({ wire: s.wire!, beside: s.beside })), guideWires, start, end, false);
      const ts = ctx.tmp(new oc.BRepOffsetAPI_ThruSections(!surface, false, 1e-6));
      ts.CheckCompatibility(false);
      for (const w of made.wires) ts.AddWire(oc.TopoDS.Wire(w));
      try { ts.Build(ctx.tmp(new oc.Message_ProgressRange())); } catch (x) { throw ctx.fail(`The loft could not be built (${k.describe(x)}). Try a lower magnitude, or guides that bend less.`); }
      if (!ts.IsDone()) throw ctx.fail("The loft could not be built. Try a lower magnitude, or guides that bend less.");
      const shape = finish(ctx.own(ts.Shape()), !surface);
      if (!shape) throw ctx.fail("The loft folds over itself. Try a lower magnitude, or guides that bend less.");
      if (!surface) for (const [s, name] of [[ts.FirstShape(), `${id}:start`], [ts.LastShape(), `${id}:end`]] as const) if (s && !s.IsNull()) named.add(ctx.own(s), name);
      const entity = new ShapeIndex<string>(k);
      for (const e of sections[0].edges) entity.add(e.edge, e.entity);
      nameSides(ts, made.first.map((f, n) => ({ entity: entity.get(f.source) ?? String(n + 1), edge: f.edge })));
      holesIgnored();
      return deliver(result(shape));
    }

    // ---- plain: the kernel's own surface through the profiles
    let tool: NamedResult = result(through(sections, true, !surface, sections[0].edges));
    if (surface) return deliver(tool);

    if (p.thin) {
      const insets = sections.map((s) => insetWire(ctx, s.wire!, Number(p.thickness)));
      const inner: { entity: string; edge: Shape }[] = [];
      for (const e of sections[0].edges) for (const g of insets[0].from(e.edge)) inner.push({ entity: e.entity, edge: g });
      const cutter = through(insets.map((x) => ({ wire: x.wire })), false, true, inner, ":inner");
      const faces: NamedShape[] = k.sub(cutter, "face").map((f, n) => ({ name: named.get(f) ?? `${id}:inner#${n + 1}`, shape: f }));
      const r = k.boolean("cut", { shape: tool.shape, faces: k.namedFaces(tool.shape, tool.names, id) }, { shape: cutter, faces }, id, ctx.own);
      const solids = k.solids(r.shape);
      if (solids.length !== 1) throw ctx.fail("The thin wall could not be cut out. Try a thinner wall.");
      return deliver({ shape: solids[0], names: r.names });
    }

    // holes: lofted loop to loop (each to the nearest hole of the next profile, measured from the outline's
    // middle) and cut out, when every profile has as many
    const mid = (w: Shape): Vec3 => { const b = bbox(k, [w])!; return [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2]; };
    const holes = sections.map((s) => (s.face && s.wire ? k.sub(s.face, "wire").filter((w) => !w.IsSame(s.wire!)).map((w) => ({ wire: w, at: sub(mid(w), mid(s.wire!)) })) : []));
    if (holes.some((h) => h.length)) {
      if (holes.some((h) => h.length !== holes[0].length) || hasPoint) {
        ctx.warn("The profiles do not have the same number of holes, so the holes are ignored and the loft is solid. Give every profile the same number of holes, or cut the hole with a second loft set to Remove.");
      } else {
        for (const first of holes[0]) {
          const chain = [first];
          for (let i = 1; i < holes.length; i++) {
            const prev = chain[chain.length - 1], left = holes[i];
            const j = left.reduce((best, h, n) => (length(sub(h.at, prev.at)) < length(sub(left[best].at, prev.at)) ? n : best), 0);
            chain.push(left.splice(j, 1)[0]);
          }
          const cutter = through(chain.map((h) => ({ wire: h.wire })), false, true, sections[0].edges);
          const faces: NamedShape[] = k.sub(cutter, "face").map((f, n) => ({ name: named.get(f) ?? `${id}:hole#${n + 1}`, shape: f }));
          const r = k.boolean("cut", { shape: tool.shape, faces: k.namedFaces(tool.shape, tool.names, id) }, { shape: cutter, faces }, id, ctx.own);
          const solids = k.solids(r.shape);
          if (solids.length !== 1) throw ctx.fail("A hole of the profiles runs out of the loft, so it cannot be cut. Make the holes smaller, or leave them out and cut them afterwards.");
          tool = { shape: solids[0], names: r.names };
        }
      }
    }
    deliver(tool);
  },
});
