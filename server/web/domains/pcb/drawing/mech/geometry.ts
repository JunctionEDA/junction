// drawing/mech/geometry.ts — what a drawing does with a view of the model once the kernel has projected it
// (mechanical/kernel/ops/hlr.ts): give every projected edge the geometry name of the model edge it came from, so
// dimensions can hang on it and follow the model; drop hidden lines that lie under visible ones; find what an
// annotation is attached to and measure it; cut a view to a crop or a detail circle; dash and hatch.
//
// A view's coordinates are model millimetres in its plane: u to the right, v up.  Pure.
import type { Attach, Frame3, Vec3 } from "./format";

export type P2 = [number, number];

/** One edge of a view as the kernel projects it (HlrEdge), and after naming. */
export interface VEdge {
  part: string; visible: boolean; kind: "sharp" | "smooth" | "outline"; geom: "line" | "circle" | "arc" | "curve";
  pts: number[]; c?: P2; r?: number;
  /** the geometry name of the model's edge (sharp, smooth) or face (a silhouette) it is */
  name?: string; face?: string;
}
export interface RawView { edges: VEdge[]; box: [number, number, number, number] | null; cuts: { part: string; loops: number[][]; area?: number }[]; problems: string[]; ms?: number }

/** A part of the model as a drawing needs it: its tessellation's named edges and vertices, and where it stands. */
export interface MeshLike {
  positions?: ArrayLike<number>; normals?: ArrayLike<number>; indices?: ArrayLike<number>;
  faces?: { names: string[]; start: ArrayLike<number>; count: ArrayLike<number> };
  edges: { names: string[]; positions: ArrayLike<number>; start: ArrayLike<number>; count: ArrayLike<number> };
  vertices: { names: string[]; positions: ArrayLike<number> };
  bbox?: ArrayLike<number>;
}
export interface MPart { id: string; name: string; /** the instance (or body) it belongs to */ owner: string; body: string; mesh: MeshLike | null; transform: readonly number[] | null }

export interface VHole { part: string; face: string; c: P2; d: number; depth: number; through: boolean; callout?: string }
export interface ViewGeom {
  frame: Frame3;
  edges: VEdge[];
  box: [number, number, number, number] | null;
  cuts: { part: string; loops: number[][] }[];
  vertices: { part: string; name: string; p: P2 }[];
  /** the round holes seen along their axis */
  holes: VHole[];
  /** each part's box in the view */
  parts: { [id: string]: [number, number, number, number] };
  problems: string[];
  /** a detail view shows its parent's geometry inside a circle; a crop, inside a box */
  clip?: { c: P2; r: number } | { box: [number, number, number, number] };
  /** a flat pattern's bend lines */
  bends?: { id: string; a: P2; b: P2; angle: number; up: boolean; radius: number }[];
}

const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export function placePoint(t: readonly number[] | null, x: number, y: number, z: number): Vec3 {
  if (!t || t.length !== 12) return [x, y, z];
  return [t[0] * x + t[1] * y + t[2] * z + t[3], t[4] * x + t[5] * y + t[6] * z + t[7], t[8] * x + t[9] * y + t[10] * z + t[11]];
}
export function placeDir(t: readonly number[] | null, v: Vec3): Vec3 {
  if (!t || t.length !== 12) return v;
  return [t[0] * v[0] + t[1] * v[1] + t[2] * v[2], t[4] * v[0] + t[5] * v[1] + t[6] * v[2], t[8] * v[0] + t[9] * v[1] + t[10] * v[2]];
}
export const project = (f: Frame3, p: Vec3): [number, number, number] => [dot3(p, f.x), dot3(p, f.y), dot3(p, f.z)];
/** A point of a view plane back in the model (on the plane through the origin). */
export const unproject = (f: Frame3, u: number, v: number): Vec3 => [f.x[0] * u + f.y[0] * v, f.x[1] * u + f.y[1] * v, f.x[2] * u + f.y[2] * v];

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - ax - dx * t, py - ay - dy * t);
}
/** The point a fraction of the way along a polyline. */
export function along(pts: number[], f: number): P2 {
  let total = 0; const n = pts.length / 2;
  for (let i = 1; i < n; i++) total += Math.hypot(pts[2 * i] - pts[2 * i - 2], pts[2 * i + 1] - pts[2 * i - 1]);
  let want = total * f;
  for (let i = 1; i < n; i++) {
    const l = Math.hypot(pts[2 * i] - pts[2 * i - 2], pts[2 * i + 1] - pts[2 * i - 1]);
    if (want <= l || i === n - 1) { const t = l > 0 ? Math.min(1, want / l) : 0; return [pts[2 * i - 2] + (pts[2 * i] - pts[2 * i - 2]) * t, pts[2 * i - 1] + (pts[2 * i + 1] - pts[2 * i - 1]) * t]; }
    want -= l;
  }
  return [pts[0], pts[1]];
}
export function polyLength(pts: number[]): number { let t = 0; for (let i = 2; i < pts.length; i += 2) t += Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]); return t; }

interface Seg { ax: number; ay: number; bx: number; by: number; d: number; part: string; edge: number }

/**
 * Name the edges of a view.  Every projected edge is matched to the model edge whose tessellation it lies on in
 * the view plane (two points of it, both on the same model edge); where several model edges project onto one
 * line, the one nearest the eye.  A silhouette takes the name of the face it is the outline of.  The parts'
 * named vertices and boxes come back projected.
 */
export function nameView(raw: RawView, parts: readonly MPart[], frame: Frame3): Pick<ViewGeom, "edges" | "vertices" | "parts"> {
  const segs: Seg[] = [], names = new Map<string, string[]>();
  const vertices: ViewGeom["vertices"] = [], boxes: ViewGeom["parts"] = {};
  let diag = 0;
  for (const p of parts) {
    const m = p.mesh; if (!m) continue;
    names.set(p.id, m.edges.names);
    const pos = m.edges.positions;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let e = 0; e < m.edges.names.length; e++) {
      const s = m.edges.start[e], c = m.edges.count[e];
      for (let i = s; i + 1 < s + c; i += 2) {
        const a = project(frame, placePoint(p.transform, pos[3 * i], pos[3 * i + 1], pos[3 * i + 2]));
        const b = project(frame, placePoint(p.transform, pos[3 * i + 3], pos[3 * i + 4], pos[3 * i + 5]));
        segs.push({ ax: a[0], ay: a[1], bx: b[0], by: b[1], d: (a[2] + b[2]) / 2, part: p.id, edge: e });
        x0 = Math.min(x0, a[0], b[0]); x1 = Math.max(x1, a[0], b[0]); y0 = Math.min(y0, a[1], b[1]); y1 = Math.max(y1, a[1], b[1]);
      }
    }
    if (x1 >= x0) { boxes[p.id] = [x0, y0, x1, y1]; diag = Math.max(diag, Math.hypot(x1 - x0, y1 - y0)); }
    const vp = m.vertices.positions;
    for (let i = 0; i < m.vertices.names.length; i++) { const q = project(frame, placePoint(p.transform, vp[3 * i], vp[3 * i + 1], vp[3 * i + 2])); vertices.push({ part: p.id, name: m.vertices.names[i], p: [q[0], q[1]] }); }
  }
  const tol = Math.max(0.03, diag * 0.0012);
  // a grid over the model's segments, so a big assembly is not searched edge by edge
  const cell = Math.max(tol * 4, diag / 64 || 1), grid = new Map<string, number[]>();
  segs.forEach((s, i) => {
    const cx0 = Math.floor((Math.min(s.ax, s.bx) - tol) / cell), cx1 = Math.floor((Math.max(s.ax, s.bx) + tol) / cell), cy0 = Math.floor((Math.min(s.ay, s.by) - tol) / cell), cy1 = Math.floor((Math.max(s.ay, s.by) + tol) / cell);
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > 4096) { const k = "*"; (grid.get(k) || grid.set(k, []).get(k)!).push(i); return; }
    for (let x = cx0; x <= cx1; x++) for (let y = cy0; y <= cy1; y++) { const k = x + "," + y; (grid.get(k) || grid.set(k, []).get(k)!).push(i); }
  });
  const near = (p: P2, part: string): Map<number, number> => {
    const hit = new Map<number, number>();
    for (const k of [Math.floor(p[0] / cell) + "," + Math.floor(p[1] / cell), "*"]) for (const i of grid.get(k) || []) {
      const s = segs[i]; if (s.part !== part) continue;
      if (segDist(p[0], p[1], s.ax, s.ay, s.bx, s.by) <= tol) hit.set(s.edge, Math.max(hit.get(s.edge) ?? -Infinity, s.d));
    }
    return hit;
  };
  const faceOf = faceFinder(parts, frame, tol);
  const edges = raw.edges.map((e): VEdge => {
    const out: VEdge = { ...e };
    if (e.kind === "outline") { const f = faceOf(e.part, along(e.pts, 0.5)); if (f) out.face = f; return out; }
    const a = near(along(e.pts, 0.31), e.part), b = near(along(e.pts, 0.69), e.part);
    let best = -1, depth = -Infinity;
    for (const [edge, d] of a) { const d2 = b.get(edge); if (d2 === undefined) continue; const dd = Math.min(d, d2); if (dd > depth) { depth = dd; best = edge; } }
    if (best >= 0) out.name = names.get(e.part)![best];
    return out;
  });
  return { edges, vertices, parts: boxes };
}

/** The face a silhouette is the outline of: the nearest face to the eye that is seen edge-on at the point. */
function faceFinder(parts: readonly MPart[], frame: Frame3, tol: number): (part: string, p: P2) => string | undefined {
  return (partId, p) => {
    const part = parts.find((x) => x.id === partId), m = part && part.mesh;
    if (!m || !m.faces || !m.positions || !m.indices || !m.normals || m.indices.length > 900000) return undefined;
    let best: string | undefined, depth = -Infinity;
    const P = (i: number) => project(frame, placePoint(part!.transform, m.positions![3 * i], m.positions![3 * i + 1], m.positions![3 * i + 2]));
    for (let f = 0; f < m.faces.names.length; f++) {
      const s = m.faces.start[f], c = m.faces.count[f];
      for (let i = s; i + 2 < s + c; i += 3) {
        const ia = m.indices[i], ib = m.indices[i + 1], ic = m.indices[i + 2];
        // a silhouette runs where the surface turns away from the eye: a vertex whose normal lies in the view plane
        let edgeOn = false;
        for (const iv of [ia, ib, ic]) { const n = placeDir(part!.transform, [m.normals[3 * iv], m.normals[3 * iv + 1], m.normals[3 * iv + 2]]); if (Math.abs(dot3(n, frame.z)) < 0.2) { edgeOn = true; break; } }
        if (!edgeOn) continue;
        const a = P(ia), b = P(ib), cc = P(ic);
        const d = Math.min(segDist(p[0], p[1], a[0], a[1], b[0], b[1]), segDist(p[0], p[1], b[0], b[1], cc[0], cc[1]), segDist(p[0], p[1], cc[0], cc[1], a[0], a[1]));
        if (d > tol * 2) continue;
        const z = Math.max(a[2], b[2], cc[2]);
        if (z > depth) { depth = z; best = m.faces.names[f]; }
      }
    }
    return best;
  };
}

/** Hidden edges without the stretches that lie under a visible edge (the back of a block under its front). */
export function dropCovered(edges: VEdge[], tol = 0.02): VEdge[] {
  const vis = edges.filter((e) => e.visible);
  const covered = (p: P2, within = tol): boolean => {
    for (const e of vis) for (let i = 2; i < e.pts.length; i += 2) if (segDist(p[0], p[1], e.pts[i - 2], e.pts[i - 1], e.pts[i], e.pts[i + 1]) <= within) return true;
    return false;
  };
  const out: VEdge[] = [...vis];
  for (const e of edges) {
    if (e.visible) continue;
    // sample the edge; keep the runs that nothing visible covers
    const len = polyLength(e.pts), n = Math.max(8, Math.min(200, Math.ceil(len / 0.5)));
    const runs: number[][] = []; let cur: number[] | null = null, any = false;
    // where the cover starts or ends between two samples, to the tolerance (a hidden line that meets a visible one ends on it)
    const edgeOf = (tIn: number, tOut: number): P2 => { let a = tIn, b = tOut; for (let k = 0; k < 24; k++) { const m = (a + b) / 2; if (covered(along(e.pts, m), 1e-5)) a = m; else b = m; } return along(e.pts, a); };
    let was = false;
    for (let i = 0; i <= n; i++) {
      const p = along(e.pts, i / n), c = covered(p);
      if (c) { any = true; if (cur) { if (i > 0 && !was) { const q = edgeOf(i / n, (i - 1) / n); cur.push(q[0], q[1]); } if (cur.length >= 4) runs.push(cur); } cur = null; }
      else { if (!cur) { cur = []; if (i > 0 && was) { const q = edgeOf((i - 1) / n, i / n); cur.push(q[0], q[1]); } } cur.push(p[0], p[1]); }
      was = c;
    }
    if (cur && cur.length >= 4) runs.push(cur);
    if (!any) { out.push(e); continue; }
    for (const r of runs) if (polyLength(r) > tol * 4) out.push({ ...e, pts: e.geom === "line" ? [r[0], r[1], r[r.length - 2], r[r.length - 1]] : r, geom: e.geom === "circle" ? "arc" : e.geom });
  }
  return out;
}

export function boxOfEdges(edges: VEdge[]): [number, number, number, number] | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const e of edges) { if (!e.visible) continue; for (let i = 0; i < e.pts.length; i += 2) { x0 = Math.min(x0, e.pts[i]); x1 = Math.max(x1, e.pts[i]); y0 = Math.min(y0, e.pts[i + 1]); y1 = Math.max(y1, e.pts[i + 1]); } }
  return x1 >= x0 ? [x0, y0, x1, y1] : null;
}

// ---------------------------------------------------------------- what an annotation hangs on

export interface Attached { p: P2; edge?: VEdge; hole?: VHole; /** every edge the name matched (a face's two silhouettes) */ all?: VEdge[] }

/** The point of a view an Attach names, or null when the model no longer has it (the annotation dangles). */
export function resolveAttach(g: ViewGeom, a: Attach): Attached | null {
  if (Array.isArray(a.point)) return { p: [a.point[0], a.point[1]] };
  if (typeof a.box === "string") {
    const b = g.box; if (!b) return null;
    const x = a.box.includes("left") ? b[0] : a.box.includes("right") ? b[2] : (b[0] + b[2]) / 2, y = a.box.includes("top") ? b[3] : a.box.includes("bottom") ? b[1] : (b[1] + b[3]) / 2;
    return { p: [x, y] };
  }
  const ofPart = <T extends { part: string }>(x: T): boolean => !a.part || x.part === a.part;
  if (typeof a.vertex === "string") { const v = g.vertices.find((x) => x.name === a.vertex && ofPart(x)); return v ? { p: v.p } : null; }
  let all: VEdge[] = [];
  if (typeof a.edge === "string") all = g.edges.filter((e) => e.name === a.edge && ofPart(e));
  else if (typeof a.face === "string") {
    const h = g.holes.find((x) => x.face === a.face && ofPart(x));
    if (h && (!a.at || a.at === "center")) return { p: h.c, hole: h };
    all = g.edges.filter((e) => e.face === a.face && ofPart(e));
  }
  if (!all.length) return null;
  // the visible piece first, the longest of them
  all.sort((x, y) => (x.visible === y.visible ? polyLength(y.pts) - polyLength(x.pts) : x.visible ? -1 : 1));
  const e = all[0];
  const at = a.at || (e.c ? "center" : "mid");
  const p: P2 = at === "center" && e.c ? e.c : at === "start" ? [e.pts[0], e.pts[1]] : at === "end" ? [e.pts[e.pts.length - 2], e.pts[e.pts.length - 1]] : along(e.pts, 0.5);
  return { p, edge: e, all };
}

/** The whole straight edge a name stands for: its pieces joined end to end (hidden line removal may cut one in two). */
export function lineOf(all: VEdge[]): [P2, P2] | null {
  const lines = all.filter((e) => e.geom === "line"); if (!lines.length) return null;
  const a: P2 = [lines[0].pts[0], lines[0].pts[1]], b: P2 = [lines[0].pts[2], lines[0].pts[3]];
  const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1;
  let t0 = 0, t1 = l;
  for (const e of lines.slice(1)) for (let i = 0; i < 4; i += 2) {
    const px = e.pts[i] - a[0], py = e.pts[i + 1] - a[1];
    if (Math.abs(px * dy - py * dx) / l > 0.02) continue;
    const t = (px * dx + py * dy) / l; t0 = Math.min(t0, t); t1 = Math.max(t1, t);
  }
  return [[a[0] + dx / l * t0, a[1] + dy / l * t0], [a[0] + dx / l * t1, a[1] + dy / l * t1]];
}

export interface Measured { value: number; a: P2; b: P2; c?: P2; r?: number; /** an angle's two directions from its corner */ da?: P2; db?: P2 }

/** What a dimension reads from the view, or why it cannot. */
export function measure(g: ViewGeom, kind: string, a: Attach, b: Attach | undefined, direction: string): Measured | string {
  const A = resolveAttach(g, a);
  if (!A) return `${attachWords(a)} is no longer in the model`;
  if (kind === "radius" || kind === "diameter") {
    if (A.hole) return { value: kind === "radius" ? A.hole.d / 2 : A.hole.d, a: A.p, b: A.p, c: A.hole.c, r: A.hole.d / 2 };
    const e = A.edge;
    if (e && e.c && e.r) return { value: kind === "radius" ? e.r : 2 * e.r, a: along(e.pts, 0.5), b: e.c, c: e.c, r: e.r };
    // a cylinder seen from the side: the distance between its two silhouettes
    const lines = (A.all || []).filter((x) => x.geom === "line");
    if (lines.length >= 2) {
      const l0 = lines[0], dx = l0.pts[2] - l0.pts[0], dy = l0.pts[3] - l0.pts[1], l = Math.hypot(dx, dy) || 1;
      let far = lines[1], d = 0;
      for (const o of lines.slice(1)) { const dd = Math.abs((o.pts[0] - l0.pts[0]) * dy - (o.pts[1] - l0.pts[1]) * dx) / l; if (dd > d) { d = dd; far = o; } }
      if (d > 1e-6) { const pa = along(l0.pts, 0.5); const t = ((pa[0] - far.pts[0]) * dx + (pa[1] - far.pts[1]) * dy) / l; return { value: kind === "radius" ? d / 2 : d, a: pa, b: [far.pts[0] + dx / l * t, far.pts[1] + dy / l * t] }; }
    }
    return `${attachWords(a)} is not round in this view`;
  }
  if (kind === "angular") {
    const B = b ? resolveAttach(g, b) : null;
    if (!B) return `${b ? attachWords(b) : "the second edge"} is no longer in the model`;
    const la = A.all && lineOf(A.all), lb = B.all && lineOf(B.all);
    if (!la || !lb) return "an angle is between two straight edges";
    const d1: P2 = [la[1][0] - la[0][0], la[1][1] - la[0][1]], d2: P2 = [lb[1][0] - lb[0][0], lb[1][1] - lb[0][1]];
    const den = d1[0] * d2[1] - d1[1] * d2[0];
    if (Math.abs(den) < 1e-9) return "the two edges are parallel";
    const t = ((lb[0][0] - la[0][0]) * d2[1] - (lb[0][1] - la[0][1]) * d2[0]) / den;
    const c: P2 = [la[0][0] + d1[0] * t, la[0][1] + d1[1] * t];
    // each direction points from the corner to the far end of its edge
    const away = (l: [P2, P2]): P2 => { const f = Math.hypot(l[0][0] - c[0], l[0][1] - c[1]) > Math.hypot(l[1][0] - c[0], l[1][1] - c[1]) ? l[0] : l[1]; const n = Math.hypot(f[0] - c[0], f[1] - c[1]) || 1; return [(f[0] - c[0]) / n, (f[1] - c[1]) / n]; };
    const da = away(la), db = away(lb);
    const ang = Math.acos(Math.max(-1, Math.min(1, da[0] * db[0] + da[1] * db[1]))) * 180 / Math.PI;
    return { value: ang, a: la[1], b: lb[1], c, da, db };
  }
  let pa = A.p, pb: P2;
  if (b) { const B = resolveAttach(g, b); if (!B) return `${attachWords(b)} is no longer in the model`; pb = B.p; }
  else { const l = A.all && lineOf(A.all); if (!l) return "a length needs a straight edge, or two ends"; pa = l[0]; pb = l[1]; }
  const du = Math.abs(pb[0] - pa[0]), dv = Math.abs(pb[1] - pa[1]);
  const value = kind === "aligned" ? Math.hypot(du, dv) : direction === "vertical" ? dv : du;
  return { value, a: pa, b: pb };
}
const attachWords = (a: Attach): string => (a.vertex ? "The vertex" : a.edge ? "The edge" : a.face ? "The face" : "The point") + " it is attached to";

// ---------------------------------------------------------------- clipping, dashes, hatching

/** A polyline cut to what `inside` keeps, as the runs that are left. */
export function clipPolyline(pts: number[], inside: (p: P2) => boolean, cross: (a: P2, b: P2) => P2): number[][] {
  const out: number[][] = []; let cur: number[] | null = null;
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const a: P2 = [pts[i], pts[i + 1]], b: P2 = [pts[i + 2], pts[i + 3]];
    // split long pieces so that a line through the region with both ends outside is still found
    const n = Math.max(1, Math.min(64, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 2)));
    for (let j = 0; j < n; j++) {
      const p: P2 = [a[0] + (b[0] - a[0]) * j / n, a[1] + (b[1] - a[1]) * j / n], q: P2 = [a[0] + (b[0] - a[0]) * (j + 1) / n, a[1] + (b[1] - a[1]) * (j + 1) / n];
      const ip = inside(p), iq = inside(q);
      if (ip && iq) { if (!cur) cur = [p[0], p[1]]; cur.push(q[0], q[1]); }
      else if (ip && !iq) { const x = cross(p, q); if (!cur) cur = [p[0], p[1]]; cur.push(x[0], x[1]); out.push(cur); cur = null; }
      else if (!ip && iq) { const x = cross(q, p); cur = [x[0], x[1], q[0], q[1]]; }
      else if (cur) { out.push(cur); cur = null; }
    }
  }
  if (cur) out.push(cur);
  return out.filter((r) => r.length >= 4).map(simplify);
}
function simplify(r: number[]): number[] {
  const out = [r[0], r[1]];
  for (let i = 2; i + 3 < r.length; i += 2) {
    const ax = out[out.length - 2], ay = out[out.length - 1], bx = r[i + 2], by = r[i + 3];
    if (segDist(r[i], r[i + 1], ax, ay, bx, by) > 1e-6) out.push(r[i], r[i + 1]);
  }
  out.push(r[r.length - 2], r[r.length - 1]);
  return out;
}
/** `inside` and `cross` for a circle and for a box. */
export function clipper(clip: NonNullable<ViewGeom["clip"]>): { inside: (p: P2) => boolean; cross: (a: P2, b: P2) => P2 } {
  const inside = "r" in clip ? (p: P2) => Math.hypot(p[0] - clip.c[0], p[1] - clip.c[1]) <= clip.r : (p: P2) => p[0] >= clip.box[0] && p[0] <= clip.box[2] && p[1] >= clip.box[1] && p[1] <= clip.box[3];
  // the boundary between an inside point and an outside one, by bisection
  const cross = (a: P2, b: P2): P2 => { let lo = a, hi = b; for (let i = 0; i < 24; i++) { const m: P2 = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2]; if (inside(m)) lo = m; else hi = m; } return lo; };
  return { inside, cross };
}

/** The piece of a polyline between two distances along it. */
export function slice(pts: number[], s0: number, s1: number): number[] {
  const out: number[] = []; let pos = 0;
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const ax = pts[i], ay = pts[i + 1], bx = pts[i + 2], by = pts[i + 3], l = Math.hypot(bx - ax, by - ay);
    const from = Math.max(s0, pos), to = Math.min(s1, pos + l);
    if (to >= from && l > 0) {
      if (!out.length) out.push(ax + (bx - ax) * (from - pos) / l, ay + (by - ay) * (from - pos) / l);
      out.push(ax + (bx - ax) * (to - pos) / l, ay + (by - ay) * (to - pos) / l);
    }
    pos += l;
    if (pos >= s1) break;
  }
  return out;
}
/** A polyline as dashes (lengths in the polyline's own units): whole dashes at both ends, the gaps stretched to fit. */
export function dashes(pts: number[], dash: number, gap: number): number[][] {
  const total = polyLength(pts);
  if (total <= dash * 1.5) return [pts];
  const n = Math.max(2, Math.round((total + gap) / (dash + gap))), g = (total - n * dash) / (n - 1);
  const out: number[][] = [];
  for (let i = 0; i < n; i++) { const r = slice(pts, i * (dash + g), i * (dash + g) + dash); if (r.length >= 4) out.push(r); }
  return out;
}

/** Hatch lines over the area the loops bound (even-odd), `spacing` apart at `angle` degrees. */
export function hatch(loops: number[][], spacing: number, angle: number): [P2, P2][] {
  const a = angle * Math.PI / 180, cs = Math.cos(a), sn = Math.sin(a);
  // turn so that the hatch lines are horizontal
  const segs: [number, number, number, number][] = [];
  let y0 = Infinity, y1 = -Infinity;
  for (const l of loops) for (let i = 0; i + 3 < l.length; i += 2) {
    const ax = l[i] * cs + l[i + 1] * sn, ay = -l[i] * sn + l[i + 1] * cs, bx = l[i + 2] * cs + l[i + 3] * sn, by = -l[i + 2] * sn + l[i + 3] * cs;
    segs.push([ax, ay, bx, by]); y0 = Math.min(y0, ay, by); y1 = Math.max(y1, ay, by);
  }
  const out: [P2, P2][] = [];
  if (!(y1 > y0) || !(spacing > 0)) return out;
  const back = (x: number, y: number): P2 => [x * cs - y * sn, x * sn + y * cs];
  for (let y = (Math.floor(y0 / spacing) + 0.5) * spacing; y < y1 && out.length < 20000; y += spacing) {
    const xs: number[] = [];
    for (const s of segs) { if ((s[1] <= y) === (s[3] <= y)) continue; xs.push(s[0] + (s[2] - s[0]) * (y - s[1]) / (s[3] - s[1])); }
    xs.sort((p, q) => p - q);
    for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > 1e-6) out.push([back(xs[i], y), back(xs[i + 1], y)]);
  }
  return out;
}
