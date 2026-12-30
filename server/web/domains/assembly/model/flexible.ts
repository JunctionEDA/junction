// flexible.ts — flexible sub-assemblies, and taking a sub-assembly apart or making one.
//
// An instance of another assembly is RIGID unless it carries `flexible: true`.  A flexible one is solved WITH its
// parent: the parts inside it become bodies of the parent's problem and its own mates, relations, groups and
// patterns are added to the parent's, so a hinge inside it turns when a mate of the parent pulls on its leaf.
//
//   instance  { …, source: { kind: "assembly", docId }, flexible?: true,
//               inner?:       { "<path>": [12 numbers] },          where each part inside stands, in the
//                                                                   space of the assembly that places it
//               innerValues?: { "<path of a mate>": { angle: 30 } } the values its inner mates have here }
//
// `<path>` is the id of an instance of the sub-assembly, or `<id>/<id>` for one inside a flexible sub-assembly of
// that sub-assembly.  THE POSITIONS ARE THE PARENT'S: two instances of one hinge may stand open and shut, and the
// sub-assembly's own document is never written.  A part with no entry stands where its own document puts it.
//
// In the problem the instance itself stays a body (the "carrier": its placement is the instance's `transform`);
// the parts that are fixed in the sub-assembly are welded to it (the first part when none is fixed), so "the
// sub-assembly's fixed parts relative to the instance placement" holds.  Ids inside are `<instance id>/<id>`.
//
// Pure.  model/problem.ts calls `flattenFlexible` when its extras carry a `flexible` provider.
import { modifiedChange, newId, orderBetween, removedChange, addedChange, stableJson, type Item, type ItemChange, type ItemDoc, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import type { GeomRef } from "../../mechanical/api";
import { multiply } from "../core/transform";
import { connectorsOf, freeName, type ConnectorItem } from "../document/edits";
import { followInMotions } from "../document/motion";
import { patternsOf, relationsOf, rigidsOf, type PatternItem, type RelationItem, type RigidItem } from "../document/extras";
import { IDENTITY, instancesOf, isInstance, matesOf, transformOf as storedTransform, type InstanceItem, type MateConnector, type MateItem, type Transform } from "../document/format";
import { compose, inverse, poseOf, transformOf, type Pose } from "../solver/math";
import type { Geometry, ProblemExtras } from "./problem";

/** What a flexible instance is solved from: the sub-assembly's own document, and the geometry of its instances. */
export interface FlexChild {
  instances: readonly InstanceItem[];
  mates: readonly MateItem[];
  connectors: ReadonlyMap<string, ConnectorItem>;
  extras?: ProblemExtras;
  geometry: Geometry;
}
export type FlexProvider = (instance: InstanceItem) => FlexChild | null;

export const isFlexible = (i: InstanceItem | undefined): boolean => !!i && i.source.kind === "assembly" && i.flexible === true;
const SEP = "/";
const t12 = (v: unknown): Transform | null => (Array.isArray(v) && v.length === 12 && v.every((x) => typeof x === "number" && Number.isFinite(x)) ? (v.slice() as Transform) : null);
const clean = (v: number): number => { const r = Math.round(v * 1e9) / 1e9; return Object.is(r, -0) ? 0 : r; };
const invT = (t: readonly number[]): Transform => transformOf(inverse(poseOf(t)));

/** A FlexChild from a sub-assembly's document (the editor and the tool host both have that document open). */
export function flexChildOf(doc: ItemDoc, geometry: Geometry, flexible?: FlexProvider): FlexChild {
  return { instances: instancesOf(doc), mates: matesOf(doc), connectors: new Map(connectorsOf(doc).map((c) => [c.id, c])), extras: { relations: relationsOf(doc), patterns: patternsOf(doc), rigids: rigidsOf(doc), flexible }, geometry };
}

export interface Flattened {
  instances: InstanceItem[]; mates: MateItem[]; connectors: Map<string, ConnectorItem>; geometry: Geometry; extras: ProblemExtras;
  /** the flexible instances that were opened, by the id of their carrier (`<id>` or `<id>/<id>`) */
  opened: Set<string>;
}

/** The instances and mates of an assembly with every flexible sub-assembly opened into them (see the header). */
export function flattenFlexible(
  instances: readonly InstanceItem[], mates: readonly MateItem[], connectors: ReadonlyMap<string, ConnectorItem>, geometry: Geometry,
  poses: ReadonlyMap<string, Pose> | undefined, extras: ProblemExtras,
): Flattened {
  const outI: InstanceItem[] = [], outM: MateItem[] = [], outC = new Map<string, ConnectorItem>();
  const relations: RelationItem[] = [], patterns: PatternItem[] = [], rigids: RigidItem[] = [];
  const geo = new Map<string, { item: InstanceItem; geometry: Geometry }>();   // a flattened instance → what answers for it
  const opened = new Set<string>();
  /** where the pieces of an opened instance went: carrier id → (child instance id → flattened id) */
  const inside = new Map<string, Map<string, { id: string; item: InstanceItem; geometry: Geometry }>>();

  /**
   * Add one assembly's contents.  `prefix` is "" at the top and `<carrier>/` inside; `carrier` the pose of the
   * instance that places them; `top` the top-level flexible instance (whose `inner` holds the places) and `path`
   * the ids from it down to here.
   */
  const level = (c: FlexChild, prefix: string, carrier: Pose | null, top: InstanceItem | null, path: string, trail: readonly string[]): void => {
    const here = (id: string): string => prefix + id;
    const innerOf = (id: string): Transform | null => (top && top.inner && typeof top.inner === "object" ? t12((top.inner as JsonObject)[path + id]) : null);
    const valuesOf = (id: string): { [k: string]: number } | undefined => { const v = top && top.innerValues && typeof top.innerValues === "object" ? (top.innerValues as JsonObject)[path + id] : undefined; return v && typeof v === "object" && !Array.isArray(v) ? (v as { [k: string]: number }) : undefined; };
    const flexible = c.extras?.flexible;
    const fixedOnes: InstanceItem[] = [];
    for (const i of c.instances) {
      const id = here(i.id);
      let item: InstanceItem = i;
      if (prefix) {
        // a part inside: free to move in the parent, where the parent's `inner` or its own document puts it
        const local = innerOf(i.id) || storedTransform(i);
        const at = poses?.get(id) || compose(carrier!, poseOf(local));
        item = { ...i, id, transform: transformOf(at) };
        delete (item as JsonObject).fixed;
        if (typeof i.pattern === "string") (item as JsonObject).pattern = here(i.pattern);
        if (typeof i.seed === "string") (item as JsonObject).seed = here(i.seed);
        if (i.fixed && !i.suppressed) fixedOnes.push(i);
      }
      outI.push(item);
      geo.set(id, { item: i, geometry: c.geometry });
      const child = isFlexible(i) && !i.suppressed && !trail.includes(i.source.docId) && flexible ? flexible(i) : null;
      if (!child) continue;
      opened.add(id);
      const map = new Map<string, { id: string; item: InstanceItem; geometry: Geometry }>();
      for (const x of child.instances) map.set(x.id, { id: id + SEP + x.id, item: x, geometry: child.geometry });
      inside.set(id, map);
      const pose = poses?.get(id) || poseOf(storedTransform(item));
      level(child, id + SEP, pose, top || i, top ? path + i.id + SEP : "", [...trail, i.source.docId]);
    }
    for (const x of c.connectors.values()) outC.set(here(x.id), prefix ? { ...x, id: here(x.id), instance: here(x.instance) } : x);
    for (const m of c.mates) {
      if (!prefix) { outM.push(m); continue; }
      const end = (e: MateConnector): MateConnector => ({ ...e, instance: here(e.instance), ...(typeof e.connector === "string" ? { connector: here(e.connector) } : {}) });
      const copy: MateItem = { ...m, id: here(m.id), a: end(m.a), b: end(m.b) };
      const kept = valuesOf(m.id);
      if (kept) copy.values = kept;
      outM.push(copy);
    }
    for (const r of c.extras?.relations || []) relations.push(prefix ? { ...r, id: here(r.id), a: { ...r.a, mate: here(r.a.mate) }, b: { ...r.b, mate: here(r.b.mate) } } : r);
    for (const p of c.extras?.patterns || []) patterns.push(prefix ? { ...p, id: here(p.id), seeds: p.seeds.map(here), frames: Object.fromEntries(Object.entries(p.frames).map(([k, v]) => [here(k), v])) } : p);
    for (const g of c.extras?.rigids || []) rigids.push(prefix ? { ...g, id: here(g.id), instances: g.instances.map(here), places: Object.fromEntries(Object.entries(g.places).map(([k, v]) => [here(k), v])) } : g);
    if (prefix) {
      // what is fixed inside is held to the instance's own placement; with nothing fixed, the first part is
      const hold = fixedOnes.length ? fixedOnes : c.instances.filter((i) => !i.suppressed).slice(0, 1);
      const carrierId = prefix.slice(0, -1), places: { [id: string]: number[] } = { [carrierId]: IDENTITY.slice() };
      for (const i of hold) places[here(i.id)] = storedTransform(i);
      const owner = outI.find((i) => i.id === carrierId);
      if (hold.length) rigids.push({ id: "flex:" + carrierId, type: "rigid", name: `${owner ? owner.name : "sub-assembly"} (what is fixed inside it)`, order: "", instances: [carrierId, ...hold.map((i) => here(i.id))], places });
    }
  };
  level({ instances, mates, connectors, extras, geometry }, "", null, null, "", []);

  // a mate (or an explicit connector) of the parent on a flexible instance is on the part inside that it names
  const lower = (instance: string, ref: GeomRef | undefined): { instance: string; ref: GeomRef } | null => {
    let at = instance, r = ref, moved = false;
    for (;;) {
      const map = inside.get(at);
      if (!map || !r) break;
      const body = typeof r.body === "string" ? r.body : "";
      const cut = body.indexOf(SEP), head = cut < 0 ? "" : body.slice(0, cut);
      let hit = head ? map.get(head) : undefined, next: GeomRef | null = hit ? ({ ...r, body: body.slice(cut + 1) } as GeomRef) : null;
      if (!hit) for (const x of map.values()) { if (x.geometry.frame(x.item, r)) { hit = x; next = r; break; } }   // a name alone: the part that has it
      if (!hit || !next) break;
      at = hit.id; r = next; moved = true;
    }
    return moved && r ? { instance: at, ref: r } : null;
  };
  for (const [id, c] of Array.from(outC)) { const to = lower(c.instance, c.ref); if (to) outC.set(id, { ...c, instance: to.instance, ref: to.ref }); }
  const finalMates = outM.map((m) => {
    const end = (e: MateConnector): MateConnector => {
      if (!e || typeof e.instance !== "string") return e;
      const explicit = typeof e.connector === "string" ? outC.get(e.connector) : undefined;
      if (explicit) return explicit.instance !== e.instance ? { ...e, instance: explicit.instance } : e;
      const to = lower(e.instance, e.ref);
      if (!to) return e;
      const out: MateConnector = { ...e, instance: to.instance, ref: to.ref };
      if (e.ref2) { const two = lower(e.instance, e.ref2); if (two && two.instance === to.instance) out.ref2 = two.ref; }
      return out;
    };
    const a = end(m.a), b = end(m.b);
    return a === m.a && b === m.b ? m : { ...m, a, b };
  });
  const flat: Geometry = {
    frame: (i, ref) => { const g = geo.get(i.id); return g ? g.geometry.frame(g.item, ref) : geometry.frame(i, ref); },
    centre: (i) => { const g = geo.get(i.id); const src = g ? g.geometry : geometry; return src.centre ? src.centre(g ? g.item : i) : null; },
  };
  return { instances: outI, mates: finalMates, connectors: outC, geometry: flat, extras: { relations, patterns, rigids }, opened };
}

// ---------------------------------------------------------------- what the solver found, kept in the parent

/** Where the parts inside each flexible instance stand, from solved placements keyed as the problem's bodies are. */
export function innerPlacements(instances: readonly InstanceItem[], solved: ReadonlyMap<string, readonly number[] | Pose>): Map<string, { [path: string]: number[] }> {
  const pose = (v: readonly number[] | Pose): Pose => (Array.isArray(v) ? poseOf(v as number[]) : (v as Pose));
  const out = new Map<string, { [path: string]: number[] }>();
  for (const i of instances) {
    if (!isFlexible(i)) continue;
    const mine: { [path: string]: number[] } = {}, lead = i.id + SEP;
    for (const [id, v] of solved) {
      if (!id.startsWith(lead)) continue;
      const cut = id.lastIndexOf(SEP), carrier = solved.get(id.slice(0, cut));
      if (!carrier) continue;
      mine[id.slice(lead.length)] = transformOf(compose(inverse(pose(carrier)), pose(v))).map(clean);
    }
    if (Object.keys(mine).length) out.set(i.id, mine);
  }
  return out;
}

/** The changes that keep the solved places of the parts inside flexible instances (and their mates' values) in the parent. */
export function setInner(doc: ItemDoc, solved: ReadonlyMap<string, readonly number[] | Pose>, values?: ReadonlyMap<string, { [key: string]: number }>, eps = 1e-9): ItemChange[] {
  const out: ItemChange[] = [], all = instancesOf(doc), places = innerPlacements(all, solved);
  for (const i of all) {
    if (!isFlexible(i)) continue;
    const next = { ...i } as InstanceItem & JsonObject, lead = i.id + SEP;
    const inner = places.get(i.id);
    if (inner) {
      const was = (i.inner && typeof i.inner === "object" ? i.inner : {}) as { [k: string]: number[] };
      const same = Object.keys(inner).length === Object.keys(was).length && Object.keys(inner).every((k) => Array.isArray(was[k]) && was[k].length === 12 && inner[k].every((v, n) => Math.abs(v - was[k][n]) <= eps));
      if (!same) next.inner = inner;
    }
    if (values) {
      const v: { [path: string]: { [key: string]: number } } = {};
      for (const [id, x] of values) if (id.startsWith(lead)) { const r: { [key: string]: number } = {}; for (const k of Object.keys(x)) r[k] = Math.round(x[k] * 1e6) / 1e6 || 0; v[id.slice(lead.length)] = r; }
      if (Object.keys(v).length && stableJson(v) !== stableJson(i.innerValues)) next.innerValues = v;
    }
    const c = modifiedChange(i, next);
    if (c) out.push(c);
  }
  return out;
}

/** Make an instance of a sub-assembly flexible or rigid.  Rigid again forgets where its parts stood here. */
export function setFlexible(doc: ItemDoc, id: string, on: boolean): ItemChange[] {
  const i = doc.items.get(id);
  if (!isInstance(i) || i.source.kind !== "assembly") return [];
  const next = { ...i } as InstanceItem & JsonObject;
  if (on) next.flexible = true; else { delete next.flexible; delete next.inner; delete next.innerValues; }
  const c = modifiedChange(i, next);
  return c ? [c] : [];
}

/**
 * Where a piece of a sub-assembly instance stands in the instance's own space, with the places a flexible
 * instance keeps for its parts.  `pieceId` is `<instance inside>/<piece>` (deeper: more ids in front) and `local`
 * the piece's place as the rigid sub-assembly gives it.  What the viewport, the scene of the tool host and the
 * analysis tools place a flexible instance's pieces by; a rigid instance gets `local` back.
 */
export function flexibleLocal(instance: InstanceItem, pieceId: string, local: readonly number[] | null, docOf: (docId: string) => ItemDoc | null): Transform | null {
  if (!isFlexible(instance) || !instance.inner || typeof instance.inner !== "object") return local ? (local.slice() as Transform) : null;
  const inner = instance.inner as JsonObject, segs = pieceId.split(SEP);
  let doc = docOf(instance.source.docId), stored: Transform = IDENTITY.slice() as Transform, now: Transform = IDENTITY.slice() as Transform, path = "", open = true, changed = false;
  for (let k = 0; k < segs.length - 1 && doc; k++) {
    const item = doc.items.get(segs[k]);
    if (!isInstance(item)) break;
    const s = storedTransform(item), kept = open ? t12(inner[path + segs[k]]) : null;
    if (kept) changed = true;
    stored = multiply(stored, s); now = multiply(now, kept || s);
    if (item.source.kind !== "assembly") break;
    open = open && isFlexible(item); path += segs[k] + SEP; doc = docOf(item.source.docId);
  }
  if (!changed) return local ? (local.slice() as Transform) : null;
  return multiply(multiply(now, invT(stored)), (local || IDENTITY) as Transform);
}

/**
 * Where each piece of an instance stands in the assembly: the instance's placement times the piece's place in
 * its source, which for a flexible sub-assembly is the one this assembly keeps for it (`flexibleLocal`).  `place`
 * is the instance's placement as solved, `pieces` its source's pieces (their `transform` in the source's own
 * space, null: where the mesh is).  What interference and mass place solids by, so a hinge left open in the
 * parent is checked and weighed open.
 */
export function placedPieces(instance: InstanceItem, place: readonly number[], pieces: readonly { id: string; transform: readonly number[] | null }[], docOf: (docId: string) => ItemDoc | null): Transform[] {
  const flex = isFlexible(instance);
  return pieces.map((p) => {
    const local = flex ? flexibleLocal(instance, p.id, p.transform, docOf) : p.transform;
    return local ? multiply(place as Transform, local as Transform) : (place.slice() as Transform);
  });
}

// ---------------------------------------------------------------- restructuring

export interface Dissolved { changes: ItemChange[]; items: InstanceItem[]; /** the mates of the parent that could not be re-pointed (their geometry names no part inside) */ lost: string[] }

/**
 * Dissolve a sub-assembly instance: the parts inside it become instances of this assembly where they stand, its
 * mates, connectors, relations, groups and patterns come with them, and the mates that were on the instance now
 * name the part inside they were on.  What was fixed inside is fixed when the instance was, and grouped otherwise.
 */
export function dissolveSubassembly(doc: ItemDoc, id: string, child: ItemDoc): Dissolved | null {
  const inst = doc.items.get(id);
  if (!isInstance(inst) || inst.source.kind !== "assembly") return null;
  const place = storedTransform(inst), inner = (isFlexible(inst) && inst.inner && typeof inst.inner === "object" ? inst.inner : {}) as JsonObject;
  const ids = new Map<string, string>(), fresh = (old: string): string => { let n = ids.get(old); if (!n) { n = newId(); ids.set(old, n); } return n; };
  const changes: ItemChange[] = [], items: InstanceItem[] = [], lost: string[] = [];
  const names = instancesOf(doc).filter((i) => i.id !== id).map((i) => i.name);
  let order: string | null = inst.order;
  const after = instancesOf(doc).find((i) => i.order > inst.order)?.order || null;
  const fixedInside: string[] = [];
  for (const c of instancesOf(child)) {
    order = orderBetween(order, after);
    const name = freeName(names, c.name); names.push(name);
    const item = { ...c, id: fresh(c.id), name, order, transform: multiply(place, t12(inner[c.id]) || storedTransform(c)).map(clean) } as InstanceItem & JsonObject;
    delete item.fixed; delete item.group;
    if (typeof c.pattern === "string") item.pattern = fresh(c.pattern);
    if (typeof c.seed === "string") item.seed = fresh(c.seed);
    if (inst.suppressed) item.suppressed = true;
    if (typeof inst.group === "string") item.group = inst.group;
    if (c.fixed) { fixedInside.push(item.id); if (inst.fixed) item.fixed = true; }
    items.push(item); changes.push(addedChange(item));
  }
  const end = (e: MateConnector): MateConnector => ({ ...e, instance: fresh(e.instance), ...(typeof e.connector === "string" ? { connector: fresh(e.connector) } : {}) });
  let mateOrder = matesOf(doc).slice(-1)[0]?.order || null;
  const mateNames = matesOf(doc).map((m) => m.name);
  for (const m of matesOf(child)) { mateOrder = orderBetween(mateOrder, null); const name = freeName(mateNames, m.name); mateNames.push(name); const kept = isFlexible(inst) && inst.innerValues && typeof inst.innerValues === "object" ? (inst.innerValues as JsonObject)[m.id] : undefined; changes.push(addedChange({ ...m, id: fresh(m.id), name, order: mateOrder, a: end(m.a), b: end(m.b), ...(kept && typeof kept === "object" ? { values: kept } : {}) } as Item)); }
  for (const c of connectorsOf(child)) changes.push(addedChange({ ...c, id: fresh(c.id), instance: fresh(c.instance) }));
  for (const r of relationsOf(child)) changes.push(addedChange({ ...r, id: fresh(r.id), a: { ...r.a, mate: fresh(r.a.mate) }, b: { ...r.b, mate: fresh(r.b.mate) } }));
  for (const p of patternsOf(child)) changes.push(addedChange({ ...p, id: fresh(p.id), seeds: p.seeds.map(fresh), frames: Object.fromEntries(Object.entries(p.frames).map(([k, v]) => [fresh(k), v])) }));
  for (const g of rigidsOf(child)) changes.push(addedChange({ ...g, id: fresh(g.id), instances: g.instances.map(fresh), places: Object.fromEntries(Object.entries(g.places).map(([k, v]) => [fresh(k), v])) }));
  // what was fixed inside moved as one with the instance: it still does
  if (!inst.fixed && fixedInside.length > 1) {
    const first = items.find((i) => i.id === fixedInside[0])!, back = invT(first.transform), places: { [k: string]: number[] } = {};
    for (const k of fixedInside) places[k] = multiply(back, items.find((i) => i.id === k)!.transform as Transform).map(clean);
    changes.push(addedChange({ id: newId(), type: "rigid", name: freeName(rigidsOf(doc).map((g) => g.name), inst.name), order: orderBetween(rigidsOf(doc).slice(-1)[0]?.order || null, null), instances: fixedInside, places } as Item));
  }
  // the parent's mates, connectors, groups and saved places that named the instance
  const point = (instance: string, ref: GeomRef | undefined): { instance: string; ref: GeomRef } | null => {
    const body = ref && typeof ref.body === "string" ? ref.body : "", cut = body.indexOf(SEP);
    if (instance !== id || !ref) return null;
    const to = cut > 0 ? ids.get(body.slice(0, cut)) : undefined;
    return to ? { instance: to, ref: { ...ref, body: body.slice(cut + 1) } as GeomRef } : null;
  };
  const movedConnectors = new Map<string, string>();
  for (const c of connectorsOf(doc)) {
    if (c.instance !== id) continue;
    const to = point(c.instance, c.ref);
    if (to) { const ch = modifiedChange(c, { ...c, instance: to.instance, ref: to.ref }); if (ch) changes.push(ch); movedConnectors.set(c.id, to.instance); }
    else changes.push(removedChange(c));
  }
  for (const m of matesOf(doc)) {
    if (m.a.instance !== id && m.b.instance !== id) continue;
    let ok = true;
    const re = (e: MateConnector): MateConnector => {
      if (e.instance !== id) return e;
      if (typeof e.connector === "string") { const to = movedConnectors.get(e.connector); if (!to) { ok = false; return e; } const p = point(id, e.ref); return { ...e, instance: to, ...(p ? { ref: p.ref } : {}) }; }
      const to = point(id, e.ref);
      if (!to) { ok = false; return e; }
      const out: MateConnector = { ...e, instance: to.instance, ref: to.ref };
      if (e.ref2) { const two = point(id, e.ref2); if (two && two.instance === to.instance) out.ref2 = two.ref; else ok = false; }
      return out;
    };
    const a = re(m.a), b = re(m.b);
    if (!ok || a.instance === b.instance) { lost.push(m.name); changes.push(removedChange(m)); for (const r of relationsOf(doc)) if (r.a.mate === m.id || r.b.mate === m.id) changes.push(removedChange(r)); continue; }
    const ch = modifiedChange(m, { ...m, a, b }); if (ch) changes.push(ch);
  }
  for (const g of rigidsOf(doc)) {
    if (!g.instances.includes(id) || !Array.isArray(g.places[id])) continue;
    // the group held the instance: it now holds every part that was inside it
    const at = g.places[id] as Transform, places = { ...g.places }; delete places[id];
    for (const i of items) places[i.id] = multiply(at, multiply(invT(place), i.transform as Transform)).map(clean);
    const ch = modifiedChange(g, { ...g, instances: [...g.instances.filter((x) => x !== id), ...items.map((i) => i.id)], places }); if (ch) changes.push(ch);
  }
  for (const i of instancesOf(doc)) if (i.seed === id && typeof i.pattern === "string") { const o = { ...i } as JsonObject; delete o.pattern; delete o.seed; delete o.index; const ch = modifiedChange(i, o as Item); if (ch) changes.push(ch); }
  for (const p of patternsOf(doc)) if (p.seeds.includes(id)) { const seeds = p.seeds.filter((s) => s !== id); if (!seeds.length) changes.push(removedChange(p)); else { const frames = { ...p.frames }; delete frames[id]; const ch = modifiedChange(p, { ...p, seeds, frames }); if (ch) changes.push(ch); } }
  for (const x of doc.items.values()) {
    if (x.type === "position" && x.transforms && typeof x.transforms === "object" && id in (x.transforms as JsonObject)) changes.push({ id: x.id, kind: "MODIFIED", typeName: "position", props: [{ path: ["transforms", id], del: true }] });
    if (x.type === "explode" && x.offsets && typeof x.offsets === "object" && id in (x.offsets as JsonObject)) changes.push({ id: x.id, kind: "MODIFIED", typeName: "explode", props: [{ path: ["offsets", id], del: true }] });
  }
  // the motion studies: a mate that was inside is now one of this assembly's, the instance is now its parts
  const removed = new Set(changes.filter((c) => c.kind === "REMOVED").map((c) => c.id));
  changes.push(...followInMotions(doc, (x) => {
    if (x === id) return items.map((i) => i.id);
    if (!x.startsWith(id + SEP)) return removed.has(x) ? null : undefined;
    const [head, ...deeper] = x.slice(id.length + 1).split(SEP), to = ids.get(head);
    return to ? [to, ...deeper].join(SEP) : null;
  }));
  changes.push(removedChange(inst));
  return { changes, items, lost };
}

export interface NewSubassembly {
  /** the items of the new assembly document, besides its "assembly" head item */
  items: Item[];
  /** the changes to this assembly once the new document has an id */
  changes(docId: string): ItemChange[];
  /** the id the new instance will have */
  instance: string;
  /** true when mates between the moved instances (or inside a flexible one of them) left them freedoms: the new instance is then flexible */
  flexible: boolean;
}

/**
 * Move instances into a new sub-assembly: they, the mates between them, their connectors, groups, relations and
 * patterns go to a new document with the places they have (so the new instance stands at the identity), and the
 * mates to the rest of the assembly now name the new instance and the piece inside it.  The first moved instance
 * that is fixed stays fixed inside; with none, the first is.  The new instance is flexible when mates went with
 * the parts, so what could move still can.
 */
export function moveToSubassembly(doc: ItemDoc, ids: readonly string[], name?: string): NewSubassembly | null {
  const moving = instancesOf(doc).filter((i) => ids.includes(i.id));
  if (!moving.length) return null;
  const set = new Set(moving.map((i) => i.id));
  // a pattern goes whole or its copies become plain
  const patterns = patternsOf(doc).filter((p) => p.seeds.every((s) => set.has(s)) && instancesOf(doc).filter((i) => i.pattern === p.id).every((i) => set.has(i.id)));
  const patternIds = new Set(patterns.map((p) => p.id));
  const items: Item[] = [], gone: Item[] = [];
  const anyFixed = moving.some((i) => i.fixed);
  moving.forEach((i, n) => {
    const o = { ...i } as InstanceItem & JsonObject;
    delete o.group;
    if (typeof o.pattern === "string" && !patternIds.has(o.pattern)) { delete o.pattern; delete o.seed; delete o.index; }
    if (anyFixed ? i.fixed : n === 0) o.fixed = true; else delete o.fixed;
    items.push(o);
  });
  const innerMates = matesOf(doc).filter((m) => set.has(m.a.instance) && set.has(m.b.instance));
  const mateIds = new Set(innerMates.map((m) => m.id));
  items.push(...innerMates); gone.push(...innerMates);
  const conns = connectorsOf(doc).filter((c) => set.has(c.instance));
  const usedOutside = new Set<string>();
  for (const m of matesOf(doc)) if (!mateIds.has(m.id)) for (const e of [m.a, m.b]) if (typeof e.connector === "string") usedOutside.add(e.connector);
  for (const c of conns) if (!usedOutside.has(c.id)) { items.push(c); gone.push(c); }
  for (const r of relationsOf(doc)) if (mateIds.has(r.a.mate) && mateIds.has(r.b.mate)) { items.push(r); gone.push(r); }
  for (const g of rigidsOf(doc)) if (g.instances.every((x) => set.has(x))) { items.push(g); gone.push(g); }
  for (const p of patterns) { items.push(p); gone.push(p); }
  const instance = newId();
  const flexible = innerMates.length > 0 || moving.some(isFlexible);
  return {
    items, instance, flexible,
    changes(docId: string): ItemChange[] {
      const out: ItemChange[] = [];
      const first = moving[0];
      const item = { id: instance, type: "instance", name: freeName(instancesOf(doc).filter((i) => !set.has(i.id)).map((i) => i.name), name || "Sub-assembly"), order: first.order, source: { kind: "assembly", docId }, transform: IDENTITY.slice() } as InstanceItem & JsonObject;
      if (anyFixed) item.fixed = true;
      if (flexible) item.flexible = true;
      if (typeof first.group === "string") item.group = first.group;
      out.push(addedChange(item));
      const re = (e: MateConnector): MateConnector => {
        if (!set.has(e.instance)) return e;
        const o: MateConnector = { ...e, instance, ref: { ...e.ref, body: e.instance + SEP + String(e.ref.body ?? "") } as GeomRef };
        if (e.ref2) o.ref2 = { ...e.ref2, body: e.instance + SEP + String(e.ref2.body ?? "") } as GeomRef;
        return o;
      };
      for (const m of matesOf(doc)) { if (mateIds.has(m.id)) continue; const a = re(m.a), b = re(m.b); const c = a === m.a && b === m.b ? null : modifiedChange(m, { ...m, a, b }); if (c) out.push(c); }
      for (const c of conns) if (usedOutside.has(c.id)) { const ch = modifiedChange(c, { ...c, instance, ref: { ...c.ref, body: c.instance + SEP + String(c.ref.body ?? "") } as GeomRef }); if (ch) out.push(ch); }
      // what held a moved instance from outside and cannot follow it inside
      for (const r of relationsOf(doc)) if (!gone.includes(r) && (mateIds.has(r.a.mate) || mateIds.has(r.b.mate))) out.push(removedChange(r));
      for (const g of rigidsOf(doc)) {
        if (gone.includes(g) || !g.instances.some((x) => set.has(x))) continue;
        const keep = g.instances.filter((x) => !set.has(x)), anchor = g.instances.find((x) => set.has(x))!;
        // the group keeps the new instance where the first moved part was: its place is that part's, undone by the part's own
        const at = t12(g.places[anchor]), was = moving.find((i) => i.id === anchor)!;
        const places = Object.fromEntries(Object.entries(g.places).filter(([k]) => !set.has(k)));
        if (at) places[instance] = multiply(at, invT(storedTransform(was))).map(clean);
        if (keep.length + (at ? 1 : 0) < 2) out.push(removedChange(g));
        else { const ch = modifiedChange(g, { ...g, instances: [...keep, ...(at ? [instance] : [])], places }); if (ch) out.push(ch); }
      }
      for (const p of patternsOf(doc)) {
        if (patternIds.has(p.id)) continue;
        if (p.seeds.some((s) => set.has(s))) { const seeds = p.seeds.filter((s) => !set.has(s)); if (!seeds.length) out.push(removedChange(p)); else { const frames = { ...p.frames }; for (const k of Object.keys(frames)) if (set.has(k)) delete frames[k]; const ch = modifiedChange(p, { ...p, seeds, frames }); if (ch) out.push(ch); } }
      }
      for (const i of instancesOf(doc)) if (!set.has(i.id) && typeof i.seed === "string" && set.has(i.seed)) { const o = { ...i } as JsonObject; delete o.pattern; delete o.seed; delete o.index; const ch = modifiedChange(i, o as Item); if (ch) out.push(ch); }
      for (const x of doc.items.values()) {
        if (x.type === "position" && x.transforms && typeof x.transforms === "object") { const props = Object.keys(x.transforms as JsonObject).filter((k) => set.has(k)).map((k) => ({ path: ["transforms", k], del: true })); if (props.length) out.push({ id: x.id, kind: "MODIFIED", typeName: "position", props }); }
        if (x.type === "explode" && x.offsets && typeof x.offsets === "object") { const props = Object.keys(x.offsets as JsonObject).filter((k) => set.has(k)).map((k) => ({ path: ["offsets", k], del: true })); if (props.length) out.push({ id: x.id, kind: "MODIFIED", typeName: "explode", props }); }
      }
      // the motion studies drive the mates that went inside by their path through the new instance
      out.push(...followInMotions(doc, (x) => (set.has(x) ? instance : mateIds.has(x) || set.has(x.split(SEP)[0]) ? instance + SEP + x : undefined)));
      for (const g of gone) out.push(removedChange(g));
      for (const i of moving) out.push(removedChange(i));
      return out;
    },
  };
}
