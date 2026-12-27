// transform.ts — moving, turning, scaling and copying what is drawn, as data: the functions under the sketch's
// Transform tool (sketch/arrange.ts) and the assistant's sketch edits (mcp/sketch.ts).  Pure.
//
// A copy keeps the constraints that lie wholly inside what was copied (a rectangle's copy is a rectangle);
// what ties it to the rest of the sketch (a fix, a dimension to the origin) stays with the original.
import type { Vec2 } from "../core/geometry";
import type { SketchEntity } from "./format";
import type { Draft } from "./model";
import { ORIGIN, isDimension, mapPoints, pointAt, pointsOf } from "./refs";

export type Xform = (p: Vec2) => Vec2;
const round = (v: Vec2): Vec2 => [Math.round(v[0] * 1e9) / 1e9, Math.round(v[1] * 1e9) / 1e9];

/**
 * Copy entities (and the points they are built on) through `f`, with the constraints wholly among them.
 * Returns the new id of each copied entity.
 */
export function copyEntities(d: Draft, ids: readonly string[], f: Xform): Map<string, string> {
  const data = d.data, map = new Map<string, string>();
  const points = new Set<string>();
  for (const id of ids) { const e = data.entities[id]; if (!e) continue; if (e.type === "point") points.add(id); else for (const p of pointsOf(e)) points.add(p); }
  for (const p of points) { const q = pointAt(data, p); if (q) map.set(p, d.point(round(f(q)))); }
  for (const id of ids) {
    const e = data.entities[id]; if (!e || e.type === "point") continue;
    // (a copy of an entity that follows the model is a plain curve: it is not the model's)
    const { from: _from, projected: _projected, via: _via, part: _part, pending: _pending, ...plain } = e as SketchEntity & { [k: string]: unknown };
    const copy = mapPoints(plain as SketchEntity, (p) => map.get(p) || p) as SketchEntity;
    const nid = d.id(id.replace(/[^a-z].*$/i, "") || "e");
    d.set(nid, copy);
    map.set(id, nid);
  }
  for (const c of Object.values({ ...data.constraints })) {
    if (c.type === "fix" || c.type === "pierce" || !(c.refs || []).length) continue;
    if (!c.refs.every((r) => r.entity !== ORIGIN && map.has(r.entity))) continue;
    const { type, refs, ...rest } = c;
    const label = rest.label as { x: number; y: number } | undefined;
    if (label && Number.isFinite(label.x) && Number.isFinite(label.y)) { const q = round(f([label.x, label.y])); rest.label = { x: q[0], y: q[1] }; }
    d.constrain(type, refs.map((r) => ({ ...r, entity: map.get(r.entity)! })), rest.value === undefined ? {} : (rest as never));
  }
  return map;
}

/** Move entities (their points) through `f`. */
export function moveEntities(d: Draft, ids: readonly string[], f: Xform): void {
  const points = new Set<string>();
  for (const id of ids) { const e = d.data.entities[id]; if (!e) continue; if (e.type === "point") points.add(id); else for (const p of pointsOf(e)) points.add(p); }
  for (const p of points) { if (p === ORIGIN) continue; const q = pointAt(d.data, p); if (q) d.move(p, round(f(q))); }
  // a fix holds a point where it was: it moves with it
  for (const [cid, c] of Object.entries(d.data.constraints)) if (c.type === "fix" && c.refs.some((r) => ids.includes(r.entity) || points.has(r.entity))) d.unconstrain(cid);
}

export interface Transform { move?: Vec2; rotate?: number; scale?: number; about?: Vec2; copy?: boolean }

/**
 * Move by `move`, then turn by `rotate` degrees and scale by `scale` about `about` (after the move; the sketch
 * origin when not given).  `copy` leaves the original and returns the copies' ids.  A scale changes radii, and
 * the length and radius dimensions wholly on what is scaled, with it.
 */
export function transformEntities(d: Draft, ids: readonly string[], t: Transform): { map: Map<string, string> | null } | string {
  const list = ids.filter((id) => id in d.data.entities);
  if (!list.length) return "Name the entities to transform.";
  const k = t.scale === undefined ? 1 : t.scale;
  if (!(k > 0)) return "The scale must be more than zero.";
  const mv = t.move || [0, 0], o = t.about || [0, 0], a = ((t.rotate || 0) * Math.PI) / 180, cs = Math.cos(a), sn = Math.sin(a);
  const f: Xform = (p) => { const x = p[0] + mv[0] - o[0], y = p[1] + mv[1] - o[1]; return [o[0] + k * (x * cs - y * sn), o[1] + k * (x * sn + y * cs)]; };
  let map: Map<string, string> | null = null;
  let targets = list;
  if (t.copy) { map = copyEntities(d, list, f); targets = list.map((id) => map!.get(id)!).filter(Boolean); }
  else moveEntities(d, list, f);
  if (k !== 1) {
    const inside = new Set<string>(targets);
    for (const id of targets) { const e = d.data.entities[id]; if (e) for (const p of pointsOf(e)) inside.add(p); }
    for (const id of targets) {
      const e = d.data.entities[id]; if (!e) continue;
      if (e.type === "circle") d.set(id, { ...e, r: e.r * k });
      else if (e.type === "ellipse" || e.type === "ellipticalArc") d.set(id, { ...e, minor: Number(e.minor) * k } as SketchEntity);
    }
    for (const [cid, c] of Object.entries(d.data.constraints)) {
      if (!isDimension(c) || c.type === "angle" || typeof c.value !== "number" || !c.refs.every((r) => inside.has(r.entity))) continue;
      const { expr: _expr, ...rest } = c;
      d.data.constraints[cid] = { ...rest, value: Math.round(c.value * k * 1e9) / 1e9 };
    }
  }
  return { map };
}
