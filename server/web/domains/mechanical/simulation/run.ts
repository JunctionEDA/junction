// run.ts — a structural study from start to finish: the bodies' meshes to a grid of brick elements (voxel.ts),
// constraints and loads from named faces to the grid's nodes, the solve (solve.ts), and the answer brought back
// onto each body's own mesh, one number per vertex.  Linear statics (displacement, stress, safety factor,
// reactions) and natural frequencies with their mode shapes.
//
// Units: millimetres, newtons, megapascals (N/mm²), tonnes, seconds; so frequencies come out in hertz without a
// factor.  A study's own numbers are newtons, MPa, N·m and m/s² (study.ts).
//
// What it is: small-displacement linear elasticity of isotropic materials; bodies that share cells of the grid
// are bonded there (no contact, no sliding between parts, no gaps narrower than a cell).  Pure: no kernel and no
// page, so the worker service, the assistant's host and a node test all run the same code.
import type { ElementTable } from "./element";
import { applyK, constrain, fromGrid, hierarchy, toGrid, modes as lowestModes, solve, symmetricEigen, type Constraints, type GridSpec } from "./solve";
import { DEFAULT_ELEMENTS, GRAVITY, MAX_ELEMENTS, type FaceRef, type Mechanical, type StudyConstraint, type StudyDef, type StudyLoad, type Vec } from "./study";
import { locate, voxelise } from "./voxel";

export interface SimBody {
  id: string; name: string;
  positions: ArrayLike<number>; indices: ArrayLike<number>;
  faces: { names: string[]; start: ArrayLike<number>; count: ArrayLike<number> };
  material: Mechanical;
}

/** A study that cannot be run as it is asked: the message says what to change. */
export class SimError extends Error {}

export interface FieldSet { displacement: Float32Array; vonMises: Float32Array; principal1: Float32Array; principal2: Float32Array; principal3: Float32Array; safety?: Float32Array }
export interface BodyFields { body: string; fields: FieldSet; /** the displacement of each vertex, mm: 3 per vertex */ vectors: Float32Array }
export interface Extreme { value: number; at: Vec; body: string; face?: string }
export interface Quality { /** cells across the thinnest wall, about */ across: number; level: "good" | "fair" | "coarse"; hint: string }
export interface SolverReport { elements: number; nodes: number; unknowns: number; grid: Vec; /** the cell size aimed for, mm */ cell: number; iterations: number; residual: number; converged: boolean; ms: { mesh: number; setup: number; solve: number; results: number; total: number }; memoryMB: number }
export interface StaticResult {
  kind: "static";
  solver: SolverReport;
  max: { displacement: Extreme; vonMises: Extreme; safety?: Extreme };
  /** what each constraint holds back, newtons */
  reactions: { constraint: string; type: string; force: Vec; nodes: number }[];
  /** the sum of the loads, newtons, and how far the reactions are from cancelling it (0: exactly) */
  applied: Vec; imbalance: number;
  /** strain energy, millijoules */
  energy: number;
  quality: Quality;
  materials: { body: string; name: string; youngs: number; poisson: number; yield: number | null; assumed: boolean }[];
  warnings: string[];
  bodies: BodyFields[];
}
export interface ModalResult {
  kind: "modal";
  solver: SolverReport;
  /** hertz, lowest first; a mode shape is scaled so its largest movement is 1 */
  modes: { frequency: number; bodies: { body: string; values: Float32Array; vectors: Float32Array }[] }[];
  /** rigid motions the constraints leave free (their frequencies are 0 and are not listed) */
  free: number;
  quality: Quality;
  materials: StaticResult["materials"];
  warnings: string[];
}
export type StudyResult = StaticResult | ModalResult;

const MIN_FILL = 0.04;
const now = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** Squared distance from a point to a triangle. */
function distance2(px: number, py: number, pz: number, t: Float64Array): number {
  const ax = t[0], ay = t[1], az = t[2], abx = t[3] - ax, aby = t[4] - ay, abz = t[5] - az, acx = t[6] - ax, acy = t[7] - ay, acz = t[8] - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  let qx: number, qy: number, qz: number;
  if (d1 <= 0 && d2 <= 0) { qx = ax; qy = ay; qz = az; }
  else {
    const bpx = px - t[3], bpy = py - t[4], bpz = pz - t[5], d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) { qx = t[3]; qy = t[4]; qz = t[5]; }
    else {
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); qx = ax + v * abx; qy = ay + v * aby; qz = az + v * abz; }
      else {
        const cpx = px - t[6], cpy = py - t[7], cpz = pz - t[8], d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
        if (d6 >= 0 && d5 <= d6) { qx = t[6]; qy = t[7]; qz = t[8]; }
        else {
          const vb = d5 * d2 - d1 * d6;
          if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); qx = ax + w * acx; qy = ay + w * acy; qz = az + w * acz; }
          else {
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / (d4 - d3 + (d5 - d6)); qx = t[3] + w * (t[6] - t[3]); qy = t[4] + w * (t[7] - t[4]); qz = t[5] + w * (t[8] - t[5]); }
            else { const den = 1 / (va + vb + vc), v = vb * den, w = vc * den; qx = ax + abx * v + acx * w; qy = ay + aby * v + acy * w; qz = az + abz * v + acz * w; }
          }
        }
      }
    }
  }
  return (px - qx) * (px - qx) + (py - qy) * (py - qy) + (pz - qz) * (pz - qz);
}

/** The three principal values of a symmetric tensor [xx, yy, zz, xy, yz, zx], largest first. */
export function principal(s: ArrayLike<number>, at = 0): Vec {
  const a = s[at], b = s[at + 1], c = s[at + 2], d = s[at + 3], e = s[at + 4], f = s[at + 5];
  const p1 = d * d + e * e + f * f, q = (a + b + c) / 3;
  if (p1 < 1e-30) { const v = [a, b, c].sort((x, y) => y - x); return [v[0], v[1], v[2]]; }
  const p2 = (a - q) * (a - q) + (b - q) * (b - q) + (c - q) * (c - q) + 2 * p1, p = Math.sqrt(p2 / 6);
  const b11 = (a - q) / p, b22 = (b - q) / p, b33 = (c - q) / p, b12 = d / p, b23 = e / p, b13 = f / p;
  const r = Math.max(-1, Math.min(1, (b11 * (b22 * b33 - b23 * b23) - b12 * (b12 * b33 - b23 * b13) + b13 * (b12 * b23 - b22 * b13)) / 2));
  const phi = Math.acos(r) / 3, e1 = q + 2 * p * Math.cos(phi), e3 = q + 2 * p * Math.cos(phi + (2 * Math.PI) / 3);
  return [e1, 3 * q - e1 - e3, e3];
}

/** Von Mises equivalent of a stress tensor [xx, yy, zz, xy, yz, zx]. */
export function vonMises(s: ArrayLike<number>, at = 0): number {
  const a = s[at], b = s[at + 1], c = s[at + 2], d = s[at + 3], e = s[at + 4], f = s[at + 5];
  return Math.sqrt(Math.max(0, ((a - b) * (a - b) + (b - c) * (b - c) + (c - a) * (c - a)) / 2 + 3 * (d * d + e * e + f * f)));
}

/** The grid, the materials on it and the faces' places: everything both kinds of study share. */
class Model {
  n: Vec; axes: [Float64Array, Float64Array, Float64Array]; snap: [Uint8Array, Uint8Array, Uint8Array]; h: number;
  sx: number; sxy: number; nn: number; cells: number;
  scale: Float64Array; mass: Float64Array; kind: Uint8Array; owner: Int16Array; fill: Float32Array;
  nus: number[] = [];
  act: Uint8Array; comp: Int32Array; comps = 0;
  active = 0;
  warnings: string[] = [];
  normals: Float32Array[] = [];
  volume: number;
  private near: Float32Array | null = null;

  constructor(readonly bodies: SimBody[], target: number) {
    const vg = voxelise(bodies, target);
    this.n = vg.n; this.axes = [vg.axes[0].at, vg.axes[1].at, vg.axes[2].at]; this.snap = [vg.axes[0].snap, vg.axes[1].snap, vg.axes[2].snap]; this.h = vg.h; this.volume = vg.volume;
    const [nx, ny, nz] = vg.n, cells = nx * ny * nz, [X, Y, Z] = this.axes;
    this.cells = cells; this.sx = nx + 1; this.sxy = this.sx * (ny + 1); this.nn = this.sxy * (nz + 1);
    this.scale = new Float64Array(cells); this.mass = new Float64Array(cells); this.kind = new Uint8Array(cells); this.owner = new Int16Array(cells).fill(-1); this.fill = new Float32Array(cells);
    const kindOf = bodies.map((b) => { const nu = Math.round(b.material.nu * 1000) / 1000; let i = this.nus.indexOf(nu); if (i < 0) { i = this.nus.length; this.nus.push(nu); } return i; });
    for (let k = 0, c = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, c++) {
      let tot = 0, best = 0, who = -1;
      for (let b = 0; b < bodies.length; b++) { const f = vg.fills[b][c]; tot += f; if (f > best) { best = f; who = b; } }
      if (tot < MIN_FILL || who < 0) continue;
      const norm = tot > 1 ? 1 / tot : 1, vol = (X[i + 1] - X[i]) * (Y[j + 1] - Y[j]) * (Z[k + 1] - Z[k]);
      let s = 0, m = 0;
      for (let b = 0; b < bodies.length; b++) { const f = vg.fills[b][c] * norm; s += f * bodies[b].material.E; m += f * bodies[b].material.density * 1e-9 * vol; }
      this.scale[c] = s; this.mass[c] = m; this.owner[c] = who; this.kind[c] = kindOf[who]; this.fill[c] = Math.min(1, tot);
    }
    if (vg.badRays > vg.rays * 0.002) this.warnings.push("The mesh of a part is not closed everywhere: the material was found by guessing in those places.");
    // pieces that share no cell face are separate; crumbs of a few cells are dropped
    this.comp = new Int32Array(cells).fill(-1);
    const sizes: number[] = [], stack: number[] = [];
    for (let c0 = 0; c0 < cells; c0++) {
      if (!(this.scale[c0] > 0) || this.comp[c0] >= 0) continue;
      const id = sizes.length; let size = 0;
      stack.push(c0); this.comp[c0] = id;
      while (stack.length) {
        const c = stack.pop()!; size++;
        const i = c % nx, j = Math.floor(c / nx) % ny, k = Math.floor(c / (nx * ny));
        const tryCell = (t: number) => { if (this.scale[t] > 0 && this.comp[t] < 0) { this.comp[t] = id; stack.push(t); } };
        if (i > 0) tryCell(c - 1); if (i < nx - 1) tryCell(c + 1);
        if (j > 0) tryCell(c - nx); if (j < ny - 1) tryCell(c + nx);
        if (k > 0) tryCell(c - nx * ny); if (k < nz - 1) tryCell(c + nx * ny);
      }
      sizes.push(size);
    }
    const all = sizes.reduce((a, b) => a + b, 0), crumb = Math.max(4, all * 0.001), largest = Math.max(0, ...sizes);
    const renum = new Map<number, number>();
    sizes.forEach((s, i) => { if (s >= crumb || s === largest) renum.set(i, renum.size); });
    this.comps = renum.size;
    for (let c = 0; c < cells; c++) {
      if (this.comp[c] < 0) continue;
      const to = renum.get(this.comp[c]);
      if (to === undefined) { this.comp[c] = -1; this.scale[c] = 0; this.mass[c] = 0; this.owner[c] = -1; this.fill[c] = 0; } else { this.comp[c] = to; this.active++; }
    }
    if (!this.active) throw new SimError("There is no solid to analyse.");
    this.act = new Uint8Array(this.nn);
    for (let k = 0, c = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, c++) {
      if (!(this.scale[c] > 0)) continue;
      const n0 = i + j * this.sx + k * this.sxy;
      for (let l = 0; l < 8; l++) this.act[n0 + (l & 1) + ((l >> 1) & 1) * this.sx + ((l >> 2) & 1) * this.sxy] = 1;
    }
  }

  spec(withMass: boolean): GridSpec { return { axes: this.axes, snap: this.snap, scale: this.scale, mass: withMass ? this.mass : null, kind: this.nus.length > 1 ? this.kind : null, nus: this.nus }; }

  body(id: string): number {
    const i = this.bodies.findIndex((b) => b.id === id || b.name === id);
    if (i < 0) throw new SimError(`A face of the study is on a part that is not in it (${id}). Pick its faces again.`);
    return i;
  }

  /** The triangles of some faces, 9 numbers each. */
  triangles(refs: readonly FaceRef[], what: string): { tri: Float64Array; count: number } {
    if (!refs.length) throw new SimError(`${what} has no faces yet: pick the faces it acts on.`);
    const parts: number[] = [];
    for (const r of refs) {
      const b = this.bodies[this.body(r.body)], f = b.faces.names.indexOf(r.name);
      if (f < 0) throw new SimError(`${what} names a face that is no longer there (${r.name} of ${b.name}). Pick its faces again.`);
      const p = b.positions, ix = b.indices;
      for (let t = b.faces.start[f], end = t + b.faces.count[f]; t < end; t += 3) for (let v = 0; v < 3; v++) { const o = ix[t + v] * 3; parts.push(p[o], p[o + 1], p[o + 2]); }
    }
    return { tri: Float64Array.from(parts), count: parts.length / 9 };
  }

  /** The grid's nodes that lie on some faces (within about half a cell), each with the normal of the face there. */
  nodesOn(refs: readonly FaceRef[], what: string): Map<number, Vec> {
    const tris = this.triangles(refs, what), [nx, ny, nz] = this.n, [X, Y, Z] = this.axes;
    const near = this.near || (this.near = new Float32Array(this.nn));
    const step = Math.min(this.h, this.smallest()) / 4;
    for (const tol of [0.6, 0.95, 1.5]) {
      near.fill(Infinity);
      const out = new Map<number, Vec>();
      this.samples(tris, step, (px, py, pz, n) => {
        const gx = locate(X, px), gy = locate(Y, py), gz = locate(Z, pz);
        for (let k = Math.max(0, Math.ceil(gz - tol)), k1 = Math.min(nz, Math.floor(gz + tol)); k <= k1; k++) for (let j = Math.max(0, Math.ceil(gy - tol)), j1 = Math.min(ny, Math.floor(gy + tol)); j <= j1; j++) for (let i = Math.max(0, Math.ceil(gx - tol)), i1 = Math.min(nx, Math.floor(gx + tol)); i <= i1; i++) {
          const node = i + j * this.sx + k * this.sxy;
          if (!this.act[node]) continue;
          const d = (gx - i) * (gx - i) + (gy - j) * (gy - j) + (gz - k) * (gz - k);
          if (d > tol * tol || d >= near[node]) continue;
          near[node] = d; out.set(node, n);
        }
      });
      if (out.size) return out;
    }
    throw new SimError(`${what} is on faces too small for this mesh to see: raise the number of elements.`);
  }

  private least = 0;
  smallest(): number {
    if (!this.least) { let m = Infinity; for (const at of this.axes) for (let i = 0; i + 1 < at.length; i++) m = Math.min(m, at[i + 1] - at[i]); this.least = m; }
    return this.least;
  }

  /** The cell a point of the surface belongs to: the material just inside it. */
  cellAt(px: number, py: number, pz: number, nxn: number, nyn: number, nzn: number): number {
    const [nx, ny, nz] = this.n, [X, Y, Z] = this.axes;
    const gx = locate(X, px), gy = locate(Y, py), gz = locate(Z, pz);
    const clamp = (v: number, max: number): number => (v < 0 ? 0 : v >= max ? max - 1 : Math.floor(v));
    const ci = clamp(gx, nx), cj = clamp(gy, ny), ck = clamp(gz, nz);
    // the way in, in cells of this place
    let ax = nxn / (X[ci + 1] - X[ci]), ay = nyn / (Y[cj + 1] - Y[cj]), az = nzn / (Z[ck + 1] - Z[ck]); const l = Math.hypot(ax, ay, az) || 1; ax /= l; ay /= l; az /= l;
    for (const t of [0.02, 0.35, 0.7, 1.1]) {
      const c = clamp(gx - t * ax, nx) + nx * (clamp(gy - t * ay, ny) + ny * clamp(gz - t * az, nz));
      if (this.scale[c] > 0) return c;
    }
    let best = -1, bd = Infinity;
    for (let k = Math.max(0, ck - 1); k <= Math.min(nz - 1, ck + 1); k++) for (let j = Math.max(0, cj - 1); j <= Math.min(ny - 1, cj + 1); j++) for (let i = Math.max(0, ci - 1); i <= Math.min(nx - 1, ci + 1); i++) {
      const c = i + nx * (j + ny * k);
      if (!(this.scale[c] > 0)) continue;
      const dx = gx - Math.min(i + 1, Math.max(i, gx)), dy = gy - Math.min(j + 1, Math.max(j, gy)), dz = gz - Math.min(k + 1, Math.max(k, gz)), d = dx * dx + dy * dy + dz * dz;
      if (d < bd) { bd = d; best = c; }
    }
    return best;
  }

  /** The 8 nodes of a cell and the weight of each at a point (clamped into the cell). */
  weights(cell: number, px: number, py: number, pz: number, nodes: Int32Array, w: Float64Array): void {
    const [nx, ny] = this.n, i = cell % nx, j = Math.floor(cell / nx) % ny, k = Math.floor(cell / (nx * ny)), [X, Y, Z] = this.axes;
    const c01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
    const x = c01((px - X[i]) / (X[i + 1] - X[i])), y = c01((py - Y[j]) / (Y[j + 1] - Y[j])), z = c01((pz - Z[k]) / (Z[k + 1] - Z[k]));
    const n0 = i + j * this.sx + k * this.sxy;
    for (let l = 0; l < 8; l++) {
      nodes[l] = n0 + (l & 1) + ((l >> 1) & 1) * this.sx + ((l >> 2) & 1) * this.sxy;
      w[l] = (l & 1 ? x : 1 - x) * (l & 2 ? y : 1 - y) * (l & 4 ? z : 1 - z);
    }
  }

  nodePosition(node: number): Vec {
    const i = node % this.sx, j = Math.floor(node / this.sx) % (this.n[1] + 1), k = Math.floor(node / this.sxy);
    return [this.axes[0][i], this.axes[1][j], this.axes[2][k]];
  }

  /**
   * Points spread over some faces, `step` apart at most, each with its normal and the area it stands for.  For a
   * load they are much closer than the cells are wide: a load is shared among a cell's nodes by where each
   * point falls in it, and that sum is only as even as the points are dense.
   */
  samples(tris: { tri: Float64Array; count: number }, step: number, each: (px: number, py: number, pz: number, n: Vec, area: number) => void): void {
    const { tri, count } = tris;
    for (let t = 0; t < count; t++) {
      const o = t * 9, ax = tri[o], ay = tri[o + 1], az = tri[o + 2], ux = tri[o + 3] - ax, uy = tri[o + 4] - ay, uz = tri[o + 5] - az, vx = tri[o + 6] - ax, vy = tri[o + 7] - ay, vz = tri[o + 8] - az;
      const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx, twice = Math.hypot(cx, cy, cz);
      if (!(twice > 1e-14)) continue;
      const n: Vec = [cx / twice, cy / twice, cz / twice];
      const longest = Math.max(Math.hypot(ux, uy, uz), Math.hypot(vx, vy, vz), Math.hypot(ux - vx, uy - vy, uz - vz));
      const m = Math.max(1, Math.min(1024, Math.ceil(longest / step))), area = twice / 2 / (m * m);
      for (let i = 0; i < m; i++) for (let j = 0; j < m - i; j++) {
        let a = (i + 1 / 3) / m, b = (j + 1 / 3) / m;
        each(ax + a * ux + b * vx, ay + a * uy + b * vy, az + a * uz + b * vz, n, area);
        if (i + j < m - 1) { a = (i + 2 / 3) / m; b = (j + 2 / 3) / m; each(ax + a * ux + b * vx, ay + a * uy + b * vy, az + a * uz + b * vz, n, area); }
      }
    }
  }

  /** A body's vertex normals, for finding the material behind a vertex. */
  normalsOf(b: number): Float32Array {
    if (this.normals[b]) return this.normals[b];
    const body = this.bodies[b], p = body.positions, ix = body.indices, out = new Float32Array(p.length);
    for (let t = 0; t < ix.length; t += 3) {
      const a = ix[t] * 3, c = ix[t + 1] * 3, d = ix[t + 2] * 3;
      const ux = p[c] - p[a], uy = p[c + 1] - p[a + 1], uz = p[c + 2] - p[a + 2], vx = p[d] - p[a], vy = p[d + 1] - p[a + 1], vz = p[d + 2] - p[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      for (const o of [a, c, d]) { out[o] += nx; out[o + 1] += ny; out[o + 2] += nz; }
    }
    this.normals[b] = out;
    return out;
  }

  /** How many cells the thinnest walls are across: the low end of every cell's shortest run of material. */
  quality(): Quality {
    const [nx, ny, nz] = this.n, run = new Float32Array(this.cells).fill(Infinity);
    const line = (start: number, step: number, len: number) => {
      for (let a = 0; a < len;) {
        if (!(this.scale[start + a * step] > 0)) { a++; continue; }
        let b = a, sum = 0;
        while (b < len && this.scale[start + b * step] > 0) { sum += this.fill[start + b * step]; b++; }
        for (let q = a; q < b; q++) { const c = start + q * step; if (sum < run[c]) run[c] = sum; }
        a = b;
      }
    };
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) line(nx * (j + ny * k), 1, nx);
    for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) line(i + nx * ny * k, nx, ny);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) line(i + nx * j, nx * ny, nz);
    const vals = Array.from(run).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    const across = Math.round((vals[Math.floor(vals.length * 0.03)] || 0) * 10) / 10;
    const level = across >= 3.5 ? "good" : across >= 1.8 ? "fair" : "coarse";
    const hint = level === "good" ? `The thinnest walls are about ${across} elements across: the stresses there are resolved.`
      : level === "fair" ? `The thinnest walls are about ${across} elements across: deflections are sound, peak stresses in those walls are approximate. More elements sharpen them.`
        : `The thinnest walls are only about ${across} element${across === 1 ? "" : "s"} across: deflections are usable where the walls are square to the axes, stresses in those walls are rough. Raise the number of elements.`;
    return { across, level, hint };
  }
}

function normalOf(tri: Float64Array, t: number): Vec {
  const o = t * 9, ux = tri[o + 3] - tri[o], uy = tri[o + 4] - tri[o + 1], uz = tri[o + 5] - tri[o + 2], vx = tri[o + 6] - tri[o], vy = tri[o + 7] - tri[o + 1], vz = tri[o + 8] - tri[o + 2];
  const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}

const title = (c: { type: string }): string => ({ fixed: "A fixed constraint", sliding: "A sliding constraint", direction: "A one-direction constraint", force: "A force", pressure: "A pressure", bearing: "A bearing load", moment: "A moment", gravity: "Gravity" } as { [k: string]: string })[c.type] || "An entry";

interface Held { cons: Constraints; nodes: Int32Array[]; free: number; message: string | null }

/** The constraints on the grid, and how many rigid motions they leave. */
function hold(m: Model, list: readonly StudyConstraint[]): Held {
  const cons: Constraints = { dirs: new Map() }, nodes: Int32Array[] = [], taken = new Set<number>();
  for (const c of list) {
    const on = m.nodesOn(c.faces, title(c)), mine: number[] = [];
    if (c.type === "direction" && !(c.direction && Math.hypot(...c.direction) > 1e-9)) throw new SimError("A one-direction constraint needs its direction: three numbers, not all zero.");
    for (const [node, normal] of on) {
      constrain(cons, node, c.type === "fixed" ? null : c.type === "sliding" ? normal : c.direction!);
      if (!taken.has(node)) { taken.add(node); mine.push(node); }
    }
    nodes.push(Int32Array.from(mine));
  }
  // rigid motions left, piece by piece: the 6 × 6 Gram matrix of the motions over the held directions
  const ext = m.axes.map((at) => [at[0], at[at.length - 1]]), size = Math.max(...ext.map((e) => e[1] - e[0])), centre = ext.map((e) => (e[0] + e[1]) / 2);
  const gram = Array.from({ length: m.comps }, () => new Float64Array(36));
  const compOfNode = (node: number): number => {
    const i = node % m.sx, j = Math.floor(node / m.sx) % (m.n[1] + 1), k = Math.floor(node / m.sxy);
    for (let l = 0; l < 8; l++) {
      const a = i - (l & 1), b = j - ((l >> 1) & 1), c = k - ((l >> 2) & 1);
      if (a < 0 || b < 0 || c < 0 || a >= m.n[0] || b >= m.n[1] || c >= m.n[2]) continue;
      const comp = m.comp[a + m.n[0] * (b + m.n[1] * c)];
      if (comp >= 0) return comp;
    }
    return -1;
  };
  const q = new Float64Array(6);
  for (const [node, dirs] of cons.dirs) {
    const comp = compOfNode(node); if (comp < 0) continue;
    const p = m.nodePosition(node), x = (p[0] - centre[0]) / size, y = (p[1] - centre[1]) / size, z = (p[2] - centre[2]) / size, g = gram[comp];
    for (let d = 0; d < dirs.length; d += 3) {
      const dx = dirs[d], dy = dirs[d + 1], dz = dirs[d + 2];
      q[0] = dx; q[1] = dy; q[2] = dz; q[3] = y * dz - z * dy; q[4] = z * dx - x * dz; q[5] = x * dy - y * dx;
      for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) g[a * 6 + b] += q[a] * q[b];
    }
  }
  let free = 0, loose = 0;
  for (const g of gram) {
    const e = symmetricEigen(g, 6).values, top = e[5];
    const f = top > 0 ? Array.from(e).filter((v) => v < top * 1e-9).length : 6;
    free += f; if (f === 6) loose++;
  }
  const message = !free ? null
    : !list.length ? "Nothing holds the model: add a fixed face first."
      : m.comps > 1 && loose ? `${loose} of the ${m.comps} pieces of the model are not joined to anything that is held. Only parts that touch are bonded: close the gap, hold each piece, or leave the loose parts out of the study.`
        : `The model can still move: ${free} of its rigid motions ${free === 1 ? "is" : "are"} not held. Fix a face, or hold it in more directions.`;
  return { cons, nodes, free, message };
}

/** The loads as forces on the grid's nodes (newtons), and their sum. */
function loadsOf(m: Model, list: readonly StudyLoad[]): { f: Float64Array; total: Vec; lost: number } {
  const f = new Float64Array(m.nn * 3), nodes = new Int32Array(8), w = new Float64Array(8), total: Vec = [0, 0, 0];
  let lost = 0;
  const put = (px: number, py: number, pz: number, n: Vec, fx: number, fy: number, fz: number) => {
    const cell = m.cellAt(px, py, pz, n[0], n[1], n[2]);
    if (cell < 0) { lost++; return; }
    m.weights(cell, px, py, pz, nodes, w);
    for (let l = 0; l < 8; l++) { const o = nodes[l] * 3; f[o] += w[l] * fx; f[o + 1] += w[l] * fy; f[o + 2] += w[l] * fz; }
    total[0] += fx; total[1] += fy; total[2] += fz;
  };
  for (const load of list) {
    const what = title(load);
    if (load.type === "gravity") {
      const a = load.acceleration || GRAVITY, [nx, ny] = m.n;
      for (let c = 0; c < m.cells; c++) {
        const mass = m.mass[c]; if (!(m.scale[c] > 0) || !mass) continue;
        const i = c % nx, j = Math.floor(c / nx) % ny, k = Math.floor(c / (nx * ny)), n0 = i + j * m.sx + k * m.sxy, s = (mass * 1000) / 8;
        for (let l = 0; l < 8; l++) { const o = (n0 + (l & 1) + ((l >> 1) & 1) * m.sx + ((l >> 2) & 1) * m.sxy) * 3; f[o] += s * a[0]; f[o + 1] += s * a[1]; f[o + 2] += s * a[2]; }
        total[0] += mass * 1000 * a[0]; total[1] += mass * 1000 * a[1]; total[2] += mass * 1000 * a[2];
      }
      continue;
    }
    const tris = m.triangles(load.faces || [], what), step = Math.min(m.h, m.smallest() * 2) / 6;
    let area = 0;
    m.samples(tris, step, (_x, _y, _z, _n, a) => { area += a; });
    if (!(area > 0)) throw new SimError(`${what} is on faces with no area.`);
    if (load.type === "force") {
      const F = load.force; if (!F) throw new SimError("A force needs its three components, in newtons.");
      m.samples(tris, step, (x, y, z, n, a) => put(x, y, z, n, (F[0] * a) / area, (F[1] * a) / area, (F[2] * a) / area));
    } else if (load.type === "pressure") {
      const pr = load.pressure; if (typeof pr !== "number") throw new SimError("A pressure needs its value, in MPa.");
      m.samples(tris, step, (x, y, z, n, a) => put(x, y, z, n, -pr * n[0] * a, -pr * n[1] * a, -pr * n[2] * a));
    } else if (load.type === "bearing") {
      const F = load.force, size = F ? Math.hypot(F[0], F[1], F[2]) : 0;
      if (!F || !(size > 0)) throw new SimError("A bearing load needs its force, in newtons.");
      const d: Vec = [F[0] / size, F[1] / size, F[2] / size];
      // pressed where the face looks against the force, as the cosine of the angle; scaled to the force asked for
      let sum = 0;
      m.samples(tris, step, (_x, _y, _z, n, a) => { const c = -(n[0] * d[0] + n[1] * d[1] + n[2] * d[2]); if (c > 0) sum += c * c * a; });
      if (!(sum > 0)) throw new SimError("A bearing load pushes on the side of a round face that faces against the force: none of these faces does.");
      m.samples(tris, step, (x, y, z, n, a) => {
        const c = -(n[0] * d[0] + n[1] * d[1] + n[2] * d[2]); if (!(c > 0)) return;
        const s = (-c * a * size) / sum;
        put(x, y, z, n, s * n[0], s * n[1], s * n[2]);
      });
    } else if (load.type === "moment") {
      const M = load.moment; if (!M) throw new SimError("A moment needs its three components, in newton metres.");
      const c: Vec = [0, 0, 0];
      m.samples(tris, step, (x, y, z, _n, a) => { c[0] += (x * a) / area; c[1] += (y * a) / area; c[2] += (z * a) / area; });
      // tractions ω × r whose moment about the centre is M: J ω = M, J the faces' area inertia
      const J = new Float64Array(9), r = [0, 0, 0];
      m.samples(tris, step, (x, y, z, _n, a) => {
        r[0] = x - c[0]; r[1] = y - c[1]; r[2] = z - c[2];
        const r2 = r[0] * r[0] + r[1] * r[1] + r[2] * r[2];
        for (let p = 0; p < 3; p++) for (let q = 0; q < 3; q++) J[p * 3 + q] += a * ((p === q ? r2 : 0) - r[p] * r[q]);
      });
      const e = symmetricEigen(J, 3), om: Vec = [0, 0, 0];
      for (let k = 0; k < 3; k++) {
        if (!(e.values[k] > e.values[2] * 1e-9)) continue;
        const v = [e.vectors[k], e.vectors[3 + k], e.vectors[6 + k]], s = ((v[0] * M[0] + v[1] * M[1] + v[2] * M[2]) * 1000) / e.values[k];
        om[0] += s * v[0]; om[1] += s * v[1]; om[2] += s * v[2];
      }
      m.samples(tris, step, (x, y, z, n, a) => {
        const rx = x - c[0], ry = y - c[1], rz = z - c[2];
        put(x, y, z, n, (om[1] * rz - om[2] * ry) * a, (om[2] * rx - om[0] * rz) * a, (om[0] * ry - om[1] * rx) * a);
      });
    }
  }
  return { f, total, lost };
}

/** A nodal vector field at each vertex of a body. */
function vectorsAt(m: Model, b: number, u: Float64Array): Float32Array {
  const body = m.bodies[b], p = body.positions, n = m.normalsOf(b), count = p.length / 3, out = new Float32Array(count * 3);
  const nodes = new Int32Array(8), w = new Float64Array(8);
  for (let v = 0; v < count; v++) {
    const o = v * 3, cell = m.cellAt(p[o], p[o + 1], p[o + 2], n[o], n[o + 1], n[o + 2]);
    if (cell < 0) { out[o] = NaN; out[o + 1] = NaN; out[o + 2] = NaN; continue; }
    m.weights(cell, p[o], p[o + 1], p[o + 2], nodes, w);
    let x = 0, y = 0, z = 0;
    for (let l = 0; l < 8; l++) { const q = nodes[l] * 3; x += w[l] * u[q]; y += w[l] * u[q + 1]; z += w[l] * u[q + 2]; }
    out[o] = x; out[o + 1] = y; out[o + 2] = z;
  }
  return out;
}

/** The stress at every node as one body's material sees it: the mean of what its elements around the node say. */
function nodalStress(m: Model, table: ElementTable, b: number, u: Float64Array): { s: Float32Array; w: Float32Array } {
  const s = new Float32Array(m.nn * 6), w = new Float32Array(m.nn), [nx, ny] = m.n, E = m.bodies[b].material.E;
  const ue = new Float64Array(24), nodes = new Int32Array(8);
  for (let c = 0; c < m.cells; c++) {
    if (m.owner[c] !== b || !(m.scale[c] > 0)) continue;
    const i = c % nx, j = Math.floor(c / nx) % ny, k = Math.floor(c / (nx * ny)), n0 = i + j * m.sx + k * m.sxy, corner = table.elements[table.slot(i, j, k, m.nus.length > 1 ? m.kind[c] : 0)].corner, fill = m.fill[c];
    for (let l = 0; l < 8; l++) { nodes[l] = n0 + (l & 1) + ((l >> 1) & 1) * m.sx + ((l >> 2) & 1) * m.sxy; const o = nodes[l] * 3; ue[l * 3] = u[o]; ue[l * 3 + 1] = u[o + 1]; ue[l * 3 + 2] = u[o + 2]; }
    for (let l = 0; l < 8; l++) {
      const o = nodes[l] * 6, base = l * 144;
      for (let r = 0; r < 6; r++) { let a = 0; const row = base + r * 24; for (let q = 0; q < 24; q++) a += corner[row + q] * ue[q]; s[o + r] += a * E * fill; }
      w[nodes[l]] += fill;
    }
  }
  for (let i = 0; i < m.nn; i++) if (w[i] > 0) { const o = i * 6, d = 1 / w[i]; for (let r = 0; r < 6; r++) s[o + r] *= d; }
  return { s, w };
}

function faceOfVertex(b: SimBody, vertex: number): string | undefined {
  for (let f = 0; f < b.faces.names.length; f++) for (let t = b.faces.start[f], end = t + b.faces.count[f]; t < end; t++) if (b.indices[t] === vertex) return b.faces.names[f];
  return undefined;
}

const r6 = (v: number): number => (Number.isFinite(v) ? Number(v.toPrecision(6)) : v);
const quality = (m: Model): Quality => m.quality();
const materialsOf = (m: Model): StaticResult["materials"] => m.bodies.map((b) => ({ body: b.id, name: b.material.name, youngs: b.material.E / 1000, poisson: b.material.nu, yield: b.material.yield, assumed: !!b.material.assumed }));

/** Megabytes held while solving, about: the levels (a little over the finest), the solver's vectors, the grid. */
function memoryOf(m: Model, nodes: number, vectors: number): number {
  const perNode = (5 * 24 + 72 + vectors * 24) * 1.2, perCell = 8 + 8 + 1 + 2 + 4 + 4 + 4 * m.bodies.length, perElement = 8 * 4 + 8 + 4, perGridNode = 4 + 1 + 3 * 24;
  return Math.round((nodes * perNode + m.cells * perCell + m.active * perElement + m.nn * perGridNode) / 1e5) / 10;
}

function prepare(bodies: SimBody[], def: StudyDef): Model {
  if (!bodies.length) throw new SimError("There is nothing to analyse yet.");
  const kind = def.kind, target = Math.max(100, Math.min(MAX_ELEMENTS[kind], Math.round(def.settings?.elements || DEFAULT_ELEMENTS[kind])));
  const m = new Model(bodies, target);
  for (const b of bodies) if (b.material.assumed) m.warnings.push(`${b.name} has no material${b.material.name === "Steel" ? "" : " with a stiffness"}: steel is assumed (200 GPa). Give it one in Mass properties.`);
  for (const b of bodies) if (b.material.nu > 0.45) m.warnings.push(`${b.name} is nearly incompressible (Poisson's ratio ${b.material.nu}): this element is too stiff for such a material, so its deflection is underestimated.`);
  return m;
}

/** Run a study on bodies given as meshes with their materials. */
export function runStudy(bodies: SimBody[], def: StudyDef): StudyResult {
  return def.kind === "modal" ? runModal(bodies, def) : runStatic(bodies, def);
}

export function runStatic(bodies: SimBody[], def: StudyDef): StaticResult {
  const t0 = now(), m = prepare(bodies, def), t1 = now();
  const held = hold(m, def.constraints);
  if (held.message) throw new SimError(held.message);
  if (!def.loads.length) throw new SimError("Nothing pushes on the model: add a load first.");
  const { f, total, lost } = loadsOf(m, def.loads);
  if (lost) m.warnings.push("A little of a load fell on a face too thin for this mesh and was left out: raise the number of elements.");
  let any = false; for (let i = 0; i < f.length; i++) if (f[i] !== 0) { any = true; break; }
  if (!any) throw new SimError("The loads add up to nothing: give a force, a pressure or gravity a value.");
  const H = hierarchy(m.spec(false), held.cons), t2 = now();
  const L = H.levels[0], own = new Float64Array(L.nn * 3);
  const info = solve(H, fromGrid(L, f), own, { tolerance: def.settings?.tolerance || 1e-6, maxIterations: 600 });
  if (!info.converged) m.warnings.push(`The solver stopped at ${info.iterations} iterations with a residual of ${info.residual.toExponential(1)}: the numbers are approximate.`);
  const t3 = now();
  // reactions: what K u does not get from the loads, at the held nodes
  const kown = new Float64Array(L.nn * 3); applyK(L, own, kown);
  const u = toGrid(L, own), ku = toGrid(L, kown);
  const reactions = def.constraints.map((c, i) => {
    const r: Vec = [0, 0, 0];
    for (const node of held.nodes[i]) for (let k = 0; k < 3; k++) r[k] += ku[node * 3 + k] - f[node * 3 + k];
    return { constraint: c.id, type: c.type, force: r.map(r6) as Vec, nodes: held.nodes[i].length };
  });
  const sum = reactions.reduce((s, r) => [s[0] + r.force[0], s[1] + r.force[1], s[2] + r.force[2]], [0, 0, 0]);
  const tn = Math.hypot(total[0], total[1], total[2]), imbalance = tn > 1e-12 ? Math.hypot(sum[0] + total[0], sum[1] + total[1], sum[2] + total[2]) / tn : 0;
  let energy = 0; for (let i = 0; i < f.length; i++) energy += f[i] * u[i];
  const max: StaticResult["max"] = { displacement: { value: 0, at: [0, 0, 0], body: "" }, vonMises: { value: 0, at: [0, 0, 0], body: "" } };
  const out: BodyFields[] = [];
  const nodes = new Int32Array(8), w = new Float64Array(8), t = new Float64Array(6);
  let peakVertex = -1, peakBody = -1, lowVertex = -1, lowBody = -1;
  bodies.forEach((body, b) => {
    const p = body.positions, count = p.length / 3, nrm = m.normalsOf(b), vectors = vectorsAt(m, b, u), ns = nodalStress(m, L.table, b, u), yieldAt = body.material.yield;
    const fields: FieldSet = { displacement: new Float32Array(count), vonMises: new Float32Array(count), principal1: new Float32Array(count), principal2: new Float32Array(count), principal3: new Float32Array(count), ...(yieldAt ? { safety: new Float32Array(count) } : {}) };
    for (let v = 0; v < count; v++) {
      const o = v * 3, d = Math.hypot(vectors[o], vectors[o + 1], vectors[o + 2]);
      fields.displacement[v] = d;
      if (d > max.displacement.value) max.displacement = { value: d, at: [p[o], p[o + 1], p[o + 2]], body: body.id };
      const cell = m.cellAt(p[o], p[o + 1], p[o + 2], nrm[o], nrm[o + 1], nrm[o + 2]);
      let ws = 0; t.fill(0);
      if (cell >= 0) {
        m.weights(cell, p[o], p[o + 1], p[o + 2], nodes, w);
        for (let l = 0; l < 8; l++) { if (!(ns.w[nodes[l]] > 0)) continue; ws += w[l]; const q = nodes[l] * 6; for (let r = 0; r < 6; r++) t[r] += w[l] * ns.s[q + r]; }
      }
      if (!(ws > 1e-9)) { fields.vonMises[v] = NaN; fields.principal1[v] = NaN; fields.principal2[v] = NaN; fields.principal3[v] = NaN; if (fields.safety) fields.safety[v] = NaN; continue; }
      for (let r = 0; r < 6; r++) t[r] /= ws;
      const vm = vonMises(t), pr = principal(t);
      fields.vonMises[v] = vm; fields.principal1[v] = pr[0]; fields.principal2[v] = pr[1]; fields.principal3[v] = pr[2];
      if (vm > max.vonMises.value) { max.vonMises = { value: vm, at: [p[o], p[o + 1], p[o + 2]], body: body.id }; peakVertex = v; peakBody = b; }
      if (fields.safety && yieldAt) {
        const sf = vm > yieldAt / 1000 ? yieldAt / vm : 1000;
        fields.safety[v] = sf;
        if (!max.safety || sf < max.safety.value) { max.safety = { value: sf, at: [p[o], p[o + 1], p[o + 2]], body: body.id }; lowVertex = v; lowBody = b; }
      }
    }
    out.push({ body: body.id, fields, vectors });
  });
  if (peakVertex >= 0) max.vonMises.face = faceOfVertex(bodies[peakBody], peakVertex);
  if (max.safety && lowVertex >= 0) max.safety.face = faceOfVertex(bodies[lowBody], lowVertex);
  for (const e of [max.displacement, max.vonMises, max.safety]) if (e) { e.value = r6(e.value); e.at = e.at.map((v) => Math.round(v * 1000) / 1000) as Vec; }
  const t4 = now();
  return {
    kind: "static",
    solver: { elements: m.active, nodes: L.nn, unknowns: L.nn * 3, grid: m.n, cell: r6(m.h), iterations: info.iterations, residual: info.residual, converged: info.converged, ms: { mesh: Math.round(t1 - t0), setup: Math.round(t2 - t1), solve: Math.round(t3 - t2), results: Math.round(t4 - t3), total: Math.round(t4 - t0) }, memoryMB: memoryOf(m, L.nn, 6) },
    max, reactions, applied: total.map(r6) as Vec, imbalance: r6(imbalance), energy: r6(energy / 2), quality: quality(m), materials: materialsOf(m), warnings: m.warnings, bodies: out,
  };
}

export function runModal(bodies: SimBody[], def: StudyDef): ModalResult {
  const t0 = now(), m = prepare(bodies, def), t1 = now();
  const held = hold(m, def.constraints);
  if (m.comps > 1 && held.free) m.warnings.push(`The model is in ${m.comps} pieces that do not touch: each rings by itself.`);
  const want = Math.max(1, Math.min(20, Math.round(def.settings?.modes || 6)));
  // a body that is free to move makes K singular: shift it by a little of the mass, well under the first elastic mode
  let sigma = 0;
  if (held.free) {
    const size = m.axes.map((at) => at[at.length - 1] - at[0]), slender = Math.min(...size) / Math.max(...size);
    const stiffest = Math.max(...bodies.map((b) => b.material.E)), lightest = Math.min(...bodies.map((b) => b.material.density)) * 1e-9;
    sigma = 0.05 * (stiffest / lightest) * (slender / Math.max(...size)) ** 2;
  }
  const H = hierarchy(m.spec(true), held.cons, { sigma }), t2 = now();
  const found = lowestModes(H, want + held.free, { tolerance: def.settings?.tolerance || 1e-3, maxIterations: 80 });
  if (!found.converged) m.warnings.push(`The mode search stopped at ${found.iterations} iterations: the higher frequencies listed are approximate.`);
  const t3 = now();
  const modes: ModalResult["modes"] = [];
  for (let k = held.free; k < found.values.length; k++) {
    const u = toGrid(H.levels[0], found.vectors[k]);
    let top = 0; for (let i = 0; i < m.nn; i++) { const d = Math.hypot(u[i * 3], u[i * 3 + 1], u[i * 3 + 2]); if (d > top) top = d; }
    const s = top > 0 ? 1 / top : 1;
    modes.push({
      frequency: r6(Math.sqrt(Math.max(0, found.values[k])) / (2 * Math.PI)),
      bodies: bodies.map((body, b) => {
        const vectors = vectorsAt(m, b, u), values = new Float32Array(vectors.length / 3);
        for (let v = 0; v < values.length; v++) { vectors[v * 3] *= s; vectors[v * 3 + 1] *= s; vectors[v * 3 + 2] *= s; values[v] = Math.hypot(vectors[v * 3], vectors[v * 3 + 1], vectors[v * 3 + 2]); }
        return { body: body.id, values, vectors };
      }),
    });
  }
  const t4 = now(), block = want + held.free + Math.max(2, Math.ceil((want + held.free) / 2));
  return {
    kind: "modal",
    solver: { elements: m.active, nodes: H.levels[0].nn, unknowns: H.levels[0].nn * 3, grid: m.n, cell: r6(m.h), iterations: found.iterations, residual: Math.max(0, ...found.residuals.filter((v) => Number.isFinite(v))), converged: found.converged, ms: { mesh: Math.round(t1 - t0), setup: Math.round(t2 - t1), solve: Math.round(t3 - t2), results: Math.round(t4 - t3), total: Math.round(t4 - t0) }, memoryMB: memoryOf(m, H.levels[0].nn, 6 * block + 2) },
    modes, free: held.free, quality: quality(m), materials: materialsOf(m), warnings: m.warnings,
  };
}
