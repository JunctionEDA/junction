// import-shapes.ts — what a drawing file (DXF, SVG) is read into before it becomes a sketch, and the step that
// makes sketch entities of it.  Pure: the same in the page (Insert DXF/SVG) and in the assistant's tool host.
//
// A reader (import-dxf.ts, import-svg.ts) returns `Imported` shapes in the file's own coordinates and unit:
//
//   line     a, b
//   circle   c, r
//   arc      c, r, a0, a1          radians, counter-clockwise from a0 to a1
//   ellipse  c, major, ratio       `major` is the vector of the major semi-axis; a0, a1 (eccentric angles,
//                                  counter-clockwise) make it a partial ellipse
//   bezier   poles, weights?       one Bézier span of degree poles − 1 (rational with weights)
//   spline   points, closed?       a smooth curve through the points
//   point    p
//
// `transformShape` moves, turns, scales and mirrors them (a circle under a stretch becomes exact rational
// Béziers, which any affine map keeps exact); `sketchEntities` writes them as entities, with the ends that
// meet joined into one point, so that a closed outline of the file is a closed region of the sketch.
import type { Vec2 } from "../core/geometry";
import type { SketchEntity } from "./format";

export type Imported =
  | { kind: "line"; a: Vec2; b: Vec2 }
  | { kind: "circle"; c: Vec2; r: number }
  | { kind: "arc"; c: Vec2; r: number; a0: number; a1: number }
  | { kind: "ellipse"; c: Vec2; major: Vec2; ratio: number; a0?: number; a1?: number }
  | { kind: "bezier"; poles: Vec2[]; weights?: number[] }
  | { kind: "spline"; points: Vec2[]; closed?: boolean }
  | { kind: "point"; p: Vec2 };

export type DrawingUnit = "mm" | "cm" | "m" | "in" | "px";
/** millimetres per unit (a pixel is a CSS pixel: 1/96 inch) */
export const DRAWING_UNIT_MM: Record<DrawingUnit, number> = { mm: 1, cm: 10, m: 1000, in: 25.4, px: 25.4 / 96 };

export interface ImportedDrawing {
  shapes: Imported[];
  /** millimetres per unit of the file's coordinates, when the file says; null when it does not */
  unitMm: number | null;
  /** the unit's name for a person ("inches", "1 unit = 0.2646 mm") */
  unitName: string | null;
  /** what was left out, by kind ("TEXT": 3) */
  skipped: { [kind: string]: number };
}

/** The most shapes one file may bring into a sketch: beyond this a sketch is too slow to solve and to draw. */
export const MAX_SHAPES = 5000;

const TAU = Math.PI * 2;
/** x' = a x + c y + e, y' = b x + d y + f (the order of SVG's matrix(a, b, c, d, e, f)) */
export type Affine = [number, number, number, number, number, number];
export const IDENTITY: Affine = [1, 0, 0, 1, 0, 0];
export const apply = (m: Affine, p: Vec2): Vec2 => [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]];
const linear = (m: Affine, v: Vec2): Vec2 => [m[0] * v[0] + m[2] * v[1], m[1] * v[0] + m[3] * v[1]];
/** first `inner`, then `outer` */
export const compose = (outer: Affine, inner: Affine): Affine => [
  outer[0] * inner[0] + outer[2] * inner[1], outer[1] * inner[0] + outer[3] * inner[1],
  outer[0] * inner[2] + outer[2] * inner[3], outer[1] * inner[2] + outer[3] * inner[3],
  outer[0] * inner[4] + outer[2] * inner[5] + outer[4], outer[1] * inner[4] + outer[3] * inner[5] + outer[5],
];

/** An arc of an ellipse (or of a circle: ratio 1) as rational quadratic Béziers of a quarter turn at most: exact. */
export function arcBeziers(c: Vec2, major: Vec2, ratio: number, a0: number, a1: number): Imported[] {
  const minor: Vec2 = [-major[1] * ratio, major[0] * ratio];
  const sweep = a1 - a0, n = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-9)), d = sweep / n;
  const at = (t: number, k = 1): Vec2 => [c[0] + k * (major[0] * Math.cos(t) + minor[0] * Math.sin(t)), c[1] + k * (major[1] * Math.cos(t) + minor[1] * Math.sin(t))];
  const out: Imported[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = a0 + i * d, t1 = t0 + d, w = Math.cos(d / 2);
    out.push({ kind: "bezier", poles: [at(t0), at((t0 + t1) / 2, 1 / w), at(t1)], weights: [1, w, 1] });
  }
  return out;
}

/** The shape under an affine map.  One shape may come back as several (a stretched circle: four Béziers). */
export function transformShape(s: Imported, m: Affine): Imported[] {
  const P = (p: Vec2): Vec2 => apply(m, p);
  switch (s.kind) {
    case "line": return [{ kind: "line", a: P(s.a), b: P(s.b) }];
    case "point": return [{ kind: "point", p: P(s.p) }];
    case "bezier": return [{ ...s, poles: s.poles.map(P) }];
    case "spline": return [{ ...s, points: s.points.map(P) }];
    default: break;
  }
  const sx = Math.hypot(m[0], m[1]), sy = Math.hypot(m[2], m[3]), det = m[0] * m[3] - m[1] * m[2];
  const similar = Math.abs(sx - sy) <= 1e-9 * Math.max(sx, sy, 1e-300) && Math.abs(m[0] * m[2] + m[1] * m[3]) <= 1e-9 * Math.max(sx * sy, 1e-300);
  if (!similar || !(sx > 0)) {
    // a stretch or a shear: circles and ellipses are no longer what they were, but as Béziers they are still exact
    if (s.kind === "circle") return arcBeziers(s.c, [s.r, 0], 1, 0, TAU).flatMap((b) => transformShape(b, m));
    if (s.kind === "arc") return arcBeziers(s.c, [s.r, 0], 1, s.a0, s.a0 + sweepOf(s.a0, s.a1)).flatMap((b) => transformShape(b, m));
    const full = s.a0 === undefined || s.a1 === undefined;
    return arcBeziers(s.c, s.major, s.ratio, full ? 0 : s.a0!, full ? TAU : s.a0! + sweepOf(s.a0!, s.a1!)).flatMap((b) => transformShape(b, m));
  }
  const mirrored = det < 0;
  const turn = (a: number): number => { const v = linear(m, [Math.cos(a), Math.sin(a)]); return Math.atan2(v[1], v[0]); };
  if (s.kind === "circle") return [{ kind: "circle", c: P(s.c), r: s.r * sx }];
  if (s.kind === "arc") { const a0 = turn(s.a0), a1 = turn(s.a1); return [{ kind: "arc", c: P(s.c), r: s.r * sx, a0: mirrored ? a1 : a0, a1: mirrored ? a0 : a1 }]; }
  const out: Imported = { kind: "ellipse", c: P(s.c), major: linear(m, s.major), ratio: s.ratio };
  if (s.a0 !== undefined && s.a1 !== undefined) { out.a0 = mirrored ? -s.a1 : s.a0; out.a1 = mirrored ? -s.a0 : s.a1; }
  return [out];
}

/** The counter-clockwise angle from a0 to a1, in (0, 2π]. */
export function sweepOf(a0: number, a1: number): number { const s = (((a1 - a0) % TAU) + TAU) % TAU; return s < 1e-12 ? TAU : s; }

export function transformShapes(shapes: readonly Imported[], m: Affine): Imported[] {
  if (m.every((v, i) => v === IDENTITY[i])) return shapes.slice();
  return shapes.flatMap((s) => transformShape(s, m));
}

/** Points that bound the shape closely enough to place a drawing by its box. */
function extent(s: Imported): Vec2[] {
  switch (s.kind) {
    case "line": return [s.a, s.b];
    case "point": return [s.p];
    case "bezier": return s.poles;
    case "spline": return s.points;
    case "circle": return [[s.c[0] - s.r, s.c[1] - s.r], [s.c[0] + s.r, s.c[1] + s.r]];
    case "arc": {
      const sweep = sweepOf(s.a0, s.a1), n = Math.max(2, Math.ceil(sweep / (Math.PI / 16)));
      return Array.from({ length: n + 1 }, (_x, i): Vec2 => { const a = s.a0 + (sweep * i) / n; return [s.c[0] + s.r * Math.cos(a), s.c[1] + s.r * Math.sin(a)]; });
    }
    default: {
      const full = s.a0 === undefined || s.a1 === undefined, a0 = full ? 0 : s.a0!, sweep = full ? TAU : sweepOf(s.a0!, s.a1!);
      const minor: Vec2 = [-s.major[1] * s.ratio, s.major[0] * s.ratio];
      return Array.from({ length: 65 }, (_x, i): Vec2 => { const a = a0 + (sweep * i) / 64; return [s.c[0] + s.major[0] * Math.cos(a) + minor[0] * Math.sin(a), s.c[1] + s.major[1] * Math.cos(a) + minor[1] * Math.sin(a)]; });
    }
  }
}

/** [xmin, ymin, xmax, ymax] of the shapes; zeros when there are none. */
export function shapesBox(shapes: readonly Imported[]): [number, number, number, number] {
  const b: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const s of shapes) for (const p of extent(s)) { if (p[0] < b[0]) b[0] = p[0]; if (p[1] < b[1]) b[1] = p[1]; if (p[0] > b[2]) b[2] = p[0]; if (p[1] > b[3]) b[3] = p[1]; }
  return Number.isFinite(b[0]) ? b : [0, 0, 0, 0];
}

export interface PlaceOptions {
  /** millimetres per unit of the file (the unit chosen, or the file's own) */
  unitMm?: number;
  /** a factor on top of the unit */
  scale?: number;
  /** "file": coordinates as in the file; "corner": the drawing's lower left corner on (x, y); "center": its middle there */
  anchor?: "file" | "corner" | "center";
  /** where the anchor goes, millimetres in the sketch (added to the file's coordinates for "file") */
  x?: number;
  y?: number;
}

/** The shapes in the sketch's millimetres, placed as asked. */
export function placeShapes(shapes: readonly Imported[], o: PlaceOptions = {}): Imported[] {
  const k = (o.unitMm && o.unitMm > 0 ? o.unitMm : 1) * (o.scale && o.scale > 0 ? o.scale : 1);
  const x = o.x || 0, y = o.y || 0;
  let dx = x, dy = y;
  if (o.anchor === "corner" || o.anchor === "center") {
    const b = shapesBox(shapes);
    dx = x - k * (o.anchor === "corner" ? b[0] : (b[0] + b[2]) / 2);
    dy = y - k * (o.anchor === "corner" ? b[1] : (b[1] + b[3]) / 2);
  }
  return transformShapes(shapes, [k, 0, 0, k, dx, dy]);
}

const round = (v: number): number => { const r = Math.round(v * 1e9) / 1e9; return Object.is(r, -0) ? 0 : r; };

export interface MadeEntities {
  entities: { [id: string]: SketchEntity };
  /** how many curves of each sketch type were made */
  counts: { [type: string]: number };
  points: string[];
  curves: string[];
}

/**
 * Sketch entities of the shapes (millimetres).  `id(prefix)` hands out ids the sketch does not have.  Ends
 * nearer than `tol` are one point.  A line of no length and a curve of no size are left out.
 */
export function sketchEntities(shapes: readonly Imported[], id: (prefix: string) => string, tol = 1e-5): MadeEntities {
  const entities: { [id: string]: SketchEntity } = {};
  const counts: { [type: string]: number } = {};
  const points: string[] = [], curves: string[] = [];
  const grid = new Map<string, { id: string; p: Vec2 }[]>();
  const cell = (v: number): number => Math.floor(v / (tol * 4));
  const fresh = (p: Vec2): string => { const i = id("p"); entities[i] = { type: "point", x: round(p[0]), y: round(p[1]) }; points.push(i); return i; };
  /** the point at p that curves end on: the one already there, or a new one */
  const end = (p: Vec2): string => {
    const cx = cell(p[0]), cy = cell(p[1]);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const q of grid.get(`${cx + i},${cy + j}`) || []) if (Math.hypot(q.p[0] - p[0], q.p[1] - p[1]) <= tol) return q.id;
    const made = fresh(p), key = `${cx},${cy}`;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key)!.push({ id: made, p });
    return made;
  };
  const add = (prefix: string, e: SketchEntity): void => { const i = id(prefix); entities[i] = e; curves.push(i); counts[e.type] = (counts[e.type] || 0) + 1; };
  const finite = (...v: number[]): boolean => v.every(Number.isFinite);
  for (const s of shapes) {
    if (s.kind === "line") {
      if (!finite(...s.a, ...s.b) || Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1]) <= tol) continue;
      add("l", { type: "line", a: end(s.a), b: end(s.b) });
    } else if (s.kind === "point") {
      if (!finite(...s.p)) continue;
      end(s.p); counts.point = (counts.point || 0) + 1;
    } else if (s.kind === "circle") {
      if (!finite(...s.c, s.r) || !(s.r > tol)) continue;
      add("c", { type: "circle", center: fresh(s.c), r: round(s.r) });
    } else if (s.kind === "arc") {
      if (!finite(...s.c, s.r, s.a0, s.a1) || !(s.r > tol)) continue;
      const sweep = sweepOf(s.a0, s.a1);
      if (sweep >= TAU - 1e-9) { add("c", { type: "circle", center: fresh(s.c), r: round(s.r) }); continue; }
      const at = (a: number): Vec2 => [s.c[0] + s.r * Math.cos(a), s.c[1] + s.r * Math.sin(a)];
      add("a", { type: "arc", center: fresh(s.c), start: end(at(s.a0)), end: end(at(s.a0 + sweep)) });
    } else if (s.kind === "ellipse") {
      let major = s.major, ratio = s.ratio, a0 = s.a0, a1 = s.a1;
      if (!finite(...s.c, ...major, ratio) || !(ratio > 0)) continue;
      // the longer semi-axis is the major one
      if (ratio > 1) { major = [-major[1] * ratio, major[0] * ratio]; ratio = 1 / ratio; if (a0 !== undefined && a1 !== undefined) { a0 -= Math.PI / 2; a1 -= Math.PI / 2; } }
      const a = Math.hypot(major[0], major[1]);
      if (!(a > tol) || !(a * ratio > tol)) continue;
      const center = fresh(s.c), tip = fresh([s.c[0] + major[0], s.c[1] + major[1]]);
      const full = a0 === undefined || a1 === undefined || sweepOf(a0, a1) >= TAU - 1e-9;
      if (full) { add("e", { type: "ellipse", center, major: tip, minor: round(a * ratio) }); continue; }
      const minor: Vec2 = [-major[1] * ratio, major[0] * ratio];
      const at = (t: number): Vec2 => [s.c[0] + major[0] * Math.cos(t) + minor[0] * Math.sin(t), s.c[1] + major[1] * Math.cos(t) + minor[1] * Math.sin(t)];
      add("e", { type: "ellipticalArc", center, major: tip, minor: round(a * ratio), start: end(at(a0!)), end: end(at(a0! + sweepOf(a0!, a1!))) });
    } else if (s.kind === "bezier") {
      const n = s.poles.length;
      if (n < 2 || !s.poles.every((p) => finite(...p))) continue;
      if (n === 2) { if (Math.hypot(s.poles[1][0] - s.poles[0][0], s.poles[1][1] - s.poles[0][1]) > tol) add("l", { type: "line", a: end(s.poles[0]), b: end(s.poles[1]) }); continue; }
      const ids = s.poles.map((p, i) => (i === 0 || i === n - 1 ? end(p) : fresh(p)));
      const w = s.weights && s.weights.length === n && s.weights.some((x) => Math.abs(x - 1) > 1e-12) ? s.weights.map(round) : null;
      add("z", w ? { type: "bspline", poles: ids, degree: n - 1, weights: w } : { type: "bspline", poles: ids, degree: n - 1 });
    } else {
      const pts = s.points.filter((p, i, all) => finite(...p) && (i === 0 || Math.hypot(p[0] - all[i - 1][0], p[1] - all[i - 1][1]) > tol));
      if (pts.length < 2) continue;
      if (pts.length === 2) { add("l", { type: "line", a: end(pts[0]), b: end(pts[1]) }); continue; }
      const closed = !!s.closed && pts.length >= 3;
      const ids = pts.map((p, i) => (!closed && (i === 0 || i === pts.length - 1) ? end(p) : fresh(p)));
      add("s", closed ? { type: "spline", points: ids, closed: true } : { type: "spline", points: ids });
    }
  }
  return { entities, counts, points, curves };
}

/** "4 lines, 2 arcs and a circle" */
export function countsText(counts: { [type: string]: number }): string {
  const NAMES: { [type: string]: [string, string] } = { line: ["line", "lines"], arc: ["arc", "arcs"], circle: ["circle", "circles"], ellipse: ["ellipse", "ellipses"], ellipticalArc: ["partial ellipse", "partial ellipses"], bspline: ["Bézier curve", "Bézier curves"], spline: ["spline", "splines"], point: ["point", "points"] };
  const parts = Object.keys(NAMES).filter((k) => counts[k]).map((k) => `${counts[k]} ${NAMES[k][counts[k] === 1 ? 0 : 1]}`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0] || "nothing";
}

/** "3 TEXT and 1 HATCH" */
export function skippedText(skipped: { [kind: string]: number }): string {
  const parts = Object.keys(skipped).sort().map((k) => `${skipped[k]} ${k}`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0] || "";
}

/**
 * A B-spline curve as its Bézier spans (knot insertion until every inner knot has multiplicity `degree`): the
 * same curve, exactly, in the one form a sketch stores with any knots.  `weights` make it rational.
 */
export function bsplineBeziers(degree: number, poles: readonly Vec2[], knots: readonly number[], weights?: readonly number[] | null): Imported[] {
  const p = degree, n = poles.length;
  if (p < 1 || n < p + 1 || knots.length !== n + p + 1) return [];
  const rational = !!weights && weights.length === n && weights.some((w) => Math.abs(w - weights[0]) > 1e-12);
  // homogeneous control points
  let P: number[][] = poles.map((q, i) => { const w = rational ? weights![i] : 1; return [q[0] * w, q[1] * w, w]; });
  let U = knots.slice();
  // an unclamped curve is used only between U[p] and U[n]: insert those ends too
  const lo = U[p], hi = U[n];
  const insert = (u: number): void => {
    // Boehm: one knot u into (U, P)
    let k = -1;
    for (let i = 0; i < U.length - 1; i++) if (U[i] <= u && u < U[i + 1]) k = i;
    if (k < 0) k = U.length - p - 2;
    const Q: number[][] = [];
    for (let i = 0; i <= P.length; i++) {
      if (i <= k - p) Q.push(P[i]);
      else if (i > k) Q.push(P[i - 1]);
      else { const d = U[i + p] - U[i], a = d > 0 ? (u - U[i]) / d : 0; Q.push(P[i].map((v, c) => a * v + (1 - a) * P[i - 1][c])); }
    }
    P = Q; U = [...U.slice(0, k + 1), u, ...U.slice(k + 1)];
  };
  const distinct = Array.from(new Set(U.filter((u) => u >= lo && u <= hi))).sort((a, b) => a - b);
  for (const u of distinct) {
    const want = u === lo || u === hi ? p + 1 : p;
    let have = U.filter((x) => x === u).length;
    // the end knots of a clamped curve already have p + 1; inserting at the last knot value is done from the left
    for (let guard = 0; have < want && guard < p + 2; guard++, have++) {
      if (u === hi && have >= p) break;
      insert(u);
    }
  }
  // the spans: between consecutive distinct knots, starting at the index where the knot lo ends
  const out: Imported[] = [];
  const start = U.lastIndexOf(lo) - p;
  const spans = distinct.length - 1;
  for (let sIdx = 0; sIdx < spans; sIdx++) {
    const at = start + sIdx * p;
    if (at < 0 || at + p >= P.length) break;
    const h = P.slice(at, at + p + 1);
    if (h.some((q) => !(q[2] > 0))) continue;
    const pl = h.map((q): Vec2 => [q[0] / q[2], q[1] / q[2]]);
    out.push(rational ? { kind: "bezier", poles: pl, weights: h.map((q) => q[2] / h[0][2]) } : { kind: "bezier", poles: pl });
  }
  return out;
}
