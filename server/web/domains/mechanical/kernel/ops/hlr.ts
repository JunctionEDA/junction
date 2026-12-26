// hlr.ts — a drawing view of shapes: their edges projected onto a view plane with the hidden lines found
// (OpenCascade's exact hidden line removal, HLRBRep_Algo, the calls replicad's drawProjection makes), and a
// section: the shapes cut by a plane, with the outlines of the cut faces for hatching.
//
// The view plane is a frame { x, y, z }: x to the right of the paper, y up, z towards the eye.  A point p of the
// model is drawn at (p · x, p · y), in model millimetres; the sheet's scale is applied by whoever draws it.
//
// What comes back is plain data: every edge as a polyline of the view plane, with what it is (a sharp edge, a
// smooth one where two faces meet tangent, a silhouette of a curved face), whether it is seen or hidden, the part
// it belongs to, and for a straight line, a circle or an arc its exact geometry, so a dimension can read a radius.
// Edges where a surface runs on smoothly (a cylinder's seam, a face split in two) are left out, as a drawing does.
//
// This kernel build has no enumeration for HLRBRep_HLRToShape::CompoundOfEdges and no HLRBRep_PolyAlgo, so the
// eight compounds are asked for by name, once per part (the algorithm keeps the bounds of every shape added).
import type { Vec3 } from "../../core/geometry";
import type { Kernel } from "../occ";
import type { Shape } from "../types";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

export interface HlrPart { id: string; shape: Shape; /** the rows of a 3 × 4 placement, or null for "as it is" */ transform?: readonly number[] | null }
export interface HlrFrame { x: Vec3; y: Vec3; z: Vec3 }
export interface HlrOptions {
  /** find the hidden edges too (default true) */
  hidden?: boolean;
  /** cut the parts by a plane first: what is on the side `normal` points to is taken away */
  section?: { origin: Vec3; normal: Vec3; /** parts that are not cut (fasteners, shafts) */ uncut?: string[] } | null;
  /** the chord height curves are drawn to, model mm (default 0.01) */
  deflection?: number;
}
export type HlrEdgeKind = "sharp" | "smooth" | "outline";
export interface HlrEdge {
  part: string;
  visible: boolean;
  kind: HlrEdgeKind;
  /** x0, y0, x1, y1, …: the edge in the view plane */
  pts: number[];
  geom: "line" | "circle" | "arc" | "curve";
  /** a circle's or an arc's centre and radius */
  c?: [number, number]; r?: number;
}
export interface HlrCut { part: string; /** the outlines of the cut faces: polylines of the view plane, in no order */ loops: number[][]; area: number }
export interface HlrResult {
  edges: HlrEdge[];
  /** the box of everything drawn: [xmin, ymin, xmax, ymax], or null when nothing is */
  box: [number, number, number, number] | null;
  cuts: HlrCut[];
  /** parts that could not be projected or cut, and why */
  problems: string[];
  ms: number;
}

class Bin {
  private items: { delete(): void }[] = [];
  add<T>(o: T): T { if (o && typeof (o as Any).delete === "function") this.items.push(o as Any); return o; }
  empty(): void { for (const o of this.items.splice(0).reverse()) { try { o.delete(); } catch (e) { /* gone */ } } }
}

const COMPOUNDS: [string, boolean, HlrEdgeKind][] = [
  ["VCompound", true, "sharp"], ["Rg1LineVCompound", true, "smooth"], ["OutLineVCompound", true, "outline"],
  ["HCompound", false, "sharp"], ["Rg1LineHCompound", false, "smooth"], ["OutLineHCompound", false, "outline"],
];

function moved(k: Kernel, shape: Shape, t: readonly number[] | null | undefined, bin: Bin): Shape {
  if (!t || t.length !== 12 || !t.every((v) => Number.isFinite(v))) return shape;
  const oc = k.oc as Any;
  const trsf = bin.add(new oc.gp_Trsf());
  trsf.SetValues(t[0], t[1], t[2], t[3], t[4], t[5], t[6], t[7], t[8], t[9], t[10], t[11]);
  const mk = bin.add(new oc.BRepBuilderAPI_Transform(shape, trsf, false, false));
  return bin.add(mk.Shape());
}

/** The edges of a compound the projection made (they lie in the plane z = 0 of the projector), as view edges. */
function readEdges(k: Kernel, compound: Shape, part: string, visible: boolean, kind: HlrEdgeKind, defl: number, out: HlrEdge[], bin: Bin): void {
  const oc = k.oc as Any;
  if (!compound || compound.IsNull()) return;
  oc.BRepLib.BuildCurves3d(compound);
  const T = oc.GeomAbs_CurveType, E = oc.TopAbs_ShapeEnum;
  const ex = bin.add(new oc.TopExp_Explorer(compound, E.TopAbs_EDGE, E.TopAbs_SHAPE));
  for (; ex.More(); ex.Next()) {
    const local = new Bin();
    try {
      const edge = local.add(oc.TopoDS.Edge(local.add(ex.Current())));
      const ad = local.add(new oc.BRepAdaptor_Curve(edge));
      const u0 = ad.FirstParameter(), u1 = ad.LastParameter();
      if (!Number.isFinite(u0) || !Number.isFinite(u1) || u1 - u0 < 1e-12) continue;
      const at = (u: number): [number, number] => { const p = ad.Value(u); const q: [number, number] = [p.X(), p.Y()]; p.delete(); return q; };
      const t = ad.GetType();
      const a = at(u0), b = at(u1);
      if (t === T.GeomAbs_Line) {
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-7) continue;
        out.push({ part, visible, kind, geom: "line", pts: [a[0], a[1], b[0], b[1]] });
        continue;
      }
      const pts: number[] = [];
      let geom: HlrEdge["geom"] = "curve", c: [number, number] | undefined, r: number | undefined;
      if (t === T.GeomAbs_Circle) {
        const circ = local.add(ad.Circle()), loc = local.add(circ.Location());
        const rad: number = circ.Radius();
        c = [loc.X(), loc.Y()]; r = rad;
        const whole = Math.abs(u1 - u0 - 2 * Math.PI) < 1e-6;
        geom = whole ? "circle" : "arc";
        // as many chords as the chord height asks for, at least 8 a quarter turn
        const n = Math.max(2, Math.ceil((u1 - u0) / Math.max(0.02, Math.min(Math.PI / 16, 2 * Math.acos(Math.max(0, 1 - defl / Math.max(rad, defl)))))));
        for (let i = 0; i <= n; i++) { const p = at(u0 + (u1 - u0) * i / n); pts.push(p[0], p[1]); }
      } else {
        // evenly in the parameter: first coarsely for the length, then as finely as the chord height asks
        let len = 0, prev = a;
        for (let i = 1; i <= 16; i++) { const p = at(u0 + (u1 - u0) * i / 16); len += Math.hypot(p[0] - prev[0], p[1] - prev[1]); prev = p; }
        const n = Math.max(12, Math.min(240, Math.ceil(len / Math.max(0.2, Math.sqrt(defl) * 4))));
        for (let i = 0; i <= n; i++) { const p = at(u0 + (u1 - u0) * i / n); pts.push(p[0], p[1]); }
      }
      if (pts.length >= 4) out.push({ part, visible, kind, geom, pts, ...(c ? { c, r } : {}) });
    } catch (e) { /* an edge the kernel cannot read is left out */ } finally { local.empty(); }
  }
}

/** A part cut by the section plane: what is left of it, and the faces the cut made. */
function cutPart(k: Kernel, shape: Shape, origin: Vec3, normal: Vec3, size: number, bin: Bin): { rest: Shape | null; faces: Shape | null } {
  const oc = k.oc as Any;
  const pln = bin.add(new oc.gp_Pln(bin.add(k.pnt(origin)), bin.add(k.dir(normal))));
  const face = bin.add(bin.add(new oc.BRepBuilderAPI_MakeFace(pln, -size, size, -size, size)).Face());
  const ref = bin.add(k.pnt([origin[0] + normal[0] * size * 0.5, origin[1] + normal[1] * size * 0.5, origin[2] + normal[2] * size * 0.5]));
  const half = bin.add(bin.add(new oc.BRepPrimAPI_MakeHalfSpace(face, ref)).Solid());
  const progress = bin.add(new oc.Message_ProgressRange());
  const cut = bin.add(new oc.BRepAlgoAPI_Cut(shape, half, progress));
  if (!cut.IsDone()) return { rest: null, faces: null };
  const rest = bin.add(cut.Shape());
  let faces: Shape | null = null;
  try {
    const common = bin.add(new oc.BRepAlgoAPI_Common(shape, face, progress));
    if (common.IsDone()) faces = bin.add(common.Shape());
  } catch (e) { faces = null; }
  return { rest, faces };
}

function sizeOf(k: Kernel, shapes: Shape[], bin: Bin): number {
  const oc = k.oc as Any;
  const b = bin.add(new oc.Bnd_Box());
  for (const s of shapes) { try { oc.BRepBndLib.Add(s, b, false); } catch (e) { /* skipped */ } }
  if (b.IsVoid()) return 1000;
  const m = Math.max(Math.abs(b.GetXMin()), Math.abs(b.GetYMin()), Math.abs(b.GetZMin()), Math.abs(b.GetXMax()), Math.abs(b.GetYMax()), Math.abs(b.GetZMax()));
  return Math.max(10, m * 4 + 10);
}

/** The view of some parts: every edge projected onto the frame's plane, the hidden ones found. */
export function hlrView(k: Kernel, parts: readonly HlrPart[], frame: HlrFrame, o: HlrOptions = {}): HlrResult {
  const oc = k.oc as Any, t0 = Date.now();
  const bin = new Bin();
  const edges: HlrEdge[] = [], cuts: HlrCut[] = [], problems: string[] = [];
  const defl = o.deflection && o.deflection > 0 ? o.deflection : 0.01;
  try {
    const placed: { id: string; shape: Shape }[] = [];
    for (const p of parts) { if (!p.shape || p.shape.IsNull()) continue; placed.push({ id: p.id, shape: moved(k, p.shape, p.transform, bin) }); }
    const shown: { id: string; shape: Shape }[] = [];
    const ax = bin.add(new oc.gp_Ax2(bin.add(k.pnt([0, 0, 0])), bin.add(k.dir(frame.z)), bin.add(k.dir(frame.x))));
    const projector = bin.add(new oc.HLRAlgo_Projector(ax));
    if (o.section) {
      const size = sizeOf(k, placed.map((p) => p.shape), bin);
      const uncut = new Set(o.section.uncut || []);
      for (const p of placed) {
        if (uncut.has(p.id)) { shown.push(p); continue; }
        try {
          const c = cutPart(k, p.shape, o.section.origin, o.section.normal, size, bin);
          if (!c.rest) { problems.push(`${p.id} could not be cut.`); shown.push(p); continue; }
          if (k.sub(c.rest, "edge").length) shown.push({ id: p.id, shape: c.rest });
          if (c.faces && k.sub(c.faces, "face").length) {
            // the cut faces' outlines, projected by a projection of their own (nothing hides them)
            const h = bin.add(new oc.HLRBRep_Algo());
            h.Add(c.faces, 0); h.Projector(projector); h.Update();
            const hs = bin.add(new oc.HLRBRep_HLRToShape(h));
            const es: HlrEdge[] = [];
            readEdges(k, bin.add(hs.VCompound()), p.id, true, "sharp", defl, es, bin);
            readEdges(k, bin.add(hs.HCompound()), p.id, true, "sharp", defl, es, bin);
            let area = 0;
            try { const g = bin.add(new oc.GProp_GProps()); oc.BRepGProp.SurfaceProperties(c.faces, g, false, false); area = g.Mass(); } catch (e) { area = 0; }
            if (es.length) cuts.push({ part: p.id, loops: es.map((e) => e.pts), area });
          }
        } catch (e) { problems.push(`${p.id} could not be cut: ${k.describe(e)}`); shown.push(p); }
      }
    } else shown.push(...placed);

    if (shown.length) {
      const hlr = bin.add(new oc.HLRBRep_Algo());
      for (const p of shown) hlr.Add(p.shape, 0);
      hlr.Projector(projector);
      hlr.Update();
      hlr.Hide();
      const hs = bin.add(new oc.HLRBRep_HLRToShape(hlr));
      for (const p of shown) {
        for (const [method, visible, kind] of COMPOUNDS) {
          if (!visible && o.hidden === false) continue;
          try { readEdges(k, bin.add(shown.length === 1 ? hs[method]() : hs[method](p.shape)), p.id, visible, kind, defl, edges, bin); }
          catch (e) { problems.push(`${p.id}: ${k.describe(e)}`); }
        }
      }
    }
  } finally { bin.empty(); }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const e of edges) { if (!e.visible) continue; for (let i = 0; i < e.pts.length; i += 2) { x0 = Math.min(x0, e.pts[i]); x1 = Math.max(x1, e.pts[i]); y0 = Math.min(y0, e.pts[i + 1]); y1 = Math.max(y1, e.pts[i + 1]); } }
  return { edges, box: x1 >= x0 ? [x0, y0, x1, y1] : null, cuts, problems: Array.from(new Set(problems)), ms: Date.now() - t0 };
}
