// shapes.ts — the shapes the drawing tools make: for each, how many clicks, the rubber band, the measures that
// can be typed, and the entities and constraints it adds.  The engine is sketch/draw.ts; a tool file under
// tools/ is a title, an icon, a key and one of these.
//
// Every shape is built already constrained the way a person means it: a rectangle's sides are horizontal and
// vertical, a slot's ends are tangent to its sides, a tangent arc is tangent to the curve it leaves.  What is
// left free is its size and place, for dimensions.
import type { Vec2 } from "../core/geometry";
import { lenText } from "./dims";
import type { ShapeSpec, Texts, Typed } from "./draw";
import type { SketchData } from "./format";
import { curvesAt, nearestOn, pointFor, relateLine, type Snap, type SnapContext } from "./infer";
import type { Draft } from "./model";
import { carriersMeet, slotOutline } from "./ops";
import { ORIGIN, arcSweep, dist, pointAt, resolveEntity } from "./refs";

const TAU = Math.PI * 2;
const sub = (a: Vec2, b: Vec2): Vec2 => [a[0] - b[0], a[1] - b[1]];
const len = (a: Vec2): number => Math.hypot(a[0], a[1]);
const held = (p: Vec2, point?: string): Snap => ({ p, point, hints: [], guides: [] });
const ring = (c: Vec2, r: number, a0 = 0, a1 = TAU): Vec2[] => {
  const n = Math.max(8, Math.ceil((Math.abs(a1 - a0) / TAU) * 72)), out: Vec2[] = [];
  for (let i = 0; i <= n; i++) { const t = a0 + ((a1 - a0) * i) / n; out.push([c[0] + r * Math.cos(t), c[1] + r * Math.sin(t)]); }
  return out;
};
const deg = (v: Vec2): number => { const a = (Math.atan2(v[1], v[0]) * 180) / Math.PI; return a < 0 ? a + 360 : a; };

/** The dimension for a measure that was typed, with what was typed when that was more than a number ("width/2"). */
export function dimensionTyped(d: Draft, type: "distance" | "radius" | "diameter", refs: string[], key: string, typed: Typed, texts?: Texts): void {
  if (typed[key] !== undefined) d.constrain(type, refs, { value: typed[key], ...(texts?.[key] ? { expr: texts[key] } : {}) });
}
/** Where a stroke from `from` ends with its typed length and direction; what was not typed follows the pointer. */
function strokeEnd(from: Vec2, c: Vec2, typed: Typed): Vec2 {
  const v = sub(c, from);
  let u: Vec2 = len(v) > 1e-12 ? [v[0] / len(v), v[1] / len(v)] : [1, 0];
  if (typed.angle !== undefined) { const t = (typed.angle * Math.PI) / 180; u = [Math.cos(t), Math.sin(t)]; }
  const l = typed.length !== undefined ? typed.length : Math.max(0, v[0] * u[0] + v[1] * u[1]);
  return [from[0] + u[0] * l, from[1] + u[1] * l];
}
/** For a click that only sets a size: it snaps onto points, and onto nothing it would not tie the shape to. */
const pointsOnly = (data: SketchData): Partial<SnapContext> => ({ relations: false, ignore: new Set(Object.keys(data.entities).filter((id) => data.entities[id].type !== "point")) });
/** The existing point a click landed on (the origin too), as a reference. */
export const pointUnder = (s: Snap): string | null => s.point || (s.origin ? ORIGIN : null);

// ---------------------------------------------------------------- line
export const line: ShapeSpec = {
  id: "sketch-line", clicks: 2,
  hint: (n) => (n ? "Click the end of the line, or type its length. Esc or Enter ends the chain." : "Click where the line starts."),
  context: (pts, _data, chain) => (pts.length ? { from: pts[0].p, after: chain || undefined } : {}),
  fields: (pts, c) => { const v = sub(c, pts[0].p); return [{ key: "length", label: "L", unit: "mm", value: len(v) }, { key: "angle", label: "∠", unit: "deg", value: deg(v) }]; },
  constrain: (pts, c, typed) => strokeEnd(pts[0].p, c, typed),
  preview: (pts, c) => [[pts[0].p, c.p]],
  build(d, pts, typed, chain, texts) {
    if (dist(pts[0].p, pts[1].p) < 1e-7) return false;
    const a = pointFor(d, pts[0]), existing = !!pts[1].point;
    const b = pointFor(d, pts[1]);
    if (a === b) return false;
    const id = d.line(a, b);
    relateLine(d, id, pts[1]);
    if (typed.angle !== undefined) {
      const t = ((typed.angle % 180) + 180) % 180;
      if (t === 0) d.constrain("horizontal", [id]); else if (t === 90) d.constrain("vertical", [id]);
      else if (chain && d.data.entities[chain]) d.constrain("angle", [chain, id], { value: angleBetween(d.data, chain, id) });
    }
    dimensionTyped(d, "distance", [id], "length", typed, texts);
    // a line that lands on an existing point has closed something: the chain ends there
    return existing ? {} : { next: [held(pts[1].p, b)], chain: id };
  },
};
function angleBetween(data: SketchData, l1: string, l2: string): number {
  const a = resolveEntity(data, l1), b = resolveEntity(data, l2);
  if (!a || !b || a.kind !== "line" || b.kind !== "line") return 0;
  const u = sub(a.a, a.b), v = sub(b.b, b.a);   // both away from the corner they share
  return Math.round(((Math.abs(Math.atan2(u[0] * v[1] - u[1] * v[0], u[0] * v[0] + u[1] * v[1])) * 180) / Math.PI) * 1e6) / 1e6;
}

// ---------------------------------------------------------------- rectangles
function box(d: Draft, corners: Vec2[], use: (string | undefined)[], typed: Typed, texts?: Texts): string[] {
  const p = corners.map((c, i) => use[i] || d.point(c));
  const l = [0, 1, 2, 3].map((i) => d.line(p[i], p[(i + 1) % 4]));
  d.constrain("horizontal", [l[0]]); d.constrain("vertical", [l[1]]); d.constrain("horizontal", [l[2]]); d.constrain("vertical", [l[3]]);
  dimensionTyped(d, "distance", [l[0]], "width", typed, texts);
  dimensionTyped(d, "distance", [l[1]], "height", typed, texts);
  return p;
}
const size = (a: Vec2, b: Vec2, typed: Typed, full: number): Vec2 => [
  a[0] + (b[0] < a[0] ? -1 : 1) * (typed.width !== undefined ? typed.width / full : Math.abs(b[0] - a[0])),
  a[1] + (b[1] < a[1] ? -1 : 1) * (typed.height !== undefined ? typed.height / full : Math.abs(b[1] - a[1])),
];

export const rectangle: ShapeSpec = {
  id: "sketch-rectangle", clicks: 2, drag: true,
  hint: (n) => (n ? "Click the opposite corner, or type width and height (Tab between them)." : "Click a corner, or drag from corner to corner."),
  context: () => ({ relations: false }),
  fields: (pts, c) => [{ key: "width", label: "W", unit: "mm", value: Math.abs(c[0] - pts[0].p[0]) }, { key: "height", label: "H", unit: "mm", value: Math.abs(c[1] - pts[0].p[1]) }],
  constrain: (pts, c, typed) => size(pts[0].p, c, typed, 1),
  preview: (pts, c) => { const a = pts[0].p, b = c.p; return [[a, [b[0], a[1]], b, [a[0], b[1]], a]]; },
  build(d, pts, typed, _chain, texts) {
    const a = pts[0].p, b = pts[1].p;
    if (Math.abs(b[0] - a[0]) < 1e-7 || Math.abs(b[1] - a[1]) < 1e-7) return false;
    // counter-clockwise from the lower left, whichever corners were clicked
    const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
    const corners: Vec2[] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    const at = (s: Snap) => corners.findIndex((c) => dist(c, s.p) < 1e-9);
    const use: (string | undefined)[] = [];
    use[at(pts[0])] = pointFor(d, pts[0]); use[at(pts[1])] = pointFor(d, pts[1]);
    box(d, corners, use, typed, texts);
    return {};
  },
};

export const centerRectangle: ShapeSpec = {
  id: "sketch-center-rectangle", clicks: 2, drag: true,
  hint: (n) => (n ? "Click a corner, or type width and height." : "Click the centre of the rectangle."),
  context: () => ({ relations: false }),
  fields: (pts, c) => [{ key: "width", label: "W", unit: "mm", value: 2 * Math.abs(c[0] - pts[0].p[0]) }, { key: "height", label: "H", unit: "mm", value: 2 * Math.abs(c[1] - pts[0].p[1]) }],
  constrain: (pts, c, typed) => size(pts[0].p, c, typed, 2),
  preview: (pts, c) => { const o = pts[0].p, w = Math.abs(c.p[0] - o[0]), h = Math.abs(c.p[1] - o[1]); return [[[o[0] - w, o[1] - h], [o[0] + w, o[1] - h], [o[0] + w, o[1] + h], [o[0] - w, o[1] + h], [o[0] - w, o[1] - h]], [[o[0] - w, o[1] - h], [o[0] + w, o[1] + h]]]; },
  build(d, pts, typed, _chain, texts) {
    const o = pts[0].p, w = Math.abs(pts[1].p[0] - o[0]), h = Math.abs(pts[1].p[1] - o[1]);
    if (w < 1e-7 || h < 1e-7) return false;
    const corners: Vec2[] = [[o[0] - w, o[1] - h], [o[0] + w, o[1] - h], [o[0] + w, o[1] + h], [o[0] - w, o[1] + h]];
    const use: (string | undefined)[] = [];
    const i = corners.findIndex((c) => dist(c, pts[1].p) < 1e-9);
    if (i >= 0) use[i] = pointFor(d, pts[1]);
    const p = box(d, corners, use, typed, texts);
    // the centre is the middle of a diagonal, which is what keeps it the centre when the rectangle is resized
    const diagonal = d.line(p[0], p[2], true);
    d.constrain("midpoint", [pointFor(d, pts[0]), diagonal]);
    return {};
  },
};

// ---------------------------------------------------------------- circle
export const circle: ShapeSpec = {
  id: "sketch-circle", clicks: 2, drag: true,
  hint: (n) => (n ? "Click a point on the circle, or type its diameter." : "Click the centre of the circle."),
  context: () => ({ relations: false }),
  fields: (pts, c) => [{ key: "diameter", label: "Ø", unit: "mm", value: 2 * dist(c, pts[0].p) }],
  constrain: (pts, c, typed) => { const o = pts[0].p, v = sub(c, o), l = len(v) || 1; return typed.diameter !== undefined ? [o[0] + (v[0] / l) * typed.diameter / 2, o[1] + (v[1] / l) * typed.diameter / 2] : c; },
  preview: (pts, c) => [ring(pts[0].p, dist(c.p, pts[0].p)), [pts[0].p, c.p]],
  build(d, pts, typed, _chain, texts) {
    const r = dist(pts[0].p, pts[1].p);
    if (r < 1e-7) return false;
    const id = d.circle(pointFor(d, pts[0]), Math.round(r * 1e6) / 1e6);
    if (pts[1].point) d.constrain("coincident", [pts[1].point, id]);
    else if (pts[1].origin) d.constrain("coincident", ["$origin", id]);
    else if (pts[1].on) { const on = d.data.entities[pts[1].on]; if (on && on.type === "line") d.constrain("tangent", [pts[1].on, id]); }
    dimensionTyped(d, "diameter", [id], "diameter", typed, texts);
    return {};
  },
};

// ---------------------------------------------------------------- arcs
/** The centre of the circle through three points, or null when they are in line. */
export function circumcentre(a: Vec2, b: Vec2, c: Vec2): Vec2 | null {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-12) return null;
  const a2 = a[0] * a[0] + a[1] * a[1], b2 = b[0] * b[0] + b[1] * b[1], c2 = c[0] * c[0] + c[1] * c[1];
  return [(a2 * (b[1] - c[1]) + b2 * (c[1] - a[1]) + c2 * (a[1] - b[1])) / d, (a2 * (c[0] - b[0]) + b2 * (a[0] - c[0]) + c2 * (b[0] - a[0])) / d];
}
/** True when going counter-clockwise round `c` from `s` to `e` passes `m`. */
function ccwThrough(c: Vec2, s: Vec2, e: Vec2, m: Vec2): boolean {
  const { a0, a1 } = arcSweep(c, s, e);
  let t = Math.atan2(m[1] - c[1], m[0] - c[0]); while (t < a0) t += TAU;
  return t <= a1;
}

export const arc3: ShapeSpec = {
  id: "sketch-arc-3point", clicks: 3,
  hint: (n) => (n === 0 ? "Click where the arc starts." : n === 1 ? "Click where the arc ends." : "Click a point the arc passes through."),
  context: () => ({ relations: false }),
  preview(pts, c) {
    if (pts.length < 2) return [[pts[0].p, c.p]];
    const o = circumcentre(pts[0].p, pts[1].p, c.p);
    if (!o) return [[pts[0].p, pts[1].p]];
    const ccw = ccwThrough(o, pts[0].p, pts[1].p, c.p), s = ccw ? pts[0].p : pts[1].p, e = ccw ? pts[1].p : pts[0].p, { a0, a1 } = arcSweep(o, s, e);
    return [ring(o, dist(o, s), a0, a1)];
  },
  build(d, pts) {
    const o = circumcentre(pts[0].p, pts[1].p, pts[2].p);
    if (!o || dist(pts[0].p, pts[1].p) < 1e-7) return false;
    const a = pointFor(d, pts[0]), b = pointFor(d, pts[1]);
    if (a === b) return false;
    const ccw = ccwThrough(o, pts[0].p, pts[1].p, pts[2].p);
    const id = d.arc(d.point(o), ccw ? a : b, ccw ? b : a);
    if (pts[2].point) d.constrain("coincident", [pts[2].point, id]);
    return {};
  },
};

export function centerArc(): ShapeSpec {
  // which way round the pointer has gone since the start point was placed
  let lastAngle: number | null = null, swept = 0;
  const track = (o: Vec2, s: Vec2, c: Vec2) => {
    const t = Math.atan2(c[1] - o[1], c[0] - o[0]) - Math.atan2(s[1] - o[1], s[0] - o[0]);
    if (lastAngle !== null) { let dt = t - lastAngle; while (dt > Math.PI) dt -= TAU; while (dt < -Math.PI) dt += TAU; swept += dt; }
    lastAngle = t;
    swept = Math.max(-TAU * 0.999, Math.min(TAU * 0.999, swept));
  };
  const endOn = (o: Vec2, s: Vec2, c: Vec2): Vec2 => { const r = dist(o, s), v = sub(c, o), l = len(v) || 1; return [o[0] + (v[0] / l) * r, o[1] + (v[1] / l) * r]; };
  return {
    id: "sketch-arc-center", clicks: 3,
    hint: (n) => (n === 0 ? "Click the centre of the arc." : n === 1 ? "Click where the arc starts." : "Move round the centre and click where the arc ends."),
    context: () => ({ relations: false }),
    reset: () => { lastAngle = null; swept = 0; },
    fields: (pts, c) => (pts.length === 1 ? [{ key: "radius", label: "R", unit: "mm", value: dist(c, pts[0].p) }] : []),
    constrain: (pts, c, typed) => { if (pts.length !== 1 || typed.radius === undefined) return c; const o = pts[0].p, v = sub(c, o), l = len(v) || 1; return [o[0] + (v[0] / l) * typed.radius, o[1] + (v[1] / l) * typed.radius]; },
    preview(pts, c) {
      if (pts.length < 2) return [ring(pts[0].p, dist(c.p, pts[0].p)), [pts[0].p, c.p]];
      const o = pts[0].p, s = pts[1].p;
      track(o, s, c.p);
      const a0 = Math.atan2(s[1] - o[1], s[0] - o[0]);
      return [ring(o, dist(o, s), a0, a0 + swept), [o, s], [o, endOn(o, s, c.p)]];
    },
    build(d, pts, typed, _chain, texts) {
      const o = pts[0].p, s = pts[1].p, r = dist(o, s);
      if (r < 1e-7) return false;
      track(o, s, pts[2].p);
      const e = endOn(o, s, pts[2].p);
      if (dist(e, s) < 1e-7) return false;
      const centre = pointFor(d, pts[0]), start = pointFor(d, pts[1]);
      const end = pts[2].point && dist(pts[2].p, e) < 1e-6 ? pts[2].point : d.point(e);
      if (start === end || start === centre) return false;
      const id = d.arc(centre, swept >= 0 ? start : end, swept >= 0 ? end : start);
      dimensionTyped(d, "radius", [id], "radius", typed || {}, texts);
      return {};
    },
  };
}

/** The direction a curve is going as it arrives at one of its end points (pointing out of the curve), or null. */
export function leavingDirection(data: SketchData, curve: string, point: string): Vec2 | null {
  const r = resolveEntity(data, curve), p = pointAt(data, point);
  if (!r || !p) return null;
  if (r.kind === "line") { const other = r.e.a === point ? r.b : r.e.b === point ? r.a : null; if (!other) return null; const v = sub(p, other), l = len(v); return l > 1e-12 ? [v[0] / l, v[1] / l] : null; }
  if (r.kind === "arc") {
    const v = sub(p, r.c), l = len(v); if (l < 1e-12) return null;
    // counter-clockwise from start to end: at the end it runs on counter-clockwise, at the start it runs back clockwise
    if (r.e.end === point) return [-v[1] / l, v[0] / l];
    if (r.e.start === point) return [v[1] / l, -v[0] / l];
  }
  return null;
}
/** The arc that leaves `s` in direction `t` and ends at `e`: its centre and whether it turns counter-clockwise. */
export function tangentArc(s: Vec2, t: Vec2, e: Vec2): { c: Vec2; ccw: boolean } | null {
  const n: Vec2 = [-t[1], t[0]], v = sub(e, s), side = v[0] * n[0] + v[1] * n[1];
  if (Math.abs(side) < 1e-9 * (len(v) + 1)) return null;   // straight ahead: no arc
  const k = (v[0] * v[0] + v[1] * v[1]) / (2 * side);
  return { c: [s[0] + n[0] * k, s[1] + n[1] * k], ccw: side > 0 };
}
/** The curve a tangent arc would leave from, when `point` is the free end of exactly one line or arc. */
function tangentSource(data: SketchData, point: string | undefined): { curve: string; t: Vec2 } | null {
  if (!point) return null;
  for (const curve of curvesAt(data, point)) { const t = leavingDirection(data, curve, point); if (t) return { curve, t }; }
  return null;
}

export const arcTangent: ShapeSpec = {
  id: "sketch-arc-tangent", clicks: 2,
  hint: (n) => (n ? "Click where the arc ends." : "Click the end of a line or an arc to leave it smoothly."),
  context: () => ({ relations: false }),
  accept: (pts, next, data) => (pts.length || tangentSource(data, next.point) ? true : "Start a tangent arc on the end of a line or an arc."),
  preview(pts, c, data) {
    const src = tangentSource(data, pts[0].point), a = src && tangentArc(pts[0].p, src.t, c.p);
    if (!a) return [[pts[0].p, c.p]];
    const s = a.ccw ? pts[0].p : c.p, e = a.ccw ? c.p : pts[0].p, { a0, a1 } = arcSweep(a.c, s, e);
    return [ring(a.c, dist(a.c, s), a0, a1)];
  },
  build(d, pts) {
    const src = tangentSource(d.data, pts[0].point), a = src && tangentArc(pts[0].p, src.t, pts[1].p);
    if (!src || !a || dist(pts[0].p, pts[1].p) < 1e-7) return false;
    const start = pts[0].point!, existing = !!pts[1].point, end = pointFor(d, pts[1]);
    if (start === end) return false;
    const id = d.arc(d.point(a.c), a.ccw ? start : end, a.ccw ? end : start);
    d.constrain("tangent", [src.curve, id]);
    return existing ? {} : { next: [held(pts[1].p, end)] };
  },
};

// ---------------------------------------------------------------- slots
/** How far `p` is from the line through a and b, with its side: more than zero on the left, going from a to b. */
function offLine(a: Vec2, b: Vec2, p: Vec2): number {
  const u = sub(b, a), l = len(u); if (l < 1e-12) return 0;
  return (u[0] * (p[1] - a[1]) - u[1] * (p[0] - a[0])) / l;
}
/** The place `h` off the line a→b, level with the pointer and on its side: where a typed width puts it. */
function besideLine(a: Vec2, b: Vec2, c: Vec2, h: number): Vec2 {
  const u = sub(b, a), l = len(u) || 1, off = offLine(a, b, c), way = off < 0 ? -h : h, n: Vec2 = [-u[1] / l, u[0] / l];
  return [c[0] + n[0] * (way - off), c[1] + n[1] * (way - off)];
}
function slotGeometry(c1: Vec2, c2: Vec2, r: number): { a: Vec2; b: Vec2; c: Vec2; d: Vec2; r: number; t: number } | null {
  const u = sub(c2, c1), l = len(u); if (l < 1e-9 || r < 1e-9) return null;
  const n: Vec2 = [-u[1] / l, u[0] / l];
  return { a: [c1[0] - n[0] * r, c1[1] - n[1] * r], b: [c2[0] - n[0] * r, c2[1] - n[1] * r], c: [c2[0] + n[0] * r, c2[1] + n[1] * r], d: [c1[0] + n[0] * r, c1[1] + n[1] * r], r, t: Math.atan2(u[1], u[0]) };
}
const slotLines = (c1: Vec2, c2: Vec2, r: number): Vec2[][] => {
  const g = slotGeometry(c1, c2, r);
  return g ? [[g.a, g.b], ring(c2, r, g.t - Math.PI / 2, g.t + Math.PI / 2), [g.c, g.d], ring(c1, r, g.t + Math.PI / 2, g.t + Math.PI * 1.5)] : [];
};
/**
 * An angle as a dimension can have it, 0…180: the same corner measured the other way round when it was typed as
 * more, or as less than nothing.  `text` is what was typed, made to come to the same.
 */
function foldAngle(v: number, text?: string): { value: number; expr?: string } {
  const turns = Math.ceil(v / 360 - 0.5), w = v - 360 * turns, whole = `${360 * Math.abs(turns)} deg`;
  if (!text) return { value: Math.abs(w) };
  if (w < 0) return { value: -w, expr: turns > 0 ? `${whole} - (${text})` : `-(${text})${turns ? ` - ${whole}` : ""}` };
  return { value: w, expr: turns ? `(${text}) ${turns > 0 ? "-" : "+"} ${whole}` : text };
}
/** Hold the axis of a slot the way it was drawn: level or upright, or at a typed angle to a level construction line from its first end. */
function holdDirection(d: Draft, axis: string, from: string, end: Snap, typed: Typed, texts?: Texts): void {
  if (typed.angle === undefined) { if (end.horizontal) d.constrain("horizontal", [axis]); else if (end.vertical) d.constrain("vertical", [axis]); return; }
  const t = ((typed.angle % 180) + 180) % 180;
  if (t === 0 || t === 90) { d.constrain(t ? "vertical" : "horizontal", [axis]); return; }
  const a = pointAt(d.data, from)!, k = resolveEntity(d.data, axis); if (!k || k.kind !== "line") return;
  const level = d.line(from, d.point([a[0] + dist(k.a, k.b), a[1]]), true);
  d.constrain("horizontal", [level]); d.constrain("equal", [level, axis]);
  d.constrain("angle", [level, axis], foldAngle(typed.angle, texts?.angle));
}
/** The outline of a straight slot between two round ends with their centres at c1 and c2: its two sides. */
function straightSlot(d: Draft, c1: string, c2: string, g: NonNullable<ReturnType<typeof slotGeometry>>): { bottom: string; right: string; top: string; left: string } {
  const a = d.point(g.a), b = d.point(g.b), c = d.point(g.c), e = d.point(g.d);
  const bottom = d.line(a, b), right = d.arc(c2, b, c), top = d.line(c, e), left = d.arc(c1, e, a);
  d.constrain("tangent", [bottom, right]); d.constrain("tangent", [right, top]); d.constrain("tangent", [top, left]); d.constrain("tangent", [left, bottom]);
  d.constrain("equal", [left, right]);
  return { bottom, right, top, left };
}
const SAME_END = "The two ends are in the same place. Click the other end somewhere else.";
const NO_WIDTH = "Click to one side of the slot's centre line to give it a width.";

/** The first two clicks of a straight slot are the same for both kinds: a stroke with a length and a direction. */
const slotStroke: Pick<ShapeSpec, "context" | "fields" | "constrain" | "tidy"> = {
  context: (pts, data) => (pts.length === 1 ? { from: pts[0].p } : pts.length === 2 ? pointsOnly(data) : { relations: false }),
  fields: (pts, c) => (pts.length === 2 ? [{ key: "width", label: "W", unit: "mm", value: 2 * Math.abs(offLine(pts[0].p, pts[1].p, c)) }] : [{ key: "length", label: "L", unit: "mm", value: dist(c, pts[0].p) }, { key: "angle", label: "∠", unit: "deg", value: deg(sub(c, pts[0].p)) }]),
  constrain: (pts, c, typed) => (pts.length === 1 ? strokeEnd(pts[0].p, c, typed) : typed.width !== undefined ? besideLine(pts[0].p, pts[1].p, c, typed.width / 2) : c),
  tidy: (pts, p, step) => (pts.length === 2 ? besideLine(pts[0].p, pts[1].p, p, (Math.round((2 * Math.abs(offLine(pts[0].p, pts[1].p, p))) / step) * step) / 2) : null),
};

export const slot: ShapeSpec = {
  id: "sketch-slot", clicks: 3, ...slotStroke,
  hint: (n) => (n === 0 ? "Click the centre of one end of the slot." : n === 1 ? "Click the centre of the other end, or type the length between them and the direction (Tab)." : "Move out to set the width and click, or type it."),
  accept: (pts, next) => (pts.length === 1 && dist(pts[0].p, next.p) < 1e-7 ? SAME_END : pts.length === 2 && Math.abs(offLine(pts[0].p, pts[1].p, next.p)) < 1e-7 ? NO_WIDTH : true),
  preview: (pts, c) => (pts.length < 2 ? [[pts[0].p, c.p]] : [...slotLines(pts[0].p, pts[1].p, Math.abs(offLine(pts[0].p, pts[1].p, c.p))), [pts[0].p, pts[1].p]]),
  build(d, pts, typed, _chain, texts) {
    const off = offLine(pts[0].p, pts[1].p, pts[2].p), g = slotGeometry(pts[0].p, pts[1].p, Math.abs(off));
    if (!g || g.r < 1e-7) return false;
    const c1 = pointFor(d, pts[0]), c2 = pointFor(d, pts[1]);
    if (c1 === c2) return false;
    const { bottom, top } = straightSlot(d, c1, c2, g), axis = d.line(c1, c2, true);
    holdDirection(d, axis, c1, pts[1], typed, texts);
    dimensionTyped(d, "distance", [axis], "length", typed, texts);
    dimensionTyped(d, "distance", [bottom, top], "width", typed, texts);
    const on = pointUnder(pts[2]); if (on) d.constrain("coincident", [on, off > 0 ? top : bottom]);
    return {};
  },
};

/** The slot given by its far ends: the clicks are the tips of its round ends, and its length is the overall one. */
export const slotOverall: ShapeSpec = {
  id: "sketch-slot-overall", clicks: 3, ...slotStroke,
  hint: (n) => (n === 0 ? "Click one end of the slot, the tip of its round end." : n === 1 ? "Click the other end, or type the overall length and the direction (Tab)." : "Move out to set the width and click, or type it."),
  accept(pts, next) {
    if (pts.length === 1) return dist(pts[0].p, next.p) < 1e-7 ? SAME_END : true;
    if (pts.length < 2) return true;
    const w = 2 * Math.abs(offLine(pts[0].p, pts[1].p, next.p)), l = dist(pts[0].p, pts[1].p);
    return w < 2e-7 ? NO_WIDTH : w > l - 1e-7 ? `A slot is longer than it is wide: this one is ${lenText(l)} long, so its width has to be less.` : true;
  },
  preview(pts, c) {
    if (pts.length < 2) return [[pts[0].p, c.p]];
    const [a, b] = [pts[0].p, pts[1].p], l = dist(a, b), r = Math.min(l / 2, Math.abs(offLine(a, b, c.p))), u = sub(b, a);
    const at = (p: Vec2, k: number): Vec2 => [p[0] + (u[0] / l) * k, p[1] + (u[1] / l) * k];
    // as wide as it is long it would be a circle: that is where it stops
    return [...(r > l / 2 - 1e-7 ? [ring(at(a, l / 2), l / 2)] : slotLines(at(a, r), at(b, -r), r)), [a, b]];
  },
  build(d, pts, typed, _chain, texts) {
    const [a, b] = [pts[0].p, pts[1].p], off = offLine(a, b, pts[2].p), r = Math.abs(off), l = dist(a, b), u = sub(b, a);
    if (r < 1e-7 || 2 * r > l - 1e-7) return false;
    const p1: Vec2 = [a[0] + (u[0] / l) * r, a[1] + (u[1] / l) * r], p2: Vec2 = [b[0] - (u[0] / l) * r, b[1] - (u[1] / l) * r], g = slotGeometry(p1, p2, r);
    if (!g) return false;
    const e1 = pointFor(d, pts[0]), e2 = pointFor(d, pts[1]);
    if (e1 === e2) return false;
    // the centre line runs from tip to tip: the round ends have their centres on it and pass through its ends
    const c1 = d.point(p1), c2 = d.point(p2), { bottom, right, top, left } = straightSlot(d, c1, c2, g), axis = d.line(e1, e2, true);
    d.constrain("coincident", [c1, axis]); d.constrain("coincident", [c2, axis]);
    d.constrain("coincident", [e1, left]); d.constrain("coincident", [e2, right]);
    holdDirection(d, axis, e1, pts[1], typed, texts);
    dimensionTyped(d, "distance", [axis], "length", typed, texts);
    dimensionTyped(d, "distance", [bottom, top], "width", typed, texts);
    const on = pointUnder(pts[2]); if (on) d.constrain("coincident", [on, off > 0 ? top : bottom]);
    return {};
  },
};

// ---------------------------------------------------------------- arc slots
const onRing = (c: Vec2, r: number, t: number): Vec2 => [c[0] + r * Math.cos(t), c[1] + r * Math.sin(t)];
const angleOf = (c: Vec2, p: Vec2): number => Math.atan2(p[1] - c[1], p[0] - c[0]);
/** The centre line of an arc slot: from angle `from`, `turn` radians round (counter-clockwise when more than zero). */
interface Bend { c: Vec2; r: number; from: number; turn: number }

/** Why a slot of width `w` cannot follow a bend, or null. */
function bendProblem(b: Bend, w: number): string | null {
  if (w < 2e-7) return NO_WIDTH;
  if (w > 2 * b.r - 1e-7) return `The slot is too wide for its radius: at ${lenText(b.r)} the width has to be less than ${lenText(2 * b.r)}.`;
  const chord = 2 * b.r * Math.abs(Math.sin(b.turn / 2));
  return Math.abs(b.turn) > Math.PI && chord < w + 1e-7 ? "The two ends of the slot would run into each other. Make it narrower, or end it sooner." : null;
}
/** Its centre line and the lines from the centre to both ends, and with a width the outline. */
function bendLines(b: Bend, w: number): Vec2[][] {
  const to = b.from + b.turn, [lo, hi] = b.turn > 0 ? [b.from, to] : [to, b.from], r = w / 2;
  const spine = [ring(b.c, b.r, lo, hi), [onRing(b.c, b.r, b.from), b.c, onRing(b.c, b.r, to)]];
  if (!(r > 0) || bendProblem(b, w)) return spine;
  return [...spine, ring(b.c, b.r + r, lo, hi), ring(b.c, b.r - r, lo, hi), ring(onRing(b.c, b.r, hi), r, hi, hi + Math.PI), ring(onRing(b.c, b.r, lo), r, lo + Math.PI, lo + TAU)];
}
/**
 * An arc slot: its centre line is a construction arc, and construction lines run from the centre to both ends, for the
 * angle between them.  `ends` are the points at its two ends, in the order they were clicked.
 */
function bentSlot(d: Draft, b: Bend, centre: string, ends: [string, string], w: number, typed: Typed, texts?: Texts): { arc: string; first: string; second: string; sides: [string, string] } | null {
  const [s, e] = b.turn > 0 ? ends : [ends[1], ends[0]];
  const arc = d.arc(centre, s, e, true), first = d.line(centre, ends[0], true), second = d.line(centre, ends[1], true);
  const made = slotOutline(d, arc, w); if (typeof made === "string") return null;
  dimensionTyped(d, "radius", [arc], "radius", typed, texts);
  if (typed.angle !== undefined) d.constrain("angle", [first, second], foldAngle(typed.angle, texts?.angle));
  dimensionTyped(d, "distance", made.sides, "width", typed, texts);
  return { arc, first, second, sides: made.sides };
}
/** The width of an arc slot from the pointer: twice how far it is from the centre line's circle. */
const bendWidth = (b: Bend, p: Vec2): number => 2 * Math.abs(dist(b.c, p) - b.r);
/** Where a typed width puts the pointer: on the side it is on, inside or outside the centre line. */
const besideBend = (b: Bend, p: Vec2, w: number): Vec2 => onRing(b.c, b.r + (dist(b.c, p) < b.r ? -w / 2 : w / 2), angleOf(b.c, p));
/** The same with the width the pointer gives, as a round number. */
const tidyBend = (b: Bend, p: Vec2, step: number): Vec2 => besideBend(b, p, Math.round(bendWidth(b, p) / step) * step);
/** A click for the width that landed on a point puts that side of the slot on it. */
function widthOn(d: Draft, b: Bend, s: Snap, sides: [string, string]): void { const on = pointUnder(s); if (on) d.constrain("coincident", [on, dist(b.c, s.p) < b.r ? sides[0] : sides[1]]); }

export function slotArcCenter(): ShapeSpec {
  // Which way round, and how far, the pointer has gone since the start was placed (as the centre arc has it); once
  // the end is down, how far the slot goes round.
  let last: number | null = null, swept = 0, turn: number | null = null;
  const track = (o: Vec2, s: Vec2, p: Vec2) => {
    const t = angleOf(o, p) - angleOf(o, s);
    let dt = t - (last ?? 0); while (dt > Math.PI) dt -= TAU; while (dt < -Math.PI) dt += TAU;
    swept = Math.max(-TAU * 0.999, Math.min(TAU * 0.999, swept + dt));
    last = t;
  };
  /** How far round it goes with the pointer at `p`: as far as was typed, to the side the pointer went, or to the pointer. */
  const turnTo = (pts: Snap[], p: Vec2, typed: Typed): number => { track(pts[0].p, pts[1].p, p); return typed.angle === undefined ? swept : ((swept < 0 ? -1 : 1) * typed.angle * Math.PI) / 180; };
  const bend = (pts: Snap[], t: number): Bend => ({ c: pts[0].p, r: dist(pts[0].p, pts[1].p), from: angleOf(pts[0].p, pts[1].p), turn: t });
  /** The end's click, on the centre line's circle: towards the pointer, or (`on`) where the curve under it crosses the circle. */
  const endAt = (pts: Snap[], s: Snap, data: SketchData): { p: Vec2; on: boolean } => {
    const b = bend(pts, 0), k = s.on ? resolveEntity(data, s.on) : null;
    if (k && (k.kind === "line" || k.kind === "circle" || k.kind === "arc")) {
      const x = carriersMeet(k, { kind: "circle", id: "", e: { type: "circle", center: "", r: b.r }, c: b.c, r: b.r }).filter((p) => (nearestOn(k, p)?.d ?? 1) < 1e-6 * b.r).sort((p, q) => dist(p, s.p) - dist(q, s.p))[0];
      if (x) return { p: x, on: true };
    }
    return { p: onRing(b.c, b.r, angleOf(b.c, s.p)), on: false };
  };
  return {
    id: "sketch-slot-arc-center", clicks: 4,
    hint: (n) => ["Click the centre the slot turns about.", "Click the middle of one end of the slot, or type its radius.", "Move round the centre and click the other end, or type the angle.", "Move in or out to set the width and click, or type it."][Math.min(n, 3)],
    reset: () => { last = null; swept = 0; turn = null; },
    context: (pts, data) => (pts.length === 1 ? { from: pts[0].p } : pts.length === 3 ? pointsOnly(data) : { relations: false }),
    fields(pts, c) {
      if (pts.length === 1) return [{ key: "radius", label: "R", unit: "mm", value: dist(c, pts[0].p) }];
      return pts.length === 2 ? [{ key: "angle", label: "∠", unit: "deg", value: (Math.abs(swept) * 180) / Math.PI }] : [{ key: "width", label: "W", unit: "mm", value: bendWidth(bend(pts, 0), c) }];
    },
    constrain(pts, c, typed) {
      if (pts.length === 1) return typed.radius === undefined ? c : onRing(pts[0].p, typed.radius, angleOf(pts[0].p, c));
      if (pts.length === 2) { const b = bend(pts, turnTo(pts, c, typed)); return onRing(b.c, b.r, b.from + b.turn); }
      return typed.width === undefined ? c : besideBend(bend(pts, 0), c, typed.width);
    },
    // the end goes to whole degrees, or to a part of one where the circle is large enough on screen
    tidy(pts, p, step) {
      if (pts.length < 2) return null;
      const b = bend(pts, 0); if (pts.length === 3) return tidyBend(b, p, step);
      const least = ((step / b.r) * 180) / Math.PI, by = (([0.1, 0.2, 0.5].find((v) => v >= least) ?? 1) * Math.PI) / 180;
      return onRing(b.c, b.r, b.from + Math.round((angleOf(b.c, p) - b.from) / by) * by);
    },
    accept(pts, next, data, typed) {
      if (pts.length === 1) return dist(pts[0].p, next.p) < 1e-7 ? "The slot needs a radius. Click its end away from the centre." : true;
      if (pts.length === 2) {
        if (dist(next.asked ?? next.p, pts[0].p) < 1e-7) return "Click the other end away from the centre.";
        const t = turnTo(pts, next.asked ?? endAt(pts, next, data).p, typed);
        if (Math.abs(t) * bend(pts, 0).r < 1e-7) return SAME_END;
        if (Math.abs(t) >= TAU * 0.999) return "A slot goes less than all the way round. Type an angle under 360.";
        turn = t;
      }
      return pts.length === 3 ? bendProblem(bend(pts, turn ?? Math.PI), bendWidth(bend(pts, 0), next.p)) ?? true : true;
    },
    preview(pts, c, data, typed = {}) {
      const o = pts[0].p;
      if (pts.length === 1) return [ring(o, dist(c.p, o)), [o, c.p]];
      if (pts.length === 2) return bendLines(bend(pts, turnTo(pts, c.asked ?? endAt(pts, c, data).p, typed)), 0);
      return bendLines(bend(pts, turn ?? turnTo(pts, pts[2].p, {})), bendWidth(bend(pts, 0), c.p));
    },
    build(d, pts, typed, _chain, texts) {
      const end = pts[2], at = endAt(pts, end, d.data), b = bend(pts, turn ?? turnTo(pts, end.asked ?? at.p, typed)), w = bendWidth(b, pts[3].p);
      if (b.r < 1e-7 || Math.abs(b.turn) * b.r < 1e-7 || bendProblem(b, w)) return false;
      const e = onRing(b.c, b.r, b.from + b.turn), centre = pointFor(d, pts[0]), start = pointFor(d, pts[1]);
      // a click on a point that is on the centre line's circle is that point; one off it puts the line from the centre through it
      const on = end.point && dist(end.p, e) < 1e-6 ? end.point : d.point(e);
      if (start === centre || on === start || on === centre) return false;
      const made = bentSlot(d, b, centre, [start, on], w, typed, texts); if (!made) return false;
      const under = pointUnder(end);
      if (under && under !== on) d.constrain("coincident", [under, made.second]);
      else if (at.on && dist(e, at.p) < 1e-6) d.constrain("coincident", [on, end.on!]);
      if (pts[1].horizontal) d.constrain("horizontal", [made.first]); else if (pts[1].vertical) d.constrain("vertical", [made.first]);
      widthOn(d, b, pts[3], made.sides);
      return {};
    },
  };
}

export const slotArc3: ShapeSpec = {
  id: "sketch-slot-arc-3point", clicks: 4,
  hint: (n) => ["Click the middle of one end of the slot.", "Click the middle of the other end.", "Click a point the slot's centre line passes through, or type its radius.", "Move in or out to set the width and click, or type it."][Math.min(n, 3)],
  context: (pts, data) => (pts.length === 3 ? pointsOnly(data) : { relations: false }),
  fields(pts, c) {
    if (pts.length < 2) return [];
    const b = bendThrough(pts[0].p, pts[1].p, pts.length === 2 ? c : pts[2].p); if (!b) return [];
    return pts.length === 2 ? [{ key: "radius", label: "R", unit: "mm", value: b.r }] : [{ key: "width", label: "W", unit: "mm", value: bendWidth(b, c) }];
  },
  constrain(pts, c, typed) {
    if (pts.length === 2 && typed.radius !== undefined) return onRadius(pts[0].p, pts[1].p, c, typed.radius) || c;
    const b = pts.length === 3 ? bendThrough(pts[0].p, pts[1].p, pts[2].p) : null;
    return b && typed.width !== undefined ? besideBend(b, c, typed.width) : c;
  },
  tidy(pts, p, step) { const b = pts.length === 3 ? bendThrough(pts[0].p, pts[1].p, pts[2].p) : null; return b && tidyBend(b, p, step); },
  accept(pts, next, _data, typed) {
    if (pts.length === 1) return dist(pts[0].p, next.p) < 1e-7 ? SAME_END : true;
    if (pts.length < 2) return true;
    const half = dist(pts[0].p, pts[1].p) / 2;
    if (pts.length === 2) return typed.radius !== undefined && typed.radius < half - 1e-9 ? `The ends are ${lenText(2 * half)} apart, so the radius has to be at least ${lenText(half)}.` : bendThrough(pts[0].p, pts[1].p, next.p) ? true : "Those three places are in one line. Click to one side of the line between the ends, or use the Slot tool for a straight slot.";
    const b = bendThrough(pts[0].p, pts[1].p, pts[2].p);
    return (b && bendProblem(b, bendWidth(b, next.p))) ?? true;
  },
  preview(pts, c, _data, typed = {}) {
    const [a, e] = [pts[0].p, (pts[1] || c).p];
    if (pts.length < 2 || (typed.radius !== undefined && pts.length === 2 && typed.radius < dist(a, e) / 2 - 1e-9)) return [[a, e]];
    const b = bendThrough(a, e, pts.length === 2 ? c.p : pts[2].p);
    return b ? bendLines(b, pts.length === 3 ? bendWidth(b, c.p) : 0) : [[a, e]];
  },
  build(d, pts, typed, _chain, texts) {
    const b = bendThrough(pts[0].p, pts[1].p, pts[2].p); if (!b) return false;
    const w = bendWidth(b, pts[3].p); if (bendProblem(b, w)) return false;
    const ends: [string, string] = [pointFor(d, pts[0]), pointFor(d, pts[1])]; if (ends[0] === ends[1]) return false;
    const made = bentSlot(d, b, d.point(b.c), ends, w, typed, texts); if (!made) return false;
    const on = pointUnder(pts[2]); if (on) d.constrain("coincident", [on, made.arc]);
    widthOn(d, b, pts[3], made.sides);
    return {};
  },
};
/** The bend from one place to another through a third, or null when they are in line. */
function bendThrough(a: Vec2, e: Vec2, m: Vec2): Bend | null {
  const c = circumcentre(a, e, m); if (!c) return null;
  const r = dist(c, a), size = dist(a, e); if (size < 1e-9 || !(r < size * 1e5)) return null;
  const from = angleOf(c, a), ccw = ccwThrough(c, a, e, m), to = angleOf(c, e);
  let turn = to - from; if (ccw) { while (turn <= 1e-12) turn += TAU; } else while (turn >= -1e-12) turn -= TAU;
  return { c, r, from, turn };
}
/**
 * The place nearest the pointer on the arc of a typed radius from one end to the other, on the pointer's side of them:
 * the short way round, or the long way when the pointer is out past a half circle.  Null: the ends are too far apart.
 */
function onRadius(a: Vec2, e: Vec2, p: Vec2, r: number): Vec2 | null {
  const half = dist(a, e) / 2; if (half < 1e-9 || r < half - 1e-9) return null;
  const m: Vec2 = [(a[0] + e[0]) / 2, (a[1] + e[1]) / 2], off = offLine(a, e, p), way = off < 0 ? -1 : 1, u = sub(e, a), n: Vec2 = [(-u[1] / (2 * half)) * way, (u[0] / (2 * half)) * way];
  const far = dist(p, m) > half ? 1 : -1, k = Math.sqrt(Math.max(0, r * r - half * half)) * far, c: Vec2 = [m[0] + n[0] * k, m[1] + n[1] * k];
  // not close to an end: three places that nearly run together say little about a radius
  const q = onRing(c, r, angleOf(c, p)), out = (q[0] - m[0]) * n[0] + (q[1] - m[1]) * n[1];
  return dist(c, p) > 1e-9 && out > (k + r) / 4 ? q : [c[0] + n[0] * r, c[1] + n[1] * r];
}

// ---------------------------------------------------------------- point
export const point: ShapeSpec = {
  id: "sketch-point", clicks: 1,
  hint: () => "Click to place a point.",
  preview: () => [],
  build(d, pts) { if (pts[0].point) return false; pointFor(d, pts[0]); return {}; },
};
