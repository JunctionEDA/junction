// display.ts — how an assembly is LOOKED AT: what one person hides for themselves, the display states and named
// views kept in the document, exploded views in steps, and named positions as a table of mate values.
// Every item type and key here is optional and is ignored, and kept, by a reader that does not know it:
//
//   display   a named display state: { id, type: "display", name, order, hidden: [instance ids],
//             transparent: [instance ids], isolated?: [instance ids] }
//             A person APPLIES one to their own view; it hides nothing for anyone else.
//   view      a named view: { id, type: "view", name, order, camera: { position, target, up, ortho?, zoom?, fov? },
//             section?: { origin, normal, flip? }, display?: <display id>, explode?: <explode id> }
//   explode   (document/extras.ts) may also carry `steps`, in order:
//             { name?, instances: [ids], move?: [dx, dy, dz], turn?: { axis: [x, y, z], about: [x, y, z], angle } }
//             and `lines: true` (draw each part's path).  `offsets` stays what a reader without steps shows.
//   position  (document/edits.ts) may also carry `values`: { <mate id>: { angle: 30, … } }: the position is then
//             REACHED BY DRIVING THE MATES to these numbers, which still means something after a part changes.
//
// What one person hides is NOT in the document (`ViewState` below, kept by the editor per assembly and person),
// so a viewer can hide a cover to look inside and nobody else loses it.  The document keeps `suppressed` (the
// part is not there for anyone) and, for readers that predate this, an instance's `hidden`.
import { addedChange, byOrder, modifiedChange, newId, orderBetween, type Item, type ItemChange, type ItemDoc, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import type { Vec3 } from "../../mechanical/api";
import { numberedName, type PositionItem } from "./edits";
import type { ExplodeItem } from "./extras";
import { instancesOf, isInstance, type InstanceItem } from "./format";
import { add, compose, poseOf, qaxis, qrot, sub, transformOf, unit, type Pose } from "../solver/math";

const vec = (v: unknown): Vec3 | null => (Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number" && Number.isFinite(x)) ? [v[0] as number, v[1] as number, v[2] as number] : null);
function ofType<T extends Item & { order?: string }>(doc: ItemDoc, test: (i: Item | undefined) => i is T): T[] { const out: T[] = []; for (const i of doc.items.values()) if (test(i)) out.push(i); return byOrder(out as (T & { id: string })[]); }
const last = (items: { order?: string }[]): string | null => (items.length ? items[items.length - 1].order || null : null);
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

// ---------------------------------------------------------------- one person's view
/** What one person sees differently from the document: never stored in it. */
export interface ViewState { hidden: string[]; transparent: string[]; /** when not empty, only these are shown */ isolated: string[] }
export const emptyView = (): ViewState => ({ hidden: [], transparent: [], isolated: [] });

export type Shown = "shown" | "hidden" | "transparent";
/** How each instance is drawn for a person: the document's `suppressed` and old `hidden` first, then their own view. */
export function visibility(instances: readonly InstanceItem[], view: ViewState): Map<string, Shown> {
  const out = new Map<string, Shown>(), hid = new Set(view.hidden), clear = new Set(view.transparent), only = new Set(view.isolated.filter((id) => instances.some((i) => i.id === id)));
  for (const i of instances) {
    if (i.suppressed) continue;
    out.set(i.id, i.hidden || hid.has(i.id) || (only.size > 0 && !only.has(i.id)) ? "hidden" : clear.has(i.id) ? "transparent" : "shown");
  }
  return out;
}
const without = (list: readonly string[], gone: readonly string[]): string[] => list.filter((x) => !gone.includes(x));
const withAll = (list: readonly string[], more: readonly string[]): string[] => Array.from(new Set([...list, ...more]));
export const hideIn = (v: ViewState, list: readonly string[], on = true): ViewState => ({ ...v, hidden: on ? withAll(v.hidden, list) : without(v.hidden, list) });
export const transparentIn = (v: ViewState, list: readonly string[], on = true): ViewState => ({ ...v, transparent: on ? withAll(v.transparent, list) : without(v.transparent, list) });
/** Isolate: only these are shown ([] ends it). */
export const isolateIn = (v: ViewState, list: readonly string[]): ViewState => ({ ...v, isolated: list.slice() });
/** Hide other instances: everything but these is hidden (unlike Isolate it stays until shown again). */
export const hideOthers = (v: ViewState, all: readonly InstanceItem[], keep: readonly string[]): ViewState => ({ ...v, hidden: withAll(v.hidden, all.filter((i) => !keep.includes(i.id)).map((i) => i.id)) });
export const showAll = (): ViewState => emptyView();

/** A person's view of one assembly, kept outside the document (the browser's storage; anything with get and set). */
export interface ViewStore { getItem(key: string): string | null; setItem(key: string, value: string): void }
const viewKey = (docId: string): string => `junction.asm.view.${docId}`;
export function loadView(store: ViewStore | null | undefined, docId: string): ViewState {
  try { const raw = store?.getItem(viewKey(docId)); if (!raw) return emptyView(); const o = JSON.parse(raw); return { hidden: ids(o.hidden), transparent: ids(o.transparent), isolated: ids(o.isolated) }; } catch { return emptyView(); }
}
export function saveView(store: ViewStore | null | undefined, docId: string, v: ViewState): void {
  try { store?.setItem(viewKey(docId), JSON.stringify(v)); } catch { /* storage is full or off: the view lasts as long as the page */ }
}

// ---------------------------------------------------------------- display states
export interface DisplayItem extends Item { type: "display"; name: string; order: string; hidden: string[]; transparent: string[]; isolated?: string[] }
export const isDisplay = (i: Item | undefined): i is DisplayItem => !!i && i.type === "display" && Array.isArray(i.hidden);
export const displaysOf = (doc: ItemDoc): DisplayItem[] => ofType(doc, isDisplay);
/** Keep a person's view as a named display state of the document. */
export function addDisplay(doc: ItemDoc, v: ViewState, name?: string): { changes: ItemChange[]; item: DisplayItem } {
  const all = displaysOf(doc), there = (list: string[]) => list.filter((id) => isInstance(doc.items.get(id)));
  const item: DisplayItem = { id: newId(), type: "display", name: name || numberedName(all.map((x) => x.name), "Display state"), order: orderBetween(last(all), null), hidden: there(v.hidden), transparent: there(v.transparent) };
  if (v.isolated.length) item.isolated = there(v.isolated);
  return { changes: [addedChange(item)], item };
}
export function updateDisplay(doc: ItemDoc, id: string, v: ViewState): ItemChange[] {
  const d = doc.items.get(id);
  if (!isDisplay(d)) return [];
  const next = { ...d, hidden: v.hidden.slice(), transparent: v.transparent.slice() } as DisplayItem;
  if (v.isolated.length) next.isolated = v.isolated.slice(); else delete next.isolated;
  const c = modifiedChange(d, next);
  return c ? [c] : [];
}
/** A display state as the view a person gets by applying it (a commit is not needed: it changes only their view). */
export const viewOfDisplay = (d: DisplayItem): ViewState => ({ hidden: ids(d.hidden), transparent: ids(d.transparent), isolated: ids(d.isolated) });

// ---------------------------------------------------------------- named views
export interface Camera extends JsonObject { position: number[]; target: number[]; up: number[]; ortho?: boolean; zoom?: number; fov?: number }
export interface SectionPlane extends JsonObject { origin: number[]; normal: number[]; flip?: boolean }
export interface ViewItem extends Item { type: "view"; name: string; order: string; camera: Camera; section?: SectionPlane; display?: string; explode?: string }
export const isView = (i: Item | undefined): i is ViewItem => !!i && i.type === "view" && !!i.camera && !!vec((i.camera as JsonObject).position) && !!vec((i.camera as JsonObject).target);
export const viewsOf = (doc: ItemDoc): ViewItem[] => ofType(doc, isView);
export function addView(doc: ItemDoc, v: { camera: Camera; section?: SectionPlane | null; display?: string; explode?: string; name?: string }): { changes: ItemChange[]; item: ViewItem } | null {
  const position = vec(v.camera?.position), target = vec(v.camera?.target), up = vec(v.camera?.up) || [0, 0, 1];
  if (!position || !target) return null;
  const all = viewsOf(doc), r = (n: number) => Math.round(n * 1e6) / 1e6;
  const camera: Camera = { position: position.map(r), target: target.map(r), up: up.map(r) };
  if (v.camera.ortho) camera.ortho = true;
  if (typeof v.camera.zoom === "number") camera.zoom = r(v.camera.zoom);
  if (typeof v.camera.fov === "number") camera.fov = r(v.camera.fov);
  const item: ViewItem = { id: newId(), type: "view", name: v.name || numberedName(all.map((x) => x.name), "View"), order: orderBetween(last(all), null), camera };
  const so = v.section ? vec(v.section.origin) : null, sn = v.section ? vec(v.section.normal) : null;
  if (so && sn) item.section = { origin: so.map(r), normal: unit(sn).map(r), ...(v.section!.flip ? { flip: true } : {}) };
  if (v.display) item.display = v.display;
  if (v.explode) item.explode = v.explode;
  return { changes: [addedChange(item)], item };
}

// ---------------------------------------------------------------- exploded views in steps
export interface ExplodeStep extends JsonObject { name?: string; instances: string[]; move?: number[]; turn?: { axis: number[]; about: number[]; angle: number } }
/** The steps of an exploded view, cleaned; one made before steps existed has none. */
export function explodeSteps(e: ExplodeItem): ExplodeStep[] {
  const raw = (e as JsonObject).steps;
  if (!Array.isArray(raw)) return [];
  const out: ExplodeStep[] = [];
  for (const s of raw as JsonObject[]) {
    if (!s || typeof s !== "object") continue;
    const step: ExplodeStep = { instances: ids(s.instances) };
    if (typeof s.name === "string" && s.name) step.name = s.name;
    const move = vec(s.move), t = s.turn as JsonObject | undefined, axis = t ? vec(t.axis) : null, about = t ? vec(t.about) : null;
    if (move) step.move = move;
    if (axis && typeof t!.angle === "number" && Number.isFinite(t!.angle)) step.turn = { axis, about: about || [0, 0, 0], angle: t!.angle as number };
    if (step.instances.length && (step.move || step.turn)) out.push(step);
  }
  return out;
}
/** One step applied to a placement, `t` of the way through it (0 … 1): the move, and the turn about its axis. */
function stepPose(p: Pose, s: ExplodeStep, t: number): Pose {
  let out = p;
  if (s.turn) { const q = qaxis(unit(s.turn.axis as Vec3), (s.turn.angle * t * Math.PI) / 180), about = s.turn.about as Vec3; out = compose({ p: sub(about, qrot(q, about)), q }, out); }
  if (s.move) out = { p: add(out.p, [s.move[0] * t, s.move[1] * t, s.move[2] * t]), q: out.q };
  return out;
}
/**
 * Where every instance stands `upTo` steps into an exploded view (2.5: two steps and half of the third; all of
 * them when absent), from the placements the assembly has.  An exploded view without steps moves each instance
 * by its offset, `upTo` then being 0 … 1.
 */
export function explodedPlacements(e: ExplodeItem, placements: ReadonlyMap<string, readonly number[]>, upTo?: number): Map<string, number[]> {
  const steps = explodeSteps(e), out = new Map<string, number[]>();
  if (!steps.length) {
    const k = upTo === undefined ? 1 : Math.max(0, Math.min(1, upTo));
    for (const [id, t] of placements) { const by = vec((e.offsets || {})[id]); const n = t.slice(); if (by) { n[3] += by[0] * k; n[7] += by[1] * k; n[11] += by[2] * k; } out.set(id, n); }
    return out;
  }
  const end = upTo === undefined ? steps.length : Math.max(0, Math.min(steps.length, upTo));
  for (const [id, t] of placements) {
    let p = poseOf(t);
    steps.forEach((s, n) => { const part = Math.max(0, Math.min(1, end - n)); if (part > 0 && s.instances.includes(id)) p = stepPose(p, s, part); });
    out.set(id, transformOf(p));
  }
  return out;
}
/** Explode lines: for each instance the points its origin (or `centres[id]`, in its own space) passes through, a step at a time. */
export function explodeLines(e: ExplodeItem, placements: ReadonlyMap<string, readonly number[]>, centres?: ReadonlyMap<string, Vec3>): { instance: string; points: Vec3[] }[] {
  const steps = explodeSteps(e), out: { instance: string; points: Vec3[] }[] = [];
  const at = (id: string, t: readonly number[]): Vec3 => { const c = centres?.get(id) || [0, 0, 0], p = poseOf(t); return add(p.p, qrot(p.q, c)); };
  for (const [id, t] of placements) {
    const points: Vec3[] = [at(id, t)];
    if (!steps.length) { const by = vec((e.offsets || {})[id]); if (by) points.push(add(points[0], by)); }
    else {
      let p = poseOf(t);
      for (const s of steps) {
        if (!s.instances.includes(id)) continue;
        // a turn is drawn as an arc of a few chords
        const parts = s.turn ? Math.max(2, Math.ceil(Math.abs(s.turn.angle) / 15)) : 1;
        for (let k = 1; k <= parts; k++) points.push(at(id, transformOf(stepPose(p, s, k / parts))));
        p = stepPose(p, s, 1);
      }
    }
    if (points.length > 1) out.push({ instance: id, points });
  }
  return out;
}
/** Set an exploded view's steps (and `offsets` to where they end, for readers without steps). */
export function setExplodeSteps(doc: ItemDoc, id: string, steps: readonly ExplodeStep[], lines?: boolean): ItemChange[] {
  const e = doc.items.get(id) as ExplodeItem | undefined;
  if (!e || e.type !== "explode") return [];
  const next = { ...e, steps: steps.map((s) => ({ ...s })) } as ExplodeItem & JsonObject;
  if (lines !== undefined) { if (lines) next.lines = true; else delete next.lines; }
  const placed = new Map(instancesOf(doc).map((i) => [i.id, i.transform]));
  const offsets: { [id: string]: number[] } = {};
  for (const [k, t] of explodedPlacements(next as ExplodeItem, placed)) { const was = placed.get(k)!, d = [t[3] - was[3], t[7] - was[7], t[11] - was[11]].map((x) => Math.round(x * 1e6) / 1e6); if (d.some((x) => Math.abs(x) > 1e-9)) offsets[k] = d; }
  next.offsets = offsets;
  const c = modifiedChange(e, next);
  return c ? [c] : [];
}

// ---------------------------------------------------------------- named positions as mate values
/** The table of a named position: each mate value it stores (empty for a position kept as placements only). */
export function positionValues(p: PositionItem): { mate: string; key: string; value: number }[] {
  const v = (p as JsonObject).values, out: { mate: string; key: string; value: number }[] = [];
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [mate, o] of Object.entries(v as JsonObject)) if (o && typeof o === "object" && !Array.isArray(o)) for (const [key, value] of Object.entries(o as JsonObject)) if (typeof value === "number" && Number.isFinite(value)) out.push({ mate, key, value });
  return out;
}
/** Write mate values into a named position (a value of null takes one out); the table a person edits. */
export function setPositionValues(doc: ItemDoc, id: string, patch: { [mate: string]: { [key: string]: number | null } }): ItemChange[] {
  const p = doc.items.get(id) as PositionItem | undefined;
  if (!p || p.type !== "position") return [];
  const values: { [mate: string]: { [key: string]: number } } = JSON.parse(JSON.stringify((p as JsonObject).values || {}));
  for (const [mate, o] of Object.entries(patch)) { const row = values[mate] || {}; for (const [k, v] of Object.entries(o)) { if (v === null) delete row[k]; else row[k] = Math.round(v * 1e6) / 1e6; } if (Object.keys(row).length) values[mate] = row; else delete values[mate]; }
  const c = modifiedChange(p, { ...p, values } as Item);
  return c ? [c] : [];
}
/**
 * The mate values on the way from one set to another, `t` of the way (0 … 1): what Animate drives between two
 * named positions.  Angles go straight from one number to the other (720 is two turns from 0).  A value only one
 * side has is held.
 */
export function blendValues(from: readonly { mate: string; key: string; value: number }[], to: readonly { mate: string; key: string; value: number }[], t: number): { mate: string; key: string; value: number }[] {
  const k = Math.max(0, Math.min(1, t)), start = new Map(from.map((v) => [v.mate + "\n" + v.key, v.value]));
  const out = to.map((v) => { const a = start.get(v.mate + "\n" + v.key); return { ...v, value: a === undefined ? v.value : a + (v.value - a) * k }; });
  for (const v of from) if (!to.some((x) => x.mate === v.mate && x.key === v.key)) out.push({ ...v });
  return out;
}
/** The values of an animation of one mate through its limits, or between two numbers: `frames` of them, there (and back when `reciprocate`). */
export function sweepValues(from: number, to: number, frames: number, reciprocate = false): number[] {
  const n = Math.max(2, Math.floor(frames)), out: number[] = [];
  for (let i = 0; i < n; i++) out.push(from + ((to - from) * i) / (n - 1));
  if (reciprocate) for (let i = n - 2; i >= 0; i--) out.push(out[i]);
  return out;
}
