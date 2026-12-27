// exchange-meshsolid.ts — a triangle mesh as kernel shapes (worker side).
//
// This kernel build has no mesh body: everything a feature, a measurement, a section or an export works on is a
// B-rep.  So a mesh comes in as one: every triangle a flat face, the faces sewn along the edges they share.
//
//   • a part of the mesh that is CLOSED becomes a solid (its volume, mass, section and booleans are exact for
//     the facets), with the closed parts inside it as its cavities;
//   • a part that is open becomes a surface (a sheet body), which can be measured, shown and exported;
//   • `unify` (Convert to solid) then merges the faces that lie in one plane, and the edges that lie on one
//     line: a cube of 12 triangles becomes 6 faces and 12 edges, on which later features work as on any part.
//
// How: the mesh is written as STL into the kernel's in-memory file system and read by StlAPI_Reader (one
// call builds every triangle's face; from the bindings that is three edges, a wire and a face per triangle,
// many times slower), then BRepBuilderAPI_Sewing joins them.  Measured in node on a sphere of 14,160 triangles:
// 0.5 s reading, 0.3 s sewing, 0.9 s unifying.  The cost grows with the triangles, and so do the names (one per
// face and edge), so a mesh over MAX_FACETS is refused with a sentence that says what to do.
import type { Kernel } from "../occ";
import type { Shape } from "../types";
import { writeStlAscii, writeStlBinary, type MeshPart } from "./exchange-mesh";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

/** The most triangles a mesh may have to become a body (each is a face of the model). */
export const MAX_FACETS = 60000;

export interface FacetBody { shape: Shape; solid: boolean }
export interface FacetResult {
  /** in the order the kernel found them: solids first, then surfaces */
  bodies: FacetBody[];
  /** how many of them are open (surfaces) */
  open: number;
  /** triangles on no body (they had no area for the kernel) */
  lost: number;
  /** flat faces were merged */
  unified: boolean;
}

let seq = 0;

function boxOf(oc: Any, s: Shape): number[] {
  const b = new oc.Bnd_Box();
  try { oc.BRepBndLib.Add(s, b, false); return b.IsVoid() ? [0, 0, 0, 0, 0, 0] : [b.GetXMin(), b.GetYMin(), b.GetZMin(), b.GetXMax(), b.GetYMax(), b.GetZMax()]; } finally { b.delete(); }
}
const inside = (a: number[], b: number[]): boolean => a[0] >= b[0] && a[1] >= b[1] && a[2] >= b[2] && a[3] <= b[3] && a[4] <= b[4] && a[5] <= b[5];
const boxVolume = (b: number[]): number => (b[3] - b[0]) * (b[4] - b[1]) * (b[5] - b[2]);

/**
 * The mesh (welded, millimetres) as bodies.  The caller owns every shape in the result.  `one`: everything in
 * one body (a compound).  Throws an Error a person can read.
 */
export function facetBodies(k: Kernel, part: MeshPart, o: { unify?: boolean; one?: boolean; tolerance?: number } = {}): FacetResult {
  const oc = k.oc as Any;
  const triangles = part.indices.length / 3;
  if (!triangles) throw new Error("The mesh has no triangles.");
  if (triangles > MAX_FACETS) throw new Error(`The mesh has ${triangles.toLocaleString("en-US")} triangles; Junction turns each one into a face and takes up to ${MAX_FACETS.toLocaleString("en-US")}. Reduce it first (in MeshLab: Filters › Remeshing › Quadric Edge Collapse Decimation; in Blender: the Decimate modifier) and import it again.`);
  const file = `/junction-mesh-${Date.now().toString(36)}-${++seq}.stl`;
  // OpenCascade takes a small binary STL for a text one: small meshes are written as text
  oc.FS.writeFile(file, triangles < 400 ? writeStlAscii([part]) : writeStlBinary([part]));
  const trash: Any[] = [];
  const t = <T>(x: T): T => { trash.push(x); return x; };
  const keep = new Set<unknown>();
  const outer = k.scope; k.scope = null;   // what is handed out below belongs to the caller or to `trash`
  try {
    const faces = t(new oc.TopoDS_Shape());
    const reader = t(new oc.StlAPI_Reader());
    let ok = false;
    try { ok = reader.Read(faces, file); } finally { try { oc.FS.unlink(file); } catch (x) { /* not written */ } }
    if (!ok || faces.IsNull()) throw new Error("The kernel could not make faces of this mesh (its triangles may have no area).");
    const made = k.sub(faces, "face").map((f) => t(f)).length;
    if (!made) throw new Error("The kernel could not make faces of this mesh (its triangles have no area).");
    const tol = o.tolerance && o.tolerance > 0 ? o.tolerance : 1e-6;
    const sew = t(new oc.BRepBuilderAPI_Sewing(tol, true, true, true, false));
    sew.Load(faces);
    sew.Perform(t(new oc.Message_ProgressRange()));
    const sewn: Shape = t(sew.SewedShape());
    if (sewn.IsNull()) throw new Error("The mesh's triangles could not be joined.");

    const E = oc.TopAbs_ShapeEnum;
    const shells = k.sub(sewn, "shell").map((s) => t(s));
    // faces that joined nothing (a lone triangle): explored outside any shell
    const loose: Shape[] = [];
    { const ex = new oc.TopExp_Explorer(sewn, E.TopAbs_FACE, E.TopAbs_SHELL); for (; ex.More(); ex.Next()) loose.push(t(ex.Current())); ex.delete(); }

    interface Closed { shell: Any; box: number[]; volume: number }
    const outers: Closed[] = [], cavities: Closed[] = [], opens: Shape[] = [];
    for (const s of shells) {
      const shell = t(oc.TopoDS.Shell(s));
      if (!oc.BRep_Tool.IsClosed(shell)) { opens.push(shell); continue; }
      const mk = t(new oc.BRepBuilderAPI_MakeSolid(shell));
      const probe = t(mk.Solid());
      const g = new oc.GProp_GProps();
      oc.BRepGProp.VolumeProperties(probe, g, true, false, false);
      const volume = g.Mass(); g.delete();
      (volume >= 0 ? outers : cavities).push({ shell, box: boxOf(oc, shell), volume });
    }
    // a mesh wound inside out: nothing faces outward, so turn everything over
    if (!outers.length && cavities.length) for (const c of cavities.splice(0)) outers.push({ shell: t(oc.TopoDS.Shell(t(c.shell.Reversed()))), box: c.box, volume: -c.volume });
    // a cavity belongs to the smallest outer skin whose box holds it; one that is in nothing is a part of its own
    const holes = new Map<Closed, Any[]>();
    for (const c of cavities) {
      const host = outers.filter((x) => inside(c.box, x.box) && x.volume > -c.volume).sort((a, b) => boxVolume(a.box) - boxVolume(b.box))[0];
      if (host) { if (!holes.has(host)) holes.set(host, []); holes.get(host)!.push(c.shell); }
      else outers.push({ shell: t(oc.TopoDS.Shell(t(c.shell.Reversed()))), box: c.box, volume: -c.volume });
    }
    let unified = false;
    const bodies: FacetBody[] = [];
    for (const x of outers) {
      const mk = t(new oc.BRepBuilderAPI_MakeSolid(x.shell));
      for (const h of holes.get(x) || []) mk.Add(h);
      let solid: Shape = mk.Solid();
      if (o.unify) {
        try {
          const u = t(new oc.ShapeUpgrade_UnifySameDomain(solid, true, true, false));
          u.Build();
          const merged: Shape = u.Shape();
          if (!merged.IsNull() && k.sound(merged)) { t(solid); solid = merged; unified = true; } else t(merged);
        } catch (e) { /* the facets stay as they are */ }
      }
      bodies.push({ shape: solid, solid: true });
    }
    for (const s of opens) { keep.add(s); bodies.push({ shape: s, solid: false }); }
    if (loose.length && (o.one || !bodies.length)) for (const f of loose) { keep.add(f); bodies.push({ shape: f, solid: false }); }
    if (!bodies.length) throw new Error("The mesh's triangles could not be joined into a body.");
    const lost = triangles - made + (o.one || bodies.length === loose.length ? 0 : loose.length);
    if (o.one && bodies.length > 1) {
      const builder = new oc.TopoDS_Builder(), c = new oc.TopoDS_Compound();
      builder.MakeCompound(c);
      for (const b of bodies) { builder.Add(c, b.shape); keep.delete(b.shape); t(b.shape); }
      builder.delete();
      return { bodies: [{ shape: c, solid: outers.length > 0 }], open: opens.length, lost, unified };
    }
    return { bodies, open: opens.length + (bodies.length - outers.length - opens.length), lost, unified };
  } finally {
    k.scope = outer;
    for (const x of trash.reverse()) if (!keep.has(x)) { try { x.delete(); } catch (e) { /* owned elsewhere */ } }
  }
}
