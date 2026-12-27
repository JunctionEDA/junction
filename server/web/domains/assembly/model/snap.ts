// snap.ts — snap on insert and click-to-place, as numbers: which connector of a dragged instance is near which
// connector of the rest, the Fastened mate that would join them, and where a new instance goes for a click.
//
// Pure.  The pointer's part (which connectors are under it, the ghost, the drop) is the editor's: it hands the
// candidates' frames in ASSEMBLY space (connectors/infer.ts gives them in the part's own space; solver/frames.ts
// `frameInWorld` carries them) and gets back what to show and what to commit.
import type { GeomRef, Vec3 } from "../../mechanical/api";
import type { NewMate } from "../document/edits";
import type { MateConnector, Transform } from "../document/format";
import { flipped, frameInWorld, framePose } from "../solver/frames";
import { compose, dot, inverse, len, poseOf, sub, transformOf, type Pose } from "../solver/math";
import type { MateFrame } from "../solver/types";

/** A connector offered for snapping: where it is in assembly space, and what a mate end would store for it. */
export interface SnapConnector { instance: string; ref: GeomRef; frame: MateFrame; /** an explicit connector's id */ connector?: string; /** a part studio's mate connector: preferred over inferred ones */ authored?: boolean }
export interface SnapCandidate {
  /** the connector that stays, and the dragged instance's */
  a: SnapConnector; b: SnapConnector;
  /** how far apart their origins are, mm */
  distance: number;
  /** b's axis is turned round by the mate: two flat faces meet, anything else turns the part the least */
  flip: boolean;
}
export interface SnapOptions { /** how near the two origins must be, mm (default 8) */ radius?: number; /** ids of instances that may not be snapped to (the dragged ones, pattern copies) */ exclude?: ReadonlySet<string> }

const kindRank = (a: SnapConnector, b: SnapConnector): number => {
  const sa = a.frame.surface, sb = b.frame.surface, round = (s?: string) => s === "cylinder" || s === "circle";
  // an authored connector first; then like with like (a pin in a hole, a face on a face)
  return (a.authored || b.authored ? -2 : 0) + (sa === sb || (round(sa) && round(sb)) ? -1 : 0);
};

/** The best pair to snap: a connector of the dragged instance near one of another instance.  null: nothing is near. */
export function findSnap(moving: readonly SnapConnector[], others: readonly SnapConnector[], o: SnapOptions = {}): SnapCandidate | null {
  const radius = o.radius ?? 8;
  let best: SnapCandidate | null = null, score = Infinity;
  for (const b of moving) for (const a of others) {
    if (a.instance === b.instance || o.exclude?.has(a.instance)) continue;
    const distance = len(sub(a.frame.o, b.frame.o));
    if (distance > radius) continue;
    const s = distance + kindRank(a, b) * radius * 0.25;
    if (s < score) { score = s; best = { a, b, distance, flip: snapFlip(a.frame, b.frame) }; }
  }
  return best;
}

/** Whether a Fastened mate should flip b: two flat faces are put face to face; otherwise the way that turns b least. */
export function snapFlip(a: MateFrame, b: MateFrame): boolean {
  if (a.surface === "plane" && b.surface === "plane") return true;
  return dot(a.z, b.z) < 0;
}

/** The Fastened mate a snap makes (document/edits.ts `addMate` takes it). */
export function snapMate(c: SnapCandidate, name: string, mateType = "fastened", params: { [key: string]: number | boolean } = { offset: 0 }): NewMate {
  const end = (x: SnapConnector, flip: boolean): MateConnector => ({ instance: x.instance, ref: x.ref, ...(x.connector ? { connector: x.connector } : {}), ...(flip ? { flip: true } : {}) });
  return { mateType, name, a: end(c.a, false), b: end(c.b, c.flip), params };
}

/** Where the dragged instance stands once snapped (for the ghost): `now` is its placement as the frames were measured. */
export function snapPlacement(c: SnapCandidate, now: readonly number[]): Transform {
  const pose = poseOf(now), local = compose(inverse(pose), framePose(c.flip ? flipped(c.b.frame) : c.b.frame));
  return transformOf(compose(framePose(c.a.frame), inverse(local)));
}

/** A connector frame of an instance in assembly space (what SnapConnector.frame is), from the part's own. */
export const snapFrame = (placement: readonly number[], own: MateFrame): MateFrame => frameInWorld(poseOf(placement), own);

/**
 * Click-to-place: where a new instance goes for a click at `point` (assembly space).  Its box (`bbox`, in its own
 * space: [x0, y0, z0, x1, y1, z1]) is set with the middle of its bottom on the point; with `normal` (the face that
 * was clicked) it stands on that face, its own Z along the normal.
 */
export function clickPlacement(point: Vec3, bbox: readonly number[] | null, normal?: Vec3): Transform {
  const foot: Vec3 = bbox ? [(bbox[0] + bbox[3]) / 2, (bbox[1] + bbox[4]) / 2, bbox[2]] : [0, 0, 0];
  let pose: Pose = { p: [0, 0, 0], q: [0, 0, 0, 1] };
  if (normal && len(normal) > 1e-9) {
    const n = normal.map((v) => v / len(normal)) as Vec3, c = n[2];
    if (c < -1 + 1e-9) pose.q = [1, 0, 0, 0];
    else if (c < 1 - 1e-12) { const ax: Vec3 = [-n[1], n[0], 0], s = Math.sqrt((1 + c) * 2); pose.q = [ax[0] / s, ax[1] / s, 0, s / 2]; }
  }
  const at = compose(pose, { p: [-foot[0], -foot[1], -foot[2]], q: [0, 0, 0, 1] });
  pose = { p: [point[0] + at.p[0], point[1] + at.p[1], point[2] + at.p[2]], q: pose.q };
  return transformOf(pose);
}
