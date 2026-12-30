// geometry.ts — the small shared vocabulary of the mechanical domain: vectors, sketch-plane frames and the
// references a feature stores to geometry made by earlier features.  Pure (no DOM, no kernel), so the document
// code, the worker and the viewport all use the same definitions.  Lengths are millimetres, angles degrees.
import type { JsonObject } from "../../../shared/itemdoc/itemdoc";

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];

export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const length = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
export const normalize = (a: Vec3): Vec3 => { const l = length(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** A sketch plane's coordinate system: a point (u, v) of the sketch is origin + u·x + v·y; normal = x × y. */
export interface Frame { origin: Vec3; x: Vec3; y: Vec3; normal: Vec3 }

export const toWorld = (f: Frame, p: Vec2): Vec3 => [
  f.origin[0] + p[0] * f.x[0] + p[1] * f.y[0],
  f.origin[1] + p[0] * f.x[1] + p[1] * f.y[1],
  f.origin[2] + p[0] * f.x[2] + p[1] * f.y[2],
];
export const toPlane = (f: Frame, p: Vec3): Vec2 => { const d = sub(p, f.origin); return [dot(d, f.x), dot(d, f.y)]; };

/** The world directions a sketch's +x may be asked to follow: the optional `x_axis` of a PlaneRef. */
export const WORLD_AXES: { [axis: string]: Vec3 } = {
  "+X": [1, 0, 0], "-X": [-1, 0, 0], "+Y": [0, 1, 0], "-Y": [0, -1, 0], "+Z": [0, 0, 1], "-Z": [0, 0, -1],
};

/**
 * An OPT-IN turn of a sketch plane's frame, carried on the PlaneRef (`{ kind: "face", ref, x_axis: "+X" }`).
 * A plane reference without these keys resolves exactly as it always has, so no stored document moves or flips.
 */
export type FrameTurn = { x_axis?: "+X" | "-X" | "+Y" | "-Y" | "+Z" | "-Z"; flip_y?: boolean };

/**
 * The frame turned as a plane reference asks; the frame itself, untouched, when it asks nothing.
 *  - `x_axis`: the sketch's +x follows this world direction as closely as possible (the direction projected
 *    into the plane); y is remade as normal × x.  One parallel to the plane's normal is refused: the string
 *    returned says so.
 *  - `flip_y`: the frame is then turned half a turn about its x axis, so +y runs the other way.  The normal
 *    reverses with it, because a frame is always right-handed (normal = x × y): y cannot flip alone.
 */
export function turnFrame(frame: Frame, turn: FrameTurn): Frame | string {
  let f = frame;
  if (turn.x_axis !== undefined) {
    const w = WORLD_AXES[turn.x_axis];
    if (!w) return `x_axis must be one of ${Object.keys(WORLD_AXES).map((a) => `"${a}"`).join(", ")} (the world direction the sketch's +x follows)`;
    const p = sub(w, scale(f.normal, dot(w, f.normal)));
    if (length(p) < 1e-6) {
      const r = (v: number): number => { const x = Math.round(v * 1e4) / 1e4; return Object.is(x, -0) ? 0 : x; };
      return `x_axis "${turn.x_axis}" is parallel to the sketch plane's normal [${f.normal.map(r).join(", ")}]: give a direction that lies along the plane`;
    }
    const x = normalize(p);
    f = { ...f, x, y: cross(f.normal, x) };
  }
  if (turn.flip_y === true) {
    const neg = (v: Vec3): Vec3 => [v[0] === 0 ? 0 : -v[0], v[1] === 0 ? 0 : -v[1], v[2] === 0 ? 0 : -v[2]];
    f = { ...f, y: neg(f.y), normal: neg(f.normal) };
  }
  return f;
}

/** The three planes every part studio starts with.  The ids are stored in documents: never rename one. */
export type DefaultPlaneId = "top" | "front" | "right";
export const DEFAULT_PLANES: Record<DefaultPlaneId, { title: string; frame: Frame }> = {
  top: { title: "Top", frame: { origin: [0, 0, 0], x: [1, 0, 0], y: [0, 1, 0], normal: [0, 0, 1] } },
  front: { title: "Front", frame: { origin: [0, 0, 0], x: [1, 0, 0], y: [0, 0, 1], normal: [0, -1, 0] } },
  right: { title: "Right", frame: { origin: [0, 0, 0], x: [0, 1, 0], y: [0, 0, 1], normal: [1, 0, 0] } },
};

export type GeomKind = "face" | "edge" | "vertex";

/**
 * A reference to a face, an edge or a vertex of a body, kept in a feature's parameters or a mate.  `name` is
 * the stable name the kernel gave the geometry (CONTRACT.md, "Geometry names"); it is looked up again on every
 * rebuild, first in `body` and then in every body, so a reference survives edits upstream as long as the name
 * does.  Never store a face index or a mesh id.
 */
export interface GeomRef extends JsonObject { kind: GeomKind; body: string; name: string }

/**
 * Where a sketch lies: a default plane, a planar face of a body, or a reference plane (a `plane` feature).
 * Either may carry a FrameTurn (`x_axis`, `flip_y`), which turns the resolved frame; without one the frame is
 * exactly the plane's own.
 */
export type PlaneRef = ({ kind: "plane"; plane: DefaultPlaneId } | { kind: "face"; ref: GeomRef } | { kind: "datum"; feature: string }) & FrameTurn;

/** `frame` turned as a plane reference asks, or null where it cannot be (building the sketch says why). */
export function turnedFrame(frame: Frame | null | undefined, plane: FrameTurn): Frame | null {
  const f = frame ? turnFrame(frame, plane) : null;
  return typeof f === "string" ? null : f;
}

/**
 * The reference for a sketch that is moved from the plane `was` to the plane `to`, which faces `normal`: the
 * turn it carried goes with it, so picking another plane does not undo it.  An x_axis along the new normal
 * cannot be followed there and is left out.
 */
export function movedPlane(to: PlaneRef, was: PlaneRef | null | undefined, normal: Vec3 | null): PlaneRef {
  const w = was && was.x_axis !== undefined ? WORLD_AXES[was.x_axis] : undefined;
  const along = !!w && !!normal && length(sub(w, scale(normal, dot(w, normal)))) < 1e-3;
  return { ...to, ...(w && !along ? { x_axis: was!.x_axis } : {}), ...(was && was.flip_y === true ? { flip_y: true } : {}) };
}

export function isGeomRef(v: unknown): v is GeomRef {
  const r = v as GeomRef | null;
  return !!r && typeof r === "object" && typeof r.name === "string" && (r.kind === "face" || r.kind === "edge" || r.kind === "vertex");
}
