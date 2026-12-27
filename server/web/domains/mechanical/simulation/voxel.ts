// voxel.ts — a solid's triangle mesh as a grid of box cells, each with the fraction of it that is material.
//
// The grid is a tensor product: planes across X, across Y and across Z, not evenly spaced.  A plane is put on
// every flat face of the model that is square to an axis (the walls, floors and steps of most machined and
// moulded parts) and the room between two such planes is divided evenly, so those faces lie exactly on cell
// boundaries and a wall two cells thick is exactly as thick as the wall.  A slanted or curved boundary cuts
// through cells, and those carry their fill fraction (the stiffness of a cell is scaled by it: the finite cell
// idea in its simplest form).  The fill is measured by rays along Z, several per column of cells: where a ray
// enters and leaves the solid is exact, so the fraction along Z is exact and across X and Y it is sampled.
// Pure: positions and indices in, typed arrays out.

export interface SolidMesh { positions: ArrayLike<number>; indices: ArrayLike<number> }

/** The planes of a grid along one axis, and which of them sit on a face of the model (they are kept when the grid is coarsened). */
export interface Axis { at: Float64Array; snap: Uint8Array }

export interface VoxelGrid {
  n: [number, number, number];
  axes: [Axis, Axis, Axis];
  /** the cell size the grid was made for (cells between two snapped planes are a little off it) */
  h: number;
  /** per cell and solid: the fraction of the cell inside that solid (0 to 1) */
  fills: Float32Array[];
  /** rays that could not be read (an open mesh); of how many */
  badRays: number; rays: number;
  /** the solids' volume as their meshes enclose it, mm³ */
  volume: number;
}

/** The box of some meshes: [xmin, ymin, zmin, xmax, ymax, zmax]. */
export function boxOf(meshes: readonly SolidMesh[]): number[] {
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const m of meshes) { const p = m.positions; for (let i = 0; i < p.length; i += 3) for (let c = 0; c < 3; c++) { const v = p[i + c]; if (v < b[c]) b[c] = v; if (v > b[c + 3]) b[c + 3] = v; } }
  return b;
}

/** The volume a closed mesh encloses. */
export function volumeOf(m: SolidMesh): number {
  const p = m.positions, ix = m.indices; let v = 0;
  for (let t = 0; t < ix.length; t += 3) {
    const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
    v += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  return Math.abs(v) / 6;
}

/** Where a coordinate is on an axis, in cells: 2.25 is a quarter of the way through the third cell.  Outside the grid it runs on at the end cells' size. */
export function locate(at: Float64Array, v: number): number {
  const n = at.length - 1;
  if (v <= at[0]) return (v - at[0]) / (at[1] - at[0]);
  if (v >= at[n]) return n + (v - at[n]) / (at[n] - at[n - 1]);
  let lo = 0, hi = n;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (at[mid] <= v) lo = mid; else hi = mid; }
  return lo + (v - at[lo]) / (at[lo + 1] - at[lo]);
}

/** The flat faces square to each axis: where they are and how much area lies there. */
function flatFaces(meshes: readonly SolidMesh[], size: number[]): Map<number, number>[] {
  const out = [new Map<number, number>(), new Map<number, number>(), new Map<number, number>()];
  for (const m of meshes) {
    const p = m.positions, ix = m.indices;
    for (let t = 0; t < ix.length; t += 3) {
      const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
      for (let x = 0; x < 3; x++) {
        const tol = size[x] * 1e-6 + 1e-9;
        if (Math.abs(p[a + x] - p[b + x]) > tol || Math.abs(p[a + x] - p[c + x]) > tol) continue;
        const y = (x + 1) % 3, z = (x + 2) % 3;
        const area = Math.abs((p[b + y] - p[a + y]) * (p[c + z] - p[a + z]) - (p[b + z] - p[a + z]) * (p[c + y] - p[a + y])) / 2;
        const key = Math.round(p[a + x] / (tol * 4)) * (tol * 4);
        out[x].set(key, (out[x].get(key) || 0) + area);
      }
    }
  }
  return out;
}

/** The grid for a target number of material cells. */
export function gridFor(meshes: readonly SolidMesh[], target: number, maxCells = 1_500_000): { axes: [Axis, Axis, Axis]; n: [number, number, number]; h: number; volume: number } {
  const b = boxOf(meshes), size = [b[3] - b[0], b[4] - b[1], b[5] - b[2]];
  if (!size.every((s) => s > 1e-9 && Number.isFinite(s))) throw new Error("There is no solid to analyse.");
  const volume = meshes.reduce((s, m) => s + volumeOf(m), 0), box = size[0] * size[1] * size[2];
  let h = Math.cbrt(Math.max(Math.min(volume, box), box * 1e-4) / Math.max(8, target));
  const flat = flatFaces(meshes, size);
  const axis = (x: number, hh: number): Axis => {
    // the ends of the box, then the flat faces by area; one too close to a plane already taken is left to the fill
    const planes = [b[x], b[x + 3]];
    const faces = Array.from(flat[x].entries()).filter(([, area]) => area >= hh * hh).sort((p, q) => q[1] - p[1]);
    for (const [at] of faces) { if (planes.length >= 26) break; if (planes.every((v) => Math.abs(v - at) >= hh * 0.45)) planes.push(at); }
    planes.sort((p, q) => p - q);
    const at: number[] = [planes[0]], snap: number[] = [1];
    for (let i = 1; i < planes.length; i++) {
      const len = planes[i] - planes[i - 1], cells = Math.max(1, Math.round(len / hh));
      for (let c = 1; c <= cells; c++) { at.push(c === cells ? planes[i] : planes[i - 1] + (len * c) / cells); snap.push(c === cells ? 1 : 0); }
    }
    return { at: Float64Array.from(at), snap: Uint8Array.from(snap) };
  };
  for (;;) {
    const axes: [Axis, Axis, Axis] = [axis(0, h), axis(1, h), axis(2, h)], n: [number, number, number] = [axes[0].at.length - 1, axes[1].at.length - 1, axes[2].at.length - 1];
    if (n[0] * n[1] * n[2] <= maxCells) return { axes, n, h, volume };
    h *= 1.08;
  }
}

const SUB = 4;

/** Fill fractions of each solid on the grid. */
export function voxelise(meshes: readonly SolidMesh[], target: number, maxCells?: number): VoxelGrid {
  const g = gridFor(meshes, target, maxCells), [nx, ny, nz] = g.n, xs = g.axes[0].at, ys = g.axes[1].at, zs = g.axes[2].at;
  const rx = nx * SUB, ry = ny * SUB, rays = rx * ry;
  // a ray never runs exactly along a cell boundary or through a lattice point of the model
  const px = new Float64Array(rx), py = new Float64Array(ry);
  for (let i = 0; i < rx; i++) { const c = (i / SUB) | 0; px[i] = xs[c] + ((i % SUB) + 0.5 + 0.0137) * ((xs[c + 1] - xs[c]) / SUB); }
  for (let j = 0; j < ry; j++) { const c = (j / SUB) | 0; py[j] = ys[c] + ((j % SUB) + 0.5 - 0.0171) * ((ys[c + 1] - ys[c]) / SUB); }
  /** the first ray at or after v */
  const first = (arr: Float64Array, v: number): number => { let lo = 0, hi = arr.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < v) lo = mid + 1; else hi = mid; } return lo; };
  const out: VoxelGrid = { n: g.n, axes: g.axes, h: g.h, fills: [], badRays: 0, rays: rays * meshes.length, volume: g.volume };
  const w = 1 / (SUB * SUB);
  for (const m of meshes) {
    const p = m.positions, ix = m.indices, fill = new Float32Array(nx * ny * nz);
    // every crossing of a ray with a triangle: (ray, z, +1 entering or −1 leaving)
    let cap = 1 << 16, count = 0;
    let er = new Int32Array(cap), ez = new Float64Array(cap), es = new Int8Array(cap);
    // which side of the line a → b a point is on, the same answer for both triangles that share the edge
    const left = (ax: number, ay: number, bx: number, by: number, qx: number, qy: number): boolean => {
      if (ax < bx || (ax === bx && ay < by)) return (bx - ax) * (qy - ay) - (by - ay) * (qx - ax) >= 0;
      return !((ax - bx) * (qy - by) - (ay - by) * (qx - bx) >= 0);
    };
    for (let t = 0; t < ix.length; t += 3) {
      const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
      const ax = p[a], ay = p[a + 1], az = p[a + 2], bx = p[b], by = p[b + 1], bz = p[b + 2], cx = p[c], cy = p[c + 1], cz = p[c + 2];
      const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (area === 0) continue;
      const ccw = area > 0;
      const i0 = first(px, Math.min(ax, bx, cx)), i1 = first(px, Math.max(ax, bx, cx));
      const j0 = first(py, Math.min(ay, by, cy)), j1 = first(py, Math.max(ay, by, cy));
      for (let j = j0; j < j1; j++) {
        const qy = py[j];
        for (let i = i0; i < i1; i++) {
          const qx = px[i];
          const l0 = left(ax, ay, bx, by, qx, qy), l1 = left(bx, by, cx, cy, qx, qy), l2 = left(cx, cy, ax, ay, qx, qy);
          if (ccw ? !(l0 && l1 && l2) : l0 || l1 || l2) continue;
          // the plane's z at the ray
          const wa = ((bx - qx) * (cy - qy) - (by - qy) * (cx - qx)) / area, wb = ((cx - qx) * (ay - qy) - (cy - qy) * (ax - qx)) / area;
          const z = wa * az + wb * bz + (1 - wa - wb) * cz;
          if (count === cap) { cap *= 2; const r2 = new Int32Array(cap), z2 = new Float64Array(cap), s2 = new Int8Array(cap); r2.set(er); z2.set(ez); s2.set(es); er = r2; ez = z2; es = s2; }
          er[count] = i + j * rx; ez[count] = z; es[count] = ccw ? -1 : 1; count++;
        }
      }
    }
    // bucket by ray
    const start = new Int32Array(rays + 1);
    for (let k = 0; k < count; k++) start[er[k] + 1]++;
    for (let r = 0; r < rays; r++) start[r + 1] += start[r];
    const at = start.slice(0, rays), order = new Int32Array(count);
    for (let k = 0; k < count; k++) order[at[er[k]]++] = k;
    const zl: number[] = [], ss: number[] = [];
    const add = (cell: number, z1: number, z2: number) => {
      if (!(z2 > z1)) return;
      const k1 = Math.max(0, Math.min(nz - 1, Math.floor(locate(zs, z1)))), k2 = Math.max(0, Math.min(nz - 1, Math.floor(locate(zs, z2))));
      for (let k = k1; k <= k2; k++) {
        const lo = Math.max(z1, zs[k]), hi = Math.min(z2, zs[k + 1]);
        if (hi > lo) fill[cell + k * nx * ny] += ((hi - lo) / (zs[k + 1] - zs[k])) * w;
      }
    };
    for (let r = 0; r < rays; r++) {
      const s = start[r], e = start[r + 1];
      if (e === s) continue;
      zl.length = 0; ss.length = 0;
      for (let k = s; k < e; k++) { zl.push(ez[order[k]]); ss.push(es[order[k]]); }
      for (let i = 1; i < zl.length; i++) { const z = zl[i], q = ss[i]; let j = i - 1; while (j >= 0 && zl[j] > z) { zl[j + 1] = zl[j]; ss[j + 1] = ss[j]; j--; } zl[j + 1] = z; ss[j + 1] = q; }
      const cell = Math.floor((r % rx) / SUB) + Math.floor(Math.floor(r / rx) / SUB) * nx;
      // by winding where the triangles are wound outwards; by parity where they are not
      let wind = 0, low = 0;
      for (let i = 0; i < ss.length; i++) { wind += ss[i]; if (wind < low) low = wind; }
      if (wind === 0 && low === 0) {
        let from = 0; wind = 0;
        for (let i = 0; i < zl.length; i++) { const before = wind; wind += ss[i]; if (before <= 0 && wind > 0) from = zl[i]; else if (before > 0 && wind <= 0) add(cell, from, zl[i]); }
      } else if (zl.length % 2 === 0) {
        for (let i = 0; i < zl.length; i += 2) add(cell, zl[i], zl[i + 1]);
      } else out.badRays++;
    }
    // a cell between snapped planes is full or empty up to rounding: say so exactly
    for (let i = 0; i < fill.length; i++) { const f = fill[i]; if (f > 0.9995) fill[i] = 1; else if (f < 0.0005) fill[i] = 0; }
    out.fills.push(fill);
  }
  return out;
}
