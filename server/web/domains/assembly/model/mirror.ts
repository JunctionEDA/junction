// mirror.ts — assembly mirror: copies of instances on the other side of a plane.
//
// A placement cannot mirror geometry, so a mirrored copy is right only for a part that is its own mirror image
// about some plane of its own (most brackets, plates, screws, bearings).  For such a part the copy is placed by
// M · T · S: the mirror of the assembly (M), the instance's placement (T), and the part's own mirror plane (S);
// two reflections make a proper placement, and because S leaves the part as it is, the copy IS the mirror image.
// A part with no mirror plane of its own (a left-hand bracket) is placed the same way about its best plane and
// reported: it needs a mirrored part (a Mirror feature in a part studio), which the caller can then Replace in.
//
// Pure.  The symmetry test reads the tessellation (BodyMesh.positions).
import { addedChange, newId, orderBetween, type ItemChange, type ItemDoc } from "../../../shared/itemdoc/itemdoc";
import type { Vec3 } from "../../mechanical/api";
import { freeName } from "../document/edits";
import { instancesOf, isInstance, transformOf as storedTransform, type InstanceItem, type Transform } from "../document/format";
import { dot, unit } from "../solver/math";

export interface MirrorPlane { origin: Vec3; normal: Vec3 }
/** A part's own mirror plane: through `centre`, across the axis `axis` (0, 1, 2) of its own space. */
export interface OwnPlane { axis: 0 | 1 | 2; centre: Vec3 }

/**
 * The planes about which a mesh is its own mirror image, among the three through the middle of its box.  Every
 * vertex must have a partner within `tol` (default: a 500th of the box's size, at least 1 µm).
 */
export function symmetryPlanes(mesh: { positions: Float32Array | readonly number[]; bbox: readonly number[] }, tol?: number): OwnPlane[] {
  const p = mesh.positions, b = mesh.bbox, n = Math.floor(p.length / 3);
  const centre: Vec3 = [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
  const size = Math.max(b[3] - b[0], b[4] - b[1], b[5] - b[2], 1e-6), eps = tol ?? Math.max(1e-3, size / 500), cell = eps * 2;
  const key = (x: number, y: number, z: number): string => `${x},${y},${z}`;
  const grid = new Set<string>();
  for (let i = 0; i < n; i++) grid.add(key(Math.round(p[i * 3] / cell), Math.round(p[i * 3 + 1] / cell), Math.round(p[i * 3 + 2] / cell)));
  const has = (x: number, y: number, z: number): boolean => {
    const gx = Math.round(x / cell), gy = Math.round(y / cell), gz = Math.round(z / cell);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) if (grid.has(key(gx + dx, gy + dy, gz + dz))) return true;
    return false;
  };
  const out: OwnPlane[] = [];
  if (!n) return out;
  for (const axis of [0, 1, 2] as const) {
    let ok = true;
    for (let i = 0; i < n && ok; i++) { const v = [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]]; v[axis] = 2 * centre[axis] - v[axis]; ok = has(v[0], v[1], v[2]); }
    if (ok) out.push({ axis, centre });
  }
  return out;
}

/** M · T · S as a placement (see the header). */
export function mirrorPlacement(t: readonly number[], plane: MirrorPlane, own: OwnPlane): Transform {
  const n = unit(plane.normal), d = dot(plane.origin, n);
  // M = I − 2 n nᵀ, moved by 2 d n
  const M = [1 - 2 * n[0] * n[0], -2 * n[0] * n[1], -2 * n[0] * n[2], 2 * d * n[0], -2 * n[1] * n[0], 1 - 2 * n[1] * n[1], -2 * n[1] * n[2], 2 * d * n[1], -2 * n[2] * n[0], -2 * n[2] * n[1], 1 - 2 * n[2] * n[2], 2 * d * n[2]];
  const S = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
  S[own.axis * 5] = -1; S[own.axis * 4 + 3] = 2 * own.centre[own.axis];
  const mul = (a: readonly number[], b: readonly number[]): number[] => { const o = new Array<number>(12); for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) o[r * 4 + c] = a[r * 4] * b[c] + a[r * 4 + 1] * b[4 + c] + a[r * 4 + 2] * b[8 + c] + (c === 3 ? a[r * 4 + 3] : 0); return o; };
  return mul(mul(M, t), S).map((v) => { const r = Math.round(v * 1e9) / 1e9; return Object.is(r, -0) ? 0 : r; }) as Transform;
}

/** The part's own plane a mirrored copy is placed about: one of its mirror planes, the one most across the mirror; else its box's. */
export function ownPlaneFor(t: readonly number[], plane: MirrorPlane, planes: readonly OwnPlane[], bbox: readonly number[] | null): { own: OwnPlane; exact: boolean } {
  const n = unit(plane.normal);
  // how much the part's own axis k lies along the mirror's normal, as the instance stands
  const along = (k: number): number => Math.abs(t[k] * n[0] + t[4 + k] * n[1] + t[8 + k] * n[2]);
  if (planes.length) return { own: planes.slice().sort((a, b) => along(b.axis) - along(a.axis))[0], exact: true };
  const centre: Vec3 = bbox ? [(bbox[0] + bbox[3]) / 2, (bbox[1] + bbox[4]) / 2, (bbox[2] + bbox[5]) / 2] : [0, 0, 0];
  const axis = ([0, 1, 2] as const).slice().sort((a, b) => along(b) - along(a))[0];
  return { own: { axis, centre }, exact: false };
}

export interface Mirrored { changes: ItemChange[]; items: InstanceItem[]; /** the instances whose part is not its own mirror image: their copies are placed, not mirrored */ inexact: string[] }

/** Mirror instances across a plane: one copy of each (`mirrorOf: <id>` on the copy), placed as the header says. */
export function mirrorInstances(doc: ItemDoc, ids: readonly string[], plane: MirrorPlane, meshOf: (i: InstanceItem) => { positions: Float32Array | readonly number[]; bbox: readonly number[] } | null): Mirrored {
  const all = instancesOf(doc), names = all.map((i) => i.name);
  let order = all.length ? all[all.length - 1].order : null;
  const changes: ItemChange[] = [], items: InstanceItem[] = [], inexact: string[] = [];
  const cache = new Map<unknown, OwnPlane[]>();
  for (const id of ids) {
    const i = doc.items.get(id);
    if (!isInstance(i)) continue;
    const mesh = i.source.kind === "part" ? meshOf(i) : null;
    let planes: OwnPlane[] = [];
    if (mesh) { planes = cache.get(mesh) || symmetryPlanes(mesh); cache.set(mesh, planes); }
    const t = storedTransform(i), { own, exact } = ownPlaneFor(t, plane, planes, mesh ? mesh.bbox : null);
    if (!exact) inexact.push(i.id);
    order = orderBetween(order, null);
    const name = freeName(names, i.name.replace(/ \d+$/, "") || i.name); names.push(name);
    const item = { id: newId(), type: "instance", name, order, source: { ...i.source }, transform: mirrorPlacement(t, plane, own), mirrorOf: i.id } as InstanceItem;
    if (typeof i.group === "string") item.group = i.group;
    if ((i as { supplier?: unknown }).supplier) (item as { supplier?: unknown }).supplier = (i as { supplier?: unknown }).supplier;
    items.push(item); changes.push(addedChange(item));
  }
  return { changes, items, inexact };
}
