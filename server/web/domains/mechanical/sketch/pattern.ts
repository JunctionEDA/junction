// pattern.ts — sketch patterns that stay patterns: a "pattern" constraint owns its copies and keeps each one
// in step with its original (the solver, sketch/solver/solve.ts), so the count, the spacing and the angle can
// be changed afterwards and a change to the original reaches every copy.  Pure: a `Draft` in, a `Draft` out.
//
//   { type: "pattern", kind: "linear", refs: [originals…], count, dx, dy, map, curves }
//   { type: "pattern", kind: "circular", refs: [originals…], count, about, angle, map, curves }
// `dx`, `dy`: the step from one instance to the next (mm).  `about`: the point the copies turn round (an id, or
// "$origin"); `angle`: the step in degrees, counter-clockwise.  `map[point]` lists that point's copies in
// instances 2, 3, …; `curves[curve]` its copies.  `expr: { dx?, dy?, angle? }` keeps what was typed.
import type { Vec2 } from "../core/geometry";
import type { SketchConstraint, SketchData, SketchEntity } from "./format";
import type { Draft } from "./model";
import { ORIGIN, mapPoints, pointAt, pointsOf } from "./refs";

export interface PatternSpec { kind: "linear" | "circular"; count: number; dx?: number; dy?: number; about?: string; angle?: number }
export interface PatternConstraint extends SketchConstraint { kind: "linear" | "circular"; count: number; map: { [point: string]: string[] }; curves: { [curve: string]: string[] } }

const DEG = Math.PI / 180;
const r9 = (v: number): number => { const r = Math.round(v * 1e9) / 1e9; return Object.is(r, -0) ? 0 : r; };

export const isPattern = (c: SketchConstraint | undefined): c is PatternConstraint => !!c && c.type === "pattern" && (c.kind === "linear" || c.kind === "circular") && typeof c.map === "object" && c.map !== null;

/** Where instance `i` (1 = the first copy) of a point goes; null when the pattern's centre is gone. */
export function patternPlace(data: SketchData, c: SketchConstraint, p: Vec2, i: number): Vec2 | null {
  if (c.kind === "linear") return [p[0] + Number(c.dx || 0) * i, p[1] + Number(c.dy || 0) * i];
  const o = pointAt(data, String(c.about || ORIGIN)); if (!o) return null;
  const t = Number(c.angle || 0) * DEG * i, x = p[0] - o[0], y = p[1] - o[1];
  return [o[0] + x * Math.cos(t) - y * Math.sin(t), o[1] + x * Math.sin(t) + y * Math.cos(t)];
}

/** How far (mm) the copies are from where the pattern puts them. */
export function patternError(before: SketchData, after: SketchData, c: SketchConstraint): number | null {
  if (!isPattern(c)) return null;
  let most = 0;
  for (const [src, copies] of Object.entries(c.map)) {
    const p = pointAt(after, src); if (!p) return null;
    for (let i = 0; i < copies.length; i++) {
      const q = pointAt(after, copies[i]), want = patternPlace(after, c, p, i + 1);
      if (!q || !want) return null;
      most = Math.max(most, Math.hypot(q[0] - want[0], q[1] - want[1]));
    }
  }
  for (const [src, copies] of Object.entries(c.curves || {})) {
    const e = after.entities[src]; if (!e) return null;
    for (const id of copies) {
      const k = after.entities[id]; if (!k) return null;
      if (e.type === "circle" && k.type === "circle") most = Math.max(most, Math.abs(e.r - k.r));
      if ((e.type === "ellipse" || e.type === "ellipticalArc") && (k.type === "ellipse" || k.type === "ellipticalArc")) most = Math.max(most, Math.abs(Number(e.minor) - Number(k.minor)));
    }
  }
  return most;
}

function check(d: Draft, ids: readonly string[], spec: PatternSpec): string | null {
  if (!ids.length) return "Select what to pattern.";
  if (!(spec.count >= 2 && spec.count <= 360) || !Number.isInteger(spec.count)) return "A pattern needs a whole number of instances, from 2 to 360.";
  if (spec.kind === "linear") { if (!(Math.hypot(spec.dx || 0, spec.dy || 0) > 1e-9)) return "The pattern's step has no length."; }
  else {
    if (!pointAt(d.data, spec.about || ORIGIN)) return "The pattern needs a point to turn round.";
    if (!(Math.abs(spec.angle || 0) > 1e-9)) return "The pattern's angle is zero.";
  }
  return null;
}

/** The copies of a pattern, made new; the constraint that owns them.  Returns its id, or a sentence. */
function build(d: Draft, ids: readonly string[], spec: PatternSpec, cid?: string, extra: Partial<SketchConstraint> = {}): { id: string } | string {
  const data = d.data;
  const sources = ids.filter((id) => data.entities[id] && id !== spec.about);
  const why = check(d, sources, spec); if (why) return why;
  const c: PatternConstraint = { ...extra, type: "pattern", kind: spec.kind, refs: sources.map((entity) => ({ entity })), count: spec.count, map: {}, curves: {}, ...(spec.kind === "linear" ? { dx: r9(spec.dx || 0), dy: r9(spec.dy || 0) } : { about: spec.about || ORIGIN, angle: r9(spec.angle || 0) }) };
  const points = new Set<string>();
  for (const id of sources) { const e = data.entities[id]; if (e.type === "point") points.add(id); else for (const p of pointsOf(e)) points.add(p); }
  for (const p of points) {
    const at = pointAt(data, p); if (!at) return "A point of what is patterned is missing.";
    const turnsOnItself = spec.kind === "circular" && (p === c.about || Math.hypot(at[0] - pointAt(data, String(c.about))![0], at[1] - pointAt(data, String(c.about))![1]) < 1e-9);
    c.map[p] = [];
    for (let i = 1; i < spec.count; i++) { const q = patternPlace(data, c, at, i)!; c.map[p].push(turnsOnItself ? p : d.point([r9(q[0]), r9(q[1])])); }
  }
  for (const id of sources) {
    const e = data.entities[id]; if (e.type === "point") continue;
    c.curves[id] = [];
    for (let i = 1; i < spec.count; i++) {
      const nid = d.id(id.replace(/[^a-z].*$/i, "") || "e");
      const { from: _from, projected: _projected, via: _via, part: _part, ...plain } = e as SketchEntity & { from?: unknown; projected?: unknown; via?: unknown; part?: unknown };
      d.set(nid, mapPoints(plain as SketchEntity, (p) => (c.map[p] ? c.map[p][i - 1] : p)));
      c.curves[id].push(nid);
    }
  }
  const id = cid || d.id("k");
  d.data.constraints[id] = c;
  return { id };
}

/** Copy entities `count − 1` times along a step, and keep the copies a pattern. */
export function linearPattern(d: Draft, ids: readonly string[], count: number, dx: number, dy: number): { id: string } | string {
  return build(d, ids, { kind: "linear", count, dx, dy });
}
/** Copy entities `count − 1` times round a point (`about`: a point id or "$origin"), `angle` degrees apart. */
export function circularPattern(d: Draft, ids: readonly string[], count: number, about: string, angle: number): { id: string } | string {
  return build(d, ids, { kind: "circular", count, about, angle });
}

/** Everything a pattern made: the copies' curves and points. */
export function patternCopies(c: SketchConstraint): string[] {
  if (!isPattern(c)) return [];
  const out = new Set<string>();
  for (const [src, list] of Object.entries(c.curves || {})) for (const id of list) if (id !== src) out.add(id);
  for (const [src, list] of Object.entries(c.map)) for (const id of list) if (id !== src) out.add(id);
  return Array.from(out);
}

/**
 * Change a pattern: another count, step or angle.  A changed count makes the copies anew (their ids change, so
 * what was drawn on the old copies goes with them); a changed step or angle only moves them, ids kept.
 */
export function editPattern(d: Draft, id: string, change: Partial<PatternSpec> & { expr?: SketchConstraint["expr"] }): string | null {
  const c = d.data.constraints[id];
  if (!isPattern(c)) return "That is not a pattern.";
  const spec: PatternSpec = { kind: c.kind, count: change.count ?? c.count, dx: change.dx ?? Number(c.dx || 0), dy: change.dy ?? Number(c.dy || 0), about: change.about ?? String(c.about || ORIGIN), angle: change.angle ?? Number(c.angle || 0) };
  const sources = c.refs.map((r) => r.entity);
  const why = check(d, sources.filter((s) => d.data.entities[s]), spec); if (why) return why;
  if (spec.count !== c.count) {
    d.remove(patternCopies(c));
    delete d.data.constraints[id];
    const made = build(d, sources, spec, id);
    return typeof made === "string" ? made : null;
  }
  const next: PatternConstraint = { ...c, ...(c.kind === "linear" ? { dx: r9(spec.dx!), dy: r9(spec.dy!) } : { about: spec.about, angle: r9(spec.angle!) }) };
  d.data.constraints[id] = next;
  for (const [src, copies] of Object.entries(next.map)) {
    const p = pointAt(d.data, src); if (!p) continue;
    copies.forEach((q, i) => { if (q !== src) { const at = patternPlace(d.data, next, p, i + 1); if (at) d.move(q, [r9(at[0]), r9(at[1])]); } });
  }
  return null;
}

/** Take a pattern apart: the copies stay as plain geometry. */
export function dissolvePattern(d: Draft, id: string): void { if (isPattern(d.data.constraints[id])) delete d.data.constraints[id]; }
