// fields.ts — what a click in the viewport means while a dialog field is listening.  Pure: the part studio
// (studio.ts) applies what these functions return, and static/tests/cad-fields.test.js checks them.
//
// The rules, which are the ones a person's hands expect from a mature CAD program:
//
//   • while a field that takes geometry is active, every click ADDS to it; a click on something it already holds
//     takes that one out; a click on nothing changes nothing (it never drops the selection or closes the dialog);
//   • a field that holds one thing is replaced by the click, and then the next empty field becomes active;
//   • what was selected before the tool was started fills the first fields that can take it, each pick once;
//   • Esc first makes the active field stop listening, and only then cancels the dialog.
import type { JsonObject } from "../../../shared/itemdoc/itemdoc";
import type { ParamField } from "../core/feature";
import type { PlaneRef } from "../core/geometry";
import { pickKindsOf, sameTarget, targetOf, targetsIn, type PickLike, type RefTarget } from "../features/_refs";
import { makeProfile, profileEmpty, profileFaces, profileSketch } from "../features/_profile";

type Value = JsonObject[string];
/** A pick as these functions need it; the viewport's Pick (viewport/modelview.ts) is one. */
export type FieldPick = PickLike;

/** A field that is filled by clicking in the model. */
export const takesPicks = (f: ParamField): boolean => f.kind === "refs" || f.kind === "plane" || f.kind === "profile" || f.kind === "bodies";

/** The kinds of thing the viewport offers while this field listens (its selection filter); null: everything. */
export function pickKindsFor(field: ParamField | undefined): string[] | null {
  if (!field) return null;
  if (field.kind === "refs") return pickKindsOf(field);
  if (field.kind === "plane") return ["plane", "face", "datum"];
  if (field.kind === "profile") return field.faces ? ["sketch", "face"] : ["sketch"];
  if (field.kind === "bodies") return ["face"];
  return null;
}
/** The filter in words, for the status line: "edges and faces". */
export function describeKinds(kinds: readonly string[] | null): string {
  if (!kinds || !kinds.length) return "anything";
  const word: { [k: string]: string } = { face: "faces", edge: "edges", vertex: "vertices", plane: "planes", datum: "reference geometry", sketch: "sketches" };
  const names = kinds.map((k) => word[k] || k);
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** True when the field holds nothing yet. */
export function isEmpty(field: ParamField, value: Value | undefined): boolean {
  if (field.kind === "refs") return !targetsIn(value).length;
  if (field.kind === "profile") return field.faces ? profileEmpty(value) : !profileSketch(value);
  return false;   // a plane always has one; no bodies means every body
}

/**
 * The field's value after a click on `pick`, or undefined when the click means nothing to this field (the
 * value stays as it is).  Many-valued fields toggle; single ones are replaced.
 */
export function valueAfterPick(field: ParamField, value: Value | undefined, pick: FieldPick, o: { addOnly?: boolean } = {}): Value | undefined {
  if (field.kind === "refs") {
    const t = targetOf(field, pick); if (!t) return undefined;
    if (field.single) return t;
    const now = targetsIn(value), has = now.some((r) => sameTarget(r, t));
    if (has) return o.addOnly ? undefined : now.filter((r) => !sameTarget(r, t));
    return [...now, t];
  }
  if (field.kind === "bodies") {
    if (pick.kind !== "face" && pick.kind !== "edge" && pick.kind !== "vertex") return undefined;
    const now = Array.isArray(value) ? (value as string[]) : [];
    if (now.includes(pick.body)) return o.addOnly ? undefined : now.filter((b) => b !== pick.body);
    return [...now, pick.body];
  }
  if (field.kind === "profile") {
    // The first click on a sketch takes all of it.  Clicks inside its regions then choose among them: from
    // "all", a click leaves just that region; further clicks add and take away; none left is all again.
    // A field that takes faces toggles a flat face of a body like any face pick; the sketch beside it stays.
    const faces = field.faces ? profileFaces(value) : [];
    if (pick.kind === "face") {
      if (!field.faces) return undefined;
      const cur = value as { regions?: string[] | null } | null | undefined;
      const has = faces.some((f) => f.body === pick.body && f.name === pick.name);
      if (has && o.addOnly) return undefined;
      const next = has ? faces.filter((f) => !(f.body === pick.body && f.name === pick.name)) : [...faces, { kind: "face" as const, body: pick.body, name: pick.name }];
      return makeProfile(profileSketch(value), (cur && Array.isArray(cur.regions) ? cur.regions : null), next);
    }
    if (pick.kind !== "sketch") return undefined;
    const cur = value as { sketch?: string | null; regions?: string[] | null } | null | undefined;
    if (!cur || cur.sketch !== pick.featureId || !pick.region) return makeProfile(pick.featureId, null, faces);
    const now = Array.isArray(cur.regions) ? cur.regions : [];
    const next = now.includes(pick.region) ? (o.addOnly ? now : now.filter((r) => r !== pick.region)) : [...now, pick.region];
    return makeProfile(pick.featureId, next.length ? next : null, faces);
  }
  if (field.kind === "plane") {
    if (pick.kind === "plane") return { kind: "plane", plane: pick.plane } as unknown as Value;
    if (pick.kind === "datum") return pick.datum === "plane" ? ({ kind: "datum", feature: pick.featureId } as unknown as Value) : undefined;
    if (pick.kind === "face") return { kind: "face", ref: { kind: "face", body: pick.body, name: pick.name } } as unknown as Value;
    return undefined;
  }
  return undefined;
}

/** A field holds one thing: after a click fills it, the next field should listen. */
export const holdsOne = (f: ParamField): boolean => f.kind === "plane" || (f.kind === "refs" && !!f.single);

/**
 * The field that should listen next: the first field after `after` (all of them when null) that takes picks and
 * is still empty, among the fields the dialog shows.  Null when every one is filled.
 */
export function nextEmptyField(schema: readonly ParamField[], params: JsonObject, after: string | null = null): string | null {
  const shown = schema.filter((f) => !f.visible || f.visible(params));
  const from = after ? shown.findIndex((f) => f.key === after) + 1 : 0;
  for (const f of [...shown.slice(from), ...shown.slice(0, from)]) {
    if (f.key === after) continue;
    if ((f.kind === "refs" || f.kind === "profile") && isEmpty(f, params[f.key])) return f.key;
  }
  return null;
}

/** The pick field before or after `key`, round the dialog: what Tab and Shift+Tab move to. */
export function neighbourField(schema: readonly ParamField[], params: JsonObject, key: string | null, back = false): string | null {
  const fields = schema.filter((f) => (!f.visible || f.visible(params)) && takesPicks(f));
  if (!fields.length) return null;
  const i = key ? fields.findIndex((f) => f.key === key) : -1;
  if (i < 0) return fields[back ? fields.length - 1 : 0].key;
  return fields[(i + (back ? fields.length - 1 : 1)) % fields.length].key;
}

/**
 * What the selection made before a tool was started fills: each pick goes to the first field that takes it, and
 * to no other.  Returns the parameters to lay over the defaults.  `accepts` may turn a pick away from a field
 * (a face that is not flat from a profile); it then goes to the next field that takes it.
 */
export function fillFromSelection(schema: readonly ParamField[], params: JsonObject, picks: readonly FieldPick[], accepts?: (field: ParamField, pick: FieldPick) => boolean): JsonObject {
  const out: JsonObject = {};
  const left = picks.slice();
  for (const field of schema) {
    if (!takesPicks(field) || field.kind === "bodies") continue;
    if (field.visible && !field.visible({ ...params, ...out })) continue;
    let value: Value | undefined;
    for (let i = 0; i < left.length; ) {
      const v = accepts && !accepts(field, left[i]) ? undefined : valueAfterPick(field, value, left[i], { addOnly: true });
      if (v === undefined) { i++; continue; }
      const took = left[i];
      value = v; left.splice(i, 1);
      // a profile takes one sketch, or every flat face that was selected
      if (holdsOne(field) || (field.kind === "profile" && took.kind === "sketch")) break;
    }
    if (value !== undefined) out[field.key] = value;
  }
  return out;
}

/** One thing a field holds, with what the viewport must draw to show it. */
export interface HeldItem { key: string; label: string; pick: FieldPick | null; target?: RefTarget }

/** What a field holds, item by item: for the dialog's list and for the highlight kept on the model. */
export function heldItems(field: ParamField, value: Value | undefined, names: { feature(id: string): string | undefined; body(id: string): string | undefined; faces?(body: string): string[] }): HeldItem[] {
  if (field.kind === "refs") {
    const count: { [kind: string]: number } = {};
    return targetsIn(value).map((t, i) => {
      if (t.kind === "plane") return { key: `plane:${t.plane}`, label: `${String(t.plane)[0].toUpperCase()}${String(t.plane).slice(1)} plane`, pick: { kind: "plane", plane: t.plane } as FieldPick, target: t };
      if (t.kind === "datum") return { key: `datum:${t.feature}`, label: names.feature(String(t.feature)) || "Missing reference", pick: { kind: "datum", featureId: String(t.feature), datum: "plane" } as FieldPick, target: t };
      if (t.kind === "sketch") return { key: `sketch:${t.feature}:${t.entity}`, label: `Curve of ${names.feature(String(t.feature)) || "a sketch"}`, pick: { kind: "sketch", featureId: String(t.feature), entity: String(t.entity), region: null } as FieldPick, target: t };
      const kind = t.kind as "face" | "edge" | "vertex";
      count[kind] = (count[kind] || 0) + 1;
      const body = names.body(String(t.body));
      return { key: `${kind}:${t.body}:${t.name}:${i}`, label: `${kind[0].toUpperCase()}${kind.slice(1)} ${count[kind]}${body ? ` of ${body}` : ""}`, pick: { kind, body: String(t.body), name: String(t.name) } as FieldPick, target: t };
    });
  }
  if (field.kind === "bodies") return (Array.isArray(value) ? (value as string[]) : []).map((id) => ({ key: `body:${id}`, label: names.body(id) || "Missing part", pick: null }));
  if (field.kind === "profile") {
    // the faces a profile holds, like a refs field's; its sketch is shown by the sketch itself
    if (!field.faces) return [];
    return profileFaces(value).map((t, i) => {
      const body = names.body(t.body);
      return { key: `face:${t.body}:${t.name}:${i}`, label: `Face ${i + 1}${body ? ` of ${body}` : ""}`, pick: { kind: "face", body: t.body, name: t.name } as FieldPick, target: t };
    });
  }
  if (field.kind === "plane") {
    const ref = value as unknown as PlaneRef | undefined;
    if (!ref) return [];
    if (ref.kind === "plane") return [{ key: `plane:${ref.plane}`, label: `${ref.plane[0].toUpperCase()}${ref.plane.slice(1)} plane`, pick: { kind: "plane", plane: ref.plane } }];
    if (ref.kind === "datum") return [{ key: `datum:${ref.feature}`, label: names.feature(ref.feature) || "A missing plane", pick: { kind: "datum", featureId: ref.feature, datum: "plane" } }];
    return [{ key: `face:${ref.ref.body}:${ref.ref.name}`, label: `Face${names.body(ref.ref.body) ? ` of ${names.body(ref.ref.body)}` : " of the model"}`, pick: { kind: "face", body: ref.ref.body, name: ref.ref.name } }];
  }
  return [];
}

/** Everything the dialog's fields hold, as picks to keep highlighted: the listening field's, and the others'. */
export function heldPicks(schema: readonly ParamField[], params: JsonObject, active: string | null, names: Parameters<typeof heldItems>[2]): { active: FieldPick[]; other: FieldPick[] } {
  const out = { active: [] as FieldPick[], other: [] as FieldPick[] };
  for (const f of schema) {
    if (f.visible && !f.visible(params)) continue;
    const into = f.key === active ? out.active : out.other;
    for (const item of heldItems(f, params[f.key], names)) if (item.pick) into.push(item.pick);
    if (f.kind === "bodies" && names.faces) for (const id of Array.isArray(params[f.key]) ? (params[f.key] as string[]) : []) for (const name of names.faces(id)) into.push({ kind: "face", body: id, name });
  }
  return out;
}

/** What Esc does while a dialog is open: put the listening field down first, then cancel the dialog. */
export const escapeStep = (editing: { field: string | null } | null): "field" | "dialog" | null => (!editing ? null : editing.field ? "field" : "dialog");

// ---------------------------------------------------------------- the panel's layout (FeatureDialog.tsx)
//
// A feature's panel is drawn from its schema in KiCad's way: the fields that take geometry in a "Selection" box,
// the rest in a "Parameters" box, and each on/off option that opens fields of its own (Draft → Draft angle) as a
// box of its own whose title is the check box, as KiCad's wxStaticBox with a check box does.  When a feature has
// several such options they go behind "More options"; a badge on it counts those that are not as a new feature
// has them, so nothing set is ever out of sight without a sign.

/** The kinds of field that are filled by clicking in the model or choosing among other things. */
const SELECTION_KINDS = new Set(["profile", "plane", "refs", "bodies", "features", "document"]);

export interface FieldGroup {
  id: string;
  /** the box's title ("Selection", "Parameters"), or the option's label when `toggle` is set */
  title: string;
  /** the on/off field the box's title is (its fields show while it is on) */
  toggle: ParamField | null;
  /** the fields in the box, as they are shown now (a toggle's are empty while it is off) */
  fields: ParamField[];
  /** behind "More options" */
  advanced: boolean;
}

/** The fields an on/off field opens: shown when it is on and hidden when it is off. */
export function revealedBy(schema: readonly ParamField[], params: JsonObject, toggle: ParamField): ParamField[] {
  if (toggle.kind !== "boolean") return [];
  const on = { ...params, [toggle.key]: true }, off = { ...params, [toggle.key]: false };
  return schema.filter((f) => f !== toggle && !!f.visible && f.visible(on) && !f.visible(off));
}

/** How many fields a panel shows before the options of their own go behind "More options". */
export const MORE_AFTER = 6;

/** The boxes of a feature's panel, in order, and the keys of the options behind "More options" that are set. */
export function fieldGroups(schema: readonly ParamField[], params: JsonObject, defaults: JsonObject = {}): { groups: FieldGroup[]; changed: string[] } {
  const shown = (f: ParamField) => !f.visible || f.visible(params);
  const toggles: { field: ParamField; opens: ParamField[] }[] = [];
  const owned = new Set<string>();
  for (const f of schema) {
    if (f.kind !== "boolean" || !shown(f) || owned.has(f.key)) continue;
    const opens = revealedBy(schema, params, f).filter((x) => !owned.has(x.key));
    if (!opens.length) continue;
    toggles.push({ field: f, opens });
    for (const x of opens) owned.add(x.key);
  }
  const isToggle = new Set(toggles.map((t) => t.field.key));
  const main = schema.filter((f) => shown(f) && !isToggle.has(f.key) && !owned.has(f.key));
  // a field that takes geometry and is always there belongs to the selection; one that comes with a choice
  // (Up to: a face) stays beside that choice
  const selection = main.filter((f) => SELECTION_KINDS.has(f.kind) && !f.visible);
  const rest = main.filter((f) => !selection.includes(f));
  const count = main.length + toggles.reduce((n, t) => n + 1 + t.opens.filter(shown).length, 0);
  const advanced = toggles.length > 1 && count > MORE_AFTER;
  const groups: FieldGroup[] = [];
  if (selection.length) groups.push({ id: "selection", title: "Selection", toggle: null, fields: selection, advanced: false });
  if (rest.length) groups.push({ id: "parameters", title: selection.length || toggles.length ? "Parameters" : "", toggle: null, fields: rest, advanced: false });
  for (const t of toggles) groups.push({ id: `option:${t.field.key}`, title: t.field.label, toggle: t.field, fields: t.opens.filter(shown), advanced });
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null) || (!a && !b);
  const changed = advanced ? toggles.filter((t) => !same(params[t.field.key], defaults[t.field.key])).map((t) => t.field.key) : [];
  return { groups, changed };
}

// ---------------------------------------------------------------- number fields: steps and scrubbing

/** How far one step goes with the keys held: Shift a tenth (fine), Ctrl or Cmd ten (coarse). */
export function stepScale(mods: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }): number {
  if (mods.ctrlKey || mods.metaKey) return 10;
  if (mods.shiftKey) return 0.1;
  return 1;
}
/** Pixels of drag per step while a number's label is scrubbed. */
export const SCRUB_PX = 4;
/** The value after scrubbing `dx` pixels from `base`, `step` a step: rounded to the step so the digits stay tidy. */
export function scrubbed(base: number, dx: number, step: number, mods: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {}): number {
  const s = step * stepScale(mods);
  const v = base + Math.trunc(dx / SCRUB_PX) * s;
  // to the decimals of the step or of the value, whichever has more: 0.1 steps never leave 0.30000000000000004
  return Number(v.toFixed(Math.min(9, Math.max(decimals(s), decimals(base)))));
}
/**
 * A scrub in progress: each call takes the pointer's movement since the last one and the keys held now, so
 * pressing or letting go of Shift or Ctrl midway changes the pace from there on, never jumps.
 */
export function scrubber(base: number, step: number): (dx: number, mods?: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }) => number {
  let value = base, carry = 0;
  return (dx, mods = {}) => {
    carry += dx;
    const n = Math.trunc(carry / SCRUB_PX);
    if (!n) return value;
    carry -= n * SCRUB_PX;
    const s = step * stepScale(mods);
    value = Number((value + n * s).toFixed(Math.min(9, Math.max(decimals(s), decimals(value)))));
    return value;
  };
}
/** The decimals a number is written with (to nine at most). */
export function decimals(x: number): number {
  const t = String(Number(x.toFixed(9)));
  const i = t.indexOf(".");
  return i < 0 ? 0 : t.length - i - 1;
}

// ---------------------------------------------------------------- what a failed feature says (DESIGN 3.4)

export interface Failure {
  /** the cause in plain words */
  says: string;
  /** what the modelling kernel said, for "Details"; null when the message was all plain words */
  details: string | null;
  /** a reference the feature uses is gone: picking it again is the fix */
  lost: boolean;
  /** the feature uses a sketch or reference geometry that failed or is suppressed: the fix is above it */
  upstream: boolean;
}

const TECHNICAL = /[A-Z][A-Za-z]+_[A-Za-z]|\bStd(Fail|_)|Standard_|BRep|Geom|OCC|OCCT|TopoDS|exception|Error:|error code|\bat [\w.$]+ \(|\b0x[0-9a-f]{4,}/;

/**
 * Split a feature's error into the words a person acts on and the kernel's own text (Details).  The features
 * write their messages for people ("The fillet could not be built (BRep_API: command not done). Try a smaller
 * radius."); the kernel's part sits in brackets, or is the whole message when an operation threw.
 */
export function explainFailure(message: string | undefined | null): Failure {
  const text = String(message || "").trim();
  const lost = /no longer exists|is gone|pick it again|no longer in this project/i.test(text);
  const upstream = /is missing, suppressed or failed/i.test(text);
  if (!text) return { says: "This feature could not be built.", details: null, lost, upstream };
  // the kernel's words in brackets inside a person's sentence
  let details: string | null = null;
  const says = text.replace(/\s*\(([^()]{2,})\)/g, (all, inner: string) => {
    if (!TECHNICAL.test(inner)) return all;
    details = details ? `${details}\n${inner}` : inner;
    return "";
  }).replace(/\s+([.,;:])/g, "$1").trim();
  if (TECHNICAL.test(says) || (/^[\w.]+(Error|Exception)\b/.test(says))) {
    return { says: "The modelling kernel could not build this feature with these values. Try other values, or other geometry.", details: text, lost, upstream };
  }
  return { says, details, lost, upstream };
}
