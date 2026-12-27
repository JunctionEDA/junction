// study.ts — a structural study as an item of the part studio document, and what it needs of a material.  Pure:
// reads the document and returns item changes, like document/edits.ts.
//
//   { id: "study-…", type: "study", name: "Study 1", kind: "static" | "modal", order: "…",
//     bodies: null | ["<body id>", …],                          // null: every part
//     constraints: [{ id, type: "fixed" | "sliding" | "direction", faces: [{ body, name }], direction?: [x, y, z] }],
//     loads: [{ id, type: "force",    faces, force: [x, y, z] }                 // newtons, the total over the faces
//             { id, type: "pressure", faces, pressure }                         // MPa, pushing into the material
//             { id, type: "bearing",  faces, force: [x, y, z] }                 // newtons, pressed onto round faces
//             { id, type: "moment",   faces, moment: [x, y, z] }                // newton metres, about the faces' centre
//             { id, type: "gravity",  acceleration?: [x, y, z] }],              // m/s²; 9.80665 down −Z when left out
//     settings: { elements?, modes?, tolerance? } }
//
// Only the question is stored.  The answer is worked out by the worker (services/simulation-run.ts) and kept
// there for as long as the model and the study stay the same; it is never written to the document, so two
// people looking at one study each compute it, and an old file never carries a stale result.
// Faces are named as everywhere else ({ body, name }); a study whose face is gone says so when it is run.
import { addedChange, byOrder, clone, modifiedChange, orderBetween, removedChange, type Item, type ItemChange, type ItemDoc, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import { materialsOf, STARTER_MATERIALS } from "../document/mass-materials";

export type Vec = [number, number, number];
export interface FaceRef extends JsonObject { body: string; name: string }
export type ConstraintType = "fixed" | "sliding" | "direction";
export type LoadType = "force" | "pressure" | "bearing" | "moment" | "gravity";
export interface StudyConstraint { id: string; type: ConstraintType; faces: FaceRef[]; direction?: Vec }
export interface StudyLoad { id: string; type: LoadType; faces?: FaceRef[]; force?: Vec; pressure?: number; moment?: Vec; acceleration?: Vec }
export interface StudySettings { elements?: number; modes?: number; tolerance?: number }
export interface StudyDef { kind: "static" | "modal"; bodies?: string[] | null; constraints: StudyConstraint[]; loads: StudyLoad[]; settings?: StudySettings }
export interface StudyItem extends Item { type: "study"; name: string; kind: "static" | "modal"; order: string; bodies: string[] | null; constraints: JsonObject[]; loads: JsonObject[]; settings: JsonObject }

export const STUDY_TYPE = "study";
export const CONSTRAINT_TYPES: readonly ConstraintType[] = ["fixed", "sliding", "direction"];
export const LOAD_TYPES: readonly LoadType[] = ["force", "pressure", "bearing", "moment", "gravity"];
export const DEFAULT_ELEMENTS = { static: 60000, modal: 20000 } as const;
export const MAX_ELEMENTS = { static: 400000, modal: 60000 } as const;
export const GRAVITY: Vec = [0, 0, -9.80665];

const vec = (v: unknown): Vec | undefined => (Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number" && Number.isFinite(x)) ? [v[0], v[1], v[2]] : undefined);
const faces = (v: unknown): FaceRef[] => (Array.isArray(v) ? v.filter((f) => f && typeof f === "object" && typeof f.body === "string" && typeof f.name === "string").map((f) => ({ body: f.body, name: f.name })) : []);

/** A study as the solver takes it, from whatever a document or a caller holds: what is not understood is left out. */
export function studyDef(raw: unknown): StudyDef {
  const r = (raw && typeof raw === "object" ? raw : {}) as { [k: string]: unknown };
  const constraints: StudyConstraint[] = [], loads: StudyLoad[] = [];
  (Array.isArray(r.constraints) ? r.constraints : []).forEach((c: { [k: string]: unknown }, i: number) => {
    if (!c || typeof c !== "object") return;
    const type = CONSTRAINT_TYPES.includes(c.type as ConstraintType) ? (c.type as ConstraintType) : "fixed";
    constraints.push({ id: typeof c.id === "string" ? c.id : `c${i + 1}`, type, faces: faces(c.faces), ...(vec(c.direction) ? { direction: vec(c.direction) } : {}) });
  });
  (Array.isArray(r.loads) ? r.loads : []).forEach((l: { [k: string]: unknown }, i: number) => {
    if (!l || typeof l !== "object" || !LOAD_TYPES.includes(l.type as LoadType)) return;
    loads.push({
      id: typeof l.id === "string" ? l.id : `l${i + 1}`, type: l.type as LoadType, ...(l.type === "gravity" ? {} : { faces: faces(l.faces) }),
      ...(vec(l.force) ? { force: vec(l.force) } : {}), ...(typeof l.pressure === "number" && Number.isFinite(l.pressure) ? { pressure: l.pressure } : {}),
      ...(vec(l.moment) ? { moment: vec(l.moment) } : {}), ...(vec(l.acceleration) ? { acceleration: vec(l.acceleration) } : {}),
    });
  });
  const s = (r.settings && typeof r.settings === "object" ? r.settings : {}) as { [k: string]: unknown };
  const settings: StudySettings = {};
  for (const k of ["elements", "modes", "tolerance"] as const) if (typeof s[k] === "number" && Number.isFinite(s[k] as number) && (s[k] as number) > 0) settings[k] = s[k] as number;
  return { kind: r.kind === "modal" ? "modal" : "static", bodies: Array.isArray(r.bodies) && r.bodies.length ? r.bodies.filter((b) => typeof b === "string") : null, constraints, loads, settings };
}

/** The document's studies, in order. */
export function studiesOf(doc: ItemDoc | null): StudyItem[] {
  if (!doc) return [];
  const out: StudyItem[] = [];
  for (const it of doc.items.values()) if (it.type === STUDY_TYPE) out.push(it as StudyItem);
  return byOrder(out as (StudyItem & { order: string })[]);
}

const newId = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2, 10)}`;

/** Changes that add a study; `id` is the new item's. */
export function addStudy(doc: ItemDoc, kind: "static" | "modal" = "static", name?: string): { changes: ItemChange[]; id: string } {
  const all = studiesOf(doc), id = newId("study");
  const item: StudyItem = { id, type: "study", name: name || `Study ${all.length + 1}`, kind, order: orderBetween(all.length ? all[all.length - 1].order : null, null), bodies: null, constraints: [], loads: [], settings: {} };
  return { changes: [addedChange(item)], id };
}

/** Changes that edit a study: `edit` is handed a copy to change. */
export function editStudy(doc: ItemDoc, id: string, edit: (s: StudyItem) => void): ItemChange[] {
  const now = doc.items.get(id) as StudyItem | undefined;
  if (!now || now.type !== STUDY_TYPE) return [];
  const next = clone(now);
  if (!Array.isArray(next.constraints)) next.constraints = [];
  if (!Array.isArray(next.loads)) next.loads = [];
  if (!next.settings || typeof next.settings !== "object") next.settings = {};
  edit(next);
  const c = modifiedChange(now, next);
  return c ? [c] : [];
}

export function removeStudy(doc: ItemDoc, id: string): ItemChange[] {
  const now = doc.items.get(id);
  return now && now.type === STUDY_TYPE ? [removedChange(now)] : [];
}

/** A new constraint or load for a study, on these faces, with a plain starting value. */
export function newEntry(type: ConstraintType | LoadType, on: FaceRef[]): JsonObject {
  const id = newId(type.slice(0, 1));
  if (type === "fixed" || type === "sliding") return { id, type, faces: on };
  if (type === "direction") return { id, type, faces: on, direction: [0, 0, 1] };
  if (type === "force" || type === "bearing") return { id, type, faces: on, force: [0, 0, -100] };
  if (type === "pressure") return { id, type, faces: on, pressure: 0.1 };
  if (type === "moment") return { id, type, faces: on, moment: [0, 0, 1] };
  return { id, type: "gravity", acceleration: [...GRAVITY] };
}

// ------------------------------------------------------------------------------------------------ materials

/** What the solver needs of a material: MPa, –, g/cm³, MPa. */
export interface Mechanical { name: string; E: number; nu: number; density: number; yield: number | null; assumed?: boolean }

const ASSUMED = "steel";

/**
 * A body's material for a study.  A library that does not say how stiff a material is (one written before it
 * could) is read from the starter material of the same id; a body with no material is taken as steel, and says so.
 */
export function mechanicalOf(doc: ItemDoc | null, bodyId: string): Mechanical {
  const { library, assign } = materialsOf(doc);
  const id = assign[bodyId], m = id ? library[id] : undefined, s = id ? STARTER_MATERIALS[id] : undefined;
  if (!m) { const d = STARTER_MATERIALS[ASSUMED]; return { name: d.name, E: d.youngs! * 1000, nu: d.poisson!, density: d.density, yield: d.yield ?? null, assumed: true }; }
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
  const E = num(m.youngs) ?? num(s?.youngs), nu = num(m.poisson) ?? num(s?.poisson);
  if (E === undefined) { const d = STARTER_MATERIALS[ASSUMED]; return { name: m.name, E: d.youngs! * 1000, nu: d.poisson!, density: m.density, yield: null, assumed: true }; }
  return { name: m.name, E: E * 1000, nu: Math.min(0.49, nu ?? 0.3), density: m.density, yield: num(m.yield) ?? num(s?.yield) ?? null };
}
