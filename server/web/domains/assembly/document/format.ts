// format.ts — the assembly document: a `.jasm` file.
//
// A JSON item document (web/shared/itemdoc/itemdoc.ts) whose `junction` kind is "assembly".  Its items:
//
//   assembly   one item, id "assembly": settings of the whole document  { id, type: "assembly", units }
//   instance   one placed occurrence of something another document defines
//              { id, type: "instance", name, order, source, transform, fixed?, suppressed?, hidden? }
//   mate       a relation between two instances
//              { id, type: "mate", mateType, name, order, a, b, params, suppressed? }
//
// An instance does not copy geometry.  `source` says where it comes from and the assembly follows that document:
//   { kind: "part", docId, body }      a body of a part studio (`body` is the body's stable id)
//   { kind: "board", docId }           a board of the project, as the electronics domain's 3D model of it
//   { kind: "assembly", docId }        another assembly, as a rigid sub-assembly
//   { kind: "file", docId }            a model file of the project (STEP)
// `version` (optional) pins a PART instance to a point of its part studio's history: the document's sequence
// number at that point, as digits (pinOf).  Absent means "live": the instance follows the part studio.
// `configuration` (optional, on a part or an assembly source) is the configuration of that document the instance
// uses: a choice by input id with the defaults left out (mechanical document/configurations.ts), so two
// instances in the same configuration store the same value; absent means the default configuration.
// `configurationName` beside it is that choice in words ("Large"), for readers that do not have the source.
//
// `transform` places the instance in the assembly: twelve numbers, the rows of a 3 × 4 matrix (a rotation and a
// translation in millimetres), so [1,0,0,0, 0,1,0,0, 0,0,1,0] is "where the source put it".  It is what the mate
// solver writes: THE DOCUMENT ALWAYS STORES SOLVED PLACEMENTS, so a reader that cannot solve mates still shows
// the assembly correctly.  `fixed: true` pins an instance; the solver never moves it.
//
// A mate ties a connector on instance `a` to one on instance `b`.  A connector is a reference to geometry of the
// instance's source — the same stable names features use (mechanical/CONTRACT.md, "Geometry names") — from
// which a coordinate system is derived (a planar face: its centre and normal; a circular edge: its centre and
// axis; a vertex: the point).  `mateType` names a registered mate (mates/*.ts); `params` is that mate's own data
// (an offset, limits).  Unknown item types, mate types and keys are kept as they are.
import { byOrder, newItemDoc, serializeItemDoc, type Item, type ItemDoc, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import { chosenValues, hasConfigurations, type GeomRef } from "../../mechanical/api";

export const ASSEMBLY_KIND = "assembly";
export const ASSEMBLY_EXT = ".jasm";
export const ASSEMBLY_ITEM_ID = "assembly";

/** The rows of a 3 × 4 placement matrix. */
export type Transform = [number, number, number, number, number, number, number, number, number, number, number, number];
export const IDENTITY: Transform = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

/** A choice of configuration, by input id (mechanical document/configurations.ts ConfigChoice). */
export type SourceConfiguration = { [input: string]: string | boolean | number };
export type InstanceSource =
  | { kind: "part"; docId: string; body: string; version?: string; configuration?: SourceConfiguration; configurationName?: string }
  | { kind: "board"; docId: string; version?: string }
  | { kind: "assembly"; docId: string; version?: string; configuration?: SourceConfiguration; configurationName?: string }
  | { kind: "file"; docId: string; version?: string };

/** The configuration a source uses, or null for the default one. */
export function configurationOf(source: InstanceSource | undefined): SourceConfiguration | null {
  const c = source && (source as { configuration?: unknown }).configuration;
  return c && typeof c === "object" && !Array.isArray(c) && Object.keys(c).length ? (c as SourceConfiguration) : null;
}
/** What tells one configuration of a source from another: "" for the default one, else "@<the choice, keys in order>". */
export function configurationKey(source: InstanceSource | undefined): string {
  const c = configurationOf(source);
  return c ? "@" + Object.keys(c).sort().map((k) => `${k}=${String(c[k])}`).join("&") : "";
}
/**
 * The point of its part studio's history a part instance is pinned to: `source.version` holding a sequence
 * number of that document (as its digits, or a number).  0: the instance follows the part studio live.  Only
 * parts can be pinned; any other text in `version` means nothing and is taken out by the next edit.
 */
export function pinOf(source: InstanceSource | undefined): number {
  if (!source || source.kind !== "part") return 0;
  const v = (source as { version?: unknown }).version;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : 0;
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}
/** What tells one build of a source document from another: its configuration, and the point it is pinned to. */
export function buildKey(source: InstanceSource | undefined): string {
  const pin = pinOf(source);
  return configurationKey(source) + (pin ? `@@${pin}` : "");
}
/** The configuration in words, as it was when the instance was given it ("" for the default one). */
export function configurationName(source: InstanceSource | undefined): string {
  const n = source && (source as { configurationName?: unknown }).configurationName;
  return configurationOf(source) ? (typeof n === "string" && n ? n : "configured") : "";
}

export interface InstanceItem extends Item {
  type: "instance";
  name: string;
  order: string;
  source: InstanceSource & JsonObject;
  transform: number[];
  fixed?: boolean;
  suppressed?: boolean;
  hidden?: boolean;
  /** the id of the group item (a folder in the instance list, document/edits.ts) this instance is in */
  group?: string;
}

/** One end of a mate: geometry of an instance's source, and which way its axis points. */
export interface MateConnector extends JsonObject {
  instance: string;
  ref: GeomRef;
  /** turn the connector's axis round (the other side of the face) */
  flip?: boolean;
  /** the id of an explicit connector item (document/edits.ts) this end uses; `ref` is then that connector's geometry */
  connector?: string;
  /** a second face of the same instance (the Width mate): the connector is then half-way between the two */
  ref2?: GeomRef;
}

export interface MateItem extends Item {
  type: "mate";
  mateType: string;
  name: string;
  order: string;
  a: MateConnector;
  b: MateConnector;
  params: JsonObject;
  suppressed?: boolean;
  /**
   * The values the mate had when the placements were last stored (an angle in degrees, a distance in mm, by the
   * mate type's value keys).  Written with the transforms.  When a part changes upstream and the stored
   * placements no longer satisfy the mates, every reader re-solves towards these, so a lid left open at 45° is
   * still at 45° and two people's windows agree.
   */
  values?: { [key: string]: number };
}

export interface AssemblyItem extends Item { type: "assembly"; units: "mm" | "in" }

export const isInstance = (i: Item | undefined): i is InstanceItem => !!i && i.type === "instance" && !!i.source;
export const isMate = (i: Item | undefined): i is MateItem => !!i && i.type === "mate" && typeof i.mateType === "string";

export function instancesOf(doc: ItemDoc): InstanceItem[] { const out: InstanceItem[] = []; for (const i of doc.items.values()) if (isInstance(i)) out.push(i); return byOrder(out); }
export function matesOf(doc: ItemDoc): MateItem[] { const out: MateItem[] = []; for (const i of doc.items.values()) if (isMate(i)) out.push(i); return byOrder(out); }

/**
 * The instances and mates as a configuration of the ASSEMBLY leaves them.  An assembly has configuration inputs
 * like a part studio (items of type "config-input", mechanical document/configurations.ts); a row's cells set
 *   { target: "suppress", instance }        true: the instance is left out
 *   { target: "configuration", instance }   the configuration of its part the instance uses (a choice, or null for the default)
 *   { target: "mate", mate, key }           a number of a mate's params (an offset, a limit)
 * `choice` is by input id; left out, it is the one in view (`setViewConfiguration`), else the defaults.  The
 * document is not changed.  With no inputs these are `instancesOf` and `matesOf`.
 */
export function configuredAssembly(doc: ItemDoc, choice?: SourceConfiguration | null): { instances: InstanceItem[]; mates: MateItem[] } {
  let instances = instancesOf(doc), mates = matesOf(doc);
  if (!hasConfigurations(doc)) return { instances, mates };
  for (const { column, value } of chosenValues(doc, choice === null ? {} : choice)) {
    if (column.target === "suppress" && column.instance) instances = instances.map((i) => { if (i.id !== column.instance) return i; const n = { ...i }; if (value === true) n.suppressed = true; else delete n.suppressed; return n; });
    else if (column.target === "configuration") instances = instances.map((i) => {
      if (i.id !== column.instance || (i.source.kind !== "part" && i.source.kind !== "assembly")) return i;
      const source = { ...i.source } as InstanceItem["source"];
      if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) source.configuration = value as SourceConfiguration; else delete source.configuration;
      delete source.configurationName;
      return { ...i, source };
    });
    else if (column.target === "mate") mates = mates.map((m) => (m.id === column.mate ? { ...m, params: { ...m.params, [column.key]: value } } : m));
  }
  return { instances, mates };
}

/**
 * The document as a configuration of the assembly leaves it: a copy whose instances and mates are
 * `configuredAssembly`'s (every other item is shared with `doc`, which is not changed), so that everything that
 * reads an assembly through `instancesOf` and `matesOf` (the solver's problem, the bill of materials, mass,
 * interference, the assistant's scene) reads that configuration.  The same object comes back when the document
 * has no configuration inputs or the choice changes nothing.  `choice` as in `configuredAssembly`.
 */
export function configuredDocument(doc: ItemDoc, choice?: SourceConfiguration | null): ItemDoc {
  if (!hasConfigurations(doc)) return doc;
  const { instances, mates } = configuredAssembly(doc, choice);
  let items: Map<string, Item> | null = null;
  for (const x of [...instances, ...mates]) if (doc.items.get(x.id) !== x) { if (!items) items = new Map(doc.items); items.set(x.id, x); }
  return items ? { ...doc, items } : doc;
}

/** A transform as stored is twelve finite numbers; anything else reads as "where the source put it". */
export function transformOf(i: InstanceItem): Transform {
  const t = i.transform;
  return Array.isArray(t) && t.length === 12 && t.every((v) => typeof v === "number" && Number.isFinite(v)) ? (t.slice() as Transform) : (IDENTITY.slice() as Transform);
}

/** The text of a new, empty assembly: what is uploaded as the document's first snapshot. */
export function newAssemblyText(): string {
  const head: AssemblyItem = { id: ASSEMBLY_ITEM_ID, type: "assembly", units: "mm" };
  return serializeItemDoc(newItemDoc(ASSEMBLY_KIND, [head]));
}
