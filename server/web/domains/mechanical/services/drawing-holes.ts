// drawing-holes.ts — the "drawing-holes" service: the round holes of the model's bodies, for a drawing's hole
// callouts and hole table: every inward cylindrical face with its axis, diameter, depth and whether it goes
// through, read from the B-rep.
//
//   await kernel.call("drawing-holes", { bodies?: [ids] | null })
//   → { holes: [{ body, face, center, axis, diameter, depth, through }] }
//
// `face` is the wall's geometry name, `center` the middle of the wall's axis.  A wall that ends on a flat floor or
// a drill point is blind; one that opens into another face at both ends goes through.
import type { Json } from "../../../shared/itemdoc/itemdoc";
import { dot, sub, type Vec3 } from "../core/geometry";
import type { Kernel } from "../kernel/occ";
import { defineService } from "../kernel/service";
import type { Body, Shape } from "../kernel/types";
import { Bin, measureEntity } from "./_measure-kernel";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface DrawingHole { body: string; face: string; center: Vec3; axis: Vec3; diameter: number; depth: number; through: boolean }

/** The holes of a body: inward cylinders that go all the way round. */
export function holesOf(k: Kernel, body: Body, limit = 400): DrawingHole[] {
  const oc = k.oc as any, out: DrawingHole[] = [];
  const faces = body.topo.faces;
  const infos = new Map<number, ReturnType<typeof measureEntity>>();
  const info = (i: number) => { let m = infos.get(i); if (!m) { m = measureEntity(k, faces[i].shape, "face"); infos.set(i, m); } return m; };
  return k.withScope(() => {
    const edgesOf = new Map<number, Shape[]>();
    const edges = (i: number) => { let e = edgesOf.get(i); if (!e) { e = k.sub(faces[i].shape, "edge"); edgesOf.set(i, e); } return e; };
    for (let i = 0; i < faces.length && out.length < limit; i++) {
      const bin = new Bin();
      try {
        const face = oc.TopoDS.Face(faces[i].shape);
        const ad = bin.add(new oc.BRepAdaptor_Surface(face, true));
        if (ad.GetType() !== oc.GeomAbs_SurfaceType.GeomAbs_Cylinder) continue;
        // the wall of a hole looks at its own axis: the face is the inside of the cylinder
        if (Math.abs(ad.LastUParameter() - ad.FirstUParameter()) < 2 * Math.PI - 1e-6) continue;
        const m = info(i);
        if (!m.axis || !m.center || !m.radius) continue;
        const pt = bin.add(new oc.gp_Pnt()), du = bin.add(new oc.gp_Vec()), dv = bin.add(new oc.gp_Vec());
        ad.D1((ad.FirstUParameter() + ad.LastUParameter()) / 2, (ad.FirstVParameter() + ad.LastVParameter()) / 2, pt, du, dv);
        const nrm = bin.add(du.Crossed(dv));
        let out1 = nrm.X() * (pt.X() - m.center[0]) + nrm.Y() * (pt.Y() - m.center[1]) + nrm.Z() * (pt.Z() - m.center[2]);
        if (face.Orientation() === oc.TopAbs_Orientation.TopAbs_REVERSED) out1 = -out1;
        if (out1 >= 0) continue;
        const axis = m.axis, r = m.radius;
        const v0 = ad.FirstVParameter(), v1 = ad.LastVParameter(), depth = Math.abs(v1 - v0);
        // each rim: the circle at an end of the wall; what is on its other side says whether the hole ends there
        let closed = 0;
        const mine = edges(i);
        for (const e of mine) {
          const em = measureEntity(k, e, "edge");
          if (em.curve !== "circle" || !em.closed) continue;
          for (let j = 0; j < faces.length; j++) {
            if (j === i || !edges(j).some((x) => x.IsSame(e))) continue;
            const o = info(j);
            const away = Math.hypot(...sub(o.centroid, m.center).map((v, n, all) => v - dot(sub(o.centroid, m.center!), axis) * axis[n]) as Vec3);
            // a floor is a flat face whose outer boundary is the rim; a drill point is a cone inside the hole's radius
            if (o.surface === "plane") { const ow = bin.add(oc.BRepTools.OuterWire(oc.TopoDS.Face(faces[j].shape))); if (k.sub(ow, "edge").some((x) => x.IsSame(e))) closed++; }
            else if (o.surface === "cone" && away < r * 0.5 && (o.area || 0) < Math.PI * r * r * 3) closed++;
          }
        }
        out.push({ body: body.id, face: faces[i].name, center: m.center, axis, diameter: 2 * r, depth, through: closed === 0 });
      } catch (e) { /* a face the kernel cannot read is not a hole */ } finally { bin.empty(); }
    }
    return out;
  });
}

export default defineService({
  name: "drawing-holes",
  run(ctx, args) {
    const wanted = (args as { bodies?: string[] | null } | null)?.bodies;
    const bodies = wanted && wanted.length ? ctx.state.bodies.filter((b) => wanted.includes(b.id)) : ctx.state.bodies.filter((b) => !b.reference);
    const holes: DrawingHole[] = [];
    for (const b of bodies) holes.push(...holesOf(ctx.k, b));
    return { holes } as unknown as Json;
  },
});
