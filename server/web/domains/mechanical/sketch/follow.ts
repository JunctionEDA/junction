// follow.ts — sketch entities that follow the model: Use (project), Intersection, Silhouette and Pierce.
//
// An entity with `projected: true` and `from: GeomRef` is not drawn by anybody: it is what its source (an
// edge, a vertex or a face of the model, by geometry name) looks like on the sketch plane.  The Sketch feature
// works every such entity out again on each rebuild, before anything is made of the sketch
// (kernel/ops/sketch-follow.ts), puts it there, and has the rest of the sketch solved round it; the solver holds
// it fixed (sketch/solver/solve.ts `held`).  The sketcher does the same when a sketch is opened and stores the
// result (the "sketch-follow" service), so the document catches up with the model whenever somebody looks.
//
//   entity   { …, from, projected: true, via?: "project" | "intersect" | "silhouette", part?: n }
//   pierce   { type: "pierce", refs: [point], x, y, from, projected: true }
// `pending: true` beside it: asked for by an assistant and not yet drawn (a point at 0,0 until the first rebuild
// puts the real curve under the id; taken out if its source is not there).
// `via` defaults to "project" for an edge or a vertex and "intersect" for a face (a face reference with an
// empty name is the whole body).  A source may give several curves (a face cut by the plane, a cylinder's two
// silhouette lines): `part` says which one this entity is.  An entity with `from` and no `projected` is the old
// pinned copy and is left alone.
//
// This file is the data side, pure: which sources a sketch has, and putting the answers into it.
import type { GeomRef, Vec2 } from "../core/geometry";
import type { SketchCurve2 } from "../services/_sketch-edges";
import type { SketchConstraint, SketchData, SketchEntity } from "./format";
import { pointsOf } from "./refs";

export type Via = "project" | "intersect" | "silhouette";
export interface Source { key: string; from: GeomRef; via: Via }
/** What a source is now: its curves on the sketch plane (or, for a pierce, the points where it crosses), or why there are none. */
export interface SourceAnswer { curves?: SketchCurve2[]; points?: Vec2[]; lost?: string }

const isRef = (v: unknown): v is GeomRef => typeof v === "object" && v !== null && typeof (v as GeomRef).kind === "string" && typeof (v as GeomRef).name === "string";
export function viaOf(entity: object): Via {
  const e = entity as { from?: unknown; via?: unknown };
  return e.via === "intersect" || e.via === "silhouette" || e.via === "project" ? e.via : isRef(e.from) && e.from.kind === "face" ? "intersect" : "project";
}
const keyOf = (from: GeomRef, via: string): string => `${via}|${from.kind}|${from.body}|${from.name}`;

/** True for an entity that follows the model. */
export const follows = (e: SketchEntity | undefined): boolean => !!e && e.projected === true && isRef(e.from);
const pierces = (c: SketchConstraint | undefined): boolean => !!c && c.type === "pierce" && c.projected === true && isRef(c.from);

/** Whether anything in the sketch follows the model. */
export function needsFollow(data: SketchData): boolean {
  for (const e of Object.values(data.entities || {})) if (follows(e)) return true;
  for (const c of Object.values(data.constraints || {})) if (pierces(c)) return true;
  return false;
}

/** The sources a sketch follows, each once. */
export function sourcesOf(data: SketchData): Source[] {
  const out = new Map<string, Source>();
  for (const e of Object.values(data.entities || {})) if (follows(e)) { const from = e.from as unknown as GeomRef, via = viaOf(e), key = keyOf(from, via); if (!out.has(key)) out.set(key, { key, from, via }); }
  for (const c of Object.values(data.constraints || {})) if (pierces(c)) { const from = c.from as unknown as GeomRef, key = keyOf(from, "pierce"); if (!out.has(key)) out.set(key, { key, from, via: "project" }); }
  return Array.from(out.values());
}
export const pierceKey = (from: GeomRef): string => keyOf(from, "pierce");

const MOVED = 1e-7;
const near = (a: Vec2 | null, b: Vec2): boolean => !!a && Math.hypot(a[0] - b[0], a[1] - b[1]) <= MOVED;

/**
 * Put one curve into the sketch under an entity id: the same kind of curve keeps its points (and so every
 * constraint and face name that hangs on them); another kind (a circle now seen at a slant is an ellipse)
 * replaces it under the same id.  Returns whether anything moved.
 */
export function placeCurve(entities: { [id: string]: SketchEntity }, id: string, c: SketchCurve2): boolean {
  const old = entities[id];
  const keep: { [k: string]: unknown } = {};
  for (const k of ["construction", "from", "projected", "via", "part"]) if (old && (old as { [k: string]: unknown })[k] !== undefined) keep[k] = (old as { [k: string]: unknown })[k];
  let moved = false;
  const at = (pid: string): Vec2 | null => { const p = entities[pid]; return p && p.type === "point" ? [p.x, p.y] : null; };
  const fresh = (role: string): string => { for (let n = 0; ; n++) { const pid = `${id}_${role}${n || ""}`; if (!(pid in entities)) return pid; } };
  /** the point under a role: the entity's own when it has one of that role, moved; else a new one */
  const put = (pid: string | undefined, role: string, p: Vec2): string => {
    const use = pid && entities[pid] && entities[pid].type === "point" ? pid : fresh(role);
    if (!near(at(use), p)) { entities[use] = { ...(entities[use] || {}), type: "point", x: p[0], y: p[1] } as SketchEntity; moved = true; }
    return use;
  };
  const same = !!old && old.type === c.type;
  // (a point keeps its role when the kind changes: a circle's centre is the centre of the ellipse it becomes)
  const o = (old && old.type !== "point" ? old : {}) as { [k: string]: string | undefined } & { points?: string[] };
  const before = old ? pointsOf(old) : [];
  let next: SketchEntity;
  if (c.type === "point") {
    if (same && near(at(id), c.p)) return false;
    entities[id] = { ...keep, type: "point", x: c.p[0], y: c.p[1] } as SketchEntity;
    drop(entities, id, before, []);
    return true;
  }
  if (c.type === "line") next = { type: "line", a: put(o.a, "a", c.a), b: put(o.b, "b", c.b) };
  else if (c.type === "circle") { next = { type: "circle", center: put(o.center, "c", c.c), r: c.r }; if (!same || Math.abs((old as { r: number }).r - c.r) > MOVED) moved = true; }
  else if (c.type === "arc") next = { type: "arc", center: put(o.center, "c", c.c), start: put(o.start, "s", c.s), end: put(o.end, "e", c.e) };
  else if (c.type === "ellipse" || c.type === "ellipticalArc") {
    const base = { center: put(o.center, "c", c.c), major: put(o.major, "m", c.m), minor: c.minor };
    next = c.type === "ellipse" ? { type: "ellipse", ...base } : { type: "ellipticalArc", ...base, start: put(o.start, "s", c.s), end: put(o.end, "e", c.e) };
    if (!same || Math.abs(Number((old as { minor: number }).minor) - c.minor) > MOVED) moved = true;
  } else {
    const had = Array.isArray(o.points) ? o.points : [];
    const points = c.points.map((p, i) => put(had[i], "p", p));
    if (had.length !== points.length || (same && !!(old as { closed?: boolean }).closed !== c.closed)) moved = true;
    next = { type: "spline", points, ...(c.closed ? { closed: true } : {}) };
  }
  if (!same) moved = true;
  if (moved || !same) entities[id] = { ...next, ...keep } as SketchEntity;
  drop(entities, id, before, pointsOf(next));
  return moved;
}

/** Delete the points an entity was built on and no longer is, when nothing else uses them. */
function drop(entities: { [id: string]: SketchEntity }, id: string, before: string[], now: string[]): void {
  const gone = before.filter((p) => !now.includes(p) && p !== id);
  if (!gone.length) return;
  const used = new Set<string>();
  for (const [eid, e] of Object.entries(entities)) for (const p of pointsOf(e)) used.add(p);
  for (const p of gone) if (!used.has(p)) delete entities[p];
}

const words = (e: SketchEntity | undefined, _id: string): string => (e && e.type !== "point" ? e.type : "point");

/**
 * The sketch with every following entity put where its source now is.  `lost` says, in sentences, what could
 * not be followed: those entities stay where they were.  `changed` is false when the sketch already agreed
 * with the model (then `data` is the one given).
 */
export function applyFollow(data: SketchData, answers: ReadonlyMap<string, SourceAnswer>): { data: SketchData; changed: boolean; lost: string[] } {
  const entities = { ...data.entities }, constraints = { ...data.constraints };
  const lost: string[] = [];
  let changed = false;
  for (const id of Object.keys(data.entities).sort()) {
    const e = data.entities[id];
    if (!follows(e) || !entities[id]) continue;
    const via = viaOf(e), a = answers.get(keyOf(e.from as unknown as GeomRef, via));
    const part = Number.isInteger(e.part) ? (e.part as number) : 0;
    const what = via === "intersect" ? "cuts" : via === "silhouette" ? "outlines" : "is projected from";
    // one that was never drawn (an assistant asked for it and the first rebuild found nothing) is taken out:
    // a point left at the origin would be a hole position
    const fail = (why: string): void => { lost.push(`The ${e.pending === true ? "projected entity" : words(e, id)} ${id} lost what it ${what}: ${why}`); if (e.pending === true) { delete entities[id]; changed = true; } };
    if (!a || a.lost || !a.curves) { fail((a && a.lost) || "it no longer exists."); continue; }
    const c = a.curves[part];
    if (!c) { fail(via === "project" ? "it has no shape on the sketch plane." : "the model no longer gives that curve there."); continue; }
    if (placeCurve(entities, id, c)) changed = true;
  }
  for (const id of Object.keys(data.constraints || {}).sort()) {
    const c = data.constraints[id];
    if (!pierces(c)) continue;
    const a = answers.get(pierceKey(c.from as unknown as GeomRef));
    if (!a || a.lost || !a.points || !a.points.length) { lost.push(`The pierce ${id} lost the edge it follows: ${(a && a.lost) || "it no longer passes through the sketch plane."}`); continue; }
    const x = Number(c.x), y = Number(c.y), ref = c.refs && c.refs[0] ? entities[c.refs[0].entity] : undefined;
    // the crossing nearest where the pierce was (or, for one not placed yet, where its point is)
    const from: Vec2 = Number.isFinite(x) && Number.isFinite(y) ? [x, y] : ref && ref.type === "point" ? [ref.x, ref.y] : [0, 0];
    const best = a.points.reduce((p, q) => (Math.hypot(q[0] - from[0], q[1] - from[1]) < Math.hypot(p[0] - from[0], p[1] - from[1]) ? q : p));
    if (!near(Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null, best)) { constraints[id] = { ...c, x: best[0], y: best[1] }; changed = true; }
  }
  return changed ? { data: { ...data, entities, constraints }, changed, lost } : { data, changed, lost };
}

/** Entities for curves a source gave, each following it (Use, Intersection, Silhouette); returns their ids. */
export function addFollowing(entities: { [id: string]: SketchEntity }, curves: readonly SketchCurve2[], via: Via, id: (prefix: string) => string, o: { construction?: boolean } = {}): string[] {
  const out: string[] = [];
  const count = new Map<string, number>();
  for (const c of curves) {
    const key = keyOf(c.from, via), part = count.get(key) || 0; count.set(key, part + 1);
    const eid = id(c.type === "point" ? "p" : c.type === "line" ? "l" : c.type === "circle" ? "c" : c.type === "arc" ? "a" : c.type === "spline" ? "s" : "e");
    entities[eid] = { type: "point", x: 0, y: 0, from: c.from as never, projected: true, ...(via !== viaOf({ from: c.from }) ? { via } : {}), ...(part ? { part } : {}), ...(o.construction ? { construction: true } : {}) } as SketchEntity;
    placeCurve(entities, eid, c);
    out.push(eid);
  }
  return out;
}
