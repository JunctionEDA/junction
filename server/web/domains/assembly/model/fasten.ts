// fasten.ts — a fastener stack in one step.  Pick a hole (or a point on one): this file measures the stack of
// parts the hole runs through (each part's bore, its counterbore or countersink, where the screw's head seats,
// how much there is to clamp, whether the last part is tapped or blind), proposes a standard screw for it (the
// size from the clearance fit of the holes, ISO 273; the length from the grip plus washers and nut, or plus the
// thread engagement in a tapped hole), finds every other hole on the part that has the same stack, and writes
// the edits that insert the screw, the washers and the nut and fasten each to the rim it sits on.
//
// Pure, from the tessellation (the mechanical domain's summarise and the mate connectors of connectors/infer.ts):
// the editor's tool (tools/fasten.ts) and the assistant's `fasten` edit (mcp/fasten.ts) share it.  The hardware
// is the server's standard parts (server/src/models3d/standard.rs: "M3x12 socket head", "M3 washer", "M3 hex nut"),
// whose dimensions are repeated here (HARDWARE) because a length cannot be chosen without the head, the washer
// and the nut.  Metric coarse sizes M1.6 … M24; a hole for an inch screw is reported, not fastened.
//
// How the pieces are mated.  Every piece is fastened to a PART, by the rim of the hole it sits on (a circular
// edge: it follows the part when its thickness changes; the bore's wall when the mesh has no such rim), with the
// mate's offset standing for what lies between (the washer under the head, the washer over the nut).  Connector
// a (the rim) is flipped so that its axis points out of the hole on the head's side; the mate brings the piece's
// own flat face onto it.
import type { BodyMesh, Vec3 } from "../../mechanical/api";
import { HOLE_SERIES, type StdSize } from "../../mechanical/features/_hole-standards";
import { summarise, type GeoInfo } from "../../mechanical/mcp/select";
import { Caster } from "../../mechanical/services/_manufacture";
import { connectorOf } from "../connectors/infer";
import { apply, invert } from "../core/transform";
import type { Transform } from "../document/format";
import { matchingRefs } from "./replicate";

const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const along = (a: Vec3, d: Vec3, s: number): Vec3 => [a[0] + d[0] * s, a[1] + d[1] * s, a[2] + d[2] * s];
const neg = (a: Vec3): Vec3 => [-a[0], -a[1], -a[2]];
const norm = (a: Vec3): Vec3 => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const r3 = (v: number): number => { const x = Math.round(v * 1e3) / 1e3; return Object.is(x, -0) ? 0 : x; };
const v3 = (v: Vec3): Vec3 => [r3(v[0]), r3(v[1]), r3(v[2])];
/** a direction carried by a placement (its rotation only) */
const turn = (t: Transform, d: Vec3): Vec3 => [t[0] * d[0] + t[1] * d[1] + t[2] * d[2], t[4] * d[0] + t[5] * d[1] + t[6] * d[2], t[8] * d[0] + t[9] * d[1] + t[10] * d[2]];

// ---------------------------------------------------------------- the hardware

export type HeadType = "socket" | "button" | "hex" | "flat";
/** One metric size: what the screw's head, a washer and a nut measure (ISO 4762, 7380, 4017, 10642, 7089, 4032). */
export interface Hardware {
  size: string; d: number; pitch: number;
  /** head diameter and height: socket, button, hex (across flats), flat (countersunk; height is its cone's) */
  head: { [h in HeadType]: [number, number] | null };
  /** washer: bore, outside, thickness */
  washer: [number, number, number];
  /** nut: across flats, height */
  nut: [number, number];
}
const hw = (size: string, d: number, pitch: number, dk: number, hex: [number, number], nut: [number, number], washer: [number, number, number], button: [number, number] | null, flat: number | null): Hardware =>
  ({ size, d, pitch, head: { socket: [dk, d], button, hex, flat: flat ? [flat, (flat - d) / 2 + flat * 0.02] : null }, washer, nut });
/** The sizes the server draws (server/src/models3d/standard.rs THREADS, metric). */
export const HARDWARE: Hardware[] = [
  hw("M1.6", 1.6, 0.35, 3, [3.2, 1.1], [3.2, 1.3], [1.7, 4, 0.3], null, null),
  hw("M2", 2, 0.4, 3.8, [4, 1.4], [4, 1.6], [2.2, 5, 0.3], null, null),
  hw("M2.5", 2.5, 0.45, 4.5, [5, 1.7], [5, 2], [2.7, 6, 0.5], null, null),
  hw("M3", 3, 0.5, 5.5, [5.5, 2], [5.5, 2.4], [3.2, 7, 0.5], [5.7, 1.65], 6),
  hw("M4", 4, 0.7, 7, [7, 2.8], [7, 3.2], [4.3, 9, 0.8], [7.6, 2.2], 8),
  hw("M5", 5, 0.8, 8.5, [8, 3.5], [8, 4.7], [5.3, 10, 1], [9.5, 2.75], 10),
  hw("M6", 6, 1, 10, [10, 4], [10, 5.2], [6.4, 12, 1.6], [10.5, 3.3], 12),
  hw("M8", 8, 1.25, 13, [13, 5.3], [13, 6.8], [8.4, 16, 1.6], [14, 4.4], 16),
  hw("M10", 10, 1.5, 16, [16, 6.4], [16, 8.4], [10.5, 20, 2], [17.5, 5.5], 20),
  hw("M12", 12, 1.75, 18, [18, 7.5], [18, 10.8], [13, 24, 2.5], [21, 6.6], 24),
  hw("M14", 14, 2, 21, [21, 8.8], [21, 12.8], [15, 28, 2.5], null, null),
  hw("M16", 16, 2, 24, [24, 10], [24, 14.8], [17, 30, 3], [28, 8.8], 30),
  hw("M20", 20, 2.5, 30, [30, 12.5], [30, 18], [21, 37, 3], null, 36),
  hw("M24", 24, 3, 36, [36, 15], [36, 21.5], [25, 44, 4], null, null),
];
/** The lengths screws are stocked in, millimetres. */
export const STOCK_LENGTHS = [3, 4, 5, 6, 8, 10, 12, 16, 20, 25, 30, 35, 40, 45, 50, 55, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150];
const HEAD_WORDS: { [h in HeadType]: string } = { socket: "socket head", button: "button head", hex: "hex bolt", flat: "flat head" };
const isoSize = (size: string): StdSize | undefined => HOLE_SERIES.iso.sizes.find((s) => s.id === size);

// ---------------------------------------------------------------- measuring the stack

/** A rigid piece that may be in a stack: a part instance's body (or a part inside a sub-assembly), where it stands. */
export interface FastenPart {
  instance: string; name: string; body: string; mesh: BodyMesh;
  /** the piece in assembly space: 12 numbers, the rows of a 3 × 4 matrix */
  transform: Transform;
  /** the threads its Hole features cut (the part studio's thread-attributes), by the wall's face name */
  threads?: { face: string; designation: string; major: number; depth: number | null }[];
  /** fixed in the assembly: the screw is mated to it first */
  fixed?: boolean;
}
export interface StackLayer {
  instance: string; name: string; body: string;
  /** the bore's wall: the narrowest round hole of this part on the axis */
  face: string; diameter: number;
  /** where the part's hole begins and ends, millimetres from the stack's head end along `into` */
  from: number; to: number;
  /** the hole ends inside the part */
  blind: boolean;
  thread?: { designation: string; major: number; depth: number | null };
  cbore?: { diameter: number; depth: number; face: string; at: "head" | "far" };
  csink?: { diameter: number; angle: number; face: string; at: "head" | "far" };
}
export interface FastenStack {
  /** the point of the axis where the stack begins on the head's side, and the way the screw goes in */
  origin: Vec3; into: Vec3;
  layers: StackLayer[];
  /** how far below `origin` the head seats (a counterbore's depth; else 0) */
  seat: number;
  /** from `origin` to where the last part's hole ends */
  length: number;
  /** something round already sits in the hole (a screw, a pin) */
  occupied: boolean;
  notes: string[];
}
export type FastenPick = { point: Vec3; direction?: Vec3 } | { instance: string; face: string; near?: Vec3 };

interface Round { part: FastenPart; face: string; radius: number; hole: boolean; t0: number; t1: number; cone?: { r0: number; r1: number } }

/** The world axis of a round face of a part: a point on it, its direction, where the face begins and ends along it. */
function axisOf(part: FastenPart, g: GeoInfo): { at: Vec3; dir: Vec3; half: number } {
  return { at: apply(part.transform, g.at), dir: norm(turn(part.transform, g.axis as Vec3)), half: (g.length || 0) / 2 };
}
const offAxis = (p: Vec3, o: Vec3, d: Vec3): number => { const v = sub(p, o), t = dot(v, d); return Math.hypot(v[0] - d[0] * t, v[1] - d[1] * t, v[2] - d[2] * t); };

/** A conical face about the axis (a countersink): its radii at its two ends along the axis, or null. */
function coneOn(part: FastenPart, fi: number, o: Vec3, d: Vec3): { t0: number; t1: number; r0: number; r1: number } | null {
  const m = part.mesh, P = m.positions, I = m.indices;
  let t0 = Infinity, t1 = -Infinity, r0 = 0, r1 = 0;
  const pts: [number, number][] = [];
  for (let i = m.faces.start[fi]; i < m.faces.start[fi] + m.faces.count[fi]; i++) {
    const k = I[i] * 3, p = apply(part.transform, [P[k], P[k + 1], P[k + 2]]), t = dot(sub(p, o), d), r = offAxis(p, o, d);
    pts.push([t, r]);
    if (t < t0) { t0 = t; r0 = r; } if (t > t1) { t1 = t; r1 = r; }
  }
  if (pts.length < 6 || t1 - t0 < 1e-3 || Math.abs(r1 - r0) < 1e-3) return null;
  // every point lies on the straight line between the two ends: a cone about this axis
  for (const [t, r] of pts) if (Math.abs(r - (r0 + ((r1 - r0) * (t - t0)) / (t1 - t0))) > 2e-3 * Math.max(1, r0, r1)) return null;
  return { t0, t1, r0, r1 };
}

/** Whether a point is inside a part's solid (rays along x, crossings counted). */
function inside(part: FastenPart, world: Vec3): boolean {
  const local = apply(invert(part.transform), world), c = new Caster(part.mesh, [0.2672612419124244, 0.5345224838248488, 0.8017837257372732]);
  let n = 0, at = local;
  for (let guard = 0; guard < 64; guard++) { const h = c.first(at, 1e-6); if (!h) break; n++; at = along(at, c.dir, h.distance); }
  return n % 2 === 1;
}

/** Measure the stack at a picked hole.  Null (with `why`) when there is no hole there. */
export function measureStack(parts: readonly FastenPart[], pick: FastenPick): { stack: FastenStack | null; why?: string } {
  // the hole that was picked
  let seed: { part: FastenPart; g: GeoInfo } | null = null, hint: Vec3 | null = null;
  if ("instance" in pick) {
    for (const p of parts) if (p.instance === pick.instance) { const g = summarise(p.mesh, "face").find((x) => x.name === pick.face); if (g && g.type === "cylinder" && g.hole && g.axis) { seed = { part: p, g }; break; } }
    if (!seed) return { stack: null, why: "that face is not the wall of a round hole" };
    hint = pick.near || null;
  } else {
    let best = Infinity;
    for (const p of parts) for (const g of summarise(p.mesh, "face")) {
      if (g.type !== "cylinder" || !g.hole || !g.axis || !g.radius) continue;
      const a = axisOf(p, g), off = offAxis(pick.point, a.at, a.dir), t = Math.abs(dot(sub(pick.point, a.at), a.dir));
      if (off > g.radius + 1.5 || t > a.half + 3) continue;
      // the nearest axis; of two coaxial ones, the one the point is beside
      const score = off + Math.max(0, t - a.half) * 0.5 + (pick.direction && Math.abs(dot(pick.direction, a.dir)) < 0.9 ? 100 : 0);
      if (score < best) { best = score; seed = { part: p, g }; }
    }
    if (!seed) return { stack: null, why: "there is no round hole at that point" };
    hint = pick.point;
  }
  const A = axisOf(seed.part, seed.g), o = A.at, d = A.dir;

  // every round face of every part about that axis
  const rounds: Round[] = [];
  for (const p of parts) {
    const faces = summarise(p.mesh, "face");
    let has = false;
    const mine: Round[] = [];
    faces.forEach((g) => {
      if (g.type !== "cylinder" || !g.axis || !g.radius) return;
      const a = axisOf(p, g);
      if (Math.abs(dot(a.dir, d)) < 0.99995 || offAxis(a.at, o, d) > 0.02) return;
      const mid = dot(sub(a.at, o), d);
      mine.push({ part: p, face: g.name, radius: g.radius, hole: !!g.hole, t0: mid - a.half, t1: mid + a.half });
      if (g.hole) has = true;
    });
    if (has) faces.forEach((g, fi) => { if (g.type !== "other") return; const c = coneOn(p, fi, o, d); if (c) mine.push({ part: p, face: g.name, radius: Math.min(c.r0, c.r1), hole: true, t0: c.t0, t1: c.t1, cone: { r0: c.r0, r1: c.r1 } }); });
    rounds.push(...mine);
  }

  // one layer per part (per run of touching hole faces of the part)
  interface Raw { part: FastenPart; t0: number; t1: number; bore: Round; faces: Round[] }
  const raws: Raw[] = [];
  const byPart = new Map<FastenPart, Round[]>();
  for (const r of rounds) if (r.hole) { const l = byPart.get(r.part); if (l) l.push(r); else byPart.set(r.part, [r]); }
  for (const [part, list] of byPart) {
    list.sort((a, b) => a.t0 - b.t0);
    let run: Round[] = [];
    const close = (): void => {
      if (!run.length) return;
      const walls = run.filter((x) => !x.cone);
      if (walls.length) raws.push({ part, t0: Math.min(...run.map((x) => x.t0)), t1: Math.max(...run.map((x) => x.t1)), bore: walls.reduce((a, b) => (b.radius < a.radius - 1e-6 ? b : a)), faces: run });
      run = [];
    };
    for (const r of list) { if (run.length && r.t0 > Math.max(...run.map((x) => x.t1)) + 0.05) close(); run.push(r); }
    close();
  }
  raws.sort((a, b) => a.t0 - b.t0);
  // the run of parts that touch one another and holds the picked hole
  const si = raws.findIndex((r) => r.part === seed!.part && r.faces.some((f) => f.face === seed!.g.name));
  if (si < 0) return { stack: null, why: "the hole could not be measured" };
  let lo = si, hi = si;
  const notes: string[] = [];
  while (lo > 0 && raws[lo].t0 - raws[lo - 1].t1 < 0.25 && raws[lo - 1].t1 - raws[lo].t0 < 0.25) lo--;
  while (hi < raws.length - 1 && raws[hi + 1].t0 - raws[hi].t1 < 0.25 && raws[hi].t1 - raws[hi + 1].t0 < 0.25) hi++;
  const run = raws.slice(lo, hi + 1);
  for (let i = 1; i < run.length; i++) { const gap = run[i].t0 - run[i - 1].t1; if (gap > 1e-3) notes.push(`${run[i - 1].part.name} and ${run[i].part.name} are ${r3(gap)} mm apart at this hole: the screw will draw them together.`); }

  const feature = (r: Raw, side: "low" | "high"): { cbore?: Round; csink?: Round } => {
    const end = side === "low" ? r.t0 : r.t1, out: { cbore?: Round; csink?: Round } = {};
    for (const f of r.faces) {
      const atEnd = side === "low" ? Math.abs(f.t0 - end) < 1e-3 : Math.abs(f.t1 - end) < 1e-3;
      if (!atEnd || f === r.bore) continue;
      if (f.cone) { if (Math.max(f.cone.r0, f.cone.r1) > r.bore.radius + 1e-3) out.csink = f; }
      else if (f.radius > r.bore.radius + 1e-3) out.cbore = f;
    }
    return out;
  };
  const blindAt = (r: Raw, side: "low" | "high"): boolean => inside(r.part, along(o, d, side === "low" ? r.t0 - 0.02 : r.t1 + 0.02));
  const threadOf = (r: Raw): StackLayer["thread"] => { const th = (r.part.threads || []).find((x) => r.faces.some((f) => f.face === x.face)); return th ? { designation: th.designation, major: th.major, depth: th.depth } : undefined; };

  // which end the head is on: a counterbore or a countersink says; a blind or tapped end is the far one; else the way the pick says the screw goes in, or the end the pick is nearer
  const first = run[0], last = run[run.length - 1];
  const lowHead = feature(first, "low"), highHead = feature(last, "high");
  const lowBlind = blindAt(first, "low"), highBlind = blindAt(last, "high");
  let headLow: boolean;
  if (!!(lowHead.cbore || lowHead.csink) !== !!(highHead.cbore || highHead.csink)) headLow = !!(lowHead.cbore || lowHead.csink);
  else if (lowBlind !== highBlind) headLow = highBlind;
  else if (run.length > 1 && !!threadOf(first) !== !!threadOf(last)) headLow = !!threadOf(last);
  else if (run.length > 1 && Math.abs(first.bore.radius - last.bore.radius) > 0.05) headLow = first.bore.radius > last.bore.radius;
  else if ("point" in pick && pick.direction && Math.abs(dot(norm(pick.direction), d)) > 0.5) headLow = dot(pick.direction, d) > 0;
  else if (hint) headLow = Math.abs(dot(sub(hint, o), d) - first.t0) <= Math.abs(dot(sub(hint, o), d) - last.t1);
  else headLow = false;
  if (lowBlind && highBlind) return { stack: null, why: "the hole is closed at both ends" };

  const into: Vec3 = headLow ? d : neg(d), start = headLow ? first.t0 : last.t1;
  const dist = (t: number): number => r3(headLow ? t - start : start - t);
  const ordered = headLow ? run : run.slice().reverse();
  const layers: StackLayer[] = ordered.map((r, i): StackLayer => {
    const headSide: "low" | "high" = headLow ? "low" : "high", farSide: "low" | "high" = headLow ? "high" : "low";
    const a = dist(headLow ? r.t0 : r.t1), b = dist(headLow ? r.t1 : r.t0);
    const layer: StackLayer = { instance: r.part.instance, name: r.part.name, body: r.part.body, face: r.bore.face, diameter: r3(2 * r.bore.radius), from: a, to: b, blind: i === ordered.length - 1 ? (headLow ? highBlind : lowBlind) : false };
    const th = threadOf(r); if (th) layer.thread = th;
    for (const [side, where] of [[headSide, "head"], [farSide, "far"]] as const) {
      const f = feature(r, side);
      if (f.cbore) layer.cbore = { diameter: r3(2 * f.cbore.radius), depth: r3(f.cbore.t1 - f.cbore.t0), face: f.cbore.face, at: where };
      if (f.csink && f.csink.cone) { const c = f.csink.cone; layer.csink = { diameter: r3(2 * Math.max(c.r0, c.r1)), angle: r3((2 * Math.atan(Math.abs(c.r1 - c.r0) / (f.csink.t1 - f.csink.t0)) * 180) / Math.PI), face: f.csink.face, at: where }; }
      if (layer.cbore || layer.csink) break;
    }
    return layer;
  });
  const top = layers[0];
  const occupied = rounds.some((r) => !r.hole && r.radius <= Math.max(...run.map((x) => x.bore.radius)) + 1e-3 && r.t1 > Math.min(...run.map((x) => x.t0)) + 0.05 && r.t0 < Math.max(...run.map((x) => x.t1)) - 0.05);
  return { stack: { origin: v3(along(o, d, start)), into: v3(into), layers, seat: top.cbore && top.cbore.at === "head" ? top.cbore.depth : 0, length: layers[layers.length - 1].to, occupied, notes } };
}

/** The other holes of the first part that carry the same stack: where Fasten puts a screw besides the picked hole. */
export function likeStacks(parts: readonly FastenPart[], stack: FastenStack): FastenStack[] {
  const top = stack.layers[0], part = parts.find((p) => p.instance === top.instance && p.body === top.body);
  if (!part) return [];
  const sign = (s: FastenStack): string => s.layers.map((l) => `${l.instance}|${l.body}|${l.diameter}|${l.from}|${l.to}|${l.blind}|${l.cbore ? l.cbore.diameter + "/" + l.cbore.depth : ""}|${l.csink ? l.csink.diameter : ""}`).join(";");
  const want = sign(stack), out: FastenStack[] = [], seenAt: Vec3[] = [stack.origin];
  for (const ref of matchingRefs(part.mesh, { kind: "face", body: top.body, name: top.face })) {
    const m = measureStack(parts, { instance: top.instance, face: ref.name, near: undefined });
    if (!m.stack) continue;
    let s = m.stack;
    // measured without a hint, the head may have landed on the other end: the same stack read from the far side
    if (dot(s.into, stack.into) < 0) { const again = measureStack(parts, { instance: top.instance, face: ref.name, near: along(s.origin, s.into, s.length + 5) }); if (again.stack) s = again.stack; }
    if (dot(s.into, stack.into) < 0.9999 || sign(s) !== want || s.occupied) continue;
    if (seenAt.some((p) => Math.hypot(p[0] - s.origin[0], p[1] - s.origin[1], p[2] - s.origin[2]) < 1e-3)) continue;
    seenAt.push(s.origin); out.push(s);
  }
  return out;
}

// ---------------------------------------------------------------- choosing the hardware

export interface FastenOptions {
  /** "M3": use this size whatever the hole says */
  size?: string;
  head?: HeadType;
  /** a washer under the head (true unless the head is countersunk or sits in a counterbore) */
  washer?: boolean;
  /** a nut on a hole that goes through (true) and a washer under it (true) */
  nut?: boolean; nut_washer?: boolean;
  /** this length, mm, whatever the stack says */
  length?: number;
  /** thread engagement wanted in a tapped hole, as a multiple of the diameter (1.5) */
  engagement?: number;
}
export interface FastenProposal {
  size: string; fit: string; head: HeadType;
  /** the screw as the catalogue is asked for it: "M3x12 socket head" */
  screw: string; length: number;
  washer: string | null; nut: string | null; nut_washer: string | null;
  /** the last part's hole takes the thread */
  tapped: boolean;
  /** what the screw clamps: from under its head to where the clearance holes end */
  grip: number;
  /** thread in the tapped hole or the nut, mm; and how far the screw's end stands past the nut (negative: short of its far face) */
  engagement: number; protrusion: number | null;
  hardware: Hardware;
  notes: string[];
}

/** The metric size a clearance hole of this diameter is for, and what the fit is called. */
export function sizeForHole(diameter: number): { hw: Hardware; fit: string } | null {
  let best: Hardware | null = null;
  for (const h of HARDWARE) if (h.d <= diameter - 0.05) best = h;
  if (!best) return null;
  const iso = isoSize(best.size), c = iso && iso.clearance;
  let fit = "clearance";
  if (c) fit = diameter < c[0] - 0.02 ? "tighter than a close fit" : diameter < (c[0] + c[1]) / 2 ? "close fit" : diameter <= (c[1] + c[2]) / 2 ? "normal fit" : diameter <= c[2] + 0.05 ? "loose fit" : `looser than a free fit (${c[2]} mm)`;
  return { hw: best, fit };
}
/** The metric size whose tap drill a hole of this diameter is. */
export function sizeForTapDrill(diameter: number): Hardware | null {
  return HARDWARE.find((h) => { const iso = isoSize(h.size); return !!iso && Math.abs(iso.tap - diameter) < 0.06; }) || null;
}

/** Propose the screw, washers and nut for a stack; `why` says why nothing can be proposed. */
export function proposeFastener(stack: FastenStack, o: FastenOptions = {}): { proposal: FastenProposal | null; why?: string } {
  const layers = stack.layers, last = layers[layers.length - 1], top = layers[0], notes: string[] = [...stack.notes];
  // is the last part tapped?  Its Hole feature says so; else a blind end, or a tap drill under clearance holes
  const others = layers.slice(0, -1);
  let tapped = false, hwSize: Hardware | null = null, fit = "";
  const forced = o.size ? HARDWARE.find((h) => h.size.toLowerCase() === String(o.size).toLowerCase().replace(/\s+/g, "")) : null;
  if (o.size && !forced) return { proposal: null, why: `"${o.size}" is not a size the catalogue draws (${HARDWARE.map((h) => h.size).join(", ")})` };
  if (last.thread) {
    tapped = true;
    hwSize = HARDWARE.find((h) => h.size === last.thread!.designation) || HARDWARE.find((h) => Math.abs(h.d - last.thread!.major) < 0.02) || null;
    if (!hwSize && !forced) return { proposal: null, why: `the hole in ${last.name} is tapped ${last.thread.designation}, which is not a metric coarse size the catalogue draws` };
    fit = `tapped ${last.thread.designation}`;
  }
  const clear = (tapped ? others : layers).map((l) => l.diameter);
  if (!tapped && others.length) {
    const s = sizeForHole(Math.min(...others.map((l) => l.diameter)));
    const drill = s && isoSize(s.hw.size);
    if (s && drill && Math.abs(last.diameter - drill.tap) < 0.06) { tapped = true; hwSize = s.hw; fit = `${s.fit}; ${last.name} is drilled ${last.diameter} mm, the tap drill of ${s.hw.size}`; clear.pop(); }
    else if (last.blind) { tapped = true; hwSize = sizeForTapDrill(last.diameter) || (s ? s.hw : null); fit = s ? s.fit : ""; clear.pop(); if (!sizeForTapDrill(last.diameter)) notes.push(`The blind hole in ${last.name} is ${last.diameter} mm, which is no tap drill: it is taken for the thread of ${hwSize ? hwSize.size : "the screw"}.`); }
  } else if (!tapped && last.blind) {
    tapped = true; hwSize = sizeForTapDrill(last.diameter);
    if (!hwSize && !forced) return { proposal: null, why: `the hole in ${last.name} is blind and ${last.diameter} mm wide, which is no metric tap drill: say the size` };
    fit = `tapped (drilled ${last.diameter} mm)`;
  }
  if (!hwSize) {
    const s = sizeForHole(Math.min(...clear));
    if (!s && !forced) return { proposal: null, why: `a ${Math.min(...clear)} mm hole is too small for the smallest screw (M1.6)` };
    if (s) { hwSize = s.hw; fit = s.fit; }
  }
  const h = forced || (hwSize as Hardware);
  if (forced && hwSize && forced !== hwSize) notes.push(`The holes are for ${hwSize.size}; ${forced.size} was asked for.`);
  if (clear.length && Math.min(...clear) < h.d + 0.05) return { proposal: null, why: `an ${h.size} screw does not pass a ${Math.min(...clear)} mm hole` };
  if (/looser|tighter/.test(fit)) notes.push(`The ${Math.min(...clear)} mm hole is ${fit} for ${h.size}.`);

  // the head: countersunk in a countersink, a socket head otherwise (it is what goes down a counterbore)
  const sunk = !!top.csink && top.csink.at === "head", bored = !!top.cbore && top.cbore.at === "head";
  let head: HeadType = o.head || (sunk ? "flat" : "socket");
  if (!h.head[head]) { notes.push(`There is no ${h.size} ${HEAD_WORDS[head]} in the catalogue: a socket head is used.`); head = "socket"; }
  const [dk, k] = h.head[head] as [number, number];
  if (head === "flat" && !sunk) notes.push(`A flat head needs a countersink: the hole in ${top.name} has none, so the head will stand proud.`);
  if (bored && dk > top.cbore!.diameter - 0.05) notes.push(`The ${h.size} ${HEAD_WORDS[head]}'s head (${dk} mm) does not fit the ${top.cbore!.diameter} mm counterbore.`);
  if (bored && head !== "flat" && k > top.cbore!.depth + 0.05) notes.push(`The head (${r3(k)} mm high) stands ${r3(k - top.cbore!.depth)} mm out of the ${top.cbore!.depth} mm counterbore.`);
  const washer = head !== "flat" && !bored && o.washer !== false;
  const nut = !tapped && o.nut !== false, nutWasher = nut && o.nut_washer !== false;
  const hWasher = washer ? h.washer[2] : 0, hNutWasher = nutWasher ? h.washer[2] : 0;

  // lengths.  A flat head is measured over its head (from the surface); the others from under the head.
  const through = tapped ? others[others.length - 1].to : stack.length;
  const grip = r3(through - (head === "flat" ? 0 : stack.seat));
  let length = 0, engagement = 0, protrusion: number | null = null;
  const min = head === "flat" ? k + 1 : 1;
  const stock = STOCK_LENGTHS.filter((l) => l >= min);
  if (typeof o.length === "number" && o.length > 0) length = o.length;
  else if (!tapped) {
    // through the washers and all of the nut
    const need = grip + hWasher + hNutWasher + (nut ? h.nut[1] : 0);
    length = stock.find((l) => l >= need - 1e-6) || Math.ceil(need);
  } else {
    // as near the engagement wanted as the hole allows; never bottoming in a blind hole
    const want = (o.engagement && o.engagement > 0 ? o.engagement : 1.5) * h.d;
    const room = last.thread && last.thread.depth !== null ? Math.min(last.thread.depth, last.to - last.from) : last.to - last.from;
    const most = last.blind ? room - h.pitch : room + 3 * h.pitch, base = grip + hWasher;
    const fits = stock.filter((l) => l - base <= most + 1e-6 && l - base >= Math.min(h.d * 0.8, most) - 1e-6);
    if (fits.length) length = fits.reduce((a, b) => (Math.abs(b - base - want) < Math.abs(a - base - want) - 1e-9 ? b : a));
    else { const shorter = stock.filter((l) => l - base <= most + 1e-6); length = shorter.length ? shorter[shorter.length - 1] : stock[0]; }
  }
  const beyond = length - (grip + hWasher);   // screw past the clearance parts
  if (tapped) {
    const room = last.to - last.from;
    engagement = r3(Math.max(0, Math.min(beyond, room)));
    if (last.blind && beyond > room - 1e-6) notes.push(`An ${h.size}x${length} bottoms in the ${r3(room)} mm deep hole of ${last.name}.`);
    if (engagement < h.d - 1e-6) notes.push(`Only ${engagement} mm of thread engages in ${last.name}: under one diameter (${h.d} mm).`);
  } else if (nut) {
    protrusion = r3(beyond - hNutWasher - h.nut[1]);
    engagement = r3(Math.max(0, Math.min(h.nut[1], beyond - hNutWasher)));
    if (protrusion < -1e-6) notes.push(`An ${h.size}x${length} ends ${r3(-protrusion)} mm short of the nut's far face: ${engagement} of its ${h.nut[1]} mm engage.`);
  } else { protrusion = r3(beyond); notes.push(`The hole goes through and there is no nut: nothing holds the ${h.size} screw.`); }
  const lenText = String(r3(length));
  return {
    proposal: {
      size: h.size, fit, head, screw: `${h.size}x${lenText} ${HEAD_WORDS[head]}`, length, washer: washer ? `${h.size} washer` : null, nut: nut ? `${h.size} hex nut` : null, nut_washer: nutWasher ? `${h.size} washer` : null,
      tapped, grip, engagement, protrusion, hardware: h, notes,
    },
  };
}

// ---------------------------------------------------------------- the edits

/** A circular edge of a part about the stack's axis at a distance from its origin: the rim a piece sits on. */
function rimAt(part: FastenPart, stack: FastenStack, at: number, radius: number): { kind: "edge" | "face"; name: string; z: Vec3; o: Vec3 } | null {
  let best: { name: string; err: number } | null = null;
  for (const e of summarise(part.mesh, "edge")) {
    if (e.type !== "circle" || !e.radius || e.seam) continue;
    const c = apply(part.transform, e.at);
    if (offAxis(c, stack.origin, stack.into) > 0.02 || Math.abs(dot(sub(c, stack.origin), stack.into) - at) > 2e-3) continue;
    const err = Math.abs(e.radius - radius);
    if (!best || err < best.err) best = { name: e.name, err };
  }
  if (!best || best.err > 0.02) return null;
  const f = connectorOf(part.mesh, { kind: "edge", name: best.name });
  return f ? { kind: "edge", name: best.name, z: norm(turn(part.transform, f.z)), o: apply(part.transform, f.o) } : null;
}

export interface FastenPiece {
  what: "screw" | "washer" | "nut" | "nut_washer"; standard: string; ref: string; at: Vec3;
  /** where the piece stands: its +Z along the way out of the hole, its origin at `at` */
  transform: Transform;
  /** the mate, for an editor that writes it itself: the rim it sits on (connector a, with its body), the height above the piece's origin of the round edge of its own that goes there, and the offset */
  on: { instance: string; body: string; kind: "edge" | "face"; name: string; flip: boolean }; zl: number; offset: number;
}
export interface FastenPlan {
  /** edits for cad_edit_assembly's planner (mcp/model.ts): inserts of standard parts and fastened mates */
  edits: { [key: string]: unknown }[];
  pieces: FastenPiece[];
  /** where each screw's head seats */
  sites: Vec3[];
  problems: string[];
}

/**
 * The edits that put the proposal's hardware into each stack.  `tag` keeps the "$ref" names of several fasten
 * edits of one call apart.  With `existing` (the editor has already placed the pieces: one entry per piece, in the
 * order of a plan made without it) there are no inserts, only the mates, on those instances where they stand.
 */
export function planFasten(parts: readonly FastenPart[], stacks: readonly FastenStack[], p: FastenProposal, tag = "f", existing?: readonly { instance: string; transform: Transform }[]): FastenPlan {
  const edits: FastenPlan["edits"] = [], pieces: FastenPiece[] = [], sites: Vec3[] = [], problems: string[] = [];
  const h = p.hardware, hWasher = p.washer ? h.washer[2] : 0, hNutWasher = p.nut_washer ? h.washer[2] : 0;
  stacks.forEach((stack, si) => {
    const up = neg(stack.into), layers = stack.layers, top = layers[0], last = p.tapped ? layers[layers.length - 2] : layers[layers.length - 1];
    const partOf = (l: StackLayer): FastenPart | undefined => parts.find((x) => x.instance === l.instance && x.body === l.body);
    const topPart = partOf(top), lastPart = last ? partOf(last) : undefined;
    if (!topPart || (p.nut && !lastPart)) { problems.push("a part of the stack is no longer there"); return; }
    // the rotation that stands a piece drawn along +Z along the way out of the hole
    const z: Vec3 = [0, 0, 1], c = dot(z, up);
    const px = norm(cross(Math.abs(up[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0], up)), py = cross(up, px);
    const rotate = c > 1 - 1e-9 ? null : c < -1 + 1e-9 ? { axis: [1, 0, 0], angle: 180 } : { axis: v3(norm(cross(z, up))), angle: r3((Math.acos(Math.max(-1, Math.min(1, c))) * 180) / Math.PI) };
    /** connector a: the rim at `at` of a part (the bore's wall when the mesh has no rim there), its axis pointing out on the head's side */
    const seatOn = (part: FastenPart, layer: StackLayer, at: number, radius: number): { a: { [k: string]: unknown }; base: number; body: string } => {
      const rim = rimAt(part, stack, at, radius);
      if (rim) return { a: { instance: part.instance, ref: { kind: "edge", name: rim.name }, ...(dot(rim.z, up) < 0 ? { flip: true } : {}) }, base: 0, body: part.body };
      const f = connectorOf(part.mesh, { kind: "face", name: layer.face });
      const fz = f ? norm(turn(part.transform, f.z)) : up, fo = f ? apply(part.transform, f.o) : stack.origin;
      // the wall's connector is the middle of its axis: the offset carries the piece from there to the seat
      return { a: { instance: part.instance, ref: { kind: "face", name: layer.face }, ...(dot(fz, up) < 0 ? { flip: true } : {}) }, base: dot(sub(along(stack.origin, stack.into, at), fo), up), body: part.body };
    };
    /**
     * One piece: inserted standing along the way out and fastened by a round edge of its own in the plane it seats
     * on, `zl` above its origin as the catalogue draws it (the shank's edge under a head, a washer's or a nut's
     * bore).  A round edge's connector is its exact centre with its axis along the piece's +Z, which the mate lays
     * along the rim's axis out of the hole; a flat face's connector is only the middle of its mesh.
     */
    const put = (what: FastenPiece["what"], standard: string, at: Vec3, a: { a: { [k: string]: unknown }; base: number; body: string }, offset: number, zl: number): void => {
      const ref = `${tag}${si + 1}${what}`, n = pieces.length, have = existing ? existing[n] : undefined;
      let b: { [k: string]: unknown };
      if (have) b = { instance: have.instance, edge: { type: "circle", nearest: v3(apply(have.transform, [0, 0, zl])) }, flip: false };
      else {
        edits.push({ op: "insert", standard, ref, at: v3(at), ...(rotate ? { rotate } : {}) });
        b = { instance: `$${ref}`, edge: { type: "circle", nearest: v3(along(at, up, zl)) }, flip: false };
      }
      edits.push({ op: "mate", type: "fastened", a: a.a, b, params: { offset: r3(a.base + offset) } });
      const ar = a.a.ref as { kind: "edge" | "face"; name: string };
      pieces.push({
        what, standard, ref, at: v3(at), transform: c > 1 - 1e-9 ? [1, 0, 0, at[0], 0, 1, 0, at[1], 0, 0, 1, at[2]] : [px[0], py[0], up[0], at[0], px[1], py[1], up[1], at[1], px[2], py[2], up[2], at[2]],
        on: { instance: String(a.a.instance), body: a.body, kind: ar.kind, name: ar.name, flip: a.a.flip === true }, zl, offset: r3(a.base + offset),
      });
    };
    // the head's side: the top surface, the counterbore's floor, or for a flat head the surface it lies flush with
    const flat = p.head === "flat";
    const seatAt = flat ? 0 : stack.seat, seatPoint = along(stack.origin, stack.into, seatAt);
    const boreR = top.diameter / 2;
    const headRim = seatOn(topPart, top, seatAt, flat && top.csink ? top.csink.diameter / 2 : boreR);
    if (p.washer) put("washer", p.washer, seatPoint, headRim, 0, 0);
    // a socket, button or hex screw seats on the flat under its head (which looks down the hole); a flat head by its top
    if (flat) put("screw", p.screw, seatPoint, headRim, 0, 0);
    else put("screw", p.screw, along(seatPoint, up, hWasher), headRim, hWasher, 0);
    sites.push(v3(seatPoint));
    if (p.nut && last && lastPart) {
      const exit = along(stack.origin, stack.into, last.to);
      const farRim = seatOn(lastPart, last, last.to, last.cbore && last.cbore.at === "far" ? last.cbore.diameter / 2 : last.csink && last.csink.at === "far" ? last.csink.diameter / 2 : last.diameter / 2);
      if (p.nut_washer) put("nut_washer", p.nut_washer, along(exit, stack.into, hNutWasher), farRim, 0, hNutWasher);
      put("nut", p.nut, along(exit, stack.into, hNutWasher + h.nut[1]), farRim, -hNutWasher, h.nut[1]);
    }
  });
  return { edits, pieces, sites, problems };
}

// ---------------------------------------------------------------- holes where there are none

export interface HoleOffer {
  instance: string; name: string; body: string;
  /** where the hole starts on this part and which way it drills, in the PART's own space */
  at: Vec3; direction: Vec3;
  /** the flat face the hole starts on */
  face: string | null;
  /** how much of the part the line crosses */
  thickness: number;
  fit: "normal" | "tapped";
  /** edits for cad_edit_features on the part's studio: a reference point at the place and a Hole feature on it */
  edits: { [key: string]: unknown }[];
}

/**
 * Matching holes for parts that have none: along the line through `point` in `direction`, a clearance hole in
 * every part the line crosses but the last, which is tapped (or a clearance hole too, for a nut).  The edits are
 * for each part's own part studio, positioned by the picked point.
 */
export function offerHoles(parts: readonly FastenPart[], point: Vec3, direction: Vec3, size: string, o: { tapped?: boolean; head?: "simple" | "cbore" | "csink" } = {}): { offers: HoleOffer[]; why?: string } {
  const h = HARDWARE.find((x) => x.size.toLowerCase() === size.toLowerCase());
  if (!h || !isoSize(h.size)) return { offers: [], why: `"${size}" is not a metric size (${HARDWARE.map((x) => x.size).join(", ")})` };
  const d = norm(direction), crossed: { part: FastenPart; t0: number; t1: number; face: string | null; local: Vec3; ldir: Vec3 }[] = [];
  for (const part of parts) {
    const inv = invert(part.transform), lp = apply(inv, along(point, d, -1000)), ld = norm(turn(inv, d));
    const c = new Caster(part.mesh, ld);
    const hits: { t: number; tri: number }[] = [];
    let at = lp, run = 0;
    for (let guard = 0; guard < 64; guard++) { const x = c.first(at, 1e-6); if (!x) break; run += x.distance; hits.push({ t: run - 1000, tri: x.tri }); at = along(at, ld, x.distance); }
    if (hits.length < 2 || hits.length % 2) continue;
    // the first stretch of material on the line
    const faceOfTri = (tri: number): string | null => { const m = part.mesh; for (let f = 0; f < m.faces.names.length; f++) if (tri * 3 >= m.faces.start[f] && tri * 3 < m.faces.start[f] + m.faces.count[f]) return m.faces.names[f]; return null; };
    const fname = faceOfTri(hits[0].tri), g = fname ? summarise(part.mesh, "face").find((x) => x.name === fname) : null;
    crossed.push({ part, t0: hits[0].t, t1: hits[hits.length - 1].t, face: g && g.type === "plane" ? fname : null, local: along(lp, ld, hits[0].t + 1000), ldir: ld });
  }
  if (!crossed.length) return { offers: [], why: "no part lies on that line" };
  crossed.sort((a, b) => a.t0 - b.t0);
  const tapLast = o.tapped !== false && crossed.length > 1;
  const offers = crossed.map((c, i): HoleOffer => {
    const tap = tapLast && i === crossed.length - 1, id = `fasten_pt_${i + 1}`;
    const params: { [k: string]: unknown } = {
      locations: [{ kind: "datum", feature: `$${id}` }], ...(c.face ? { direction: { kind: "face", body: c.part.body, name: c.face } } : {}), startFrom: "part",
      holeType: i === 0 && o.head ? o.head : "simple", series: "iso", standard: h.size, fit: tap ? "tapped" : "normal", endType: "through",
    };
    return {
      instance: c.part.instance, name: c.part.name, body: c.part.body, at: v3(c.local), direction: v3(c.ldir), face: c.face, thickness: r3(c.t1 - c.t0), fit: tap ? "tapped" : "normal",
      edits: [{ op: "add", type: "point", ref: id, name: `${h.size} hole place`, params: { method: "coordinates", x: r3(c.local[0]), y: r3(c.local[1]), z: r3(c.local[2]) } }, { op: "add", type: "hole", name: `${h.size} ${tap ? "tapped" : "clearance"} hole`, params }],
    };
  });
  return { offers };
}
