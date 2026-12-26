// loft.ts — the Loft feature: a solid through two or more profiles, in the order picked, as a new body, added,
// or removed.  Each profile is a sketch's closed region.  Profiles need not have the same number of curves (a
// square lofts to a circle: the kernel divides the curves so they pair up).  Holes are lofted too, and cut from
// the solid, when every profile has the same number of them; otherwise they are ignored, with a warning.
// Ruled joins the profiles with straight sections; smooth passes one surface through all of them.
// Faces: `<id>:start`, `<id>:end` (the first and last profile), and `<id>:side:<entity>` for the face that
// leaves each curve of the first profile (a hole's curves too).
import { defineFeature } from "../core/feature";
import { ShapeIndex, type NamedResult } from "../kernel/occ";
import { length, sub, type Vec3 } from "../core/geometry";
import type { EvalContext, NamedShape, Shape, SketchRegion } from "../kernel/types";
import { bbox } from "../kernel/ops/shapes";
import { applyOperation, operationFields, type Operation } from "../kernel/ops/sweep-apply";
import { isSurface, loftSurface, withSurfaceType } from "../kernel/ops/surface-sweeps";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface LoftParams { [key: string]: any; /** "surface": a sheet through the sketches' curves (kernel/ops/surface-sweeps.ts) */ bodyType?: "solid" | "surface"; profiles: string[]; ruled: boolean; operation: Operation; targets: string[] }

export default defineFeature<LoftParams>({
  type: "loft",
  title: "Loft",
  icon: '<path class="f" d="M3 17.5L8.5 6h7L21 17.5c0 1.7-4 3-9 3s-9-1.3-9-3z"/><path d="M3 17.5L8.5 6M21 17.5L15.5 6"/><ellipse cx="12" cy="17.5" rx="9" ry="3"/><ellipse cx="12" cy="6" rx="3.5" ry="1.6"/>',
  toolbarOrder: 25, toolbarSection: "solid", toolbarKeep: 78,
  defaults: () => ({ bodyType: "solid", profiles: [], ruled: false, operation: "new", targets: [] }),
  schema: withSurfaceType([
    { key: "profiles", label: "Profiles", kind: "features", types: ["sketch"], hint: "Two or more sketches, in the order the loft passes through them." },
    { key: "ruled", label: "Ruled", kind: "boolean", hint: "Straight between profiles, instead of one smooth surface through them." },
    ...operationFields,
  ], ["operation", "targets"]),

  evaluate(ctx: EvalContext, p: LoftParams) {
    if (isSurface(p)) return loftSurface(ctx, p);
    const oc = ctx.oc as any, k = ctx.k, id = ctx.feature.id;
    const ids = Array.isArray(p.profiles) ? p.profiles : [];
    if (ids.length < 2) throw ctx.fail("Pick two or more sketches to loft through.");
    const regions: SketchRegion[] = ids.map((sid) => {
      const s = ctx.sketch(sid);
      if (!s.regions.length) throw ctx.fail("A sketch to loft through has no closed region.");
      if (s.regions.length > 1) ctx.warn("A sketch has several regions: the loft uses the first.");
      return s.regions[0];
    });
    const named = new ShapeIndex<string>(k);
    const count = (w: Shape) => k.sub(w, "edge").length;

    /** One solid through a loop of each profile; `caps` names its ends (the outer loops' are the loft's). */
    const through = (wires: Shape[], caps: boolean): Shape => {
      // curves that pair up one to one are lofted as drawn (their faces keep the curves' names exactly); other
      // profiles are first made to match: the kernel divides their curves and lines up where they start
      const same = wires.every((w) => count(w) === count(wires[0]));
      let last = "";
      for (const compatible of same ? [false, true] : [true]) {
        const ts = ctx.tmp(new oc.BRepOffsetAPI_ThruSections(true, !!p.ruled, 1e-6));
        ts.CheckCompatibility(compatible);
        for (const w of wires) ts.AddWire(oc.TopoDS.Wire(w));
        try { ts.Build(ctx.tmp(new oc.Message_ProgressRange())); } catch (x) { last = k.describe(x); continue; }
        if (!ts.IsDone()) continue;
        const shape: Shape = ctx.own(ts.Shape());
        const solids = k.solids(shape);
        if (solids.length !== 1 || !(Math.abs(k.volume(solids[0])) > 1e-9)) continue;
        if (caps) for (const [s, name] of [[ts.FirstShape(), `${id}:start`], [ts.LastShape(), `${id}:end`]] as const) if (s && !s.IsNull()) named.add(ctx.own(s), name);
        for (const e of regions[0].edges) {
          let sides: Shape[] = [];
          try { sides = k.list(ts.Generated(e.edge)); } catch (x) { /* not a curve of this loop */ }
          for (const side of sides) if (!named.has(side)) named.add(side, `${id}:side:${e.entity}`);
        }
        return k.volume(solids[0]) < 0 ? ctx.own(solids[0].Reversed()) : solids[0];
      }
      const flat = sameplane(wires);
      throw ctx.fail(flat
        ? "The loft has no volume: its profiles lie on the same plane. Put each profile on its own plane."
        : `The loft could not be built through these profiles${last ? ` (${last})` : ""}. Profiles drawn the same way round, with their corners roughly in line, loft best; try Ruled, or fewer profiles.`);
    };
    /** Whether every loop lies on the first one's plane (then there is nothing between them). */
    const sameplane = (wires: Shape[]): boolean => {
      const f = ctx.sketch(ids[0]).frame;
      return wires.every((w) => { const b = bbox(k, [w]); if (!b) return false; return [[b[0], b[1], b[2]], [b[3], b[4], b[5]], [b[0], b[4], b[2]], [b[3], b[1], b[5]]].every((q) => Math.abs((q[0] - f.origin[0]) * f.normal[0] + (q[1] - f.origin[1]) * f.normal[1] + (q[2] - f.origin[2]) * f.normal[2]) < 1e-6); });
    };

    const outers: Shape[] = regions.map((r) => ctx.own(oc.BRepTools.OuterWire(r.face)));
    let tool: NamedResult = { shape: through(outers, true), names: (f) => named.get(f) ?? null };

    // holes: lofted loop to loop (each to the nearest hole of the next profile, measured from the outline's
    // middle) and cut out, when every profile has as many
    const mid = (w: Shape): Vec3 => { const b = bbox(k, [w])!; return [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2]; };
    const holes = regions.map((r, i) => k.sub(r.face, "wire").filter((w) => !w.IsSame(outers[i])).map((w) => ({ wire: w, at: sub(mid(w), mid(outers[i])) })));
    if (holes.some((h) => h.length)) {
      if (holes.some((h) => h.length !== holes[0].length)) {
        ctx.warn("The profiles do not have the same number of holes, so the holes are ignored and the loft is solid. Give every profile the same number of holes, or cut the hole with a second loft set to Remove.");
      } else {
        for (const first of holes[0]) {
          const chain = [first];
          for (let i = 1; i < holes.length; i++) {
            const prev = chain[chain.length - 1], left = holes[i];
            const j = left.reduce((best, h, n) => (length(sub(h.at, prev.at)) < length(sub(left[best].at, prev.at)) ? n : best), 0);
            chain.push(left.splice(j, 1)[0]);
          }
          const cutter = through(chain.map((h) => h.wire), false);
          const faces: NamedShape[] = k.sub(cutter, "face").map((f, n) => ({ name: named.get(f) ?? `${id}:hole#${n + 1}`, shape: f }));
          const r = k.boolean("cut", { shape: tool.shape, faces: k.namedFaces(tool.shape, tool.names, id) }, { shape: cutter, faces }, id, ctx.own);
          const solids = k.solids(r.shape);
          if (solids.length !== 1) throw ctx.fail("A hole of the profiles runs out of the loft, so it cannot be cut. Make the holes smaller, or leave them out and cut them afterwards.");
          tool = { shape: solids[0], names: r.names };
        }
      }
    }
    applyOperation(ctx, [tool], p.operation, p.targets);
  },
});
