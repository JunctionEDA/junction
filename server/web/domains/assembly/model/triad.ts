// triad.ts — the manipulator's arithmetic: a typed distance or angle, the plane handles, Move to origin, Align.
// Pure: the handles and the pointer are the viewport's; these give the placement to hand the solver as a goal
// (ui dragStep takes a target placement) or to commit.
import type { Vec3 } from "../../mechanical/api";
import type { Transform } from "../document/format";
import { add, addScaled, compose, cross, dot, len, poseOf, qaxis, qmul, qnorm, qrot, sub, transformOf, unit, type Pose } from "../solver/math";

/** Where the triad stands: an origin and three unit axes in assembly space (the instance's own, or a connector's). */
export interface TriadFrame { o: Vec3; x: Vec3; y: Vec3; z: Vec3 }
export type TriadAxis = "x" | "y" | "z";

/** The triad of an instance: at `centre` (in the instance's own space; its origin when absent), along its own axes. */
export function triadOf(placement: readonly number[], centre?: Vec3): TriadFrame {
  const p = poseOf(placement);
  return { o: centre ? add(p.p, qrot(p.q, centre)) : p.p, x: qrot(p.q, [1, 0, 0]), y: qrot(p.q, [0, 1, 0]), z: qrot(p.q, [0, 0, 1]) };
}

/** A typed distance: the placement moved `mm` along a triad axis. */
export function moveAlong(placement: readonly number[], t: TriadFrame, axis: TriadAxis, mm: number): Transform {
  const p = poseOf(placement);
  return transformOf({ p: addScaled(p.p, t[axis], mm), q: p.q });
}
/** A plane handle moved by typed amounts: `du`, `dv` along the two axes of the plane whose normal is `normal`. */
export function moveInPlane(placement: readonly number[], t: TriadFrame, normal: TriadAxis, du: number, dv: number): Transform {
  const [u, v] = normal === "x" ? [t.y, t.z] : normal === "y" ? [t.z, t.x] : [t.x, t.y];
  const p = poseOf(placement);
  return transformOf({ p: addScaled(addScaled(p.p, u, du), v, dv), q: p.q });
}
/** A typed angle: the placement turned `degrees` about a triad axis through the triad's origin. */
export function turnAbout(placement: readonly number[], t: TriadFrame, axis: TriadAxis, degrees: number): Transform {
  const p = poseOf(placement), q = qaxis(unit(t[axis]), (degrees * Math.PI) / 180);
  return transformOf({ p: add(t.o, qrot(q, sub(p.p, t.o))), q: qnorm(qmul(q, p.q)) });
}
/** Move to origin: the triad's origin goes to the assembly's (or to `to`); with `align`, its axes onto the assembly's. */
export function moveToOrigin(placement: readonly number[], t: TriadFrame, align = false, to: Vec3 = [0, 0, 0]): Transform {
  const p = poseOf(placement);
  if (!align) return transformOf({ p: add(p.p, sub(to, t.o)), q: p.q });
  // the rotation that takes the triad's axes onto the world's is the inverse of the one that made them
  const m: Pose = { p: t.o, q: poseOf([t.x[0], t.y[0], t.z[0], 0, t.x[1], t.y[1], t.z[1], 0, t.x[2], t.y[2], t.z[2], 0]).q };
  const back: Pose = { p: [0, 0, 0], q: [-m.q[0], -m.q[1], -m.q[2], m.q[3]] };
  const local = compose({ p: qrot(back.q, [-m.p[0], -m.p[1], -m.p[2]]), q: back.q }, p);
  return transformOf({ p: add(to, local.p), q: local.q });
}
/** Align with: the triad axis `axis` turned onto the direction `onto` by the smallest turn, about the triad's origin. */
export function alignAxis(placement: readonly number[], t: TriadFrame, axis: TriadAxis, onto: Vec3): Transform {
  const from = unit(t[axis]), to = unit(onto), c = dot(from, to);
  let ax = cross(from, to);
  if (len(ax) < 1e-9) { if (c > 0) return placement.slice() as Transform; ax = cross(from, Math.abs(from[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]); }
  const p = poseOf(placement), q = qaxis(unit(ax), Math.atan2(len(cross(from, to)), c));
  return transformOf({ p: add(t.o, qrot(q, sub(p.p, t.o))), q: qnorm(qmul(q, p.q)) });
}

/** Where a pointer ray meets a triad plane handle: the point of the plane through the triad's origin, or null when the ray runs along it. */
export function rayOnPlane(origin: Vec3, dir: Vec3, t: TriadFrame, normal: TriadAxis): Vec3 | null {
  const n = t[normal], d = dot(dir, n);
  if (Math.abs(d) < 1e-9) return null;
  return addScaled(origin, dir, dot(sub(t.o, origin), n) / d);
}
/** A drag of a plane handle: the placement moved by the pointer's travel in the plane, in steps of `snap` mm when given. */
export function dragInPlane(placement: readonly number[], t: TriadFrame, normal: TriadAxis, from: Vec3, to: Vec3, snap = 0): { transform: Transform; du: number; dv: number } {
  const [u, v] = normal === "x" ? [t.y, t.z] : normal === "y" ? [t.z, t.x] : [t.x, t.y];
  const d = sub(to, from), round = (x: number) => (snap > 0 ? Math.round(x / snap) * snap : x);
  const du = round(dot(d, u)), dv = round(dot(d, v));
  return { transform: moveInPlane(placement, t, normal, du, dv), du, dv };
}

/** "12.5", "12,5 mm", "1/4 in", "90°", "-45 deg": a typed value in millimetres or degrees; null when it is neither. */
export function parseTyped(text: string, unit_: "mm" | "deg"): number | null {
  const m = /^\s*([-+]?\d*[.,]?\d+(?:\s*\/\s*\d+)?)\s*(mm|cm|m|in|"|°|deg|rad)?\s*$/i.exec(text);
  if (!m) return null;
  const frac = m[1].replace(",", ".").split("/"), n = frac.length === 2 ? parseFloat(frac[0]) / parseFloat(frac[1]) : parseFloat(frac[0]);
  if (!Number.isFinite(n)) return null;
  const u = (m[2] || "").toLowerCase();
  if (unit_ === "mm") return u === "cm" ? n * 10 : u === "m" ? n * 1000 : u === "in" || u === '"' ? n * 25.4 : u === "" || u === "mm" ? n : null;
  return u === "rad" ? (n * 180) / Math.PI : u === "" || u === "°" || u === "deg" ? n : null;
}
