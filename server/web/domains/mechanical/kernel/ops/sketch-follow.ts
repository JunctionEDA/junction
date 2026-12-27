// sketch-follow.ts — the kernel side of sketch entities that follow the model (sketch/follow.ts): what each
// source (an edge, a vertex, a face, by geometry name) is on the sketch plane in the model as it stands, and
// the Sketch feature's step that puts a sketch's following entities there and has the rest solved round them.
import type { Frame, Vec2 } from "../../core/geometry";
import { toPlane } from "../../core/geometry";
import { applyFollow, needsFollow, pierceKey, sourcesOf, type SourceAnswer } from "../../sketch/follow";
import type { SketchData } from "../../sketch/format";
import { solverWhenNeeded } from "../../sketch/solver/solve";
import { edgeOnPlane, piercePoints, planeCut, silhouetteOnPlane } from "../../services/_sketch-edges";
import type { Kernel } from "../occ";
import { resolveRef } from "../regen";
import type { EvalContext, ModelState } from "../types";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** What every source a sketch follows is now, on the sketch plane. */
export function answerSources(oc: any, k: Kernel, state: ModelState, frame: Frame, data: SketchData): Map<string, SourceAnswer> {
  const out = new Map<string, SourceAnswer>();
  const flat = (p: [number, number, number]): Vec2 => { const q = toPlane(frame, p); return [Math.round(q[0] * 1e9) / 1e9, Math.round(q[1] * 1e9) / 1e9]; };
  const gone = (what: string) => `the ${what} it was taken from no longer exists (a feature before this sketch changed or was removed). Edit the sketch: delete it, or project it again.`;
  for (const s of sourcesOf(data)) {
    const pierce = s.key === pierceKey(s.from);
    try {
      // a face reference with no name is the whole body (Intersection of a part)
      if (s.from.kind === "face" && !s.from.name) {
        const body = state.bodies.find((b) => b.id === s.from.body);
        if (!body) { out.set(s.key, { lost: gone("part") }); continue; }
        const r = planeCut(oc, k, body.shape, frame, s.from);
        out.set(s.key, r.curves.length ? { curves: r.curves } : { lost: r.why || "The sketch plane does not cut that." });
        continue;
      }
      let found;
      try { found = resolveRef(state, s.from); } catch (e) { out.set(s.key, { lost: gone(s.from.kind) }); continue; }
      if (pierce) {
        const points = found.kind === "edge" ? piercePoints(oc, k, found.shape, frame) : [];
        out.set(s.key, points.length ? { points } : { lost: "that edge no longer passes through the sketch plane." });
      } else if (found.kind === "vertex") out.set(s.key, { curves: [{ type: "point", p: flat(k.vertexPoint(found.shape as any)), from: s.from }] });
      else if (found.kind === "edge") { const r = edgeOnPlane(oc, k, found.shape, frame, s.from); out.set(s.key, r.curves.length ? { curves: r.curves } : { lost: r.why || "it has no shape on the sketch plane." }); }
      else {
        const r = s.via === "silhouette" ? silhouetteOnPlane(oc, k, found.shape, frame, s.from) : planeCut(oc, k, found.shape, frame, s.from);
        out.set(s.key, r.curves.length ? { curves: r.curves } : { lost: r.why || "The sketch plane does not cut that." });
      }
    } catch (e) { out.set(s.key, { lost: k.describe(e) }); }
  }
  return out;
}

/** A sketch brought up to the model it follows; `lost`: what could not be followed; `unsolved`: the rest of the sketch could not be solved round what moved. */
export async function followSketch(oc: any, k: Kernel, state: ModelState, frame: Frame, data: SketchData): Promise<{ data: SketchData; changed: boolean; lost: string[]; unsolved: boolean }> {
  if (!needsFollow(data)) return { data, changed: false, lost: [], unsolved: false };
  const r = k.withScope(() => applyFollow(data, answerSources(oc, k, state, frame, data)));
  if (!r.changed) return { ...r, unsolved: false };
  // what is tied to the entities that moved moves with them: that is a solve, when there is anything to solve
  const tied = Object.values(r.data.constraints || {}).some((c) => c && c.driving !== false);
  if (!tied) return { ...r, unsolved: false };
  const solver = await solverWhenNeeded();
  if (!solver) return { ...r, unsolved: false };
  // The model may have moved a long way since the sketch was last solved, and a dimension has an answer on
  // either side of what it measures from: so what moved is walked from where it was to where it is, the sketch
  // solved at each step from the one before, and everything stays on the side it was on.
  const steps = walk(data, r.data, 8);
  let at = data, ok = steps.length > 0;
  for (let i = 0; ok && i < steps.length; i++) {
    const solved = solver.solve(steps[i](at), i < steps.length - 1 ? { diagnose: false } : {});
    if (solved.ok) at = solved.data; else ok = false;
  }
  if (ok) return { data: at, changed: true, lost: r.lost, unsolved: false };
  const solved = solver.solve(r.data);
  return solved.ok ? { data: solved.data, changed: true, lost: r.lost, unsolved: false } : { ...r, unsolved: true };
}

/**
 * The way from sketch `a` to `b` (the same sketch with its following entities moved) in `n` steps: each step
 * takes the sketch as solved so far and puts what moved a step further.  None when something changed kind or
 * came or went: then there is no in-between.
 */
function walk(a: SketchData, b: SketchData, n: number): ((at: SketchData) => SketchData)[] {
  const ents: string[] = [], cons: string[] = [];
  for (const id of new Set([...Object.keys(a.entities), ...Object.keys(b.entities)])) {
    const p = a.entities[id], q = b.entities[id];
    if (p === q) continue;
    if (!p || !q || p.type !== q.type) return [];
    ents.push(id);
  }
  for (const id of Object.keys(b.constraints || {})) if (a.constraints[id] !== b.constraints[id]) { if (!a.constraints[id]) return []; cons.push(id); }
  const mix = (x: unknown, y: unknown, t: number): number => { const u = Number(x), v = Number(y); return Number.isFinite(u) && Number.isFinite(v) ? u + (v - u) * t : v; };
  return Array.from({ length: n }, (_, i) => (at: SketchData): SketchData => {
    const t = (i + 1) / n;
    if (t >= 1) { const entities = { ...at.entities }, constraints = { ...at.constraints }; for (const id of ents) entities[id] = b.entities[id]; for (const id of cons) constraints[id] = b.constraints[id]; return { ...at, entities, constraints }; }
    const entities = { ...at.entities }, constraints = { ...at.constraints };
    for (const id of ents) {
      const p = a.entities[id] as { [k: string]: unknown }, q = b.entities[id] as { [k: string]: unknown };
      const e = { ...q };
      for (const key of ["x", "y", "r", "minor"]) if (typeof q[key] === "number") e[key] = mix(p[key], q[key], t);
      entities[id] = e as never;
    }
    for (const id of cons) { const p = a.constraints[id], q = b.constraints[id]; constraints[id] = { ...q, x: mix(p.x, q.x, t), y: mix(p.y, q.y, t) }; }
    return { ...at, entities, constraints };
  });
}

/** The Sketch feature's step: the sketch as the model now makes it, with a note on the feature for anything lost. */
export async function followModel(ctx: EvalContext, frame: Frame, data: SketchData): Promise<SketchData> {
  if (!needsFollow(data)) return data;
  const scope = ctx.k.scope;
  let r;
  try { r = await followSketch(ctx.oc, ctx.k, { bodies: ctx.allBodies() as ModelState["bodies"], sketches: {} }, frame, data); } finally { ctx.k.scope = scope; }
  for (const m of r.lost.slice(0, 3)) ctx.warn(m);
  if (r.lost.length > 3) ctx.warn(`${r.lost.length - 3} more projected entities lost their source.`);
  if (r.unsolved) ctx.warn("The model moved under this sketch and its constraints cannot all hold with it: the projected curves follow the model, the rest stays as drawn. Edit the sketch.");
  return r.data;
}
