// ops.ts — the sketch tools that change what is drawn: fillet, chamfer, trim, extend, split, offset, mirror, a
// slot round a line or an arc.  Each is a
// function on a `Draft` (sketch/model.ts) that returns null when it did its work, or a sentence saying why it
// could not.  They add the constraints that keep the result what it was meant to be (a fillet stays tangent,
// a trimmed end stays on the curve that cut it, a mirror stays a mirror).  Pure: no pointer, no solver.
import type { Vec2 } from "../core/geometry";
import type { SketchData, SketchEntity } from "./format";
import { endsOf } from "./curves";
import { curvesAt, nearestOn } from "./infer";
import type { Draft } from "./model";
import { isPattern } from "./pattern";
import { ORIGIN, arcSweep, dist, lineMeet, mapPoints, pointAt, pointsOf, resolve, resolveEntity, type Resolved } from "./refs";

const TOL = 1e-7;
const TAU = Math.PI * 2;
type Curve = Exclude<Resolved, { kind: "point" | "curve" }>;

const sub = (a: Vec2, b: Vec2): Vec2 => [a[0] - b[0], a[1] - b[1]];
const unit = (v: Vec2): Vec2 => { const l = Math.hypot(v[0], v[1]) || 1; return [v[0] / l, v[1] / l]; };

// ---------------------------------------------------------------- where curves meet
/** Where the carriers of two curves meet: the infinite lines, the whole circles. */
export function carriersMeet(p: Curve, q: Curve): Vec2[] {
  if (p.kind === "line" && q.kind === "line") { const x = lineMeet(p.a, p.b, q.a, q.b); return x ? [x] : []; }
  if (p.kind !== "line" && q.kind !== "line") {
    const dx = q.c[0] - p.c[0], dy = q.c[1] - p.c[1], d = Math.hypot(dx, dy);
    if (d < TOL || d > p.r + q.r + TOL || d < Math.abs(p.r - q.r) - TOL) return [];
    const a = (d * d + p.r * p.r - q.r * q.r) / (2 * d), h2 = p.r * p.r - a * a;
    const mx = p.c[0] + (dx * a) / d, my = p.c[1] + (dy * a) / d;
    if (h2 <= TOL) return [[mx, my]];
    const h = Math.sqrt(h2);
    return [[mx - (dy * h) / d, my + (dx * h) / d], [mx + (dy * h) / d, my - (dx * h) / d]];
  }
  const line = (p.kind === "line" ? p : q) as Extract<Curve, { kind: "line" }>, circ = (p.kind === "line" ? q : p) as Exclude<Curve, { kind: "line" }>;
  const u = unit(sub(line.b, line.a));
  const s = (circ.c[0] - line.a[0]) * u[0] + (circ.c[1] - line.a[1]) * u[1];
  const f: Vec2 = [line.a[0] + u[0] * s, line.a[1] + u[1] * s], off = dist(circ.c, f);
  if (off > circ.r + TOL) return [];
  const h2 = circ.r * circ.r - off * off;
  if (h2 <= TOL) return [f];
  const h = Math.sqrt(h2);
  return [[f[0] - u[0] * h, f[1] - u[1] * h], [f[0] + u[0] * h, f[1] + u[1] * h]];
}

/** The start and end of a curve's own parameter: 0…1 along a line, the angles of an arc, 0…2π round a circle. */
function extent(k: Curve): [number, number] {
  if (k.kind === "line") return [0, 1];
  if (k.kind === "circle") return [0, TAU];
  const { a0, a1 } = arcSweep(k.c, k.s, k.en);
  return [a0, a1];
}
/** The parameter of a point on a curve's carrier (not limited to the curve's extent, but brought near it for an arc). */
export function paramOf(k: Curve, p: Vec2): number {
  if (k.kind === "line") { const d = sub(k.b, k.a), l2 = d[0] * d[0] + d[1] * d[1] || 1; return ((p[0] - k.a[0]) * d[0] + (p[1] - k.a[1]) * d[1]) / l2; }
  const [a0] = extent(k);
  let t = Math.atan2(p[1] - k.c[1], p[0] - k.c[0]);
  while (t < a0 - 1e-9) t += TAU; while (t >= a0 + TAU - 1e-9) t -= TAU;
  return t;
}
export function pointOn(k: Curve, t: number): Vec2 {
  return k.kind === "line" ? [k.a[0] + (k.b[0] - k.a[0]) * t, k.a[1] + (k.b[1] - k.a[1]) * t] : [k.c[0] + k.r * Math.cos(t), k.c[1] + k.r * Math.sin(t)];
}
/** Whether a parameter lies on the curve itself (ends included, within tolerance). */
function within(k: Curve, t: number): boolean {
  const [lo, hi] = extent(k), slack = TOL / (k.kind === "line" ? dist(k.a, k.b) || 1 : k.r);
  return t >= lo - slack && t <= hi + slack;
}

interface Cut { t: number; p: Vec2; by: string }
/** Where other curves cross this one (within both extents unless `carrier`), sorted along it. */
function cuts(data: SketchData, id: string, k: Curve, carrier = false): Cut[] {
  const out: Cut[] = [];
  for (const other of Object.keys(data.entities)) {
    if (other === id) continue;
    const o = resolveEntity(data, other); if (!o || o.kind === "point" || o.kind === "curve") continue;
    for (const p of carriersMeet(k, o)) {
      if (!within(o, paramOf(o, p))) continue;
      const t = paramOf(k, p);
      if (!carrier && !within(k, t)) continue;
      out.push({ t, p, by: other });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/** The point of the draft at a place: an existing one when there is one there, else a new one tied to the curve it lies on. */
function pointAtCut(d: Draft, cut: Cut): string {
  for (const [id, e] of Object.entries(d.data.entities)) if (e.type === "point" && Math.hypot(e.x - cut.p[0], e.y - cut.p[1]) < 1e-6 && pointsOf(d.data.entities[cut.by]).includes(id)) return id;
  const id = d.point(cut.p);
  d.constrain("coincident", [id, cut.by]);
  return id;
}
/** Delete a point if no curve uses it any more (with the constraints that named it). */
function dropIfLoose(d: Draft, point: string): void {
  if (!d.data.entities[point]) return;
  if (Object.values(d.data.entities).some((e) => pointsOf(e).includes(point))) return;
  d.remove([point]);
}

/** Why a curve that follows the model cannot be cut about: it would be put back whole on the next rebuild. */
const followsModel = (d: Pick<Draft, "data">, id: string): string | null => (d.data.entities[id]?.projected === true ? "That curve follows the model, so it cannot be cut or lengthened. Make it construction and draw over it, or delete it." : null);

// ---------------------------------------------------------------- trim
/** Remove the stretch of a curve under `click`, up to the curves that cross it on either side. */
export function trim(d: Draft, id: string, click: Vec2): string | null {
  const k = resolveEntity(d.data, id);
  if (!k || k.kind === "point") return "Click a curve to trim.";
  { const why = followsModel(d, id); if (why) return why; }
  if (k.kind === "curve") return "Trim works on lines, arcs and circles.";
  const e = d.data.entities[id];
  const [lo, hi] = extent(k), tc = paramOf(k, click);
  const eps = TOL * 10 / (k.kind === "line" ? dist(k.a, k.b) || 1 : k.r);
  const all = cuts(d.data, id, k).filter((c) => k.kind === "circle" || (c.t > lo + eps && c.t < hi - eps));

  if (k.kind === "circle") {
    const u = all.filter((c, i) => i === 0 || c.t - all[i - 1].t > eps);
    if (u.length < 2) { d.remove([id]); return null; }
    // the stretch from u[i] round to u[i+1] that holds the click goes; the rest is an arc from its end to its start
    let i = u.findIndex((c, j) => { const next = j + 1 < u.length ? u[j + 1].t : u[0].t + TAU; const t = tc < c.t ? tc + TAU : tc; return t >= c.t && t <= next; });
    if (i < 0) i = u.length - 1;
    const from = u[(i + 1) % u.length], to = u[i];
    d.set(id, { type: "arc", center: (e as { center: string }).center, start: pointAtCut(d, from), end: pointAtCut(d, to), ...(e.construction ? { construction: true } : {}) });
    return null;
  }

  const below = all.filter((c) => c.t < tc).pop(), above = all.find((c) => c.t > tc);
  if (!below && !above) { d.remove([id]); return null; }
  const startKey = k.kind === "line" ? "a" : "start", endKey = k.kind === "line" ? "b" : "end";
  const ent = e as unknown as { [key: string]: string };
  const oldStart = ent[startKey], oldEnd = ent[endKey];
  if (below && above) {
    // the middle goes: this curve keeps the first part, a new curve is the last part
    const p1 = pointAtCut(d, below), p2 = pointAtCut(d, above);
    d.set(id, { ...e, [endKey]: p1 } as SketchEntity);
    if (k.kind === "line") d.line(p2, oldEnd, !!e.construction); else d.arc(k.e.center, p2, oldEnd, !!e.construction);
    return null;
  }
  if (below) { d.set(id, { ...e, [endKey]: pointAtCut(d, below) } as SketchEntity); dropIfLoose(d, oldEnd); }
  else { d.set(id, { ...e, [startKey]: pointAtCut(d, above!) } as SketchEntity); dropIfLoose(d, oldStart); }
  return null;
}

// ---------------------------------------------------------------- split
/**
 * Split a line or an arc in two where `click` is nearest it: the two halves share a new point there, a line's
 * halves stay in line and an arc's on one circle (they share its centre).
 */
export function split(d: Draft, id: string, click: Vec2): string | null {
  const k = resolveEntity(d.data, id);
  if (!k || (k.kind !== "line" && k.kind !== "arc")) return "Click a line or an arc to split it.";
  { const why = followsModel(d, id); if (why) return why; }
  const [lo, hi] = extent(k), t = paramOf(k, click);
  const eps = (hi - lo) * 1e-6;
  if (!(t > lo + eps && t < hi - eps)) return "Click inside the curve, away from its ends.";
  const e = d.data.entities[id] as unknown as { [key: string]: string } & SketchEntity;
  const at = d.point(pointOn(k, t));
  let other: string;
  if (k.kind === "line") {
    const end = e.b as string;
    d.set(id, { ...e, b: at } as SketchEntity);
    other = d.line(at, end, !!e.construction);
    d.constrain("collinear", [id, other]);
  } else {
    const end = e.end as string;
    d.set(id, { ...e, end: at } as SketchEntity);
    other = d.arc(k.e.center, at, end, !!e.construction);
  }
  // what held the far end of the curve now holds the far end of its second half
  for (const [cid, c] of Object.entries(d.data.constraints)) {
    if (!(c.refs || []).some((r) => r.entity === id && r.at === "end")) continue;
    d.data.constraints[cid] = { ...c, refs: c.refs.map((r) => (r.entity === id && r.at === "end" ? { ...r, entity: other } : r)) };
  }
  return null;
}

// ---------------------------------------------------------------- extend
/** Lengthen the end of a line or arc nearest `click` to the next curve it would meet. */
export function extend(d: Draft, id: string, click: Vec2): string | null {
  const k = resolveEntity(d.data, id);
  if (!k || k.kind === "point" || k.kind === "circle" || k.kind === "curve") return "Click near the end of a line or an arc to extend it.";
  { const why = followsModel(d, id); if (why) return why; }
  const e = d.data.entities[id] as unknown as { [key: string]: string };
  const [lo, hi] = extent(k);
  const atEnd = k.kind === "line" ? dist(click, k.b) < dist(click, k.a) : dist(click, k.en) < dist(click, k.s);
  const eps = TOL * 10 / (k.kind === "line" ? dist(k.a, k.b) || 1 : k.r);
  const beyond = cuts(d.data, id, k, true).filter((c) => {
    if (k.kind === "line") return atEnd ? c.t > hi + eps : c.t < lo - eps;
    // round the circle past the end (or back past the start), short of coming all the way round
    return c.t > hi + eps && c.t < lo + TAU - eps;
  });
  if (!beyond.length) return "Nothing lies beyond that end to extend to.";
  const target = k.kind === "line" ? (atEnd ? beyond[0] : beyond[beyond.length - 1]) : atEnd ? beyond[0] : beyond[beyond.length - 1];
  const key = k.kind === "line" ? (atEnd ? "b" : "a") : atEnd ? "end" : "start";
  const old = e[key], p = pointAtCut(d, target);
  d.set(id, { ...(e as unknown as SketchEntity), [key]: p } as SketchEntity);
  dropIfLoose(d, old);
  return null;
}

// ---------------------------------------------------------------- corners
/** One of the two curves that make a corner: its far end, and the way it leaves the corner. */
interface Side { id: string; k: Extract<Curve, { kind: "line" | "arc" }>; far: string; u: Vec2 }
interface Corner { at: string; p: Vec2; sides: [Side, Side]; /** other points held on the corner by a coincident constraint, and those constraints */ twins: string[]; ties: string[] }

/**
 * The corner at a point: the two lines (or arcs) that end there, or why it is none.  Construction lines that end
 * there too are left out when two drawn curves do (the diagonal of a centre rectangle), and two ends that are held
 * together by a constraint are one corner.  Changes nothing: `oneCorner` makes the two ends one point.
 */
function cornerAt(d: Pick<Draft, "data">, at: string, arcs: boolean): Corner | string {
  const data = d.data, none = `Click a corner where two ${arcs ? "lines or arcs" : "lines"} meet.`;
  const p = at === ORIGIN ? null : pointAt(data, at); if (!p) return none;
  const twins: string[] = [], ties: string[] = [];
  for (const [id, c] of Object.entries(data.constraints)) {
    if (c.type !== "coincident" || c.refs.length !== 2) continue;
    const [q, r] = c.refs.map((x) => resolve(data, x)); if (!q || !r || q.kind !== "point" || r.kind !== "point") continue;
    const other = q.id === at ? r.id : r.id === at ? q.id : null;
    if (other && other !== ORIGIN && other !== at) { twins.push(other); ties.push(id); }
  }
  const ends = [at, ...twins], here = ends.flatMap((q) => curvesAt(data, q).map((id) => ({ id, q })));
  const drawn = here.filter((x) => !data.entities[x.id].construction), two = here.length === 2 ? here : drawn;
  if (two.length !== 2 || two[0].id === two[1].id) return none;
  if (Object.values(data.entities).some((e) => !e.construction && e.type !== "line" && e.type !== "arc" && endsOf(e)?.some((q) => ends.includes(q)))) return none;
  const sides: Side[] = [];
  for (const { id, q } of two) {
    const k = resolveEntity(data, id);
    if (!k || (k.kind !== "line" && !(arcs && k.kind === "arc"))) return none;
    const why = followsModel(d, id); if (why) return why;
    if (k.kind === "line") { const far = k.e.a === q ? k.e.b : k.e.a; sides.push({ id, k, far, u: unit(sub(pointAt(data, far)!, p)) }); }
    else if (k.kind === "arc") {
      // leaving its start an arc runs counter-clockwise, leaving its end it runs back
      const w = unit(sub(p, k.c)), s = k.e.start === q ? 1 : -1;
      sides.push({ id, k, far: k.e.start === q ? k.e.end : k.e.start, u: [-w[1] * s, w[0] * s] });
    }
  }
  const [u, v] = [sides[0].u, sides[1].u];
  if (Math.abs(u[0] * v[1] - u[1] * v[0]) < (arcs && sides.some((x) => x.k.kind === "arc") ? 1e-4 : 1e-9)) return sides.every((x) => x.k.kind === "line") ? "Those lines do not make a corner." : "Those two run on smoothly into each other: there is no corner to cut.";
  return { at, p, sides: sides as [Side, Side], twins, ties };
}
/** The two lines or arcs that a chamfer at this point would cut back, in the order they were drawn; null when it is no such corner. */
export function cornerSides(data: SketchData, at: string): [string, string] | null {
  const k = cornerAt({ data }, at, true);
  return typeof k === "string" ? null : [k.sides[0].id, k.sides[1].id];
}
/** Make two ends that were only held together one point, so that there is one corner to speak about. */
function oneCorner(d: Draft, c: Corner): void {
  for (const id of c.ties) d.unconstrain(id);
  for (const q of c.twins) if (d.data.entities[q]) d.merge(q, c.at);
}

/**
 * What was said about a side up to the corner is still meant up to the corner, not up to where the cut now starts: a
 * length becomes the distance from the far end to the sharp corner, a reference to the side's end at the corner
 * becomes one to the corner itself, and what was said of the whole side (as long as another one, a point in the middle
 * of it) is said of a construction line that still runs all the way.  Returns the arcs that got such a stand-in, which
 * holds the corner on their circle by itself.
 */
function keepToCorner(d: Draft, c: Corner): Set<string> {
  const arcs = new Set<string>();
  for (const { id, k, far } of c.sides) {
    const e = d.data.entities[id] as unknown as { a?: string; start?: string }, end = (e.a ?? e.start) === c.at ? "start" : "end";
    let whole: string | null = null;
    const stand = (): string => {
      if (!whole) { if (k.kind === "arc") { whole = d.arc(k.e.center, end === "start" ? c.at : far, end === "start" ? far : c.at, true); arcs.add(id); } else whole = d.line(far, c.at, true); }
      return whole;
    };
    for (const cid of d.constraintsOn(id)) {
      const x = d.data.constraints[cid], bare = x.refs.some((r) => r.entity === id && !r.at);
      if (x.type === "distance" && x.refs.length === 1 && bare) d.data.constraints[cid] = { ...x, refs: [{ entity: far }, { entity: c.at }] };
      else if (bare && (x.type === "midpoint" || x.type === "arclength" || (x.type === "equal" && k.kind === "line"))) { const to = stand(); d.data.constraints[cid] = { ...x, refs: x.refs.map((r) => (r.entity === id && !r.at ? { ...r, entity: to } : r)) }; }
      else if (x.refs.some((r) => r.entity === id && r.at === end)) d.data.constraints[cid] = { ...x, refs: x.refs.map((r) => (r.entity === id && r.at === end ? { entity: c.at } : r)) };
    }
  }
  return arcs;
}
/** Let a side end at `to` instead of at the corner. */
function endAt(d: Draft, side: Side, corner: string, to: string): void {
  const e = d.data.entities[side.id], at = (p: string) => (p === corner ? to : p);
  if (e.type === "line") d.set(side.id, { ...e, a: at(e.a), b: at(e.b) }); else if (e.type === "arc") d.set(side.id, { ...e, start: at(e.start), end: at(e.end) });
}
const lengthOf = (d: Draft, side: Side, corner: Vec2): number => dist(pointAt(d.data, side.far)!, corner);

// ---------------------------------------------------------------- fillet
/** Round the corner where two lines meet at `corner` with an arc of radius `r`, tangent to both.  `text`: what was typed for `r`, when it was more than a number. */
export function fillet(d: Draft, corner: string, r: number, text?: string): string | null {
  if (!(r > 0)) return "The fillet radius must be more than zero.";
  const k = cornerAt(d, corner, false); if (typeof k === "string") return k;
  const { p, sides } = k, [u, v] = [sides[0].u, sides[1].u];
  const angle = Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1])));
  if (angle < 1e-6 || Math.PI - angle < 1e-6) return "Those lines do not make a corner.";
  const back = r / Math.tan(angle / 2);
  if (sides.some((s) => back > lengthOf(d, s, p) - 1e-9)) return "That radius is too large for this corner.";
  const t1: Vec2 = [p[0] + u[0] * back, p[1] + u[1] * back], t2: Vec2 = [p[0] + v[0] * back, p[1] + v[1] * back];
  const bis = unit([u[0] + v[0], u[1] + v[1]]), reach = r / Math.sin(angle / 2);
  const c: Vec2 = [p[0] + bis[0] * reach, p[1] + bis[1] * reach];
  oneCorner(d, k);
  const q1 = d.point(t1), q2 = d.point(t2), centre = d.point(c);
  keepToCorner(d, k);
  endAt(d, sides[0], corner, q1); endAt(d, sides[1], corner, q2);
  // counter-clockwise the short way round
  const ccw = (t1[0] - c[0]) * (t2[1] - c[1]) - (t1[1] - c[1]) * (t2[0] - c[0]) > 0;
  const arc = d.arc(centre, ccw ? q1 : q2, ccw ? q2 : q1, false);
  d.constrain("tangent", [sides[0].id, arc]); d.constrain("tangent", [sides[1].id, arc]);
  d.constrain("radius", [arc], { value: r, ...(text ? { expr: text } : {}) });
  // what reached to the sharp corner still does (a dimension, a diagonal, the copies of a pattern): the corner stays
  // as a point where the two lines would meet
  const repeated = Object.values(d.data.constraints).some((c) => isPattern(c) && (corner in c.map || Object.values(c.map).some((l) => l.includes(corner))));
  if (repeated || d.constraintsOn(corner).length || Object.values(d.data.entities).some((e) => pointsOf(e).includes(corner))) { d.constrain("coincident", [corner, sides[0].id]); d.constrain("coincident", [corner, sides[1].id]); }
  else d.remove([corner]);
  return null;
}

// ---------------------------------------------------------------- chamfer
export interface ChamferOptions {
  /** the curve of the corner that `distance` runs along (otherwise the one that was drawn first) */
  along?: string;
  /** the angle of the cut to that side, in degrees, in place of a second distance */
  angle?: number;
  /** what was typed for a value that was more than a number: the dimension keeps it */
  texts?: { [key: string]: string };
}
/**
 * Cut the corner at `corner` with a straight line, `distance` back along one side and `distance2` (the same when not
 * given) along the other; or `distance` back and then at `angle` to that side.  The sides are lines or arcs, and a
 * distance is measured straight from the corner.  The corner stays as a point the two sides still aim at, and what
 * was given is dimensioned from it (an angle from a construction line that fills the cut corner's first side), so the
 * chamfer can be resized.
 */
export function chamfer(d: Draft, corner: string, distance: number, distance2: number = distance, o: ChamferOptions = {}): string | null {
  if (!(distance > 0) || (o.angle === undefined && !(distance2 > 0))) return "The chamfer distance must be more than zero.";
  const k = cornerAt(d, corner, true); if (typeof k === "string") return k;
  const second = o.along === undefined ? 1 : k.sides.findIndex((s) => s.id !== o.along);
  if (o.along !== undefined && !k.sides.some((s) => s.id === o.along)) return "The first distance has to run along one of the two sides of that corner.";
  const first = k.sides[1 - second], other = k.sides[second], { p } = k, big = "That chamfer is too large for this corner.";
  const a = backAlong(d, first, p, distance); if (!a) return big;
  let b: Vec2 | null;
  if (o.angle === undefined) b = backAlong(d, other, p, distance2);
  else {
    if (first.k.kind !== "line") return "The angle is measured from a straight side: give the distance along the line of that corner.";
    if (!(o.angle > 0 && o.angle < 180)) return "The angle of a chamfer is between 0 and 180 degrees.";
    const { u } = first, v = other.u, side = u[0] * v[1] - u[1] * v[0] > 0 ? 1 : -1, t = (o.angle * Math.PI) / 180;
    // away from the cut's first end, `angle` off the way to the corner, to the side the other curve is on
    const w: Vec2 = [-u[0] * Math.cos(t) - u[1] * side * Math.sin(t), -u[1] * Math.cos(t) + u[0] * side * Math.sin(t)];
    const met = firstMeet(d, other, p, a, w); if (typeof met === "string") return met === "short" ? big : met;
    b = met;
  }
  if (!b) return big;
  oneCorner(d, k);
  const q1 = d.point(a), q2 = d.point(b), stood = keepToCorner(d, k);
  endAt(d, first, corner, q1); endAt(d, other, corner, q2);
  const thin = (s: Side) => !!d.data.entities[s.id].construction, cut = d.line(q1, q2, thin(first) && thin(other));
  for (const s of k.sides) if (!stood.has(s.id)) d.constrain("coincident", [corner, s.id]);
  const text = (key: string) => (o.texts?.[key] ? { expr: o.texts[key] } : {});
  d.constrain("distance", [corner, q1], { value: distance, ...text("distance") });
  if (o.angle === undefined) d.constrain("distance", [corner, q2], { value: distance2, ...text("distance2") });
  else d.constrain("angle", [d.line(q1, corner, true), cut], { value: o.angle, ...text("angle") });
  return null;
}
/** The place on a side that is `back` from the corner, straight; null when the side ends before that. */
function backAlong(d: Draft, s: Side, p: Vec2, back: number): Vec2 | null {
  if (s.k.kind === "line") return back > lengthOf(d, s, p) - 1e-9 ? null : [p[0] + s.u[0] * back, p[1] + s.u[1] * back];
  const { c, r } = s.k, { a0, a1 } = arcSweep(c, s.k.s, s.k.en);
  if (back >= 2 * r) return null;
  const turn = 2 * Math.asin(back / (2 * r)); if (turn > a1 - a0 - 1e-9) return null;
  const t = Math.atan2(p[1] - c[1], p[0] - c[0]) + (s.u[1] * (p[0] - c[0]) - s.u[0] * (p[1] - c[1]) > 0 ? turn : -turn);
  return [c[0] + r * Math.cos(t), c[1] + r * Math.sin(t)];
}
/** Where a ray meets a side, nearest the corner; "short": only past the side's end; otherwise a sentence. */
function firstMeet(d: Draft, s: Side, p: Vec2, from: Vec2, w: Vec2): Vec2 | string {
  const ray = { kind: "line", id: "", e: { type: "line", a: "", b: "" }, a: from, b: [from[0] + w[0], from[1] + w[1]] } as Curve;
  const ahead = (q: Vec2) => (q[0] - from[0]) * w[0] + (q[1] - from[1]) * w[1] > 1e-9;
  if (s.k.kind === "line") {
    const q = carriersMeet(ray, s.k)[0], along = q ? (q[0] - p[0]) * s.u[0] + (q[1] - p[1]) * s.u[1] : 0;
    if (!q || !ahead(q) || along < 1e-9) return "At that angle the cut never reaches the other side. Use a smaller angle.";
    return along > lengthOf(d, s, p) - 1e-9 ? "short" : q;
  }
  // round the arc from the corner: the first place the ray crosses it
  const { c } = s.k, { a0, a1 } = arcSweep(c, s.k.s, s.k.en), fwd = s.u[1] * (p[0] - c[0]) - s.u[0] * (p[1] - c[1]) > 0, t0 = Math.atan2(p[1] - c[1], p[0] - c[0]);
  const hits = carriersMeet(ray, s.k).filter(ahead).map((q) => { let t = (Math.atan2(q[1] - c[1], q[0] - c[0]) - t0) * (fwd ? 1 : -1); while (t < 1e-9) t += TAU; while (t >= TAU) t -= TAU; return { q, t }; }).sort((x, y) => x.t - y.t);
  if (!hits.length) return "At that angle the cut never reaches the other side. Use a smaller angle.";
  return hits[0].t > a1 - a0 - 1e-9 ? "short" : hits[0].q;
}

// ---------------------------------------------------------------- slot round a curve
/**
 * The outline of a slot of `width` about a line or an arc: a side on either hand and a round end on each of its ends,
 * tangent to the sides.  Returns its two sides (the ones a width is measured between), or why there can be none.
 *
 * About an arc, the end cap turns about a point of its own, held on a line from the arc's centre to its end.  With the
 * cap on the arc's end itself the four arcs and the arc they follow say one thing twice (the ends of all five are at
 * the same distances from the centre), and the solver reports that.  `construction`: see `Draft.line`.
 */
export function slotOutline(d: Draft, id: string, width: number, construction?: boolean): { sides: [string, string] } | string {
  if (!(width > 0)) return "The slot's width must be more than zero.";
  const k = resolveEntity(d.data, id);
  if (!k || (k.kind !== "line" && k.kind !== "arc")) return "Pick a line or an arc to make a slot round.";
  const r = width / 2, join = (...ids: string[]) => ids.forEach((x, i) => d.constrain("tangent", [x, ids[(i + 1) % ids.length]]));
  if (k.kind === "line") {
    const l = dist(k.a, k.b); if (l < 1e-9) return "That line has no length.";
    const n: Vec2 = [-(k.b[1] - k.a[1]) / l, (k.b[0] - k.a[0]) / l];
    const at = (p: Vec2, s: number): string => d.point([p[0] + n[0] * r * s, p[1] + n[1] * r * s]);
    const a = at(k.a, -1), b = at(k.b, -1), c = at(k.b, 1), f = at(k.a, 1);
    const bottom = d.line(a, b, construction), right = d.arc(k.e.b, b, c, construction), top = d.line(c, f, construction), left = d.arc(k.e.a, f, a, construction);
    join(bottom, right, top, left);
    d.constrain("parallel", [id, bottom]);
    return { sides: [bottom, top] };
  }
  const { a0, a1 } = arcSweep(k.c, k.s, k.en);
  if (r >= k.r - 1e-9) return "That slot is too wide for the arc it follows.";
  if (a1 - a0 > Math.PI && dist(k.s, k.en) < width + 1e-9) return "The two ends of that slot would run into each other: make it narrower.";
  const on = (p: Vec2, rad: number): string => { const u = unit(sub(p, k.c)); return d.point([k.c[0] + u[0] * rad, k.c[1] + u[1] * rad]); };
  const is = on(k.s, k.r - r), ie = on(k.en, k.r - r), os = on(k.s, k.r + r), oe = on(k.en, k.r + r), cap = on(k.en, k.r);
  const spoke = Object.keys(d.data.entities).find((x) => { const e = d.data.entities[x]; return e.type === "line" && ((e.a === k.e.center && e.b === k.e.end) || (e.b === k.e.center && e.a === k.e.end)); }) || d.line(k.e.center, k.e.end, true);
  // counter-clockwise: the outer side from start to end, the inner the same way; the caps the short way round each end
  const outer = d.arc(k.e.center, os, oe, construction), inner = d.arc(k.e.center, is, ie, construction);
  const capEnd = d.arc(cap, oe, ie, construction), capStart = d.arc(k.e.start, is, os, construction);
  join(outer, capEnd, inner, capStart);
  d.constrain("coincident", [cap, spoke]);
  return { sides: [inner, outer] };
}

/**
 * A slot of `width` round a line or an arc: the curve becomes the slot's centre line (construction), its outline is
 * `slotOutline`, and one dimension holds the width.
 */
export function slotAround(d: Draft, id: string, width: number, text?: string): string | null {
  const made = slotOutline(d, id, width, false); if (typeof made === "string") return made;
  d.constrain("distance", made.sides, { value: width, ...(text ? { expr: text } : {}) });
  const e = d.data.entities[id];
  if (!e.construction) d.set(id, { ...e, construction: true } as SketchEntity);
  return null;
}

// ---------------------------------------------------------------- offset
/** The curves joined end to end with `id`, in order, each with whether the chain runs along its own direction. */
export function chainOf(data: SketchData, id: string, among?: ReadonlySet<string>): { id: string; forward: boolean }[] {
  const ends = (cid: string): [string, string] | null => { const e = data.entities[cid]; return e && e.type === "line" ? [e.a, e.b] : e && e.type === "arc" ? [e.start, e.end] : null; };
  const first = ends(id); if (!first) return data.entities[id] ? [{ id, forward: true }] : [];
  const used = new Set([id]);
  const walk = (from: string): { id: string; forward: boolean }[] => {
    const out: { id: string; forward: boolean }[] = [];
    let at = from;
    for (;;) {
      const next = curvesAt(data, at).filter((c) => !used.has(c) && (!among || among.has(c)) && ends(c));
      if (next.length !== 1) return out;
      const en = ends(next[0])!; used.add(next[0]);
      const forward = en[0] === at;
      out.push({ id: next[0], forward });
      at = forward ? en[1] : en[0];
      if (at === first[0] && from === first[1]) return out;   // came all the way round
    }
  };
  const after = walk(first[1]);
  const closed = after.length > 0 && (() => { const l = after[after.length - 1], en = ends(l.id)!; return (l.forward ? en[1] : en[0]) === first[0]; })();
  const before = closed ? [] : walk(first[0]).map((x) => ({ id: x.id, forward: !x.forward })).reverse();
  return [...before, { id, forward: true }, ...after];
}

/**
 * Offset curves by `distance` towards the side `toward` lies on.  Curves that join are offset as one outline,
 * and the corners are remade where the offset curves meet.  Each new line is parallel to its original, each new
 * arc shares its original's centre, and one distance dimension drives the offset (`text`: as for `fillet`).
 */
export function offset(d: Draft, ids: readonly string[], distance: number, toward: Vec2, text?: string): string | null {
  if (!(distance > 0)) return "The offset distance must be more than zero.";
  const value = { value: distance, ...(text ? { expr: text } : {}) };
  const data = d.data, among = new Set(ids.filter((id) => { const e = data.entities[id]; return e && e.type !== "point"; }));
  if (!among.size) return "Select the curves to offset.";
  const done = new Set<string>();
  let made = 0;
  for (const id of among) {
    if (done.has(id)) continue;
    const e = data.entities[id];
    if (e.type === "circle") {
      done.add(id);
      const k = resolveEntity(data, id) as Extract<Curve, { kind: "circle" }>;
      const r = dist(toward, k.c) < k.r ? k.r - distance : k.r + distance;
      if (!(r > 1e-9)) return "That offset would shrink a circle to nothing.";
      const copy = d.circle(e.center, r, !!e.construction); made++;
      d.constrain("distance", [id, copy], value);   // the gap between the two rims: the offset stays an offset
      continue;
    }
    const chain = chainOf(data, id, among);
    for (const c of chain) done.add(c.id);
    if (chain.some((c) => { const k = resolveEntity(data, c.id); return !k || k.kind === "curve"; })) return "Offset works on lines, arcs and circles.";
    // the side: left or right of the chain's direction, judged at the curve nearest `toward`
    let best = Infinity, left = true;
    for (const c of chain) {
      const k = resolveEntity(data, c.id) as Curve;
      const n = nearestOn(k, toward), dd = n ? n.d : Infinity;
      if (dd >= best) continue;
      best = dd;
      const onLeft = k.kind === "line" ? (k.b[0] - k.a[0]) * (toward[1] - k.a[1]) - (k.b[1] - k.a[1]) * (toward[0] - k.a[0]) > 0 : dist(toward, k.c) < k.r;
      left = c.forward ? onLeft : !onLeft;
    }
    // each curve moved over, as a carrier
    const moved: Curve[] = [];
    for (const c of chain) {
      const k = resolveEntity(data, c.id) as Curve;
      const s = (left ? 1 : -1) * (c.forward ? 1 : -1) * distance;   // to the left of the curve's own direction
      if (k.kind === "line") { const u = unit(sub(k.b, k.a)), n: Vec2 = [-u[1] * s, u[0] * s]; moved.push({ ...k, a: [k.a[0] + n[0], k.a[1] + n[1]], b: [k.b[0] + n[0], k.b[1] + n[1]] }); }
      else if (k.kind === "arc") {
        const r = k.r - s; if (!(r > 1e-9)) return "That offset would shrink an arc to nothing.";
        const f = r / k.r; moved.push({ ...k, r, s: [k.c[0] + (k.s[0] - k.c[0]) * f, k.c[1] + (k.s[1] - k.c[1]) * f], en: [k.c[0] + (k.en[0] - k.c[0]) * f, k.c[1] + (k.en[1] - k.c[1]) * f] });
      } else return "Offset works on lines, arcs and circles.";
    }
    const endOf = (k: Curve, forward: boolean, last: boolean): Vec2 => (k.kind === "line" ? (last === forward ? k.b : k.a) : k.kind === "arc" ? (last === forward ? k.en : k.s) : [0, 0]);
    const n = chain.length;
    const first = chain[0], lastC = chain[n - 1];
    const startId = (c: { id: string; forward: boolean }) => { const en = data.entities[c.id] as { a?: string; b?: string; start?: string; end?: string }; return c.forward ? (en.a ?? en.start)! : (en.b ?? en.end)!; };
    const endId = (c: { id: string; forward: boolean }) => startId({ id: c.id, forward: !c.forward });
    const closed = n > 1 && endId(lastC) === startId(first);
    // the joints: where neighbours' carriers meet, nearest to where the old joint went
    const joint: string[] = [];
    for (let i = 0; i <= n; i++) {
      if (i === n && closed) { joint.push(joint[0]); break; }
      const prev = i > 0 ? i - 1 : closed ? n - 1 : -1, next = i < n ? i : -1;
      const naive = next >= 0 ? endOf(moved[next], chain[next].forward, false) : endOf(moved[prev], chain[prev].forward, true);
      let at = naive;
      if (prev >= 0 && next >= 0) { let bestD = Infinity; for (const x of carriersMeet(moved[prev], moved[next])) { const dd = dist(x, naive); if (dd < bestD) { bestD = dd; at = x; } } }
      joint.push(d.point(at));
    }
    chain.forEach((c, i) => {
      const src = data.entities[c.id], from = joint[i], to = joint[i + 1];
      const a = c.forward ? from : to, b = c.forward ? to : from;
      if (src.type === "line") {
        const made = d.line(a, b, !!src.construction);
        d.constrain("parallel", [c.id, made]);
        if (i === chain.findIndex((x) => data.entities[x.id].type === "line")) d.constrain("distance", [c.id, made], value);
      } else if (src.type === "arc") d.arc(src.center, a, b, !!src.construction);
      made++;
    });
  }
  return made ? null : "Select the curves to offset.";
}

// ---------------------------------------------------------------- mirror
/** Copy entities to the other side of a line, and keep them its mirror image. */
export function mirror(d: Draft, ids: readonly string[], axis: string): string | null {
  const ax = resolveEntity(d.data, axis);
  if (!ax || ax.kind !== "line") return "Click a line to mirror about.";
  const u = unit(sub(ax.b, ax.a));
  const reflect = (p: Vec2): Vec2 => { const v = sub(p, ax.a), along = v[0] * u[0] + v[1] * u[1]; return [2 * (ax.a[0] + u[0] * along) - p[0], 2 * (ax.a[1] + u[1] * along) - p[1]]; };
  const curves = ids.filter((id) => id !== axis && d.data.entities[id]);
  if (!curves.length) return "Select what to mirror, then click the line to mirror about.";
  const twin = new Map<string, string>();
  const twinOf = (pid: string): string => {
    if (twin.has(pid)) return twin.get(pid)!;
    const p = pointAt(d.data, pid)!, q = reflect(p);
    // a point on the mirror line is its own image
    const id = dist(p, q) < 1e-7 ? pid : d.point(q);
    if (id !== pid) d.constrain("symmetric", [pid, id, axis]);
    twin.set(pid, id);
    return id;
  };
  let made = 0;
  for (const id of curves) {
    const e = d.data.entities[id];
    if (e.type === "point") { if (!Object.values(d.data.entities).some((x) => pointsOf(x).includes(id))) { twinOf(id); made++; } continue; }
    if (pointsOf(e).some((pid) => !pointAt(d.data, pid))) continue;
    if (e.type === "line") d.line(twinOf(e.a), twinOf(e.b), !!e.construction);
    else if (e.type === "circle") { const c = d.circle(twinOf(e.center), e.r, !!e.construction); d.constrain("equal", [id, c]); }
    else if (e.type === "arc") d.arc(twinOf(e.center), twinOf(e.end), twinOf(e.start), !!e.construction);   // a mirror turns the arc the other way round
    else if (e.type === "ellipticalArc") d.set(d.id("e"), { type: "ellipticalArc", minor: e.minor, ...(e.construction ? { construction: true } : {}), center: twinOf(e.center), major: twinOf(e.major), start: twinOf(e.end), end: twinOf(e.start) });
    else { const { from: _f, projected: _p, via: _v, part: _n, pending: _w, ...plain } = e as SketchEntity & { [k: string]: unknown }; d.set(d.id(e.type === "image" ? "i" : e.type === "text" ? "t" : "e"), mapPoints(plain as SketchEntity, twinOf)); }
    made++;
  }
  return made ? null : "Select what to mirror, then click the line to mirror about.";
}
