// mass-materials.ts — materials in a part studio: a small library item in the document and which part is made
// of what.  Pure: reads the document and returns item changes, like edits.ts.
//
//   { id: "materials", type: "materials",
//     library: { "steel": { name: "Steel", density: 7.85, color: "#8c9198" }, … },
//     assign:  { "<body id>": "steel", … } }
//
// Densities are g/cm³.  `color` is how a part of that material is drawn when it has no colour of its own (see
// appearance-items.ts).  The item is written the first time a material is assigned, with the whole starter
// library in it, so a document carries the materials it uses and a person can add their own to `library`.
// Assignments are a map keyed by body id: two people giving different parts a material at once both win.
// A document without the item reads as the starter library with nothing assigned.  One whose library was
// written before a starter material existed is offered that one too (materialsOf); what is stored always wins,
// so no part's mass changes because the list below grew or was corrected.
//
// Three ways in: assignMaterial (a material of the library), findMaterial (the one a loose name means) and
// customMaterial (a person's own, which never changes a material that is there unless it is named by its id).
import { addedChange, clone, modifiedChange, type Item, type ItemChange, type ItemDoc, type JsonObject } from "../../../shared/itemdoc/itemdoc";

export const MATERIALS_ITEM_ID = "materials";

/**
 * `youngs` (Young's modulus, GPa), `poisson` (Poisson's ratio) and `yield` (yield strength, MPa; the tensile
 * strength of a material that breaks before it yields) are what a structural study needs (simulation/).  They
 * are optional: a library written before they existed reads them from the starter material of the same id.
 */
export interface Material extends JsonObject { name: string; density: number; color: string; youngs?: number; poisson?: number; yield?: number }

export interface MaterialsItem extends Item {
  type: "materials";
  library: { [id: string]: Material };
  assign: { [bodyId: string]: string };
}

/**
 * What a new document's library holds.  Typical handbook values at room temperature: density in g/cm³, Young's
 * modulus in GPa, Poisson's ratio, yield strength in MPa (mild steel, 304 stainless, 6061-T6, free-cutting brass,
 * annealed copper, Ti-6Al-4V; moulded plastics; FR-4 in the plane of the laminate; oak along the grain).  Rubber
 * has no yield point, and wood and FR-4 are not the same in every direction: a study treats them as if they were.
 *
 * From the makers' data sheets, where a range is given a value inside it: PETG (Eastar 6763), ASA, TPU of 95
 * Shore A (sheets give 26 to 67 MPa for its modulus; it has no yield point), POM copolymer, PEEK (Victrex 450G),
 * ARMCO iron (yields at 120 to 150 MPa), soda-lime float glass and sintered NdFeB (both break without yielding:
 * bending and tensile strength).  PA6-CF is dry and along the print: across the layers, or once it has taken up
 * moisture, it has about half that strength and a third of the stiffness.  Silicone is of 50 Shore A.  Poisson's
 * ratios of the plastics are typical ones: the sheets give none.
 * The LiFePO4 cell is an average over a whole prismatic cell with its can (5.4 kg in 174 x 72 x 207 mm); a
 * cylindrical one is nearer 2.4.  It has no stiffness of its own to give a study.
 */
export const STARTER_MATERIALS: { readonly [id: string]: Material } = {
  "steel": { name: "Steel", density: 7.85, color: "#8c9198", youngs: 200, poisson: 0.29, yield: 250 },
  "stainless-steel": { name: "Stainless steel", density: 8.0, color: "#b4b8bd", youngs: 193, poisson: 0.29, yield: 215 },
  "aluminium": { name: "Aluminium 6061", density: 2.7, color: "#c3c8cf", youngs: 68.9, poisson: 0.33, yield: 276 },
  "brass": { name: "Brass", density: 8.5, color: "#c9a44c", youngs: 97, poisson: 0.31, yield: 124 },
  "copper": { name: "Copper", density: 8.96, color: "#c07a4f", youngs: 117, poisson: 0.34, yield: 70 },
  "titanium": { name: "Titanium", density: 4.43, color: "#9c9a95", youngs: 113.8, poisson: 0.34, yield: 880 },
  "abs": { name: "ABS", density: 1.04, color: "#e8e4da", youngs: 2.3, poisson: 0.35, yield: 40 },
  "pla": { name: "PLA", density: 1.24, color: "#e9e1cf", youngs: 3.5, poisson: 0.36, yield: 50 },
  "nylon": { name: "Nylon 6", density: 1.14, color: "#efeadf", youngs: 2.7, poisson: 0.39, yield: 60 },
  "polycarbonate": { name: "Polycarbonate", density: 1.2, color: "#d7e2e6", youngs: 2.4, poisson: 0.37, yield: 62 },
  "acrylic": { name: "Acrylic", density: 1.18, color: "#d4e6ec", youngs: 3.1, poisson: 0.37, yield: 70 },
  "fr4": { name: "FR-4", density: 1.85, color: "#55704a", youngs: 22, poisson: 0.15, yield: 280 },
  "rubber": { name: "Rubber", density: 1.1, color: "#3a3a3a", youngs: 0.01, poisson: 0.49 },
  "wood": { name: "Oak", density: 0.75, color: "#a8794c", youngs: 11, poisson: 0.35, yield: 45 },
  "petg": { name: "PETG", density: 1.27, color: "#cfdde0", youngs: 2.1, poisson: 0.38, yield: 50 },
  "asa": { name: "ASA", density: 1.07, color: "#dcd9cf", youngs: 2.2, poisson: 0.35, yield: 45 },
  "tpu": { name: "TPU 95A", density: 1.22, color: "#d5d8cb", youngs: 0.05, poisson: 0.48 },
  "nylon-cf": { name: "Nylon CF (PA6-CF)", density: 1.17, color: "#2f3133", youngs: 8.6, poisson: 0.38, yield: 109 },
  "pom": { name: "POM (acetal)", density: 1.41, color: "#f1f0ea", youngs: 2.8, poisson: 0.35, yield: 65 },
  "peek": { name: "PEEK", density: 1.3, color: "#b59a72", youngs: 4, poisson: 0.38, yield: 98 },
  "silicone": { name: "Silicone rubber", density: 1.15, color: "#d9d6cf", youngs: 0.0025, poisson: 0.49 },
  "glass": { name: "Glass", density: 2.5, color: "#cfe3dc", youngs: 70, poisson: 0.22, yield: 45 },
  "soft-iron": { name: "Soft iron", density: 7.87, color: "#85888c", youngs: 211, poisson: 0.29, yield: 130 },
  "neodymium-magnet": { name: "Neodymium magnet", density: 7.5, color: "#c0c2c6", youngs: 160, poisson: 0.24, yield: 78 },
  "lifepo4-cell": { name: "LiFePO4 cell (average)", density: 2.1, color: "#3f6fa3" },
};

const isMaterial = (m: unknown): m is Material => !!m && typeof m === "object" && typeof (m as Material).name === "string" && typeof (m as Material).density === "number" && (m as Material).density > 0;

const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The document's materials: its library and the assignments.  A starter material the stored library does not
 * have (it was written before that one existed) is there as well, unless the document has one of its own by
 * that id or name.
 */
export function materialsOf(doc: ItemDoc | null): { library: { [id: string]: Material }; assign: { [bodyId: string]: string }; stored: boolean } {
  const it = doc?.items.get(MATERIALS_ITEM_ID) as MaterialsItem | undefined;
  const library: { [id: string]: Material } = {};
  if (it && it.library && typeof it.library === "object") for (const [id, m] of Object.entries(it.library)) if (isMaterial(m)) library[id] = m;
  const own = Object.values(library).map((m) => m.name);
  for (const [id, m] of Object.entries(STARTER_MATERIALS)) if (!library[id] && !own.some((n) => sameName(n, m.name))) library[id] = m;
  const assign: { [bodyId: string]: string } = {};
  if (it && it.assign && typeof it.assign === "object") for (const [b, m] of Object.entries(it.assign)) if (typeof m === "string" && library[m]) assign[b] = m;
  return { library, assign, stored: !!it };
}

/** The material a body is made of, or null. */
export function materialOf(doc: ItemDoc | null, bodyId: string): (Material & { id: string }) | null {
  const { library, assign } = materialsOf(doc);
  const id = assign[bodyId];
  return id && library[id] ? { ...library[id], id } : null;
}

/** Densities (g/cm³) of every body that has a material: what the mass-properties service takes. */
export function densities(doc: ItemDoc | null): { [bodyId: string]: number } {
  const { library, assign } = materialsOf(doc);
  const out: { [bodyId: string]: number } = {};
  for (const [b, m] of Object.entries(assign)) out[b] = library[m].density;
  return out;
}

/**
 * Changes that make `bodyIds` of material `materialId` (null: no material).  A starter material the stored
 * library does not have yet is written into it, so the document always carries what its parts are made of.
 */
export function assignMaterial(doc: ItemDoc, bodyIds: readonly string[], materialId: string | null): ItemChange[] {
  const now = doc.items.get(MATERIALS_ITEM_ID) as MaterialsItem | undefined;
  const base: MaterialsItem = now ? clone(now) : { id: MATERIALS_ITEM_ID, type: "materials", library: clone(STARTER_MATERIALS as { [id: string]: Material }), assign: {} };
  if (!base.assign || typeof base.assign !== "object") base.assign = {};
  if (materialId !== null && !(base.library && base.library[materialId])) {
    const m = materialsOf(doc).library[materialId];
    if (!m) return [];
    base.library = { ...(base.library || {}), [materialId]: clone(m) };
  }
  for (const b of bodyIds) { if (materialId === null) delete base.assign[b]; else base.assign[b] = materialId; }
  if (!now) return materialId === null ? [] : [addedChange(base)];
  const c = modifiedChange(now, base);
  return c ? [c] : [];
}

/** Changes that add (or replace) a material in the document's library. */
export function defineMaterial(doc: ItemDoc, id: string, m: Material): ItemChange[] {
  if (!id || !isMaterial(m)) return [];
  const now = doc.items.get(MATERIALS_ITEM_ID) as MaterialsItem | undefined;
  const base: MaterialsItem = now ? clone(now) : { id: MATERIALS_ITEM_ID, type: "materials", library: clone(STARTER_MATERIALS as { [id: string]: Material }), assign: {} };
  const extra: { youngs?: number; poisson?: number; yield?: number } = {};
  for (const k of ["youngs", "poisson", "yield"] as const) if (typeof m[k] === "number" && Number.isFinite(m[k]) && (m[k] as number) > 0) extra[k] = m[k];
  base.library = { ...(base.library || {}), [id]: { name: m.name, density: m.density, color: m.color, ...extra } };
  if (!now) return [addedChange(base)];
  const c = modifiedChange(now, base);
  return c ? [c] : [];
}

// ---------------------------------------------------------------- the material a name means
/**
 * What each starter material is also called: any of `names` says which one is meant, and the words of `also` may
 * stand beside it ("cold rolled mild steel").  A word that is in neither ("spring steel", "aluminium 7075",
 * "PA12-CF", "cast iron") means another material, of another density or strength, so nothing is taken for it.
 */
const CALLED: { readonly [id: string]: { names: readonly string[]; also?: string } } = {
  "steel": { names: ["steel", "a36", "s235", "s235jr", "1018", "1020"], also: "mild low carbon structural plain galvanised galvanized zinc plated cold hot rolled aisi astm" },
  "stainless-steel": { names: ["stainless", "inox", "304", "304l", "316", "316l", "ss304", "ss316", "sus304", "sus316", "aisi304", "aisi316", "18 8", "1.4301", "1.4404"], also: "steel austenitic ss sus aisi type grade" },
  "aluminium": { names: ["aluminium", "alu", "6061", "al6061", "6061t6"], also: "al t6 t651 alloy en aw" },
  "brass": { names: ["brass", "c360", "c36000", "cz121", "cuzn39pb3"], also: "free cutting machining" },
  "copper": { names: ["copper", "c110", "c11000"], also: "cu etp pure annealed electrolytic" },
  "titanium": { names: ["titanium", "ti6al4v", "ti 6al 4v", "ti 6al4v"], also: "alloy grade gr5 5" },
  "abs": { names: ["abs"] },
  "pla": { names: ["pla", "polylactic acid"] },
  "nylon": { names: ["nylon", "pa6", "pa 6", "polyamide 6"] },
  "polycarbonate": { names: ["polycarbonate", "pc", "lexan", "makrolon"] },
  "acrylic": { names: ["acrylic", "pmma", "plexiglass", "plexiglas", "perspex"], also: "glass" },
  "fr4": { names: ["fr4", "fr 4", "g10"], also: "pcb circuit board laminate epoxy glass" },
  "rubber": { names: ["rubber"], also: "natural" },
  "wood": { names: ["oak", "wood"], also: "solid" },
  "petg": { names: ["petg", "pet g"] },
  "asa": { names: ["asa"] },
  "tpu": { names: ["tpu"], also: "95a 95 a shore flexible" },
  "nylon-cf": { names: ["nylon cf", "pa6 cf", "pa cf", "pa6cf", "nylon carbon fibre", "pa6 carbon fibre"], also: "6 filled reinforced" },
  "pom": { names: ["pom", "acetal", "delrin", "polyoxymethylene"], also: "c copolymer" },
  "peek": { names: ["peek"] },
  "silicone": { names: ["silicone"], also: "rubber" },
  "glass": { names: ["glass"], also: "soda lime float window" },
  "soft-iron": { names: ["soft iron", "pure iron", "armco"], also: "magnetic electrical" },
  "neodymium-magnet": { names: ["neodymium", "ndfeb", "n35", "n38", "n40", "n42", "n45", "n48", "n50", "n52"], also: "magnet magnets iron boron sintered rare earth" },
  "lifepo4-cell": { names: ["lifepo4", "lfp", "phosphate"], also: "lithium iron cell cells battery prismatic average" },
};
/** Words that say what shape a material comes in, not which one it is. */
const FORMS = new Set("material plastic filament sheet plate bar rod tube block stock".split(" "));

/** A name's words, in one spelling: "Steel, Mild" and "mild steel" have the same ones. */
function wordsOf(text: string): string[] {
  const plain = text.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/aluminum/g, "aluminium").replace(/\bfiber\b/g, "fibre").replace(/6\s*[/,-]\s*6(?!\d)/g, "66");
  return Array.from(new Set(plain.replace(/(\d)\.(?=\d)/g, "$1\u0001").replace(/[^a-z0-9\u0001]+/g, " ").replace(/\u0001/g, ".").split(" ").filter((w) => w && !FORMS.has(w))));
}
const sameWords = (a: readonly string[], b: readonly string[]): boolean => a.length > 0 && a.length === b.length && a.every((w) => b.includes(w));

/** Edits (a letter more, less or other) between two short texts, given up beyond `most`. */
function apart(a: string, b: string, most: number): number {
  if (Math.abs(a.length - b.length) > most) return most + 1;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/** The materials of a library whose names come nearest to `said`, best first: for telling somebody what they may have meant. */
export function nearMaterials(library: { [id: string]: Material }, said: string, limit = 4): string[] {
  const split = (ws: readonly string[]): string[] => ws.flatMap((w) => [w, ...(w.match(/[a-z]{2,}/g) || [])]);
  const q = Array.from(new Set(split(wordsOf(said))));
  const score = (id: string): number => {
    const known = Array.from(new Set(split([library[id].name, id, ...(CALLED[id]?.names || [])].flatMap(wordsOf))));
    let sum = 0;
    for (const w of q) {
      if (known.includes(w)) sum += 3;
      else if (w.length >= 3 && known.some((k) => k.length >= 3 && (k.startsWith(w) || w.startsWith(k)))) sum += 2;
      else if (w.length >= 4 && known.some((k) => k.length >= 4 && apart(w, k, 2) <= (w.length > 6 ? 2 : 1))) sum += 2;
    }
    return sum;
  };
  return Object.keys(library).map((id) => ({ id, s: score(id) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, limit).map((x) => x.id);
}

/**
 * The material of a library that `said` names: by its id or name, by the same words in another order or spelling
 * ("Steel, Mild"), or by what a starter material is also called ("6061", "304 stainless", "PMMA").  `exact` is
 * false when it was found by anything but its own id or name: whoever asked should be told which one was taken.
 * Nothing is guessed: with no match, or with two that differ, `id` is null and `between` and `near` say what there is.
 */
export function findMaterial(library: { [id: string]: Material }, said: string): { id: string; exact: boolean } | { id: null; between: string[]; near: string[] } {
  const key = said.trim().toLowerCase(), ids = Object.keys(library);
  const byId = ids.find((id) => id === said.trim()) || ids.find((id) => id.toLowerCase() === key);
  if (byId) return { id: byId, exact: true };
  const settle = (hits: string[], exact: boolean): { id: string; exact: boolean } | { id: null; between: string[]; near: string[] } | null =>
    !hits.length ? null : hits.length === 1 || hits.every((h) => sameValues(library[hits[0]], library[h])) ? { id: hits[0], exact } : { id: null, between: hits, near: [] };
  const q = wordsOf(said);
  const called = (id: string): boolean => {
    const c = CALLED[id]; if (!c) return false;
    const names = c.names.map((n) => n.split(" ")), may = new Set([...names.flat(), ...(c.also ? c.also.split(" ") : [])]);
    return q.every((w) => may.has(w)) && names.some((n) => n.every((w) => q.includes(w)));
  };
  return settle(ids.filter((id) => sameName(library[id].name, key)), true)
    || settle(ids.filter((id) => sameWords(q, wordsOf(library[id].name)) || sameWords(q, wordsOf(id))), false)
    || (q.length ? settle(ids.filter(called), false) : null)
    || { id: null, between: [], near: nearMaterials(library, said) };
}

// ---------------------------------------------------------------- a material of a person's own
/** A material as somebody describes it: a new one (name and density), or other values for one of their own (`id`). */
export interface MaterialWish { id?: unknown; name?: unknown; density?: unknown; color?: unknown; youngs?: unknown; poisson?: unknown; yield?: unknown }
export type MaterialOutcome =
  | { error: string }
  /** `was`: the values a changed material had; `beside`: the material whose name was taken, which stays as it is */
  | { id: string; material: Material; changes: ItemChange[]; what: "found" | "new" | "changed"; was?: Material; beside?: string };

const VALUES = ["density", "youngs", "poisson", "yield"] as const;
/** The most each value can be, so that one given in other units (kg/m³, MPa, Pa) is caught instead of believed. */
const LIMITS: { [k in (typeof VALUES)[number]]: { most: number; say: string } } = {
  density: { most: 100, say: "density is in g/cm3 (steel is 7.85; 1000 kg/m3 is 1)" },
  youngs: { most: 1500, say: "youngs is in GPa (steel is 200; 1000 MPa is 1)" },
  poisson: { most: 0.5, say: "poisson is Poisson's ratio, over 0 and at most 0.5 (steel is 0.29)" },
  yield: { most: 20000, say: "yield is in MPa (steel is 250)" },
};
/** Whether `m` has every value `w` gives (what `w` leaves out does not matter). */
const sameValues = (m: Material, w: Partial<Material>): boolean => VALUES.every((k) => w[k] === undefined || (typeof m[k] === "number" && Math.abs((m[k] as number) - (w[k] as number)) <= 1e-9 * Math.max(1, Math.abs(w[k] as number))));
export const materialSlug = (name: string): string => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "material";
/** One of the materials every document starts with, with the values it started with. */
export const isStarterMaterial = (library: { [id: string]: Material }, id: string): boolean => {
  const s = STARTER_MATERIALS[id], m = library[id];
  return !!s && !!m && sameName(s.name, m.name) && s.density === m.density && VALUES.every((k) => m[k] === undefined || m[k] === s[k]);
};

/**
 * A material of a person's own, as they describe it.  Without `id` nothing that is there changes: a material of
 * that name with those values is taken as it is, and one of that name with other values stays, the new one going
 * beside it under an id and a name of its own ("steel-2", "Steel (7 g/cm3)").  With the `id` of one of their own
 * it is that one that changes, for every part made of it (null takes youngs, poisson or yield away); a starter
 * material is never changed.
 */
export function customMaterial(doc: ItemDoc, wish: MaterialWish): MaterialOutcome {
  const { library } = materialsOf(doc);
  const given: Partial<Material> = {}, gone: ("youngs" | "poisson" | "yield")[] = [];
  if (wish.name !== undefined) { if (typeof wish.name !== "string" || !wish.name.trim()) return { error: "a material's name is a text" }; given.name = wish.name.trim().slice(0, 80); }
  if (wish.color !== undefined) { if (typeof wish.color !== "string" || !/^#[0-9a-f]{6}$/i.test(wish.color)) return { error: "a material's color is \"#rrggbb\"" }; given.color = wish.color; }
  for (const k of VALUES) {
    const v = typeof wish[k] === "string" && (wish[k] as string).trim() ? Number(wish[k]) : wish[k]; if (v === undefined) continue;
    if (v === null && k !== "density") { gone.push(k); continue; }
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > LIMITS[k].most) return { error: `${LIMITS[k].say}: ${JSON.stringify(wish[k])} cannot be right` };
    given[k] = v;
  }
  if (wish.id !== undefined && (typeof wish.id !== "string" || !wish.id.trim())) return { error: "a material's id is a text" };
  const asked = typeof wish.id === "string" ? wish.id.trim() : "";
  const at = asked ? Object.keys(library).find((id) => id.toLowerCase() === asked.toLowerCase()) : undefined;
  if (at) {
    const m = library[at];
    const same = sameValues(m, given) && gone.every((k) => m[k] === undefined) && (given.name === undefined || given.name === m.name) && (given.color === undefined || given.color.toLowerCase() === m.color.toLowerCase());
    if (same) return { id: at, material: m, changes: [], what: "found" };
    if (isStarterMaterial(library, at)) return { error: `"${at}" (${m.name}, ${m.density} g/cm3) is one of the materials every document has, and is not changed. Leave id out to make your own beside it: { name, density, … }` };
    const taken = given.name !== undefined ? Object.keys(library).find((id) => id !== at && sameName(library[id].name, given.name!)) : undefined;
    if (taken) return { error: `there is already a material named "${library[taken].name}" (${taken}): give "${at}" another name` };
    const next: Material = { ...m, ...given } as Material;
    for (const k of gone) delete next[k];
    return { id: at, material: next, changes: defineMaterial(doc, at, next), what: "changed", was: m };
  }
  if (given.name === undefined || given.density === undefined) {
    const own = Object.keys(library).filter((id) => !isStarterMaterial(library, id));
    return { error: asked ? `there is no material with the id "${asked}" to change (${own.length ? `this document's own: ${own.join(", ")}` : "this document has none of its own"}); a new one needs name and density (g/cm3)`
      : "a material of your own is { name, density, color?, youngs?, poisson?, yield? }: name and density (g/cm3) are required" };
  }
  const { name, density } = given as Material;
  // the ones this name has been given to before: by that name, or beside it (steel, steel-2, steel-3)
  const base = materialSlug(name), beside = (id: string): boolean => id === base || (id.startsWith(`${base}-`) && /^\d+$/.test(id.slice(base.length + 1)));
  const named = Object.keys(library).filter((id) => sameName(library[id].name, name)), kin = [...named, ...Object.keys(library).filter((id) => !named.includes(id) && beside(id))];
  const hit = kin.find((id) => sameValues(library[id], given));
  if (hit) return { id: hit, material: library[hit], changes: [], what: "found" };
  let id = asked ? materialSlug(asked) : base, n = 1;
  while (library[id]) id = `${asked ? materialSlug(asked) : base}-${++n}`;
  const free = (t: string): boolean => !Object.values(library).some((m) => sameName(m.name, t));
  let title = name;
  if (!free(title)) {
    title = named.some((x) => library[x].density === density) ? "" : `${name} (${density} g/cm3)`;
    for (let i = Math.max(2, n); !title || !free(title); i++) title = `${name} ${i}`;
  }
  const material: Material = { ...given, name: title, density, color: given.color || "#9aa3ad" };
  return { id, material, changes: defineMaterial(doc, id, material), what: "new", ...(named.length ? { beside: named[0] } : {}) };
}
