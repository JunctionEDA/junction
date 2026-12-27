// compare/diff.ts — what changed between two versions of an assembly, item by item.
//
// Items are matched by id (an instance, a mate and everything else keep their ids for life), so a rename, a move
// or a replaced part is a change to an instance, not a removal and an addition.  Three kinds of change:
//
//   instance    added, removed, or modified: moved (how far, turned by how much: the document stores solved
//               placements, so a part a mate pushed shows as moved), fixed, suppressed, hidden, renamed, its
//               source or configuration replaced, put in another folder or another place of the list
//   mate        added, removed, or modified: its type, its two ends, its parameters by the labels its dialog
//               shows, the values it was left at (an angle, a distance), suppressed
//   structure   relations, rigid groups, patterns, folders, mate connectors, named positions, exploded views,
//               display states, named views, configuration inputs, and the assembly's own settings
//
// Pure: no geometry and no solver, so the assistant's host and a node test use it as it is.  `summaryText` is
// the same list as lines of text (the compare_versions tool).
import { diffProps, getPath, stableJson, type Item, type ItemDoc, type Json, type JsonObject, type PropChange } from "../../../shared/itemdoc/itemdoc";
import type { ParamField } from "../../mechanical/api";
import { configurationKey, configurationName, instancesOf, isInstance, isMate, matesOf, transformOf, type InstanceItem, type InstanceSource, type MateConnector, type MateItem } from "../document/format";

export type Category = "added" | "removed" | "modified";
export type ChangeKind = "instance" | "mate" | "structure";
export interface PropRow { name: string; before: string; after: string }
export interface AssemblyChange {
  key: string;
  category: Category;
  kind: ChangeKind;
  /** the item's id */
  id: string;
  label: string;
  /** one line under the label: what it is, and for a modified item what changed */
  detail: string;
  props: PropRow[];
  /** the instances the change is about (the instance itself, a mate's two, a pattern's seeds): what a picture marks */
  instances: string[];
  /** an instance that stands somewhere else: how far its origin went (mm) and how much it turned (degrees) */
  moved?: { distance: number; angle: number };
}
export interface AssemblyDiff { changes: AssemblyChange[]; counts: Record<Category, number> }

/** What the diff needs of a mate type (core/mate.ts MateDefinition has it). */
export interface MateWords { type: string; title: string; schema?: readonly ParamField[]; solve?: { values?: readonly { key: string; label: string; unit: string }[] } }
/** What a document is called, for an instance's source: a path by document id.  Absent: the id's first characters. */
export type DocNames = (docId: string) => string | undefined;

const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const round = (n: number, places = 3): string => { const k = Math.pow(10, places); return String(Math.round(n * k) / k); };
const yesNo = (v: unknown): string => (v ? "yes" : "no");
const plural = (n: number, one: string, many = one + "s"): string => `${n} ${n === 1 ? one : many}`;
const nameOf = (i: Item | undefined, fallback: string): string => (i && typeof i.name === "string" && i.name ? i.name : fallback);
const stem = (path: string): string => (path.split("/").pop() || path).replace(/\.[^.]+$/, "");

/** How far a placement is from another: the origin's travel and the angle of the turn between them. */
export function travel(a: readonly number[], b: readonly number[]): { distance: number; angle: number } {
  const distance = Math.hypot(b[3] - a[3], b[7] - a[7], b[11] - a[11]);
  // trace of Ra^T Rb = the sum of the products of matching entries
  let trace = 0;
  for (const i of [0, 1, 2, 4, 5, 6, 8, 9, 10]) trace += a[i] * b[i];
  const angle = Math.acos(Math.max(-1, Math.min(1, (trace - 1) / 2))) * 180 / Math.PI;
  return { distance: distance < 1e-6 ? 0 : distance, angle: angle < 1e-4 ? 0 : angle };
}
const travelText = (m: { distance: number; angle: number }): string =>
  [m.distance ? `moved ${round(m.distance)} mm` : "", m.angle ? `turned ${round(m.angle, 2)}°` : ""].filter(Boolean).join(", ");
const placeText = (t: readonly number[]): string => `at (${round(t[3])}, ${round(t[7])}, ${round(t[11])})`;

function sourceText(s: InstanceSource | undefined, names?: DocNames): string {
  if (!s) return "—";
  const doc = names && names(s.docId);
  const config = configurationName(s);
  const what = !doc ? (s.kind === "part" ? "a part" : s.kind === "board" ? "a board" : s.kind === "assembly" ? "a sub-assembly" : "a model file")
    : s.kind === "part" ? `a part of ${stem(doc)}` : s.kind === "board" ? `board ${stem(doc)}` : s.kind === "assembly" ? `assembly ${stem(doc)}` : `file ${stem(doc)}`;
  return what + (config ? ` (${config})` : "") + (s.version ? `, pinned to version ${s.version}` : "");
}

function fieldText(v: Json | undefined, unit?: string): string {
  if (v === undefined || v === null) return "—";
  if (typeof v === "number") return round(v) + (unit === "deg" ? "°" : unit === "mm" ? " mm" : "");
  if (typeof v === "boolean") return yesNo(v);
  if (typeof v === "string") return v;
  const text = JSON.stringify(v);
  return text.length > 80 ? text.slice(0, 77) + "…" : text;
}
function paramText(v: Json | undefined, field: ParamField | undefined): string {
  if (field && field.kind === "enum" && v !== undefined) { const o = field.options.find((x) => x.value === v); return o ? o.label : String(v); }
  if (field && field.kind === "number") return fieldText(v, field.unit === "deg" ? "deg" : field.unit === "none" ? "" : "mm");
  return fieldText(v);
}

function endText(end: MateConnector | undefined, doc: ItemDoc): string {
  if (!end) return "—";
  const inst = doc.items.get(end.instance);
  const on = nameOf(inst, "an instance that is gone");
  if (end.connector) return `${nameOf(doc.items.get(end.connector), "a connector")} on ${on}`;
  const ref = end.ref as unknown as JsonObject | undefined;
  const what = ref && typeof ref.kind === "string" ? ref.kind : "geometry";
  const name = ref && typeof ref.name === "string" ? ` ${ref.name}` : "";
  return `${what}${name} of ${on}${end.ref2 ? " (between two faces)" : ""}${end.flip ? ", flipped" : ""}`;
}

/** The place of each id among the ids both lists have: a move shows, an insertion above it does not. */
function ranks(a: readonly { id: string }[], b: readonly { id: string }[]): { a: Map<string, number>; b: Map<string, number> } {
  const inA = new Set(a.map((x) => x.id)), inB = new Set(b.map((x) => x.id));
  const rank = (list: readonly { id: string }[], other: Set<string>) => new Map(list.filter((x) => other.has(x.id)).map((x, i) => [x.id, i]));
  return { a: rank(a, inB), b: rank(b, inA) };
}

function instanceRows(a: InstanceItem, b: InstanceItem, docA: ItemDoc, docB: ItemDoc, rankA: number, rankB: number, names?: DocNames): { rows: PropRow[]; moved?: { distance: number; angle: number } } {
  const rows: PropRow[] = [];
  let moved: { distance: number; angle: number } | undefined;
  const seen = new Set<string>();
  for (const p of diffProps(a, b)) {
    const head = p.path[0];
    if (seen.has(head) || head === "id" || head === "type") continue;
    seen.add(head);
    if (head === "transform") {
      const ta = transformOf(a), tb = transformOf(b), m = travel(ta, tb);
      if (!m.distance && !m.angle) continue;
      moved = m;
      rows.push({ name: "Place", before: placeText(ta), after: `${placeText(tb)}: ${travelText(m)}` });
    } else if (head === "name") rows.push({ name: "Name", before: a.name, after: b.name });
    else if (head === "fixed" || head === "suppressed" || head === "hidden") rows.push({ name: head[0].toUpperCase() + head.slice(1), before: yesNo(a[head]), after: yesNo(b[head]) });
    else if (head === "order") { if (rankA !== rankB) rows.push({ name: "Position in the list", before: String(rankA + 1), after: String(rankB + 1) }); }
    else if (head === "group") rows.push({ name: "Folder", before: a.group ? nameOf(docA.items.get(a.group), "a folder") : "—", after: b.group ? nameOf(docB.items.get(b.group), "a folder") : "—" });
    else if (head === "source") {
      const sa = a.source as InstanceSource, sb = b.source as InstanceSource;
      if (sa.kind !== sb.kind || sa.docId !== sb.docId || (sa as { body?: string }).body !== (sb as { body?: string }).body || sa.version !== sb.version) rows.push({ name: "Source", before: sourceText(sa, names), after: sourceText(sb, names) });
      else if (configurationKey(sa) !== configurationKey(sb)) rows.push({ name: "Configuration", before: configurationName(sa) || "default", after: configurationName(sb) || "default" });
      else if (stableJson((a.source as JsonObject).supplier) !== stableJson((b.source as JsonObject).supplier)) rows.push({ name: "Supplier", before: fieldText(getPath(a.source, ["supplier", "partNumber"])), after: fieldText(getPath(b.source, ["supplier", "partNumber"])) });
    } else rows.push({ name: head, before: fieldText(a[head]), after: fieldText(b[head]) });
  }
  return { rows, moved };
}

function mateRows(a: MateItem, b: MateItem, docA: ItemDoc, docB: ItemDoc, def: MateWords | undefined, was: MateWords | undefined): PropRow[] {
  const rows: PropRow[] = [];
  const seen = new Set<string>();
  const once = (k: string): boolean => { if (seen.has(k)) return false; seen.add(k); return true; };
  for (const p of diffProps(a, b) as PropChange[]) {
    const [head, key] = p.path;
    if (head === "id" || head === "type" || head === "order") continue;
    if (head === "name") { if (once(head)) rows.push({ name: "Name", before: a.name, after: b.name }); }
    else if (head === "mateType") { if (once(head)) rows.push({ name: "Type", before: was ? was.title : a.mateType, after: def ? def.title : b.mateType }); }
    else if (head === "suppressed") { if (once(head)) rows.push({ name: "Suppressed", before: yesNo(a.suppressed), after: yesNo(b.suppressed) }); }
    else if (head === "a" || head === "b") { if (once(head)) rows.push({ name: head === "a" ? "First connector" : "Second connector", before: endText(a[head], docA), after: endText(b[head], docB) }); }
    else if (head === "params" && key) {
      if (!once("param:" + key)) continue;
      const field = def && def.schema ? def.schema.find((f) => f.key === key) : undefined;
      rows.push({ name: field ? field.label : key, before: paramText(a.params ? a.params[key] : undefined, field), after: paramText(b.params ? b.params[key] : undefined, field) });
    } else if (head === "values" && key) {
      if (!once("value:" + key)) continue;
      const va = a.values ? a.values[key] : undefined, vb = b.values ? b.values[key] : undefined;
      // the solver writes these with the placements: a difference below what a person would read is not one
      if (typeof va === "number" && typeof vb === "number" && Math.abs(va - vb) < 5e-4) continue;
      const v = def && def.solve && def.solve.values ? def.solve.values.find((x) => x.key === key) : undefined;
      rows.push({ name: v ? `${v.label} (where it stands)` : key, before: fieldText(va, v ? v.unit : undefined), after: fieldText(vb, v ? v.unit : undefined) });
    } else if (once(head)) rows.push({ name: head, before: fieldText(a[head]), after: fieldText(b[head]) });
  }
  return rows;
}

/** What each kind of structure item is called, and the instances it is about. */
const STRUCTURE: { [type: string]: { title: string; instances?(i: JsonObject, doc: ItemDoc): string[]; words?: { [key: string]: string } } } = {
  relation: { title: "Relation", instances: (i, doc) => ["a", "b"].flatMap((k) => { const m = doc.items.get(String(getPath(i, [k, "mate"]) || "")); return isMate(m) ? [m.a.instance, m.b.instance] : []; }), words: { relationType: "Type", a: "First mate", b: "Second mate", params: "Values" } },
  rigid: { title: "Group", instances: (i) => (Array.isArray(i.instances) ? (i.instances as string[]) : []), words: { instances: "Instances", places: "Places" } },
  pattern: { title: "Pattern", instances: (i) => (Array.isArray(i.seeds) ? (i.seeds as string[]) : []), words: { patternType: "Type", seeds: "Seeds", count: "Count", spacing: "Spacing", angle: "Angle", count2: "Second count", spacing2: "Second spacing", frames: "Direction" } },
  group: { title: "Folder", words: { collapsed: "Collapsed" } },
  connector: { title: "Mate connector", instances: (i) => (typeof i.instance === "string" ? [i.instance] : []), words: { instance: "Instance", ref: "Geometry", flip: "Flipped", offset: "Offset", rotation: "Turn" } },
  position: { title: "Named position", instances: (i) => (isObject(i.transforms) ? Object.keys(i.transforms) : []), words: { transforms: "Places", values: "Mate values" } },
  explode: { title: "Exploded view", words: { offsets: "Offsets" } },
  display: { title: "Display state", words: { hidden: "Hidden", transparent: "Transparent", isolated: "Isolated" } },
  view: { title: "Named view", words: { camera: "Camera" } },
  "config-input": { title: "Configuration input" },
  assembly: { title: "Assembly settings", words: { units: "Units" } },
};

function structureText(v: Json | undefined, doc: ItemDoc): string {
  if (v === undefined || v === null) return "—";
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
    const names = (v as string[]).map((id) => nameOf(doc.items.get(id), id));
    return names.length > 6 ? `${names.slice(0, 6).join(", ")}, +${names.length - 6}` : names.join(", ") || "none";
  }
  if (Array.isArray(v) && v.every((x) => typeof x === "number")) return `(${(v as number[]).map((n) => round(n)).join(", ")})`;
  if (isObject(v) && typeof v.mate === "string") return `${nameOf(doc.items.get(v.mate), "a mate that is gone")}${typeof v.key === "string" ? ` ${v.key}` : ""}`;
  if (isObject(v)) { const n = Object.keys(v).length; return plural(n, "entry", "entries"); }
  return fieldText(v);
}

function structureRows(a: Item, b: Item, docA: ItemDoc, docB: ItemDoc): PropRow[] {
  const rows: PropRow[] = [];
  const seen = new Set<string>();
  const words = (STRUCTURE[b.type] || {}).words || {};
  for (const p of diffProps(a, b)) {
    const head = p.path[0];
    if (head === "id" || head === "type" || head === "order" || seen.has(head)) continue;
    seen.add(head);
    if (head === "name") rows.push({ name: "Name", before: nameOf(a, "—"), after: nameOf(b, "—") });
    else if (head === "suppressed") rows.push({ name: "Suppressed", before: yesNo(a.suppressed), after: yesNo(b.suppressed) });
    else rows.push({ name: words[head] || head, before: structureText(a[head], docA), after: structureText(b[head], docB) });
  }
  return rows;
}

const detailOf = (title: string, rows: PropRow[]): string => `${title}: ${rows.slice(0, 3).map((p) => p.name.toLowerCase()).join(", ")}${rows.length > 3 ? `, +${rows.length - 3}` : ""}`;

/** The changes that turn version `a` of an assembly into version `b`. */
export function diffAssemblies(a: ItemDoc, b: ItemDoc, mates: readonly MateWords[] = [], names?: DocNames): AssemblyDiff {
  const changes: AssemblyChange[] = [];
  const title = (m: MateItem): string => { const d = mates.find((x) => x.type === m.mateType); return d ? d.title : m.mateType; };

  // ---- instances
  const ia = instancesOf(a), ib = instancesOf(b);
  const inA = new Map(ia.map((i) => [i.id, i]));
  const order = ranks(ia, ib);
  for (const i of ib) {
    const was = inA.get(i.id);
    if (!was) { changes.push({ key: "added:" + i.id, category: "added", kind: "instance", id: i.id, label: i.name, detail: `Instance: ${sourceText(i.source as InstanceSource, names)}, ${placeText(transformOf(i))}`, props: [], instances: [i.id] }); continue; }
    const { rows, moved } = instanceRows(was, i, a, b, order.a.get(i.id) ?? 0, order.b.get(i.id) ?? 0, names);
    if (!rows.length) continue;
    const only = moved && rows.length === 1;
    changes.push({ key: "modified:" + i.id, category: "modified", kind: "instance", id: i.id, label: i.name, detail: only ? `Instance: ${travelText(moved!)}` : detailOf("Instance", rows), props: rows, instances: [i.id], ...(moved ? { moved } : {}) });
  }
  const inB = new Set(ib.map((i) => i.id));
  for (const i of ia) if (!inB.has(i.id)) changes.push({ key: "removed:" + i.id, category: "removed", kind: "instance", id: i.id, label: i.name, detail: `Instance: ${sourceText(i.source as InstanceSource, names)}`, props: [], instances: [i.id] });

  // ---- mates
  const ma = matesOf(a), mb = matesOf(b);
  const mateA = new Map(ma.map((m) => [m.id, m]));
  const ends = (m: MateItem, doc: ItemDoc): string => `${nameOf(doc.items.get(m.a.instance), "?")} to ${nameOf(doc.items.get(m.b.instance), "?")}`;
  for (const m of mb) {
    const was = mateA.get(m.id);
    if (!was) { changes.push({ key: "added:" + m.id, category: "added", kind: "mate", id: m.id, label: m.name, detail: `${title(m)} mate: ${ends(m, b)}`, props: [], instances: [m.a.instance, m.b.instance] }); continue; }
    const rows = mateRows(was, m, a, b, mates.find((x) => x.type === m.mateType), mates.find((x) => x.type === was.mateType));
    if (!rows.length) continue;
    changes.push({ key: "modified:" + m.id, category: "modified", kind: "mate", id: m.id, label: m.name, detail: detailOf(`${title(m)} mate`, rows), props: rows, instances: [m.a.instance, m.b.instance] });
  }
  const mateB = new Set(mb.map((m) => m.id));
  for (const m of ma) if (!mateB.has(m.id)) changes.push({ key: "removed:" + m.id, category: "removed", kind: "mate", id: m.id, label: m.name, detail: `${title(m)} mate: ${ends(m, a)}`, props: [], instances: [m.a.instance, m.b.instance] });

  // ---- everything else
  const other = (doc: ItemDoc): Item[] => Array.from(doc.items.values()).filter((i) => !isInstance(i) && !isMate(i)).sort((x, y) => (String(x.order || "") < String(y.order || "") ? -1 : String(x.order || "") > String(y.order || "") ? 1 : x.id < y.id ? -1 : 1));
  const what = (i: Item): string => (STRUCTURE[i.type] ? STRUCTURE[i.type].title : i.type);
  const about = (i: Item, doc: ItemDoc): string[] => { const f = STRUCTURE[i.type] && STRUCTURE[i.type].instances; return f ? Array.from(new Set(f(i, doc))) : []; };
  for (const i of other(b)) {
    const was = a.items.get(i.id);
    if (!was) { changes.push({ key: "added:" + i.id, category: "added", kind: "structure", id: i.id, label: nameOf(i, what(i)), detail: what(i), props: [], instances: about(i, b) }); continue; }
    const rows = structureRows(was, i, a, b);
    if (!rows.length) continue;
    changes.push({ key: "modified:" + i.id, category: "modified", kind: "structure", id: i.id, label: nameOf(i, what(i)), detail: detailOf(what(i), rows), props: rows, instances: about(i, b) });
  }
  for (const i of other(a)) if (!b.items.has(i.id)) changes.push({ key: "removed:" + i.id, category: "removed", kind: "structure", id: i.id, label: nameOf(i, what(i)), detail: what(i), props: [], instances: about(i, a) });

  const counts: Record<Category, number> = { added: 0, removed: 0, modified: 0 };
  for (const c of changes) counts[c.category]++;
  return { changes, counts };
}

export function countsText(d: AssemblyDiff): string {
  const parts: string[] = [];
  if (d.counts.added) parts.push(`${d.counts.added} added`);
  if (d.counts.removed) parts.push(`${d.counts.removed} removed`);
  if (d.counts.modified) parts.push(`${d.counts.modified} modified`);
  return parts.join(", ");
}

/** How each instance of either version stands in the comparison: what a picture colours it by. */
export function instanceMarks(d: AssemblyDiff): Map<string, Category> {
  const out = new Map<string, Category>();
  for (const c of d.changes) if (c.kind === "instance") out.set(c.id, c.category);
  // an instance a changed mate is on is marked as changed too, unless it has a mark of its own
  for (const c of d.changes) if (c.kind === "mate") for (const id of c.instances) if (!out.has(id)) out.set(id, "modified");
  return out;
}

/** The comparison as text: one line of counts, then one line per change, a modified item's values indented under it. */
export function summaryText(d: AssemblyDiff, o: { limit?: number } = {}): string {
  if (!d.changes.length) return "Nothing differs between the two versions.";
  const limit = o.limit === undefined ? d.changes.length : o.limit;
  const lines: string[] = [`${plural(d.changes.length, "change")}: ${countsText(d)}.`];
  for (const c of d.changes.slice(0, limit)) {
    lines.push(`${c.category} ${c.kind} "${c.label}": ${c.detail}`);
    for (const p of c.props) lines.push(`  ${p.name}: ${p.before} → ${p.after}`);
  }
  if (d.changes.length > limit) lines.push(`… and ${d.changes.length - limit} more.`);
  return lines.join("\n");
}
