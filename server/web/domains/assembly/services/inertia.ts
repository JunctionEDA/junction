// inertia.ts — mass properties from the tessellation: volume, surface area, centre of mass, the inertia tensor
// and its principal axes, for one piece and summed over an assembly (parts inside sub-assemblies too).
//
// A closed triangle mesh gives these exactly for the polyhedron it is (signed tetrahedra to the origin), so the
// numbers are as good as the tessellation: flat-faced parts are exact, round ones a little under.  No kernel is
// needed, so boards' envelopes and sub-assemblies are weighed too.  Pure.
import type { Vec3 } from "../../mechanical/api";

/** Second moments about the origin of the frame the numbers are in: [Ixx, Iyy, Izz, Ixy, Ixz, Iyz] (products as ∫xy dm). */
export interface MassProps {
  /** mm³ */ volume: number;
  /** mm² */ area: number;
  /** grams; 0 when no density is known */ mass: number;
  centre: Vec3;
  /** the inertia tensor ABOUT THE CENTRE OF MASS, g·mm² (per unit density, mm⁵, when mass is 0): rows of a symmetric 3 × 3 */
  inertia: [number, number, number, number, number, number, number, number, number];
  /** the principal moments, smallest first, and their axes (unit, right-handed) */
  principal: { moments: [number, number, number]; axes: [Vec3, Vec3, Vec3] };
}

interface Raw { v: number; a: number; m: number; c: Vec3; /** ∫x², ∫y², ∫z², ∫xy, ∫xz, ∫yz about the origin, weighted like m */ s: number[]; weighed: boolean }

/** One mesh at a placement (12 numbers, null: as it is), with a density in g/cm³ (null: unknown). */
function rawOf(mesh: { positions: Float32Array | readonly number[]; indices: Uint32Array | Uint16Array | readonly number[] }, t: readonly number[] | null, density: number | null): Raw {
  const p = mesh.positions, ix = mesh.indices;
  const at = (i: number): Vec3 => { const x = p[i * 3], y = p[i * 3 + 1], z = p[i * 3 + 2]; return t ? [t[0] * x + t[1] * y + t[2] * z + t[3], t[4] * x + t[5] * y + t[6] * z + t[7], t[8] * x + t[9] * y + t[10] * z + t[11]] : [x, y, z]; };
  let v = 0, a = 0; const c = [0, 0, 0], s = [0, 0, 0, 0, 0, 0];
  for (let k = 0; k + 2 < ix.length; k += 3) {
    const A = at(ix[k]), B = at(ix[k + 1]), C = at(ix[k + 2]);
    const cx = B[1] * C[2] - B[2] * C[1], cy = B[2] * C[0] - B[0] * C[2], cz = B[0] * C[1] - B[1] * C[0];
    const d = A[0] * cx + A[1] * cy + A[2] * cz;   // six times the signed volume of the tetrahedron O A B C
    v += d / 6;
    for (let j = 0; j < 3; j++) c[j] += (d * (A[j] + B[j] + C[j])) / 24;
    // ∫ xi xj over the tetrahedron = d / 120 · (Σ over vertex pairs, the diagonal twice)
    const q = (i: number, j: number): number => (d / 120) * (2 * (A[i] * A[j] + B[i] * B[j] + C[i] * C[j]) + A[i] * B[j] + A[j] * B[i] + A[i] * C[j] + A[j] * C[i] + B[i] * C[j] + B[j] * C[i]);
    s[0] += q(0, 0); s[1] += q(1, 1); s[2] += q(2, 2); s[3] += q(0, 1); s[4] += q(0, 2); s[5] += q(1, 2);
    const ux = B[0] - A[0], uy = B[1] - A[1], uz = B[2] - A[2], wx = C[0] - A[0], wy = C[1] - A[1], wz = C[2] - A[2];
    a += Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx) / 2;
  }
  if (v < 0) { v = -v; for (let j = 0; j < 3; j++) c[j] = -c[j]; for (let j = 0; j < 6; j++) s[j] = -s[j]; }
  const rho = density !== null && density > 0 ? density / 1000 : null;   // g per mm³
  const w = rho ?? 1;
  return { v, a, m: rho === null ? 0 : v * rho, c: v > 1e-12 ? [c[0] / v, c[1] / v, c[2] / v] : [0, 0, 0], s: s.map((x) => x * w), weighed: rho !== null };
}

/** Eigenvalues (ascending) and unit eigenvectors of a symmetric 3 × 3 (Jacobi). */
export function principalAxes(m: readonly number[]): { moments: [number, number, number]; axes: [Vec3, Vec3, Vec3] } {
  const a = [[m[0], m[1], m[2]], [m[3], m[4], m[5]], [m[6], m[7], m[8]]], v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 60; sweep++) {
    const off = Math.abs(a[0][1]) + Math.abs(a[0][2]) + Math.abs(a[1][2]), scale = Math.abs(a[0][0]) + Math.abs(a[1][1]) + Math.abs(a[2][2]);
    if (off <= 1e-14 * (scale || 1)) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(a[p][q]) < 1e-300) continue;
      const th = (a[q][q] - a[p][p]) / (2 * a[p][q]), t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) { const x = a[k][p], y = a[k][q]; a[k][p] = c * x - s * y; a[k][q] = s * x + c * y; }
      for (let k = 0; k < 3; k++) { const x = a[p][k], y = a[q][k]; a[p][k] = c * x - s * y; a[q][k] = s * x + c * y; }
      for (let k = 0; k < 3; k++) { const x = v[k][p], y = v[k][q]; v[k][p] = c * x - s * y; v[k][q] = s * x + c * y; }
    }
  }
  const order = [0, 1, 2].sort((i, j) => a[i][i] - a[j][j]);
  const axes = order.map((k) => [v[0][k], v[1][k], v[2][k]] as Vec3) as [Vec3, Vec3, Vec3];
  // right-handed
  const x = axes[0], y = axes[1], z = axes[2], cr: Vec3 = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
  if (cr[0] * z[0] + cr[1] * z[1] + cr[2] * z[2] < 0) axes[2] = [-z[0], -z[1], -z[2]];
  return { moments: order.map((k) => a[k][k]) as [number, number, number], axes };
}

export interface MassPiece { mesh: { positions: Float32Array | readonly number[]; indices: Uint32Array | Uint16Array | readonly number[] }; transform: readonly number[] | null; /** g/cm³; null: not known */ density: number | null; /** a mass typed by a person, grams: used in place of volume × density */ massOverride?: number }

/**
 * The mass properties of pieces together, in the space their transforms place them in.  A piece whose density is
 * not known counts in the volume and the area, not in the mass, the centre or the inertia (unless none is known:
 * then everything is taken at density 1 and `mass` is 0); `unweighed` says how many there were.
 */
export function massProperties(pieces: readonly MassPiece[]): MassProps & { unweighed: number } {
  const raws = pieces.map((p) => {
    const r = rawOf(p.mesh, p.transform, p.density);
    if (typeof p.massOverride === "number" && p.massOverride >= 0 && r.v > 0) { const k = p.massOverride / (r.weighed ? r.m || 1e-300 : r.v); r.s = r.s.map((x) => x * k); r.m = p.massOverride; r.weighed = true; }
    return r;
  });
  const any = raws.some((r) => r.weighed), used = raws.filter((r) => (any ? r.weighed : true));
  let volume = 0, area = 0, mass = 0, w = 0; const c = [0, 0, 0], s = [0, 0, 0, 0, 0, 0];
  for (const r of raws) { volume += r.v; area += r.a; }
  for (const r of used) { const m = any ? r.m : r.v; mass += r.m; w += m; for (let j = 0; j < 3; j++) c[j] += r.c[j] * m; for (let j = 0; j < 6; j++) s[j] += r.s[j]; }
  const centre: Vec3 = w > 0 ? [c[0] / w, c[1] / w, c[2] / w] : [0, 0, 0];
  // second moments about the centre (parallel axes), then the tensor
  const xx = s[0] - w * centre[0] * centre[0], yy = s[1] - w * centre[1] * centre[1], zz = s[2] - w * centre[2] * centre[2];
  const xy = s[3] - w * centre[0] * centre[1], xz = s[4] - w * centre[0] * centre[2], yz = s[5] - w * centre[1] * centre[2];
  const inertia: MassProps["inertia"] = [yy + zz, -xy, -xz, -xy, xx + zz, -yz, -xz, -yz, xx + yy];
  return { volume, area, mass, centre, inertia, principal: principalAxes(inertia), unweighed: any ? raws.length - used.length : raws.length };
}

/** The centre of mass as a point a mate or a measure can use: a connector frame at it, along the principal axes. */
export function centreOfMassFrame(m: MassProps): { o: Vec3; x: Vec3; y: Vec3; z: Vec3; surface: "point" } {
  return { o: m.centre, x: m.principal.axes[0], y: m.principal.axes[1], z: m.principal.axes[2], surface: "point" };
}
