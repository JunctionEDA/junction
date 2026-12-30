// motion.ts — a motion study: what of the assembly moves, and when, kept in the document under a name.
//
//   motion   { id, type: "motion", name, order,
//              duration: 4,                         seconds
//              repeat?: "loop" | "back",            how Play goes on at the end (absent: it stops there)
//              tracks: { "<track id>": track } }
//
//   track    { kind: "mate", order, …what it moves, keys: { "<key id>": { t, value, ease? } }, off?: true }
//
// A TRACK moves one thing through time.  `kind` names a track kind (tracks/<kind>.ts, core/track.ts); what it moves
// is said by the keys every kind shares, so that a delete, a copy and Move to sub-assembly can follow the ids
// without knowing the kinds:
//
//   mate, key    a value of a mate ("angle"); a mate inside a flexible sub-assembly is "<instance>/<mate>"
//   explode      a saved exploded view
//   instances    a list of instances
//
// A KEY is a value at a time, in seconds from the start.  Between two keys the value goes from the first to the
// second the way the SECOND one's `ease` says ("linear" when absent); before the first key and after the last the
// value is held.  `value` is whatever the kind keeps: a number for a mate, any JSON for others.
//
// Tracks and keys are maps by id, not lists: two people who add keys to one track, or tracks to one study, both
// keep theirs (shared/itemdoc merges by path).  A study changes nothing about where the assembly stands: the
// document's placements are where it is when no study is on screen.  Unknown kinds and keys are kept.
//
// Pure.  Playing one is model/motion.ts.
import { addedChange, byOrder, modifiedChange, newId, orderBetween, type Item, type ItemChange, type ItemDoc, type Json, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import { freeName, numberedName } from "./names";

export type Ease = "linear" | "smooth" | "in" | "out" | "hold";
/** The ways a value goes from the key before to a key, in the order a person is offered them. */
export const EASES: readonly { id: Ease; title: string; hint: string }[] = [
  { id: "linear", title: "Steady", hint: "The same speed all the way." },
  { id: "smooth", title: "Smooth", hint: "Starts and stops gently." },
  { id: "in", title: "Speed up", hint: "Starts gently, arrives at full speed." },
  { id: "out", title: "Slow down", hint: "Starts at full speed, stops gently." },
  { id: "hold", title: "Jump", hint: "Stays where it was, then is there at once." },
];
export const isEase = (v: unknown): v is Ease => EASES.some((e) => e.id === v);
/** How much of the way is done, `u` of the time through (both 0 … 1). */
export function eased(ease: Ease | undefined, u: number): number {
  const x = Math.max(0, Math.min(1, u));
  switch (ease) {
    case "smooth": return x * x * (3 - 2 * x);
    case "in": return x * x;
    case "out": return x * (2 - x);
    case "hold": return x < 1 ? 0 : 1;
    default: return x;
  }
}

export interface MotionKey extends JsonObject { t: number; value: Json; ease?: Ease }
export interface MotionTrack extends JsonObject {
  kind: string;
  order: string;
  keys: { [id: string]: MotionKey };
  /** muted: it is kept and does nothing */
  off?: boolean;
  /** what it moves: see the header */
  mate?: string; key?: string; explode?: string; instances?: string[];
}
export type Repeat = "loop" | "back";
export interface MotionItem extends Item {
  type: "motion";
  name: string;
  order: string;
  /** seconds */
  duration: number;
  repeat?: Repeat;
  tracks: { [id: string]: MotionTrack };
}

export const MAX_DURATION = 3600;
export const DEFAULT_DURATION = 4;
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
/** a time as it is stored: a thousandth of a second is as fine as anyone sets one */
export const tidyTime = (t: number): number => Math.max(0, Math.min(MAX_DURATION, Math.round(t * 1000) / 1000));

export const isMotion = (i: Item | undefined): i is MotionItem => !!i && i.type === "motion" && isObject(i.tracks);
export function motionsOf(doc: ItemDoc): MotionItem[] { const out: MotionItem[] = []; for (const i of doc.items.values()) if (isMotion(i)) out.push(i); return byOrder(out); }
export const durationOf = (m: MotionItem): number => (num(m.duration) && m.duration > 0 ? Math.min(MAX_DURATION, m.duration) : DEFAULT_DURATION);

/** A study's tracks in the order they stand, each with its id. */
export function tracksOf(m: MotionItem): { id: string; track: MotionTrack }[] {
  const all = Object.entries(m.tracks).filter((e): e is [string, MotionTrack] => isObject(e[1]) && typeof (e[1] as MotionTrack).kind === "string").map(([id, track]) => ({ id, track, order: typeof track.order === "string" ? track.order : "" }));
  return byOrder(all).map(({ id, track }) => ({ id, track }));
}
/** A track's keys in time order, each with its id (keys whose time is not a number are left out). */
export function keysOf(track: MotionTrack): { id: string; key: MotionKey }[] {
  const out = Object.entries(isObject(track.keys) ? track.keys : {}).filter((e): e is [string, MotionKey] => isObject(e[1]) && num((e[1] as MotionKey).t) && (e[1] as MotionKey).value !== undefined).map(([id, key]) => ({ id, key }));
  return out.sort((a, b) => a.key.t - b.key.t || (a.id < b.id ? -1 : 1));
}

/** Between two numbers: what a track's value does when its kind says nothing else. */
export const blendNumbers = (a: Json, b: Json, k: number): Json => (num(a) && num(b) ? a + (b - a) * k : k < 1 ? a : b);
/** A track's value at `t` seconds; undefined when it has no keys. */
export function trackValue(track: MotionTrack, t: number, blend: (a: Json, b: Json, k: number, track: MotionTrack) => Json = blendNumbers): Json | undefined {
  const keys = keysOf(track);
  if (!keys.length) return undefined;
  let before = keys[0].key;
  if (t <= before.t) return before.value;
  for (let i = 1; i < keys.length; i++) {
    const next = keys[i].key;
    if (t < next.t) { const k = eased(next.ease, (t - before.t) / (next.t - before.t)); return k <= 0 ? before.value : k >= 1 ? next.value : blend(before.value, next.value, k, track); }
    before = next;
  }
  return before.value;
}

// ---------------------------------------------------------------- edits, as item changes

const last = (items: { order?: string }[]): string | null => (items.length ? items[items.length - 1].order || null : null);
function modify(doc: ItemDoc, id: string, make: (m: MotionItem) => MotionItem): ItemChange[] {
  const m = doc.items.get(id);
  if (!isMotion(m)) return [];
  const c = modifiedChange(m, make({ ...m, tracks: { ...m.tracks } }));
  return c ? [c] : [];
}

export function addMotion(doc: ItemDoc, o: { name?: string; duration?: number; repeat?: Repeat } = {}): { changes: ItemChange[]; item: MotionItem } {
  const all = motionsOf(doc), names = all.map((m) => m.name);
  const item: MotionItem = { id: newId(), type: "motion", name: o.name ? freeName(names, o.name) : numberedName(names, "Motion study"), order: orderBetween(last(all), null), duration: num(o.duration) && o.duration > 0 ? tidyTime(o.duration) : DEFAULT_DURATION, tracks: {} };
  if (o.repeat) item.repeat = o.repeat;
  return { changes: [addedChange(item)], item };
}
/** Change a study's length or how it repeats (null: it stops at its end). */
export function updateMotion(doc: ItemDoc, id: string, patch: { duration?: number; repeat?: Repeat | null }): ItemChange[] {
  return modify(doc, id, (m) => {
    if (num(patch.duration) && patch.duration > 0) m.duration = Math.max(0.05, tidyTime(patch.duration));
    if (patch.repeat !== undefined) { if (patch.repeat) m.repeat = patch.repeat; else delete m.repeat; }
    return m;
  });
}
/** Another study with the same tracks and keys. */
export function copyMotion(doc: ItemDoc, id: string, name?: string): { changes: ItemChange[]; item: MotionItem } | null {
  const m = doc.items.get(id);
  if (!isMotion(m)) return null;
  const all = motionsOf(doc), at = all.findIndex((x) => x.id === id), names = all.map((x) => x.name);
  // "Motion study 1" is copied as "Motion study 2", "Opening" as "Opening 2"
  const called = name ? freeName(names, name) : / \d+$/.test(m.name) ? numberedName(names, m.name.replace(/ \d+$/, "")) : freeName(names, m.name);
  const item: MotionItem = { ...(JSON.parse(JSON.stringify(m)) as MotionItem), id: newId(), name: called, order: orderBetween(m.order, all[at + 1]?.order || null) };
  return { changes: [addedChange(item)], item };
}

/** What a new track moves, and its first keys: everything of a track but its place in the list. */
export interface NewTrack { track: Omit<MotionTrack, "order" | "keys"> & JsonObject; keys?: { t: number; value: Json; ease?: Ease }[] }
export function addTrack(doc: ItemDoc, id: string, made: NewTrack): { changes: ItemChange[]; track: string } {
  const track = newId();
  return {
    track,
    changes: modify(doc, id, (m) => {
      const keys: { [k: string]: MotionKey } = {};
      for (const k of made.keys || []) keys[newId()] = cleanKey(k);
      m.tracks[track] = { ...made.track, kind: String(made.track.kind), order: orderBetween(last(tracksOf(m).map((x) => x.track)), null), keys };
      return grown(m, made.keys || []);
    }),
  };
}
const cleanKey = (k: { t: number; value: Json; ease?: Ease }): MotionKey => ({ t: tidyTime(k.t), value: k.value, ...(k.ease && k.ease !== "linear" ? { ease: k.ease } : {}) });
/** A key past the end makes the study longer: what a person sets is played. */
const grown = (m: MotionItem, keys: readonly { t: number }[]): MotionItem => { const end = Math.max(0, ...keys.map((k) => tidyTime(k.t))); if (end > durationOf(m)) m.duration = end; return m; };

function modifyTrack(doc: ItemDoc, id: string, track: string, make: (t: MotionTrack, m: MotionItem) => MotionTrack | null): ItemChange[] {
  return modify(doc, id, (m) => {
    const t = m.tracks[track];
    if (!t) return m;
    const next = make({ ...t, keys: { ...t.keys } }, m);
    if (next) m.tracks[track] = next; else delete m.tracks[track];
    return m;
  });
}
export const removeTrack = (doc: ItemDoc, id: string, track: string): ItemChange[] => modifyTrack(doc, id, track, () => null);
export const muteTrack = (doc: ItemDoc, id: string, track: string, off: boolean): ItemChange[] => modifyTrack(doc, id, track, (t) => { if (off) t.off = true; else delete t.off; return t; });
/** Put a track before another one of its study (null: at the end). */
export function moveTrack(doc: ItemDoc, id: string, track: string, before: string | null): ItemChange[] {
  return modifyTrack(doc, id, track, (t, m) => {
    const rest = tracksOf(m).filter((x) => x.id !== track), at = before === null ? rest.length : rest.findIndex((x) => x.id === before);
    if (at < 0) return t;
    t.order = orderBetween(at > 0 ? rest[at - 1].track.order : null, at < rest.length ? rest[at].track.order : null);
    return t;
  });
}
/**
 * Add a key, or change one (`key`).  A new key at the time of one that is there takes its place, so a track never
 * has two values at one time.
 */
export function setKey(doc: ItemDoc, id: string, track: string, k: { key?: string; t?: number; value?: Json; ease?: Ease }): { changes: ItemChange[]; key: string } {
  let made = k.key || "";
  const changes = modify(doc, id, (m) => {
    const t = m.tracks[track];
    if (!t) return m;
    const keys = { ...t.keys }, old = k.key ? keys[k.key] : undefined;
    if (k.key && !old) return m;
    const at = tidyTime(num(k.t) ? k.t : old ? old.t : 0);
    const there = keysOf(t).find((x) => x.id !== k.key && Math.abs(x.key.t - at) < 5e-4);
    if (!made) made = there ? there.id : newId();
    else if (there) delete keys[there.id];
    const was = keys[made], value = k.value !== undefined ? k.value : was ? was.value : null;
    const next: MotionKey = { ...(was || {}), t: at, value };
    const ease = k.ease !== undefined ? k.ease : was?.ease;
    if (ease && ease !== "linear") next.ease = ease; else delete next.ease;
    keys[made] = next;
    m.tracks[track] = { ...t, keys };
    return grown(m, [next]);
  });
  return { changes, key: made };
}
export const removeKeys = (doc: ItemDoc, id: string, track: string, ids: readonly string[]): ItemChange[] => modifyTrack(doc, id, track, (t) => { for (const k of ids) delete t.keys[k]; return t; });
/**
 * Make a study last `duration` seconds with everything in it slower or faster in proportion (what dragging the end
 * of the timeline does; `updateMotion` alone leaves the keys where they are).
 */
export function stretchMotion(doc: ItemDoc, id: string, duration: number): ItemChange[] {
  return modify(doc, id, (m) => {
    const k = tidyTime(duration) / durationOf(m);
    if (!(k > 0)) return m;
    for (const { id: tid, track } of tracksOf(m)) { const keys: { [x: string]: MotionKey } = {}; for (const [kid, key] of Object.entries(track.keys)) keys[kid] = { ...key, t: tidyTime(key.t * k) }; m.tracks[tid] = { ...track, keys }; }
    m.duration = Math.max(0.05, tidyTime(duration));
    return m;
  });
}

/**
 * The studies after ids changed.  `now` answers what an id has become: another one, several (an instance that was
 * taken apart), null when it is gone, undefined when it is as it was.  A track of a mate or an exploded view that
 * is gone goes with it; an instance is replaced or taken out of the lists that name it, and a track whose list is
 * then empty goes too.  "<instance>/<mate>" is asked for whole first, then by its instance.
 */
export function followInMotions(doc: ItemDoc, now: (id: string) => string | readonly string[] | null | undefined): ItemChange[] {
  const next = (id: string): readonly string[] | null => {
    let to = now(id);
    if (to === undefined && id.includes("/")) { const cut = id.indexOf("/"), head = now(id.slice(0, cut)); to = head === null ? null : typeof head === "string" ? head + id.slice(cut) : undefined; }
    return to === null ? null : to === undefined ? [id] : typeof to === "string" ? [to] : to;
  };
  return motionsOf(doc).filter((m) => now(m.id) !== null).flatMap((m) => modify(doc, m.id, (n) => {
    for (const { id, track } of tracksOf(n)) {
      const out = { ...track };
      let gone = false;
      for (const what of ["mate", "explode"] as const) { const was = track[what]; if (!was) continue; const to = next(was); if (to && to.length) out[what] = to[0]; else gone = true; }
      if (Array.isArray(track.instances)) { out.instances = Array.from(new Set(track.instances.flatMap((x) => next(x) || []))); gone = gone || (track.instances.length > 0 && !out.instances.length); }
      if (gone) delete n.tracks[id]; else n.tracks[id] = out;
    }
    return n;
  }));
}
/** What the studies lose when items are deleted: `gone` is every deleted id. */
export const forgetInMotions = (doc: ItemDoc, gone: ReadonlySet<string>): ItemChange[] => followInMotions(doc, (id) => (gone.has(id) ? null : undefined));
