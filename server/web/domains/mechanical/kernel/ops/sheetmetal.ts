// sheetmetal.ts — the sheet metal model: what a sheet metal part is, how its solid is built from that, and how
// it is laid flat.
//
// A sheet metal part is not kept as a solid.  It is a definition: flat WALLS (each a planar face in its own
// plane coordinates, z = 0, the material from z = 0 to z = thickness) joined by BENDS (a straight line on each
// of the two walls it joins, an angle, an inside radius, a K-factor).  One wall of every connected piece has a
// place in the model (a root); every other wall's place follows through the bends.  From that one definition
// come both
//   • the 3D part: every wall extruded by the thickness and moved to its place, every bend a rectangle turned
//     about the bend's axis, all fused into one body; and
//   • the flat pattern: the same walls with every bend replaced by its allowance, (radius + K·thickness)·angle.
// The sheet metal features (features/sm-*.ts) each change the definition (kernel/ops/sheetmetal-ops.ts) and
// build the body again, so the part and its flat pattern cannot disagree.
//
// What other features do to the body afterwards (a hole, a cut) is read back into the walls the next time the
// definition is used (`absorb`): the material removed is cut out of the walls it passes through.  Material
// added by other features, and cuts across a bend, are not carried into the definition.
//
// Names: a wall's faces are `<model>:<wall>:bottom` (z = 0), `:top`, and `:side@<direction>:<offset>` (a flat
// edge face, by the line it lies on in the wall's plane) or `:side@c<x>,<y>` (a curved one, by its centre); a
// bend's are `<model>:<bend>:in`, `:out`, `:end` and, for a bend with nothing after it, `:tip`.
import type { Vec2, Vec3 } from "../../core/geometry";
import type { Kernel, Keep, NamedResult } from "../occ";
import { ShapeIndex } from "../occ";
import { FeatureError, type EvalContext, type NamedShape, type Shape } from "../types";
import { distance } from "./shapes";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

// ------------------------------------------------------------------ rigid motions, as 3×4 row-major matrices
export type Mat = number[];
export const IDENT: Mat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
export function mmul(a: Mat, b: Mat): Mat {
  const o = new Array<number>(12);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) o[r * 4 + c] = a[r * 4] * b[c] + a[r * 4 + 1] * b[4 + c] + a[r * 4 + 2] * b[8 + c] + (c === 3 ? a[r * 4 + 3] : 0);
  return o;
}
export function minv(a: Mat): Mat {
  const t = [a[3], a[7], a[11]];
  const o = [a[0], a[4], a[8], 0, a[1], a[5], a[9], 0, a[2], a[6], a[10], 0];
  for (let r = 0; r < 3; r++) o[r * 4 + 3] = -(o[r * 4] * t[0] + o[r * 4 + 1] * t[1] + o[r * 4 + 2] * t[2]);
  return o;
}
export const mpt = (m: Mat, p: Vec3): Vec3 => [m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3], m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7], m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11]];
export const mvec = (m: Mat, p: Vec3): Vec3 => [m[0] * p[0] + m[1] * p[1] + m[2] * p[2], m[4] * p[0] + m[5] * p[1] + m[6] * p[2], m[8] * p[0] + m[9] * p[1] + m[10] * p[2]];
export const mframe = (o: Vec3, x: Vec3, y: Vec3, z: Vec3): Mat => [x[0], y[0], z[0], o[0], x[1], y[1], z[1], o[1], x[2], y[2], z[2], o[2]];
export const mtrans = (x: number, y: number, z: number): Mat => [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z];
const mrotx = (a: number): Mat => { const c = Math.cos(a), s = Math.sin(a); return [1, 0, 0, 0, 0, c, -s, 0, 0, s, c, 0]; };
export const rad = (deg: number): number => (deg * Math.PI) / 180;

// ------------------------------------------------------------------ the definition
/** A straight line on a wall, from p0 to p1 in the wall's plane, with the wall's material on its left. */
export interface Side { wall: string; p0: Vec2; p1: Vec2 }
export interface SMWall { id: string; /** a planar face in the wall's own plane (z = 0) */ face: Shape }
export interface SMBend {
  id: string; a: Side;
  /** the wall bent up from `a`; null for a bend with nothing after it (a rolled hem) */
  b: Side | null;
  /** degrees; positive bends towards wall a's +z (its top), negative towards its bottom */
  angle: number;
  /** inside radius */
  radius: number;
  k: number;
  /**
   * What other features cut out of the bend itself (a hole or a slot that crosses it): the material removed, as
   * a solid in wall a's coordinates (cut from the body again every time it is built), and its outline unrolled
   * onto the bend's strip of the flat pattern (x along the bend's side frame, y from 0 to the allowance).
   */
  voids?: { solid: Shape; flat: Vec2[][] }[];
}
/**
 * A rolled wall that is not a bend between flat walls: a cone (or a cylinder, when both radii are equal) rolled
 * through `sweep` degrees about the z axis of `place`.  Radii are inside radii, at z = 0 and at z = height.
 * It unrolls exactly: a cone to a sector of a ring, a cylinder to a rectangle, both at the neutral radius.
 */
export interface SMRoll { id: string; place: Mat; r0: number; r1: number; height: number; sweep: number; k: number }
export interface SMForm { id: string; wall: string; at: Vec2; /** degrees, in the wall's plane */ turn: number; up: boolean; type: "dimple" | "louver"; size: number; width: number; height: number }
export interface SMModel {
  id: string; name: string;
  thickness: number; radius: number; k: number; gap: number;
  relief: { type: "rectangle" | "obround" | "tear"; width: number; depth: number };
  /** what Corner uses when it is not told otherwise */
  corner: { type: "rectangle" | "round" | "closed" | "none"; size: number };
  walls: SMWall[]; bends: SMBend[]; forms: SMForm[];
  /** rolled cones and cylinders, each a piece of its own (its body is `bodies[<roll id>]`) */
  rolls?: SMRoll[];
  /** K-factor by bend radius ÷ thickness, when the model takes it from a material's table: the first row whose `upTo` is not below the ratio */
  kTable?: { upTo: number; k: number }[];
  /** the material the table is for, as the bend table and the DXF say it */
  material?: string;
  /** the place of one wall of each connected piece: wall id → its plane in the model */
  roots: { [wall: string]: Mat };
  /** root wall → the body built from that piece, and the shape that was built (to see what others did to it since) */
  bodies: { [wall: string]: string };
  built: { [body: string]: Shape };
  finished: boolean;
  /** corners already relieved by default, `<wall>@<x>,<y>` (in hundredths), so a later flange does not do them twice */
  cornersDone?: string[];
  /** counts the walls, bends and forms made, for their ids */
  seq: number;
  /** what `absorb` could not carry into the walls, said as a warning by the feature that builds the bodies again (`commit`) */
  pending?: string[];
}
export const EXTRA = "sheetmetal";
export type SMStore = { [model: string]: SMModel };

export const wallOf = (m: SMModel, id: string): SMWall => { const w = m.walls.find((x) => x.id === id); if (!w) throw new FeatureError("A wall of the sheet metal model is missing."); return w; };
export const withWall = (m: SMModel, w: SMWall): SMModel => ({ ...m, walls: m.walls.map((x) => (x.id === w.id ? w : x)) });
/** The K-factor a bend of this model gets when it is not given one of its own: from the material's table, or the model's. */
export function kAt(m: SMModel, radius: number): number {
  if (m.kTable && m.kTable.length) { const ratio = radius / m.thickness; return (m.kTable.find((r) => ratio <= r.upTo + 1e-9) || m.kTable[m.kTable.length - 1]).k; }
  return m.k;
}
/** The K-factor that gives a 90° bend of this radius the allowance, or the deduction, a person measured. */
export function kFrom(what: "allowance" | "deduction", value: number, radius: number, thickness: number, angle = 90): number {
  const a = rad(angle), ba = what === "allowance" ? value : 2 * (radius + thickness) * Math.tan(a / 2) - value;
  return (ba / a - radius) / thickness;
}
/** How much shorter the flat is than the two outside lengths added up: the bend deduction. */
export const deduction = (m: SMModel, b: SMBend): number => 2 * (b.radius + m.thickness) * Math.tan(rad(Math.min(Math.abs(b.angle), 179)) / 2) - allowance(m, b);
/** The length of a bend's developed arc: what it measures in the flat pattern. */
export const allowance = (m: SMModel, b: SMBend): number => Math.abs(rad(b.angle)) * (b.radius + b.k * m.thickness);
/** How far the outside faces of two walls joined at `angle` reach past where the bend starts (the outside setback). */
export function setback(angle: number, radius: number, thickness: number, outside = true): number {
  const a = Math.min(Math.abs(angle), 90);
  return (radius + (outside ? thickness : 0)) * Math.tan(rad(a) / 2);
}

/** The frame of a side: origin at p1, x back along the line, y out of the wall, z up; and the line's length. */
export function sideFrame(s: Side): { m: Mat; L: number } {
  const L = Math.hypot(s.p1[0] - s.p0[0], s.p1[1] - s.p0[1]) || 1e-9;
  const dx = (s.p1[0] - s.p0[0]) / L, dy = (s.p1[1] - s.p0[1]) / L;
  return { m: mframe([s.p1[0], s.p1[1], 0], [-dx, -dy, 0], [dy, -dx, 0], [0, 0, 1]), L };
}
/** The height of a bend's axis in its side frame. */
const axisZ = (m: SMModel, b: SMBend): number => m.thickness / 2 + Math.sign(b.angle || 1) * (b.radius + m.thickness / 2);
/** The frame at the far end of a bend, in wall a's coordinates: the next wall starts there and runs along +y. */
export function bendEnd(m: SMModel, b: SMBend, flat: boolean): Mat {
  const A = sideFrame(b.a), zc = axisZ(m, b);
  const mid = flat ? mtrans(0, allowance(m, b), 0) : mmul(mmul(mtrans(0, 0, zc), mrotx(rad(b.angle))), mtrans(0, 0, -zc));
  return mmul(A.m, mid);
}
/** Wall b's coordinates in wall a's, through the bend (as built, or laid flat). */
export function link(m: SMModel, b: SMBend, flat: boolean): Mat {
  const A = sideFrame(b.a), B = sideFrame(b.b!);
  return mmul(mmul(bendEnd(m, b, flat), [-1, 0, 0, A.L, 0, -1, 0, 0, 0, 0, 1, 0]), minv(B.m));
}

/** Where every wall is (in the model, or in its piece's flat pattern), and which piece (root) it belongs to. */
export function placements(m: SMModel, flat = false): { mat: Map<string, Mat>; root: Map<string, string> } {
  const mat = new Map<string, Mat>(), root = new Map<string, string>();
  for (const r of Object.keys(m.roots)) {
    mat.set(r, flat ? IDENT : m.roots[r]); root.set(r, r);
    const todo = [r];
    while (todo.length) {
      const at = todo.pop()!;
      for (const b of m.bends) {
        if (!b.b) continue;
        const next = b.a.wall === at ? b.b.wall : b.b.wall === at ? b.a.wall : null;
        if (!next || mat.has(next)) continue;
        const l = link(m, b, flat);
        mat.set(next, mmul(mat.get(at)!, b.a.wall === at ? l : minv(l))); root.set(next, r);
        todo.push(next);
      }
    }
  }
  return { mat, root };
}

// ------------------------------------------------------------------ kernel helpers
export function xform(k: Kernel, shape: Shape, m: Mat, keep: Keep): Shape {
  const oc = k.oc as Any;
  const t = new oc.gp_Trsf();
  t.SetValues(m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], m[9], m[10], m[11]);
  const mk = new oc.BRepBuilderAPI_Transform(shape, t, true, false);
  const out = keep(mk.Shape());
  mk.delete(); t.delete();
  return out;
}
/** A flat face through 3D points. */
export function polyFace(k: Kernel, pts: readonly Vec3[], keep: Keep): Shape {
  const oc = k.oc as Any;
  const mw = new oc.BRepBuilderAPI_MakeWire();
  const P = pts.map((p) => k.pnt(p));
  for (let i = 0; i < pts.length; i++) { const me = new oc.BRepBuilderAPI_MakeEdge(P[i], P[(i + 1) % pts.length]); const e = me.Edge(); mw.Add(e); e.delete(); me.delete(); }
  const w = mw.Wire(), mf = new oc.BRepBuilderAPI_MakeFace(w, true);
  if (!mf.IsDone()) { mf.delete(); w.delete(); mw.delete(); throw new FeatureError("A flat outline could not be made into a face."); }
  const f = keep(mf.Face());
  mf.delete(); w.delete(); mw.delete(); P.forEach((p) => p.delete());
  return f;
}
export const poly2 = (k: Kernel, pts: readonly Vec2[], keep: Keep): Shape => polyFace(k, pts.map((p): Vec3 => [p[0], p[1], 0]), keep);
export function circleFace(k: Kernel, c: Vec3, normal: Vec3, r: number, keep: Keep): Shape {
  const oc = k.oc as Any;
  const p = k.pnt(c), d = k.dir(normal), ax = new oc.gp_Ax2(p, d), circ = new oc.gp_Circ(ax, r);
  const me = new oc.BRepBuilderAPI_MakeEdge(circ), e = me.Edge(), mw = new oc.BRepBuilderAPI_MakeWire(e), w = mw.Wire(), mf = new oc.BRepBuilderAPI_MakeFace(w, true);
  const f = keep(mf.Face());
  for (const o of [mf, w, mw, e, me, circ, ax, d, p]) o.delete();
  return f;
}
/** A boolean without names (walls in their planes, tools). */
export function bool(k: Kernel, op: "fuse" | "cut" | "common", a: Shape, b: Shape, keep: Keep): Shape {
  const oc = k.oc as Any;
  const range = new oc.Message_ProgressRange();
  const Algo = op === "fuse" ? oc.BRepAlgoAPI_Fuse : op === "cut" ? oc.BRepAlgoAPI_Cut : oc.BRepAlgoAPI_Common;
  const algo = new Algo(a, b, range);
  range.delete();
  try {
    algo.Build();
    if (!algo.IsDone() || algo.HasErrors()) throw new FeatureError("The sheet metal outline could not be worked out.");
    algo.SimplifyResult(true, true, 1e-4);
    return keep(algo.Shape());
  } finally { algo.delete(); }
}
export function area(k: Kernel, face: Shape): number {
  const oc = k.oc as Any, g = new oc.GProp_GProps();
  oc.BRepGProp.SurfaceProperties(face, g, false, false);
  const v = g.Mass(); g.delete();
  return v;
}
/** Is a point of a wall's plane on its face (edges count)? */
export function inside(k: Kernel, face: Shape, p: Vec2): boolean {
  const oc = k.oc as Any;
  const pt = k.pnt([p[0], p[1], 0]), mv = new oc.BRepBuilderAPI_MakeVertex(pt), v = mv.Vertex();
  try { return distance(k, v, face) < 1e-6; } finally { v.delete(); mv.delete(); pt.delete(); }
}
/** The straight edges of a wall's face, as point pairs. */
export function straightEdges(k: Kernel, face: Shape): [Vec2, Vec2][] {
  const oc = k.oc as Any, out: [Vec2, Vec2][] = [];
  for (const e of k.sub(face, "edge")) {
    const ad = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(e));
    try {
      if (ad.GetType() !== oc.GeomAbs_CurveType.GeomAbs_Line) continue;
      const a = ad.Value(ad.FirstParameter()), b = ad.Value(ad.LastParameter());
      out.push([[a.X(), a.Y()], [b.X(), b.Y()]]);
      a.delete(); b.delete();
    } finally { ad.delete(); }
  }
  return out;
}
const TOL = 1e-4;
const distToSeg = (p: Vec2, a: Vec2, b: Vec2): number => {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy || 1e-18;
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
  return Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t);
};
/** The straight edge of a wall that a point lies on, as a side (the wall on its left), or null. */
export function sideAt(k: Kernel, w: SMWall, p: Vec2, along?: Vec2): Side | null {
  for (const [a, b] of straightEdges(k, w.face)) {
    if (distToSeg(p, a, b) > TOL) continue;
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (L < TOL) continue;
    const d: Vec2 = [(b[0] - a[0]) / L, (b[1] - a[1]) / L];
    if (along && Math.abs(along[0] * d[1] - along[1] * d[0]) > 1e-3) continue;
    const mid: Vec2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], e = Math.min(0.01, L / 10);
    return inside(k, w.face, [mid[0] - d[1] * e, mid[1] + d[0] * e]) ? { wall: w.id, p0: a, p1: b } : { wall: w.id, p0: b, p1: a };
  }
  return null;
}
/** One face out of a boolean's result: the largest (a cut that leaves crumbs keeps the wall). */
export function oneFace(k: Kernel, shape: Shape, what = "A wall of the sheet metal part would be cut away."): Shape {
  const faces = k.sub(shape, "face");
  if (!faces.length) throw new FeatureError(what);
  let best = faces[0], most = -1;
  if (faces.length > 1) for (const f of faces) { const a = area(k, f); if (a > most) { most = a; best = f; } }
  return best;
}

// ------------------------------------------------------------------ building the 3D part
const r2 = (v: number): number => { const x = Math.round(v * 100) / 100; return Object.is(x, -0) ? 0 : x; };

function wallSolid(k: Kernel, m: SMModel, w: SMWall, W: Mat, keep: Keep): NamedShape[] & { shape?: Shape } {
  const oc = k.oc as Any, t = m.thickness;
  const placed = xform(k, w.face, W, keep);
  const v = k.vec(mvec(W, [0, 0, t]));
  const prism = keep(new oc.BRepPrimAPI_MakePrism(placed, v, false, true));
  v.delete();
  prism.Build();
  if (!prism.IsDone()) throw new FeatureError("A wall of the sheet metal part could not be thickened.");
  const shape: Shape = keep(prism.Shape()), bottom = keep(prism.FirstShape()), top = keep(prism.LastShape());
  const inv = minv(W), pre = `${m.id}:${w.id}`;
  const faces = k.sub(shape, "face"), names: (string | null)[] = faces.map((f) => {
    if (f.IsSame(bottom)) return `${pre}:bottom`;
    if (f.IsSame(top)) return `${pre}:top`;
    const c = mpt(inv, k.centre(f, "face")), fr = k.faceFrame(f as Any);
    if (!fr) return `${pre}:side@c${r2(c[0])},${r2(c[1])}`;
    const n = mvec(inv, fr.normal);
    return `${pre}:side@${r2((Math.atan2(n[1], n[0]) * 180) / Math.PI)}:${r2(c[0] * n[0] + c[1] * n[1])}`;
  });
  k.settleNames(faces, names, `${pre}:side`, "face");
  const out: NamedShape[] & { shape?: Shape } = faces.map((f, i) => ({ name: names[i]!, shape: f }));
  out.shape = shape;
  return out;
}

export function bendSolid(k: Kernel, m: SMModel, b: SMBend, WA: Mat, keep: Keep): NamedShape[] & { shape?: Shape } {
  const oc = k.oc as Any, t = m.thickness;
  const A = sideFrame(b.a), W = mmul(WA, A.m), zc = axisZ(m, b);
  const profile = polyFace(k, [[0, 0, 0], [A.L, 0, 0], [A.L, 0, t], [0, 0, t]].map((p) => mpt(W, p as Vec3)), keep);
  const up = b.angle >= 0;
  const o = k.pnt(mpt(W, [0, 0, zc])), d = k.dir(mvec(W, [up ? 1 : -1, 0, 0])), ax = new oc.gp_Ax1(o, d);
  const rev = keep(new oc.BRepPrimAPI_MakeRevol(profile, ax, Math.abs(rad(b.angle)), true));
  ax.delete(); d.delete(); o.delete();
  rev.Build();
  if (!rev.IsDone()) throw new FeatureError("A bend could not be built. Try a larger bend radius.");
  const shape: Shape = keep(rev.Shape()), first = keep(rev.FirstShape()), last = keep(rev.LastShape());
  const pre = `${m.id}:${b.id}`;
  const faces = k.sub(shape, "face"), names: (string | null)[] = faces.map((f) => {
    if (f.IsSame(first)) return `${pre}:start`;
    if (f.IsSame(last)) return `${pre}:tip`;
    const ad = new oc.BRepAdaptor_Surface(f, true);
    try {
      if (ad.GetType() !== oc.GeomAbs_SurfaceType.GeomAbs_Cylinder) return `${pre}:end`;
      const cyl = ad.Cylinder(), r = cyl.Radius(); cyl.delete();
      return Math.abs(r - b.radius) < Math.abs(r - b.radius - t) ? `${pre}:in` : `${pre}:out`;
    } finally { ad.delete(); }
  });
  k.settleNames(faces, names, `${pre}:end`, "face");
  const out: NamedShape[] & { shape?: Shape } = faces.map((f, i) => ({ name: names[i]!, shape: f }));
  out.shape = shape;
  return out;
}

/** The solids a form adds to and removes from its wall, in the wall's coordinates turned to the model by W. */
function formTools(k: Kernel, m: SMModel, f: SMForm, W: Mat, keep: Keep): { add: Shape; cut: Shape } {
  const oc = k.oc as Any, t = m.thickness;
  // the form's own frame: x along it, z the way it stands out; a form on the bottom is the same thing turned over
  const c = Math.cos(rad(f.turn)), s = Math.sin(rad(f.turn));
  const F = mmul(W, f.up ? mframe([f.at[0], f.at[1], t], [c, s, 0], [-s, c, 0], [0, 0, 1]) : mframe([f.at[0], f.at[1], 0], [c, s, 0], [s, -c, 0], [0, 0, -1]));
  const h = f.height;
  if (f.type === "dimple") {
    const R = f.size / 2, top = Math.max(R * 0.2, R - h * Math.tan(rad(30)));
    const cone = (z0: number): Shape => {
      const prof = polyFace(k, [[0, 0, z0], [R, 0, z0], [top, 0, z0 + h], [0, 0, z0 + h]].map((p) => mpt(F, p as Vec3)), keep);
      const o = k.pnt(mpt(F, [0, 0, 0])), d = k.dir(mvec(F, [0, 0, 1])), ax = new oc.gp_Ax1(o, d);
      const rev = new oc.BRepPrimAPI_MakeRevol(prof, ax, true);
      const out = keep(rev.Shape());
      rev.delete(); ax.delete(); d.delete(); o.delete();
      return out;
    };
    return { add: cone(0), cut: cone(-t) };
  }
  // a louver: a ramp `width` long that rises to `height` and is open at its high end, `size` wide
  const L = f.size / 2, w = f.width;
  const wedge = (z0: number): Shape => {
    const prof = polyFace(k, [[-L, 0, z0], [-L, w, z0], [-L, w, z0 + h]].map((p) => mpt(F, p as Vec3)), keep);
    const v = k.vec(mvec(F, [f.size, 0, 0]));
    const pr = new oc.BRepPrimAPI_MakePrism(prof, v, false, true);
    const out = keep(pr.Shape());
    pr.delete(); v.delete();
    return out;
  };
  return { add: wedge(0), cut: wedge(-t) };
}

/** The solid of every connected piece of a model, by its root wall. */
export function buildPieces(k: Kernel, m: SMModel, keep: Keep): Map<string, NamedResult> {
  const { mat, root } = placements(m);
  const out = new Map<string, NamedResult>();
  for (const r of Object.keys(m.roots)) {
    const parts: (NamedShape[] & { shape?: Shape })[] = [];
    for (const w of m.walls) if (root.get(w.id) === r) parts.push(wallSolid(k, m, w, mat.get(w.id)!, keep));
    for (const b of m.bends) if (root.get(b.a.wall) === r) parts.push(bendSolid(k, m, b, mat.get(b.a.wall)!, keep));
    if (!parts.length) continue;
    let acc: { shape: Shape; faces: NamedShape[] } = { shape: parts[0].shape!, faces: parts[0] };
    for (let i = 1; i < parts.length; i++) {
      const res = k.boolean("fuse", acc, { shape: parts[i].shape!, faces: parts[i] }, m.id, keep);
      acc = { shape: res.shape, faces: k.namedFaces(res.shape, res.names, m.id) };
    }
    // what was cut out of a bend itself is cut out again (it is in no wall, so nothing else would bring it back)
    for (const b of m.bends) {
      if (root.get(b.a.wall) !== r || !b.voids) continue;
      for (const v of b.voids) {
        const tool = xform(k, v.solid, mat.get(b.a.wall)!, keep);
        const res = k.boolean("cut", acc, { shape: tool, faces: k.namedFaces(tool, () => `${m.id}:${b.id}:cut`, m.id) }, m.id, keep);
        acc = { shape: res.shape, faces: k.namedFaces(res.shape, res.names, m.id) };
      }
    }
    for (const f of m.forms) {
      if (root.get(f.wall) !== r) continue;
      const tools = formTools(k, m, f, mat.get(f.wall)!, keep);
      const tag = (s: Shape, what: string): { shape: Shape; faces: NamedShape[] } => ({ shape: s, faces: k.namedFaces(s, () => `${m.id}:${f.id}:${what}`, m.id) });
      let res = k.boolean("fuse", acc, tag(tools.add, "out"), m.id, keep);
      acc = { shape: res.shape, faces: k.namedFaces(res.shape, res.names, m.id) };
      res = k.boolean("cut", acc, tag(tools.cut, "in"), m.id, keep);
      acc = { shape: res.shape, faces: k.namedFaces(res.shape, res.names, m.id) };
    }
    const solids = k.solids(acc.shape);
    const index = new ShapeIndex<string>(k);
    for (const f of acc.faces) index.add(f.shape, f.name);
    out.set(r, { shape: solids.length === 1 ? solids[0] : acc.shape, names: (f) => index.get(f) ?? null });
  }
  for (const roll of m.rolls || []) out.set(roll.id, rollSolid(k, m, roll, keep));
  return out;
}

/** The half-angle of a roll's cone (0 for a cylinder), and the slant length of its wall. */
export function rollShape(roll: SMRoll): { alpha: number; slant: number } {
  const alpha = Math.atan2(roll.r1 - roll.r0, roll.height);
  return { alpha, slant: Math.hypot(roll.r1 - roll.r0, roll.height) };
}
/** A rolled cone or cylinder: its wall's section (square to the surface at both ends) turned about the axis. */
function rollSolid(k: Kernel, m: SMModel, roll: SMRoll, keep: Keep): NamedResult {
  const oc = k.oc as Any, t = m.thickness, { alpha } = rollShape(roll);
  const n: Vec3 = [Math.cos(alpha), 0, -Math.sin(alpha)];
  const P0: Vec3 = [roll.r0, 0, 0], P1: Vec3 = [roll.r1, 0, roll.height];
  const quad = [P0, [P0[0] + n[0] * t, 0, P0[2] + n[2] * t], [P1[0] + n[0] * t, 0, P1[2] + n[2] * t], P1].map((p) => mpt(roll.place, p as Vec3));
  const profile = polyFace(k, quad, keep);
  const o = k.pnt(mpt(roll.place, [0, 0, 0])), d = k.dir(mvec(roll.place, [0, 0, 1])), ax = new oc.gp_Ax1(o, d);
  const rev = keep(new oc.BRepPrimAPI_MakeRevol(profile, ax, rad(roll.sweep), true));
  ax.delete(); d.delete(); o.delete();
  rev.Build();
  if (!rev.IsDone()) throw new FeatureError("The rolled wall could not be built.");
  const shape: Shape = keep(rev.Shape()), first = keep(rev.FirstShape()), last = keep(rev.LastShape());
  const pre = `${m.id}:${roll.id}`, inv = minv(roll.place);
  const faces = k.sub(shape, "face"), names: (string | null)[] = faces.map((f) => {
    if (f.IsSame(first)) return `${pre}:seam-start`;
    if (f.IsSame(last)) return `${pre}:seam-end`;
    // a rim face has every corner at one end of the wall: at the same distance along its slant
    const s0 = roll.r0 * Math.sin(alpha), len = rollShape(roll).slant, tol = 1e-4 * Math.max(1, len);
    const along = k.sub(f, "vertex").map((v) => { const q = mpt(inv, k.vertexPoint(v)); return q[2] * Math.cos(alpha) + Math.hypot(q[0], q[1]) * Math.sin(alpha) - s0; });
    if (along.length && along.every((a) => Math.abs(a) < tol)) return `${pre}:bottom`;
    if (along.length && along.every((a) => Math.abs(a - len) < tol)) return `${pre}:top`;
    return null;
  });
  // of the two walls left, the inside one is the nearer to the axis
  const rest = faces.map((f, i) => ({ f, i })).filter((x) => names[x.i] === null).map((x) => { const c = mpt(inv, k.centre(x.f, "face")); return { ...x, r: Math.hypot(c[0], c[1]) - c[2] * Math.tan(alpha) }; }).sort((a, b) => a.r - b.r);
  rest.forEach((x, j) => { names[x.i] = j === 0 ? `${pre}:in` : `${pre}:out`; });
  k.settleNames(faces, names, `${pre}:edge`, "face");
  const index = new ShapeIndex<string>(k);
  faces.forEach((f, i) => index.add(f, names[i]!));
  const solids = k.solids(shape);
  return { shape: solids.length === 1 ? solids[0] : shape, names: (f) => index.get(f) ?? null };
}

// ------------------------------------------------------------------ the store, and a feature's way in and out
export const storeOf = (ctx: EvalContext): SMStore => ctx.extra<SMStore>(EXTRA) || {};

/** Build a model's bodies again and keep the model: what every sheet metal feature ends with. */
export function commit(ctx: EvalContext, model: SMModel): SMModel {
  const pieces = buildPieces(ctx.k, model, ctx.own);
  const bodies: SMModel["bodies"] = {}, built: SMModel["built"] = {};
  const roots = [...Object.keys(model.roots), ...(model.rolls || []).map((r) => r.id)];
  for (const [wall, id] of Object.entries(model.bodies)) if (!pieces.has(wall)) { const gone = ctx.body(id); if (gone) ctx.removeBody(gone); }
  roots.forEach((r, i) => {
    const piece = pieces.get(r);
    if (!piece) return;
    const old = model.bodies[r] ? ctx.body(model.bodies[r]) : undefined;
    const body = old ? ctx.replaceBody(old, piece.shape, piece.names) : ctx.addBody(piece.shape, piece.names, { suffix: i || ctx.feature.id !== model.id ? r.replace(/[^\w.-]/g, "_") : undefined, });
    bodies[r] = body.id; built[body.id] = body.shape;
  });
  // what other features did to the bodies that the definition could not take in is gone from here on: say so
  for (const note of new Set(model.pending || [])) ctx.warn(note);
  const next = { ...model, bodies, built };
  delete next.pending;
  ctx.setExtra(EXTRA, { ...storeOf(ctx), [model.id]: next });
  return next;
}

/** The model a body belongs to, with whatever other features did to the body since read into its walls. */
export function modelOfBody(ctx: EvalContext, bodyId: string, forEdit = true): SMModel {
  const m = Object.values(storeOf(ctx)).find((x) => Object.values(x.bodies).includes(bodyId));
  if (!m) throw ctx.fail("That part is not sheet metal. Start with Sheet metal model.");
  if (forEdit && m.finished) throw ctx.fail(`${m.name} is finished (Finish sheet metal model). Move this feature above the finish, or delete the finish.`);
  return absorb(ctx.k, m, (id) => ctx.body(id)?.shape, ctx.own);
}
export function modelById(ctx: EvalContext, id: string): SMModel {
  const m = storeOf(ctx)[id];
  if (!m) throw ctx.fail("The sheet metal model this feature belongs to is missing, suppressed or failed.");
  if (m.finished) throw ctx.fail(`${m.name} is finished (Finish sheet metal model). Move this feature above the finish, or delete the finish.`);
  return absorb(ctx.k, m, (b) => ctx.body(b)?.shape, ctx.own);
}

/**
 * Read what other features removed from a model's bodies back into its walls: the material missing from a body
 * since the model last built it is cut out of every wall it passes through.
 */
export function absorb(k: Kernel, m: SMModel, shapeOf: (body: string) => Shape | undefined, keep: Keep): SMModel {
  let out = m;
  const { mat, root } = placements(m);
  const pending: string[] = [];
  for (const [rootWall, bodyId] of Object.entries(m.bodies)) {
    const now = shapeOf(bodyId), was = m.built[bodyId];
    if (!now || !was || now === was || now.IsSame(was)) continue;
    // material another feature added is in no wall: the definition cannot hold it, and the next build leaves it out
    const added = bool(k, "cut", now, was, keep), more = k.solids(added).length ? k.volume(added) : 0;
    if (more > 1e-3) pending.push(`Material another feature added to ${m.name} (${Math.round(more * 10) / 10} mm³) is not part of the sheet metal part and is left out from this feature on. Add material with Tab or Flange, or after Finish sheet metal model.`);
    const removed = bool(k, "cut", was, now, keep);
    const gone = k.solids(removed).length ? k.volume(removed) : 0;
    if (gone < 1e-6) continue;
    let taken = 0;
    for (const w of m.walls) {
      if (root.get(w.id) !== rootWall) continue;
      const local = xform(k, removed, minv(mat.get(w.id)!), keep);
      // what is gone through the whole sheet: gone just inside the bottom face and just inside the top face (a
      // pocket, or a countersink's cone, is not: the wall has no way to hold it)
      const e = m.thickness * 0.02;
      const low = bool(k, "common", xform(k, w.face, mtrans(0, 0, e), keep), local, keep);
      if (!k.sub(low, "face").length) continue;
      const high = bool(k, "common", xform(k, w.face, mtrans(0, 0, m.thickness - e), keep), local, keep);
      if (!k.sub(high, "face").length) continue;
      const tool = bool(k, "common", xform(k, low, mtrans(0, 0, -e), keep), xform(k, high, mtrans(0, 0, e - m.thickness), keep), keep);
      const hits = k.sub(tool, "face");
      if (!hits.length) continue;
      for (const f of hits) taken += area(k, f) * m.thickness;
      out = withWall(out, { id: w.id, face: oneFace(k, bool(k, "cut", w.face, tool, keep)) });
    }
    // what was cut out of a bend is kept with the bend: the material itself (cut again at every build) and its
    // outline unrolled onto the bend's strip of the flat pattern
    if (gone - taken > Math.max(0.01, gone * 0.02)) for (const b0 of m.bends) {
      if (root.get(b0.a.wall) !== rootWall) continue;
      const b = out.bends.find((x) => x.id === b0.id)!;
      const WA = mat.get(b.a.wall)!, solid = bendSolid(k, m, b, WA, keep).shape!;
      const hit = bool(k, "common", solid, removed, keep);
      const v = k.solids(hit).length ? k.volume(hit) : 0;
      if (v < 1e-6) continue;
      const local = xform(k, hit, minv(WA), keep);
      const flat = unrollOnBend(k, m, b, xform(k, removed, minv(WA), keep), keep);
      taken += v;
      out = { ...out, bends: out.bends.map((x) => (x.id === b.id ? { ...x, voids: [...(x.voids || []), { solid: local, flat }] } : x)) };
    }
    // what was cut away but lies in no wall and no bend (it does not go through the sheet) is not carried
    if (gone - taken > Math.max(0.01, gone * 0.02)) pending.push(`Part of what another feature cut from ${m.name} (${Math.round((gone - taken) * 10) / 10} of ${Math.round(gone * 10) / 10} mm³) does not go through the sheet${(m.rolls || []).length ? " or is in a rolled wall made by Roll" : ""}: that part is not carried into the sheet metal part and comes back from this feature on. Cut through the sheet, or make the cut after Finish sheet metal model.`);
  }
  return pending.length ? { ...out, pending: [...(m.pending || []), ...pending] } : out;
}

/**
 * Where a solid (in wall a's coordinates) crosses a bend, unrolled: the outlines of what it takes out of the
 * bend's neutral surface, as polygons on the bend's strip of the flat pattern (x along the side frame, y the
 * developed distance from the bend's start).  Curved outlines are followed through points along them.
 */
export function unrollOnBend(k: Kernel, m: SMModel, b: SMBend, solid: Shape, keep: Keep): Vec2[][] {
  const oc = k.oc as Any, t = m.thickness, A = sideFrame(b.a), up = b.angle >= 0, zc = axisZ(m, b);
  const zn = up ? t * (1 - b.k) : t * b.k, rho = b.radius + b.k * t;
  const p0 = k.pnt(mpt(A.m, [0, 0, zn])), p1 = k.pnt(mpt(A.m, [A.L, 0, zn]));
  const me = new oc.BRepBuilderAPI_MakeEdge(p0, p1), edge = keep(me.Edge());
  const o = k.pnt(mpt(A.m, [0, 0, zc])), d = k.dir(mvec(A.m, [up ? 1 : -1, 0, 0])), ax = new oc.gp_Ax1(o, d);
  const rev = keep(new oc.BRepPrimAPI_MakeRevol(edge, ax, Math.abs(rad(b.angle)), true));
  for (const x of [ax, d, o, me, p1, p0]) x.delete();
  rev.Build();
  if (!rev.IsDone()) return [];
  const patch = keep(rev.Shape());
  const inv = minv(A.m), out: Vec2[][] = [];
  const dev = (p: Vec3): Vec2 => { const q = mpt(inv, p); const phi = Math.atan2(q[1], up ? zc - q[2] : q[2] - zc); return [q[0], Math.max(0, phi) * rho]; };
  for (const f of k.sub(bool(k, "common", patch, solid, keep), "face")) {
    const outer = keep(oc.BRepTools.OuterWire(oc.TopoDS.Face(f)));
    // the wire's edges, each as points along it, then joined end to end into one loop
    const runs: Vec2[][] = [];
    for (const e of k.sub(outer, "edge")) {
      const ad = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(e));
      try {
        const u0 = ad.FirstParameter(), u1 = ad.LastParameter();
        // a straight edge on a cylinder runs along it and stays straight; anything else (an arc, an ellipse) is followed
        const N = ad.GetType() === oc.GeomAbs_CurveType.GeomAbs_Line ? 1 : 72, run: Vec2[] = [];
        for (let i = 0; i <= N; i++) { const q = ad.Value(u0 + ((u1 - u0) * i) / N); run.push(dev(k.xyz(q))); q.delete(); }
        runs.push(run);
      } finally { ad.delete(); }
    }
    const pts: Vec2[] = runs.length ? runs.shift()!.slice() : [];
    const gap = (p: Vec2, q: Vec2): number => Math.hypot(p[0] - q[0], p[1] - q[1]);
    while (runs.length) {
      const tail = pts[pts.length - 1];
      let best = 0, flip = false, least = Infinity;
      runs.forEach((r, i) => { const g0 = gap(r[0], tail), g1 = gap(r[r.length - 1], tail); if (g0 < least) { least = g0; best = i; flip = false; } if (g1 < least) { least = g1; best = i; flip = true; } });
      const r = runs.splice(best, 1)[0];
      pts.push(...(flip ? r.reverse() : r).slice(1));
    }
    if (pts.length > 3 && gap(pts[0], pts[pts.length - 1]) < 1e-6) pts.pop();
    if (pts.length >= 3) out.push(pts);
  }
  return out;
}

// ------------------------------------------------------------------ what a pick in the model means
export interface WallHit { wall: SMWall; /** the pick is on the top face (z = thickness), not the bottom */ top: boolean; side?: Side; at: Vec2 }

const zOf = (m: SMModel, z: number): boolean | null => (Math.abs(z) < TOL ? false : Math.abs(z - m.thickness) < TOL ? true : null);

/** The wall edge a picked edge of the body lies on. */
export function locateEdge(k: Kernel, m: SMModel, edge: Shape): WallHit | null {
  const vs = k.sub(edge, "vertex");
  if (vs.length !== 2) return null;
  const P = vs.map((v) => k.vertexPoint(v));
  const { mat } = placements(m);
  for (const w of m.walls) {
    const inv = minv(mat.get(w.id)!), a = mpt(inv, P[0]), b = mpt(inv, P[1]);
    const top = zOf(m, a[2]);
    if (top === null || Math.abs(a[2] - b[2]) > TOL) continue;
    const mid: Vec2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const side = sideAt(k, w, mid, [(b[0] - a[0]) / L, (b[1] - a[1]) / L]);
    if (side) return { wall: w, top, side, at: mid };
  }
  return null;
}
/** The wall a picked face of the body is a top, a bottom or an edge face of. */
export function locateFace(k: Kernel, m: SMModel, face: Shape): WallHit | null {
  const fr = k.faceFrame(face as Any);
  if (!fr) return null;
  const c = k.centre(face, "face"), { mat } = placements(m);
  for (const w of m.walls) {
    const inv = minv(mat.get(w.id)!), p = mpt(inv, c), n = mvec(inv, fr.normal);
    if (Math.abs(Math.abs(n[2]) - 1) < 1e-6) {
      const top = zOf(m, p[2]);
      if (top !== null && inside(k, w.face, [p[0], p[1]])) return { wall: w, top, at: [p[0], p[1]] };
    } else if (Math.abs(n[2]) < 1e-6 && p[2] > -TOL && p[2] < m.thickness + TOL) {
      const side = sideAt(k, w, [p[0], p[1]], [-n[1], n[0]]);
      if (side) return { wall: w, top: true, side, at: [p[0], p[1]] };
    }
  }
  return null;
}
/** The wall a point of the model is on the boundary of, top or bottom. */
export function locatePoint(k: Kernel, m: SMModel, p: Vec3): WallHit | null {
  const { mat } = placements(m);
  for (const w of m.walls) {
    const q = mpt(minv(mat.get(w.id)!), p), top = zOf(m, q[2]);
    if (top !== null && inside(k, w.face, [q[0], q[1]])) return { wall: w, top, at: [q[0], q[1]] };
  }
  return null;
}
/** The bend a face of the body belongs to, by its name. */
export const bendOfFace = (m: SMModel, name: string): SMBend | undefined => m.bends.find((b) => name.startsWith(`${m.id}:${b.id}:`));
