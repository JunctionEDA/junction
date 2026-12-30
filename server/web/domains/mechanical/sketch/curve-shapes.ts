// curve-shapes.ts — the drawing tools added for the rest of a sketch toolbar: aligned rectangle, circles through two
// or three points and circles that touch two or three curves, polygons, ellipses, conics, splines and Bézier curves.
// Each is a ShapeSpec for the engine in sketch/draw.ts, like the ones in sketch/shapes.ts; the curves themselves are
// sketch/curves.ts, and which circles touch what is sketch/tangent-circles.ts.
//
// As there, every shape is built constrained the way a person means it: a polygon is regular, an aligned
// rectangle stays a rectangle, a control-point spline's control polygon is drawn as construction lines that
// can be dimensioned and constrained.
import type { Vec2 } from "../core/geometry";
import { ellipseNurbs, interpolate, nurbsAt, samplePiece, type Nurbs } from "./curves";
import { lenText } from "./dims";
import type { ShapeSpec, Typed } from "./draw";
import type { SketchData } from "./format";
import { pointFor, type Snap } from "./infer";
import { circumcentre, dimensionTyped, pointUnder } from "./shapes";
import { dist, mid, resolveEntity } from "./refs";
import { fixedPair, isTouchable, nearestPicks, touchingThree, touchingTwo, touchingTwoOfRadius, type Touchable, type TouchingCircle } from "./tangent-circles";

const TAU = Math.PI * 2;
const sub = (a: Vec2, b: Vec2): Vec2 => [a[0] - b[0], a[1] - b[1]];
const len = (a: Vec2): number => Math.hypot(a[0], a[1]);
const ring = (c: Vec2, r: number, a0 = 0, a1 = TAU): Vec2[] => {
  const n = Math.max(8, Math.ceil((Math.abs(a1 - a0) / TAU) * 72)), out: Vec2[] = [];
  for (let i = 0; i <= n; i++) { const t = a0 + ((a1 - a0) * i) / n; out.push([c[0] + r * Math.cos(t), c[1] + r * Math.sin(t)]); }
  return out;
};
const sampled = (n: Nurbs | null): Vec2[] => (n ? samplePiece({ nurbs: n, t0: n.knots[n.degree], t1: n.knots[n.poles.length], closed: false }, undefined, undefined, 16) : []);
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

// ---------------------------------------------------------------- aligned rectangle
/** The four corners of the rectangle on the edge a→b, as wide as `c` is from that edge (to the side c is on). */
function aligned(a: Vec2, b: Vec2, c: Vec2): Vec2[] | null {
  const u = sub(b, a), l = len(u); if (l < 1e-9) return null;
  const n: Vec2 = [-u[1] / l, u[0] / l], h = (c[0] - a[0]) * n[0] + (c[1] - a[1]) * n[1];
  if (Math.abs(h) < 1e-9) return null;
  return [a, b, [b[0] + n[0] * h, b[1] + n[1] * h], [a[0] + n[0] * h, a[1] + n[1] * h]];
}
export const alignedRectangle: ShapeSpec = {
  id: "sketch-aligned-rectangle", clicks: 3,
  hint: (n) => (n === 0 ? "Click where one edge of the rectangle starts." : n === 1 ? "Click where that edge ends, or type its length." : "Move out to set the width and click, or type it."),
  context: (pts) => (pts.length === 1 ? { from: pts[0].p } : { relations: false }),
  fields: (pts, c) => {
    if (pts.length === 1) return [{ key: "length", label: "L", unit: "mm", value: dist(c, pts[0].p) }];
    const q = aligned(pts[0].p, pts[1].p, c);
    return [{ key: "width", label: "W", unit: "mm", value: q ? dist(q[1], q[2]) : 0 }];
  },
  constrain(pts, c, typed) {
    if (pts.length === 1 && typed.length !== undefined) { const v = sub(c, pts[0].p), l = len(v) || 1; return [pts[0].p[0] + (v[0] / l) * typed.length, pts[0].p[1] + (v[1] / l) * typed.length]; }
    if (pts.length === 2 && typed.width !== undefined) {
      const a = pts[0].p, b = pts[1].p, u = sub(b, a), l = len(u) || 1, n: Vec2 = [-u[1] / l, u[0] / l];
      const side = (c[0] - a[0]) * n[0] + (c[1] - a[1]) * n[1] < 0 ? -1 : 1;
      return [b[0] + n[0] * typed.width * side, b[1] + n[1] * typed.width * side];
    }
    return c;
  },
  preview(pts, c) {
    if (pts.length < 2) return [[pts[0].p, c.p]];
    const q = aligned(pts[0].p, pts[1].p, c.p);
    return q ? [[...q, q[0]]] : [[pts[0].p, pts[1].p]];
  },
  build(d, pts, typed, _chain, texts) {
    const q = aligned(pts[0].p, pts[1].p, pts[2].p); if (!q) return false;
    const p0 = pointFor(d, pts[0]), p1 = pointFor(d, pts[1]);
    if (p0 === p1) return false;
    const p = [p0, p1, d.point(q[2]), d.point(q[3])];
    const l = [0, 1, 2, 3].map((i) => d.line(p[i], p[(i + 1) % 4]));
    d.constrain("perpendicular", [l[0], l[1]]); d.constrain("parallel", [l[0], l[2]]); d.constrain("parallel", [l[1], l[3]]);
    if (pts[1].horizontal) d.constrain("horizontal", [l[0]]); else if (pts[1].vertical) d.constrain("vertical", [l[0]]);
    dimensionTyped(d, "distance", [l[0]], "length", typed, texts);
    dimensionTyped(d, "distance", [l[1]], "width", typed, texts);
    return {};
  },
};

// ---------------------------------------------------------------- circles through two and three points
const SAME_PLACE = "That is the same place as before. Click another one.";

/**
 * The circle on a diameter.  An end clicked on an existing point (or the origin) keeps the circle on it, and with
 * both ends tied the diameter between them stays the circle's: its centre is held midway.  An end that slides on a
 * curve, or sits in the middle of a line, needs a point of its own, so the diameter is drawn then, as construction.
 */
export const circle2: ShapeSpec = {
  id: "sketch-circle-2point", clicks: 2, drag: true,
  hint: (n) => (n ? "Click the other end of the diameter, or type the diameter." : "Click one end of a diameter of the circle."),
  // level or upright is only worth a constraint when the first end is held by something
  context: (pts) => (pts.length && pointUnder(pts[0]) ? { from: pts[0].p } : { relations: false }),
  fields: (pts, c) => [{ key: "diameter", label: "Ø", unit: "mm", value: dist(c, pts[0].p) }],
  constrain: (pts, c, typed) => { const o = pts[0].p, v = sub(c, o), l = len(v); return typed.diameter === undefined ? c : l < 1e-12 ? [o[0] + typed.diameter, o[1]] : [o[0] + (v[0] / l) * typed.diameter, o[1] + (v[1] / l) * typed.diameter]; },
  accept: (pts, next) => (pts.length && dist(pts[0].p, next.p) < 1e-7 ? "Both ends of the diameter are in the same place. Click the other end somewhere else." : true),
  preview: (pts, c) => [ring(mid(pts[0].p, c.p), dist(pts[0].p, c.p) / 2), [pts[0].p, c.p]],
  build(d, pts, typed, _chain, texts) {
    const [a, b] = pts, l = dist(a.p, b.p); if (l < 1e-7) return false;
    const held = [pointUnder(a), pointUnder(b)], slides = [a, b].some((s) => !pointUnder(s) && !!(s.midpoint || s.on));
    const centre = d.point(mid(a.p, b.p));
    if (slides) {
      const [p, q] = [pointFor(d, a), pointFor(d, b)]; if (p === q) return false;
      d.constrain("midpoint", [centre, d.line(p, q, true)]);
      const id = d.circle(centre, round6(l / 2)); d.constrain("coincident", [p, id]);
      dimensionTyped(d, "diameter", [id], "diameter", typed, texts);
      return {};
    }
    const id = d.circle(centre, round6(l / 2)), on = held[0] || held[1];
    if (on) d.constrain("coincident", [on, id]);
    if (held[0] && held[1]) d.constrain("symmetric", [held[0], held[1], centre]);
    else if (on && b.horizontal) d.constrain("horizontal", [on, centre]); else if (on && b.vertical) d.constrain("vertical", [on, centre]);
    dimensionTyped(d, "diameter", [id], "diameter", typed, texts);
    return {};
  },
};

export const circle3: ShapeSpec = {
  id: "sketch-circle-3point", clicks: 3,
  hint: (n) => (n === 0 ? "Click a point on the circle." : n === 1 ? "Click a second point on it." : "Click a third point on it."),
  context: () => ({ relations: false }),
  accept: (pts, next) => (pts.some((s) => dist(s.p, next.p) < 1e-7) ? SAME_PLACE : pts.length === 2 && !circumcentre(pts[0].p, pts[1].p, next.p) ? "Those three points are in one line, so no circle passes through them. Click to one side of the line." : true),
  preview(pts, c) {
    if (pts.length < 2) return [[pts[0].p, c.p]];
    const o = circumcentre(pts[0].p, pts[1].p, c.p);
    return o ? [ring(o, dist(o, c.p))] : [[pts[0].p, pts[1].p]];
  },
  build(d, pts) {
    const o = circumcentre(pts[0].p, pts[1].p, pts[2].p); if (!o) return false;
    const id = d.circle(d.point(o), round6(dist(o, pts[0].p)));
    // the three points are kept, on the circle: they are what the person placed
    for (const s of pts) d.constrain("coincident", [pointFor(d, s), id]);
    return {};
  },
};

// ---------------------------------------------------------------- circles that touch curves
const curveAt = (data: SketchData, s: Snap | undefined): Touchable | null => { const r = s && s.on ? resolveEntity(data, s.on) : null; return isTouchable(r) ? r : null; };

/** A circle a click makes, and what the click ties it to. */
interface Meant {
  k: TouchingCircle;
  /** a third curve the click was on: the circle touches that one too */
  third?: string;
  /** the click was on a point: the circle passes through it; `at` is which picked curve that point is on, so where it touches it */
  through?: boolean; at?: number;
  /** the click was on a point that is the circle's centre */
  centred?: boolean;
}

/**
 * The circle that touches two curves and is as large as the pointer makes it (it passes through the pointer) or as
 * typed; or the one that touches three.  The curves are picked near where the circle should touch them: of the
 * circles that fit, that tells which one is meant, and with three curves X goes on to the next.
 */
export function tangentCircle(curves: 2 | 3): ShapeSpec {
  let shown: TouchingCircle | null = null, why = "";
  /** the circles that touch the three curves in play, and which curves those are; with X, the one that is wanted */
  let fit: TouchingCircle[] = [], playing = "", wanted: { playing: string; fit: TouchingCircle[]; at: number } | null = null;

  const three = (data: SketchData, picks: Snap[]): TouchingCircle | null => {
    const c = picks.map((s) => curveAt(data, s)); fit = [];
    if (c.length !== 3 || !c.every(isTouchable)) return null;
    playing = JSON.stringify(c.map((k) => (k.kind === "line" ? [k.id, k.a, k.b] : [k.id, k.c, k.r])));
    if (wanted && wanted.playing === playing) { fit = wanted.fit; return fit[wanted.at]; }
    fit = nearestPicks(touchingThree(c[0], c[1], c[2]), c, picks.map((s) => s.p));
    return fit[0] || null;
  };

  const two = (data: SketchData, pts: Snap[], s: Snap, typed: Typed): Meant | null => {
    const a = curveAt(data, pts[0]), b = curveAt(data, pts[1]); if (!a || !b) return null;
    const picks = [pts[0].p, pts[1].p], fixed = fixedPair(a, b), under = !s.asked && (pointUnder(s) || s.midpoint);
    if (fixed) { const k = touchingTwo(a, b, picks, s.p); return k && { k, centred: !!under && dist(s.p, k.c) < 1e-6 * k.r }; }
    if (typed.radius !== undefined) { const k = touchingTwo(a, b, picks, s.asked ?? s.p, typed.radius); return k && { k, through: !!under && Math.abs(dist(s.p, k.c) - k.r) < 1e-6 * k.r }; }
    if (s.on && s.on !== a.id && s.on !== b.id) {
      const c = curveAt(data, s), k = c && nearestPicks(touchingThree(a, b, c), [a, b, c], [...picks, s.p])[0];
      if (k) return { k, third: s.on };
    }
    const k = touchingTwo(a, b, picks, s.p); if (!k) return null;
    if (under) { const at = k.at.findIndex((p) => dist(p, s.p) < 1e-6 * k.r); return { k, through: true, ...(at >= 0 ? { at } : {}) }; }
    return { k };
  };

  return {
    id: curves === 2 ? "sketch-circle-tangent2" : "sketch-circle-tangent3", clicks: 3,
    hint(n) {
      if (n === 0) return "Click the first line, circle or arc the new circle touches, near where it should touch it.";
      if (n === 1) return "Click the second one.";
      if (why) return why;
      if (curves === 2) return "Move to set the size and click, or type the radius.";
      return fit.length > 1 ? `Click the third one. ${fit.length} circles touch all three: X shows the next.` : "Click the third one.";
    },
    picks: (n) => (n < curves ? (e) => e.type === "line" || e.type === "circle" || e.type === "arc" : null),
    context: () => ({ relations: false }),
    // the circle through the pointer, with its radius a round number: the click goes to where that one passes
    tidy(pts, p, step, data) {
      const a = curveAt(data, pts[0]), b = curveAt(data, pts[1]); if (pts.length !== 2 || !a || !b || fixedPair(a, b)) return null;
      const k = touchingTwo(a, b, [pts[0].p, pts[1].p], p); if (!k) return null;
      const t = touchingTwoOfRadius(a, b, Math.max(step, Math.round(k.r / step) * step)).filter((x) => x.side.every((v, i) => v === k.side[i])).sort((x, y) => dist(x.c, k.c) - dist(y.c, k.c))[0];
      if (!t || dist(t.c, k.c) > 4 * step) return p;
      const l = dist(p, t.c); return l < 1e-12 ? p : [t.c[0] + ((p[0] - t.c[0]) / l) * t.r, t.c[1] + ((p[1] - t.c[1]) / l) * t.r];
    },
    reset: () => { shown = null; fit = []; wanted = null; why = ""; },
    key(ev, pts) {
      if (curves !== 3 || (ev.key !== "x" && ev.key !== "X") || !pts.length) return false;
      if (pts.length === 2 && fit.length > 1 && shown) wanted = { playing, fit, at: (fit.indexOf(shown) + 1) % fit.length };
      return true;
    },
    accept(pts, next, data, typed) {
      if (pts.length === 2 && curves === 2) return two(data, pts, next, typed) ? true : typed.radius !== undefined ? `No circle of radius ${lenText(typed.radius)} touches both of them.` : "No circle through that place touches both of them. Click somewhere else.";
      const k = curveAt(data, next); if (!k) return "Click a line, a circle or an arc.";
      if (pts.some((s) => s.on === next.on)) return "That one is picked already. Click another line, circle or arc.";
      for (const s of pts) { const o = curveAt(data, s); if (o && fixedPair(o, k) === "same") return `${k.kind === "line" ? "Those two lines are in one line" : "Those two are parts of one circle"}, so they say the same. Click another one.`; }
      return pts.length < 2 || three(data, [...pts, next]) ? true : "No circle touches all three of those. Click another one.";
    },
    fields(pts, _c, data) {
      const a = curveAt(data, pts[0]), b = curveAt(data, pts[1]);
      return curves === 2 && pts.length === 2 && a && b && !fixedPair(a, b) ? [{ key: "radius", label: "R", unit: "mm", value: shown ? shown.r : 0 }] : [];
    },
    constrain(pts, c, typed, data) {
      const m = typed.radius !== undefined && pts.length === 2 ? two(data, pts, { p: c, hints: [], guides: [] }, typed) : null; if (!m) return c;
      const { k } = m, l = dist(c, k.c), u = l < 1e-12 ? [1, 0] : [(c[0] - k.c[0]) / l, (c[1] - k.c[1]) / l];
      return [k.c[0] + u[0] * k.r, k.c[1] + u[1] * k.r];
    },
    preview(pts, c, data, typed = {}) {
      shown = null; fit = []; why = "";
      if (pts.length < 2) return [];
      if (curves === 3) {
        if (!c.on || pts.some((s) => s.on === c.on)) return [];
        shown = three(data, [...pts, c]);
        if (!shown) why = "No circle touches all three of those. Click another one.";
      } else {
        const a = curveAt(data, pts[0]), b = curveAt(data, pts[1]), fixed = a && b && fixedPair(a, b);
        shown = two(data, pts, c, typed)?.k || null;
        if (fixed) why = `${fixed === "parallel" ? "The lines are parallel" : "Both have one centre"}, so they set the size. Click where the circle goes.`;
        else if (!shown && typed.radius !== undefined) why = `No circle of radius ${lenText(typed.radius)} touches both of them.`;
      }
      return shown ? [ring(shown.c, shown.r)] : [];
    },
    dots: () => (shown ? [shown.c, ...shown.at] : []),
    build(d, pts, typed, _chain, texts) {
      const k3 = curves === 3 ? three(d.data, pts) : null, m: Meant | null = curves === 3 ? k3 && { k: k3 } : two(d.data, pts, pts[2], typed);
      if (!m) return false;
      const on = (curves === 3 ? pts : pts.slice(0, 2)).map((s) => s.on!), centre = m.centred ? pointFor(d, pts[2]) : d.point(m.k.c), id = d.circle(centre, round6(m.k.r));
      // where it touches a curve at a given point, the line from there to the centre is square to the curve: through a
      // point on the curve, "tangent" would say that with two circles that only just meet, which holds nothing firmly
      on.forEach((c, i) => { if (i !== m.at) d.constrain("tangent", [c, id]); });
      if (m.third) d.constrain("tangent", [m.third, id]);
      if (m.through) {
        const spoke = m.at !== undefined || !!pts[2].midpoint, p = spoke ? pointFor(d, pts[2]) : pointUnder(pts[2])!;
        d.constrain("coincident", [p, id]);
        if (spoke) { const l = d.line(p, centre, true); if (m.at !== undefined) d.constrain("normal", [l, on[m.at]]); }
      }
      if (!fixedOf(d.data, pts)) dimensionTyped(d, "radius", [id], "radius", typed, texts);
      return {};
    },
  };
}
const fixedOf = (data: SketchData, pts: Snap[]): boolean => { const a = curveAt(data, pts[0]), b = curveAt(data, pts[1]); return !!a && !!b && !!fixedPair(a, b); };

// ---------------------------------------------------------------- polygons
let sides = 6;
/** The corners of a regular polygon about `c` with a corner at `v` (inscribed) or an edge's middle at `v`. */
function polygonCorners(c: Vec2, v: Vec2, n: number, circumscribed: boolean): Vec2[] | null {
  const r0 = dist(c, v); if (r0 < 1e-9 || n < 3) return null;
  const a0 = Math.atan2(v[1] - c[1], v[0] - c[0]) - (circumscribed ? Math.PI / n : 0), R = circumscribed ? r0 / Math.cos(Math.PI / n) : r0;
  const out: Vec2[] = [];
  for (let i = 0; i < n; i++) { const t = a0 + (TAU * i) / n; out.push([c[0] + R * Math.cos(t), c[1] + R * Math.sin(t)]); }
  return out;
}
export function polygon(circumscribed: boolean): ShapeSpec {
  return {
    id: circumscribed ? "sketch-polygon-circumscribed" : "sketch-polygon", clicks: 2,
    hint: (n) => (n ? `Click ${circumscribed ? "the middle of a side" : "a corner"}, or type the ${circumscribed ? "circle's" : "circle's"} diameter or the number of sides (Tab between them).` : `Click the centre of the polygon (${sides} sides).`),
    context: () => ({ relations: false }),
    fields: (pts, c) => [{ key: "diameter", label: "Ø", unit: "mm", value: 2 * dist(c, pts[0].p) }, { key: "sides", label: "N", unit: "n", value: sides }],
    constrain(pts, c, typed) {
      if (typed.sides !== undefined) sides = Math.max(3, Math.min(64, Math.round(typed.sides)));
      if (typed.diameter === undefined) return c;
      const o = pts[0].p, v = sub(c, o), l = len(v) || 1;
      return [o[0] + (v[0] / l) * typed.diameter / 2, o[1] + (v[1] / l) * typed.diameter / 2];
    },
    preview(pts, c) {
      const q = polygonCorners(pts[0].p, c.p, sides, circumscribed);
      return q ? [[...q, q[0]], ring(pts[0].p, dist(pts[0].p, c.p))] : [];
    },
    build(d, pts, typed, _chain, texts) {
      if (typed.sides !== undefined) sides = Math.max(3, Math.min(64, Math.round(typed.sides)));
      const q = polygonCorners(pts[0].p, pts[1].p, sides, circumscribed); if (!q) return false;
      const centre = pointFor(d, pts[0]);
      const p = q.map((v) => d.point(v)), l = p.map((_, i) => d.line(p[i], p[(i + 1) % p.length]));
      // a polygon whose sides are equal and whose corners are on a circle is regular
      const outer = d.circle(centre, round6(dist(pts[0].p, q[0])), true);
      for (const id of p) d.constrain("coincident", [id, outer]);
      for (let i = 1; i < l.length; i++) d.constrain("equal", [l[0], l[i]]);
      let sized = outer;
      if (circumscribed) { sized = d.circle(centre, round6(dist(pts[0].p, pts[1].p)), true); d.constrain("tangent", [l[l.length - 1], sized]); }
      dimensionTyped(d, "diameter", [sized], "diameter", typed, texts);
      return {};
    },
    reset() { /* the number of sides is remembered for the next polygon */ },
  };
}

// ---------------------------------------------------------------- ellipses
/** The minor radius an ellipse about c with its major axis towards m gets from a pointer at p. */
function minorOf(c: Vec2, m: Vec2, p: Vec2): number {
  const u = sub(m, c), l = len(u); if (l < 1e-12) return 0;
  return Math.abs(u[0] * (p[1] - c[1]) - u[1] * (p[0] - c[0])) / l;
}
function ellipsePoints(c: Vec2, m: Vec2, b: number, e0 = 0, e1 = TAU): Vec2[] {
  const a = dist(c, m); if (a < 1e-9 || b < 1e-9) return [];
  return sampled(ellipseNurbs(c, [(m[0] - c[0]) / a, (m[1] - c[1]) / a], a, b, e0, e1));
}
/** The eccentric angle of the point of an ellipse in the direction of p from its centre. */
function angleOn(c: Vec2, m: Vec2, b: number, p: Vec2): number {
  const a = dist(c, m), u: Vec2 = [(m[0] - c[0]) / a, (m[1] - c[1]) / a], dx = p[0] - c[0], dy = p[1] - c[1];
  return Math.atan2((-u[1] * dx + u[0] * dy) / b, (u[0] * dx + u[1] * dy) / a);
}
function onEllipse(c: Vec2, m: Vec2, b: number, t: number): Vec2 {
  const a = dist(c, m), u: Vec2 = [(m[0] - c[0]) / a, (m[1] - c[1]) / a];
  return [c[0] + a * Math.cos(t) * u[0] - b * Math.sin(t) * u[1], c[1] + a * Math.cos(t) * u[1] + b * Math.sin(t) * u[0]];
}
const ellipseFields = (pts: Snap[], c: Vec2) => (pts.length === 1 ? [{ key: "major", label: "R", unit: "mm" as const, value: dist(c, pts[0].p) }] : pts.length === 2 ? [{ key: "minor", label: "r", unit: "mm" as const, value: minorOf(pts[0].p, pts[1].p, c) }] : []);
const ellipseConstrain = (pts: Snap[], c: Vec2, typed: { [k: string]: number }): Vec2 => {
  const o = pts[0].p;
  if (pts.length === 1 && typed.major !== undefined) { const v = sub(c, o), l = len(v) || 1; return [o[0] + (v[0] / l) * typed.major, o[1] + (v[1] / l) * typed.major]; }
  if (pts.length === 2 && typed.minor !== undefined) {
    const u = sub(pts[1].p, o), l = len(u) || 1, n: Vec2 = [-u[1] / l, u[0] / l], side = (c[0] - o[0]) * n[0] + (c[1] - o[1]) * n[1] < 0 ? -1 : 1;
    return [o[0] + n[0] * typed.minor * side, o[1] + n[1] * typed.minor * side];
  }
  return c;
};

export const ellipse: ShapeSpec = {
  id: "sketch-ellipse", clicks: 3,
  hint: (n) => (n === 0 ? "Click the centre of the ellipse." : n === 1 ? "Click the end of its major axis, or type the major radius." : "Move out to set the minor radius and click, or type it."),
  context: (pts) => (pts.length === 1 ? { from: pts[0].p } : { relations: false }),
  fields: ellipseFields,
  constrain: ellipseConstrain,
  preview(pts, c) {
    if (pts.length < 2) return [[pts[0].p, c.p]];
    return [ellipsePoints(pts[0].p, pts[1].p, minorOf(pts[0].p, pts[1].p, c.p)), [pts[0].p, pts[1].p]];
  },
  build(d, pts, typed, _chain, texts) {
    const b = minorOf(pts[0].p, pts[1].p, pts[2].p);
    if (b < 1e-7 || dist(pts[0].p, pts[1].p) < 1e-7) return false;
    const c = pointFor(d, pts[0]), m = pointFor(d, pts[1]);
    if (c === m) return false;
    const id = d.id("e");
    d.set(id, { type: "ellipse", center: c, major: m, minor: round6(Math.min(b, dist(pts[0].p, pts[1].p))), ...(d.construction ? { construction: true } : {}) });
    if (pts[1].horizontal) d.constrain("horizontal", [c, m]); else if (pts[1].vertical) d.constrain("vertical", [c, m]);
    dimensionTyped(d, "distance", [c, m], "major", typed, texts);
    return {};
  },
};

export function partialEllipse(): ShapeSpec {
  // which way round the pointer has gone from the start
  let swept = 0, last: number | null = null;
  const track = (t: number) => { if (last !== null) { let dt = t - last; while (dt > Math.PI) dt -= TAU; while (dt < -Math.PI) dt += TAU; swept += dt; } last = t; swept = Math.max(-TAU * 0.999, Math.min(TAU * 0.999, swept)); };
  return {
    id: "sketch-partial-ellipse", clicks: 5,
    hint: (n) => ["Click the centre of the ellipse.", "Click the end of its major axis, or type the major radius.", "Move out to set the minor radius and click, or type it.", "Click where the partial ellipse starts.", "Move round and click where it ends."][Math.min(n, 4)],
    context: (pts) => (pts.length === 1 ? { from: pts[0].p } : { relations: false }),
    fields: ellipseFields,
    constrain: ellipseConstrain,
    reset: () => { swept = 0; last = null; },
    preview(pts, c) {
      if (pts.length < 2) return [[pts[0].p, c.p]];
      const [o, m] = [pts[0].p, pts[1].p];
      if (pts.length === 2) return [ellipsePoints(o, m, minorOf(o, m, c.p)), [o, m]];
      const b = minorOf(o, m, pts[2].p);
      if (pts.length === 3) { last = null; swept = 0; return [ellipsePoints(o, m, b), [o, c.p]]; }
      const t0 = angleOn(o, m, b, pts[3].p);
      track(angleOn(o, m, b, c.p) - t0);
      return [swept >= 0 ? ellipsePoints(o, m, b, t0, t0 + swept) : ellipsePoints(o, m, b, t0 + swept, t0)];
    },
    build(d, pts) {
      const [o, m] = [pts[0].p, pts[1].p], b = Math.min(minorOf(o, m, pts[2].p), dist(o, m));
      if (b < 1e-7 || dist(o, m) < 1e-7) return false;
      const t0 = angleOn(o, m, b, pts[3].p);
      track(angleOn(o, m, b, pts[4].p) - t0);
      if (Math.abs(swept) < 1e-6) return false;
      const t1 = t0 + swept, s = onEllipse(o, m, b, Math.min(t0, t1)), e = onEllipse(o, m, b, Math.max(t0, t1));
      const c = pointFor(d, pts[0]), mj = d.point(m);   // the major-axis point is the curve's own (a click there is only a place)
      const start = d.point(s), end = d.point(e);
      const id = d.id("e");
      d.set(id, { type: "ellipticalArc", center: c, major: mj, minor: round6(b), start, end, ...(d.construction ? { construction: true } : {}) });
      return {};
    },
  };
}

// ---------------------------------------------------------------- conic
let rho = 0.5;
const conicNurbs = (s: Vec2, a: Vec2, e: Vec2, r: number): Nurbs => ({ degree: 2, poles: [s, a, e], weights: [1, r / (1 - r), 1], knots: [0, 0, 0, 1, 1, 1] });
export const conic: ShapeSpec = {
  id: "sketch-conic", clicks: 3,
  hint: (n) => (n === 0 ? "Click where the conic starts." : n === 1 ? "Click where it ends." : `Click its control point (where its end tangents meet). Rho ${rho} (Tab, then type 0.5 for a parabola, less for an ellipse, more for a hyperbola).`),
  context: (pts) => (pts.length === 1 ? { from: pts[0].p } : { relations: false }),
  fields: (pts) => (pts.length === 2 ? [{ key: "rho", label: "ρ", unit: "n", value: rho }] : []),
  constrain(_pts, c, typed) { if (typed.rho !== undefined && typed.rho > 0 && typed.rho < 1) rho = typed.rho; return c; },
  preview(pts, c) {
    if (pts.length < 2) return [[pts[0].p, c.p]];
    return [sampled(conicNurbs(pts[0].p, c.p, pts[1].p, rho)), [pts[0].p, c.p, pts[1].p]];
  },
  build(d, pts, typed) {
    if (typed.rho !== undefined && typed.rho > 0 && typed.rho < 1) rho = typed.rho;
    const [s, e, a] = [pts[0].p, pts[1].p, pts[2].p];
    if (dist(s, e) < 1e-7 || Math.abs((e[0] - s[0]) * (a[1] - s[1]) - (e[1] - s[1]) * (a[0] - s[0])) < 1e-9) return false;
    const start = pointFor(d, pts[0]), end = pointFor(d, pts[1]);
    if (start === end) return false;
    const apex = pointFor(d, pts[2]);
    // the tangents at its ends, through the control point, as construction lines (to constrain and dimension)
    d.line(start, apex, true); d.line(end, apex, true);
    const id = d.id("q");
    d.set(id, { type: "conic", start, apex, end, rho, ...(d.construction ? { construction: true } : {}) });
    return {};
  },
};

// ---------------------------------------------------------------- splines
let handles = false;
/** A spline's last click closes it when it is back on the first point (or within a whisker of it). */
function closes(pts: Snap[]): boolean {
  if (pts.length < 4) return false;
  const a = pts[0], b = pts[pts.length - 1];
  if (a.point && b.point === a.point) return true;
  let size = 0;
  for (const p of pts) size = Math.max(size, dist(p.p, a.p));
  return dist(a.p, b.p) <= size * 0.02;
}
/** The spline tool: through the points clicked; Enter ends it, a click back on the first point closes it. */
export const spline: ShapeSpec = {
  id: "sketch-spline", clicks: 200, min: 2,
  hint: (n) => (n === 0 ? `Click where the spline starts. H: ${handles ? "with" : "without"} end handles.` : n === 1 ? "Click the next point." : "Click the next point; Enter ends the spline, a click on its first point closes it."),
  context: (pts) => (pts.length ? { from: pts[pts.length - 1].p, relations: false } : {}),
  done: closes,
  key: (ev) => { if (ev.key !== "h" && ev.key !== "H") return false; handles = !handles; return true; },
  preview(pts, c) {
    const p = [...pts.map((s) => s.p), c.p].filter((v, i, a) => !i || dist(v, a[i - 1]) > 1e-9);
    return p.length >= 2 ? [sampled(interpolate(p, false, null, null))] : [];
  },
  build(d, pts) {
    const closed = closes(pts);
    let s = (closed ? pts.slice(0, -1) : pts).filter((v, i, a) => !i || dist(v.p, a[i - 1].p) > 1e-9);
    if (s.length < 2) return false;
    const ids = s.map((x) => pointFor(d, x));
    if (new Set(ids).size !== ids.length) return false;
    const id = d.id("s");
    const e: { [k: string]: unknown } = { type: "spline", points: ids };
    if (closed) e.closed = true;
    else if (handles) {
      // a handle at each end: the first control point of the end span, joined to the end by a construction line
      const n = interpolate(s.map((x) => x.p), false, null, null);
      if (n) {
        const h0 = d.point(n.poles[1]), h1 = d.point(n.poles[n.poles.length - 2]);
        d.line(ids[0], h0, true); d.line(ids[ids.length - 1], h1, true);
        e.startHandle = h0; e.endHandle = h1;
      }
    }
    if (d.construction) e.construction = true;
    d.set(id, e as never);
    return {};
  },
};

function controlSpline(id: string, bezier: boolean): ShapeSpec {
  return {
    id, clicks: bezier ? 12 : 200, min: bezier ? 3 : 2,
    hint: (n) => (n === 0 ? (bezier ? "Click the first point of the Bézier curve." : "Click the first control point.") : n < 2 ? "Click the next control point." : `Click the next control point; Enter ends the ${bezier ? "curve" : "spline"}.`),
    context: (pts) => (pts.length ? { from: pts[pts.length - 1].p, relations: false } : {}),
    preview(pts, c) {
      const p = [...pts.map((s) => s.p), c.p];
      const degree = bezier ? p.length - 1 : Math.min(3, p.length - 1);
      if (degree < 1) return [];
      const knots: number[] = [];
      for (let i = 0; i <= degree; i++) knots.push(0);
      for (let i = 1; i < p.length - degree; i++) knots.push(i);
      for (let i = 0; i <= degree; i++) knots.push(p.length - degree);
      const n: Nurbs = { degree, poles: p, weights: null, knots };
      const out: Vec2[] = [];
      for (let i = 0; i <= 96; i++) out.push(nurbsAt(n, (knots[knots.length - 1] * i) / 96));
      return [out, p];
    },
    build(d, pts) {
      const s = pts.filter((v, i, a) => !i || dist(v.p, a[i - 1].p) > 1e-9);
      if (s.length < (bezier ? 3 : 2)) return false;
      const ids = s.map((x) => pointFor(d, x));
      if (new Set(ids).size !== ids.length) return false;
      for (let i = 1; i < ids.length; i++) d.line(ids[i - 1], ids[i], true);   // the control polygon
      const degree = bezier ? ids.length - 1 : Math.min(3, ids.length - 1);
      d.set(d.id("z"), { type: "bspline", poles: ids, degree, ...(d.construction ? { construction: true } : {}) });
      return {};
    },
  };
}
export const controlPointSpline = controlSpline("sketch-control-spline", false);
export const bezier = controlSpline("sketch-bezier", true);
