// sm-model.ts — Sheet metal model: start a sheet metal part, and say its thickness, bend radius, K-factor,
// minimal gap and the reliefs its bends and corners get when nothing else is said.
//
// Three ways in, as Onshape has them:
//   • Thicken: the regions of a sketch become flat walls.
//   • Extrude: sketch lines become walls `depth` high, joined by bends where the lines meet.  An arc between
//     two lines it is tangent to is their bend, with the arc's radius; an arc or a circle on its own is a rolled
//     wall (a cylinder, open at a seam), which unrolls to its length at the neutral radius.
//   • Convert: the flat faces of a part become walls (the material inside them), joined by bends along the
//     part's edges, except the edges named to rip (and edges that would close a loop of bends, which rip too).
//   • Roll: a cone, or a cylinder, rolled about the normal of a plane and open at a seam.  It unrolls exactly:
//     a cone to a sector of a ring about its apex, a cylinder to a rectangle, both at the neutral radius (which
//     the rolled K-factor places).  This is what a sheet metal loft between two circles gives.
// The part is a definition (kernel/ops/sheetmetal.ts), from which the body and the flat pattern both come.
//
// How long a bend is in the flat is said one of four ways: a K-factor, the bend allowance or the bend deduction
// of a 90° bend at the model's radius (turned into the K-factor that gives it), or a material, whose table gives
// a K-factor for each bend by its radius ÷ thickness (K_TABLES below).
import { defineFeature } from "../core/feature";
import { cross, normalize, sub, toWorld, type GeomRef, type Vec2, type Vec3 } from "../core/geometry";
import { ShapeIndex } from "../kernel/occ";
import type { EvalContext, Shape } from "../kernel/types";
import { commit, kAt, kFrom, link, mframe, minv, mmul, mpt, placements, poly2, sideAt, storeOf, wallOf, xform, type Mat, type SMBend, type SMModel, type Side } from "../kernel/ops/sheetmetal";
import { addWall, joinBend, newModel, ripTrim, touching } from "../kernel/ops/sheetmetal-ops";
import { pointOf as refPoint } from "../kernel/ops/ref-geom";
import { chainOf } from "../kernel/ops/sweep-path";
import { pointOf } from "../sketch/format";
import type { RefTarget } from "./_refs";
import { SM_SECTION } from "./_sm";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface SMModelParams {
  [key: string]: any;
  method: "thicken" | "extrude" | "convert" | "roll";
  rollPlane: any; rollAt: RefTarget | null; rollBottom: number; rollTop: number; rollHeight: number; rollSweep: number; rollMeasure: "inside" | "outside"; rolledK: number;
  profile: { sketch: string; regions: string[] | null } | null;
  lines: RefTarget[];
  depth: number; symmetric: boolean;
  parts: string[]; exclude: GeomRef[]; rips: GeomRef[];
  thickness: number; flip: boolean;
  radius: number; kFactor: number; gap: number;
  allowance: "k" | "allowance" | "deduction" | "material"; bendAllowance: number; bendDeduction: number; material: string;
  reliefType: "rectangle" | "obround" | "tear"; reliefWidth: number; reliefDepth: number;
  cornerType: "rectangle" | "round" | "closed" | "none"; cornerSizing: "scale" | "size"; cornerScale: number; cornerSize: number;
}

/**
 * K-factors for air bending by material and by bend radius ÷ thickness: the values shops start from (soft:
 * 0.33 / 0.40 / 0.50, medium: 0.38 / 0.43 / 0.50, hard: 0.40 / 0.45 / 0.50, for a radius up to 1, up to 3 and
 * above 3 thicknesses).  DIN 6935 is the standard's formula, K = (0.65 + 0.5·log10(r/t)) / 2, at most 0.5.
 */
export const K_TABLES: { [id: string]: { label: string; rows: [number, number][] } } = {
  "aluminium-soft": { label: "Aluminium, soft (1050, 3003, 5052-O)", rows: [[1, 0.33], [3, 0.4], [1e9, 0.5]] },
  "aluminium-hard": { label: "Aluminium, hard (5052-H32, 6061-T6)", rows: [[1, 0.38], [3, 0.43], [1e9, 0.5]] },
  copper: { label: "Copper, soft brass", rows: [[1, 0.33], [3, 0.4], [1e9, 0.5]] },
  "steel-mild": { label: "Mild steel (DC01, S235, A36)", rows: [[1, 0.38], [3, 0.43], [1e9, 0.5]] },
  "steel-stainless": { label: "Stainless steel (304, 316)", rows: [[1, 0.4], [3, 0.45], [1e9, 0.5]] },
  "steel-spring": { label: "Spring steel, bronze", rows: [[1, 0.4], [3, 0.45], [1e9, 0.5]] },
  din6935: { label: "DIN 6935 (formula)", rows: Array.from({ length: 20 }, (_, i): [number, number] => { const hi = (i + 1) * 0.25, mid = hi - 0.125; return [i === 19 ? 1e9 : hi, Math.round(Math.min(0.5, (0.65 + 0.5 * Math.log10(mid)) / 2) * 1000) / 1000]; }) },
};

/** The width of the flat a rolled wall starts from where an arc has no line beside it (see `extrudeProfile`). */
const SEED = 0.02;
interface Flat { kind: "line"; a: Vec2; b: Vec2; seed?: boolean }
interface Arc { kind: "arc"; c: Vec2; r: number; a: Vec2; b: Vec2; ccw: boolean; sweep: number; trims: number }
type El = Flat | Arc;
const v2 = (a: Vec2, b: Vec2): Vec2 => [b[0] - a[0], b[1] - a[1]];
const u2 = (a: Vec2): Vec2 => { const l = Math.hypot(a[0], a[1]) || 1; return [a[0] / l, a[1] / l]; };
/** The direction of travel at an element's start or end. */
function tangent(e: El, end: boolean): Vec2 {
  if (e.kind === "line") return u2(v2(e.a, e.b));
  const q = u2(v2(e.c, end ? e.b : e.a));
  return e.ccw ? [-q[1], q[0]] : [q[1], -q[0]];
}
const arcPoint = (e: Arc, f: number): Vec2 => { const a0 = Math.atan2(e.a[1] - e.c[1], e.a[0] - e.c[0]), a = a0 + (e.ccw ? 1 : -1) * e.sweep * f; return [e.c[0] + e.r * Math.cos(a), e.c[1] + e.r * Math.sin(a)]; };
const sweepOf = (c: Vec2, a: Vec2, b: Vec2, ccw: boolean): number => { let d = Math.atan2(b[1] - c[1], b[0] - c[0]) - Math.atan2(a[1] - c[1], a[0] - c[0]); if (!ccw) d = -d; while (d <= 1e-9) d += 2 * Math.PI; return d; };

export const SM_ICON = '<path class="f" d="M3 17.5l6-3.5 12 0-6 3.5z"/><path d="M3 17.5l6-3.5h12l-6 3.5zM3 17.5V8.5M15 17.5V8.5M3 8.5h12"/><path class="t" d="M9 14V5h12v9"/>';

/** Rigid frame of a wall standing on a sketch line, `x` along it and `y` up the sketch normal. */
const wallFrame = (o: Vec3, x: Vec3, y: Vec3): Mat => mframe(o, x, y, cross(x, y));
const shift = (m: Mat, v: Vec3, by: number): Mat => { const o = m.slice(); o[3] += v[0] * by; o[7] += v[1] * by; o[11] += v[2] * by; return o; };
const zOf = (m: Mat): Vec3 => [m[2], m[6], m[10]];

/** Join two walls along a common edge with a bend, or trim them back to a rip when a bend cannot be made there. */
function joinOrRip(ctx: EvalContext, m: SMModel, wa: string, pa: [Vec3, Vec3], wb: string, pb: [Vec3, Vec3], rip: boolean): SMModel {
  const { mat } = placements(m);
  const local = (w: string, p: Vec3): Vec2 => { const q = mpt(minv(mat.get(w)!), p); return [q[0], q[1]]; };
  const side = (w: string, p: [Vec3, Vec3]) => {
    const a = local(w, p[0]), b = local(w, p[1]), L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return sideAt(ctx.k, wallOf(m, w), [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], [(b[0] - a[0]) / L, (b[1] - a[1]) / L]);
  };
  const sa = side(wa, pa), sb = side(wb, pb);
  if (!sa || !sb || !touching(ctx.k, m, sa, sb)) return m;
  if (!rip && placements(m).root.get(wa) !== placements(m).root.get(wb)) {
    try { return joinBend(ctx.k, m, sa, sb, m.radius, m.k, ctx.feature.id, ctx.own); } catch (e) { if (!(e instanceof Error) || e.name !== "FeatureError") throw e; }
  }
  return ripTrim(ctx.k, m, sa, sb, m.gap, ctx.own);
}

/**
 * Extrude: the walls and bends of a chain of sketch lines and arcs.
 *
 * Every line is a wall.  Two lines that meet at a corner are joined by a bend of the model's radius (both walls
 * are cut back to where it starts).  An arc is a bend of its own radius between the lines it is tangent to;
 * with a line on one side only it is a bend with nothing after it.  Where an arc has no line beside it at all
 * (two arcs in a row, an arc or a circle alone) the rolled wall starts from a flat `SEED` wide laid on the
 * tangent there, and the bends beside it turn that much less, so the flat pattern is exactly as long as the
 * arcs are at the neutral radius; the solid is off the sketch by less than a hundredth of a millimetre.
 */
function extrudeProfile(ctx: EvalContext, m0: SMModel, p: SMModelParams, picks: { feature: string; entity: string }[]): SMModel {
  const k = ctx.k, id = ctx.feature.id, t = p.thickness;
  let m = m0;
  const sk = ctx.sketch(picks[0].feature), f = sk.frame, data = sk.data;
  const ids = chainOf(data, picks.filter((x) => x.feature === picks[0].feature).map((x) => x.entity));
  const same = (u: Vec2, v: Vec2) => Math.hypot(u[0] - v[0], u[1] - v[1]) < 1e-6;
  const segs: El[] = [];
  for (const e of ids) {
    const ent = data.entities[e] as any;
    if (ent.type === "line") { const a = pointOf(data, ent.a), b = pointOf(data, ent.b); if (a && b && !same(a, b)) segs.push({ kind: "line", a, b }); }
    else if (ent.type === "arc") {
      const c = pointOf(data, ent.center), a = pointOf(data, ent.start), b = pointOf(data, ent.end);
      if (c && a && b) segs.push({ kind: "arc", c, r: Math.hypot(a[0] - c[0], a[1] - c[1]), a, b, ccw: true, sweep: sweepOf(c, a, b, true), trims: 0 });
    } else if (ent.type === "circle") {
      // a closed tube is no sheet: the circle is opened at a seam, the minimal gap wide
      const c = pointOf(data, ent.center), r = ent.r as number;
      if (!c || !(r > 0)) continue;
      const half = Math.max(m.gap, 0.05) / r / 2, at = (a: number): Vec2 => [c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)];
      segs.push({ kind: "arc", c, r, a: at(half), b: at(-half), ccw: true, sweep: 2 * Math.PI - 2 * half, trims: 0 });
    } else throw ctx.fail("Extrude takes sketch lines, arcs and circles (a spline cannot be rolled or bent as it is).");
  }
  if (!segs.length) throw ctx.fail("Pick sketch lines to extrude into walls.");
  // in path order, so each wall is joined to the one before it
  const flipped = (e: El): El => (e.kind === "line" ? { ...e, a: e.b, b: e.a } : { ...e, a: e.b, b: e.a, ccw: !e.ccw });
  const rest = segs.slice();
  let start = rest.findIndex((s) => !rest.some((o) => o !== s && (same(o.a, s.a) || same(o.b, s.a))));
  if (start < 0) { start = rest.findIndex((s) => !rest.some((o) => o !== s && (same(o.a, s.b) || same(o.b, s.b)))); if (start >= 0) rest[start] = flipped(rest[start]); else start = 0; }
  const path: El[] = [rest.splice(start, 1)[0]];
  while (rest.length) {
    const tip = path[path.length - 1].b;
    const i = rest.findIndex((s) => same(s.a, tip) || same(s.b, tip));
    if (i < 0) break;
    const s = rest.splice(i, 1)[0];
    path.push(same(s.a, tip) ? s : flipped(s));
  }
  const closed = path.length > 1 && same(path[0].a, path[path.length - 1].b);
  if (closed && path.some((e) => e.kind === "arc")) throw ctx.fail("A closed outline with arcs cannot be sheet metal: leave it open by a gap where the seam is.");
  // an arc with no line on either side starts from a seed flat on its tangent
  const seedAt = (J: Vec2, T: Vec2): Flat => ({ kind: "line", a: [J[0] - (T[0] * SEED) / 2, J[1] - (T[1] * SEED) / 2], b: [J[0] + (T[0] * SEED) / 2, J[1] + (T[1] * SEED) / 2], seed: true });
  const els: El[] = [];
  for (let i = 0; i < path.length; i++) {
    const e = path[i], prev = els[els.length - 1], next = path[i + 1];
    if (e.kind === "arc" && prev && prev.kind === "arc") {
      // after another arc: a seed between the two
      prev.trims++;
      els.push(seedAt(e.a, tangent(e, false)), { ...e, trims: 1 });
      continue;
    }
    if (e.kind === "arc" && !prev && !next) {
      // alone: a seed in its middle
      const mid = arcPoint(e, 0.5), h1: Arc = { ...e, b: mid, sweep: e.sweep / 2, trims: 1 }, h2: Arc = { ...e, a: mid, sweep: e.sweep / 2, trims: 1 };
      els.push(h1, seedAt(mid, tangent(h2, false)), h2);
      continue;
    }
    els.push(e.kind === "arc" ? { ...e } : e);
  }
  const up = f.normal, base = p.symmetric ? -p.depth / 2 : 0;
  const wallAt: (string | null)[] = els.map(() => null), frames: (Mat | null)[] = els.map(() => null);
  els.forEach((e, i) => {
    if (e.kind !== "line") return;
    const A = toWorld(f, e.a), B = toWorld(f, e.b), L = Math.hypot(...sub(B, A));
    let W = wallFrame(A, normalize(sub(B, A)), up);
    W = shift(W, up, base);
    if (p.flip) W = shift(W, zOf(W), -t);
    const made = addWall(k, m, poly2(k, [[0, 0], [L, 0], [L, p.depth], [0, p.depth]], ctx.own), id, W, ctx.own);
    m = made.model; wallAt[i] = made.wall.id; frames[i] = W;
  });
  const lengthOf = (e: Flat): number => Math.hypot(e.b[0] - e.a[0], e.b[1] - e.a[1]);
  const endSide = (i: number): Side => { const L = lengthOf(els[i] as Flat); return { wall: wallAt[i]!, p0: [L, 0], p1: [L, p.depth] }; };
  const startSide = (i: number): Side => ({ wall: wallAt[i]!, p0: [0, p.depth], p1: [0, 0] });
  const cross2 = (u: Vec2, v: Vec2) => u[0] * v[1] - u[1] * v[0], dot2 = (u: Vec2, v: Vec2) => u[0] * v[0] + u[1] * v[1];
  for (let i = 0; i < els.length; i++) {
    const e = els[i];
    if (e.kind !== "arc") continue;
    const prev = i > 0 && els[i - 1].kind === "line" ? i - 1 : -1, next = i + 1 < els.length && els[i + 1].kind === "line" ? i + 1 : -1;
    for (const [j, mine, theirs] of [[prev, tangent(e, false), prev >= 0 ? tangent(els[prev], true) : null], [next, tangent(e, true), next >= 0 ? tangent(els[next], false) : null]] as [number, Vec2, Vec2 | null][]) {
      if (j < 0 || !theirs) continue;
      if (Math.abs(cross2(mine, theirs)) > 1e-4 || dot2(mine, theirs) < 0) throw ctx.fail("An arc must be tangent to the line it joins: it is the bend between them. Make them tangent in the sketch, or leave a sharp corner between two lines.");
    }
    const ref = prev >= 0 ? prev : next, J = toWorld(f, prev >= 0 ? e.a : e.b), C = toWorld(f, e.c), z = zOf(frames[ref]!);
    const sign = (C[0] - J[0]) * z[0] + (C[1] - J[1]) * z[1] + (C[2] - J[2]) * z[2] > 0 ? 1 : -1;
    const r = (sign > 0) === !!p.flip ? e.r : e.r - t;
    if (!(r >= 0.01)) throw ctx.fail(`An arc of radius ${Math.round(e.r * 1000) / 1000} mm is too tight to be the outside of ${t} mm sheet. Make it larger, or put the material on the other side (Opposite direction).`);
    // (a wall rolled on its own has the rolled K-factor; a bend between two lines has the model's)
    const kf = e.trims ? Math.max(0, Math.min(1, Number.isFinite(p.rolledK) ? p.rolledK : 0.5)) : kAt(m, r), angle = e.sweep - (e.trims * SEED) / 2 / (r + kf * t);
    if (!(angle > 1e-4)) continue;
    const bend: SMBend = { id: `${id}.b${m.seq + 1}`, a: prev >= 0 ? endSide(prev) : startSide(next), b: prev >= 0 && next >= 0 ? startSide(next) : null, angle: (sign * angle * 180) / Math.PI, radius: r, k: kf };
    const roots = { ...m.roots };
    if (bend.b) {
      // between two lines drawn tangent to it, the bend must put the second wall where it was drawn
      if (!e.trims && !(els[prev] as Flat).seed && !(els[next] as Flat).seed) {
        const want = mmul(placements(m).mat.get(bend.a.wall)!, link(m, bend, false)), is = frames[next]!;
        for (const q of [[0, 0, 0], [10, 0, 0], [0, 10, 0]] as Vec3[]) { const x = mpt(want, q), y = mpt(is, q); if (Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) > 1e-3) throw ctx.fail("An arc must be tangent to the lines it joins: it is the bend between them."); }
      }
      delete roots[bend.b.wall];
    }
    m = { ...m, seq: m.seq + 1, bends: [...m.bends, bend], roots };
  }
  // sharp corners between two lines: a bend of the model's radius
  const corner = (i: number, j: number, rip: boolean) => {
    const P = toWorld(f, (els[j] as Flat).a), Q: Vec3 = [P[0] + up[0], P[1] + up[1], P[2] + up[2]];
    m = joinOrRip(ctx, m, wallAt[i]!, [P, Q], wallAt[j]!, [P, Q], rip);
  };
  for (let i = 1; i < els.length; i++) {
    if (els[i].kind !== "line" || els[i - 1].kind !== "line") continue;
    const a = tangent(els[i - 1], true), b = tangent(els[i], false);
    if (Math.abs(cross2(a, b)) < 1e-9 && dot2(a, b) > 0) throw ctx.fail("Two of the lines run straight on into each other: draw them as one line.");
    corner(i - 1, i, false);
  }
  // a closed loop of lines: the last wall meets the first at a rip
  if (closed && els.length > 2) corner(els.length - 1, 0, true);
  return m;
}

export default defineFeature<SMModelParams>({
  type: "sm-model",
  title: "Sheet metal model",
  icon: SM_ICON,
  hint: "Start a sheet metal part from a sketch or a part, with its thickness, bend radius and K-factor",
  keywords: "sheet metal model thickness k factor bend radius convert thicken extrude",
  toolbarSection: SM_SECTION, toolbarOrder: 10, toolbarKeep: 70,
  defaults: () => ({
    method: "thicken", profile: null, lines: [], depth: 25, symmetric: false, parts: [], exclude: [], rips: [],
    rollPlane: { kind: "plane", plane: "top" }, rollAt: null, rollBottom: 60, rollTop: 30, rollHeight: 40, rollSweep: 360, rollMeasure: "inside", rolledK: 0.5,
    thickness: 1, flip: false, radius: 1, kFactor: 0.45, gap: 0.2,
    allowance: "k", bendAllowance: 2.28, bendDeduction: 1.72, material: "steel-mild",
    reliefType: "rectangle", reliefWidth: 1, reliefDepth: 1.5, cornerType: "rectangle", cornerSizing: "scale", cornerScale: 1.5, cornerSize: 3,
  }),
  schema: [
    { key: "method", label: "Method", kind: "enum", options: [{ value: "thicken", label: "Thicken" }, { value: "extrude", label: "Extrude" }, { value: "convert", label: "Convert" }, { value: "roll", label: "Roll (cone or cylinder)" }] },
    { key: "rollPlane", label: "Base plane", kind: "plane", hint: "The cone stands on this plane; its axis is the plane's normal.", visible: (p) => p.method === "roll" },
    { key: "rollAt", label: "Centre", kind: "refs", of: ["vertex"], single: true, datums: ["point"], sketch: true, hint: "Where the axis passes. Left empty: the plane's origin.", visible: (p) => p.method === "roll" },
    { key: "rollBottom", label: "Bottom diameter", kind: "number", unit: "mm", min: 0.1, step: 1, visible: (p) => p.method === "roll" },
    { key: "rollTop", label: "Top diameter", kind: "number", unit: "mm", min: 0.1, step: 1, hint: "The same as the bottom for a cylinder.", visible: (p) => p.method === "roll" },
    { key: "rollMeasure", label: "Diameters are", kind: "enum", options: [{ value: "inside", label: "Inside" }, { value: "outside", label: "Outside" }], visible: (p) => p.method === "roll" },
    { key: "rollHeight", label: "Height", kind: "number", unit: "mm", min: 0.01, step: 1, hint: "Along the axis, between the two diameters.", visible: (p) => p.method === "roll" },
    { key: "rollSweep", label: "Sweep", kind: "number", unit: "deg", min: 1, max: 360, step: 15, hint: "How far round it is rolled. 360 leaves a seam the minimal gap wide.", visible: (p) => p.method === "roll" },
    { key: "rolledK", label: "Rolled K-factor", kind: "number", unit: "none", min: 0, max: 1, step: 0.01, hint: "Where the neutral axis lies in a rolled wall (a Roll, and an arc or circle that Extrude rolls on its own): 0.5 for a radius of many thicknesses.", visible: (p) => p.method === "roll" || p.method === "extrude" },
    { key: "profile", label: "Regions to thicken", kind: "profile", visible: (p) => p.method === "thicken" || !p.method },
    { key: "lines", label: "Sketch lines", kind: "refs", of: ["edge"], sketch: true, hint: "Picking one line takes the lines and arcs joined to it. An arc tangent to the lines beside it is their bend, with the arc's radius; an arc or a circle on its own is a rolled wall (a cylinder open at a seam: leave a gap in a closed outline).", visible: (p) => p.method === "extrude" },
    { key: "depth", label: "Depth", kind: "number", unit: "mm", min: 0.01, step: 1, visible: (p) => p.method === "extrude" },
    { key: "symmetric", label: "Symmetric", kind: "boolean", visible: (p) => p.method === "extrude" },
    { key: "parts", label: "Part to convert", kind: "bodies", visible: (p) => p.method === "convert" },
    { key: "exclude", label: "Faces to exclude", kind: "refs", of: ["face"], hint: "Left open in the sheet metal part.", visible: (p) => p.method === "convert" },
    { key: "rips", label: "Edges to rip", kind: "refs", of: ["edge"], hint: "Kept apart by the minimal gap instead of bent.", visible: (p) => p.method === "convert" },
    { key: "thickness", label: "Thickness", kind: "number", unit: "mm", min: 0.01, step: 0.1 },
    { key: "flip", label: "Opposite direction", kind: "boolean", hint: "Put the material on the other side.", visible: (p) => p.method !== "convert" && p.method !== "roll" },
    { key: "radius", label: "Bend radius", kind: "number", unit: "mm", min: 0.01, step: 0.5 },
    { key: "allowance", label: "Bend allowance from", kind: "enum", options: [{ value: "k", label: "K-factor" }, { value: "allowance", label: "Bend allowance" }, { value: "deduction", label: "Bend deduction" }, { value: "material", label: "Material table" }], hint: "How the flat length of a bend is worked out. Bend allowance and bend deduction are those of a 90° bend at the model's bend radius. A material gives each bend a K-factor by its radius ÷ thickness." },
    { key: "kFactor", label: "K-factor", kind: "number", unit: "none", min: 0, max: 1, step: 0.01, hint: "Where the neutral axis lies, as a fraction of the thickness from the inside.", visible: (p) => !p.allowance || p.allowance === "k" },
    { key: "bendAllowance", label: "Bend allowance (90°)", kind: "number", unit: "mm", min: 0, step: 0.1, hint: "The length of a 90° bend's arc in the flat.", visible: (p) => p.allowance === "allowance" },
    { key: "bendDeduction", label: "Bend deduction (90°)", kind: "number", unit: "mm", min: 0, step: 0.1, hint: "How much shorter the flat is than the two outside lengths of a 90° bend added up.", visible: (p) => p.allowance === "deduction" },
    { key: "material", label: "Material", kind: "enum", options: Object.entries(K_TABLES).map(([value, t]) => ({ value, label: t.label })), hint: "K-factors for air bending: soft 0.33 / 0.40 / 0.50, medium 0.38 / 0.43 / 0.50, hard 0.40 / 0.45 / 0.50 for a bend radius up to 1, up to 3 and above 3 thicknesses.", visible: (p) => p.allowance === "material" },
    { key: "gap", label: "Minimal gap", kind: "number", unit: "mm", min: 0, step: 0.1, hint: "Left between walls that meet at a rip or a closed corner." },
    { key: "reliefType", label: "Bend relief", kind: "enum", options: [{ value: "rectangle", label: "Rectangle" }, { value: "obround", label: "Obround" }, { value: "tear", label: "Tear" }] },
    { key: "reliefWidth", label: "Relief width scale", kind: "number", unit: "none", min: 0, step: 0.1, hint: "× the thickness.", visible: (p) => p.reliefType !== "tear" },
    { key: "reliefDepth", label: "Relief depth scale", kind: "number", unit: "none", min: 0, step: 0.1, hint: "× the thickness, past the bend.", visible: (p) => p.reliefType !== "tear" },
    { key: "cornerType", label: "Corner relief", kind: "enum", options: [{ value: "rectangle", label: "Rectangle" }, { value: "round", label: "Round" }, { value: "closed", label: "Closed" }, { value: "none", label: "None (simple)" }], hint: "What the corner of a wall gets where two of its flanges meet. None leaves the corner as the flanges cut it." },
    { key: "cornerSizing", label: "Corner relief size", kind: "enum", options: [{ value: "scale", label: "Scaled" }, { value: "size", label: "Sized" }], visible: (p) => p.cornerType === "rectangle" || p.cornerType === "round" || !p.cornerType },
    { key: "cornerScale", label: "Corner relief scale", kind: "number", unit: "none", min: 0.1, step: 0.1, hint: "× (bend radius + thickness).", visible: (p) => p.cornerType !== "closed" && p.cornerType !== "none" && p.cornerSizing !== "size" },
    { key: "cornerSize", label: "Corner relief width", kind: "number", unit: "mm", min: 0.01, step: 0.5, hint: "The side of the square, or the diameter of the round relief.", visible: (p) => p.cornerType !== "closed" && p.cornerType !== "none" && p.cornerSizing === "size" },
  ],

  evaluate(ctx: EvalContext, p: SMModelParams) {
    const k = ctx.k, id = ctx.feature.id, t = p.thickness;
    if (!(t > 0)) throw ctx.fail("The thickness must be more than zero.");
    if (!(p.radius > 0)) throw ctx.fail("The bend radius must be more than zero.");
    const how = p.allowance || "k", table = how === "material" ? K_TABLES[p.material] : undefined;
    if (how === "material" && !table) throw ctx.fail(`There is no bend table for "${p.material}". The materials are: ${Object.keys(K_TABLES).join(", ")}.`);
    let kf = Number.isFinite(p.kFactor) ? p.kFactor : 0.45;
    if (how === "allowance" || how === "deduction") {
      const value = how === "allowance" ? p.bendAllowance : p.bendDeduction;
      if (!(value >= 0)) throw ctx.fail(`Give the bend ${how} of a 90° bend.`);
      kf = kFrom(how, value, p.radius, t);
      const lo = how === "allowance" ? (Math.PI / 2) * p.radius : (2 - Math.PI / 2) * (p.radius + t) - (Math.PI / 2) * 0, hi = how === "allowance" ? (Math.PI / 2) * (p.radius + t) : 2 * (p.radius + t) - (Math.PI / 2) * p.radius;
      if (kf < -1e-9 || kf > 1 + 1e-9) throw ctx.fail(`A bend ${how} of ${value} mm puts the neutral axis outside the sheet (K-factor ${kf.toFixed(3)}). For a 90° bend of radius ${p.radius} mm in ${t} mm sheet it lies between ${lo.toFixed(3)} and ${hi.toFixed(3)} mm.`);
    }
    kf = Math.max(0, Math.min(1, kf));
    let m = newModel(id, ctx.feature.name, {
      thickness: t, radius: p.radius, k: kf, gap: Math.max(0, p.gap || 0),
      relief: { type: p.reliefType || "rectangle", width: (p.reliefWidth ?? 1) * t, depth: (p.reliefDepth ?? 1.5) * t },
      corner: { type: p.cornerType || "rectangle", size: p.cornerSizing === "size" && p.cornerSize > 0 ? p.cornerSize : (p.cornerScale ?? 1.5) * (p.radius + t) },
    });
    if (table) { m = { ...m, kTable: table.rows.map(([upTo, k]) => ({ upTo, k })), material: table.label }; m.k = kAt(m, m.radius); }
    const method = p.method || "thicken";
    if (method === "thicken") {
      if (!p.profile || !p.profile.sketch) throw ctx.fail("Pick the sketch regions to make into sheet metal.");
      const s = ctx.sketch(p.profile.sketch), f = s.frame;
      const regions = s.regions.filter((r) => !p.profile!.regions || p.profile!.regions.includes(r.id));
      if (!regions.length) throw ctx.fail("The sketch has no closed region.");
      let place: Mat = mframe(f.origin, f.x, f.y, f.normal);
      if (p.flip) place = shift(place, f.normal, -t);
      for (const r of regions) m = addWall(k, m, xform(k, r.face, minv(place), ctx.own), id, place, ctx.own).model;
    } else if (method === "roll") {
      const f = ctx.frameOf(p.rollPlane || { kind: "plane", plane: "top" });
      const at = p.rollAt ? refPoint(ctx, p.rollAt, "centre") : f.origin;
      const h = p.rollHeight, alpha = Math.atan2((p.rollTop - p.rollBottom) / 2, h), off = p.rollMeasure === "outside" ? t * Math.cos(alpha) : 0;
      // (the wall's ends are square to it, so on a cone the outside is the inside moved out by the thickness along the wall's normal)
      const r0 = p.rollBottom / 2 - off, r1 = p.rollTop / 2 - off;
      if (!(h > 0)) throw ctx.fail("The height must be more than zero.");
      if (!(r0 >= 0.05) || !(r1 >= 0.05)) throw ctx.fail("Both diameters must leave an inside radius of at least 0.05 mm: a cone cannot be rolled to a point.");
      const rk = Math.max(0, Math.min(1, Number.isFinite(p.rolledK) ? p.rolledK : 0.5));
      let sweep = Math.max(1, Math.min(360, p.rollSweep || 360));
      // all the way round: open at a seam the minimal gap wide where the cone is narrowest
      const seam = (Math.max(m.gap, 0.02) / (Math.min(r0, r1) + rk * t * Math.cos(alpha))) * (180 / Math.PI);
      if (sweep > 360 - seam) sweep = 360 - seam;
      m = { ...m, seq: m.seq + 1, rolls: [{ id: `${id}.r${m.seq + 1}`, place: mframe(at, f.x, f.y, f.normal), r0, r1, height: h, sweep, k: rk }] };
    } else if (method === "extrude") {
      const picks = (p.lines || []).filter((x) => x.kind === "sketch") as { feature: string; entity: string }[];
      if (!picks.length) throw ctx.fail("Pick sketch lines to extrude into walls.");
      if (!(p.depth > 0)) throw ctx.fail("The depth must be more than zero.");
      m = extrudeProfile(ctx, m, p, picks);
    } else {
      const parts = p.parts || [];
      if (!parts.length) throw ctx.fail("Pick the part to convert to sheet metal.");
      const body = ctx.body(parts[0]);
      if (!body) throw ctx.fail("The part to convert is gone. Pick it again.");
      if (Object.values(storeOf(ctx)).some((x) => Object.values(x.bodies).includes(body.id))) throw ctx.fail("That part is sheet metal already.");
      const skip = new Set<string>();
      for (const r of p.exclude || []) skip.add(ctx.resolve(r).name);
      const ripEdges: Shape[] = (p.rips || []).map((r) => ctx.resolve(r).shape);
      const wallOfFace = new Map<string, string>();
      for (const nf of body.topo.faces) {
        if (skip.has(nf.name)) continue;
        const fr = k.faceFrame(nf.shape as any);
        if (!fr) throw ctx.fail("Only parts with flat faces can be converted. Exclude the curved faces.");
        // the wall's material lies inside the face: its +z points into the part
        const n: Vec3 = [-fr.normal[0], -fr.normal[1], -fr.normal[2]], y: Vec3 = [-fr.y[0], -fr.y[1], -fr.y[2]];
        const W = mframe(fr.origin, fr.x, y, n);
        const made = addWall(k, m, xform(k, nf.shape, minv(W), ctx.own), id, W, ctx.own);
        m = made.model;
        wallOfFace.set(nf.name, made.wall.id);
      }
      if (!wallOfFace.size) throw ctx.fail("Every face is excluded: nothing is left to convert.");
      // the part's edges between two walls, longest first, so the bends go where they matter most
      const joints: { a: string; b: string; p: [Vec3, Vec3]; rip: boolean; len: number }[] = [];
      // the faces on each edge, found once (by the edges' hashes) rather than by looking through every face for every edge
      const facesOn = new ShapeIndex<string[]>(k);
      for (const f of body.topo.faces) for (const x of k.sub(f.shape, "edge")) { const on = facesOn.get(x); if (!on) facesOn.add(x, [f.name]); else if (!on.includes(f.name)) on.push(f.name); }
      for (const e of body.topo.edges) {
        const faces = facesOn.get(e.shape) || [];
        if (faces.length !== 2) continue;
        const a = wallOfFace.get(faces[0]), b = wallOfFace.get(faces[1]);
        if (!a || !b) continue;
        const vs = k.sub(e.shape, "vertex");
        if (vs.length !== 2) continue;
        const P = vs.map((v) => k.vertexPoint(v)) as [Vec3, Vec3];
        joints.push({ a, b, p: P, rip: ripEdges.some((x) => x.IsSame(e.shape)), len: Math.hypot(...sub(P[1], P[0])) });
      }
      joints.sort((x, y) => Number(x.rip) - Number(y.rip) || y.len - x.len);
      for (const j of joints) m = joinOrRip(ctx, m, j.a, j.p, j.b, j.p, j.rip);
      ctx.removeBody(body);
    }
    commit(ctx, m);
  },
});
