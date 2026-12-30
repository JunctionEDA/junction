// tessellate.ts — a body as triangles and line segments for the viewport, with the ranges that belong to each
// named face and edge.  Uses the mesh extractors compiled into the kernel build (one call per body, the
// buffers read straight out of the wasm heap).
import type { BodyMesh } from "./protocol";
import type { Kernel } from "./occ";
import type { Body } from "./types";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Chord tolerance in millimetres and angular tolerance in radians. */
export interface MeshQuality { linear: number; angular: number }
/** The finest a body is ever meshed (what a small, simple part gets). */
export const DEFAULT_QUALITY: MeshQuality = { linear: 0.05, angular: 0.3 };

/**
 * How finely to mesh this body for the screen.  A fixed tolerance is wrong at both ends: too coarse for a
 * watch part, and on a large part with hundreds of small features (a 20 × 20 pattern of holes) it spends
 * seconds on roundness nobody can see at the size the part is looked at.  So:
 *
 *   linear   half a thousandth of the body's diagonal, between 0.01 and 0.5 mm (a 100 mm part: 0.05 mm)
 *   angular  0.3 rad; 0.5 on a body of more than 150 faces and 0.8 on one of more than 300.  The angle is what
 *            decides how many segments a SMALL hole or fillet gets (the chord limit only bites on large radii),
 *            and the mesher's time grows faster than the number of points on a face's boundaries.
 *
 * Measured on a 200 mm plate with 400 holes (static/tests/mechanical-patterns.test.js prints it): 4.0 s of
 * meshing at the fixed 0.05 mm / 0.3 rad, 0.7 s with this.
 */
export function qualityFor(k: Kernel, body: Body): MeshQuality {
  const oc = k.oc as any;
  let diagonal = 0;
  const box = new oc.Bnd_Box();
  try {
    oc.BRepBndLib.Add(body.shape, box, false);
    if (!box.IsVoid()) diagonal = Math.hypot(box.GetXMax() - box.GetXMin(), box.GetYMax() - box.GetYMin(), box.GetZMax() - box.GetZMin());
  } catch (e) { /* a shape with no box: the default below */ } finally { box.delete(); }
  const faces = body.topo.faces.length;
  return {
    linear: diagonal > 0 ? Math.min(0.5, Math.max(0.01, diagonal * 0.0005)) : DEFAULT_QUALITY.linear,
    angular: faces > 300 ? 0.8 : faces > 150 ? 0.5 : DEFAULT_QUALITY.angular,
  };
}

/** The box of the whole torus a face lies on, or null when it lies on another kind of surface. */
function torusBox(oc: any, face: unknown): number[] | null {
  const ad = new oc.BRepAdaptor_Surface(face, false);
  try {
    if (ad.GetType() !== oc.GeomAbs_SurfaceType.GeomAbs_Torus) return null;
    // this kernel build does not hand out gp_Torus: the centre, the axis and the two radii are read off four of its points
    const at = (u: number, v: number): number[] => { const p = ad.Value(u, v), r = [p.X(), p.Y(), p.Z()]; p.delete(); return r; };
    const a = at(0, 0), b = at(Math.PI, 0), c = at(0, Math.PI), d = at(0, Math.PI / 2);
    const o = a.map((v, i) => (v + b[i]) / 2), outer = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) / 2, x = a.map((v, i) => (v - o[i]) / outer);
    const inner = c.reduce((s, v, i) => s + (v - o[i]) * x[i], 0), ring = (outer + inner) / 2, tube = (outer - inner) / 2;
    // along an axis of the model the ring reaches as far as it is not tilted out of it, and the tube its radius more
    const half = d.map((v, i) => ring * Math.sqrt(Math.max(0, 1 - ((v - o[i] - ring * x[i]) / tube) ** 2)) + tube);
    return [...o.map((v, i) => v - half[i]), ...o.map((v, i) => v + half[i])];
  } finally { ad.delete(); }
}

const boxes = new WeakMap<object, readonly number[] | null>();
/** What a box may be short of BRepBndLib::AddOptimal's, in mm (its own search stops at 1e-7). */
const BOX_SLACK = 1e-6;
/**
 * The six numbers of `exactBox` as BRepBndLib::AddOptimal has them, or null when nothing is in the shape.
 *
 * AddOptimal is quick on planes, cylinders, cones and spheres, but it searches for the extremes of a torus, some
 * 7 ms a face in this build: on a plate with 45 rounded bosses that was 0.32 of its 0.33 s, more than meshing the
 * plate, every time the part changed.  A piece of a torus lies within the box of the whole one, which is plain
 * arithmetic; where the other faces span that box already (the round of a boss, of a hole, of a corner: nearly
 * all of them) the piece cannot reach further, and nothing is searched.
 *
 * A shape is not changed once it is made, so its box is worked out once and kept for as long as the shape is held:
 * the mesh, the mass properties and the measuring services all ask for it.
 */
export function tightBox(k: Kernel, shape: unknown): readonly number[] | null {
  const had = boxes.get(shape as object);
  if (had !== undefined) return had;
  const oc = k.oc as any, E = oc.TopAbs_ShapeEnum, box = new oc.Bnd_Box(), mine: { delete(): void }[] = [box];
  const add = (s: unknown) => oc.BRepBndLib.AddOptimal(s, box, false, false);
  const read = (): number[] | null => box.IsVoid() ? null : [box.GetXMin(), box.GetYMin(), box.GetZMin(), box.GetXMax(), box.GetYMax(), box.GetZMax()];
  const each = (what: unknown, outside: unknown, fn: (s: any) => void) => {
    const ex = new oc.TopExp_Explorer(shape, what, outside); mine.push(ex);
    for (; ex.More(); ex.Next()) { const s = ex.Current(); mine.push(s); fn(s); }
  };
  try {
    const flat: unknown[] = [], round: { face: unknown; reach: number[] }[] = [];
    each(E.TopAbs_FACE, E.TopAbs_SHAPE, (s) => { const face = oc.TopoDS.Face(s); mine.push(face); const reach = torusBox(oc, face); if (reach) round.push({ face, reach }); else flat.push(face); });
    if (!round.length) add(shape);
    else {
      flat.forEach(add);
      each(E.TopAbs_EDGE, E.TopAbs_FACE, add); each(E.TopAbs_VERTEX, E.TopAbs_EDGE, add);   // what is on no face, and on no edge
      for (const { face, reach } of round) {
        const b = read();
        if (!b || ![0, 1, 2].every((i) => reach[i] >= b[i] - BOX_SLACK && reach[i + 3] <= b[i + 3] + BOX_SLACK)) add(face);
      }
    }
    const b = read();
    boxes.set(shape as object, b);
    return b;
  } finally { for (const o of mine.reverse()) o.delete(); }
}

/** The tight box of a shape from its exact geometry, [xmin, ymin, zmin, xmax, ymax, zmax]; null when it has none.  The caller's own copy. */
export function exactBox(k: Kernel, shape: unknown): BodyMesh["bbox"] | null {
  try {
    const b = tightBox(k, shape);
    return b && b.every((v) => Number.isFinite(v)) ? b.slice() as BodyMesh["bbox"] : null;
  } catch (e) { return null; }
}

export function tessellate(k: Kernel, body: Body, q: MeshQuality = qualityFor(k, body)): BodyMesh {
  const oc = k.oc as any;
  const heap = (): ArrayBuffer => oc.wasmMemory.buffer;

  // ---- faces
  const m = oc.ReplicadMeshExtractor.extract(body.shape, q.linear, q.angular, false);
  const positions = new Float32Array(heap(), m.getVerticesPtr(), m.getVerticesSize()).slice();
  const normals = new Float32Array(heap(), m.getNormalsPtr(), m.getNormalsSize()).slice();
  const indices = new Uint32Array(heap(), m.getTrianglesPtr(), m.getTrianglesSize()).slice();
  const groups = new Uint32Array(heap(), m.getFaceGroupsPtr(), m.getFaceGroupsSize()).slice();
  m.delete();

  // The extractor walks the faces in the explorer's order and tags each group with the face's hash.  Names are
  // matched by hash, and by position among the faces that share one.
  const order = <T extends { name: string; shape: any }>(named: T[], raw: Uint32Array | Int32Array) => {
    const byHash = new Map<number, T[]>();
    for (const n of named) { const h = k.hash(n.shape); if (!byHash.has(h)) byHash.set(h, []); byHash.get(h)!.push(n); }
    const names: string[] = [], start: number[] = [], count: number[] = [];
    const merged = new Map<string, number>();
    for (let i = 0; i + 2 < raw.length; i += 3) {
      const candidates = byHash.get(raw[i + 2]);
      const hit = candidates && candidates.length ? (candidates.length > 1 ? candidates.shift()! : candidates[0]) : null;
      const name = hit ? hit.name : `?${i / 3}`;
      // one face may come back as more than one group (it was visited through two shells): keep the first range
      if (merged.has(name)) continue;
      merged.set(name, names.length);
      names.push(name); start.push(raw[i]); count.push(raw[i + 1]);
    }
    return { names, start: Uint32Array.from(start), count: Uint32Array.from(count) };
  };
  const faces = order(body.topo.faces, groups);

  // ---- edges
  const em = oc.ReplicadEdgeMeshExtractor.extract(body.shape, q.linear, q.angular);
  const lines = new Float32Array(heap(), em.getLinesPtr(), em.getLinesSize()).slice();
  const edgeGroups = new Int32Array(heap(), em.getEdgeGroupsPtr(), em.getEdgeGroupsSize()).slice();
  em.delete();
  const edges = { ...order(body.topo.edges, edgeGroups), positions: lines };

  // ---- vertices
  const vpos = new Float32Array(body.topo.vertices.length * 3);
  body.topo.vertices.forEach((v, i) => { const p = k.vertexPoint(v.shape); vpos[i * 3] = p[0]; vpos[i * 3 + 1] = p[1]; vpos[i * 3 + 2] = p[2]; });

  // The box is the exact geometry's (BRepBndLib::AddOptimal on the surfaces and curves, no triangles, no tolerance):
  // the mesh's corners sit on chords, so a 16 mm tube meshed with no vertex on an axis reads 15.955 there.  The
  // mesh's own box is the fallback when the kernel cannot box the shape.
  const bbox: BodyMesh["bbox"] = exactBox(k, body.shape) || [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  if (!isFinite(bbox[0])) for (let i = 0; i < positions.length; i += 3) for (let a = 0; a < 3; a++) { const v = positions[i + a]; if (v < bbox[a]) bbox[a] = v; if (v > bbox[a + 3]) bbox[a + 3] = v; }
  else if (positions.length) {
    // A face trimmed out of a swept surface is boxed by the whole strip of surface it was cut from: a spring with
    // ground ends read a wire radius too long at each end.  No point of the body lies further out than its mesh
    // by more than the mesh's chord error, so a side of the box that does is taken from the mesh instead.
    const m = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], slack = 4 * q.linear + 1e-4;
    for (let i = 0; i < positions.length; i += 3) for (let a = 0; a < 3; a++) { const v = positions[i + a]; if (v < m[a]) m[a] = v; if (v > m[a + 3]) m[a + 3] = v; }
    for (let a = 0; a < 3; a++) { if (bbox[a] < m[a] - slack) bbox[a] = m[a]; if (bbox[a + 3] > m[a + 3] + slack) bbox[a + 3] = m[a + 3]; }
  }
  if (!isFinite(bbox[0])) bbox.fill(0);

  return { positions, normals, indices, faces, edges, vertices: { names: body.topo.vertices.map((v) => v.name), positions: vpos }, bbox };
}
