// mech/body3d.ts — 3D component body clearance (Altium's Component Clearance rule, which checks bodies in 3D, not
// courtyards) and the rigid-flex board folded at its bends (Altium's 3D fold, with its collision check).
//
// A body is the part the 3D viewer draws (viewer3d/bodies.ts): its modelled solids where parts.ts models the part,
// else a prism over the courtyard to the estimated height; a footprint's "Height" field sets the height outright.
// Each solid becomes an oriented box: its outline's smallest rectangle in the board plane times its z range above the
// face it sits on.  Two bodies on one side clash when their boxes come closer than the clearance in 3D; a negative
// gap is how deep they run into each other.
//
// Folding: the board is split into rigid pieces by its bend areas (Place > Rigid-Flex, "Bend: R .., A°, inner top")
// on a grid, the largest piece stays put, and every other piece turns about the bend between it and its neighbour
// nearer the anchor: the bend area itself rolls onto a cylinder of the bend's radius, what lies beyond it moves as a
// rigid body.  The folded check then looks for bodies of different pieces that meet, and bodies that hit the board.
// Pure geometry in board millimetres (Y down, Z up out of the front face); static/tests/gaps-batch2.test.js.
import { boardBodies, type Body } from "../viewer3d/bodies";
import { stackGeometry } from "../fab/cavities";
import { boardShape, pointInPolygon } from "../viewer3d/outline";

export type Pt = [number, number];
type V3 = [number, number, number];
/** An oriented box: centre, three unit axes, half sizes. */
export interface Box3 { c: V3; ax: [V3, V3, V3]; h: V3 }
export interface BodyPart { id: string; ref: string; back: boolean; height: number; source: "field" | "model" | "estimate"; boxes: Box3[]; x: number; y: number }
export interface BodyClash { a: string; b: string; ids: [string, string]; gap: number; kind: "collision" | "clearance"; x: number; y: number; z: number; side: "top" | "bottom" | "folded"; text: string }
export interface BendIn { id: string; name: string; poly: Pt[]; spec: { radius: number; angle: number; inner: "top" | "bottom" }; line: { a: Pt; b: Pt } | null }

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** The smallest-area rectangle around a convex-ish outline (rotating calipers over its hull edges). */
function minRect(pts: Pt[]): { c: Pt; u: Pt; hu: number; hv: number } {
  const h = hull(pts); let best: { c: Pt; u: Pt; hu: number; hv: number; a: number } | null = null;
  for (let i = 0; i < h.length; i++) {
    const p = h[i], q = h[(i + 1) % h.length]; const l = Math.hypot(q[0] - p[0], q[1] - p[1]); if (l < 1e-9) continue;
    const u: Pt = [(q[0] - p[0]) / l, (q[1] - p[1]) / l], v: Pt = [-u[1], u[0]];
    let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
    for (const r of h) { const a = r[0] * u[0] + r[1] * u[1], b = r[0] * v[0] + r[1] * v[1]; a0 = Math.min(a0, a); a1 = Math.max(a1, a); b0 = Math.min(b0, b); b1 = Math.max(b1, b); }
    const area = (a1 - a0) * (b1 - b0);
    if (!best || area < best.a - 1e-9) { const ca = (a0 + a1) / 2, cb = (b0 + b1) / 2; best = { c: [u[0] * ca + v[0] * cb, u[1] * ca + v[1] * cb], u, hu: (a1 - a0) / 2, hv: (b1 - b0) / 2, a: area }; }
  }
  if (!best) { const p = pts[0] || [0, 0]; return { c: p, u: [1, 0], hu: 0.01, hv: 0.01 }; }
  return best;
}
function hull(pts: Pt[]): Pt[] {
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]); if (p.length < 3) return p;
  const cr = (o: Pt, a: Pt, b: Pt) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: Pt[] = [], up: Pt[] = [];
  for (const q of p) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}
/** A box over a board-plane outline from z0 to z1 above the face (the back face mirrored below the board). */
function prismBox(pts: Pt[], z0: number, z1: number, back: boolean, thick: number, face?: number): Box3 {
  const f = face !== undefined ? face : back ? -thick : 0;
  const r = minRect(pts); const lo = back ? f - z1 : f + z0, hi = back ? f - z0 : f + z1;
  return { c: [r.c[0], r.c[1], (lo + hi) / 2], ax: [[r.u[0], r.u[1], 0], [-r.u[1], r.u[0], 0], [0, 0, 1]], h: [Math.max(r.hu, 0.005), Math.max(r.hv, 0.005), Math.max((hi - lo) / 2, 0.005)] };
}

/** The board's parts as boxes.  thickness: the board's (default 1.6). */
export function bodyParts(doc: KDoc, thickness = 1.6, bodies?: Body[]): BodyPart[] {
  const out: BodyPart[] = []; const K = (globalThis as unknown as { KiCadCanvas: { kids(n: SNode, k: string): SNode[]; str(v: unknown): string } }).KiCadCanvas;
  const byRef = new Map<string, KItem>(); for (const it of doc.items.values()) if (it.kind === "footprint" && it.ref) byRef.set(it.ref, it);
  let geo: ReturnType<typeof stackGeometry> | null = null;
  for (const b of bodies || boardBodies(doc, false)) {
    const it = byRef.get(b.ref); if (!it || b.pts.length < 3) continue;
    // an embedded part stands on its inner copper (fab/cavities.ts), at its depth from the stackup
    if (b.inner && b.face === undefined) { geo = geo || stackGeometry(doc); if (geo.top.has(b.inner)) b.face = -(b.back ? geo.bot.get(b.inner)! : geo.top.get(b.inner)!); }
    let field: number | null = null;
    for (const p of K.kids(it.node, "property")) if (/^height$/i.test(K.str(p[1]))) { const m = /^\s*(\d+(?:[.,]\d+)?)\s*(mm)?\s*$/i.exec(K.str(p[2])); if (m) field = Number(m[1].replace(",", ".")) || null; }
    const boxes: Box3[] = []; let top = 0; let source: BodyPart["source"] = "estimate";
    if (field !== null) { boxes.push(prismBox(b.pts, 0, field, b.back, thickness, b.face)); top = field; source = "field"; }
    else if (b.solids && b.solids.length) {
      source = "model";
      for (const s of b.solids) {
        if (s.k === "prism") { if (s.pts.length >= 3 && s.z1 > s.z0) { boxes.push(prismBox(s.pts, s.z0, s.z1, b.back, thickness, b.face)); top = Math.max(top, s.z1); } }
        else if (s.k === "cyl") { const dx = s.b[0] - s.a[0], dy = s.b[1] - s.a[1], l = Math.hypot(dx, dy) || 1; const nx = -dy / l * s.r, ny = dx / l * s.r;
          boxes.push(prismBox([[s.a[0] + nx, s.a[1] + ny], [s.b[0] + nx, s.b[1] + ny], [s.b[0] - nx, s.b[1] - ny], [s.a[0] - nx, s.a[1] - ny]], Math.max(0, s.z - s.r), s.z + s.r, b.back, thickness, b.face)); top = Math.max(top, s.z + s.r); }
        else { const sw = s as unknown as { a: Pt; b: Pt; outer: [number, number][] }; const off = Math.max(0, ...sw.outer.map((o) => Math.abs(o[0]))), z1 = Math.max(0, ...sw.outer.map((o) => o[1])), z0 = Math.max(0, Math.min(...sw.outer.map((o) => o[1])));
          const dx = sw.b[0] - sw.a[0], dy = sw.b[1] - sw.a[1], l = Math.hypot(dx, dy) || 1; const nx = -dy / l * off, ny = dx / l * off;
          if (z1 > z0) { boxes.push(prismBox([[sw.a[0] + nx, sw.a[1] + ny], [sw.b[0] + nx, sw.b[1] + ny], [sw.b[0] - nx, sw.b[1] - ny], [sw.a[0] - nx, sw.a[1] - ny]], z0, z1, b.back, thickness, b.face)); top = Math.max(top, z1); } }
      }
    }
    if (!boxes.length) { boxes.push(prismBox(b.pts, 0, b.height, b.back, thickness, b.face)); top = b.height; }
    let cx = 0, cy = 0; for (const p of b.pts) { cx += p[0]; cy += p[1]; }
    out.push({ id: it.id, ref: b.ref, back: b.back, height: r3(top), source, boxes, x: cx / b.pts.length, y: cy / b.pts.length });
  }
  return out;
}

const corners = (b: Box3): V3[] => { const out: V3[] = []; for (const i of [-1, 1]) for (const j of [-1, 1]) for (const k of [-1, 1]) out.push(add(add(add(b.c, mul(b.ax[0], i * b.h[0])), mul(b.ax[1], j * b.h[1])), mul(b.ax[2], k * b.h[2]))); return out; };
/** Separating-axis distance between two oriented boxes: > 0 a lower bound of the gap (exact for face-to-face), < 0 the depth they overlap. */
export function boxGap(a: Box3, b: Box3): number {
  const axes: V3[] = [...a.ax, ...b.ax];
  for (const x of a.ax) for (const y of b.ax) { const c = cross(x, y); if (Math.hypot(c[0], c[1], c[2]) > 1e-6) axes.push(norm(c)); }
  const d = sub(b.c, a.c); let best = -Infinity;
  for (const L of axes) {
    const ra = a.h[0] * Math.abs(dot(a.ax[0], L)) + a.h[1] * Math.abs(dot(a.ax[1], L)) + a.h[2] * Math.abs(dot(a.ax[2], L));
    const rb = b.h[0] * Math.abs(dot(b.ax[0], L)) + b.h[1] * Math.abs(dot(b.ax[1], L)) + b.h[2] * Math.abs(dot(b.ax[2], L));
    best = Math.max(best, Math.abs(dot(d, L)) - ra - rb);
  }
  // two boxes apart along two axes at once (corner to corner) are farther apart than either axis says
  if (best > 0) {
    const ext = (bx: Box3) => { const cs = corners(bx); return [0, 1, 2].map((i) => [Math.min(...cs.map((c) => c[i])), Math.max(...cs.map((c) => c[i]))]); };
    if (a.ax[2][2] > 0.999 && b.ax[2][2] > 0.999 && Math.abs(dot(a.ax[0], b.ax[0])) > 0.999) {
      // aligned boxes (the common case: parts at the same rotation): the exact distance
      const ea = ext(a), eb = ext(b); const g = [0, 1, 2].map((i) => Math.max(0, eb[i][0] - ea[i][1], ea[i][0] - eb[i][1]));
      return Math.hypot(g[0], g[1], g[2]);
    }
  }
  return best;
}

function pairs(parts: BodyPart[], clearance: number, side: BodyClash["side"], same: (a: BodyPart, b: BodyPart) => boolean, boxesOf: (p: BodyPart) => Box3[]): BodyClash[] {
  const out: BodyClash[] = [];
  const aabb = parts.map((p) => { const cs = boxesOf(p).flatMap(corners); return [0, 1, 2].map((i) => [Math.min(...cs.map((c) => c[i])) - clearance, Math.max(...cs.map((c) => c[i])) + clearance]); });
  for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
    if (!same(parts[i], parts[j])) continue; const A = aabb[i], B = aabb[j];
    if (A[0][1] < B[0][0] || B[0][1] < A[0][0] || A[1][1] < B[1][0] || B[1][1] < A[1][0] || A[2][1] < B[2][0] || B[2][1] < A[2][0]) continue;
    let gap = Infinity, at: V3 = [0, 0, 0];
    for (const x of boxesOf(parts[i])) for (const y of boxesOf(parts[j])) { const g = boxGap(x, y); if (g < gap) { gap = g; at = mul(add(x.c, y.c), 0.5); } }
    if (gap >= clearance - 1e-9) continue;
    const a = parts[i], b = parts[j]; const kind = gap < -1e-6 ? "collision" : "clearance";
    const est = [a, b].filter((p) => p.source === "estimate").map((p) => p.ref);
    const text = kind === "collision" ? `${a.ref} and ${b.ref}: component bodies collide (${r3(-gap)} mm into each other${side === "folded" ? " with the board folded" : ""})`
      : `${a.ref} and ${b.ref}: component bodies ${r3(gap)} mm apart${side === "folded" ? " with the board folded" : ""} (clearance ${r3(clearance)} mm)`;
    out.push({ a: a.ref, b: b.ref, ids: [a.id, b.id], gap: r3(gap), kind, x: r3(at[0]), y: r3(at[1]), z: r3(at[2]), side, text: text + (est.length ? `; ${est.join(", ")} estimated from ${est.length === 1 ? "its" : "their"} courtyard (give a Height field or a 3D model)` : "") });
  }
  return out.sort((p, q) => p.gap - q.gap);
}

/** Bodies on the same side closer than `clearance` in 3D, worst first. */
export function bodyClearance(parts: BodyPart[], clearance = 0.25): BodyClash[] {
  return pairs(parts, clearance, "top", (a, b) => a.back === b.back, (p) => p.boxes).map((c) => Object.assign(c, { side: parts.find((p) => p.id === c.ids[0])!.back ? "bottom" as const : "top" as const }));
}

// ---------------------------------------------------------------- folding

/** A rigid motion: x' = R x + t. */
interface Rigid { R: [V3, V3, V3]; t: V3 }
const ID: Rigid = { R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [0, 0, 0] };
const apply = (m: Rigid, p: V3): V3 => [dot(m.R[0], p) + m.t[0], dot(m.R[1], p) + m.t[1], dot(m.R[2], p) + m.t[2]];
const rotV = (m: Rigid, v: V3): V3 => [dot(m.R[0], v), dot(m.R[1], v), dot(m.R[2], v)];
function compose(a: Rigid, b: Rigid): Rigid {   // a after b
  const col = (j: number): V3 => rotV(a, [b.R[0][j], b.R[1][j], b.R[2][j]]);
  const c0 = col(0), c1 = col(1), c2 = col(2);
  return { R: [[c0[0], c1[0], c2[0]], [c0[1], c1[1], c2[1]], [c0[2], c1[2], c2[2]]], t: apply(a, b.t) };
}
interface Bend { id: string; name: string; poly: Pt[]; s0: Pt; U: Pt; V: Pt; w: number; R: number; theta: number; sigma: number; near: number; far: number }
/** The motion of everything beyond a bend (in the near side's flat frame): roll over the bend's cylinder by theta. */
function beyond(b: Bend): Rigid {
  if (b.theta < 1e-6) return ID;   // a bend of 0 degrees leaves the board flat
  const c = Math.cos(b.sigma * b.theta), s = Math.sin(b.sigma * b.theta), sR = b.sigma * b.R;
  // local (u, v, z) with u across from the start edge: u' = (u - w) c - (z - sR) s; z' = (u - w) s + (z - sR) c + sR
  const U: V3 = [b.U[0], b.U[1], 0], Vv: V3 = [b.V[0], b.V[1], 0], N: V3 = [0, 0, 1], o: V3 = [b.s0[0], b.s0[1], 0];
  // in local coordinates: L = [[c, 0, -s], [0, 1, 0], [s, 0, c]], tl = [-w c + sR s, 0, -w s - sR c + sR]
  const tl: V3 = [-b.w * c + sR * s, 0, -b.w * s - sR * c + sR];
  const B = [U, Vv, N];   // columns of the basis
  const Lm: [V3, V3, V3] = [[c, 0, -s], [0, 1, 0], [s, 0, c]];
  // global R = B L B^T ; t = o + B (L (-B^T o) + tl)
  const BT = (p: V3): V3 => [dot(U, p), dot(Vv, p), dot(N, p)];
  const Bx = (q: V3): V3 => add(add(mul(B[0], q[0]), mul(B[1], q[1])), mul(B[2], q[2]));
  const Lx = (q: V3): V3 => [dot(Lm[0], q), dot(Lm[1], q), dot(Lm[2], q)];
  const Rg = (e: V3): V3 => Bx(Lx(BT(e)));
  const e0 = Rg([1, 0, 0]), e1 = Rg([0, 1, 0]), e2 = Rg([0, 0, 1]);
  return { R: [[e0[0], e1[0], e2[0]], [e0[1], e1[1], e2[1]], [e0[2], e1[2], e2[2]]], t: add(o, Bx(add(Lx(BT(mul(o, -1))), tl))) };
}
/** A point of a bend's own area rolled onto its cylinder (flat frame of its near side). */
function rollPoint(b: Bend, x: number, y: number, z: number): V3 {
  if (b.theta < 1e-6) return [x, y, z];
  const u = (x - b.s0[0]) * b.U[0] + (y - b.s0[1]) * b.U[1], v = (x - b.s0[0]) * b.V[0] + (y - b.s0[1]) * b.V[1];
  const uu = Math.max(0, Math.min(b.w, u)); const phi = b.sigma * (uu / (b.R || 1)); const sR = b.sigma * b.R;
  const lu = -(z - sR) * Math.sin(phi), lz = (z - sR) * Math.cos(phi) + sR;
  return [b.s0[0] + b.U[0] * lu + b.V[0] * v, b.s0[1] + b.U[1] * lu + b.V[1] * v, lz];
}

export interface FoldModel {
  cell: number; x0: number; y0: number; nx: number; ny: number;
  /** per cell: -1 outside, region index >= 0, or -(2 + bend index) on a bend */
  grid: Int32Array;
  regions: { motion: Rigid; cells: number; via: string[] }[];
  bends: Bend[]; anchor: number; thickness: number; warnings: string[];
}
/** The folded state: which piece each point of the board is on and how it moves. */
export function foldModel(doc: KDoc, bends: BendIn[], thickness = 1.6, cellMm?: number): FoldModel {
  const shape = boardShape(doc); const [bx0, by0, bx1, by1] = shape.bbox; const warnings: string[] = [];
  const cell = cellMm || Math.max(0.2, Math.min(1.5, Math.max(bx1 - bx0, by1 - by0) / 220));
  const nx = Math.max(1, Math.ceil((bx1 - bx0) / cell)), ny = Math.max(1, Math.ceil((by1 - by0) / cell));
  const grid = new Int32Array(nx * ny).fill(-1);
  const inBoard = (x: number, y: number) => shape.outlines.some((o) => pointInPolygon(o.contour, x, y) && !o.cutouts.some((c) => pointInPolygon(c, x, y)));
  const B: Bend[] = [];
  for (const b of bends) {
    if (!b.line || b.poly.length < 3) continue;
    const dx = b.line.b[0] - b.line.a[0], dy = b.line.b[1] - b.line.a[1], l = Math.hypot(dx, dy) || 1; const V: Pt = [dx / l, dy / l], U: Pt = [-V[1], V[0]];
    let lo = Infinity, hi = -Infinity; for (const p of b.poly) { const s = (p[0] - b.line.a[0]) * U[0] + (p[1] - b.line.a[1]) * U[1]; lo = Math.min(lo, s); hi = Math.max(hi, s); }
    const theta = Math.abs(b.spec.angle) * Math.PI / 180; const w = hi - lo;
    B.push({ id: b.id, name: b.name, poly: b.poly, s0: [b.line.a[0] + U[0] * lo, b.line.a[1] + U[1] * lo], U, V, w, R: theta > 1e-6 ? w / theta : b.spec.radius, theta, sigma: (b.spec.inner === "bottom" ? -1 : 1) * Math.sign(b.spec.angle || 1), near: -1, far: -1 });
  }
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const x = bx0 + (i + 0.5) * cell, y = by0 + (j + 0.5) * cell; if (!inBoard(x, y)) continue;
    const bi = B.findIndex((b) => pointInPolygon(b.poly, x, y)); grid[j * nx + i] = bi >= 0 ? -(2 + bi) : -3 - 1e6;   // unlabelled board cell
  }
  // flood fill the rigid pieces
  const UNL = -3 - 1e6; const regions: FoldModel["regions"] = [];
  for (let s = 0; s < grid.length; s++) {
    if (grid[s] !== UNL) continue; const id = regions.length; regions.push({ motion: ID, cells: 0, via: [] });
    const stack = [s]; grid[s] = id;
    while (stack.length) { const c = stack.pop()!; regions[id].cells++; const i = c % nx, j = (c - i) / nx;
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const a = i + di, b = j + dj; if (a < 0 || b < 0 || a >= nx || b >= ny) continue; const k = b * nx + a; if (grid[k] === UNL) { grid[k] = id; stack.push(k); } } }
  }
  const at = (x: number, y: number): number => { const i = Math.floor((x - bx0) / cell), j = Math.floor((y - by0) / cell); return i < 0 || j < 0 || i >= nx || j >= ny ? -1 : grid[j * nx + i]; };
  // the pieces each bend joins: sample just past both of its long edges
  const sides = B.map((b) => {
    const count = (off: number) => { const tally = new Map<number, number>(); const L = Math.hypot(b.poly.reduce((m, p) => Math.max(m, (p[0] - b.s0[0]) * b.V[0] + (p[1] - b.s0[1]) * b.V[1]), -Infinity), 0);
      const v0 = Math.min(...b.poly.map((p) => (p[0] - b.s0[0]) * b.V[0] + (p[1] - b.s0[1]) * b.V[1])); const v1 = v0 + Math.max(L - v0, 0);
      for (let k = 0; k <= 20; k++) { const v = v0 + (v1 - v0) * (k + 0.5) / 21; const x = b.s0[0] + b.U[0] * off + b.V[0] * v, y = b.s0[1] + b.U[1] * off + b.V[1] * v; const r = at(x, y); if (r >= 0) tally.set(r, (tally.get(r) || 0) + 1); }
      let best = -1, n = 0; for (const [r, c] of tally) if (c > n) { n = c; best = r; } return best; };
    return [count(-1.5 * cell), count(b.w + 1.5 * cell)];
  });
  const anchor = regions.reduce((m, r, i) => (r.cells > regions[m].cells ? i : m), 0);
  // walk out from the anchor: a piece reached across a bend moves by the bend's roll after its neighbour's motion
  const done = new Set<number>([anchor]); const queue = [anchor];
  while (queue.length) {
    const r = queue.shift()!;
    B.forEach((b, bi) => {
      const [lo, hi] = sides[bi]; if (b.near >= 0) return;
      let farSide: number; if (lo === r && hi >= 0 && !done.has(hi)) farSide = hi; else if (hi === r && lo >= 0 && !done.has(lo)) { farSide = lo; // the bend seen from the other side: flip its frame
        b.s0 = [b.s0[0] + b.U[0] * b.w, b.s0[1] + b.U[1] * b.w]; b.U = [-b.U[0], -b.U[1]]; b.V = [-b.V[0], -b.V[1]]; } else return;
      b.near = r; b.far = farSide;
      regions[farSide].motion = compose(regions[r].motion, beyond(b)); regions[farSide].via = [...regions[r].via, b.name || b.id];
      done.add(farSide); queue.push(farSide);
    });
  }
  for (const b of B) if (b.near < 0) warnings.push(`${b.name || "A bend"} does not join two pieces of the board (it does not cross the flex from edge to edge), so nothing folds there.`);
  regions.forEach((r, i) => { if (!done.has(i) && r.cells > 4) warnings.push("A piece of the board is not joined to the rest by a bend; it is drawn where it lies."); });
  return { cell, x0: bx0, y0: by0, nx, ny, grid, regions, bends: B, anchor, thickness, warnings };
}
/** Where a point of the flat board (z above the front face) goes with the board folded. */
export function foldPoint(m: FoldModel, x: number, y: number, z = 0): V3 {
  const i = Math.floor((x - m.x0) / m.cell), j = Math.floor((y - m.y0) / m.cell);
  let g = i < 0 || j < 0 || i >= m.nx || j >= m.ny ? -1 : m.grid[j * m.nx + i];
  if (g === -1) { // just outside a cell (an outline edge): the nearest board cell
    let best = Infinity; for (let dj = -2; dj <= 2; dj++) for (let di = -2; di <= 2; di++) { const a = i + di, b = j + dj; if (a < 0 || b < 0 || a >= m.nx || b >= m.ny) continue; const v = m.grid[b * m.nx + a]; if (v !== -1 && di * di + dj * dj < best) { best = di * di + dj * dj; g = v; } }
  }
  if (g >= 0) return apply(m.regions[g].motion, [x, y, z]);
  if (g <= -2) { const b = m.bends[-g - 2]; if (b && b.near >= 0) return apply(m.regions[b.near].motion, rollPoint(b, x, y, z)); }
  return [x, y, z];
}
const moveBox = (mo: Rigid, b: Box3): Box3 => ({ c: apply(mo, b.c), ax: [rotV(mo, b.ax[0]), rotV(mo, b.ax[1]), rotV(mo, b.ax[2])], h: b.h });
/** Which piece a part sits on (-1 for a bend, where rigid-flex DRC already flags it). */
function pieceOf(m: FoldModel, p: BodyPart): number { const i = Math.floor((p.x - m.x0) / m.cell), j = Math.floor((p.y - m.y0) / m.cell); const g = i < 0 || j < 0 || i >= m.nx || j >= m.ny ? -1 : m.grid[j * m.nx + i]; return g >= 0 ? g : -1; }

/** The folded board's collisions: bodies on different pieces, and bodies that run into another piece of the board. */
export function foldedClashes(m: FoldModel, parts: BodyPart[], clearance = 0.25): BodyClash[] {
  const piece = new Map(parts.map((p) => [p.id, pieceOf(m, p)]));
  const moved = new Map(parts.map((p) => { const g = piece.get(p.id)!; const mo = g >= 0 ? m.regions[g].motion : ID; return [p.id, p.boxes.map((b) => moveBox(mo, b))]; }));
  const out = pairs(parts.filter((p) => piece.get(p.id)! >= 0), clearance, "folded", (a, b) => piece.get(a.id) !== piece.get(b.id), (p) => moved.get(p.id)!);
  // a body against the board slab of another piece: the piece's cells merged into runs along each grid row
  for (let r = 0; r < m.regions.length; r++) {
    if (m.regions[r].motion === ID && r !== m.anchor) continue;
    const slabs: Box3[] = [];
    for (let j = 0; j < m.ny; j++) { let i = 0; while (i < m.nx) { if (m.grid[j * m.nx + i] !== r) { i++; continue; } let k = i; while (k < m.nx && m.grid[j * m.nx + k] === r) k++;
      const x0 = m.x0 + i * m.cell, x1 = m.x0 + k * m.cell, y0 = m.y0 + j * m.cell, y1 = y0 + m.cell;
      slabs.push(moveBox(m.regions[r].motion, { c: [(x0 + x1) / 2, (y0 + y1) / 2, -m.thickness / 2], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], h: [(x1 - x0) / 2, m.cell / 2, m.thickness / 2] })); i = k; } }
    for (const p of parts) {
      const g = piece.get(p.id)!; if (g < 0 || g === r) continue;
      let gap = Infinity, at: V3 = [0, 0, 0];
      for (const b of moved.get(p.id)!) for (const s of slabs) { if (Math.abs(b.c[0] - s.c[0]) > b.h[0] + b.h[1] + b.h[2] + s.h[0] + 2 || Math.abs(b.c[1] - s.c[1]) > b.h[0] + b.h[1] + b.h[2] + s.h[0] + 2 || Math.abs(b.c[2] - s.c[2]) > b.h[0] + b.h[1] + b.h[2] + s.h[0] + 2) continue; const d = boxGap(b, s); if (d < gap) { gap = d; at = b.c; } }
      if (gap < clearance - 1e-9) out.push({ a: p.ref, b: "board", ids: [p.id, p.id], gap: r3(gap), kind: gap < -1e-6 ? "collision" : "clearance", x: r3(at[0]), y: r3(at[1]), z: r3(at[2]), side: "folded",
        text: gap < -1e-6 ? `${p.ref} runs ${r3(-gap)} mm into the board with the board folded` : `${p.ref} is ${r3(gap)} mm from the board with the board folded (clearance ${r3(clearance)} mm)` });
    }
  }
  return out.sort((a, b) => a.gap - b.gap);
}

// ---------------------------------------------------------------- the folded picture

/** The folded board drawn as an SVG: the board's cells and the part boxes, shaded, in an orthographic view from yaw / pitch (degrees). */
export function foldedSvg(m: FoldModel, parts: BodyPart[], o: { yaw?: number; pitch?: number; width?: number; clashes?: BodyClash[]; colors?: { board?: string; part?: string; clash?: string; bg?: string } } = {}): string {
  const yaw = (o.yaw ?? -35) * Math.PI / 180, pitch = (o.pitch ?? 35) * Math.PI / 180;
  // board Y points down: flip it so the picture reads as the 3D viewer's
  const view = (p: V3): V3 => { const x = p[0], y = -p[1], z = p[2]; const x1 = x * Math.cos(yaw) - y * Math.sin(yaw), y1 = x * Math.sin(yaw) + y * Math.cos(yaw); return [x1, -(y1 * Math.sin(pitch) + z * Math.cos(pitch)), y1 * Math.cos(pitch) - z * Math.sin(pitch)]; };
  const light = norm([0.3, -0.5, 0.8]); const polys: { pts: V3[]; depth: number; fill: string; stroke?: string }[] = [];
  const shade = (hex: string, n: V3) => { const k = 0.45 + 0.55 * Math.abs(dot(norm(n), light)); const v = parseInt(hex.slice(1), 16); const c = [(v >> 16) & 255, (v >> 8) & 255, v & 255].map((q) => Math.round(q * k)); return `rgb(${c[0]},${c[1]},${c[2]})`; };
  const boardC = o.colors?.board || "#2f6b3a", partC = o.colors?.part || "#3c3c3c", clashC = o.colors?.clash || "#d23c3c";
  const bad = new Set((o.clashes || []).flatMap((c) => c.ids));
  // the board: rigid cells merged into runs, bend cells one by one so the roll reads as a curve
  const step = Math.max(1, Math.round(Math.max(m.nx, m.ny) / 160));
  for (let j = 0; j < m.ny; j += step) { let i = 0; while (i < m.nx) { const g = m.grid[j * m.nx + i]; if (g === -1) { i++; continue; }
    let k = i + step; if (g >= 0) while (k < m.nx && m.grid[j * m.nx + k] === g) k += step; k = Math.min(k, m.nx);
    const x0 = m.x0 + i * m.cell, x1 = m.x0 + k * m.cell, y0 = m.y0 + j * m.cell, y1 = y0 + m.cell * step;
    const q = [foldPoint(m, x0 + 1e-4, y0 + 1e-4), foldPoint(m, x1 - 1e-4, y0 + 1e-4), foldPoint(m, x1 - 1e-4, y1 - 1e-4), foldPoint(m, x0 + 1e-4, y1 - 1e-4)];
    const n = cross(sub(q[1], q[0]), sub(q[3], q[0])); const vq = q.map(view);
    polys.push({ pts: vq, depth: vq.reduce((s, p) => s + p[2], 0) / 4, fill: shade(boardC, n) }); i = k; } }
  for (const p of parts) {
    const g = pieceOf(m, p); const mo = g >= 0 ? m.regions[g].motion : ID;
    for (const b0 of p.boxes) {
      const b = moveBox(mo, b0); const cs = corners(b); const faces = [[0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]];
      for (const f of faces) { const q = f.map((i) => cs[i]); const n = cross(sub(q[1], q[0]), sub(q[3], q[0])); const vq = q.map(view);
        polys.push({ pts: vq, depth: vq.reduce((s, v) => s + v[2], 0) / 4 - 0.01, fill: shade(bad.has(p.id) ? clashC : partC, n), stroke: "rgba(0,0,0,0.35)" }); }
    }
  }
  if (!polys.length) return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>`;
  polys.sort((a, b) => b.depth - a.depth);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const p of polys) for (const q of p.pts) { x0 = Math.min(x0, q[0]); x1 = Math.max(x1, q[0]); y0 = Math.min(y0, q[1]); y1 = Math.max(y1, q[1]); }
  const pad = Math.max(x1 - x0, y1 - y0) * 0.04; const W = o.width || 900; const Hh = Math.round(W * (y1 - y0 + 2 * pad) / (x1 - x0 + 2 * pad));
  const f = (v: number) => (Math.round(v * 100) / 100).toString();
  const body = polys.map((p) => `<path d="M${p.pts.map((q) => `${f(q[0])} ${f(q[1])}`).join("L")}Z" fill="${p.fill}"${p.stroke ? ` stroke="${p.stroke}" stroke-width="${f((x1 - x0) / 1500)}"` : ` stroke="${p.fill}" stroke-width="${f((x1 - x0) / 2500)}"`}/>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${Hh}" viewBox="${f(x0 - pad)} ${f(y0 - pad)} ${f(x1 - x0 + 2 * pad)} ${f(y1 - y0 + 2 * pad)}">${o.colors?.bg ? `<rect x="${f(x0 - pad)}" y="${f(y0 - pad)}" width="${f(x1 - x0 + 2 * pad)}" height="${f(y1 - y0 + 2 * pad)}" fill="${o.colors.bg}"/>` : ""}${body}</svg>`;
}

/** The board's thickness from its (general (thickness ..)) or the setup's stackup; 1.6 when it says nothing. */
export function boardThickness(doc: KDoc): number { const t = Number((doc as unknown as { thickness?: number }).thickness); return t > 0 ? t : 1.6; }
