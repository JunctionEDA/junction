// element.ts — the one finite element of the structural solver: an 8-node brick of size hx × hy × hz with
// Wilson's incompatible bending modes (Taylor's form), condensed to a 24 × 24 stiffness.  Every cell of the grid
// is this brick, so one matrix serves the whole model; it is made for a Young's modulus of 1 and scaled per cell.
//
// A plain trilinear brick is far too stiff in bending when a wall is only a few elements thick (shear locking).
// The three extra modes (1 − ξ², 1 − η², 1 − ζ² for each displacement) let one element bend exactly, and since
// the element is a box they need no correction to pass the patch test.  They are internal to the element: they
// are condensed out of the stiffness here and recovered for the strains (`stressAt`).
//
// Nodes are numbered l = i + 2j + 4k (i, j, k ∈ {0, 1} along x, y, z); a node's degrees of freedom are 3l + c.
// Strains and stresses are [xx, yy, zz, xy, yz, zx] with engineering shear strains.  Pure.

export interface Element {
  /** 24 × 24, row-major, for E = 1 */
  ke: Float64Array;
  /** the stress at each of the 8 corners from the 24 displacements: 8 × (6 × 24), for E = 1 */
  corner: Float64Array;
  /** the stress at the centre: 6 × 24, for E = 1 */
  centre: Float64Array;
  nu: number;
  size: [number, number, number];
}

const G = 1 / Math.sqrt(3);

/** The 6 × 6 elasticity matrix of an isotropic material with E = 1. */
function elasticity(nu: number): Float64Array {
  const d = new Float64Array(36), lam = nu / ((1 + nu) * (1 - 2 * nu)), mu = 1 / (2 * (1 + nu));
  for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) d[i * 6 + j] = lam; d[i * 6 + i] = lam + 2 * mu; d[(i + 3) * 6 + i + 3] = mu; }
  return d;
}

/** The strain-displacement rows at a point (ξ, η, ζ) of the reference cube: B (6 × 24) and the incompatible G (6 × 9). */
function strainRows(x: number, y: number, z: number, hx: number, hy: number, hz: number, b: Float64Array, g: Float64Array): void {
  b.fill(0); g.fill(0);
  const jx = 2 / hx, jy = 2 / hy, jz = 2 / hz;
  for (let l = 0; l < 8; l++) {
    const sx = l & 1 ? 1 : -1, sy = l & 2 ? 1 : -1, sz = l & 4 ? 1 : -1;
    const dx = (sx * (1 + sy * y) * (1 + sz * z) / 8) * jx, dy = (sy * (1 + sx * x) * (1 + sz * z) / 8) * jy, dz = (sz * (1 + sx * x) * (1 + sy * y) / 8) * jz;
    const c = 3 * l;
    b[0 * 24 + c] = dx; b[1 * 24 + c + 1] = dy; b[2 * 24 + c + 2] = dz;
    b[3 * 24 + c] = dy; b[3 * 24 + c + 1] = dx;
    b[4 * 24 + c + 1] = dz; b[4 * 24 + c + 2] = dy;
    b[5 * 24 + c] = dz; b[5 * 24 + c + 2] = dx;
  }
  // mode m (0: 1 − ξ², 1: 1 − η², 2: 1 − ζ²) has a derivative along its own axis only
  const d = [-2 * x * jx, -2 * y * jy, -2 * z * jz];
  for (let m = 0; m < 3; m++) {
    const c = 3 * m, dm = d[m];
    if (m === 0) { g[0 * 9 + c] = dm; g[3 * 9 + c + 1] = dm; g[5 * 9 + c + 2] = dm; }
    else if (m === 1) { g[1 * 9 + c + 1] = dm; g[3 * 9 + c] = dm; g[4 * 9 + c + 2] = dm; }
    else { g[2 * 9 + c + 2] = dm; g[4 * 9 + c + 1] = dm; g[5 * 9 + c] = dm; }
  }
}

/** Invert a small dense matrix in place (Gauss-Jordan with pivoting). */
export function invert(a: Float64Array, n: number): Float64Array {
  const inv = new Float64Array(n * n);
  for (let i = 0; i < n; i++) inv[i * n + i] = 1;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r * n + c]) > Math.abs(a[p * n + c])) p = r;
    if (p !== c) for (let k = 0; k < n; k++) { let t = a[c * n + k]; a[c * n + k] = a[p * n + k]; a[p * n + k] = t; t = inv[c * n + k]; inv[c * n + k] = inv[p * n + k]; inv[p * n + k] = t; }
    const d = 1 / a[c * n + c];
    for (let k = 0; k < n; k++) { a[c * n + k] *= d; inv[c * n + k] *= d; }
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = a[r * n + c]; if (!f) continue;
      for (let k = 0; k < n; k++) { a[r * n + k] -= f * a[c * n + k]; inv[r * n + k] -= f * inv[c * n + k]; }
    }
  }
  return inv;
}

/** The brick for a cell size and a Poisson's ratio.  `incompatible: false` gives the plain trilinear brick (for comparison). */
export function makeElement(hx: number, hy: number, hz: number, nu: number, incompatible = true): Element {
  const D = elasticity(nu), b = new Float64Array(6 * 24), g = new Float64Array(6 * 9), db = new Float64Array(6 * 24), dg = new Float64Array(6 * 9);
  const kuu = new Float64Array(24 * 24), kau = new Float64Array(9 * 24), kaa = new Float64Array(81);
  const w = (hx * hy * hz) / 8;
  const mul = (d: Float64Array, m: Float64Array, cols: number, out: Float64Array) => {
    for (let i = 0; i < 6; i++) for (let j = 0; j < cols; j++) { let s = 0; for (let k = 0; k < 6; k++) s += d[i * 6 + k] * m[k * cols + j]; out[i * cols + j] = s; }
  };
  for (let q = 0; q < 8; q++) {
    strainRows(q & 1 ? G : -G, q & 2 ? G : -G, q & 4 ? G : -G, hx, hy, hz, b, g);
    mul(D, b, 24, db); mul(D, g, 9, dg);
    for (let i = 0; i < 24; i++) for (let j = 0; j < 24; j++) { let s = 0; for (let k = 0; k < 6; k++) s += b[k * 24 + i] * db[k * 24 + j]; kuu[i * 24 + j] += s * w; }
    for (let i = 0; i < 9; i++) {
      for (let j = 0; j < 24; j++) { let s = 0; for (let k = 0; k < 6; k++) s += g[k * 9 + i] * db[k * 24 + j]; kau[i * 24 + j] += s * w; }
      for (let j = 0; j < 9; j++) { let s = 0; for (let k = 0; k < 6; k++) s += g[k * 9 + i] * dg[k * 9 + j]; kaa[i * 9 + j] += s * w; }
    }
  }
  // α = A u, A = −Kaa⁻¹ Kau;  K = Kuu + Kauᵀ A
  const A = new Float64Array(9 * 24);
  if (incompatible) {
    const inv = invert(kaa, 9);
    for (let i = 0; i < 9; i++) for (let j = 0; j < 24; j++) { let s = 0; for (let k = 0; k < 9; k++) s += inv[i * 9 + k] * kau[k * 24 + j]; A[i * 24 + j] = -s; }
    for (let i = 0; i < 24; i++) for (let j = 0; j < 24; j++) { let s = 0; for (let k = 0; k < 9; k++) s += kau[k * 24 + i] * A[k * 24 + j]; kuu[i * 24 + j] += s; }
  }
  // symmetric to the last bit, so the solver's operator is
  for (let i = 0; i < 24; i++) for (let j = i + 1; j < 24; j++) { const m = (kuu[i * 24 + j] + kuu[j * 24 + i]) / 2; kuu[i * 24 + j] = m; kuu[j * 24 + i] = m; }
  const stressAt = (x: number, y: number, z: number, out: Float64Array, at: number) => {
    strainRows(x, y, z, hx, hy, hz, b, g);
    for (let i = 0; i < 6; i++) for (let j = 0; j < 24; j++) { let s = b[i * 24 + j]; for (let k = 0; k < 9; k++) s += g[i * 9 + k] * A[k * 24 + j]; db[i * 24 + j] = s; }
    for (let i = 0; i < 6; i++) for (let j = 0; j < 24; j++) { let s = 0; for (let k = 0; k < 6; k++) s += D[i * 6 + k] * db[k * 24 + j]; out[at + i * 24 + j] = s; }
  };
  const corner = new Float64Array(8 * 144), centre = new Float64Array(144);
  for (let l = 0; l < 8; l++) stressAt(l & 1 ? 1 : -1, l & 2 ? 1 : -1, l & 4 ? 1 : -1, corner, l * 144);
  stressAt(0, 0, 0, centre, 0);
  return { ke: kuu, corner, centre, nu, size: [hx, hy, hz] };
}

/** The bricks of a tensor grid: one per distinct cell size and Poisson's ratio, made when first asked for. */
export class ElementTable {
  readonly elements: Element[] = [];
  private ids: Int32Array[] = [];
  private sizes: number[][] = [];
  private slots = new Map<number, number>();
  constructor(axes: readonly Float64Array[], readonly nus: readonly number[]) {
    for (const at of axes) {
      const id = new Int32Array(at.length - 1), values: number[] = [], seen = new Map<string, number>();
      for (let i = 0; i + 1 < at.length; i++) {
        const h = at[i + 1] - at[i], key = h.toPrecision(8);
        let k = seen.get(key);
        if (k === undefined) { k = values.length; values.push(h); seen.set(key, k); }
        id[i] = k;
      }
      this.ids.push(id); this.sizes.push(values);
    }
  }
  /** The index into `elements` of the brick for cell (i, j, k) of a material kind. */
  slot(i: number, j: number, k: number, kind: number): number {
    const a = this.ids[0][i], b = this.ids[1][j], c = this.ids[2][k];
    const key = ((kind * this.sizes[0].length + a) * this.sizes[1].length + b) * this.sizes[2].length + c;
    let s = this.slots.get(key);
    if (s === undefined) { s = this.elements.length; this.elements.push(makeElement(this.sizes[0][a], this.sizes[1][b], this.sizes[2][c], this.nus[kind])); this.slots.set(key, s); }
    return s;
  }
}
