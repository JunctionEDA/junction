// place.ts — the geometry of moving a board part in the model: from the model to the board and back, a part turned
// and turned over about a point of it, and what a picked hole, edge, face or point of the model means as a place
// on the board.  Pure (static/tests/board-part-move.test.js).
//
// Board coordinates are the board editor's: millimetres, x to the right, y DOWN the sheet, seen from the front.
// A height `h` is measured from the board's back face towards its front.  A point of a part ("spot") is in the
// footprint's own frame, as its pads are written (pcb/exports/board-move.ts).
import { flippedAngle, flippedSpot, onBoard, turn180, type PartPlace, type PartSide } from "../../pcb/exports/board-move";
import type { Pt } from "../../pcb/exports/board-geometry";
import { dot, sub, type Frame, type GeomKind, type Vec3 } from "../core/geometry";
import type { BodyMesh } from "../kernel/protocol";

/** Where a board stands in the model: its frame (board/placement.ts) and the point of the sheet at the frame's origin. */
export interface BoardPose { frame: Frame; origin: Pt; thickness: number }

/** A board point at height `h` over the back face, in the model. */
export function toModel(pose: BoardPose, p: Pt, h = 0): Vec3 {
  const f = pose.frame, u = p[0] - pose.origin[0], v = pose.origin[1] - p[1];
  return [f.origin[0] + u * f.x[0] + v * f.y[0] + h * f.normal[0], f.origin[1] + u * f.x[1] + v * f.y[1] + h * f.normal[1], f.origin[2] + u * f.x[2] + v * f.y[2] + h * f.normal[2]];
}
/** A point of the model on the board (seen square to it), and how high over the back face it is. */
export function toBoard(pose: BoardPose, m: Vec3): { p: Pt; h: number } {
  const d = sub(m, pose.frame.origin);
  return { p: [pose.origin[0] + dot(d, pose.frame.x), pose.origin[1] - dot(d, pose.frame.y)], h: dot(d, pose.frame.normal) };
}
/** A direction of the model in the board's axes: along x, along y (down the sheet), out of the front. */
export function wayOnBoard(pose: BoardPose, d: Vec3): Vec3 { return [dot(d, pose.frame.x), -dot(d, pose.frame.y), dot(d, pose.frame.normal)]; }
/** The height of the face a part stands on. */
export const faceHeight = (pose: BoardPose, side: PartSide): number => (side === "front" ? pose.thickness : 0);
/** Where a line of sight is at height `h` over the back face; null when it runs along the board. */
export function atHeight(pose: BoardPose, h: number, from: Vec3, way: Vec3): Pt | null {
  const n = dot(way, pose.frame.normal);
  if (Math.abs(n) < 1e-6) return null;
  const t = (h - toBoard(pose, from).h) / n;
  return toBoard(pose, [from[0] + way[0] * t, from[1] + way[1] * t, from[2] + way[2] * t]).p;
}
/** Where a line of sight meets the face of the board a side has; null when it runs along the board. */
export const throughFace = (pose: BoardPose, side: PartSide, from: Vec3, way: Vec3): Pt | null => atHeight(pose, faceHeight(pose, side), from, way);
/** How far along a line of the board's plane (through `at`, at height `h`) the point nearest a line of sight is; null when they are parallel. */
export function alongLine(pose: BoardPose, h: number, at: Pt, line: Pt, from: Vec3, way: Vec3): number | null {
  const p = toModel(pose, at, h), q = toModel(pose, [at[0] + line[0], at[1] + line[1]], h), d = sub(q, p), w = sub(p, from), l = Math.hypot(...way);
  const u: Vec3 = [way[0] / l, way[1] / l, way[2] / l], b = dot(d, u), den = 1 - b * b;
  return den < 1e-6 ? null : (b * dot(w, u) - dot(w, d)) / den;
}

// ---------------------------------------------------------------- a part and a point of it

/** Where a part's anchor has to be for its `spot` to be at `at`. */
export function anchorFor(spot: Pt, at: Pt, rot: number): Pt {
  const [dx, dy] = onBoard({ x: 0, y: 0, rot, side: "front" }, spot);
  return [at[0] - dx, at[1] - dy];
}
/** The part moved so that its spot is at `at`. */
export function spotAt(p: PartPlace, spot: Pt, at: Pt): PartPlace { const [x, y] = anchorFor(spot, at, p.rot); return { ...p, x, y }; }
/** The part turned to an angle, its spot staying where it is. */
export function turnedTo(p: PartPlace, spot: Pt, rot: number): PartPlace { const at = onBoard(p, spot), [x, y] = anchorFor(spot, at, rot); return { ...p, x, y, rot: turn180(rot) }; }
/** The part turned over to the other side, its spot staying where it is; the spot is then written in the turned-over footprint's frame. */
export function turnedOver(p: PartPlace, spot: Pt): { place: PartPlace; spot: Pt } {
  const at = onBoard(p, spot), rot = flippedAngle(p.rot), s = flippedSpot(spot), [x, y] = anchorFor(s, at, rot);
  return { place: { x, y, rot, side: p.side === "front" ? "back" : "front" }, spot: s };
}

// ---------------------------------------------------------------- what a pick of the model says

/**
 * What was picked, as the kernel measures it: a point of it, and the direction it has.
 *   axis    a hole's wall or its round rim, a pin: its centre and its axis
 *   face    a flat face: its middle and its normal
 *   edge    a straight edge: its middle and the way it runs
 *   point   a vertex, or anything else: just the point
 */
export interface Aimed { kind: "axis" | "face" | "edge" | "point"; at: Vec3; way: Vec3 | null }

/**
 * A place on the board: the point under what was picked and, where it has a direction in the board's own plane, that
 * direction.  A hole in a side wall has one: a connector goes in line with it and keeps its distance from the wall.
 */
export interface Aim { at: Pt; /** unit, in the board's plane */ line: Pt | null }
export type AimMode = "on" | "line";

/**
 * What a click on a body meant.  A round edge begins and ends somewhere, and a round wall is sewn up along a line:
 * the kernel has a point and an edge there, and a click can land on them, but nobody sees a corner or an edge.  The
 * point is taken for the round edge it is on, the line for the round face.  Anything else is what it is.
 */
export function meant(mesh: BodyMesh, kind: GeomKind, name: string): { kind: GeomKind; name: string } {
  const E = mesh.edges, asked = { kind, name };
  const at = (i: number): Vec3 => [E.positions[i * 3], E.positions[i * 3 + 1], E.positions[i * 3 + 2]];
  const same = (a: Vec3, b: Vec3): boolean => Math.abs(a[0] - b[0]) < 1e-4 && Math.abs(a[1] - b[1]) < 1e-4 && Math.abs(a[2] - b[2]) < 1e-4;
  const ends = (j: number): [Vec3, Vec3] => [at(E.start[j]), at(E.start[j] + E.count[j] - 1)];
  const closed = (j: number): boolean => { const [a, b] = ends(j); return same(a, b); };
  const meeting = (v: Vec3): number[] => E.names.flatMap((_, j) => { if (!E.count[j]) return []; const [a, b] = ends(j); return same(a, v) || same(b, v) ? [j] : []; });
  // an edge is named by the faces it is between (kernel/regen.ts buildTopo): a seam has one face on both sides.  That
  // face's own name may hold an edge's ("sink:from(edge(a|b))"), so it is looked up whole, not read out of the name
  const face = (j: number): string | null => { const m = /^edge\((.+)\)(~\d+)?$/.exec(E.names[j]); return m && mesh.faces.names.includes(m[1]) ? m[1] : null; };
  const seam = (j: number): boolean => !closed(j) && face(j) !== null && ends(j).some((v) => meeting(v).some((r) => r !== j && closed(r) && E.names[r].includes(face(j)!)));
  if (kind === "vertex") {
    const i = mesh.vertices.names.indexOf(name); if (i < 0) return asked;
    const P = mesh.vertices.positions, here = meeting([P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]), rims = here.filter(closed);
    return rims.length === 1 && here.every((j) => j === rims[0] || seam(j)) ? { kind: "edge", name: E.names[rims[0]] } : asked;
  }
  if (kind === "edge") { const j = E.names.indexOf(name); return j >= 0 && E.count[j] && seam(j) ? { kind: "face", name: face(j)! } : asked; }
  return asked;
}

/** Steeper than this against the board and an axis is one that goes through it (45°). */
const THROUGH = Math.SQRT1_2 + 1e-9;

export function aimOf(pose: BoardPose, side: PartSide, g: Aimed): Aim {
  const { p, h } = toBoard(pose, g.at);
  if (!g.way) return { at: p, line: null };
  const [x, y, n] = wayOnBoard(pose, g.way), flat = Math.hypot(x, y);
  if (g.kind === "face") return { at: p, line: Math.abs(n) >= THROUGH || flat < 1e-9 ? null : [x / flat, y / flat] };
  if (Math.abs(n) >= THROUGH) {
    // through the board: where it goes through the face the part stands on
    const t = (faceHeight(pose, side) - h) / n;
    return { at: [p[0] + x * t, p[1] + y * t], line: null };
  }
  if (g.kind === "edge") return { at: p, line: [-y / flat, x / flat] };   // in line with the middle of an edge: square to it
  return { at: p, line: [x / flat, y / flat] };
}
/** The way a pick is meant: in line with what has a direction in the board's plane, else on it. */
export const aimMode = (a: Aim): AimMode => (a.line ? "line" : "on");

/** Where a part's spot (now at `now`) goes: onto the aim, or straight across onto its line. */
export function aimed(a: Aim, mode: AimMode, now: Pt): Pt {
  if (mode === "on" || !a.line) return [a.at[0], a.at[1]];
  const k = (now[0] - a.at[0]) * a.line[0] + (now[1] - a.at[1]) * a.line[1];
  return [a.at[0] + a.line[0] * k, a.at[1] + a.line[1] * k];
}

/** The angle nearest to `rot` at which a part stands square to a direction on the board (its own x or y along it). */
export function squareTo(rot: number, line: Pt): number {
  // the footprint's x axis points along (cos rot, −sin rot) on the sheet
  const a = (Math.atan2(-line[1], line[0]) * 180) / Math.PI;
  return turn180(a + 90 * Math.round((rot - a) / 90));
}
export const isSquareTo = (rot: number, line: Pt): boolean => Math.abs(turn180(squareTo(rot, line) - rot)) < 1e-3;

// ---------------------------------------------------------------- dragging

/** A coordinate stopped at a round step (`free`: only rounded to a micrometre). */
export function stopAt(v: number, step: number, free: boolean): number {
  const s = free || !(step > 0) ? 1e-3 : step, n = Math.round(v / s) * s;
  return Math.round(n * 1e6) / 1e6 || 0;
}
/** A turn stopped at 5°, holding on to the quarter turns and the eighths a little longer. */
export function stopTurn(deg: number, free: boolean): number {
  if (free) return turn180(Math.round(deg * 10) / 10);
  const eighth = Math.round(deg / 45) * 45;
  return turn180(Math.abs(deg - eighth) <= 4 ? eighth : Math.round(deg / 5) * 5);
}
