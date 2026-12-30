// tangent-circles.ts — the circles that touch given lines, circles and arcs: two of them with a radius or a point
// to pass through, or three of them (the problem of Apollonius, in all its cases), and which of the circles a
// person means, from where the curves were picked and where the pointer is.  Pure geometry on the carriers: a
// line goes on past its ends and an arc is its whole circle; a touch on the drawn part is preferred to one off it.
//
// A circle with centre X and radius r touches
//   a line with unit normal n, n·x = d, when      n·X − d = s·r           s = ±1: the side of the line it is on
//   a circle about c of radius R when             |X − c|² = (r + s·R)²   s = 1: beside it, −1: inside it or round it
// and it passes through a point when it touches a circle of radius 0 there.  In (X, r) a line gives a plane, and
// so does the difference of two circles; so two planes make a line, and one circle's equation on that line is a
// quadratic.  That is solved for every choice of signs.
import type { Vec2 } from "../core/geometry";
import { nearestOn } from "./infer";
import { dist, type Resolved } from "./refs";

/** What a circle can be made to touch. */
export type Touchable = Exclude<Resolved, { kind: "point" | "curve" }>;
export const isTouchable = (r: Resolved | null | undefined): r is Touchable => !!r && (r.kind === "line" || r.kind === "circle" || r.kind === "arc");

export interface TouchingCircle {
  c: Vec2; r: number;
  /** where it touches each of the curves, in their order */
  at: Vec2[];
  /** which side of each curve it is on (the `s` above): circles with the same signs are one family */
  side: number[];
}

type Row = [number, number, number, number];   // p·(x, y, r) = e, as [px, py, pr, e]
type Shape = { line: true; n: Vec2; d: number } | { line: false; c: Vec2; r: number };

const sub = (a: Vec2, b: Vec2): Vec2 => [a[0] - b[0], a[1] - b[1]];
const dot = (a: Vec2, b: Vec2): number => a[0] * b[0] + a[1] * b[1];
const unit = (v: Vec2): Vec2 => { const l = Math.hypot(v[0], v[1]) || 1; return [v[0] / l, v[1] / l]; };

// ---------------------------------------------------------------- the curves in a frame of their own size
/** The curves moved to the middle of what is asked about and scaled to about 1, so one tolerance fits a watch and a bridge. */
interface Local { shapes: Shape[]; o: Vec2; k: number }
function local(curves: readonly Touchable[], points: readonly Vec2[]): Local {
  const at = [...curves.map((k): Vec2 => (k.kind === "line" ? [(k.a[0] + k.b[0]) / 2, (k.a[1] + k.b[1]) / 2] : k.c)), ...points];
  const o: Vec2 = [at.reduce((s, p) => s + p[0], 0) / at.length, at.reduce((s, p) => s + p[1], 0) / at.length];
  const k = Math.max(1e-12, ...at.map((p) => dist(p, o)), ...curves.map((c) => (c.kind === "line" ? dist(c.a, c.b) / 2 : c.r)));
  const to = (p: Vec2): Vec2 => [(p[0] - o[0]) / k, (p[1] - o[1]) / k];
  const shapes = curves.map((c): Shape => {
    if (c.kind !== "line") return { line: false, c: to(c.c), r: c.r / k };
    const u = unit(sub(c.b, c.a)), n: Vec2 = [-u[1], u[0]];
    return { line: true, n, d: (dot(n, to(c.a)) + dot(n, to(c.b))) / 2 };
  });
  return { shapes: [...shapes, ...points.map((p): Shape => ({ line: false, c: to(p), r: 0 }))], o, k };
}

/** Where a circle touches a shape it is known to touch on side `s`. */
function touch(q: Shape, s: number, c: Vec2, r: number): Vec2 {
  if (q.line) return [c[0] - q.n[0] * s * r, c[1] - q.n[1] * s * r];
  const u = unit(sub(c, q.c)), w = s < 0 && r > q.r ? -q.r : q.r;   // round it, the touch is on the far side
  return [q.c[0] + u[0] * w, q.c[1] + u[1] * w];
}
/** How far a circle is from touching a shape, and the slope of that in x, y and r. */
function miss(q: Shape, s: number, c: Vec2, r: number): Row {
  if (q.line) return [q.n[0], q.n[1], -s, dot(q.n, c) - q.d - s * r];
  const v = sub(c, q.c), l = Math.hypot(v[0], v[1]), reach = r + s * q.r, w = reach < 0 ? -1 : 1;
  return l < 1e-12 ? [0, 0, -w, -Math.abs(reach)] : [v[0] / l, v[1] / l, -w, l - Math.abs(reach)];
}
/** Three planes' one point (Cramer), or null when they have none. */
function meet3(a: Row, b: Row, c: Row): [number, number, number] | null {
  const det = (i: number, j: number, k: number) => a[i] * (b[j] * c[k] - b[k] * c[j]) - a[j] * (b[i] * c[k] - b[k] * c[i]) + a[k] * (b[i] * c[j] - b[j] * c[i]);
  const size = (r: Row) => Math.hypot(r[0], r[1], r[2]), D = det(0, 1, 2);
  if (Math.abs(D) < 1e-11 * (size(a) * size(b) * size(c) + 1e-300)) return null;
  return [det(3, 1, 2) / D, det(0, 3, 2) / D, det(0, 1, 3) / D];
}

/** Every circle that touches the three shapes (a point among them is passed through). */
function touching3(q: readonly Shape[]): { c: Vec2; r: number; side: number[] }[] {
  const out: { c: Vec2; r: number; side: number[] }[] = [];
  const signs = (x: Shape) => (!x.line && x.r === 0 ? [1] : [1, -1]);
  const plane = (x: Shape, s: number): Row => (x.line ? [x.n[0], x.n[1], -s, x.d] : [2 * x.c[0], 2 * x.c[1], 2 * s * x.r, dot(x.c, x.c) - x.r * x.r]);
  // the circle the others are measured against: a point when there is one (its numbers are the simplest)
  const rounds = [0, 1, 2].filter((i) => !q[i].line), base = rounds.length ? rounds.reduce((m, i) => ((q[i] as { r: number }).r < (q[m] as { r: number }).r ? i : m)) : -1;
  for (const s0 of signs(q[0])) for (const s1 of signs(q[1])) for (const s2 of signs(q[2])) {
    const s = [s0, s1, s2], found: [number, number, number][] = [];
    const rows = [0, 1, 2].map((i) => plane(q[i], s[i]));
    if (base < 0) { const x = meet3(rows[0], rows[1], rows[2]); if (x) found.push(x); }
    else {
      const b = rows[base];
      const [p1, p2] = [0, 1, 2].filter((i) => i !== base).map((i): Row => {
        const p: Row = q[i].line ? rows[i] : [rows[i][0] - b[0], rows[i][1] - b[1], rows[i][2] - b[2], rows[i][3] - b[3]];
        const l = Math.hypot(p[0], p[1], p[2]) || 1; return [p[0] / l, p[1] / l, p[2] / l, p[3] / l];
      });
      // the line the two planes share: X0 + t·v
      let v = [p1[1] * p2[2] - p1[2] * p2[1], p1[2] * p2[0] - p1[0] * p2[2], p1[0] * p2[1] - p1[1] * p2[0]];
      const l = Math.hypot(v[0], v[1], v[2]); if (l < 1e-9) continue;   // one plane twice, or two that never meet
      v = v.map((x) => x / l);
      const x0 = meet3(p1, p2, [v[0], v[1], v[2], 0]); if (!x0) continue;
      // |X|² − r² − (2c·X + 2sR·r) + |c|² − R² = 0 along it
      const A = v[0] * v[0] + v[1] * v[1] - v[2] * v[2];
      const B = 2 * (x0[0] * v[0] + x0[1] * v[1] - x0[2] * v[2]) - b[0] * v[0] - b[1] * v[1] - b[2] * v[2];
      const C = x0[0] * x0[0] + x0[1] * x0[1] - x0[2] * x0[2] - b[0] * x0[0] - b[1] * x0[1] - b[2] * x0[2] + b[3];
      const ts: number[] = [];
      if (Math.abs(A) < 1e-12) { if (Math.abs(B) > 1e-12) ts.push(-C / B); }
      else {
        let D = B * B - 4 * A * C;
        if (D < 0 && D > -1e-12 * (B * B + Math.abs(4 * A * C) + 1e-12)) D = 0;   // just touching, and rounded the wrong way
        if (D < 0) continue;
        const h = -0.5 * (B + (B < 0 ? -1 : 1) * Math.sqrt(D));   // no difference of two near numbers
        ts.push(h / A); if (D > 0 && h !== 0) ts.push(C / h);
        if (D > 0 && h === 0) ts.push(-h / A);
      }
      for (const t of ts) found.push([x0[0] + v[0] * t, x0[1] + v[1] * t, x0[2] + v[2] * t]);
    }
    for (let [x, y, r] of found) {
      if (!(r > 1e-9) || !(Math.hypot(x, y, r) < 1e7)) continue;
      // two steps of Newton take out what the squares lost
      for (let n = 0; n < 3; n++) {
        const e = q.map((k, i) => miss(k, s[i], [x, y], r)), m = meet3(e[0], e[1], e[2]);
        if (!m || !(Math.hypot(m[0], m[1], m[2]) < 0.1 * r)) break;
        x -= m[0]; y -= m[1]; r -= m[2];
      }
      if (r > 1e-9 && q.every((k, i) => Math.abs(miss(k, s[i], [x, y], r)[3]) < 1e-7 * Math.max(1, r))) out.push({ c: [x, y], r, side: s });
    }
  }
  return out;
}

/** Back to the sketch's own size and place, without doubles, and without circles that are one of the curves or touch two of them at one place. */
function finish(found: readonly { c: Vec2; r: number; side: number[] }[], f: Local, curves: number): TouchingCircle[] {
  const out: TouchingCircle[] = [], near = (a: Vec2, b: Vec2, r: number) => dist(a, b) < 1e-7 * Math.max(1, r);
  const seen: { c: Vec2; r: number }[] = [];
  for (const x of found) {
    if (seen.some((o) => near(o.c, x.c, x.r) && Math.abs(o.r - x.r) < 1e-7 * Math.max(1, x.r))) continue;
    if (f.shapes.some((q) => !q.line && q.r > 0 && near(q.c, x.c, x.r) && Math.abs(q.r - x.r) < 1e-7)) continue;
    const at = f.shapes.slice(0, curves).map((q, i) => touch(q, x.side[i], x.c, x.r));
    // two curves that touch each other share a family of circles through that place: it says nothing about which one is meant, and the two tangencies are one there
    if (at.some((p, i) => at.some((o, j) => j < i && dist(p, o) < 1e-6 * x.r))) continue;
    seen.push(x);
    const back = (p: Vec2): Vec2 => [p[0] * f.k + f.o[0], p[1] * f.k + f.o[1]];
    out.push({ c: back(x.c), r: x.r * f.k, at: at.map(back), side: x.side.slice(0, curves) });
  }
  return out;
}

/** Every circle that touches all three curves. */
export function touchingThree(a: Touchable, b: Touchable, c: Touchable): TouchingCircle[] {
  const f = local([a, b, c], []);
  return finish(touching3(f.shapes), f, 3);
}

/** Every circle that touches both curves and passes through `p`.  With `p` on one of them it touches that one there. */
export function touchingTwoThrough(a: Touchable, b: Touchable, p: Vec2): TouchingCircle[] {
  const f = local([a, b], [p]), [qa, qb] = f.shapes, w = (f.shapes[2] as { c: Vec2 }).c;
  const off = (q: Shape) => (q.line ? Math.abs(dot(q.n, w) - q.d) : Math.abs(dist(w, q.c) - q.r));
  const onA = off(qa) < 1e-8, onB = off(qb) < 1e-8;
  if (onA && onB) return [];   // where they cross: only a circle of no size
  if (!onA && !onB) return finish(touching3(f.shapes), f, 2);
  // It touches one of them at p, so its centre is square to that curve there, at p + n·h; h follows from the other.
  const at = onA ? qa : qb, other = onA ? qb : qa, n: Vec2 = at.line ? at.n : unit(sub(w, at.c));
  const found: { c: Vec2; r: number; side: number[] }[] = [];
  for (const way of [1, -1]) for (const s of [1, -1]) {
    let r: number;
    if (other.line) { const k = way * dot(other.n, n) - s; if (Math.abs(k) < 1e-9) continue; r = (other.d - dot(other.n, w)) / k; }
    else { const v = sub(w, other.c), k = 2 * (way * dot(v, n) - s * other.r); if (Math.abs(k) < 1e-9) continue; r = (other.r * other.r - dot(v, v)) / k; }
    if (!(r > 1e-9) || r > 1e7) continue;
    const c: Vec2 = [w[0] + n[0] * way * r, w[1] + n[1] * way * r];
    if (Math.abs(miss(other, s, c, r)[3]) > 1e-7 * Math.max(1, r)) continue;
    const mine = at.line ? way : way > 0 ? 1 : -1;   // outwards from a circle is beside it; inwards is inside it or round it
    found.push({ c, r, side: onA ? [mine, s] : [s, mine] });
  }
  return finish(found, f, 2);
}

/** Every circle of radius `r` that touches both curves. */
export function touchingTwoOfRadius(a: Touchable, b: Touchable, r: number): TouchingCircle[] {
  const f = local([a, b], []), [p, q] = f.shapes, R = r / f.k, found: { c: Vec2; r: number; side: number[] }[] = [];
  if (!(R > 0)) return [];
  for (const s of [1, -1]) for (const t of [1, -1]) {
    // the centre is on each curve moved over by the radius: a line beside it, a circle of another radius
    const both: Vec2[] = [];
    if (p.line && q.line) {
      const D = p.n[0] * q.n[1] - p.n[1] * q.n[0]; if (Math.abs(D) < 1e-9) continue;
      const e = p.d + s * R, g = q.d + t * R; both.push([(e * q.n[1] - g * p.n[1]) / D, (g * p.n[0] - e * q.n[0]) / D]);
    } else if (!p.line && !q.line) {
      const r1 = Math.abs(R + s * p.r), r2 = Math.abs(R + t * q.r), v = sub(q.c, p.c), D = Math.hypot(v[0], v[1]); if (D < 1e-9) continue;
      const x = (D * D + r1 * r1 - r2 * r2) / (2 * D), h2 = r1 * r1 - x * x; if (h2 < -1e-10) continue;
      const u = unit(v), h = Math.sqrt(Math.max(0, h2)); both.push([p.c[0] + u[0] * x - u[1] * h, p.c[1] + u[1] * x + u[0] * h], [p.c[0] + u[0] * x + u[1] * h, p.c[1] + u[1] * x - u[0] * h]);
    } else {
      const l = (p.line ? p : q) as Extract<Shape, { line: true }>, k = (p.line ? q : p) as Extract<Shape, { line: false }>, [sl, sk] = p.line ? [s, t] : [t, s];
      const r1 = Math.abs(R + sk * k.r), h = l.d + sl * R - dot(l.n, k.c), h2 = r1 * r1 - h * h; if (h2 < -1e-10) continue;
      const w = Math.sqrt(Math.max(0, h2)), m: Vec2 = [k.c[0] + l.n[0] * h, k.c[1] + l.n[1] * h]; both.push([m[0] - l.n[1] * w, m[1] + l.n[0] * w], [m[0] + l.n[1] * w, m[1] - l.n[0] * w]);
    }
    for (const c of both) found.push({ c, r: R, side: [s, t] });
  }
  return finish(found, f, 2);
}

// ---------------------------------------------------------------- pairs that leave no choice of size
/**
 * Two parallel lines, or two circles on one centre, leave a circle that touches both only its place (and for the
 * circles one of two sizes: between them, or round the inner one).  `line`: two lines in one line, `round`: two arcs
 * of one circle, which touch the same circles, so that says nothing.  Null: any size will do.
 */
export function fixedPair(a: Touchable, b: Touchable): "parallel" | "concentric" | "same" | null {
  if (a.kind === "line" && b.kind === "line") {
    const u = unit(sub(a.b, a.a)), v = unit(sub(b.b, b.a)), size = Math.max(dist(a.a, a.b), dist(b.a, b.b), dist(a.a, b.a));
    if (Math.abs(u[0] * v[1] - u[1] * v[0]) > 1e-7) return null;
    const w = sub(b.a, a.a);
    return Math.abs(u[0] * w[1] - u[1] * w[0]) < 1e-6 * size ? "same" : "parallel";
  }
  if (a.kind === "line" || b.kind === "line") return null;
  const size = Math.max(a.r, b.r);
  return dist(a.c, b.c) > 1e-7 * size ? null : Math.abs(a.r - b.r) < 1e-7 * size ? "same" : "concentric";
}
/** The circle such a pair leaves, level with the pointer; for two circles the picks say whether it goes between them or round the inner one. */
function inPair(a: Touchable, b: Touchable, picks: readonly Vec2[], to: Vec2): TouchingCircle | null {
  if (a.kind === "line" && b.kind === "line") {
    const u = unit(sub(a.b, a.a)), n: Vec2 = [-u[1], u[0]], gap = dot(n, sub(b.a, a.a)) / 2 + dot(n, sub(b.b, a.a)) / 2, along = dot(u, sub(to, a.a));
    const at = (h: number): Vec2 => [a.a[0] + u[0] * along + n[0] * h, a.a[1] + u[1] * along + n[1] * h];
    return { c: at(gap / 2), r: Math.abs(gap) / 2, at: [at(0), at(gap)], side: [Math.sign(gap), -Math.sign(gap)] };
  }
  if (a.kind === "line" || b.kind === "line") return null;
  const o = a.c, v = sub(to, o); if (Math.hypot(v[0], v[1]) < 1e-12) return null;
  const between = dot(sub(picks[0] || to, o), sub(picks[1] || to, o)) >= 0, [R, q] = a.r > b.r ? [a.r, b.r] : [b.r, a.r], u = unit(v);
  const on = (h: number): Vec2 => [o[0] + u[0] * h, o[1] + u[1] * h];
  const outer = on(R), inner = on(between ? q : -q);
  return { c: on(between ? (R + q) / 2 : (R - q) / 2), r: between ? (R - q) / 2 : (R + q) / 2, at: a.r > b.r ? [outer, inner] : [inner, outer], side: a.r > b.r ? [-1, between ? 1 : -1] : [between ? 1 : -1, -1] };
}

// ---------------------------------------------------------------- the one that is meant
/** How far a circle's touches are from where the curves were picked, with a touch past the drawn end of a curve counted double. */
function strayed(k: TouchingCircle, curves: readonly Touchable[], picks: readonly Vec2[]): number {
  return k.at.reduce((s, p, i) => s + (picks[i] ? dist(p, picks[i]) : 0) + 2 * (nearestOn(curves[i], p)?.d ?? 0), 0);
}

/** The circles touching three curves, the one the picks mean first. */
export function nearestPicks(all: readonly TouchingCircle[], curves: readonly Touchable[], picks: readonly Vec2[]): TouchingCircle[] {
  return all.map((k) => ({ k, s: strayed(k, curves, picks) })).sort((x, y) => x.s - y.s || x.k.r - y.k.r).map((x) => x.k);
}

/**
 * The circle that touches two curves picked at `picks`, with the pointer at `to`: through the pointer, or of
 * radius `r` with its centre nearest the pointer.  Null when no such circle is there.
 *
 * Through a point there are up to eight.  The picks choose the family (the side of each curve it is on); of the two
 * circles in a family the pointer is as a rule on the far rim of one, seen from where it touches, and on the near rim
 * of the other.  The first is meant: it is the one that grows as the pointer moves away.  Where that says little (two
 * lines that are nearly parallel, the lens where two circles overlap, with a circle on either side of the pointer),
 * the one that touches nearer the picks is.
 */
export function touchingTwo(a: Touchable, b: Touchable, picks: readonly Vec2[], to: Vec2, r?: number): TouchingCircle | null {
  const fixed = fixedPair(a, b), curves = [a, b];
  if (fixed === "same") return null;
  if (fixed) return inPair(a, b, picks, to);
  if (r !== undefined) {
    let best: TouchingCircle | null = null, least = Infinity;
    for (const k of touchingTwoOfRadius(a, b, r)) { const s = dist(k.c, to) + 0.5 * k.at.reduce((x, p, i) => x + (nearestOn(curves[i], p)?.d ?? 0), 0); if (s < least) { least = s; best = k; } }
    return best;
  }
  const all = touchingTwoThrough(a, b, to); if (!all.length) return null;
  const by = nearestPicks(all, curves, picks), family = by.filter((k) => k.side.every((s, i) => s === by[0].side[i]));
  if (family.length === 1) return family[0];
  const span = Math.max(...family.map((k) => strayed(k, curves, picks))) || 1;
  const near = (k: TouchingCircle) => Math.max(-1, Math.min(1, k.at.reduce((s, p) => s + dot(sub(to, k.c), sub(p, k.c)) / (k.r * k.r), 0) / 0.4)) + strayed(k, curves, picks) / span;
  return family.reduce((x, y) => (near(y) < near(x) ? y : x));
}
