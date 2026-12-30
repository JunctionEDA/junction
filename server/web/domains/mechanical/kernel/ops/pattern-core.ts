// pattern-core.ts — what Linear pattern, Circular pattern, Curve pattern and Mirror share: copies of bodies, or
// copies of what earlier features did, placed by rigid transforms (or a reflection).
//
// Patterning features does not evaluate those features again per copy.  The model before and after each seed
// feature (ctx.history) says what the feature removed (before − after) and added (after − before) to each body
// it changed; those two shapes are the tools.  Each copy is the tool moved (sharing its geometry: a moved
// shape is a location, not a new surface), and every copy goes into ONE cut and ONE fuse per body.  A seed that
// made a new body has its body copied.  This is exact for features whose effect does not depend on where they
// are (holes, pockets, bosses, ribs cut or added through the same material); a feature whose result depends on
// the geometry under each copy (a fillet along edges that differ) is copied as the seed made it.
//
// Names (CONTRACT.md "Geometry names"): a face of a copy is `<pattern id>:<instance key>:<the seed face's name>`.
// The key names the copy by its place in the pattern, not by its order of evaluation (`i3.2`: third along the
// first direction, second along the second; `m` for a mirror), so a reference to the third hole stays on the
// third hole when the count changes.
import type { Vec3 } from "../../core/geometry";
import { ShapeIndex, type NamedResult } from "../occ";
import type { Body, EvalContext, FaceNamer, GeomRef, NamedShape, Resolved, Shape } from "../types";
import { resolveRef } from "../regen";
import { THREAD_EXTRA, type ThreadAttribute, type ThreadStore } from "../../features/_hole-standards";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** A shape with names on its faces, in the seed's place. */
export interface Tool { shape: Shape; faces: NamedShape[] }
/** What the seeds did to one body (by id): material they removed and material they added. */
export interface Effect { bodyId: string; remove: Tool[]; add: Tool[] }
/** One copy: where it goes, and the key its names carry. */
export interface Instance { key: string; trsf: any }

const tiny = (ctx: EvalContext, s: Shape) => !s || s.IsNull() || ctx.k.volume(s) < 1e-9;

/** Tools from a body shape and its names. */
function toolOf(ctx: EvalContext, r: NamedResult): Tool | null {
  if (tiny(ctx, r.shape)) return null;
  return { shape: r.shape, faces: ctx.k.namedFaces(r.shape, r.names, ctx.feature.id) };
}

/**
 * What the seed features did: per body they changed, the tools that redo it; and the bodies they made anew.
 * Fails with a sentence when a seed is not earlier in the tree or did not build.
 */
export function seedEffects(ctx: EvalContext, featureIds: readonly string[], noun: string): { effects: Effect[]; created: Body[] } {
  const k = ctx.k, id = ctx.feature.id;
  if (!featureIds.length) throw ctx.fail(`Pick the features to ${noun}.`);
  const effects = new Map<string, Effect>();
  const created: Body[] = [];
  for (const fid of featureIds) {
    const h = ctx.history(fid);
    if (!h) throw ctx.fail(`A feature to ${noun} is not above this one in the list. Move it up, or pick another.`);
    if (h.status === "error") throw ctx.fail(`A feature to ${noun} failed, so there is nothing to copy. Fix it first.`);
    if (h.status === "suppressed") continue;
    const after = new Map(h.after.bodies.map((b) => [b.id, b]));
    const vanished = h.before.bodies.filter((b) => !after.has(b.id));
    for (const ab of h.after.bodies) {
      const bb = h.before.bodies.find((b) => b.id === ab.id);
      if (!bb) { created.push(ab); continue; }
      if (bb.rev === ab.rev) continue;
      const e = effects.get(ab.id) || { bodyId: ab.id, remove: [], add: [] };
      const removed = toolOf(ctx, k.boolean("cut", { shape: bb.shape, faces: bb.topo.faces }, { shape: ab.shape, faces: ab.topo.faces }, id, ctx.own));
      let addedR: NamedResult = k.boolean("cut", { shape: ab.shape, faces: ab.topo.faces }, { shape: bb.shape, faces: bb.topo.faces }, id, ctx.own);
      // material of bodies the seed merged into this one is not part of what it added
      for (const v of vanished) {
        if (tiny(ctx, addedR.shape)) break;
        addedR = k.boolean("cut", { shape: addedR.shape, faces: k.namedFaces(addedR.shape, addedR.names, id) }, { shape: v.shape, faces: v.topo.faces }, id, ctx.own);
      }
      const added = toolOf(ctx, addedR);
      if (removed) e.remove.push(removed);
      if (added) e.add.push(added);
      if (removed || added) effects.set(ab.id, e);
    }
  }
  return { effects: Array.from(effects.values()), created };
}

/** A copy of a tool, moved: its faces renamed `<feature>:<key>:<name>`. */
export function placeTool(ctx: EvalContext, tool: Tool, inst: Instance, reflect = false): Tool {
  const oc = ctx.oc as any;
  // a rigid move only sets a location (the copy shares the seed's surfaces); a reflection needs new geometry
  const mk = ctx.tmp(new oc.BRepBuilderAPI_Transform(tool.shape, inst.trsf, reflect, false));
  const shape = ctx.own(mk.Shape());
  const faces = tool.faces.map((f) => ({ name: `${ctx.feature.id}:${inst.key}:${f.name}`, shape: ctx.own(mk.ModifiedShape(f.shape)) }));
  return { shape, faces };
}

/** Names for a shape from a list of named faces of it. */
export function namerOf(ctx: EvalContext, faces: readonly NamedShape[]): FaceNamer {
  const index = new ShapeIndex<string>(ctx.k);
  for (const f of faces) index.add(f.shape, f.name);
  return (face) => index.get(face) ?? null;
}

/**
 * `base` with every tool cut out of it ("cut") or joined to it ("fuse"), in one boolean: the tools are the
 * operation's tool list, so they may overlap one another.  Names are carried as k.boolean carries them.
 */
export function booleanMany(ctx: EvalContext, op: "cut" | "fuse", base: { shape: Shape; faces: readonly NamedShape[] }, tools: readonly Tool[]): NamedResult {
  const oc = ctx.oc as any, k = ctx.k;
  const algo = ctx.own(op === "cut" ? new oc.BRepAlgoAPI_Cut() : new oc.BRepAlgoAPI_Fuse());
  const args = ctx.tmp(new oc.NCollection_List_TopoDS_Shape()), list = ctx.tmp(new oc.NCollection_List_TopoDS_Shape());
  args.Append(base.shape);
  for (const t of tools) list.Append(t.shape);
  algo.SetArguments(args);
  algo.SetTools(list);
  algo.Build(ctx.tmp(new oc.Message_ProgressRange()));
  if (!algo.IsDone() || algo.HasErrors()) throw ctx.fail(op === "cut" ? "The copies could not be cut from the body." : "The copies could not be joined to the body.");
  algo.SimplifyResult(true, true, 1e-4);
  const shape = ctx.own(algo.Shape());
  const inputs: NamedShape[] = [...base.faces];
  for (const t of tools) inputs.push(...t.faces);
  return { shape, names: k.carryNames(shape, algo, inputs, ctx.feature.id) };
}

/** Replace a body with a boolean's result; extra solids it fell into become bodies of their own. */
function settle(ctx: EvalContext, body: Body, r: NamedResult): Body | null {
  const solids = ctx.k.solids(r.shape);
  if (!solids.length) { ctx.removeBody(body); return null; }
  const next = ctx.replaceBody(body, solids[0], r.names);
  solids.slice(1).forEach((s, n) => ctx.addBody(s, r.names, { suffix: `${body.id}.piece${n + 2}`, name: `${body.name} (${n + 2})` }));
  return next;
}

/**
 * Copy what the seeds did to the instances: for each body a seed changed, one cut with every removal copy and
 * one fuse with every addition copy; each body a seed made is copied as a new body.  Returns how many copies
 * changed something.
 */
export function patternFeatures(ctx: EvalContext, featureIds: readonly string[], instances: readonly Instance[], o: { reflect?: boolean; noun: string }): void {
  const { effects, created } = seedEffects(ctx, featureIds, o.noun);
  if (!effects.length && !created.length) throw ctx.fail(`The features to ${o.noun} did not change the model.`);
  if (!instances.length) { ctx.warn("Nothing was copied: every copy is skipped."); return; }
  let missing = 0;
  for (const e of effects) {
    let body = ctx.body(e.bodyId);
    if (!body) { missing++; continue; }
    if (e.remove.length) {
      const tools = instances.flatMap((inst) => e.remove.map((t) => placeTool(ctx, t, inst, o.reflect)));
      body = settle(ctx, body, booleanMany(ctx, "cut", { shape: body.shape, faces: body.topo.faces }, tools)) || undefined;
      if (!body) continue;
    }
    if (e.add.length) {
      const tools = instances.flatMap((inst) => e.add.map((t) => placeTool(ctx, t, inst, o.reflect)));
      settle(ctx, body, booleanMany(ctx, "fuse", { shape: body.shape, faces: body.topo.faces }, tools));
    }
  }
  for (const b of created) copyBody(ctx, b, instances, o.reflect);
  const seeds = new Set(featureIds);
  copyThreads(ctx, instances, !!o.reflect, (t) => seeds.has(t.feature));
  if (missing) ctx.warn(`${missing === 1 ? "A body" : `${missing} bodies`} the features changed no longer exist${missing === 1 ? "s" : ""} here, so ${missing === 1 ? "it was" : "they were"} left out.`);
}

/** New bodies: copies of `body` at each instance. */
export function copyBody(ctx: EvalContext, body: Body, instances: readonly Instance[], reflect = false): Body[] {
  return instances.map((inst) => {
    const t = placeTool(ctx, { shape: body.shape, faces: body.topo.faces }, inst, reflect);
    return ctx.addBody(t.shape, namerOf(ctx, t.faces), { suffix: `${body.id}.${inst.key}`, name: `${body.name} (${inst.key})` });
  });
}

/** Copies of whole bodies; `merge` joins each copy to its original instead of making new bodies. */
export function patternBodies(ctx: EvalContext, bodyIds: readonly string[], instances: readonly Instance[], o: { reflect?: boolean; merge?: boolean }): void {
  const bodies = bodyIds.length ? bodyIds.map((id) => ctx.body(id)).filter((b): b is Body => !!b) : ctx.bodies().slice();
  if (!bodies.length) throw ctx.fail(bodyIds.length ? "The bodies to copy no longer exist." : "There is no body to copy.");
  if (bodyIds.length && bodies.length < bodyIds.length) ctx.warn("Some of the bodies to copy no longer exist.");
  if (!instances.length) { ctx.warn("Nothing was copied: every copy is skipped."); return; }
  const carried = new Set(bodies.flatMap((b) => b.topo.faces.map((f) => f.name)));
  for (const b of bodies) {
    if (!o.merge) { copyBody(ctx, b, instances, o.reflect); continue; }
    const tools = instances.map((inst) => placeTool(ctx, { shape: b.shape, faces: b.topo.faces }, inst, o.reflect));
    settle(ctx, b, booleanMany(ctx, "fuse", { shape: b.shape, faces: b.topo.faces }, tools));
  }
  copyThreads(ctx, instances, !!o.reflect, (t) => carried.has(t.face));
}

/**
 * The thread data of the copies: each thread `pick` chooses (those the seed features made, or those on the
 * copied bodies) is written again for every copy whose threaded face came through, under the copy's face
 * name and in the copy's place, so a patterned tapped hole is still a tapped hole to drawings and exports.
 * A mirrored thread turns the other way.
 */
export function copyThreads(ctx: EvalContext, instances: readonly Instance[], reflect: boolean, pick: (t: ThreadAttribute) => boolean): void {
  const store = ctx.extra<ThreadStore>(THREAD_EXTRA);
  if (!store) return;
  const from = Object.values(store).filter(pick);
  if (!from.length) return;
  const id = ctx.feature.id, k = ctx.k;
  const present = new Set<string>();
  for (const b of ctx.bodies()) for (const f of b.topo.faces) present.add(f.name);
  const move = (v: Vec3, trsf: any): Vec3 => {
    const pt = ctx.tmp(k.pnt(v));
    pt.Transform(trsf);
    return [pt.X(), pt.Y(), pt.Z()];
  };
  const added: ThreadStore = {};
  for (const inst of instances) for (const t of from) {
    const face = `${id}:${inst.key}:${t.face}`;
    if (!present.has(face)) continue;
    const at = move(t.at, inst.trsf), tip = move([t.at[0] + t.dir[0], t.at[1] + t.dir[1], t.at[2] + t.dir[2]], inst.trsf);
    const key = `${id}:${inst.key}:${t.key}`;
    added[key] = { ...t, key, face, at, dir: [tip[0] - at[0], tip[1] - at[1], tip[2] - at[2]], hand: reflect ? (t.hand === "left" ? "right" : "left") : t.hand };
  }
  if (Object.keys(added).length) ctx.setExtra(THREAD_EXTRA, { ...store, ...added });
}

// ---------------------------------------------------------------- transforms

export function translation(ctx: EvalContext, v: Vec3): any {
  const oc = ctx.oc as any;
  const t = ctx.own(new oc.gp_Trsf());
  t.SetTranslation(ctx.tmp(ctx.k.vec(v)));
  return t;
}

/** A turn of `angle` radians about the axis through `origin` along `dir`, then a move by `then` (optional). */
export function rotation(ctx: EvalContext, origin: Vec3, dir: Vec3, angle: number, then?: Vec3): any {
  const oc = ctx.oc as any, k = ctx.k;
  const t = ctx.own(new oc.gp_Trsf());
  t.SetRotation(ctx.tmp(new oc.gp_Ax1(ctx.tmp(k.pnt(origin)), ctx.tmp(k.dir(dir)))), angle);
  if (then) {
    const m = ctx.tmp(new oc.gp_Trsf());
    m.SetTranslation(ctx.tmp(k.vec(then)));
    t.PreMultiply(m);
  }
  return t;
}

/** The reflection in the plane through `origin` with normal `normal`. */
export function reflection(ctx: EvalContext, origin: Vec3, normal: Vec3): any {
  const oc = ctx.oc as any, k = ctx.k;
  const t = ctx.own(new oc.gp_Trsf());
  t.SetMirror(ctx.tmp(new oc.gp_Ax2(ctx.tmp(k.pnt(origin)), ctx.tmp(k.dir(normal)))));
  return t;
}

/**
 * Which copies to leave out, from text like "3, 2.4": numbers count from 1 (the seed), a second number after a
 * dot is the place along the second direction.  Returns keys as patterns name them (`i3.1`, `i2.4`).
 */
export function skipKeys(text: unknown): Set<string> {
  const out = new Set<string>();
  for (const part of String(text || "").split(/[,;\s]+/)) {
    const m = part.match(/^(\d+)(?:\.(\d+))?$/);
    if (m) out.add(`i${Number(m[1])}.${m[2] ? Number(m[2]) : 1}`);
  }
  return out;
}

// ---------------------------------------------------------------- rebuild each copy

/**
 * "Rebuild each copy" (Onshape's Apply per instance): instead of copying what the seeds did, each seed feature is
 * built again for every copy, so each copy fits where it lands (an extrusion "up to next" stops at what is under
 * that copy, a fillet rounds the edge that copy meets).  The model is moved by the copy's transform inverted, the
 * seed runs where it ran first (its sketch and planes stay put), and what it made is moved back.  A pick of the
 * seed (an edge to round, a face to end at) is found again by where it lies: the edge in the same place relative
 * to the copy; a pick with nothing in that place stays the one picked.  The copies are built one after another,
 * each on the model the copy before it left.  A copy that cannot be built is left out with a note.
 *
 * Names: a face a copy makes is `<pattern>:<key>:<seed id>:<the name the seed gives it>`, as when copying.
 */
export async function reapplyFeatures(ctx: EvalContext, featureIds: readonly string[], instances: readonly Instance[], o: { noun: string }): Promise<void> {
  if (!featureIds.length) throw ctx.fail(`Pick the features to ${o.noun}.`);
  const seeds: { id: string; before: import("../types").ModelState }[] = [];
  for (const fid of featureIds) {
    const h = ctx.history(fid);
    if (!h) throw ctx.fail(`A feature to ${o.noun} is not above this one in the list. Move it up, or pick another.`);
    if (h.status === "error") throw ctx.fail(`A feature to ${o.noun} failed, so there is nothing to copy. Fix it first.`);
    if (h.status === "suppressed") continue;
    seeds.push({ id: fid, before: h.before });
  }
  if (!seeds.length) throw ctx.fail(`The features to ${o.noun} are all suppressed.`);
  if (!instances.length) { ctx.warn("Nothing was copied: every copy is skipped."); return; }
  if (instances.length > 250) throw ctx.fail("Rebuilding each copy takes at most 250 copies. Turn it off, or make fewer copies.");
  const failed: string[] = [];
  for (const inst of instances) {
    const inv = ctx.tmp(inst.trsf.Inverted());
    let bodies = ctx.allBodies().map((b) => moveBody(ctx, b, inv));
    const start = new Map(bodies.map((b) => [b.id, b]));
    let fault: string | null = null;
    for (const seed of seeds) {
      try {
        const r = await ctx.rerun(seed.id, { id: `${ctx.feature.id}:${inst.key}:${seed.id}`, bodies, resolve: (state, ref) => refound(ctx, state, seed.before, ref) });
        bodies = r.state.bodies;
      } catch (e) { fault = e instanceof Error ? e.message : String(e); break; }
    }
    if (fault !== null) { failed.push(`${inst.key.replace(/^i/, "").replace(/\.1$/, "")} (${fault.replace(/\.$/, "")})`); continue; }
    // what the seeds changed, moved back into place
    const kept = new Set(bodies.map((b) => b.id));
    for (const b of bodies) {
      if (start.get(b.id) === b) continue;
      const back = placeTool(ctx, { shape: b.shape, faces: b.topo.faces }, { key: "", trsf: inst.trsf });
      const namer = namerOf(ctx, back.faces.map((f, i) => ({ shape: f.shape, name: b.topo.faces[i].name })));
      const real = ctx.body(b.id);
      if (real) ctx.replaceBody(real, back.shape, namer);
      else ctx.addBody(back.shape, namer, { suffix: `${inst.key}.${b.id.replace(/[^A-Za-z0-9.]+/g, "_")}`, name: `${b.name}` });
    }
    for (const id of start.keys()) if (!kept.has(id)) { const real = ctx.body(id); if (real) ctx.removeBody(real); }
    // a rebuilt hole's faces are named as a copied one's, so its thread data is carried the same way
    const ids = new Set(seeds.map((x) => x.id));
    copyThreads(ctx, [inst], false, (t) => ids.has(t.feature));
  }
  if (failed.length) ctx.warn(`${failed.length === 1 ? "A copy" : `${failed.length} copies`} could not be built where ${failed.length === 1 ? "it lands" : "they land"}, so ${failed.length === 1 ? "it was" : "they were"} left out: ${failed.slice(0, 4).join("; ")}${failed.length > 4 ? "; …" : ""}.`);
}

/** A body moved by `trsf`, its faces, edges and vertices keeping their names. */
function moveBody(ctx: EvalContext, b: Body, trsf: any): Body {
  const oc = ctx.oc as any;
  const mk = ctx.tmp(new oc.BRepBuilderAPI_Transform(b.shape, trsf, false, false));
  const shape = ctx.own(mk.Shape());
  const move = (list: readonly NamedShape[]) => list.map((n) => ({ name: n.name, shape: ctx.own(mk.ModifiedShape(n.shape)) }));
  return { ...b, shape, topo: { faces: move(b.topo.faces), edges: move(b.topo.edges), vertices: move(b.topo.vertices) } };
}

const FIT_TOL = 1e-4;

/** The distance from a point to a shape. */
function distanceTo(ctx: EvalContext, p: Vec3, s: Shape): number {
  const oc = ctx.oc as any;
  const v = ctx.tmp(ctx.tmp(new oc.BRepBuilderAPI_MakeVertex(ctx.tmp(ctx.k.pnt(p)))).Vertex());
  const d = ctx.tmp(new oc.BRepExtrema_DistShapeShape());
  d.LoadS1(v); d.LoadS2(s);
  d.Perform(ctx.tmp(new oc.Message_ProgressRange()));
  return d.IsDone() ? d.Value() : Infinity;
}

/** A few points that lie on a face or an edge (inside its bounds, not on its rim when that can be helped). */
function samplesOf(ctx: EvalContext, kind: "face" | "edge" | "vertex", s: Shape): Vec3[] {
  const oc = ctx.oc as any, k = ctx.k;
  if (kind === "vertex") return [k.vertexPoint(s)];
  if (kind === "edge") {
    const ad = ctx.tmp(new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(s)));
    const a = ad.FirstParameter(), b = ad.LastParameter();
    return [0.25, 0.5, 0.75].map((t) => { const p = ad.Value(a + (b - a) * t); const out = k.xyz(p); p.delete(); return out; });
  }
  const ad = ctx.tmp(new oc.BRepAdaptor_Surface(oc.TopoDS.Face(s), true));
  const uv = oc.BRepTools.UVBounds(oc.TopoDS.Face(s), 0, 0, 0, 0);
  const out: Vec3[] = [];
  for (const fu of [0.5, 0.3, 0.7, 0.15, 0.85]) for (const fv of [0.5, 0.3, 0.7, 0.15, 0.85]) {
    const p = ad.Value(uv.UMin + (uv.UMax - uv.UMin) * fu, uv.VMin + (uv.VMax - uv.VMin) * fv);
    const q = k.xyz(p); p.delete();
    if (distanceTo(ctx, q, s) < 1e-7) out.push(q);
    if (out.length >= 3) return out;
  }
  return out.length ? out : [k.centre(s, "face")];
}

/**
 * A seed's pick found again in the moved model: the face, edge or vertex of the same kind that lies where the
 * pick lay when the seed first ran (each sample point of it on the candidate; of several, the one closest in
 * size).  A pick with nothing in that place is looked up by its name, so it stays what was picked.
 */
function refound(ctx: EvalContext, state: import("../types").ModelState, seedBefore: import("../types").ModelState, ref: GeomRef): Resolved {
  let orig: Resolved | null = null;
  try { orig = resolveRef(seedBefore, ref); } catch (e) { orig = null; }
  if (orig) {
    const kind = orig.kind as "face" | "edge" | "vertex";
    const pts = samplesOf(ctx, kind, orig.shape);
    const size = kind === "vertex" ? 0 : sizeOf(ctx, kind, orig.shape);
    const home = state.bodies.find((b) => b.id === ref.body);
    let best: { r: Resolved; d: number } | null = null;
    for (const b of home ? [home, ...state.bodies.filter((x) => x !== home)] : state.bodies) {
      const list = kind === "face" ? b.topo.faces : kind === "edge" ? b.topo.edges : b.topo.vertices;
      for (const n of list) {
        if (!pts.every((p) => distanceTo(ctx, p, n.shape) < FIT_TOL)) continue;
        const d = kind === "vertex" ? 0 : Math.abs(sizeOf(ctx, kind, n.shape) - size);
        if (!best || d < best.d) best = { r: { kind: ref.kind, body: b, shape: n.shape, name: n.name }, d };
      }
      if (best) break;
    }
    if (best) return best.r;
  }
  return resolveRef(state, ref);
}

function sizeOf(ctx: EvalContext, kind: "face" | "edge", s: Shape): number {
  const oc = ctx.oc as any;
  const g = ctx.tmp(new oc.GProp_GProps());
  if (kind === "face") oc.BRepGProp.SurfaceProperties(s, g, false, false); else oc.BRepGProp.LinearProperties(s, g, false, false);
  return g.Mass();
}
