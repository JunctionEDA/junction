// analysis.ts — the numbers behind the surface analyses: draft against a pull direction, curvature (Gaussian,
// mean, the smallest radius), the curvature comb of a curve, the angle between the faces along an edge, and
// wall thickness.  Pure of the page: the worker services (services/analysis-*.ts) and the assistant's checks
// (mcp/analysis-checks.ts) call these; a viewport shader colours a body by the per-vertex values, which are in
// the order of the body's own mesh (kernel/tessellate.ts), so they go straight into a vertex attribute.
//
// Signs.  Draft: degrees a face leans back from the pull direction: positive, it faces the pull and comes free;
// 0, a wall parallel to the pull; negative, an undercut for that half of the mould.  Curvature: positive where
// the surface bulges out of the material (the outside of a ball), negative where it is hollow.
import { cross, dot, length, normalize, scale, sub, type Vec3 } from "../core/geometry";
import type { Kernel } from "../kernel/occ";
import type { BodyMesh } from "../kernel/protocol";
import type { NamedShape, Shape } from "../kernel/types";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

const r4 = (v: number): number => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : v);
const deg = (rad: number): number => (rad * 180) / Math.PI;
const at3 = (a: ArrayLike<number>, i: number): Vec3 => [a[i * 3], a[i * 3 + 1], a[i * 3 + 2]];

/** The vertices each named face of a mesh uses. */
function faceVertices(mesh: BodyMesh): { name: string; vertices: number[] }[] {
  return mesh.faces.names.map((name, f) => {
    const seen = new Set<number>(), s = mesh.faces.start[f], n = mesh.faces.count[f];
    for (let i = s; i < s + n; i++) seen.add(mesh.indices[i]);
    return { name, vertices: Array.from(seen) };
  });
}

// ---------------------------------------------------------------------------------------------------- draft

export type DraftClass = "positive" | "negative" | "low" | "split";
export interface DraftFace { name: string; min: number; max: number; class: DraftClass }
export interface DraftResult {
  /** degrees per mesh vertex, in the mesh's vertex order */
  values: Float32Array;
  faces: DraftFace[];
  /** how many faces are in each class */
  counts: { [c in DraftClass]: number };
}

/**
 * Draft of a meshed body against a pull direction.  A face is "positive" or "negative" when all of it leans at
 * least `minAngle` degrees one way, "low" when some of it leans less than that, and "split" when it leans both
 * ways (the parting line crosses it).
 */
export function draftOfMesh(mesh: BodyMesh, direction: Vec3, minAngle = 0): DraftResult {
  const d = normalize(direction), n = mesh.positions.length / 3;
  const values = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = at3(mesh.normals, i), l = length(v) || 1;
    values[i] = deg(Math.asin(Math.max(-1, Math.min(1, dot(v, d) / l))));
  }
  const counts = { positive: 0, negative: 0, low: 0, split: 0 };
  const eps = 1e-3, limit = Math.max(0, minAngle);
  const faces = faceVertices(mesh).map(({ name, vertices }): DraftFace => {
    let min = Infinity, max = -Infinity;
    for (const i of vertices) { if (values[i] < min) min = values[i]; if (values[i] > max) max = values[i]; }
    if (!vertices.length) { min = 0; max = 0; }
    const c: DraftClass = min < -eps && max > eps ? "split" : Math.min(Math.abs(min), Math.abs(max)) < limit - eps || (limit === 0 && Math.abs(min) < eps && Math.abs(max) < eps) ? "low" : max > 0 ? "positive" : "negative";
    counts[c]++;
    return { name, min: r4(min), max: r4(max), class: c };
  });
  return { values, faces, counts };
}

// ------------------------------------------------------------------------------------------------ curvature

export type CurvatureKind = "gaussian" | "mean" | "max" | "min" | "radius";
export interface PointCurvature { gaussian: number; mean: number; k1: number; k2: number }

/** A face ready to be asked for its curvature at points. */
interface FaceProbe { at(p: Vec3): PointCurvature | null; type: string; dispose(): void }

const SURFACE_TYPES: [string, string][] = [["GeomAbs_Plane", "plane"], ["GeomAbs_Cylinder", "cylinder"], ["GeomAbs_Cone", "cone"], ["GeomAbs_Sphere", "sphere"], ["GeomAbs_Torus", "torus"], ["GeomAbs_BezierSurface", "bezier"], ["GeomAbs_BSplineSurface", "bspline"], ["GeomAbs_SurfaceOfRevolution", "revolved"], ["GeomAbs_SurfaceOfExtrusion", "extruded"], ["GeomAbs_OffsetSurface", "offset"]];

function probe(k: Kernel, face: Shape): FaceProbe {
  const oc = k.oc as Any, f = oc.TopoDS.Face(face);
  const bin: { delete(): void }[] = [], keep = <T extends { delete(): void }>(o: T): T => { bin.push(o); return o; };
  const ad = keep(new oc.BRepAdaptor_Surface(f, true));
  const kind = ad.GetType();
  const type = (SURFACE_TYPES.find(([name]) => kind === oc.GeomAbs_SurfaceType[name]) || ["", "other"])[1];
  const reversed = face.Orientation() === oc.TopAbs_Orientation.TopAbs_REVERSED;
  const P = keep(new oc.gp_Pnt(0, 0, 0)), V = [0, 1, 2, 3, 4].map(() => keep(new oc.gp_Vec(0, 0, 0)));
  const atUV = (u: number, v: number): PointCurvature | null => {
    ad.D2(u, v, P, V[0], V[1], V[2], V[3], V[4]);
    const su = k.xyz(V[0]), sv = k.xyz(V[1]), suu = k.xyz(V[2]), svv = k.xyz(V[3]), suv = k.xyz(V[4]);
    let n = cross(su, sv);
    const E = dot(su, su), F = dot(su, sv), G = dot(sv, sv), w = E * G - F * F;
    if (!(w > 1e-18 * Math.max(1, E * G)) || length(n) < 1e-12) return null;   // a pole or an apex
    n = scale(normalize(n), reversed ? -1 : 1);
    // convex positive: the surface falls away from its outward normal
    const L = -dot(suu, n), Mm = -dot(suv, n), N = -dot(svv, n);
    const gaussian = (L * N - Mm * Mm) / w, mean = (E * N - 2 * F * Mm + G * L) / (2 * w);
    const root = Math.sqrt(Math.max(0, mean * mean - gaussian));
    return { gaussian, mean, k1: mean + root, k2: mean - root };
  };
  const b = oc.BRepTools.UVBounds(f, 0, 0, 0, 0);
  // the same everywhere: asked once
  if (type === "plane" || type === "cylinder" || type === "sphere") {
    const c = atUV((b.UMin + b.UMax) / 2, (b.VMin + b.VMax) / 2) || { gaussian: 0, mean: 0, k1: 0, k2: 0 };
    return { type, at: () => c, dispose: () => { for (const o of bin) { try { o.delete(); } catch (x) { /* gone */ } } } };
  }
  const surf = keep(oc.BRep_Tool.Surface(f));
  const pr = keep(new oc.GeomAPI_ProjectPointOnSurf());
  const du = (b.UMax - b.UMin) * 0.01, dv = (b.VMax - b.VMin) * 0.01;
  pr.Init(surf, b.UMin - du, b.UMax + du, b.VMin - dv, b.VMax + dv, oc.Extrema_ExtAlgo.Extrema_ExtAlgo_Grad);
  const Q = keep(new oc.gp_Pnt(0, 0, 0));
  return {
    type,
    at: (p) => {
      Q.SetCoord(p[0], p[1], p[2]);
      try { pr.Perform(Q); } catch (x) { return null; }
      if (!pr.IsDone() || !pr.NbPoints()) return null;
      const uv = pr.LowerDistanceParameters(0, 0);
      return atUV(uv.U, uv.V);
    },
    dispose: () => { for (const o of bin) { try { o.delete(); } catch (x) { /* gone */ } } },
  };
}

const valueOf = (c: PointCurvature, kind: CurvatureKind): number => {
  if (kind === "gaussian") return c.gaussian;
  if (kind === "mean") return c.mean;
  if (kind === "max") return c.k1;
  if (kind === "min") return c.k2;
  const m = Math.max(Math.abs(c.k1), Math.abs(c.k2));
  return m > 1e-12 ? 1 / m : Infinity;
};

export interface CurvatureFace {
  name: string;
  /** plane, cylinder, cone, sphere, torus, bspline, … */
  type: string;
  /** 1/mm² and 1/mm: the least and the most over the face */
  gaussian: [number, number]; mean: [number, number];
  /** mm: the tightest bend on the face (null: flat), and where */
  minRadius: number | null; at: Vec3 | null;
}
export interface CurvatureResult {
  /** `kind` per mesh vertex, in the mesh's vertex order (NaN where the surface has none: a pole, an apex); radius is Infinity on a flat face */
  values: Float32Array;
  faces: CurvatureFace[];
  minRadius: number | null; at: Vec3 | null; face: string | null;
}

/** Curvature of a meshed body: per vertex (a vertex shared by two faces takes the last face's) and per face. */
export function curvatureOf(k: Kernel, faces: readonly NamedShape[], mesh: BodyMesh, kind: CurvatureKind = "gaussian"): CurvatureResult {
  const values = new Float32Array(mesh.positions.length / 3).fill(NaN);
  const byName = new Map(faces.map((f) => [f.name, f.shape]));
  const out: CurvatureFace[] = [];
  let minRadius: number | null = null, where: Vec3 | null = null, face: string | null = null;
  for (const { name, vertices } of faceVertices(mesh)) {
    const shape = byName.get(name);
    if (!shape) continue;
    const pb = probe(k, shape);
    try {
      const g: [number, number] = [Infinity, -Infinity], h: [number, number] = [Infinity, -Infinity];
      let tight = Infinity, at: Vec3 | null = null;
      for (const i of vertices) {
        const p = at3(mesh.positions, i), c = pb.at(p);
        if (!c) continue;
        values[i] = valueOf(c, kind);
        if (c.gaussian < g[0]) g[0] = c.gaussian; if (c.gaussian > g[1]) g[1] = c.gaussian;
        if (c.mean < h[0]) h[0] = c.mean; if (c.mean > h[1]) h[1] = c.mean;
        const r = valueOf(c, "radius");
        if (r < tight) { tight = r; at = p; }
      }
      if (!Number.isFinite(g[0])) { g[0] = g[1] = h[0] = h[1] = 0; }
      const mr = Number.isFinite(tight) ? r4(tight) : null;
      out.push({ name, type: pb.type, gaussian: [g[0], g[1]], mean: [h[0], h[1]], minRadius: mr, at: mr === null || !at ? null : (at.map(r4) as Vec3) });
      if (mr !== null && (minRadius === null || mr < minRadius)) { minRadius = mr; where = at ? (at.map(r4) as Vec3) : null; face = name; }
    } finally { pb.dispose(); }
  }
  return { values, faces: out, minRadius, at: where, face };
}

// ----------------------------------------------------------------------------------------------------- comb

export interface CombResult {
  /** x y z after x y z: the points along the curve, the unit direction of travel, and the unit direction the curve bends towards (0 0 0 where it is straight) */
  points: number[]; tangents: number[]; normals: number[];
  /** 1/mm at each point; a tooth of the comb is point − normal × curvature × scale */
  curvature: number[];
  /** mm from the start to each point */
  distance: number[];
  length: number; maxCurvature: number;
  /** mm: the tightest bend (null: straight) */
  minRadius: number | null;
}

/** The curvature comb of an edge or a wire: `samples` + 1 points evenly in its parameter. */
export function combOf(k: Kernel, curve: Shape, samples = 64): CombResult {
  const oc = k.oc as Any;
  const isWire = curve.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_WIRE;
  const ad = isWire ? new oc.BRepAdaptor_CompCurve(oc.TopoDS.Wire(curve), false) : new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(curve));
  const P = new oc.gp_Pnt(0, 0, 0), D1 = new oc.gp_Vec(0, 0, 0), D2 = new oc.gp_Vec(0, 0, 0);
  try {
    const n = Math.max(2, Math.min(2048, Math.round(samples)));
    const u0 = ad.FirstParameter(), u1 = ad.LastParameter();
    const out: CombResult = { points: [], tangents: [], normals: [], curvature: [], distance: [], length: 0, maxCurvature: 0, minRadius: null };
    let last: Vec3 | null = null, dist = 0;
    for (let i = 0; i <= n; i++) {
      ad.D2(u0 + ((u1 - u0) * i) / n, P, D1, D2);
      const p = k.xyz(P), v1 = k.xyz(D1), v2 = k.xyz(D2), s = length(v1);
      if (last) dist += length(sub(p, last));
      last = p;
      const t = s > 1e-12 ? scale(v1, 1 / s) : ([0, 0, 0] as Vec3);
      // the part of the second derivative across the curve, over the speed squared
      const kv = s > 1e-12 ? scale(sub(v2, scale(t, dot(v2, t))), 1 / (s * s)) : ([0, 0, 0] as Vec3);
      const kappa = length(kv), nn = kappa > 1e-12 ? scale(kv, 1 / kappa) : ([0, 0, 0] as Vec3);
      out.points.push(...p); out.tangents.push(...t); out.normals.push(...nn); out.curvature.push(kappa); out.distance.push(dist);
      if (kappa > out.maxCurvature) out.maxCurvature = kappa;
    }
    out.length = dist;
    out.minRadius = out.maxCurvature > 1e-12 ? 1 / out.maxCurvature : null;
    return out;
  } finally { for (const o of [ad, P, D1, D2]) o.delete(); }
}

// ------------------------------------------------------------------------------------------------- dihedral

export interface DihedralResult {
  /** x y z after x y z, and at each point: the angle between the two faces' normals in degrees (0: they meet smoothly) and the gap between the faces' curvatures across the edge in 1/mm (0 with a 0 angle: curvature-continuous) */
  points: number[]; angle: number[]; curvatureGap: number[];
  min: number; max: number; maxCurvatureGap: number;
  /** "sharp": an edge you can feel; "tangent": the faces meet smoothly (G1); "curvature": and bend alike across it (G2) */
  continuity: "sharp" | "tangent" | "curvature";
  /** whether the edge is an outside corner (meaningful when sharp) */
  convex: boolean;
}

/** A face's outward normal and its curvature in a direction, at the point of it nearest `p`. */
function across(k: Kernel, face: Shape, p: Vec3, dir: Vec3): { n: Vec3; kappa: number } | null {
  const oc = k.oc as Any, f = oc.TopoDS.Face(face);
  const bin: { delete(): void }[] = [], keep = <T extends { delete(): void }>(o: T): T => { bin.push(o); return o; };
  try {
    const surf = keep(oc.BRep_Tool.Surface(f)), Q = keep(new oc.gp_Pnt(p[0], p[1], p[2]));
    const pr = keep(new oc.GeomAPI_ProjectPointOnSurf(Q, surf, oc.Extrema_ExtAlgo.Extrema_ExtAlgo_Grad));
    if (!pr.IsDone() || !pr.NbPoints()) return null;
    const uv = pr.LowerDistanceParameters(0, 0);
    const ad = keep(new oc.BRepAdaptor_Surface(f, true));
    const P = keep(new oc.gp_Pnt(0, 0, 0)), V = [0, 1, 2, 3, 4].map(() => keep(new oc.gp_Vec(0, 0, 0)));
    ad.D2(uv.U, uv.V, P, V[0], V[1], V[2], V[3], V[4]);
    const su = k.xyz(V[0]), sv = k.xyz(V[1]);
    let n = cross(su, sv);
    if (length(n) < 1e-12) return null;
    n = scale(normalize(n), face.Orientation() === oc.TopAbs_Orientation.TopAbs_REVERSED ? -1 : 1);
    // dir = a·su + b·sv (least squares in the tangent plane), then II(a, b) / I(a, b)
    const E = dot(su, su), F = dot(su, sv), G = dot(sv, sv), w = E * G - F * F;
    if (!(w > 1e-18)) return { n, kappa: 0 };
    const x = dot(dir, su), y = dot(dir, sv), a = (G * x - F * y) / w, b = (E * y - F * x) / w;
    const L = -dot(k.xyz(V[2]), n), Mm = -dot(k.xyz(V[4]), n), N = -dot(k.xyz(V[3]), n);
    const first = E * a * a + 2 * F * a * b + G * b * b;
    return { n, kappa: first > 1e-18 ? (L * a * a + 2 * Mm * a * b + N * b * b) / first : 0 };
  } finally { for (const o of bin) { try { o.delete(); } catch (x) { /* gone */ } } }
}

/** How two faces meet along the edge between them. */
export function dihedralOf(k: Kernel, edge: Shape, a: Shape, b: Shape, samples = 16): DihedralResult {
  const oc = k.oc as Any;
  const ad = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(edge)), P = new oc.gp_Pnt(0, 0, 0), D = new oc.gp_Vec(0, 0, 0);
  try {
    const n = Math.max(1, Math.min(512, Math.round(samples)));
    const u0 = ad.FirstParameter(), u1 = ad.LastParameter();
    const out: DihedralResult = { points: [], angle: [], curvatureGap: [], min: Infinity, max: 0, maxCurvatureGap: 0, continuity: "sharp", convex: false };
    let turn = 0;
    for (let i = 0; i <= n; i++) {
      // a little in from the ends, where a third face comes in
      const f = n === 1 ? 0.5 * i + 0.25 : Math.max(0.01, Math.min(0.99, i / n));
      ad.D1(u0 + (u1 - u0) * f, P, D);
      const p = k.xyz(P), t = normalize(k.xyz(D));
      const fa = across(k, a, p, t);
      if (!fa) continue;
      // each face's curvature across the edge: in its own tangent plane, square to the edge
      const ca = across(k, a, p, normalize(cross(fa.n, t))), fb = across(k, b, p, t);
      if (!ca || !fb) continue;
      const cb = across(k, b, p, normalize(cross(fb.n, t)));
      if (!cb) continue;
      const ang = deg(Math.acos(Math.max(-1, Math.min(1, dot(ca.n, cb.n)))));
      const gap = Math.abs(ca.kappa - cb.kappa);
      out.points.push(...p); out.angle.push(r4(ang)); out.curvatureGap.push(gap);
      if (ang < out.min) out.min = ang; if (ang > out.max) out.max = ang;
      if (gap > out.maxCurvatureGap) out.maxCurvatureGap = gap;
      turn += dot(cross(ca.n, cb.n), t);
    }
    if (!out.angle.length) { out.min = 0; return out; }
    out.min = r4(out.min); out.max = r4(out.max);
    // tangent within a tenth of a degree; curvature-continuous when the bends differ by under 1% of the larger (or both are flat)
    const scaleOf = Math.max(1e-6, out.maxCurvatureGap);
    out.continuity = out.max > 0.1 ? "sharp" : out.maxCurvatureGap < 1e-6 || scaleOf < 1e-4 ? "curvature" : "tangent";
    out.convex = turn !== 0 && convexSide(k, edge, a, turn);
    return out;
  } finally { for (const o of [ad, P, D]) o.delete(); }
}

/** Whether the corner along an edge sticks out: the edge runs anticlockwise round face `a` seen from outside. */
function convexSide(k: Kernel, edge: Shape, a: Shape, turn: number): boolean {
  const oc = k.oc as Any;
  // the edge as face `a` holds it says which way it runs round the face
  const mine = k.sub(a, "edge").find((e) => e.IsSame(edge));
  const reversed = !!mine && mine.Orientation() === oc.TopAbs_Orientation.TopAbs_REVERSED;
  return reversed ? turn < 0 : turn > 0;
}

// ------------------------------------------------------------------------------------------------ thickness

export interface ThicknessResult {
  /** mm of material behind each mesh vertex, straight in along the surface's normal (NaN: not sampled, or nothing behind it) */
  values: Float32Array;
  min: number | null; at: Vec3 | null; face: string | null;
  /** how many vertices were measured, of how many */
  sampled: number; of: number;
}

/**
 * Wall thickness of a meshed body: from each vertex, straight into the material until it comes out.  On a big
 * mesh only every n-th vertex is measured (`budget` ray-triangle tests), the rest are NaN.
 */
export function thicknessOfMesh(mesh: BodyMesh, budget = 60e6): ThicknessResult {
  const P = mesh.positions, I = mesh.indices, N = mesh.normals, tris = I.length / 3, verts = P.length / 3;
  const values = new Float32Array(verts).fill(NaN);
  const out: ThicknessResult = { values, min: null, at: null, face: null, sampled: 0, of: verts };
  if (tris < 4) return out;
  // triangles as corner + two sides, once
  const T = new Float64Array(tris * 9);
  for (let t = 0; t < tris; t++) {
    const a = I[t * 3] * 3, b = I[t * 3 + 1] * 3, c = I[t * 3 + 2] * 3;
    for (let x = 0; x < 3; x++) { T[t * 9 + x] = P[a + x]; T[t * 9 + 3 + x] = P[b + x] - P[a + x]; T[t * 9 + 6 + x] = P[c + x] - P[a + x]; }
  }
  const step = Math.max(1, Math.ceil((verts * tris) / Math.max(1, budget)));
  let best = Infinity, bestAt = -1;
  for (let v = 0; v < verts; v += step) {
    const nl = Math.hypot(N[v * 3], N[v * 3 + 1], N[v * 3 + 2]);
    if (nl < 1e-9) continue;
    const dx = -N[v * 3] / nl, dy = -N[v * 3 + 1] / nl, dz = -N[v * 3 + 2] / nl;
    const ox = P[v * 3], oy = P[v * 3 + 1], oz = P[v * 3 + 2];
    let near = Infinity;
    for (let t = 0; t < tris; t++) {
      const o = t * 9;
      const e1x = T[o + 3], e1y = T[o + 4], e1z = T[o + 5], e2x = T[o + 6], e2y = T[o + 7], e2z = T[o + 8];
      const hx = dy * e2z - dz * e2y, hy = dz * e2x - dx * e2z, hz = dx * e2y - dy * e2x;
      const det = e1x * hx + e1y * hy + e1z * hz;
      if (det > -1e-12 && det < 1e-12) continue;
      const sx = ox - T[o], sy = oy - T[o + 1], sz = oz - T[o + 2];
      const u = (sx * hx + sy * hy + sz * hz) / det;
      if (u < -1e-9 || u > 1 + 1e-9) continue;
      const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
      const w = (dx * qx + dy * qy + dz * qz) / det;
      if (w < -1e-9 || u + w > 1 + 1e-9) continue;
      const dist = (e2x * qx + e2y * qy + e2z * qz) / det;
      if (dist > 1e-5 && dist < near) near = dist;
    }
    out.sampled++;
    if (!Number.isFinite(near)) continue;
    values[v] = near;
    if (near < best) { best = near; bestAt = v; }
  }
  if (bestAt >= 0) {
    out.min = r4(best); out.at = at3(P, bestAt).map(r4) as Vec3;
    const hit = faceVertices(mesh).find((f) => f.vertices.includes(bestAt));
    out.face = hit ? hit.name : null;
  }
  return out;
}
