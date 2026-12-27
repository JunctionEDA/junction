// extras.ts — more of the assembly document, as item changes like document/edits.ts (nothing is applied here).
// Every item type and key below is optional and is ignored, and kept, by a reader that does not know it:
//
//   relation   a relation between two mate values (model/relations.ts: gear, rack, screw, linear)
//              { id, type: "relation", relationType, name, order, a: { mate, key }, b: { mate, key }, params, suppressed? }
//   pattern    a linear or circular instance pattern: copies that go where their seed goes
//              { id, type: "pattern", patternType: "linear" | "circular", name, order, seeds: [instance ids],
//                count, spacing? (mm), angle? (degrees between two copies),
//                frames: { <seed id>: { d: [x, y, z] } | { o: [x, y, z], z: [x, y, z] } }, suppressed? }
//              `frames` is the direction (linear) or the axis (circular) in EACH SEED'S OWN SPACE, so a copy is a
//              fixed placement relative to its seed: the pattern moves with the seed as one rigid thing.
//              A copy is an ordinary instance (so any reader shows it, where the solver last put it) that also
//              carries `pattern: <id>`, `seed: <instance id>`, `index: 1 … count − 1`.
//   explode    a saved exploded view: how far each instance is pulled from its place, in assembly space
//              { id, type: "explode", name, order, offsets: { <instance id>: [x, y, z] } }
//
// Also here: putting instances in another place of the list, and in or out of a folder (a `group` item).
import { addedChange, applyChanges, byOrder, modifiedChange, newId, orderBetween, removedChange, type Item, type ItemChange, type ItemDoc, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import { applyPose, compose, inverse, poseOf, qaxis, qconj, qrot, transformOf, unit, type Pose } from "../solver/math";
import type { Vec3 } from "../../mechanical/api";
import { deleteItems, freeName, groupsOf, isGroup, numberedName, type GroupItem } from "./edits";
import { instancesOf, isInstance, transformOf as storedTransform, type InstanceItem } from "./format";

const last = (items: { order?: string }[]): string | null => (items.length ? items[items.length - 1].order || null : null);
function ofType<T extends Item & { order?: string }>(doc: ItemDoc, test: (i: Item | undefined) => i is T): T[] { const out: T[] = []; for (const i of doc.items.values()) if (test(i)) out.push(i); return byOrder(out as (T & { id: string })[]); }
function modify<T extends Item>(doc: ItemDoc, id: string, patch: (item: T) => T): ItemChange[] {
  const before = doc.items.get(id) as T | undefined;
  if (!before) return [];
  const c = modifiedChange(before, patch({ ...before }));
  return c ? [c] : [];
}
const clean = (v: number): number => { const r = Math.round(v * 1e9) / 1e9; return Object.is(r, -0) ? 0 : r; };
const vec = (v: unknown): Vec3 | null => (Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number" && Number.isFinite(x)) ? [v[0] as number, v[1] as number, v[2] as number] : null);

// ---------------------------------------------------------------- relations
export interface RelationEnd extends JsonObject { mate: string; key: string }
export interface RelationItem extends Item { type: "relation"; relationType: string; name: string; order: string; a: RelationEnd; b: RelationEnd; params: JsonObject; suppressed?: boolean }
export const isRelation = (i: Item | undefined): i is RelationItem => !!i && i.type === "relation" && typeof i.relationType === "string" && !!i.a && !!i.b;
export const relationsOf = (doc: ItemDoc): RelationItem[] => ofType(doc, isRelation);

export function addRelation(doc: ItemDoc, r: { relationType: string; name?: string; title?: string; a: RelationEnd; b: RelationEnd; params: JsonObject }): { changes: ItemChange[]; item: RelationItem } {
  const all = relationsOf(doc);
  const item: RelationItem = { id: newId(), type: "relation", relationType: r.relationType, name: r.name || numberedName(all.map((x) => x.name), r.title || "Relation"), order: orderBetween(last(all), null), a: r.a, b: r.b, params: r.params };
  return { changes: [addedChange(item)], item };
}
export const updateRelation = (doc: ItemDoc, id: string, patch: Partial<Pick<RelationItem, "name" | "a" | "b" | "params">>): ItemChange[] => modify<RelationItem>(doc, id, (r) => ({ ...r, ...patch }));

// ---------------------------------------------------------------- rigid groups (the Group tool)
/**
 * Instances that keep their places relative to one another and move as one: { id, type: "rigid", name, order,
 * instances: [ids], places: { <id>: [12 numbers] } }, each place relative to the first instance of the list as
 * the group was made.  (A `group` item, document/edits.ts, is a folder of the list and holds nothing together.)
 */
export interface RigidItem extends Item { type: "rigid"; name: string; order: string; instances: string[]; places: { [instance: string]: number[] }; suppressed?: boolean }
export const isRigid = (i: Item | undefined): i is RigidItem => !!i && i.type === "rigid" && Array.isArray(i.instances) && !!i.places;
export const rigidsOf = (doc: ItemDoc): RigidItem[] => ofType(doc, isRigid);
export function addRigid(doc: ItemDoc, ids: readonly string[], poses?: ReadonlyMap<string, Pose>, name?: string): { changes: ItemChange[]; item: RigidItem } | null {
  const list = ids.map((id) => doc.items.get(id)).filter(isInstance);
  if (list.length < 2) return null;
  const at = (i: InstanceItem): Pose => poses?.get(i.id) || poseOf(storedTransform(i));
  const inv = inverse(at(list[0])), places: { [id: string]: number[] } = {};
  for (const i of list) places[i.id] = transformOf(compose(inv, at(i))).map(clean);
  const all = rigidsOf(doc);
  const item: RigidItem = { id: newId(), type: "rigid", name: name || numberedName(all.map((x) => x.name), "Group"), order: orderBetween(last(all), null), instances: list.map((i) => i.id), places };
  return { changes: [addedChange(item)], item };
}

// ---------------------------------------------------------------- instance patterns
export interface PatternFrame extends JsonObject { d?: number[]; o?: number[]; z?: number[]; /** the second direction of a linear pattern */ d2?: number[]; /** a feature pattern: each copy's place in the seed's space */ places?: number[][] }
export interface PatternItem extends Item {
  type: "pattern"; patternType: "linear" | "circular" | "feature"; name: string; order: string; seeds: string[]; count: number;
  spacing?: number; angle?: number; frames: { [seed: string]: PatternFrame }; suppressed?: boolean;
  /** a linear pattern's second direction: rows of the first, `spacing2` apart along `frames[seed].d2` */
  count2?: number; spacing2?: number;
  /** a feature pattern: the instance whose part has the feature pattern, and that feature's id */
  host?: string; feature?: string;
}
export const isPattern = (i: Item | undefined): i is PatternItem => !!i && i.type === "pattern" && Array.isArray(i.seeds) && !!i.frames && typeof i.count === "number";
export const patternsOf = (doc: ItemDoc): PatternItem[] => ofType(doc, isPattern);
export const MAX_PATTERN = 200;

/** What makes an instance a copy of a pattern, or null. */
/** How many rows a linear pattern has in its second direction (1: it has none). */
export const patternRows = (p: PatternItem): number => (p.patternType === "linear" && typeof p.count2 === "number" && p.count2 >= 2 ? Math.min(MAX_PATTERN, Math.floor(p.count2)) : 1);
/** How many places a pattern has for each seed, the seed's own included. */
export function patternTotal(p: PatternItem): number {
  if (p.patternType === "feature") { const f = Object.values(p.frames)[0]; return 1 + (f && Array.isArray(f.places) ? Math.min(MAX_PATTERN, f.places.length) : 0); }
  return Math.min(MAX_PATTERN * 4, Math.max(1, Math.min(MAX_PATTERN, Math.floor(p.count))) * patternRows(p));
}
export function memberOf(i: InstanceItem): { pattern: string; seed: string; index: number } | null {
  return typeof i.pattern === "string" && typeof i.seed === "string" && typeof i.index === "number" && i.index >= 1 ? { pattern: i.pattern, seed: i.seed, index: i.index } : null;
}

/** Where copy `k` of a seed stands, in the seed's own space: the seed's pose times this is the copy's. */
export function patternOffset(p: PatternItem, seed: string, k: number): Pose | null {
  const f = p.frames[seed];
  if (!f) return null;
  if (p.patternType === "feature") {
    // the places a part studio's feature pattern gave, each already in the seed's own space
    const t = Array.isArray(f.places) ? (f.places as unknown[])[k - 1] : undefined;
    return Array.isArray(t) && t.length === 12 && t.every((x) => typeof x === "number" && Number.isFinite(x)) ? poseOf(t as number[]) : null;
  }
  if (p.patternType === "linear") {
    const d = vec(f.d); if (!d) return null;
    // a second direction: copy k is column k mod count of row ⌊k / count⌋
    const n = Math.max(1, Math.floor(p.count)), d2 = patternRows(p) > 1 ? vec(f.d2) : null;
    const s = (typeof p.spacing === "number" ? p.spacing : 0) * (d2 ? k % n : k), u = unit(d);
    const s2 = d2 ? (typeof p.spacing2 === "number" ? p.spacing2 : 0) * Math.floor(k / n) : 0, u2 = d2 ? unit(d2) : [0, 0, 0];
    return { p: [u[0] * s + u2[0] * s2, u[1] * s + u2[1] * s2, u[2] * s + u2[2] * s2], q: [0, 0, 0, 1] };
  }
  const o = vec(f.o), z = vec(f.z); if (!o || !z) return null;
  const q = qaxis(unit(z), ((typeof p.angle === "number" ? p.angle : 0) * k * Math.PI) / 180), ro = qrot(q, o);
  return { p: [o[0] - ro[0], o[1] - ro[1], o[2] - ro[2]], q };
}

/** A direction (linear) or an axis (circular) given in assembly space, as each seed sees it where it stands now. */
export function patternFrames(doc: ItemDoc, seeds: readonly string[], at: { direction: Vec3 } | { origin: Vec3; axis: Vec3 }, poses?: ReadonlyMap<string, Pose>): { [seed: string]: PatternFrame } {
  const out: { [seed: string]: PatternFrame } = {};
  for (const id of seeds) {
    const i = doc.items.get(id); if (!isInstance(i)) continue;
    const pose = poses?.get(id) || poseOf(storedTransform(i)), inv = inverse(pose);
    out[id] = "direction" in at ? { d: qrot(qconj(pose.q), unit(at.direction)).map(clean) } : { o: applyPose(inv, at.origin).map(clean), z: qrot(inv.q, unit(at.axis)).map(clean) };
  }
  return out;
}

/** The copies a pattern should have and does not, the ones it has and should not, and the ones to keep. */
function patternMembers(doc: ItemDoc, p: PatternItem): { changes: ItemChange[]; items: InstanceItem[] } {
  const changes: ItemChange[] = [], items: InstanceItem[] = [];
  const all = instancesOf(doc), names = all.map((i) => i.name);
  const count = patternTotal(p);
  const have = new Map<string, InstanceItem>();
  for (const i of all) { const m = memberOf(i); if (m && m.pattern === p.id) have.set(`${m.seed}|${m.index}`, i); }
  let order = last(all);
  for (const seedId of p.seeds) {
    const seed = doc.items.get(seedId); if (!isInstance(seed)) continue;
    const sp = poseOf(storedTransform(seed));
    for (let k = 1; k < count; k++) {
      const off = patternOffset(p, seedId, k); if (!off) continue;
      const t = transformOf(compose(sp, off)).map(clean), was = have.get(`${seedId}|${k}`);
      have.delete(`${seedId}|${k}`);
      if (was) {
        if (was.transform.some((v, n) => Math.abs(v - t[n]) > 1e-9)) changes.push({ id: was.id, kind: "MODIFIED", typeName: "instance", props: [{ path: ["transform"], value: t }] });
        items.push(was);
        continue;
      }
      order = orderBetween(order, null);
      const name = freeName(names, seed.name.replace(/ \d+$/, "") || seed.name); names.push(name);
      const item: InstanceItem = { id: newId(), type: "instance", name, order, source: { ...seed.source }, transform: t, pattern: p.id, seed: seedId, index: k };
      if (seed.hidden) item.hidden = true;
      changes.push(addedChange(item)); items.push(item);
    }
  }
  // the copies that are one too many go, with the mates and connectors that hang on them
  if (have.size) changes.push(...deleteItems(doc, Array.from(have.values(), (i) => i.id)));
  return { changes, items };
}

export interface NewPattern { patternType: "linear" | "circular" | "feature"; seeds: string[]; count: number; spacing?: number; angle?: number; frames: { [seed: string]: PatternFrame }; name?: string; count2?: number; spacing2?: number; host?: string; feature?: string }
export function addPattern(doc: ItemDoc, n: NewPattern): { changes: ItemChange[]; item: PatternItem; members: InstanceItem[] } {
  const all = patternsOf(doc);
  const item: PatternItem = {
    id: newId(), type: "pattern", patternType: n.patternType, name: n.name || numberedName(all.map((x) => x.name), n.patternType === "linear" ? "Linear pattern" : "Circular pattern"),
    order: orderBetween(last(all), null), seeds: n.seeds.filter((id) => { const i = doc.items.get(id); return isInstance(i) && !memberOf(i); }), count: Math.max(2, Math.min(MAX_PATTERN, Math.floor(n.count))), frames: n.frames,
  };
  if (n.patternType === "linear") item.spacing = n.spacing ?? 0; else if (n.patternType === "circular") item.angle = n.angle ?? 0;
  if (n.patternType === "linear" && n.count2 !== undefined && n.count2 >= 2) { item.count2 = Math.min(MAX_PATTERN, Math.floor(n.count2)); item.spacing2 = n.spacing2 ?? 0; }
  if (n.patternType === "feature") { item.name = n.name || numberedName(all.map((x) => x.name), "Feature pattern"); if (n.host) item.host = n.host; if (n.feature) item.feature = n.feature; }
  const made = patternMembers(doc, item);
  return { changes: [addedChange(item), ...made.changes], item, members: made.items };
}
/** Change a pattern's numbers: copies are added, taken away and moved to match. */
export function updatePattern(doc: ItemDoc, id: string, patch: { count?: number; spacing?: number; angle?: number; name?: string; count2?: number; spacing2?: number; frames?: { [seed: string]: PatternFrame } }): ItemChange[] {
  const p = doc.items.get(id);
  if (!isPattern(p)) return [];
  const next: PatternItem = { ...p, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as PatternItem;
  next.count = Math.max(next.patternType === "linear" && patternRows(next) > 1 ? 1 : 2, Math.min(MAX_PATTERN, Math.floor(next.count)));
  if (next.count2 !== undefined && !(next.count2 >= 2)) { delete next.count2; delete next.spacing2; }
  const c = modifiedChange(p, next);
  return [...(c ? [c] : []), ...patternMembers(doc, next).changes];
}
/** Take a pattern apart: its copies stay as plain instances where they are. */
export function dissolvePattern(doc: ItemDoc, id: string): ItemChange[] {
  const p = doc.items.get(id);
  if (!isPattern(p)) return [];
  const out: ItemChange[] = [];
  for (const i of instancesOf(doc)) if (i.pattern === id) out.push(...modify(doc, i.id, (x) => { const o = { ...x } as JsonObject; delete o.pattern; delete o.seed; delete o.index; return o as Item; }));
  out.push(removedChange(p));
  return out;
}

// ---------------------------------------------------------------- saved exploded views
export interface ExplodeItem extends Item { type: "explode"; name: string; order: string; offsets: { [instance: string]: number[] } }
export const isExplode = (i: Item | undefined): i is ExplodeItem => !!i && i.type === "explode" && !!i.offsets && typeof i.offsets === "object";
export const explodesOf = (doc: ItemDoc): ExplodeItem[] => ofType(doc, isExplode);
const offsetsJson = (offsets: ReadonlyMap<string, readonly number[]>): { [id: string]: number[] } => { const o: { [id: string]: number[] } = {}; for (const [id, v] of offsets) if (v.some((x) => Math.abs(x) > 1e-9)) o[id] = v.map((x) => Math.round(x * 1e6) / 1e6); return o; };
export function addExplode(doc: ItemDoc, offsets: ReadonlyMap<string, readonly number[]>, name?: string): { changes: ItemChange[]; item: ExplodeItem } {
  const all = explodesOf(doc);
  const item: ExplodeItem = { id: newId(), type: "explode", name: name || numberedName(all.map((x) => x.name), "Exploded view"), order: orderBetween(last(all), null), offsets: offsetsJson(offsets) };
  return { changes: [addedChange(item)], item };
}
export const updateExplode = (doc: ItemDoc, id: string, offsets: ReadonlyMap<string, readonly number[]>): ItemChange[] => modify<ExplodeItem>(doc, id, (e) => ({ ...e, offsets: offsetsJson(offsets) }));

// ---------------------------------------------------------------- the order of the list, and folders
/** An empty folder at the end of the list. */
export function addFolder(doc: ItemDoc, name?: string): { changes: ItemChange[]; group: GroupItem } {
  const groups = groupsOf(doc);
  const group: GroupItem = { id: newId(), type: "group", name: name || numberedName(groups.map((g) => g.name), "Folder"), order: orderBetween(last(instancesOf(doc)), null) };
  return { changes: [addedChange(group)], group };
}
/**
 * Put instances before another instance of the list (null: at the end), in the order given, and in `group`
 * (a folder's id; null: out of any folder; undefined: the folder of the instance they are put before).
 */
export function moveInstances(doc: ItemDoc, ids: readonly string[], before: string | null, group?: string | null): ItemChange[] {
  const moving = new Set(ids), rest = instancesOf(doc).filter((i) => !moving.has(i.id));
  const at = before ? rest.findIndex((i) => i.id === before) : -1;
  const next = at >= 0 ? rest[at] : null;
  let prev = at >= 0 ? (at > 0 ? rest[at - 1].order : null) : last(rest);
  const into = group !== undefined ? group : next && typeof next.group === "string" ? next.group : null;
  if (into && !isGroup(doc.items.get(into))) return [];
  const out: ItemChange[] = [];
  for (const id of ids) {
    const order: string = orderBetween(prev, next ? next.order : null);
    prev = order;
    out.push(...modify<InstanceItem>(doc, id, (i) => { const o = { ...i, order } as InstanceItem; if (into) o.group = into; else delete o.group; return o; }));
  }
  return out;
}

// ---------------------------------------------------------------- patterns from a part studio's feature pattern
/**
 * The places of a feature pattern's copies (the original left out), in the space of the part that has it: what a
 * part studio's linear or circular pattern feature says, as numbers.  `linear`: direction, spacing, count and a
 * second direction; `circular`: a point and direction of the axis, the angle between two copies, count.
 */
export function featurePatternPlaces(f: { type: "linear"; direction: Vec3; spacing: number; count: number; direction2?: Vec3; spacing2?: number; count2?: number } | { type: "circular"; origin: Vec3; axis: Vec3; angle: number; count: number }): number[][] {
  const out: number[][] = [];
  if (f.type === "linear") {
    const u = unit(f.direction), u2 = f.direction2 ? unit(f.direction2) : ([0, 0, 0] as Vec3), rows = f.direction2 && f.count2 && f.count2 > 1 ? Math.floor(f.count2) : 1;
    for (let j = 0; j < rows; j++) for (let i = 0; i < Math.floor(f.count); i++) { if (!i && !j) continue; const a = f.spacing * i, b = (f.spacing2 || 0) * j; out.push(transformOf({ p: [u[0] * a + u2[0] * b, u[1] * a + u2[1] * b, u[2] * a + u2[2] * b], q: [0, 0, 0, 1] }).map(clean)); }
  } else for (let k = 1; k < Math.floor(f.count); k++) { const q = qaxis(unit(f.axis), (f.angle * k * Math.PI) / 180), ro = qrot(q, f.origin); out.push(transformOf({ p: [f.origin[0] - ro[0], f.origin[1] - ro[1], f.origin[2] - ro[2]], q }).map(clean)); }
  return out.slice(0, MAX_PATTERN);
}
/**
 * The frames of a feature pattern: `places` are in the HOST instance's space (featurePatternPlaces, or the
 * kernel's own); each seed gets them in its own space, as it stands now, so its copies follow it as one rigid thing.
 */
export function featurePatternFrames(doc: ItemDoc, seeds: readonly string[], host: string, places: readonly (readonly number[])[], poses?: ReadonlyMap<string, Pose>): { [seed: string]: PatternFrame } {
  const out: { [seed: string]: PatternFrame } = {}, h = doc.items.get(host);
  if (!isInstance(h)) return out;
  const hp = poses?.get(host) || poseOf(storedTransform(h));
  for (const id of seeds) {
    const i = doc.items.get(id); if (!isInstance(i)) continue;
    const sp = poses?.get(id) || poseOf(storedTransform(i)), rel = compose(inverse(sp), hp), back = inverse(rel);
    out[id] = { places: places.map((t) => transformOf(compose(compose(rel, poseOf(t as number[])), back)).map(clean)) };
  }
  return out;
}

/**
 * Feature patterns that name the pattern feature they follow (`feature`), brought up to what that feature
 * makes now: `placesOf` gives its copies' places in the host part's space (undefined: the part could not be
 * read, the pattern is left as it is; null: the part no longer has that feature).  Copies are added, taken
 * away and moved; a pattern whose feature now makes no copy keeps what it has and is reported in `lost`.
 */
export function followFeaturePatterns(doc: ItemDoc, placesOf: (host: InstanceItem, feature: string) => readonly (readonly number[])[] | null | undefined): { changes: ItemChange[]; followed: { pattern: string; name: string; copies: number }[]; lost: string[] } {
  const changes: ItemChange[] = [], followed: { pattern: string; name: string; copies: number }[] = [], lost: string[] = [];
  const work: ItemDoc = { ...doc, head: { ...doc.head }, items: new Map(doc.items) };
  for (const p of patternsOf(doc)) {
    if (p.patternType !== "feature" || !p.host || !p.feature || p.suppressed) continue;
    const host = work.items.get(p.host);
    if (!isInstance(host)) continue;
    const places = placesOf(host, p.feature);
    if (places === undefined) continue;
    if (!places || !places.length) { lost.push(p.name); continue; }
    const frames = featurePatternFrames(work, p.seeds, p.host, places.slice(0, MAX_PATTERN));
    const same = p.seeds.every((id) => {
      const a = p.frames[id]?.places, b = frames[id]?.places;
      return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((t, n) => Array.isArray(t) && t.length === b[n].length && t.every((v, m) => Math.abs(v - b[n][m]) < 1e-6));
    });
    if (same) continue;
    const cs = updatePattern(work, p.id, { count: places.length + 1, frames });
    if (!cs.length) continue;
    applyChanges(work, cs);
    changes.push(...cs);
    followed.push({ pattern: p.id, name: p.name, copies: places.length * p.seeds.length });
  }
  return { changes, followed, lost };
}
