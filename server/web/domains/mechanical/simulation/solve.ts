// solve.ts — the linear algebra of the structural solver, on a regular grid of identical brick elements.
//
// Nothing is assembled: K u is worked out element by element from a reference stiffness per cell size
// (element.ts) and a scale per cell (Young's modulus × how much of the cell is material).  The system is solved
// by conjugate gradients preconditioned with a geometric multigrid V-cycle: cells are merged in pairs level by
// level, first only between the planes that sit on the model's faces (so a wall stays a whole number of cells
// thick on every level), each level is smoothed by Chebyshev iteration on its 3 × 3 node blocks (and on clusters
// of nodes across thin walls), and the coarsest is factorised.  Natural frequencies come from LOBPCG with the
// same V-cycle and a lumped mass.  Only nodes that carry material are numbered: a thin-walled part costs what
// its material costs, not what its box does.
//
// Constraints are projections, not penalties: a constrained node carries up to three orthonormal directions it
// may not move in (three: fixed; one: sliding on a face, or held along one axis), and every vector the solver
// touches is kept free of them.  So a face that slides on an inclined plane is exact and costs no conditioning.
//
// Another solver lives in pcb/sim/ir-drop.ts (`pcg`: Gauss-Seidel CG on an assembled scalar CSR matrix).  It is
// not used here: this operator has three unknowns per node, is never assembled, and needs multigrid to finish in
// seconds at 200 000 unknowns.  Pure: typed arrays in, typed arrays out.
import { ElementTable, invert } from "./element";

export interface Constraints {
  /** node → up to three orthonormal directions (3 numbers each) it may not move in */
  dirs: Map<number, number[]>;
}

export interface GridSpec {
  /** the grid's planes along x, y and z */
  axes: [Float64Array, Float64Array, Float64Array];
  /** which planes sit on a face of the model: cells are merged between them first, never across */
  snap: [Uint8Array, Uint8Array, Uint8Array];
  /** per cell: Young's modulus (MPa) × fill; 0 where there is no material */
  scale: Float64Array;
  /** per cell: its mass (tonnes), or null when no mass is needed */
  mass: Float64Array | null;
  /** per cell: which Poisson's ratio (an index into `nus`); null: all the first */
  kind: Uint8Array | null;
  nus: number[];
}

/** How the nodes of one axis map onto the next level's: node i is w0 of coarse node c0 and the rest of c0 + 1. */
interface AxisMap { cell: Int32Array; c0: Int32Array; w0: Float64Array; at: Float64Array; snap: Uint8Array }
export interface Level {
  n: [number, number, number];
  /** how many nodes carry material (the vectors of this level hold three numbers for each), and each grid node's number among them (−1: none) */
  nn: number; id: Int32Array;
  axes: [Float64Array, Float64Array, Float64Array]; snap: [Uint8Array, Uint8Array, Uint8Array];
  /** to the next level, along each axis; the coarsest has none */
  to: [AxisMap, AxisMap, AxisMap] | null;
  cellScale: Float64Array; cellMass: Float64Array | null;
  table: ElementTable;
  /** per active element: its 8 nodes, its scale, and where its stiffness starts in `kes` */
  en: Int32Array; scale: Float64Array; elemKe: Int32Array; kes: Float64Array;
  dinv: Float64Array;
  /** clusters of nodes smoothed together (those joined across a thin direction): node lists, and each one's inverse */
  blocks: { nodes: Int32Array; start: Int32Array; inv: Float64Array; at: Int32Array } | null;
  mass: Float64Array | null; sigma: number;
  cn: Int32Array; cc: Uint8Array; cd: Float64Array;
  lmax: number;
  r: Float64Array; x: Float64Array; b: Float64Array; d: Float64Array; t: Float64Array;
  chol: { idx: Int32Array; l: Float64Array; n: number } | null;
}

export interface Hierarchy { levels: Level[]; degree: number; matvecs: number }

// ------------------------------------------------------------------------------------------------ the operator

/** y = K x (+ σ M x): no constraints applied. */
export function applyK(L: Level, x: Float64Array, y: Float64Array): void {
  y.fill(0);
  const ue = new Float64Array(24), en = L.en, sc = L.scale, ke = L.kes, ek = L.elemKe;
  for (let e = 0, count = sc.length; e < count; e++) {
    const s = sc[e], kb = ek[e], e8 = e * 8;
    for (let l = 0; l < 8; l++) { const o = en[e8 + l] * 3, q = l * 3; ue[q] = x[o]; ue[q + 1] = x[o + 1]; ue[q + 2] = x[o + 2]; }
    for (let l = 0; l < 8; l++) {
      const base = en[e8 + l] * 3;
      for (let c = 0; c < 3; c++) {
        const row = kb + (l * 3 + c) * 24;
        let a = 0;
        for (let k = 0; k < 24; k++) a += ke[row + k] * ue[k];
        y[base + c] += a * s;
      }
    }
  }
  if (L.mass && L.sigma) { const m = L.mass, sg = L.sigma; for (let i = 0, n = L.nn; i < n; i++) { const w = m[i] * sg, j = i * 3; y[j] += w * x[j]; y[j + 1] += w * x[j + 1]; y[j + 2] += w * x[j + 2]; } }
}

/** A vector over the grid's nodes (3 per node, zero where there is no material) as this level's own, and back. */
export function fromGrid(L: Level, grid: Float64Array): Float64Array {
  const out = new Float64Array(L.nn * 3), id = L.id;
  for (let g = 0; g < id.length; g++) { const i = id[g]; if (i < 0) continue; out[i * 3] = grid[g * 3]; out[i * 3 + 1] = grid[g * 3 + 1]; out[i * 3 + 2] = grid[g * 3 + 2]; }
  return out;
}
export function toGrid(L: Level, own: Float64Array): Float64Array {
  const out = new Float64Array(L.id.length * 3), id = L.id;
  for (let g = 0; g < id.length; g++) { const i = id[g]; if (i < 0) continue; out[g * 3] = own[i * 3]; out[g * 3 + 1] = own[i * 3 + 1]; out[g * 3 + 2] = own[i * 3 + 2]; }
  return out;
}

/** Take out of v what the constraints do not allow. */
export function project(L: Level, v: Float64Array): void {
  const cn = L.cn, cc = L.cc, cd = L.cd;
  for (let i = 0; i < cn.length; i++) {
    const j = cn[i] * 3, c = cc[i];
    if (c >= 3) { v[j] = 0; v[j + 1] = 0; v[j + 2] = 0; continue; }
    for (let k = 0; k < c; k++) {
      const o = i * 9 + k * 3, dx = cd[o], dy = cd[o + 1], dz = cd[o + 2];
      const s = v[j] * dx + v[j + 1] * dy + v[j + 2] * dz;
      v[j] -= s * dx; v[j + 1] -= s * dy; v[j + 2] -= s * dz;
    }
  }
}

/** y = P K P x for an x that already satisfies the constraints. */
function applyA(H: Hierarchy, L: Level, x: Float64Array, y: Float64Array): void {
  applyK(L, x, y); project(L, y);
  if (L === H.levels[0]) H.matvecs++;
}

const MAX_BLOCK = 12;
const BLOCK_TMP = new Float64Array(MAX_BLOCK * 3);

/** z = P B⁻¹ r, B the 3 × 3 node blocks and the clusters. */
function precondition(L: Level, r: Float64Array, z: Float64Array): void {
  const d = L.dinv;
  for (let i = 0, n = L.nn; i < n; i++) {
    const j = i * 3, o = i * 9, a = r[j], b = r[j + 1], c = r[j + 2];
    z[j] = d[o] * a + d[o + 1] * b + d[o + 2] * c;
    z[j + 1] = d[o + 3] * a + d[o + 4] * b + d[o + 5] * c;
    z[j + 2] = d[o + 6] * a + d[o + 7] * b + d[o + 8] * c;
  }
  if (L.blocks) {
    const { nodes, start, inv, at } = L.blocks, tmp = BLOCK_TMP;
    for (let b = 0; b + 1 < start.length; b++) {
      const s = start[b], m = (start[b + 1] - s) * 3, base = at[b];
      for (let i = 0; i < m; i++) tmp[i] = r[nodes[s + ((i / 3) | 0)] * 3 + (i % 3)];
      for (let i = 0; i < m; i++) {
        let a = 0; const row = base + i * m;
        for (let k = 0; k < m; k++) a += inv[row + k] * tmp[k];
        z[nodes[s + ((i / 3) | 0)] * 3 + (i % 3)] = a;
      }
    }
  }
  project(L, z);
}

/**
 * Where the cells of a level are flat (a thin wall, which is coarsened along the wall and not across it), a
 * node is tied to its neighbour across the wall far more stiffly than to those along it, and smoothing node by
 * node does nothing for the wall's bending.  Such nodes are smoothed together: a cluster is a run of nodes
 * joined by edges that are short beside the cells around them.
 */
function clusters(L: { n: [number, number, number]; axes: Float64Array[]; id: Int32Array; nn: number; en: Int32Array; scale: Float64Array; elemKe: Int32Array; kes: Float64Array }, diag: Float64Array, mass: Float64Array | null, sigma: number): Level["blocks"] {
  const n = L.n, id = L.id, nn = L.nn, sx = n[0] + 1, sxy = sx * (n[1] + 1), step = [1, sx, sxy];
  const size = (a: number, i: number): number => (i < 0 || i >= n[a] ? 0 : L.axes[a][i + 1] - L.axes[a][i]);
  // per axis and plane index: the largest cell size beside it; an edge is short when it is under 0.6 of the cells' other sizes
  const beside = [0, 1, 2].map((a) => Float64Array.from({ length: n[a] + 1 }, (_, i) => Math.max(size(a, i - 1), size(a, i))));
  let any = false;
  for (let a = 0; a < 3 && !any; a++) { let lo = Infinity; for (let i = 0; i < n[a]; i++) lo = Math.min(lo, size(a, i)); for (let b = 0; b < 3; b++) if (b !== a && lo <= 0.6 * Math.max(...beside[b])) any = true; }
  if (!any) return null;
  const parent = new Int32Array(nn).fill(-1), count = new Int32Array(nn).fill(1);
  const find = (i: number): number => { while (parent[i] >= 0) { const p = parent[i]; if (parent[p] >= 0) parent[i] = parent[p]; i = p; } return i; };
  const idx = [0, 0, 0];
  for (let k = 0, g = 0; k <= n[2]; k++) for (let j = 0; j <= n[1]; j++) for (let i = 0; i <= n[0]; i++, g++) {
    const node = id[g]; if (node < 0) continue;
    idx[0] = i; idx[1] = j; idx[2] = k;
    for (let a = 0; a < 3; a++) {
      if (idx[a] >= n[a]) continue;
      const other = id[g + step[a]]; if (other < 0) continue;
      const b = (a + 1) % 3, c = (a + 2) % 3;
      if (size(a, idx[a]) > 0.6 * Math.max(beside[b][idx[b]], beside[c][idx[c]])) continue;
      const p = find(node), q = find(other);
      if (p === q || count[p] + count[q] > MAX_BLOCK) continue;
      parent[q] = p; count[p] += count[q];
    }
  }
  const block = new Int32Array(nn).fill(-1), lists: number[][] = [];
  for (let node = 0; node < nn; node++) {
    const root = find(node);
    if (count[root] < 2) continue;
    if (block[root] < 0) { block[root] = lists.length; lists.push([]); }
    block[node] = block[root]; lists[block[root]].push(node);
  }
  if (!lists.length) return null;
  const start = new Int32Array(lists.length + 1), at = new Int32Array(lists.length + 1), where = new Int32Array(nn).fill(-1);
  lists.forEach((l, b) => { start[b + 1] = start[b] + l.length; at[b + 1] = at[b] + 9 * l.length * l.length; l.forEach((node, i) => { where[node] = i; }); });
  const nodes = new Int32Array(start[lists.length]), inv = new Float64Array(at[lists.length]);
  lists.forEach((l, b) => nodes.set(l, start[b]));
  for (let e = 0; e < L.scale.length; e++) {
    const s = L.scale[e], kb = L.elemKe[e];
    for (let l = 0; l < 8; l++) {
      const p = L.en[e * 8 + l], b = block[p]; if (b < 0) continue;
      const m = (start[b + 1] - start[b]) * 3, base = at[b];
      for (let q = 0; q < 8; q++) {
        const t = L.en[e * 8 + q]; if (block[t] !== b) continue;
        for (let a = 0; a < 3; a++) for (let c = 0; c < 3; c++) inv[base + (where[p] * 3 + a) * m + where[t] * 3 + c] += s * L.kes[kb + (l * 3 + a) * 24 + q * 3 + c];
      }
    }
  }
  for (let b = 0; b < lists.length; b++) {
    const m = lists[b].length * 3, sub = inv.subarray(at[b], at[b] + m * m);
    let mean = 0;
    for (let i = 0; i < m; i++) { if (mass && sigma) sub[i * m + i] += sigma * mass[lists[b][(i / 3) | 0]]; mean += sub[i * m + i]; }
    for (let i = 0; i < m; i++) sub[i * m + i] += (mean / m) * 1e-10;
    sub.set(invert(Float64Array.from(sub), m));
    for (const node of lists[b]) diag.fill(0, node * 9, node * 9 + 9);
  }
  return { nodes, start, inv, at };
}

// ------------------------------------------------------------------------------------------------ the levels

function addDirection(list: number[], d: ArrayLike<number>, at = 0): void {
  if (list.length >= 9) return;
  let x = d[at], y = d[at + 1], z = d[at + 2];
  for (let k = 0; k < list.length; k += 3) { const s = x * list[k] + y * list[k + 1] + z * list[k + 2]; x -= s * list[k]; y -= s * list[k + 1]; z -= s * list[k + 2]; }
  const l = Math.hypot(x, y, z);
  if (l < 0.2) return;   // within about 12° of what is already held
  list.push(x / l, y / l, z / l);
}

/** Add a held direction to a node (null: all three). */
export function constrain(c: Constraints, node: number, dir: ArrayLike<number> | null): void {
  let list = c.dirs.get(node);
  if (!list) { list = []; c.dirs.set(node, list); }
  if (!dir) { list.length = 0; list.push(1, 0, 0, 0, 1, 0, 0, 0, 1); return; }
  const l = Math.hypot(dir[0], dir[1], dir[2]);
  if (l > 1e-12) addDirection(list, [dir[0] / l, dir[1] / l, dir[2] / l]);
}

function makeLevel(axes: [Float64Array, Float64Array, Float64Array], snap: [Uint8Array, Uint8Array, Uint8Array], cellScale: Float64Array, cellMass: Float64Array | null, kind: Uint8Array | null, nus: number[], cons: Constraints, sigma: number): Level {
  const n: [number, number, number] = [axes[0].length - 1, axes[1].length - 1, axes[2].length - 1];
  const [nx, ny, nz] = n, sx = nx + 1, sxy = sx * (ny + 1), gn = sxy * (nz + 1);
  const off = new Int32Array(8);
  for (let l = 0; l < 8; l++) off[l] = (l & 1) + ((l >> 1) & 1) * sx + ((l >> 2) & 1) * sxy;
  const cells = nx * ny * nz;
  let total = 0;
  const id = new Int32Array(gn).fill(-1);
  for (let k = 0, c = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, c++) {
    if (!(cellScale[c] > 0)) continue;
    total++;
    const n0 = i + j * sx + k * sxy;
    for (let l = 0; l < 8; l++) id[n0 + off[l]] = 0;
  }
  let nn = 0;
  for (let g = 0; g < gn; g++) if (id[g] === 0) id[g] = nn++;
  const table = new ElementTable(axes, nus);
  const en = new Int32Array(total * 8), scale = new Float64Array(total), elemKe = new Int32Array(total);
  const mass = cellMass ? new Float64Array(nn) : null;
  for (let k = 0, c = 0, e = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, c++) {
    const s = cellScale[c]; if (!(s > 0)) continue;
    const n0 = i + j * sx + k * sxy;
    scale[e] = s; elemKe[e] = table.slot(i, j, k, kind ? kind[c] : 0) * 576;
    const m = cellMass ? cellMass[c] / 8 : 0;
    for (let l = 0; l < 8; l++) { const node = id[n0 + off[l]]; en[e * 8 + l] = node; if (mass) mass[node] += m; }
    e++;
  }
  const kes = new Float64Array(table.elements.length * 576);
  table.elements.forEach((el, i) => kes.set(el.ke, i * 576));
  const diag = new Float64Array(nn * 9);
  for (let e = 0; e < total; e++) {
    const s = scale[e], kb = elemKe[e];
    for (let l = 0; l < 8; l++) {
      const o = en[e * 8 + l] * 9, r = l * 3;
      for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) diag[o + a * 3 + b] += s * kes[kb + (r + a) * 24 + r + b];
    }
  }
  // the node blocks, inverted
  for (let i = 0; i < nn; i++) {
    const o = i * 9;
    if (mass && sigma) { const w = mass[i] * sigma; diag[o] += w; diag[o + 4] += w; diag[o + 8] += w; }
    const a = diag[o], b = diag[o + 1], c = diag[o + 2], d = diag[o + 4], e = diag[o + 5], f = diag[o + 8];
    const A = d * f - e * e, B = c * e - b * f, C = b * e - c * d, det = a * A + b * B + c * C;
    if (!(det > 0)) { diag.fill(0, o, o + 9); diag[o] = 1 / a; diag[o + 4] = 1 / d; diag[o + 8] = 1 / f; continue; }
    const q = 1 / det;
    diag[o] = A * q; diag[o + 1] = B * q; diag[o + 2] = C * q;
    diag[o + 3] = B * q; diag[o + 4] = (a * f - c * c) * q; diag[o + 5] = (b * c - a * e) * q;
    diag[o + 6] = C * q; diag[o + 7] = (b * c - a * e) * q; diag[o + 8] = (a * d - b * b) * q;
  }
  const blocks = clusters({ n, axes, id, nn, en, scale, elemKe, kes }, diag, mass, sigma);
  const held = Array.from(cons.dirs.entries()).filter(([node, list]) => id[node] >= 0 && list.length);
  const cn = new Int32Array(held.length), cc = new Uint8Array(held.length), cd = new Float64Array(held.length * 9);
  held.forEach(([node, list], i) => { cn[i] = id[node]; cc[i] = list.length / 3; cd.set(list, i * 9); });
  const v = () => new Float64Array(nn * 3);
  return { n, nn, id, axes, snap, to: null, cellScale, cellMass, table, en, scale, elemKe, kes, dinv: diag, blocks, mass, sigma, cn, cc, cd, lmax: 1, r: v(), x: v(), b: v(), d: v(), t: v(), chol: null };
}

/** Merge the cells of one axis in pairs, never across a snapped plane. */
function mergeAxis(at: Float64Array, snap: Uint8Array): AxisMap | null {
  const n = at.length - 1, cell = new Int32Array(n), c0 = new Int32Array(n + 1), w0 = new Float64Array(n + 1).fill(1), to: number[] = [at[0]], keep: number[] = [snap[0]];
  let merged = false;
  for (let i = 0; i < n;) {
    const c = to.length - 1;
    c0[i] = c;
    if (i + 1 < n && !snap[i + 1]) {
      cell[i] = c; cell[i + 1] = c; merged = true;
      c0[i + 1] = c; w0[i + 1] = (at[i + 2] - at[i + 1]) / (at[i + 2] - at[i]);
      to.push(at[i + 2]); keep.push(snap[i + 2]); i += 2;
    } else { cell[i] = c; to.push(at[i + 1]); keep.push(snap[i + 1]); i += 1; }
  }
  c0[n] = to.length - 1;
  return merged ? { cell, c0, w0, at: Float64Array.from(to), snap: Uint8Array.from(keep) } : null;
}

const sameAxis = (at: Float64Array, snap: Uint8Array): AxisMap => ({ cell: Int32Array.from({ length: at.length - 1 }, (_, i) => i), c0: Int32Array.from({ length: at.length }, (_, i) => i), w0: new Float64Array(at.length).fill(1), at, snap });

function coarsen(L: Level, cons: Constraints, nus: number[]): { level: Level; cons: Constraints } | null {
  const [nx, ny, nz] = L.n;
  let maps = [0, 1, 2].map((a) => mergeAxis(L.axes[a], L.snap[a]));
  if (maps.every((m) => !m)) {
    // every room between two faces is one cell: let go of the faces in the middle and go on
    maps = [0, 1, 2].map((a) => { const s = new Uint8Array(L.snap[a].length); s[0] = 1; s[s.length - 1] = 1; return mergeAxis(L.axes[a], s); });
    if (maps.every((m) => !m)) return null;
  }
  const to = maps.map((m, a) => m || sameAxis(L.axes[a], L.snap[a])) as [AxisMap, AxisMap, AxisMap];
  const cx = to[0].at.length - 1, cy = to[1].at.length - 1, cz = to[2].at.length - 1;
  const cs = new Float64Array(cx * cy * cz), cm = L.cellMass ? new Float64Array(cx * cy * cz) : null, vol = new Float64Array(cx * cy * cz);
  const X = L.axes[0], Y = L.axes[1], Z = L.axes[2];
  for (let k = 0, c = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++, c++) {
    const t = to[0].cell[i] + cx * (to[1].cell[j] + cy * to[2].cell[k]), v = (X[i + 1] - X[i]) * (Y[j + 1] - Y[j]) * (Z[k + 1] - Z[k]);
    cs[t] += L.cellScale[c] * v; vol[t] += v;
    if (cm) cm[t] += L.cellMass![c];
  }
  for (let t = 0; t < cs.length; t++) if (vol[t] > 0) cs[t] /= vol[t];
  // a coarse node holds whatever any fine node around it holds: a constraint never disappears on the way down
  const sx = nx + 1, sxy = sx * (ny + 1), csx = cx + 1, csxy = csx * (cy + 1);
  const cc: Constraints = { dirs: new Map() };
  const near = (m: AxisMap, i: number): number[] => (m.w0[i] === 1 ? [m.c0[i]] : [m.c0[i], m.c0[i] + 1]);
  for (const [node, list] of cons.dirs) {
    if (L.id[node] < 0 || !list.length) continue;
    const i = node % sx, j = Math.floor(node / sx) % (ny + 1), k = Math.floor(node / sxy);
    for (const a of near(to[0], i)) for (const b of near(to[1], j)) for (const c of near(to[2], k)) {
      const t = a + b * csx + c * csxy;
      let dirs = cc.dirs.get(t); if (!dirs) { dirs = []; cc.dirs.set(t, dirs); }
      for (let q = 0; q < list.length; q += 3) addDirection(dirs, list, q);
    }
  }
  L.to = to;
  return { level: makeLevel([to[0].at, to[1].at, to[2].at], [to[0].snap, to[1].snap, to[2].snap], cs, cm, null, [nus[0]], cc, L.sigma), cons: cc };
}

/** Restrict a fine vector to the next level (the transpose of `prolongAdd`). */
function restrict(F: Level, C: Level, fine: Float64Array, coarse: Float64Array): void { transfer(F, C, fine, coarse, true); }
/** Add a coarse vector, interpolated, to a fine one. */
function prolongAdd(F: Level, C: Level, coarse: Float64Array, fine: Float64Array): void { transfer(F, C, fine, coarse, false); }

function transfer(F: Level, C: Level, fine: Float64Array, coarse: Float64Array, down: boolean): void {
  const [nx, ny, nz] = F.n, [mx, my, mz] = F.to!, sx = nx + 1, csx = C.n[0] + 1, csxy = csx * (C.n[1] + 1);
  if (down) coarse.fill(0);
  const id = F.id, cid = C.id;
  for (let k = 0, g = 0; k <= nz; k++) {
    const wk = mz.w0[k], nk = wk === 1 ? 1 : 2, bk = mz.c0[k] * csxy;
    for (let j = 0; j <= ny; j++) {
      const wj = my.w0[j], nj = wj === 1 ? 1 : 2, bj = my.c0[j] * csx;
      for (let i = 0; i < sx; i++, g++) {
        const node = id[g]; if (node < 0) continue;
        const wi = mx.w0[i], ni = wi === 1 ? 1 : 2, bi = mx.c0[i], o = node * 3;
        for (let c = 0; c < nk; c++) for (let b = 0; b < nj; b++) for (let a = 0; a < ni; a++) {
          const t = cid[bi + a + bj + b * csx + bk + c * csxy];
          if (t < 0) continue;
          const w = (a ? 1 - wi : wi) * (b ? 1 - wj : wj) * (c ? 1 - wk : wk), p = t * 3;
          if (down) { coarse[p] += w * fine[o]; coarse[p + 1] += w * fine[o + 1]; coarse[p + 2] += w * fine[o + 2]; }
          else { fine[o] += w * coarse[p]; fine[o + 1] += w * coarse[p + 1]; fine[o + 2] += w * coarse[p + 2]; }
        }
      }
    }
  }
}

function factorise(H: Hierarchy, L: Level): void {
  const idx = Array.from({ length: L.nn * 3 }, (_, i) => i);
  const n = idx.length, a = new Float64Array(n * n), x = L.x, y = L.t;
  let mean = 0;
  for (let c = 0; c < n; c++) {
    x.fill(0); x[idx[c]] = 1; project(L, x);
    applyA(H, L, x, y);
    for (let r = 0; r < n; r++) a[r * n + c] = y[idx[r]];
  }
  // P K P is singular along the held directions: put them back (I − P), and a whisker on the diagonal
  for (let c = 0; c < n; c++) mean += a[c * n + c];
  mean = mean / Math.max(1, n) || 1;
  const pos = new Map<number, number>(); idx.forEach((d, i) => pos.set(d, i));
  for (let i = 0; i < L.cn.length; i++) {
    const base = pos.get(L.cn[i] * 3); if (base === undefined) continue;
    for (let k = 0; k < L.cc[i]; k++) {
      const o = i * 9 + k * 3;
      for (let p = 0; p < 3; p++) for (let q = 0; q < 3; q++) a[(base + p) * n + base + q] += mean * L.cd[o + p] * L.cd[o + q];
    }
  }
  for (let c = 0; c < n; c++) a[c * n + c] += mean * 1e-9;
  // Cholesky, lower, in place
  for (let j = 0; j < n; j++) {
    let d = a[j * n + j];
    for (let k = 0; k < j; k++) d -= a[j * n + k] * a[j * n + k];
    d = d > mean * 1e-12 ? Math.sqrt(d) : Math.sqrt(mean);
    a[j * n + j] = d;
    for (let i = j + 1; i < n; i++) {
      let s = a[i * n + j];
      for (let k = 0; k < j; k++) s -= a[i * n + k] * a[j * n + k];
      a[i * n + j] = s / d;
    }
  }
  L.chol = { idx: Int32Array.from(idx), l: a, n };
}

function solveCoarsest(L: Level, b: Float64Array, x: Float64Array): void {
  const { idx, l, n } = L.chol!, y = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = b[idx[i]]; for (let k = 0; k < i; k++) s -= l[i * n + k] * y[k]; y[i] = s / l[i * n + i]; }
  for (let i = n - 1; i >= 0; i--) { let s = y[i]; for (let k = i + 1; k < n; k++) s -= l[k * n + i] * y[k]; y[i] = s / l[i * n + i]; }
  x.fill(0);
  for (let i = 0; i < n; i++) x[idx[i]] = y[i];
  project(L, x);
}

/** The largest eigenvalue of D⁻¹ A, by a few steps of the power method. */
function largest(H: Hierarchy, L: Level): number {
  const v = L.x, w = L.t, z = L.d;
  let seed = 12345;
  for (let i = 0; i < L.nn; i++) for (let c = 0; c < 3; c++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; v[i * 3 + c] = seed / 0x7fffffff - 0.5; }
  project(L, v);
  let lam = 1;
  for (let it = 0; it < 12; it++) {
    let nv = 0; for (let i = 0; i < v.length; i++) nv += v[i] * v[i];
    nv = Math.sqrt(nv) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= nv;
    applyA(H, L, v, w); precondition(L, w, z);
    let nz = 0; for (let i = 0; i < z.length; i++) nz += z[i] * z[i];
    lam = Math.sqrt(nz);
    v.set(z);
  }
  return lam * 1.1;
}

/** Build the levels for a grid and its constraints.  `sigma`: the operator is K + σ M (a shift, for free bodies in modal analysis). */
export function hierarchy(g: GridSpec, cons: Constraints, o: { sigma?: number; degree?: number; coarsest?: number } = {}): Hierarchy {
  const H: Hierarchy = { levels: [], degree: o.degree ?? 2, matvecs: 0 };
  let L = makeLevel(g.axes, g.snap, g.scale, g.mass, g.kind, g.nus, cons, o.sigma ?? 0), c = cons;
  H.levels.push(L);
  const small = o.coarsest ?? 240, count = (l: Level): number => l.nn;
  for (let depth = 0; depth < 16; depth++) {
    if (count(L) <= small) break;
    const next = coarsen(L, c, g.nus);
    if (!next) break;
    L = next.level; c = next.cons; H.levels.push(L);
  }
  for (let i = 0; i < H.levels.length - 1; i++) H.levels[i].lmax = largest(H, H.levels[i]);
  const last = H.levels[H.levels.length - 1];
  if (count(last) * 3 <= 1500) factorise(H, last); else last.lmax = largest(H, last);
  H.matvecs = 0;
  return H;
}

/** `degree` steps of Chebyshev iteration on A x = b; `zero`: x starts as 0. */
function smooth(H: Hierarchy, L: Level, b: Float64Array, x: Float64Array, zero: boolean, degree: number): void {
  // the more steps, the further down the spectrum they reach
  const r = L.r, d = L.d, t = L.t, hi = L.lmax, lo = hi / (1.5 * degree * degree);
  const theta = (hi + lo) / 2, delta = (hi - lo) / 2, sigma = theta / delta;
  let rho = 1 / sigma;
  const n = r.length;
  if (zero) { r.set(b); x.fill(0); } else { applyA(H, L, x, t); for (let i = 0; i < n; i++) r[i] = b[i] - t[i]; }
  precondition(L, r, d);
  for (let i = 0; i < n; i++) d[i] /= theta;
  for (let k = 1; ; k++) {
    for (let i = 0; i < n; i++) x[i] += d[i];
    if (k >= degree) break;
    applyA(H, L, d, t);
    for (let i = 0; i < n; i++) r[i] -= t[i];
    const next = 1 / (2 * sigma - rho);
    precondition(L, r, t);
    const a = next * rho, c = (2 * next) / delta;
    for (let i = 0; i < n; i++) d[i] = a * d[i] + c * t[i];
    rho = next;
  }
}

function cycle(H: Hierarchy, at: number, b: Float64Array, x: Float64Array): void {
  const L = H.levels[at];
  if (at === H.levels.length - 1) {
    if (L.chol) solveCoarsest(L, b, x); else { smooth(H, L, b, x, true, 8); smooth(H, L, b, x, false, 8); }
    return;
  }
  const C = H.levels[at + 1];
  // More smoothing the coarser the level.  A coarse level is cheap, and it is where a thin wall's cells are flat
  // and its bending is hardest to smooth: with a fixed two steps a tray of 2 mm walls took 100 iterations, this way 19.
  const deg = Math.min(32, Math.round(H.degree * Math.pow(2.5, at)));
  smooth(H, L, b, x, true, deg);
  applyA(H, L, x, L.t);
  const r = L.r;
  for (let i = 0; i < r.length; i++) r[i] = b[i] - L.t[i];
  restrict(L, C, r, C.b); project(C, C.b);
  cycle(H, at + 1, C.b, C.x);
  r.fill(0); prolongAdd(L, C, C.x, r); project(L, r);
  for (let i = 0; i < r.length; i++) x[i] += r[i];
  smooth(H, L, b, x, false, deg);
}

/** z ≈ A⁻¹ r: one V-cycle.  Symmetric and positive, so it preconditions conjugate gradients. */
export function vcycle(H: Hierarchy, r: Float64Array, z: Float64Array): void { cycle(H, 0, r, z); }

export interface SolveInfo { iterations: number; residual: number; converged: boolean; matvecs: number }

/** Solve P K P x = P b by preconditioned conjugate gradients; x is overwritten. */
export function solve(H: Hierarchy, b: Float64Array, x: Float64Array, o: { tolerance?: number; maxIterations?: number; multigrid?: boolean } = {}): SolveInfo {
  const L = H.levels[0], n = b.length, tol = o.tolerance ?? 1e-6, maxIt = o.maxIterations ?? 400;
  const r = new Float64Array(b), z = new Float64Array(n), p = new Float64Array(n), q = new Float64Array(n);
  project(L, r);
  x.fill(0);
  let bn = 0; for (let i = 0; i < n; i++) bn += r[i] * r[i];
  bn = Math.sqrt(bn);
  H.matvecs = 0;
  if (!(bn > 0)) return { iterations: 0, residual: 0, converged: true, matvecs: 0 };
  const prec = (rr: Float64Array, zz: Float64Array) => { if (o.multigrid === false) precondition(L, rr, zz); else vcycle(H, rr, zz); };
  prec(r, z); p.set(z);
  let rz = 0; for (let i = 0; i < n; i++) rz += r[i] * z[i];
  let it = 0, rn = bn;
  for (; it < maxIt;) {
    applyA(H, L, p, q);
    let pq = 0; for (let i = 0; i < n; i++) pq += p[i] * q[i];
    if (!(pq > 0)) break;
    const a = rz / pq; rn = 0;
    for (let i = 0; i < n; i++) { x[i] += a * p[i]; r[i] -= a * q[i]; rn += r[i] * r[i]; }
    rn = Math.sqrt(rn); it++;
    if (rn <= tol * bn) break;
    prec(r, z);
    let rz2 = 0; for (let i = 0; i < n; i++) rz2 += r[i] * z[i];
    const be = rz2 / rz; rz = rz2;
    for (let i = 0; i < n; i++) p[i] = z[i] + be * p[i];
  }
  return { iterations: it, residual: rn / bn, converged: rn <= tol * bn, matvecs: H.matvecs };
}

// ------------------------------------------------------------------------------------------------ small dense

/** Eigenvalues (ascending) and eigenvectors (columns) of a symmetric n × n matrix, by Jacobi rotations. */
export function symmetricEigen(a: Float64Array, n: number): { values: Float64Array; vectors: Float64Array } {
  const m = Float64Array.from(a), v = new Float64Array(n * n);
  for (let i = 0; i < n; i++) v[i * n + i] = 1;
  for (let sweep = 0; sweep < 60; sweep++) {
    let offd = 0, diag = 0;
    for (let i = 0; i < n; i++) { diag += m[i * n + i] * m[i * n + i]; for (let j = i + 1; j < n; j++) offd += m[i * n + j] * m[i * n + j]; }
    if (offd <= 1e-26 * (diag + offd) || offd === 0) break;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
      const apq = m[p * n + q]; if (Math.abs(apq) < 1e-300) continue;
      const th = (m[q * n + q] - m[p * n + p]) / (2 * apq), t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < n; k++) { const x = m[k * n + p], y = m[k * n + q]; m[k * n + p] = c * x - s * y; m[k * n + q] = s * x + c * y; }
      for (let k = 0; k < n; k++) { const x = m[p * n + k], y = m[q * n + k]; m[p * n + k] = c * x - s * y; m[q * n + k] = s * x + c * y; }
      for (let k = 0; k < n; k++) { const x = v[k * n + p], y = v[k * n + q]; v[k * n + p] = c * x - s * y; v[k * n + q] = s * x + c * y; }
    }
  }
  const order = Array.from({ length: n }, (_, i) => i).sort((i, j) => m[i * n + i] - m[j * n + j]);
  const values = new Float64Array(n), vectors = new Float64Array(n * n);
  order.forEach((from, to) => { values[to] = m[from * n + from]; for (let k = 0; k < n; k++) vectors[k * n + to] = v[k * n + from]; });
  return { values, vectors };
}

// ------------------------------------------------------------------------------------------------ modes

export interface Modes { values: number[]; vectors: Float64Array[]; iterations: number; converged: boolean; residuals: number[] }

/**
 * The lowest `count` solutions of K x = λ M x (M the lumped mass of the finest level) under the constraints, by
 * LOBPCG with the V-cycle as preconditioner.  λ is (2π f)².
 */
export function modes(H: Hierarchy, count: number, o: { tolerance?: number; maxIterations?: number } = {}): Modes {
  const L = H.levels[0], n = L.nn * 3, mass = L.mass!, tol = o.tolerance ?? 1e-3, maxIt = o.maxIterations ?? 60;
  const sigma = L.sigma;
  const free = (() => { let f = L.nn * 3; for (let i = 0; i < L.cn.length; i++) f -= L.cc[i]; return f; })();
  const m = Math.max(1, Math.min(count + Math.max(2, Math.ceil(count / 2)), free));
  count = Math.min(count, m);
  const dotM = (a: Float64Array, b: Float64Array): number => { let s = 0; for (let i = 0, j = 0; i < L.nn; i++, j += 3) s += mass[i] * (a[j] * b[j] + a[j + 1] * b[j + 1] + a[j + 2] * b[j + 2]); return s; };
  // K alone (the operator of the levels may carry the shift σ M)
  const applyKonly = (x: Float64Array, y: Float64Array) => {
    applyA(H, L, x, y);
    if (sigma) { for (let i = 0, j = 0; i < L.nn; i++, j += 3) { const w = sigma * mass[i]; y[j] -= w * x[j]; y[j + 1] -= w * x[j + 1]; y[j + 2] -= w * x[j + 2]; } project(L, y); }
  };
  type Pair = { v: Float64Array; kv: Float64Array };
  const fresh = (): Pair => ({ v: new Float64Array(n), kv: new Float64Array(n) });
  /** M-orthonormalise the pairs in order (twice, modified Gram-Schmidt); a vector that vanishes is dropped. */
  const orthonormalise = (list: Pair[]): Pair[] => {
    const out: Pair[] = [];
    for (const p of list) {
      const before = Math.sqrt(dotM(p.v, p.v));
      if (!(before > 0)) continue;
      for (let pass = 0; pass < 2; pass++) for (const q of out) {
        const s = dotM(q.v, p.v);
        for (let i = 0; i < n; i++) { p.v[i] -= s * q.v[i]; p.kv[i] -= s * q.kv[i]; }
      }
      const after = Math.sqrt(dotM(p.v, p.v));
      if (!(after > 1e-7 * before)) continue;
      for (let i = 0; i < n; i++) { p.v[i] /= after; p.kv[i] /= after; }
      out.push(p);
    }
    return out;
  };
  let seed = 4321;
  let X: Pair[] = [];
  for (let k = 0; k < m; k++) {
    const p = fresh();
    for (let i = 0; i < L.nn; i++) for (let c = 0; c < 3; c++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; p.v[i * 3 + c] = seed / 0x7fffffff - 0.5; }
    project(L, p.v);
    // a smooth start: one V-cycle of the random vector
    const z = new Float64Array(n); vcycle(H, p.v, z); p.v.set(z);
    applyKonly(p.v, p.kv);
    X.push(p);
  }
  X = orthonormalise(X);
  let P: Pair[] = [];
  let lambda = new Float64Array(X.length);
  const rayleigh = (S: Pair[]): { values: Float64Array; vectors: Float64Array; k: number } => {
    const k = S.length, t = new Float64Array(k * k);
    for (let i = 0; i < k; i++) for (let j = i; j < k; j++) { let s = 0; const a = S[i].v, b = S[j].kv; for (let q = 0; q < n; q++) s += a[q] * b[q]; t[i * k + j] = s; t[j * k + i] = s; }
    return { ...symmetricEigen(t, k), k };
  };
  const combine = (S: Pair[], vec: Float64Array, k: number, col: number, from = 0): Pair => {
    const p = fresh();
    for (let j = from; j < k; j++) { const c = vec[j * k + col]; if (!c) continue; const a = S[j].v, b = S[j].kv; for (let i = 0; i < n; i++) { p.v[i] += c * a[i]; p.kv[i] += c * b[i]; } }
    return p;
  };
  { const e = rayleigh(X); X = X.map((_, c) => combine(X, e.vectors, e.k, c)); lambda = e.values.slice(0, X.length); }
  let it = 0, done = false;
  const res = new Array<number>(X.length).fill(Infinity);
  const r = new Float64Array(n);
  for (; it < maxIt; it++) {
    const W: Pair[] = [];
    let open = 0;
    for (let c = 0; c < X.length; c++) {
      const x = X[c], lam = lambda[c];
      let rn = 0, kn = 0, mn = 0;
      for (let i = 0, j = 0; i < L.nn; i++, j += 3) for (let q = 0; q < 3; q++) { const mx = mass[i] * x.v[j + q], v = x.kv[j + q] - lam * mx; r[j + q] = v; rn += v * v; kn += x.kv[j + q] * x.kv[j + q]; mn += mx * mx; }
      res[c] = Math.sqrt(rn) / Math.max(Math.sqrt(kn) + (Math.abs(lam) + sigma) * Math.sqrt(mn), 1e-300);
      if (res[c] <= tol) continue;
      if (c < count) open++;
      const w = fresh(); project(L, r); vcycle(H, r, w.v); W.push(w);
    }
    if (!open) { done = true; break; }
    // W against X first, so what is new in it is not lost in rounding; then its K
    for (const w of W) for (let pass = 0; pass < 2; pass++) for (const x of X) { const s = dotM(x.v, w.v); for (let i = 0; i < n; i++) w.v[i] -= s * x.v[i]; }
    for (const w of W) applyKonly(w.v, w.kv);
    const S = orthonormalise([...X, ...W, ...P]);
    const nx = X.length;
    const e = rayleigh(S);
    const keep = Math.min(nx, e.k);
    const nextX: Pair[] = [], nextP: Pair[] = [];
    for (let c = 0; c < keep; c++) { nextX.push(combine(S, e.vectors, e.k, c)); if (e.k > nx) nextP.push(combine(S, e.vectors, e.k, c, nx)); }
    X = nextX; P = nextP; lambda = e.values.slice(0, keep);
  }
  return { values: Array.from(lambda.slice(0, count)), vectors: X.slice(0, count).map((p) => p.v), iterations: it, converged: done, residuals: res.slice(0, count) };
}
