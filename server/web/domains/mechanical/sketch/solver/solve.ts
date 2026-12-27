// solve.ts — the sketch constraint solver: the sketch format (sketch/format.ts) in, solved coordinates out.
//
// The solving itself is FreeCAD's PlaneGCS (npm @salusoft89/planegcs, LGPL-2.1-or-later, a WebAssembly build):
// this file only translates.  Entities become solver points, lines, circles and arcs; each constraint of the
// sketch becomes one or more solver constraints tagged with the sketch constraint's id, so that what the solver
// reports as conflicting or redundant can be shown on the constraint a person made.
//
// It runs in the page (a solve of an ordinary sketch takes well under a millisecond, see the sketch-solver
// test), before an edit is committed.  The kernel never solves: the document stores what comes out of here.
//
//   const solver = await loadSolver();              // solver/load.ts
//   const r = solver.solve(data);                   // r.data has the solved coordinates when r.ok
//   solver.solve(data, { drag: [{ point, to }] })   // pull points towards the pointer, constraints permitting
import type { Vec2 } from "../../core/geometry";
import type { SketchConstraint, SketchData, SketchEntity } from "../format";
import { curvaturePoint, directionPoint, eccentric, endsOf, knotsAndMults, nearestOnPiece, pieceAt, pieceTangent } from "../curves";
import { isPattern, patternError } from "../pattern";
import { ORIGIN, angleFrame, arcSweep, dist, entitiesOf, measure, pointAt, pointLineDistance, pointsOf, resolve, resolveEntity, rimDistance, type Resolved } from "../refs";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Something being dragged: a point towards a position, or a circle or arc towards a radius. */
export type DragTarget = { point: string; to: Vec2 } | { curve: string; radius: number };

export interface SolveOptions {
  drag?: DragTarget[];
  /** extra constraints for this solve only (the definedness probe uses it) */
  extra?: { [id: string]: SketchConstraint };
  /**
   * false: skip the second pass.  The solver counts freedoms and finds redundant constraints where the sketch
   * *starts*, so after a solve that moved things the count is taken again at the solution (a horizontal line is
   * only seen to be parallel to another horizontal line once both are horizontal).  A drag does not need it.
   */
  diagnose?: boolean;
}

export interface SolveResult {
  /** the solver found a place where every constraint holds, and no constraint conflicts with another */
  ok: boolean;
  /** the sketch with solved coordinates when `ok`; the input otherwise */
  data: SketchData;
  /** degrees of freedom left; 0 is fully constrained */
  dof: number;
  /** ids of the sketch constraints that cannot all hold (none when the sketch fails and no constraint can be blamed) */
  conflicting: string[];
  /** ids of constraints that say what others already say */
  redundant: string[];
  /** ids of constraints that were left out: unknown type, or references that no longer exist */
  skipped: string[];
  ms: number;
}

/** The solver's own module and wrapper, as solver/load.ts hands them over. */
export interface GcsHandle { wrapper: any; Algorithm: { DogLeg: number; LevenbergMarquardt: number; BFGS: number } }

const DEG = Math.PI / 180;
const round = (v: number): number => { const r = Math.round(v * 1e9) / 1e9; return Object.is(r, -0) ? 0 : r; };
/** The sketch constraint a solver primitive id belongs to ("k3#2" → "k3"). */
const owner = (id: string): string => { const i = id.indexOf("#"); return i < 0 ? id : id.slice(0, i); };

export class SketchSolver {
  constructor(private readonly gcs: GcsHandle) { started = this; }

  solve(data: SketchData, opts: SolveOptions = {}): SolveResult {
    const first = this.pass(data, opts);
    const quick = opts.diagnose === false || !!(opts.drag && opts.drag.length);
    // no solution, and the solver does not say why: find the constraints to blame
    if (!first.ok && !first.conflicting.length && !quick) { const t0 = now(); return { ...first, conflicting: this.culprits(data, opts), ms: first.ms + now() - t0 }; }
    if (!first.ok || quick || first.data === data) return first;
    const second = this.pass(first.data, opts);
    if (!second.ok) return { ...first, ms: first.ms + second.ms };
    return { ...second, redundant: unique([...first.redundant, ...second.redundant]), skipped: first.skipped, ms: first.ms + second.ms };
  }

  /**
   * The constraints the sketch does not meet as it is stored (a radius that is not the one its dimension
   * gives).  A sketch that was solved meets them all; one whose entities were written by hand may not.
   * Most are read straight off the sketch; a constraint on a free-form curve is solved alone, and must leave
   * the sketch where it is.
   */
  unmet(data: SketchData): string[] {
    const out: string[] = [];
    for (const id of Object.keys(data.constraints || {}).sort()) {
      const c = data.constraints[id];
      if (!c || c.driving === false) continue;
      const off = shortfall(data, data, c);
      if (off !== null) { if (!(off <= KEPT)) out.push(id); continue; }
      const r = this.pass({ ...data, constraints: { [id]: c } }, { diagnose: false });
      if (r.skipped.length) continue;
      if (!r.ok || moved(data, r.data) > KEPT) out.push(id);
    }
    return out;
  }

  /**
   * The constraints that stand in the way of a sketch that does not solve: each one without which it does.
   * (PlaneGCS names a conflict only when it can see it in the equations where the sketch starts; a line that is
   * to be horizontal and vertical, or three lengths that make no triangle, it just fails to solve.)  A quick
   * solve or two per constraint, for as long as `CULPRIT_MS` allows; none when no single constraint is to blame.
   */
  private culprits(data: SketchData, opts: SolveOptions): string[] {
    const t0 = now(), out: string[] = [];
    const without = (constraints: SketchData["constraints"], extra: SolveOptions["extra"]): boolean => {
      const sub = { ...data, constraints }, o = { ...opts, extra };
      const prims = primitives(sub, o, []);
      return this.attempt(sub, o, prims, [], this.gcs.Algorithm.DogLeg, [], 0).result.ok || this.attempt(sub, o, prims, [], this.gcs.Algorithm.DogLeg, [], 3).result.ok;
    };
    for (const id of Object.keys(data.constraints || {}).sort()) {
      if (now() - t0 > CULPRIT_MS) break;
      const c = data.constraints[id];
      if (!c || c.driving === false) continue;
      const rest = { ...data.constraints }; delete rest[id];
      if (without(rest, opts.extra)) out.push(id);
    }
    for (const id of Object.keys(opts.extra || {})) {
      const rest = { ...opts.extra }; delete rest[id];
      if (without(data.constraints, rest)) out.push(id);
    }
    return out;
  }

  private pass(data: SketchData, opts: SolveOptions): SolveResult {
    const t0 = now();
    const skipped: string[] = [];
    const prims = primitives(data, opts, skipped);
    // FreeCAD's own order of attack: DogLeg, then Levenberg-Marquardt, then BFGS.  The next is tried when one
    // finds no solution, and also when what it found is not one (see `notKept`).  Then DogLeg again, a few
    // times while there is time: PlaneGCS orders its unknowns by where they sit in memory, so the same sketch
    // can fail on one try and solve on the next, and after some solves in one session fail every time
    // (measured on a sketch of the solver test).  Each further try first takes up some memory of its own, so
    // the unknowns land elsewhere: that sketch then solved 200 times in 200, in at most four tries
    const A = this.gcs.Algorithm;
    let failed: SolveResult | null = null;
    const folded = new Set<string>();
    let conflicts = 0;
    for (const [i, algo] of [A.DogLeg, A.LevenbergMarquardt, A.BFGS, A.DogLeg, A.DogLeg, A.DogLeg, A.DogLeg, A.DogLeg].entries()) {
      if (i > 3 && now() - t0 > RETRY_MS) break;
      const r = this.attempt(data, opts, prims, skipped, algo, [], i < 3 ? 0 : (i - 2) * 3);
      r.result.ms = now() - t0;
      if (r.result.ok || r.final) return r.result;
      // a conflict is believed when two tries in a row name one: now and then PlaneGCS calls a constraint that only
      // repeats another (collinear on a line that is horizontal already) a conflict on one try and solves on the next
      if (r.result.conflicting.length) { if (conflicts) return r.result; conflicts++; failed = failed || r.result; continue; }
      conflicts = 0;
      for (const id of r.folded) folded.add(id);
      failed = failed || r.result;
    }
    if (folded.size) {
      // every answer folded a line to a point, which the equations allow and nobody means.  Once more, asking
      // (as a drag asks: where the constraints leave room) for those lines to keep the length they had
      const r = this.attempt(data, opts, prims, skipped, this.gcs.Algorithm.DogLeg, Array.from(folded), 0);
      // that answer is only as fine as a drag's: solved again from there, on its own, it is exact
      const fine = r.result.ok ? this.attempt(r.result.data, opts, primitives(r.result.data, opts, []), skipped, this.gcs.Algorithm.DogLeg, [], 0) : null;
      if (fine && fine.result.ok) return { ...fine.result, ms: now() - t0 };
    }
    return failed!;
  }

  /** One algorithm's try.  `keep`: lines asked to stay as long as they are.  `pad`: memory to take up first.  `final`: another algorithm would say the same (constraints in conflict, or the solver broke). */
  private attempt(data: SketchData, opts: SolveOptions, prims: ReturnType<typeof primitives>, skipped: string[], algo: number, keep: string[], pad: number): { result: SolveResult; final: boolean; folded: string[] } {
    const g = this.gcs.wrapper;
    const fail = (dof: number, conflicting: string[], redundant: string[], final: boolean, folded: string[] = []) => ({ result: { ok: false, data, dof: Math.max(0, dof), conflicting, redundant, skipped, ms: 0 }, final, folded });
    // (copies: the glue writes an answer back into the objects it was given)
    const all: any[] = prims.map((p) => ({ ...p }));
    keep.forEach((id, i) => {
      const e = data.entities[id]; if (e.type !== "line") return;
      all.push({ id: `$keep#${i}`, type: "p2p_distance", p1_id: e.a, p2_id: e.b, distance: dist(pointAt(data, e.a)!, pointAt(data, e.b)!), temporary: true });
    });
    let status = 2, dof = 0, conflicting: string[] = [], redundant: string[] = [];
    try {
      g.clear_data();
      for (let i = 0; i < pad; i++) g.push_sketch_param("$pad" + i, 0, true);
      for (const p of prims.params) g.push_sketch_param(p.name, p.value, false);
      g.push_primitives_and_params(all);
      status = g.solve(algo);
      // a B-spline a constraint uses carries a start and an end point of the glue's own (four unknowns) that
      // nothing ties down: they are not freedoms of the sketch
      dof = g.gcs.dof() - 4 * new Set(prims.filter((p: any) => p.type === "point_on_bspline").map((p: any) => p.b_id)).size;
      conflicting = unique((g.get_gcs_conflicting_constraints() as string[]).filter(Boolean).map(owner));
      redundant = unique((g.get_gcs_redundant_constraints() as string[]).filter(Boolean).map(owner)).filter((id) => !conflicting.includes(id) && !id.startsWith(HELD));
    } catch (err) {
      g.clear_data();
      return fail(0, [], [], true);
    }
    // (what holds a projected entity is not a constraint a person made: it is never the one named)
    if (conflicting.length) { g.clear_data(); const named = conflicting.filter((id) => !id.startsWith(HELD)); return fail(dof, named, redundant, false); }
    // 0 is a solution.  1 is the nearest the solver got to one: that is what it says of a sketch with
    // constraints that repeat each other, which is solved all the same, and of a drag to a place the constraints
    // do not allow; and it is what it says when it is stuck short of a solution, so the answer is checked below
    const dragging = !!(opts.drag && opts.drag.length);
    if (status !== 0 && status !== 1) { g.clear_data(); return fail(dof, [], redundant, false); }
    g.apply_solution();
    const entities: { [id: string]: SketchEntity } = { ...data.entities };
    let finite = true;
    for (const p of g.sketch_index.get_primitives() as any[]) {
      const e = entities[p.id]; if (!e) continue;
      if (p.type === "point" && e.type === "point") {
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) { finite = false; break; }
        const x = round(p.x), y = round(p.y);
        if (x !== e.x || y !== e.y) entities[p.id] = { ...e, x, y };
      } else if ((p.type === "ellipse" || p.type === "arc_of_ellipse") && (e.type === "ellipse" || e.type === "ellipticalArc")) {
        if (!Number.isFinite(p.radmin) || !(p.radmin > 0)) { finite = false; break; }
        const r = round(p.radmin);
        if (r !== e.minor) entities[p.id] = { ...e, minor: r };
      } else if (p.type === "circle" && e.type === "circle") {
        if (!Number.isFinite(p.radius) || !(p.radius > 0)) { finite = false; break; }
        const r = round(p.radius);
        if (r !== e.r) entities[p.id] = { ...e, r };
      }
    }
    g.clear_data();
    if (!finite) return fail(dof, [], redundant, false);
    let out = data;
    if (Object.keys(entities).some((id) => entities[id] !== data.entities[id])) out = { ...data, entities };
    if (out !== data) {
      // the solver said yes: see that the answer keeps what can be read straight off it.  When it does not (a
      // pinned point that moved, a line folded to a point) the sketch stays as it was.
      // (When nothing moved there is nothing to check: the sketch was already where the solver wants it.)
      const lost = notKept(data, out, opts, skipped, dragging);
      // what could not be read off the sketch is asked of the solver, when it did not vouch for its answer:
      // a constraint that holds, solved alone, leaves the sketch where it is
      if (status === 1 && !dragging && !lost.ids.length) for (const id of lost.unread) {
        const c = data.constraints[id] || (opts.extra || {})[id];
        const alone = this.pass({ ...out, constraints: { [id]: c } }, { diagnose: false });
        if (!alone.ok || moved(out, alone.data) > KEPT) lost.ids.push(id);
      }
      // (the constraints it does not keep are not named: they are the ones that lost, not the ones to blame)
      if (lost.ids.length || lost.folded.length || lost.bent) return fail(dof, [], redundant, false, lost.folded);
    }
    return { result: { ok: true, data: out, dof: Math.max(0, dof), conflicting, redundant, skipped, ms: 0 }, final: true, folded: [] };
  }

  /**
   * The entities whose place the constraints settle completely.  One solve per point and per circle: each is
   * pinned where it is, and if that takes away no freedom it had none.  Call it when the pointer is at rest,
   * not while dragging.
   */
  defined(data: SketchData, dof: number): Set<string> {
    const steps = this.definedSteps(data, dof);
    for (;;) { const s = steps.next(); if (s.done) return s.value; }
  }

  /**
   * How every entity stands: "full" (its place is settled), "under" (it can still move) or "over" (a constraint
   * on it conflicts with another or says what others already say).  Several solves: for a sketch at rest.
   */
  definedness(data: SketchData): { ok: boolean; dof: number; states: { [id: string]: Definedness }; conflicting: string[]; redundant: string[] } {
    const r = this.solve(data), at = r.ok ? r.data : data;
    const states: { [id: string]: Definedness } = {};
    const settled = r.ok ? this.defined(at, r.dof) : new Set<string>();
    for (const id of Object.keys(at.entities)) states[id] = settled.has(id) ? "full" : "under";
    for (const cid of [...r.conflicting, ...r.redundant]) {
      const c = data.constraints[cid]; if (!c) continue;
      for (const id of entitiesOf(at, c)) if (id in states) states[id] = "over";
    }
    return { ok: r.ok, dof: r.dof, states, conflicting: r.conflicting, redundant: r.redundant };
  }

  /** `defined` a solve at a time, so a caller can spread a large sketch over several frames. */
  *definedSteps(data: SketchData, dof: number): Generator<void, Set<string>, void> {
    const out = new Set<string>();
    const ids = Object.keys(data.entities);
    if (dof <= 0) { for (const id of ids) out.add(id); return out; }
    const probe = (c: SketchConstraint): boolean => { const r = this.pass(data, { extra: { "$probe": c } }); return r.ok ? r.dof === dof : true; };
    const pinned = new Set<string>();
    for (const id of ids) {
      if (data.entities[id].type !== "point") continue;
      if (probe({ type: "fix", refs: [{ entity: id }] })) pinned.add(id);
      yield;
    }
    for (const id of ids) {
      const e = data.entities[id];
      if (e.type === "point") { if (pinned.has(id)) out.add(id); }
      else if (e.type === "line") { if (pinned.has(e.a) && pinned.has(e.b)) out.add(id); }
      else if (e.type === "arc") { if (pinned.has(e.center) && pinned.has(e.start) && pinned.has(e.end)) out.add(id); }
      else if (e.type === "circle") {
        if (!pinned.has(e.center)) continue;
        if (probe({ type: "radius", refs: [{ entity: id }], value: e.r })) out.add(id);
        yield;
      }
      else if (pointsOf(e).length && pointsOf(e).every((p) => pinned.has(p))) {
        // an ellipse also needs its minor radius held: pin it and see whether that takes a freedom away
        if (e.type === "ellipse" || e.type === "ellipticalArc") { if (probe({ type: "fix", refs: [{ entity: id }] })) out.add(id); yield; }
        else out.add(id);
      }
    }
    return out;
  }
}

/** How one entity stands: its place is settled, it can still move, or constraints on it conflict or repeat each other. */
export type Definedness = "full" | "under" | "over";

let started: SketchSolver | null = null;
let loader: (() => Promise<SketchSolver>) | null = null;
/** Say how the solver is started where it is not started by itself (the worker, a test): solver/load.ts `loadSolver`. */
export function setSolverLoader(load: (() => Promise<SketchSolver>) | null): void { loader = load; }
/** The solver for code that can wait: the one already started, else the loader's; null when there is neither. */
export async function solverWhenNeeded(): Promise<SketchSolver | null> {
  if (started) return started;
  if (!loader) return null;
  try { return await loader(); } catch (e) { return null; }
}
/**
 * The solver, if one has been started (solver/load.ts), else null.  For code that must answer at once and can
 * do without (document/variables.ts): asking here starts nothing, so a page that never opens a sketch never
 * loads the solver.
 */
export const startedSolver = (): SketchSolver | null => started;

const now = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());
const unique = (a: string[]): string[] => Array.from(new Set(a));

/** How long (ms) may be spent finding the constraints to blame for a sketch that does not solve. */
const CULPRIT_MS = 300;
/** How long (ms) a sketch that does not solve may be tried again. */
const RETRY_MS = 60;
/** How far (mm) a constraint may be from holding and still be kept: the solver stops at about a hundredth of this. */
const KEPT = 1e-4;
/** The id of what holds a projected entity where the model puts it (sketch/follow.ts): "$held:<entity>". */
const HELD = "$held:";
/** What holds the entities that follow the model: each is fixed where it is, unless a "fix" already says so. */
function held(data: SketchData): [string, SketchConstraint][] {
  const out: [string, SketchConstraint][] = [];
  let pinned: Set<string> | null = null;
  for (const id of Object.keys(data.entities).sort()) {
    if (data.entities[id].projected !== true || data.entities[id].pending === true) continue;
    if (!pinned) { pinned = new Set(); for (const c of Object.values(data.constraints || {})) if (c && c.type === "fix") for (const r of c.refs || []) if (r && !r.at) pinned.add(r.entity); }
    if (!pinned.has(id)) out.push([HELD + id, { type: "fix", refs: [{ entity: id }] }]);
  }
  return out;
}
/** A line this short (mm) has been folded to a point. */
const FOLDED = 1e-5;

/** The furthest any point moved, or any radius changed, between two states of one sketch. */
function moved(a: SketchData, b: SketchData): number {
  if (a === b) return 0;
  let most = 0;
  for (const id of Object.keys(b.entities)) {
    const p = a.entities[id], q = b.entities[id];
    if (p === q || !p || p.type !== q.type) continue;
    if (p.type === "point" && q.type === "point") most = Math.max(most, Math.hypot(q.x - p.x, q.y - p.y));
    else if (p.type === "circle" && q.type === "circle") most = Math.max(most, Math.abs(q.r - p.r));
    else if ((p.type === "ellipse" || p.type === "ellipticalArc") && (q.type === "ellipse" || q.type === "ellipticalArc")) most = Math.max(most, Math.abs(Number(q.minor) - Number(p.minor)));
  }
  return most;
}

/**
 * How far a sketch is from meeting one constraint, as a length (mm; for a direction, the length that turning
 * the line by the error would move its end).  Null when that cannot be read straight off the sketch (the
 * free-form curves).  `before` is the sketch the constraint was translated on: it says which side a
 * horizontal distance is on, which way an angle turns and where a pinned point belongs.
 */
function shortfall(before: SketchData, after: SketchData, c: SketchConstraint): number | null {
  const was = (c.refs || []).map((ref) => resolve(before, ref)), is = (c.refs || []).map((ref) => resolve(after, ref));
  if (!is.length || was.some((x) => !x) || is.some((x) => !x)) return null;
  const r = is as Resolved[], w = was as Resolved[];
  const [a, b, d] = r;
  const points = r.filter((x) => x.kind === "point") as Extract<Resolved, { kind: "point" }>[];
  const lines = r.filter((x) => x.kind === "line") as Line[];
  const circs = r.filter(isCirc);
  const value = typeof c.value === "number" && Number.isFinite(c.value) ? c.value : null;
  const vec = (l: Line): Vec2 => [l.b[0] - l.a[0], l.b[1] - l.a[1]];
  const len = (l: Line): number => dist(l.a, l.b);
  /** two directions: how far from parallel (sin) or from square (cos), as a length */
  const turn = (u: Vec2, v: Vec2, square: boolean): number => {
    const lu = Math.hypot(u[0], u[1]), lv = Math.hypot(v[0], v[1]);
    if (lu < 1e-12 || lv < 1e-12) return 0;   // a line folded to a point has no direction: `notKept` says so itself
    return (Math.abs(square ? u[0] * v[0] + u[1] * v[1] : u[0] * v[1] - u[1] * v[0]) / (lu * lv)) * Math.max(lu, lv);
  };
  const toCurve = (p: Vec2, on: Resolved): number | null => (on.kind === "line" ? pointLineDistance(p, on.a, on.b) : isCirc(on) ? Math.abs(dist(p, on.c) - on.r) : null);
  if (c.type === "pattern") return patternError(before, after, c);
  if (c.type === "arclength") { const m = measure(after, c); return m === null || value === null ? null : Math.abs(m - value); }
  if (c.type === "quadrant") {
    if (r.length !== 2 || points.length !== 1 || circs.length !== 1 || w.length !== 2) return null;
    const p = points[0].p, k = circs[0], was0 = w.find((x) => x.kind === "point") as Extract<Resolved, { kind: "point" }> | undefined, k0 = w.find(isCirc);
    if (!was0 || !k0) return null;
    const level = Math.abs(was0.p[1] - k0.c[1]) <= Math.abs(was0.p[0] - k0.c[0]);
    return Math.max(Math.abs(dist(p, k.c) - k.r), Math.abs(level ? p[1] - k.c[1] : p[0] - k.c[0]));
  }
  switch (c.type) {
    case "fix": {
      let most = 0;
      w.forEach((x, i) => {
        const pts = x.kind === "point" ? [x.id] : x.kind === "line" ? [x.e.a, x.e.b] : x.kind === "circle" ? [x.e.center] : x.kind === "curve" ? pointsOf(x.e) : [x.e.center, x.e.start, x.e.end];
        for (const pid of pts) { const p = pointAt(before, pid), q = pointAt(after, pid); if (p && q) most = Math.max(most, dist(p, q)); }
        const y = r[i];
        if (x.kind === "circle" && y.kind === "circle") most = Math.max(most, Math.abs(x.r - y.r));
        if (x.kind === "curve" && y.kind === "curve" && (x.e.type === "ellipse" || x.e.type === "ellipticalArc")) most = Math.max(most, Math.abs(Number(x.e.minor) - Number(y.e.minor)));
      });
      return most;
    }
    case "pierce": {
      const x = Number(c.x), y = Number(c.y);
      return r.length === 1 && a.kind === "point" && a.id !== ORIGIN && Number.isFinite(x) && Number.isFinite(y) ? dist(a.p, [x, y]) : null;
    }
    case "distance": {
      if (value === null) return null;
      const axis = c.axis === "x" || c.axis === "y" ? c.axis : null;
      const ends = (x: Resolved[]): [Vec2, Vec2] | null => (x.length === 1 && x[0].kind === "line" ? [x[0].a, x[0].b] : x.length === 2 && x[0].kind === "point" && x[1].kind === "point" ? [x[0].p, x[1].p] : null);
      const now = ends(r), then = ends(w);
      if (axis && now && then) { const i = axis === "x" ? 0 : 1, sign = then[1][i] - then[0][i] < 0 ? -1 : 1; return Math.abs(now[1][i] - now[0][i] - sign * value); }
      const m = measure(after, c);
      return m === null ? null : Math.abs(m - value);
    }
    case "radius": case "diameter": { const m = measure(after, c); return m === null || value === null ? null : Math.abs(m - value) / (c.type === "diameter" ? 2 : 1); }
    case "angle": {
      if (value === null || r.length !== 2 || lines.length !== 2 || w[0].kind !== "line" || w[1].kind !== "line") return null;
      // the same four points, in the same order, that the constraint was given to the solver with
      const f = angleFrame(w[0], w[1]);
      const P = f.p.map((id) => pointAt(after, id));
      if (P.some((x) => !x)) return null;
      const u: Vec2 = [P[1]![0] - P[0]![0], P[1]![1] - P[0]![1]], v: Vec2 = [P[3]![0] - P[2]![0], P[3]![1] - P[2]![1]];
      const lu = Math.hypot(u[0], u[1]), lv = Math.hypot(v[0], v[1]);
      if (lu < 1e-12 || lv < 1e-12) return 0;
      let off = Math.atan2(u[0] * v[1] - u[1] * v[0], u[0] * v[0] + u[1] * v[1]) - (f.angle < 0 ? -1 : 1) * value * DEG;
      off = Math.abs(off) % (2 * Math.PI); if (off > Math.PI) off = 2 * Math.PI - off;
      return off * Math.max(lu, lv);
    }
    case "horizontal": case "vertical": {
      const i = c.type === "horizontal" ? 1 : 0;
      const ends = r.length === 1 && a.kind === "line" ? [a.a, a.b] : r.length === 2 && points.length === 2 ? [points[0].p, points[1].p] : null;
      return ends ? Math.abs(ends[0][i] - ends[1][i]) : null;
    }
    case "coincident": {
      if (r.length !== 2) return null;
      if (points.length === 2) return dist(points[0].p, points[1].p);
      if (points.length !== 1) return null;
      const p = points[0], on = a === p ? b : a;
      return curveUses(on, p.id) ? 0 : toCurve(p.p, on);
    }
    case "parallel": return lines.length === 2 && r.length === 2 ? turn(vec(lines[0]), vec(lines[1]), false) : null;
    case "perpendicular": return lines.length === 2 && r.length === 2 ? turn(vec(lines[0]), vec(lines[1]), true) : null;
    case "collinear": return lines.length === 2 && r.length === 2 ? Math.max(pointLineDistance(lines[1].a, lines[0].a, lines[0].b), pointLineDistance(lines[1].b, lines[0].a, lines[0].b)) : null;
    case "equal": {
      if (r.length !== 2) return null;
      if (lines.length === 2) return Math.abs(len(lines[0]) - len(lines[1]));
      return circs.length === 2 ? Math.abs(circs[0].r - circs[1].r) : null;
    }
    case "midpoint": {
      if (r.length !== 2 || points.length !== 1 || lines.length !== 1) return null;
      const l = lines[0];
      return dist(points[0].p, [(l.a[0] + l.b[0]) / 2, (l.a[1] + l.b[1]) / 2]);
    }
    case "concentric": return r.length === 2 && circs.length === 2 ? dist(circs[0].c, circs[1].c) : null;
    case "symmetric": {
      if (r.length !== 3 || !d) return null;
      if (points.length === 3) return dist([(a as typeof points[0]).p[0] + (b as typeof points[0]).p[0], (a as typeof points[0]).p[1] + (b as typeof points[0]).p[1]], [2 * (d as typeof points[0]).p[0], 2 * (d as typeof points[0]).p[1]]) / 2;
      if (points.length !== 2 || lines.length !== 1) return null;
      const l = lines[0], n = len(l);
      if (n < 1e-12) return 0;
      // the first point mirrored in the line is the second
      const ux = (l.b[0] - l.a[0]) / n, uy = (l.b[1] - l.a[1]) / n, p = points[0].p, q = points[1].p;
      const t = (p[0] - l.a[0]) * ux + (p[1] - l.a[1]) * uy, fx = l.a[0] + ux * t, fy = l.a[1] + uy * t;
      return dist([2 * fx - p[0], 2 * fy - p[1]], q);
    }
    case "tangent": {
      if (r.length !== 2) return null;
      if (lines.length === 1 && circs.length === 1) return len(lines[0]) < 1e-12 ? 0 : Math.abs(pointLineDistance(circs[0].c, lines[0].a, lines[0].b) - circs[0].r);
      if (circs.length === 2) { const gap = dist(circs[0].c, circs[1].c); return Math.min(Math.abs(gap - circs[0].r - circs[1].r), Math.abs(gap - Math.abs(circs[0].r - circs[1].r))); }
      return null;
    }
  }
  return null;
}

/**
 * What an answer of the solver does not keep.  Null when every constraint that can be read off the sketch
 * holds (`shortfall`), every arc still ends on its own circle and no line that had a length has lost it.
 * Else: the ids of the constraints that do not hold, the lines that were folded to a point, and `unread`,
 * the constraints this could not read (they are there in either case).
 */
function notKept(before: SketchData, after: SketchData, opts: SolveOptions, skipped: readonly string[], dragging = false): { ids: string[]; folded: string[]; unread: string[]; bent: boolean } {
  const ids: string[] = [], unread: string[] = [];
  const all: [string, SketchConstraint][] = Object.keys(before.constraints || {}).sort().map((id) => [id, before.constraints[id]]);
  for (const [id, c] of Object.entries(opts.extra || {})) all.push([id, c]);
  all.push(...held(before));
  for (const [id, c] of all) {
    if (!c || c.driving === false || skipped.includes(id)) continue;
    const off = shortfall(before, after, c);
    if (off === null) unread.push(id);
    else if (!(off <= KEPT)) ids.push(id);
  }
  const folded: string[] = [];
  let bent = false;
  for (const id of Object.keys(after.entities)) {
    const e = after.entities[id];
    if (e.type === "arc") {
      const cc = pointAt(after, e.center), st = pointAt(after, e.start), en = pointAt(after, e.end);
      if (cc && st && en && Math.abs(dist(cc, st) - dist(cc, en)) > KEPT) bent = true;
    }
    // (a person dragging one end of a line onto the other is doing it on purpose)
    if (dragging || e.type !== "line" || e.a === e.b) continue;
    const p = pointAt(before, e.a), q = pointAt(before, e.b), p2 = pointAt(after, e.a), q2 = pointAt(after, e.b);
    if (p && q && p2 && q2 && dist(p, q) > FOLDED * 10 && dist(p2, q2) <= FOLDED) folded.push(id);
  }
  return { ids, folded, unread, bent };
}

// ---------------------------------------------------------------- the translation

/** The solver's input for a sketch: points first, then curves, then constraints. */
/** The solver's primitives for a sketch, and the unknowns of its own they use (pushed first, not fixed). */
function primitives(data: SketchData, opts: SolveOptions, skipped: string[]): any[] & { params: { name: string; value: number }[] } {
  const params: { name: string; value: number }[] = [];
  const out: any[] & { params?: typeof params } = [{ id: ORIGIN, type: "point", x: 0, y: 0, fixed: true }];
  out.params = params;
  const ids = Object.keys(data.entities).sort();
  const have = new Set<string>([ORIGIN]);
  for (const id of ids) {
    const e = data.entities[id];
    // (an entity that follows the model and has not been drawn yet, sketch/follow.ts `pending`, is not there
    // for the solver: what refers to it waits for the rebuild that draws it)
    if (e.type === "point" && Number.isFinite(e.x) && Number.isFinite(e.y) && e.pending !== true) { out.push({ id, type: "point", x: e.x, y: e.y, fixed: false }); have.add(id); }
  }
  const rules: any[] = [];
  for (const id of ids) {
    const e = data.entities[id];
    if (e.type === "line" && have.has(e.a) && have.has(e.b) && e.a !== e.b) { out.push({ id, type: "line", p1_id: e.a, p2_id: e.b }); have.add(id); }
    else if (e.type === "circle" && have.has(e.center) && e.r > 0) { out.push({ id, type: "circle", c_id: e.center, radius: e.r }); have.add(id); }
    else if (e.type === "arc" && have.has(e.center) && have.has(e.start) && have.has(e.end)) {
      const r = resolve(data, { entity: id }) as Extract<Resolved, { kind: "arc" }> | null;
      if (!r || !(r.r > 0)) continue;
      const { a0, a1 } = arcSweep(r.c, r.s, r.en);
      out.push({ id, type: "arc", c_id: e.center, start_id: e.start, end_id: e.end, start_angle: a0, end_angle: a1, radius: r.r });
      rules.push({ id: id + "#rules", type: "arc_rules", a_id: id });
      have.add(id);
    } else if ((e.type === "ellipse" || e.type === "ellipticalArc") && have.has(e.center) && have.has(e.major) && Number(e.minor) > 0 && (e.type === "ellipse" || (have.has(e.start) && have.has(e.end)))) {
      // PlaneGCS holds an ellipse by its centre, a focus and the minor radius; the focus is the solver's own point,
      // and the stored major-axis point is tied to the end of the major axis
      const c = pointAt(data, e.center)!, m = pointAt(data, e.major)!, b = Number(e.minor), a = dist(c, m);
      if (!(a > 0)) continue;
      const u: [number, number] = [(m[0] - c[0]) / a, (m[1] - c[1]) / a], f = Math.sqrt(Math.max(0, a * a - b * b));
      out.push({ id: id + "$f", type: "point", x: c[0] + u[0] * f, y: c[1] + u[1] * f, fixed: false });
      if (e.type === "ellipse") out.push({ id, type: "ellipse", c_id: e.center, focus1_id: id + "$f", radmin: b });
      else {
        const s = pointAt(data, e.start)!, en = pointAt(data, e.end)!, bb = Math.min(b, a);
        const e0 = eccentric(c, u, a, bb, s); let e1 = eccentric(c, u, a, bb, en); if (e1 <= e0) e1 += Math.PI * 2;
        out.push({ id, type: "arc_of_ellipse", c_id: e.center, focus1_id: id + "$f", start_id: e.start, end_id: e.end, start_angle: e0, end_angle: e1, radmin: b });
        rules.push({ id: id + "#rules", type: "arc_of_ellipse_rules", a_id: id });
      }
      // the major-axis point is the positive end of the major diameter; the negative end is the solver's own.
      // (A lone point-to-ellipse alignment is no use here: this build of the glue drops its alignment type.)
      out.push({ id: id + "$n", type: "point", x: 2 * c[0] - m[0], y: 2 * c[1] - m[1], fixed: false });
      rules.push({ id: id + "#major", type: "internal_alignment_ellipse_major_diameter", e_id: id, p1_id: e.major, p2_id: id + "$n" });
      have.add(id);
    } else if (e.type === "bspline" && pointsOf(e).length >= 2 && pointsOf(e).every((p) => have.has(p))) {
      // a control-point spline or Bézier curve is PlaneGCS's own B-spline on its control points (so a point can
      // lie on it); the curve is the same clamped NURBS sketch/curves.ts builds
      const r = resolveEntity(data, id);
      if (r && r.kind === "curve" && r.pieces.length === 1) {
        const n = r.pieces[0].nurbs, km = knotsAndMults(n);
        out.push({ id, type: "bspline", pole_ids: pointsOf(e), weights: n.weights || n.poles.map(() => 1), knots: km.knots, mult: km.mults, degree: n.degree, periodic: false });
      }
      have.add(id);
    } else if (e.type !== "point" && e.type !== "line" && e.type !== "circle" && e.type !== "arc" && pointsOf(e).every((p) => have.has(p))) {
      // splines through points, conics, text, images: their points are the solver's unknowns; the curve itself is not a primitive
      have.add(id);
    }
  }
  out.push(...rules);
  const all: [string, SketchConstraint][] = Object.keys(data.constraints || {}).sort().map((id) => [id, data.constraints[id]]);
  for (const [id, c] of Object.entries(opts.extra || {})) all.push([id, c]);
  all.push(...held(data));
  for (const [id, c] of all) {
    if (!c || c.driving === false) continue;
    const made = translate(data, id, c, have);
    if (!made) { skipped.push(id); continue; }
    let i = 0;
    for (const m of made) {
      if (m.type === "$point") out.push({ id: m.pid, type: "point", x: m.x, y: m.y, fixed: false });   // a point of the solver's own
      else if (m.type === "$param") params.push({ name: m.name, value: m.value });                      // an unknown of the solver's own
      else { out.push({ ...m, id: i ? `${id}#${i + 1}` : id }); i++; }
    }
  }
  let n = 0;
  for (const d of opts.drag || []) {
    if ("point" in d) {
      if (!have.has(d.point) || d.point === ORIGIN) continue;
      out.push({ id: `$drag#${n++}`, type: "coordinate_x", p_id: d.point, x: d.to[0], temporary: true });
      out.push({ id: `$drag#${n++}`, type: "coordinate_y", p_id: d.point, y: d.to[1], temporary: true });
    } else if (have.has(d.curve) && d.radius > 0) {
      const e = data.entities[d.curve];
      if (e.type === "circle") out.push({ id: `$drag#${n++}`, type: "circle_radius", c_id: d.curve, radius: d.radius, temporary: true });
      if (e.type === "arc") out.push({ id: `$drag#${n++}`, type: "arc_radius", a_id: d.curve, radius: d.radius, temporary: true });
    }
  }
  return out as any[] & { params: typeof params };
}

type Line = Extract<Resolved, { kind: "line" }>;
type Circ = Extract<Resolved, { kind: "circle" | "arc" }>;
const isCirc = (r: Resolved): r is Circ => r.kind === "circle" || r.kind === "arc";

/** The solver constraints for one sketch constraint, or null when it cannot be expressed. */
function translate(data: SketchData, id: string, c: SketchConstraint, have: Set<string>): any[] | null {
  if (c.type === "pattern") return pattern(data, id, c, have);
  const refs = (c.refs || []).map((ref) => resolve(data, ref));
  if (!refs.length || refs.some((r) => !r || !have.has(r.id))) return null;
  const r = refs as Resolved[];
  const [a, b, d] = r;
  const points = r.filter((x) => x.kind === "point") as Extract<Resolved, { kind: "point" }>[];
  const lines = r.filter((x) => x.kind === "line") as Line[];
  const circs = r.filter(isCirc);
  const value = typeof c.value === "number" && Number.isFinite(c.value) ? c.value : null;

  switch (c.type) {
    case "coincident": {
      if (r.length !== 2) return null;
      if (points.length === 2) return points[0].id === points[1].id ? [] : [{ type: "p2p_coincident", p1_id: points[0].id, p2_id: points[1].id }];
      if (points.length !== 1) return null;
      const p = points[0], on = a === p ? b : a;
      if (curveUses(on, p.id)) return [];
      if (on.kind === "line") return [{ type: "point_on_line_pl", p_id: p.id, l_id: on.id }];
      if (on.kind === "circle") return [{ type: "point_on_circle", p_id: p.id, c_id: on.id }];
      if (on.kind === "arc") return [{ type: "point_on_arc", p_id: p.id, a_id: on.id }];
      if (on.kind === "curve" && isEllipse(on)) return [{ type: "point_on_ellipse", p_id: p.id, e_id: on.id }];
      const bs = on as Resolved;
      if (bs.kind === "curve" && bs.e.type === "bspline" && bs.pieces.length === 1) {
        // where along the curve the point is: an unknown of its own, so the point can slide
        const t = nearestOnPiece(bs.pieces[0], p.p).t;
        return [{ type: "$param", name: id + "$t", value: t }, { type: "point_on_bspline", p_id: p.id, b_id: bs.id, pointparam: id + "$t" }];
      }
      return null;
    }
    case "normal": return r.length === 2 ? normal(a, b) : null;
    case "curvature": return r.length === 2 ? curvature(data, id, a, b) : null;
    case "horizontal": case "vertical": {
      const t = c.type;
      if (r.length === 1 && a.kind === "line") return [{ type: `${t}_l`, l_id: a.id }];
      if (r.length === 2 && points.length === 2 && points[0].id !== points[1].id) return [{ type: `${t}_pp`, p1_id: points[0].id, p2_id: points[1].id }];
      return null;
    }
    case "parallel": return lines.length === 2 && r.length === 2 ? [{ type: "parallel", l1_id: a.id, l2_id: b.id }] : null;
    case "perpendicular": return lines.length === 2 && r.length === 2 ? [{ type: "perpendicular_ll", l1_id: a.id, l2_id: b.id }] : null;
    case "collinear":
      if (lines.length !== 2 || r.length !== 2) return null;
      return [{ type: "point_on_line_pl", p_id: lines[1].e.a, l_id: lines[0].id }, { type: "point_on_line_pl", p_id: lines[1].e.b, l_id: lines[0].id }];
    case "equal": {
      if (r.length !== 2) return null;
      if (lines.length === 2) return [{ type: "equal_length", l1_id: a.id, l2_id: b.id }];
      if (circs.length !== 2) return null;
      if (a.kind === "circle" && b.kind === "circle") return [{ type: "equal_radius_cc", c1_id: a.id, c2_id: b.id }];
      if (a.kind === "arc" && b.kind === "arc") return [{ type: "equal_radius_aa", a1_id: a.id, a2_id: b.id }];
      const circle = a.kind === "circle" ? a : b, arc = a.kind === "arc" ? a : b;
      return [{ type: "equal_radius_ca", c1_id: circle.id, a2_id: arc.id }];
    }
    case "midpoint": {
      if (r.length !== 2 || points.length !== 1 || lines.length !== 1) return null;
      return [{ type: "point_on_line_pl", p_id: points[0].id, l_id: lines[0].id }, { type: "point_on_perp_bisector_pl", p_id: points[0].id, l_id: lines[0].id }];
    }
    case "concentric": {
      if (r.length !== 2 || circs.length !== 2) return null;
      const c1 = circs[0].e.center, c2 = circs[1].e.center;
      return c1 === c2 ? [] : [{ type: "p2p_coincident", p1_id: c1, p2_id: c2 }];
    }
    case "symmetric": {
      if (r.length !== 3 || !d) return null;
      if (points.length === 2 && lines.length === 1) return [{ type: "p2p_symmetric_ppl", p1_id: points[0].id, p2_id: points[1].id, l_id: lines[0].id }];
      if (points.length === 3) return [{ type: "p2p_symmetric_ppp", p1_id: a.id, p2_id: b.id, p_id: d.id }];
      return null;
    }
    case "tangent": return r.length === 2 ? tangent(a, b) : null;
    case "quadrant": {
      // a point on a circle, level with its centre or straight above or below it: whichever it is nearer now
      if (r.length !== 2 || points.length !== 1 || circs.length !== 1 || points[0].id === circs[0].e.center) return null;
      const p = points[0], k = circs[0], level = Math.abs(p.p[1] - k.c[1]) <= Math.abs(p.p[0] - k.c[0]);
      const out: any[] = [{ type: level ? "horizontal_pp" : "vertical_pp", p1_id: k.e.center, p2_id: p.id }];
      if (!curveUses(k, p.id)) out.unshift(k.kind === "circle" ? { type: "point_on_circle", p_id: p.id, c_id: k.id } : { type: "point_on_arc", p_id: p.id, a_id: k.id });
      return out;
    }
    case "arclength": return value !== null && value > 0 && r.length === 1 && a.kind === "arc" ? [{ type: "arc_length", a_id: a.id, dist: value }] : null;
    case "pierce": {
      // a point held where a curve of the model crosses the sketch plane (`x`, `y`: worked out by the
      // sketch-pierce service when the constraint was made; `from` names the curve)
      const x = Number(c.x), y = Number(c.y);
      if (r.length !== 1 || a.kind !== "point" || a.id === ORIGIN || !Number.isFinite(x) || !Number.isFinite(y)) return null;
      return [{ type: "coordinate_x", p_id: a.id, x }, { type: "coordinate_y", p_id: a.id, y }];
    }
    case "fix": {
      const out: any[] = [];
      for (const x of r) {
        const pts = x.kind === "point" ? [x.id] : x.kind === "line" ? [x.e.a, x.e.b] : x.kind === "circle" ? [x.e.center] : x.kind === "curve" ? pointsOf(x.e) : [x.e.center, x.e.start, x.e.end];
        for (const pid of pts) {
          if (pid === ORIGIN) continue;
          const p = (data.entities[pid] as { x: number; y: number });
          out.push({ type: "coordinate_x", p_id: pid, x: p.x }, { type: "coordinate_y", p_id: pid, y: p.y });
        }
        if (x.kind === "circle") out.push({ type: "circle_radius", c_id: x.id, radius: x.r });
        if (x.kind === "curve" && (x.e.type === "ellipse" || x.e.type === "ellipticalArc") && have.has(x.id)) out.push({ type: "equal", param1: { o_id: x.id, prop: "radmin" }, param2: Number(x.e.minor) });
      }
      return out;
    }
    case "distance": {
      if (value === null || value < 0) return null;
      if (r.length === 2 && circs.length) return rim(id, a, b, c.mode === "max", value);
      const axis = c.axis === "x" || c.axis === "y" ? c.axis : null;
      let p1: { id: string; p: Vec2 } | null = null, p2: { id: string; p: Vec2 } | null = null;
      if (r.length === 1 && a.kind === "line") { p1 = { id: a.e.a, p: a.a }; p2 = { id: a.e.b, p: a.b }; }
      else if (r.length === 2 && points.length === 2) { p1 = points[0]; p2 = points[1]; }
      if (p1 && p2) {
        if (p1.id === p2.id) return null;
        if (!axis) return [{ type: "p2p_distance", p1_id: p1.id, p2_id: p2.id, distance: value }];
        // a horizontal or vertical distance keeps the side the second point is on now
        const i = axis === "x" ? 0 : 1, sign = p2.p[i] - p1.p[i] < 0 ? -1 : 1;
        return [{ type: "difference", param1: { o_id: p1.id, prop: axis }, param2: { o_id: p2.id, prop: axis }, difference: sign * value }];
      }
      if (r.length === 2 && points.length === 1 && lines.length === 1) return curveUses(lines[0], points[0].id) ? null : [{ type: "p2l_distance", p_id: points[0].id, l_id: lines[0].id, distance: value }];
      if (r.length === 2 && lines.length === 2) return [{ type: "p2l_distance", p_id: lines[1].e.a, l_id: lines[0].id, distance: value }];
      return null;
    }
    case "radius": case "diameter": {
      if (value === null || !(value > 0) || r.length !== 1 || !isCirc(a)) return null;
      if (a.kind === "circle") return [c.type === "radius" ? { type: "circle_radius", c_id: a.id, radius: value } : { type: "circle_diameter", c_id: a.id, diameter: value }];
      return [c.type === "radius" ? { type: "arc_radius", a_id: a.id, radius: value } : { type: "arc_diameter", a_id: a.id, diameter: value }];
    }
    case "angle": {
      if (value === null || r.length !== 2 || lines.length !== 2) return null;
      const f = angleFrame(lines[0], lines[1]);
      return [{ type: "l2l_angle_pppp", l1p1_id: f.p[0], l1p2_id: f.p[1], l2p1_id: f.p[2], l2p2_id: f.p[3], angle: (f.angle < 0 ? -1 : 1) * value * DEG }];
    }
  }
  return null;
}

/**
 * A distance to the edge of a circle or arc: the nearest gap to another circle, a line or a point, or the
 * farthest reach.  The distance D between the centres (or from the centre to the line or point) is an unknown
 * of the solver's own; the value is D less, or plus, the radii (refs.ts `rimDistance` says which).
 */
function rim(id: string, a: Resolved, b: Resolved, max: boolean, value: number): any[] | null {
  const now = rimDistance(a, b, max); if (!now) return null;
  const c = (isCirc(a) ? a : b) as Circ, o = c === a ? b : a;
  const rad = (k: Circ) => ({ o_id: k.id, prop: "radius" });
  // two circles on one centre point: the radii differ by the value
  if (isCirc(o) && now.same) {
    if (max) return null;
    const [small, big] = c.r <= o.r ? [c, o] : [o, c];
    return [{ type: "difference", param1: rad(small), param2: rad(big), difference: value }];
  }
  const D = id + "$D", E = id + "$E";
  const centre = isCirc(o) ? dist(c.c, o.c) : o.kind === "point" ? dist(c.c, o.p) : o.kind === "line" ? pointLineDistance(c.c, o.a, o.b) : -1;
  if (centre < 0 || (o.kind === "point" && o.id === c.e.center)) return null;
  const out: any[] = [{ type: "$param", name: D, value: centre }];
  if (isCirc(o)) out.push({ type: "p2p_distance", p1_id: c.e.center, p2_id: o.e.center, distance: D });
  else if (o.kind === "point") out.push({ type: "p2p_distance", p1_id: c.e.center, p2_id: o.id, distance: D });
  else out.push({ type: "p2l_distance", p_id: c.e.center, l_id: o.id, distance: D });
  // `difference` is param2 − param1 = difference
  if (!isCirc(o)) {
    if (max) out.push({ type: "difference", param1: D, param2: value, difference: rad(c) });           // value − D = r
    else if (now.nested) out.push({ type: "difference", param1: D, param2: rad(c), difference: value }); // r − D = value
    else out.push({ type: "difference", param1: rad(c), param2: D, difference: value });                 // D − r = value
    return out;
  }
  if (max) {            // D + r1 + r2 = value
    out.push({ type: "$param", name: E, value: centre + c.r }, { type: "difference", param1: D, param2: E, difference: rad(c) }, { type: "difference", param1: E, param2: value, difference: rad(o) });
  } else if (!now.nested) {   // D − r1 − r2 = value
    out.push({ type: "$param", name: E, value: centre - c.r }, { type: "difference", param1: rad(c), param2: D, difference: E }, { type: "difference", param1: rad(o), param2: E, difference: value });
  } else {              // big − small − D = value
    const [small, big] = c.r <= o.r ? [c, o] : [o, c];
    out.push({ type: "$param", name: E, value: big.r - small.r }, { type: "difference", param1: rad(small), param2: rad(big), difference: E }, { type: "difference", param1: D, param2: E, difference: value });
  }
  return out;
}

/**
 * A pattern (sketch/pattern.ts): every copy of a point is its original moved by the step (linear), or turned
 * about the centre by the step angle at the original's distance from it (circular); a copied circle keeps its
 * original's radius.  A copy that has been deleted is left out.
 */
function pattern(data: SketchData, id: string, c: SketchConstraint, have: Set<string>): any[] | null {
  if (!isPattern(c)) return null;
  const out: any[] = [];
  const linear = c.kind === "linear", about = String(c.about || ORIGIN), o = linear ? null : pointAt(data, about);
  if (!linear && (!o || !have.has(about))) return null;
  let n = 0;
  for (const src of Object.keys(c.map).sort()) {
    const p = pointAt(data, src); if (!p || !have.has(src)) continue;
    const copies = c.map[src].map((q, i) => ({ q, i: i + 1 })).filter((x) => x.q !== src && have.has(x.q) && pointAt(data, x.q));
    if (!copies.length) continue;
    if (linear) {
      for (const { q, i } of copies) out.push({ type: "difference", param1: { o_id: src, prop: "x" }, param2: { o_id: q, prop: "x" }, difference: Number(c.dx || 0) * i }, { type: "difference", param1: { o_id: src, prop: "y" }, param2: { o_id: q, prop: "y" }, difference: Number(c.dy || 0) * i });
      continue;
    }
    if (src === about) continue;
    const R = `${id}$r${n++}`, d = dist(o!, p);
    if (d < 1e-9) { for (const { q } of copies) out.push({ type: "p2p_coincident", p1_id: src, p2_id: q }); continue; }
    out.push({ type: "$param", name: R, value: d }, { type: "p2p_distance", p1_id: about, p2_id: src, distance: R });
    for (const { q, i } of copies) {
      let t = (Number(c.angle || 0) * DEG * i) % (2 * Math.PI); if (t > Math.PI) t -= 2 * Math.PI; if (t < -Math.PI) t += 2 * Math.PI;
      // half a turn is a straight line through the centre, where an angle between lines cannot tell the two sides
      // apart: there the copy is the original mirrored in the centre (which says its distance too)
      if (Math.abs(Math.abs(t) - Math.PI) < 1e-9) out.push({ type: "p2p_symmetric_ppp", p1_id: src, p2_id: q, p_id: about });
      else if (Math.abs(t) < 1e-9) out.push({ type: "p2p_coincident", p1_id: src, p2_id: q });
      else out.push({ type: "p2p_distance", p1_id: about, p2_id: q, distance: R }, { type: "l2l_angle_pppp", l1p1_id: about, l1p2_id: src, l2p1_id: about, l2p2_id: q, angle: t });
    }
  }
  for (const src of Object.keys(c.curves || {}).sort()) {
    const e = data.entities[src]; if (!e || !have.has(src)) continue;
    for (const q of c.curves[src]) {
      const k = data.entities[q]; if (!k || !have.has(q) || q === src) continue;
      if (e.type === "circle" && k.type === "circle") out.push({ type: "equal_radius_cc", c1_id: src, c2_id: q });
      else if ((e.type === "ellipse" || e.type === "ellipticalArc") && (k.type === "ellipse" || k.type === "ellipticalArc")) out.push({ type: "equal", param1: { o_id: src, prop: "radmin" }, param2: { o_id: q, prop: "radmin" } });
    }
  }
  return out;
}

function curveUses(curve: Resolved, pointId: string): boolean {
  if (curve.kind === "line") return curve.e.a === pointId || curve.e.b === pointId;
  if (curve.kind === "arc") return curve.e.start === pointId || curve.e.end === pointId;
  if (curve.kind === "curve") { const en = endsOf(curve.e); return !!en && en.includes(pointId); }
  return false;
}

type Free = Extract<Resolved, { kind: "curve" }>;
/** An ellipse or a partial ellipse: a curve the solver holds as a primitive. */
const isEllipse = (x: Resolved): x is Free => x.kind === "curve" && (x.e.type === "ellipse" || x.e.type === "ellipticalArc");

/** The end points of an open curve (a line, an arc, an open free-form curve). */
function ends(x: Resolved): { id: string; p: Vec2 }[] {
  if (x.kind === "line") return [{ id: x.e.a, p: x.a }, { id: x.e.b, p: x.b }];
  if (x.kind === "arc") return [{ id: x.e.start, p: x.s }, { id: x.e.end, p: x.en }];
  if (x.kind === "curve") {
    const en = endsOf(x.e), pc = x.pieces[0];
    if (!en || x.pieces.length !== 1) return [];
    return [{ id: en[0], p: pieceAt(pc, pc.t0) }, { id: en[1], p: pieceAt(pc, pc.t1) }];
  }
  return [];
}
/** The direction a curve runs at a point of it: a line from a to b, a circle or arc counter-clockwise. */
function tangentAt(x: Resolved, p: Vec2): Vec2 {
  if (x.kind === "line") return [x.b[0] - x.a[0], x.b[1] - x.a[1]];
  if (isCirc(x)) return [-(p[1] - x.c[1]), p[0] - x.c[0]];
  if (x.kind === "curve") { const pc = x.pieces[0], n = nearestOnPiece(pc, p); return pieceTangent(pc, n.t); }
  return [1, 0];
}

/** Two curves' shared end: the point where one ends on the other. */
function sharedEnd(a: Resolved, b: Resolved): { id: string; p: Vec2 } | null {
  for (const ea of ends(a)) for (const eb of ends(b)) if (ea.id === eb.id || dist(ea.p, eb.p) <= 1e-7) return ea;
  return null;
}

/**
 * Tangency where a spline, Bézier curve or conic ends: the curve's second control point (or its handle) lies
 * on the line, square to the radius of the arc, or in line with the other curve's.
 */
function freeTangent(f: Free, other: Resolved): any[] | null {
  const at = sharedEnd(f, other); if (!at) return null;
  const h = directionPoint(f.e, at.id); if (!h) return null;
  if (other.kind === "line") return [{ type: "point_on_line_pl", p_id: h, l_id: other.id }];
  if (isCirc(other)) return [{ type: "perpendicular_pppp", l1p1_id: other.e.center, l1p2_id: at.id, l2p1_id: at.id, l2p2_id: h }];
  if (other.kind === "curve" && !isEllipse(other)) { const h2 = directionPoint((other as Free).e, at.id); return h2 ? [{ type: "point_on_line_ppp", p_id: h2, lp1_id: at.id, lp2_id: h }] : null; }
  return null;
}

/** A line square to a curve: through a circle's centre, or square to the curve where it ends on it. */
function normal(a: Resolved, b: Resolved): any[] | null {
  const line = a.kind === "line" ? a : b.kind === "line" ? b : null;
  const other = line === a ? b : a;
  if (!line || other.kind === "point") return null;
  if (other.kind === "line") return [{ type: "perpendicular_ll", l1_id: line.id, l2_id: other.id }];
  if (isCirc(other)) return [{ type: "point_on_line_pl", p_id: other.e.center, l_id: line.id }];
  if (isEllipse(other)) {
    const pc = other.pieces[0], ea = nearestOnPiece(pc, line.a).d, eb = nearestOnPiece(pc, line.b).d;
    const pid = ea <= eb ? line.e.a : line.e.b;
    const out: any[] = [{ type: "angle_via_point", crv1_id: line.id, crv2_id: other.id, p_id: pid, angle: Math.PI / 2 }];
    if (!curveUses(other, pid)) out.unshift({ type: "point_on_ellipse", p_id: pid, e_id: other.id });
    return out;
  }
  const f = other as Free, at = sharedEnd(line, f), h = at && directionPoint(f.e, at.id);
  return at && h ? [{ type: "perpendicular_pppp", l1p1_id: line.e.a, l1p2_id: line.e.b, l2p1_id: at.id, l2p2_id: h }] : null;
}

/**
 * Curvature continuity (G2) where a control-point spline, Bézier curve or conic ends on a line (its second and
 * third control points lie on the line), or where two Bézier curves of one degree meet (C2: the ends' first
 * and second derivatives agree, held through two points of the solver's own).
 */
function curvature(data: SketchData, cid: string, a: Resolved, b: Resolved): any[] | null {
  const free = a.kind === "curve" ? a : b.kind === "curve" ? b : null;
  if (!free) return null;
  const other = free === a ? b : a;
  const at = sharedEnd(free, other); if (!at) return null;
  const h1 = directionPoint(free.e, at.id), h2 = curvaturePoint(free.e, at.id);
  if (other.kind === "line") {
    if (!h1) return null;
    const out: any[] = [{ type: "point_on_line_pl", p_id: h1, l_id: other.id }];
    if (h2) out.push({ type: "point_on_line_pl", p_id: h2, l_id: other.id });
    else if (free.e.type !== "conic") return null;
    return out;
  }
  if (other.kind === "curve" && other.e.type === "bspline" && free.e.type === "bspline") {
    const k1 = directionPoint(other.e, at.id), k2 = curvaturePoint(other.e, at.id);
    const n1 = ((free.e.poles || []) as string[]).length, n2 = ((other.e.poles || []) as string[]).length;
    if (!h1 || !h2 || !k1 || !k2 || n1 !== n2 || free.e.degree !== other.e.degree || free.e.degree !== n1 - 1) return null;
    const P = pointAt(data, at.id)!, A1 = pointAt(data, h1)!, B2 = pointAt(data, k2)!;
    return [
      { type: "$point", pid: cid + "$x", x: 2 * A1[0] - P[0], y: 2 * A1[1] - P[1] },
      { type: "$point", pid: cid + "$v", x: 2 * P[0] - B2[0], y: 2 * P[1] - B2[1] },
      { type: "p2p_symmetric_ppp", p1_id: h1, p2_id: k1, p_id: at.id },
      { type: "p2p_symmetric_ppp", p1_id: at.id, p2_id: cid + "$x", p_id: h1 },
      { type: "p2p_symmetric_ppp", p1_id: k2, p2_id: cid + "$v", p_id: at.id },
      { type: "p2p_symmetric_ppp", p1_id: h2, p2_id: cid + "$v", p_id: cid + "$x" },
    ];
  }
  return null;
}

function tangent(a: Resolved, b: Resolved): any[] | null {
  if (a.kind === "point" || b.kind === "point") return null;
  if (a.kind === "curve" && !isEllipse(a)) return freeTangent(a, b);
  if (b.kind === "curve" && !isEllipse(b)) return freeTangent(b, a);
  if (isEllipse(a) || isEllipse(b)) {
    const at = sharedEnd(a, b);
    if (at) {
      const ta = tangentAt(a, at.p), tb = tangentAt(b, at.p);
      return [{ type: "angle_via_point", crv1_id: a.id, crv2_id: b.id, p_id: at.id, angle: ta[0] * tb[0] + ta[1] * tb[1] >= 0 ? 0 : Math.PI }];
    }
    const e = isEllipse(a) ? a : b, o = e === a ? b : a;
    if (o.kind === "line") return [{ type: "tangent_le", l_id: o.id, e_id: e.id }];
    return null;
  }
  if (a.kind === "line" && b.kind === "line") return null;
  // Two curves that end on the same point are tangent *there*: the angle between them at that point is 0 or π,
  // whichever they are nearer now.  (Tangency of the whole curves has a second answer on the far side of the
  // circle, and the solver would be free to jump to it.)
  for (const ea of ends(a)) for (const eb of ends(b)) {
    if (ea.id !== eb.id && dist(ea.p, eb.p) > 1e-7) continue;
    const ta = tangentAt(a, ea.p), tb = tangentAt(b, ea.p);
    const along = ta[0] * tb[0] + ta[1] * tb[1] >= 0;
    return [{ type: "angle_via_point", crv1_id: a.id, crv2_id: b.id, p_id: ea.id, angle: along ? 0 : Math.PI }];
  }
  const line = a.kind === "line" ? a : b.kind === "line" ? b : null;
  if (line) {
    const other = line === a ? b : a;
    return [other.kind === "circle" ? { type: "tangent_lc", l_id: line.id, c_id: other.id } : { type: "tangent_la", l_id: line.id, a_id: other.id }];
  }
  if (a.kind === "circle" && b.kind === "circle") return [{ type: "tangent_cc", c1_id: a.id, c2_id: b.id }];
  if (a.kind === "arc" && b.kind === "arc") return [{ type: "tangent_aa", a1_id: a.id, a2_id: b.id }];
  const circle = a.kind === "circle" ? a : b, arc = a.kind === "arc" ? a : b;
  return [{ type: "tangent_ca", c_id: circle.id, a_id: arc.id }];
}
