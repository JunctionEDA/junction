// model.ts — a part studio as an AI assistant reads and edits it: the feature types and their parameters taken
// from the feature registry, the feature tree as JSON, and a list of edits turned into the item changes that make
// them (document/edits.ts), validated against the registry first.
//
// Pure: no kernel, no network.  mcp/host.ts opens the document, commits what this plans and asks the kernel
// what the result is; the node tests (static/tests/cad-mcp.test.js, cad-mcp-tools.test.js) drive this file
// directly.  The catalogue is catalog.ts, the sketch shapes and constraints sketch.ts, picking geometry by
// description select.ts.
import { applyChanges, invertChange, newId, newItemDoc, type Item, type ItemChange, type ItemDoc, type Json, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import type { ConfigTarget } from "../document/configurations";
import { deleteProjectVariable, projectVariablesOf, setProjectVariable } from "../document/project-variables";
import type { FeatureDefinition } from "../core/feature";
import { DEFAULT_PLANES, WORLD_AXES, isGeomRef, turnFrame, type DefaultPlaneId, type FrameTurn } from "../core/geometry";
import { profileFaces } from "../features/_profile";
import { isColor, setBodyLook } from "../document/appearance-items";
import * as edits from "../document/edits";
import { featuresOf, nextName, orderAt, rollbackIndex, studioOf, type FeatureItem } from "../document/format";
import { assignMaterial, customMaterial, findMaterial, isStarterMaterial, materialOf, materialsOf, type Material, type MaterialWish } from "../document/mass-materials";
import { partNamesOf, updatePart } from "../document/part-items";
import { EXPR_KEY, addVariable, bindProjectVariables, deleteVariable, evaluate, followVariables, inheritScope, isPlainNumber, localVariablesOf, lookupOf, nameProblem, setVariable, usersOf, variableValues, variablesOf } from "../document/variables";
import type { BodyMesh, FeatureReport } from "../kernel/protocol";
import { SCRIPT_KEY, cleanScriptRef, definitionOf, isScriptType } from "../script/manifest";
import { emptySketch, type SketchConstraint, type SketchData, type SketchEntity } from "../sketch/format";
import { constraintText } from "../sketch/refs";
import type { SketchSolver } from "../sketch/solver/solve";
import { NAMES_NOTE, UNITS_NOTE, fieldDoc, similarTypes, typeDoc } from "./catalog";
import { planConfigure } from "./configure";
import { PickError, pickGeometry, type GeoKind } from "./select";
import { SHAPE_TYPES, defineShapes, extraShape, givenCircle, settleDefine, sketchReport, sketchTools, userConstraints, type ShapeIds, type SketchReport } from "./sketch";

type Defs = readonly FeatureDefinition[];
const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

// ---------------------------------------------------------------- the feature types

/** Every registered feature type in full (the catalogue with `detail: "full"`); catalog.ts answers in steps. */
export function featureTypes(defs: Defs): Json {
  return { feature_types: defs.map(typeDoc), units: UNITS_NOTE, names: NAMES_NOTE };
}

// ---------------------------------------------------------------- reading the tree

function sketchSummary(data: SketchData | undefined): JsonObject {
  const count: { [k: string]: number } = {};
  for (const e of Object.values((data && data.entities) || {})) count[e.type] = (count[e.type] || 0) + 1;
  const out: JsonObject = { points: count.point || 0, lines: count.line || 0, circles: count.circle || 0, arcs: count.arc || 0 };
  const other = Object.keys(count).filter((k) => !["point", "line", "circle", "arc"].includes(k)).reduce((n, k) => n + count[k], 0);
  if (other) out.other_curves = other;
  const constraints = Object.keys((data && data.constraints) || {}).length;
  if (constraints) out.constraints = constraints;
  return out;
}

export interface TreeOptions {
  /** every sketch's points and curves in full instead of a count */
  entities?: boolean;
  /** leave the parameters out: index, id, name, type and status only */
  compact?: boolean;
  /** only this feature (its id), in full */
  only?: string;
  offset?: number; limit?: number;
}

/** The variables of a part studio with their values. */
export function variablesJson(doc: ItemDoc): JsonObject[] {
  // the document's own, with the values they have beside the project's (which they may use, and hide)
  const scope = variablesOf(doc, { configuration: {} }), vv = variableValues(scope);
  return localVariablesOf(doc).map((v) => {
    const o: JsonObject = { name: v.name, expr: v.expr };
    if (scope.some((x) => x.project && x.name === v.name)) o.hides_project_variable = true;
    if (vv.values.has(v.name) && !vv.errors.has(v.id)) o.value = vv.values.get(v.name) as number; else o.error = vv.errors.get(v.id) || "It has no value.";
    const users = usersOf(doc, v.name).length;
    if (users) o.used_by = users;
    return o;
  });
}

/** The feature tree as an assistant reads it.  `reports` are the kernel's, when the model was rebuilt. */
export function treeOf(doc: ItemDoc, reports: readonly FeatureReport[] | null, o: TreeOptions = {}): JsonObject {
  const features = featuresOf(doc), rollback = rollbackIndex(doc, features);
  const by = new Map((reports || []).map((r) => [r.id, r]));
  const rows = features.map((f, i) => {
    const r = by.get(f.id);
    const out: JsonObject = { index: i, id: f.id, name: f.name, type: f.featureType };
    if (f.suppressed) out.suppressed = true;
    if (r) { out.status = r.status; if (r.message) out.message = r.message; if (r.info) out.info = r.info; } else if (i >= rollback) out.status = "rolled-back";
    if (o.compact && o.only !== f.id) return out;
    if (f.featureType === "sketch" && !o.entities && o.only !== f.id) {
      const { sketch, ...rest } = f.params as { sketch?: SketchData };
      out.params = { ...rest, sketch: sketchSummary(sketch) };
    } else out.params = f.featureType === "sketch" ? slimImages(f.params) : f.params;
    // a custom feature carries its whole script: named here, read with cad_script_read
    const script = (out.params as JsonObject)[SCRIPT_KEY];
    if (isObject(script)) out.params = { ...(out.params as JsonObject), [SCRIPT_KEY]: { id: script.id as Json, name: script.name as Json, version: script.hash as Json } };
    return out;
  });
  let list = o.only ? rows.filter((r) => r.id === o.only) : rows;
  const total = list.length;
  const offset = Math.max(0, Math.round(o.offset || 0));
  if (o.offset || o.limit) list = list.slice(offset, offset + Math.max(1, Math.round(o.limit || total)));
  const out: JsonObject = {
    units: studioOf(doc).units,
    rollback_before: rollback < features.length ? features[rollback].name : null,
    features: list,
  };
  if (!o.only && list.length < total) { out.feature_count = total; if (offset + list.length < total) out.next_offset = offset + list.length; }
  const vars = variablesJson(doc);
  if (vars.length) out.variables = vars;
  return out;
}

/** A sketch's params with every image's data shortened to a note: a picture can be megabytes of base64. */
function slimImages(params: JsonObject): JsonObject {
  const sk = params.sketch as SketchData | undefined;
  if (!isObject(sk) || !isObject(sk.entities)) return params;
  let changed = false;
  const entities: { [id: string]: SketchEntity } = {};
  for (const [k, e] of Object.entries(sk.entities)) {
    if (isObject(e) && e.type === "image" && typeof e.src === "string" && e.src.length > 120) {
      entities[k] = { ...e, src: `${e.src.slice(0, Math.max(5, e.src.indexOf(",") + 1))}… (${e.src.length} characters: the picture's data is kept but not listed)` } as unknown as SketchEntity;
      changed = true;
    } else entities[k] = e as SketchEntity;
  }
  return changed ? { ...params, sketch: { ...sk, entities } } : params;
}

// ---------------------------------------------------------------- sketch shapes

/**
 * Entities for the shapes an assistant gives, with short ids in sequence (p1, l1, c1): they appear in face names.
 * `into` is the sketch they are drawn in and `taken` says which other ids it uses.  `constraints` are the ones a shape
 * is given by: a circle tangent to curves stays tangent to them.
 */
export function shapesToEntities(shapes: unknown, into: { [id: string]: SketchEntity } = {}, taken: (id: string) => boolean = () => false): { entities: { [id: string]: SketchEntity }; constraints: { [id: string]: SketchConstraint }; problems: string[]; shapes: ShapeIds[] } {
  const out: { [id: string]: SketchEntity } = {}, held: { [id: string]: SketchConstraint } = {}, problems: string[] = [], made: ShapeIds[] = [];
  const counters: { [prefix: string]: number } = {};
  const id = (prefix: string): string => { for (;;) { const n = (counters[prefix] = (counters[prefix] || 0) + 1); const i = prefix + n; if (!(i in into) && !(i in out) && !(i in held) && !taken(i)) return i; } };
  const point = (x: number, y: number): string => { const i = id("p"); out[i] = { type: "point", x, y }; return i; };
  if (!Array.isArray(shapes)) return { entities: out, constraints: held, problems: ["shapes must be a list"], shapes: made };
  shapes.forEach((s, n) => {
    const where = `shape ${n + 1}`;
    if (!isObject(s) || typeof s.type !== "string") { problems.push(`${where} needs a type`); return; }
    const before = new Set(Object.keys(out)), given: { constraints?: string[]; touches?: string[]; overall?: boolean } = {};
    if (s.type === "rectangle") {
      if (![s.x1, s.y1, s.x2, s.y2].every(num)) { problems.push(`${where}: a rectangle needs x1, y1, x2, y2`); return; }
      const [x1, y1, x2, y2] = [s.x1, s.y1, s.x2, s.y2] as number[];
      if (x1 === x2 || y1 === y2) { problems.push(`${where}: the rectangle has no area`); return; }
      const pts = [point(x1, y1), point(x2, y1), point(x2, y2), point(x1, y2)];
      for (let i = 0; i < 4; i++) out[id("l")] = { type: "line", a: pts[i], b: pts[(i + 1) % 4] };
    } else if (s.type === "circle" && (s.through !== undefined || s.tangent !== undefined)) {
      const k = givenCircle(s, where, { ...into, ...out }, problems); if (!k) return;
      const round = (v: number): number => Math.round(v * 1e9) / 1e9 + 0, c = id("c");
      out[c] = { type: "circle", center: point(round(k.c[0]), round(k.c[1])), r: round(k.r) };
      if (k.touches) {
        given.touches = k.touches;
        given.constraints = k.touches.map((x) => { const i = id("k"); held[i] = { type: "tangent", refs: [{ entity: x }, { entity: c }] }; return i; });
      }
    } else if (s.type === "circle") {
      if (![s.cx, s.cy, s.r].every(num) || !((s.r as number) > 0)) { problems.push(`${where}: a circle needs cx, cy and a radius r above zero (or through: two or three points, or tangent: the ids of two or three curves)`); return; }
      out[id("c")] = { type: "circle", center: point(s.cx as number, s.cy as number), r: s.r as number };
    } else if (s.type === "polygon") {
      const pts = s.points;
      if (!Array.isArray(pts) || pts.length < 3 || !pts.every((p) => Array.isArray(p) && p.length === 2 && num(p[0]) && num(p[1]))) { problems.push(`${where}: a polygon needs points: [[x, y], ...] with at least three`); return; }
      const ids = (pts as number[][]).map((p) => point(p[0], p[1]));
      for (let i = 0; i < ids.length; i++) out[id("l")] = { type: "line", a: ids[i], b: ids[(i + 1) % ids.length] };
    } else if (s.type === "line") {
      if (![s.x1, s.y1, s.x2, s.y2].every(num)) { problems.push(`${where}: a line needs x1, y1, x2, y2`); return; }
      out[id("l")] = { type: "line", a: point(s.x1 as number, s.y1 as number), b: point(s.x2 as number, s.y2 as number) };
    } else if (s.type === "ellipse") {
      if (![s.cx, s.cy, s.rx, s.ry].every(num) || !((s.rx as number) > 0) || !((s.ry as number) > 0)) { problems.push(`${where}: an ellipse needs cx, cy and radii rx, ry above zero (angle: degrees, optional)`); return; }
      const big = Math.max(s.rx as number, s.ry as number), small = Math.min(s.rx as number, s.ry as number);
      const t = ((num(s.angle) ? (s.angle as number) : 0) * Math.PI) / 180 + ((s.ry as number) > (s.rx as number) ? Math.PI / 2 : 0);
      const cx = s.cx as number, cy = s.cy as number;
      out[id("e")] = { type: "ellipse", center: point(cx, cy), major: point(cx + big * Math.cos(t), cy + big * Math.sin(t)), minor: small };
    } else if (s.type === "regular_polygon") {
      const sides = Math.round(Number(s.sides));
      if (![s.cx, s.cy, s.r].every(num) || !((s.r as number) > 0) || !(sides >= 3 && sides <= 64)) { problems.push(`${where}: a regular_polygon needs cx, cy, r above zero and sides from 3 to 64 (circumscribed: true puts its sides on the circle)`); return; }
      const R = s.circumscribed ? (s.r as number) / Math.cos(Math.PI / sides) : (s.r as number), a0 = s.circumscribed ? Math.PI / sides : 0;
      const ids: string[] = [];
      for (let i = 0; i < sides; i++) ids.push(point((s.cx as number) + R * Math.cos(a0 + (2 * Math.PI * i) / sides), (s.cy as number) + R * Math.sin(a0 + (2 * Math.PI * i) / sides)));
      for (let i = 0; i < sides; i++) out[id("l")] = { type: "line", a: ids[i], b: ids[(i + 1) % sides] };
    } else if (s.type === "spline" || s.type === "bezier") {
      const pts = s.points, min = s.type === "bezier" ? 3 : 2;
      if (!Array.isArray(pts) || pts.length < min || !pts.every((p) => Array.isArray(p) && p.length === 2 && num(p[0]) && num(p[1]))) { problems.push(`${where}: a ${s.type} needs points: [[x, y], ...] with at least ${min}`); return; }
      const ids = (pts as number[][]).map((p) => point(p[0], p[1]));
      if (s.type === "spline") out[id("s")] = s.closed && ids.length >= 3 ? { type: "spline", points: ids, closed: true } : { type: "spline", points: ids };
      else out[id("z")] = { type: "bspline", poles: ids, degree: ids.length - 1 };
    } else if (s.type === "text") {
      if (![s.x, s.y, s.height].every(num) || !((s.height as number) > 0) || typeof s.text !== "string" || !s.text.trim()) { problems.push(`${where}: text needs x, y (the start of its baseline), height (of a capital, mm) and text`); return; }
      out[id("t")] = { type: "text", a: point(s.x as number, s.y as number), b: point(s.x as number, (s.y as number) + (s.height as number)), text: s.text, ...(s.bold ? { bold: true } : {}), ...(s.italic ? { italic: true } : {}) };
    } else if (!extraShape(s, where, id, out, problems)) { problems.push(`${where}: unknown shape type "${s.type}" (${SHAPE_TYPES.join(", ")})`); return; }
    const added = Object.keys(out).filter((k) => !before.has(k));
    if (!added.length) return;
    // construction geometry is drawn and can be constrained to, but encloses no region
    if (s.construction === true) for (const k of added) if (out[k].type !== "point") out[k] = { ...out[k], construction: true } as SketchEntity;
    if (s.type === "slot" && s.overall === true) given.overall = true;
    made.push({ shape: n + 1, type: s.type, points: added.filter((k) => out[k].type === "point"), curves: added.filter((k) => out[k].type !== "point"), ...given });
  });
  return { entities: out, constraints: held, problems, shapes: made };
}

function checkEntities(entities: unknown): string[] {
  const problems: string[] = [];
  if (!isObject(entities)) return ["sketch.entities must be a map of id to entity"];
  const isPoint = (id: unknown) => typeof id === "string" && isObject(entities[id]) && (entities[id] as JsonObject).type === "point";
  for (const [id, e] of Object.entries(entities)) {
    if (e === null) continue;
    if (!isObject(e)) { problems.push(`entity ${id} is not an object`); continue; }
    if (e.type === "point") { if (!num(e.x) || !num(e.y)) problems.push(`point ${id} needs numbers x and y`); }
    else if (e.type === "line") { if (!isPoint(e.a) || !isPoint(e.b)) problems.push(`line ${id}: a and b must be ids of points in the sketch`); }
    else if (e.type === "circle") { if (!isPoint(e.center) || !num(e.r) || !(e.r > 0)) problems.push(`circle ${id}: center must be a point id and r above zero`); }
    else if (e.type === "arc") { if (!isPoint(e.center) || !isPoint(e.start) || !isPoint(e.end)) problems.push(`arc ${id}: center, start and end must be point ids`); }
    else if (e.type === "ellipse" || e.type === "ellipticalArc") { if (!isPoint(e.center) || !isPoint(e.major) || !num(e.minor) || !(e.minor > 0) || (e.type === "ellipticalArc" && (!isPoint(e.start) || !isPoint(e.end)))) problems.push(`${e.type} ${id}: center and major must be point ids${e.type === "ellipticalArc" ? ", start and end too" : ""}, and minor above zero`); }
    else if (e.type === "spline") { if (!Array.isArray(e.points) || e.points.length < 2 || !e.points.every(isPoint)) problems.push(`spline ${id}: points must be a list of two or more point ids`); }
    else if (e.type === "bspline") { if (!Array.isArray(e.poles) || e.poles.length < 2 || !e.poles.every(isPoint)) problems.push(`bspline ${id}: poles must be a list of two or more point ids`); }
    else if (e.type === "conic") { if (!isPoint(e.start) || !isPoint(e.apex) || !isPoint(e.end) || !num(e.rho) || !(e.rho > 0 && e.rho < 1)) problems.push(`conic ${id}: start, apex and end must be point ids and rho between 0 and 1`); }
    else if (e.type === "text") { if (!isPoint(e.a) || !isPoint(e.b) || typeof e.text !== "string") problems.push(`text ${id}: a and b must be point ids (the baseline start, and a capital's height above it) and text a string`); }
    else if (e.type === "image") { if (!isPoint(e.a) || !isPoint(e.b) || typeof e.src !== "string" || !e.src.startsWith("data:")) problems.push(`image ${id}: a and b must be point ids (two opposite corners) and src a data: URL`); }
  }
  return problems;
}

// ---------------------------------------------------------------- planning edits

export interface Plan {
  /** the item changes that make the edits, in order; empty when there is a problem */
  changes: ItemChange[];
  /** what undoes them, to be applied in this order */
  inverse: ItemChange[];
  /** one sentence per edit */
  done: string[];
  /** why nothing can be applied; empty when all is well */
  problems: string[];
  /** the document as it will be */
  after: ItemDoc;
  /** how each sketch that was drawn or changed stands (regions, freedoms), by the sketch's name */
  sketches: { [name: string]: SketchReport & { shapes?: string[] } };
  /** the features the edits added or changed, by id */
  touched: string[];
  /** changes to the PROJECT's own document (project variables), to commit there; absent: none */
  project?: ItemChange[];
}

/** A body as the edits may name it: by id, by its part name, or by the feature that made it. */
export interface KnownBody { id: string; name: string; createdBy: string; mesh?: BodyMesh }

export interface PlanOptions {
  /** `$ref` names of features added by edits planned before these (a batch planned in stages) */
  refs?: Map<string, string>;
  /** how many edits came before these, for the numbering of problems */
  offset?: number;
  /** the sketch solver, when it is running: constraints are checked and freedoms counted */
  solver?: SketchSolver | null;
  /** the bodies of the model as built, so that parts can be named and bodies given by name */
  bodies?: readonly KnownBody[];
  /** the documents of the project, so that a document parameter (a Board feature's board) can be given by its path or name; it is stored by its id */
  documents?: readonly ProjectDocument[];
  /** the items of the project's own document (project.jproj), so that project variables can be set; absent: they cannot */
  projectItems?: readonly Item[];
}

/** A document of the project as a document parameter can name it. */
export interface ProjectDocument { docId: string; path: string; docType: string }
/**
 * The document a parameter names, among those of the types it takes: by id, by path, by file name, or by the name
 * without its extension (letter case does not matter).  `error` says what there is when nothing, or more than one, fits.
 */
export function documentNamed(docs: readonly ProjectDocument[], docTypes: readonly string[], name: string): { docId: string } | { error: string } {
  const of = docs.filter((d) => docTypes.includes(d.docType));
  const q = name.trim().toLowerCase(), base = (p: string): string => (p.split("/").pop() || p).toLowerCase(), stem = (p: string): string => base(p).replace(/\.[^.]+$/, "");
  const there = of.map((d) => d.path).join(", ") || "(none in this project)";
  const hits = [of.filter((d) => d.docId.toLowerCase() === q), of.filter((d) => d.path.toLowerCase() === q), of.filter((d) => base(d.path) === q), of.filter((d) => stem(d.path) === q.replace(/\.[^.]+$/, ""))].find((l) => l.length);
  if (!hits) return { error: `there is no ${docTypes.join(" or ")} document "${name}". There ${of.length === 1 ? "is" : "are"}: ${there}` };
  if (hits.length > 1) return { error: `"${name}" could be ${hits.map((d) => d.path).join(" or ")}. Give the whole path` };
  return { docId: hits[0].docId };
}

const copyDoc = (doc: ItemDoc): ItemDoc => { const copy: ItemDoc = { ...doc, head: { ...doc.head }, items: new Map(doc.items) }; inheritScope(doc, copy); return copy; };

function validate(def: FeatureDefinition, params: JsonObject, features: FeatureItem[], selfIndex: number): string[] {
  const problems: string[] = [];
  for (const f of def.schema) {
    const v = params[f.key];
    if (v === undefined || v === null) continue;
    if (f.kind === "number") {
      if (!num(v)) problems.push(`${f.key} must be a number`);
      else if (f.min !== undefined && v < f.min) problems.push(`${f.key} must be at least ${f.min}`);
      else if (f.max !== undefined && v > f.max) problems.push(`${f.key} must be at most ${f.max}`);
    } else if (f.kind === "boolean") { if (typeof v !== "boolean") problems.push(`${f.key} must be true or false`); }
    else if (f.kind === "text") { if (typeof v !== "string") problems.push(`${f.key} must be a string`); }
    else if (f.kind === "enum") { if (!f.options.some((o) => o.value === v)) problems.push(`${f.key} must be one of ${f.options.map((o) => o.value).join(", ")}`); }
    else if (f.kind === "profile") {
      const id = isObject(v) ? v.sketch : null;
      const at = features.findIndex((x) => x.id === id);
      // a field that takes faces may hold faces alone (sketch: null), or faces beside a sketch
      const given = isObject(v) && v.faces !== undefined && v.faces !== null;
      const faces = isObject(v) && Array.isArray(v.faces) ? v.faces : [];
      if (given && !f.faces) problems.push(`${f.key}.faces: this feature takes a sketch only`);
      else if (given && !(Array.isArray((v as JsonObject).faces) && faces.length === profileFaces(v).length)) problems.push(`${f.key}.faces must be a list of { kind: "face", body, name }`);
      const facesOnly = !!f.faces && faces.length > 0 && (id === null || id === undefined);
      if (facesOnly) { /* nothing more to check: the kernel says when a face is gone or not flat */ }
      else if (at < 0 || features[at].featureType !== "sketch") problems.push(`${f.key}.sketch must be the id of a sketch feature` + (f.faces ? `, or give flat faces of a body instead: { sketch: null, faces: [{ kind: "face", body, name }] }` : ""));
      else if (selfIndex >= 0 && at >= selfIndex) problems.push(`${f.key}: the sketch "${features[at].name}" comes after this feature in the tree; a feature can only use what is above it`);
      if (isObject(v) && v.regions !== null && v.regions !== undefined && !(Array.isArray(v.regions) && v.regions.every((r) => typeof r === "string"))) problems.push(`${f.key}.regions must be null or a list of region ids`);
    } else if (f.kind === "plane") {
      const ok = isObject(v) && ((v.kind === "plane" && ["top", "front", "right"].includes(v.plane as string)) || (v.kind === "face" && isObject(v.ref) && typeof v.ref.name === "string") || (v.kind === "datum" && typeof v.feature === "string"));
      if (!ok) problems.push(`${f.key} must be "top", "front", "right", a face ({ kind: "face", body, name } or a pick), or { kind: "datum", feature: <a plane feature> }`);
      else {
        // the optional turn of the frame (x_axis, flip_y); a default plane's normal is known here, so an x_axis along it is refused at once
        const t = v as FrameTurn & { kind?: string; plane?: string };
        if (t.x_axis !== undefined && !(typeof t.x_axis === "string" && WORLD_AXES[t.x_axis])) problems.push(`${f.key}.x_axis must be "+X", "-X", "+Y", "-Y", "+Z" or "-Z": the world direction the sketch's +x follows, projected into the plane`);
        else if (t.flip_y !== undefined && typeof t.flip_y !== "boolean") problems.push(`${f.key}.flip_y must be true or false`);
        else if (t.x_axis !== undefined && t.kind === "plane") {
          const turned = turnFrame(DEFAULT_PLANES[t.plane as DefaultPlaneId].frame, t);
          if (typeof turned === "string") problems.push(`${f.key}: ${turned}`);
        }
      }
    } else if (f.kind === "refs") {
      // a single reference whose default is an empty list (Loft's start and end faces) is unset when left so
      if (f.single && Array.isArray(v) && !v.length) continue;
      const list = f.single ? [v] : v;
      // besides faces, edges and vertices, a field may take a default plane, reference geometry or a sketch curve
      const ok = (r: unknown) => isObject(r) && ((typeof r.name === "string" && f.of.includes(r.kind as never))
        || (!!f.planes && r.kind === "plane" && ["top", "front", "right"].includes(r.plane as string))
        || (!!f.datums && f.datums.length > 0 && r.kind === "datum" && typeof r.feature === "string")
        || (!!f.sketch && r.kind === "sketch" && typeof r.feature === "string" && typeof r.entity === "string"));
      if (!Array.isArray(list) || !list.every(ok)) problems.push(`${f.key} must be ${f.single ? "a reference" : "a list of references"}: ${fieldDoc(f).stores}`);
    } else if (f.kind === "bodies") { if (!Array.isArray(v) || !v.every((b) => typeof b === "string")) problems.push(`${f.key} must be a list of body ids`); }
    else if (f.kind === "features") {
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) problems.push(`${f.key} must be a list of feature ids or names`);
      else for (const id of v as string[]) {
        const at = features.findIndex((x) => x.id === id);
        if (at < 0) problems.push(`${f.key}: there is no feature "${id}". The features are: ${features.map((x) => x.name).join(", ") || "(none)"}`);
        else if (selfIndex >= 0 && at >= selfIndex) problems.push(`${f.key}: "${features[at].name}" comes after this feature in the tree; a feature can only use what is above it`);
      }
    }
  }
  if (def.type === "sketch") {
    const sk = params.sketch;
    if (!isObject(sk)) problems.push("a sketch needs params.sketch (or shapes)"); else problems.push(...checkEntities(sk.entities));
  }
  return problems;
}

/**
 * The definition of a feature's type: a registered one, or, for a custom feature ("script:<id>.<hash>"), the one
 * its own script declares (the feature carries the script, so its parameters are known without the library).
 */
export function definitionFor(defs: Defs, f: { featureType: string; params: JsonObject }): FeatureDefinition | undefined {
  const def = defs.find((d) => d.type === f.featureType);
  if (def || !isScriptType(f.featureType)) return def;
  const ref = cleanScriptRef(f.params[SCRIPT_KEY]);
  return ref ? { ...definitionOf(ref, { toolbar: false }), type: f.featureType } : undefined;
}

/**
 * THE way a word names bodies, for every tool: a body's id, then its part name (the one a person gave it, or the
 * kernel's "Part 2"), then the feature that made it (its id, its name, "$ref" of an add in the same call).  A
 * name several bodies share, or a feature that made several, gives them all; nothing found gives none.
 */
export function bodiesNamed<T extends { id: string; name: string; createdBy?: string }>(bodies: readonly T[], key: string, features: readonly { id: string; name: string }[], refs: ReadonlyMap<string, string> = new Map(), names: { [id: string]: string } = {}): T[] {
  const k = key.startsWith("$") && refs.has(key.slice(1)) ? refs.get(key.slice(1))! : key, low = k.trim().toLowerCase();
  const byId = bodies.filter((b) => b.id === k);
  if (byId.length) return byId;
  const named = bodies.filter((b) => (names[b.id] || "").toLowerCase() === low || b.name.toLowerCase() === low);
  if (named.length) return named;
  const f = features.find((x) => x.id === k) || features.find((x) => x.name === k) || features.find((x) => x.name.toLowerCase() === low);
  if (!f) return [];
  const made = bodies.filter((b) => b.createdBy === f.id);
  return made.length ? made : bodies.filter((b) => b.id.startsWith(f.id));
}

/** The feature types that make reference geometry a { kind: "datum", feature } may name. */
const DATUM_TYPE = /plane|axis|point|curve|helix|spline|spiral|connector|centre-of-mass|measure|cable/;

/** The ops of cad_edit_features, for the message of an unknown one. */
export const EDIT_OPS = ["add", "set", "rename", "delete", "suppress", "move", "rollback", "set_variable", "delete_variable", "set_part", "configure"];

/**
 * Turn a list of edits into item changes.  Each edit sees the document as the ones before it left it; if any is
 * wrong nothing is planned and every problem is listed.  The edits:
 *   { op: "add", type, name?, params?, ref?, after? | before? | index? }      sketch: plane?, shapes?, define?, constraints?
 *   { op: "set", feature, params? }                                            sketch: plane?, shapes?, entities?, define?, constraints?
 *   { op: "rename", feature, name } · { op: "delete", feature } · { op: "suppress", feature, suppressed }
 *   { op: "move", feature, index? | before? | after? } · { op: "rollback", before: feature | null }
 *   { op: "set_variable", name, value, rename? } · { op: "delete_variable", name }
 *   { op: "set_part", body, name?, material?, color?, description? }
 *   set_variable and delete_variable with project: true act on the project's variables (document/project-variables.ts)
 *   { op: "configure", input, kind?, options?, default?, min?, max?, unit?, rename?, set?, remove_option?, delete? }
 *     a configuration input and its table (document/configurations.ts); set is { <option>: { <target>: <cell> } }
 *     with a target "<feature>.<parameter>", "<feature>.suppressed", "<sketch>.<dimension id>" or "#<variable>"
 * `feature` is an id, an exact name, or "$ref" of an add earlier in the list.  A number parameter given as a
 * string is an expression kept with the feature ("width / 2").  References written as picks must have been
 * resolved first (`planStaged`).
 */
export function planEdits(doc: ItemDoc, defs: Defs, list: unknown, o: PlanOptions = {}): Plan {
  const work = copyDoc(doc);
  const changes: ItemChange[] = [], inverse: ItemChange[] = [], done: string[] = [], problems: string[] = [];
  const refs = o.refs || new Map<string, string>();
  const sketches: Plan["sketches"] = {};
  const touched = new Set<string>();
  // the project's own document as these edits leave it (project variables), and the changes that make it so
  const project = o.projectItems ? newItemDoc("project", o.projectItems.slice()) : null, projectChanges: ItemChange[] = [];
  const takeProject = (cs: ItemChange[]): void => { if (!project) return; applyChanges(project, cs); projectChanges.push(...cs); bindProjectVariables(work, projectVariablesOf(project.items.values())); };
  const empty = (): Plan => ({ changes: [], inverse: [], done: [], problems, after: doc, sketches: {}, touched: [] });
  if (!Array.isArray(list) || !list.length) { problems.push("edits must be a list with at least one edit"); return empty(); }

  const take = (cs: ItemChange[]): void => {
    for (const c of cs) { const inv = invertChange(work, c); if (applyChanges(work, [c]).size) { changes.push(c); if (inv) inverse.unshift(inv); } }
  };
  const subst = (v: Json | undefined): Json | undefined => {
    if (typeof v === "string" && v.startsWith("$") && refs.has(v.slice(1))) return refs.get(v.slice(1))!;
    if (Array.isArray(v)) return v.map((x) => subst(x) as Json);
    if (isObject(v)) { const out: JsonObject = {}; for (const [k, x] of Object.entries(v)) out[k] = subst(x); return out; }
    return v;
  };

  list.forEach((raw, n) => {
    const e = raw as JsonObject;
    const where = `edit ${n + 1 + (o.offset || 0)}` + (isObject(e) && typeof e.op === "string" ? ` (${e.op})` : "");
    const bad = (m: string): void => { problems.push(`${where}: ${m}`); };
    if (!isObject(e) || typeof e.op !== "string") { bad(`needs an op (${EDIT_OPS.join(", ")})`); return; }
    const features = featuresOf(work);
    const byKey = (key: string): FeatureItem | undefined => {
      const k = key.startsWith("$") && refs.has(key.slice(1)) ? refs.get(key.slice(1))! : key;
      return features.find((f) => f.id === k) || features.find((f) => f.name === k) || features.find((f) => f.name.toLowerCase() === k.toLowerCase());
    };
    const find = (key: unknown, what = "feature"): FeatureItem | null => {
      if (typeof key !== "string" || !key) { bad(`${what} is required: a feature's id or name`); return null; }
      const hit = byKey(key);
      if (!hit) bad(`there is no feature "${key}". The features are: ${features.map((f) => f.name).join(", ") || "(none)"}`);
      return hit || null;
    };
    const lookup = () => lookupOf(variableValues(variablesOf(work)));
    /** the ids of the bodies a word names: a body's id or part name, or the feature that made it */
    const bodyIds = (key: string): string[] => {
      const hit = bodiesNamed(o.bodies || [], key, features, refs, partNamesOf(work));
      if (hit.length) return hit.map((b) => b.id);
      // not built (yet): the feature's id is the id its body will have
      const f = byKey(key);
      return [f ? f.id : key.startsWith("$") && refs.has(key.slice(1)) ? refs.get(key.slice(1))! : key];
    };
    /** params as given, with the shorthands a model may use made into what the document stores */
    const normal = (def: FeatureDefinition, base: JsonObject, given: JsonObject, name: string): JsonObject | null => {
      const params: JsonObject = { ...base, ...(subst(isObject(given.params) ? given.params : {}) as JsonObject) };
      const exprs: { [k: string]: string } = { ...(isObject(base[EXPR_KEY]) ? (base[EXPR_KEY] as { [k: string]: string }) : {}) };
      let failed = false;
      /** { kind: "sketch" | "datum", feature } written with the feature's name or $ref: stored by its id, or refused with the ones there are */
      const byName = (r: Json | undefined, key: string): Json | undefined => {
        if (!isObject(r) || typeof r.feature !== "string" || (r.kind !== "sketch" && r.kind !== "datum")) return r;
        const sketch = r.kind === "sketch", hit = byKey(r.feature);
        if (hit && (hit.featureType === "sketch") === sketch) return hit.id === r.feature ? r : { ...r, feature: hit.id };
        const there = features.filter((x) => (sketch ? x.featureType === "sketch" : DATUM_TYPE.test(x.featureType))).map((x) => x.name);
        bad(`${key}: ${hit ? `"${hit.name}" is a ${hit.featureType}, not ${sketch ? "a sketch" : "reference geometry"}` : `there is no ${sketch ? "sketch" : "feature"} "${r.feature}"`}. ${sketch ? "The sketches are" : "The reference geometry (planes, axes, points, curves) is"}: ${there.join(", ") || "(none above this feature)"}`);
        failed = true;
        return r;
      };
      for (const f of def.schema) {
        const asked = isObject(given.params) && f.key in given.params;
        if (f.kind === "plane") {
          if (given.plane !== undefined && !asked) params[f.key] = subst(given.plane as Json);
          const pv = params[f.key];
          if (typeof pv === "string") { const hit = ["top", "front", "right"].includes(pv.toLowerCase()) ? null : byKey(pv); params[f.key] = hit ? { kind: "datum", feature: hit.id } : { kind: "plane", plane: pv.toLowerCase() }; }
          else if (isGeomRef(pv) && pv.kind === "face") {
            // a bare face reference; a frame turn written inside it belongs on the plane reference
            const { x_axis, flip_y, ...ref } = pv as JsonObject;
            params[f.key] = { kind: "face", ref, ...(x_axis !== undefined ? { x_axis } : {}), ...(flip_y !== undefined ? { flip_y } : {}) };
          } else if (isObject(pv) && (asked || given.plane !== undefined)) params[f.key] = byName(pv, f.key) as Json;
          // x_axis / flip_y may ride beside plane in a sketch edit: stored on the plane reference (cad_reference "sketch")
          if (def.type === "sketch" && (given.x_axis !== undefined || given.flip_y !== undefined)) {
            const at = params[f.key];
            if (isObject(at)) params[f.key] = { ...at, ...(given.x_axis !== undefined ? { x_axis: given.x_axis } : {}), ...(given.flip_y !== undefined ? { flip_y: given.flip_y } : {}) };
          }
        }
        const v = params[f.key];
        if (f.kind === "number" && typeof v === "string" && asked) {
          // a number typed as text: a plain number is stored as one, anything else as the expression it is
          if (isPlainNumber(v)) { params[f.key] = Number(v); delete exprs[f.key]; }
          else { try { params[f.key] = evaluate(v, lookup()); exprs[f.key] = v.trim(); } catch (err) { bad(`${f.key}: "${v}" has no value: ${err instanceof Error ? err.message : String(err)}. Variables are set with { op: "set_variable", name, value }`); failed = true; } }
        } else if (f.kind === "number" && asked) delete exprs[f.key];
        // a face reference alone, or a list of them, is a profile of faces
        const asFaces = f.kind === "profile" && f.faces ? (Array.isArray(v) ? v : isObject(v) && v.kind === "face" ? [v] : null) : null;
        if (asFaces) params[f.key] = { sketch: null, regions: null, faces: asFaces };
        else if (f.kind === "profile" && (typeof v === "string" || (isObject(v) && typeof v.sketch === "string"))) {
          const key = typeof v === "string" ? v : (v.sketch as string);
          const hit = byKey(key);
          if (!hit && asked) { bad(`${f.key}: there is no sketch "${key}". The sketches are: ${features.filter((x) => x.featureType === "sketch").map((x) => x.name).join(", ") || "(none)"}`); failed = true; }
          params[f.key] = { sketch: hit ? hit.id : key, regions: isObject(v) && Array.isArray(v.regions) ? v.regions : null, ...(isObject(v) && v.faces !== undefined && v.faces !== null ? { faces: v.faces } : {}) };
        }
        if (f.kind === "document" && o.documents) {
          // a document given by its path or name is stored by its id; one left out is the project's only one of the kind
          if (asked && typeof v === "string" && v.trim()) {
            const hit = documentNamed(o.documents, f.docTypes, v);
            if ("error" in hit) { bad(`${f.key}: ${hit.error}`); failed = true; } else params[f.key] = hit.docId;
          } else if (v === null || v === undefined || v === "") {
            const only = o.documents.filter((d) => f.docTypes.includes(d.docType));
            if (only.length === 1) params[f.key] = only[0].docId;
          }
        }
        if (f.kind === "features" && asked) { const l = typeof v === "string" ? [v] : v; if (Array.isArray(l)) params[f.key] = l.map((x): Json => (typeof x === "string" ? (byKey(x) || { id: x }).id : x)); }
        if (f.kind === "bodies" && asked) {
          const l = typeof v === "string" ? [v] : v;
          if (Array.isArray(l)) {
            // a name that is no body of the model as built and no feature would be stored as it is and found by nothing
            const lost = (o.bodies && o.bodies.length ? l : []).filter((x): x is string => typeof x === "string" && !!x && !bodiesNamed(o.bodies || [], x, features, refs, partNamesOf(work)).length && !byKey(x));
            if (lost.length) { bad(`${f.key}: there is no body ${lost.map((x) => `"${x}"`).join(", ")}. The bodies are: ${(o.bodies || []).map((b) => partNamesOf(work)[b.id] || b.name).join(", ")}`); failed = true; }
            params[f.key] = l.flatMap((x): Json[] => (typeof x === "string" ? bodyIds(x) : [x]));
          }
        }
        if (f.kind === "refs" && f.single && Array.isArray(v) && v.length === 1 && asked) params[f.key] = v[0];
        if (f.kind === "refs" && !f.single && isObject(v) && asked) params[f.key] = [v];
        if (f.kind === "refs" && asked) {
          // only the kinds the field takes: what it does not take is refused below with what it does
          const named = (x: Json | undefined): Json | undefined => (isObject(x) && ((x.kind === "datum" && !!f.datums && f.datums.length > 0) || (x.kind === "sketch" && !!f.sketch)) ? byName(x, f.key) : x);
          const l = params[f.key]; params[f.key] = Array.isArray(l) ? l.map((x) => named(x) as Json) : named(l);
        }
      }
      if (failed) return null;
      if (Object.keys(exprs).length) params[EXPR_KEY] = exprs; else delete params[EXPR_KEY];
      if (def.type === "sketch") {
        let was = isObject(params.sketch) ? (params.sketch as SketchData) : emptySketch();
        // dimensions typed as expressions are worth what the variables make them now: the sketch is solved with those first
        if (isObject(was.entities) && isObject(was.constraints)) was = followVariables(was, lookup(), { length: 1, angle: 1 }, o.solver).data;
        let entities: { [id: string]: SketchEntity } = { ...(isObject(was.entities) ? was.entities : {}) };
        let constraints: { [id: string]: SketchConstraint } = { ...(isObject(was.constraints) ? was.constraints : {}) };
        let ids: ShapeIds[] = [];
        if (given.shapes !== undefined) {
          const made = shapesToEntities(given.shapes);
          if (made.problems.length) { made.problems.forEach(bad); return null; }
          entities = made.entities; ids = made.shapes;   // shapes replace what the sketch held, and what was said about it
          constraints = made.constraints;
        }
        if (isObject(given.entities)) for (const [id, ent] of Object.entries(given.entities)) { if (ent === null) delete entities[id]; else entities[id] = ent as SketchEntity; }
        const entityIssues = checkEntities(entities);
        if (entityIssues.length) { entityIssues.forEach(bad); return null; }
        let data: SketchData = { version: was.version || 1, entities, constraints };
        const constrained = given.define === true || given.constraints !== undefined || given.tools !== undefined || ids.some((x) => x.constraints);
        if (given.define === true) {
          if (!ids.length) { bad("define: true constrains the shapes drawn in the same edit; give shapes too"); return null; }
          const defined = defineShapes(data, ids);
          data = { ...data, constraints: { ...data.constraints, ...defined } };
          // what the shapes' constraints say twice is taken out again, where the solver can say which repeat
          if (o.solver) data = settleDefine(data, new Set(Object.keys(defined)), o.solver);
        }
        // tool steps (project, fillet, pattern, …: mcp/sketch.ts), on the sketch as the shapes, entities and define
        // left it: a fillet then keeps what define said of the corner it rounds
        let toolsDone: string[] | null = null;
        if (given.tools !== undefined) {
          const ran = sketchTools(data, given.tools, shapesToEntities, o.solver);
          if (ran.problems.length) { ran.problems.forEach(bad); return null; }
          data = ran.data; toolsDone = ran.done;
        }
        let added: string[] = [];
        if (given.constraints !== undefined) {
          const issues: string[] = [];
          const more = userConstraints(data, given.constraints, (t) => evaluate(t, lookup()), issues);
          if (issues.length) { issues.forEach(bad); return null; }
          added = Object.keys(more).filter((id) => !(id in data.constraints));
          data = { ...data, constraints: { ...data.constraints, ...more } };
        }
        if (given.shapes !== undefined || constrained || isObject(given.entities)) {
          // entities written by hand into a sketch that has constraints are checked against them too
          const patched = isObject(given.entities) && Object.keys(data.constraints).length > 0;
          const r = sketchReport(data, constrained || patched ? o.solver : null, !constrained);
          // each constraint as "id: type entities = value"; one this edit adds says so, since the sketch does not have it
          const said = (list: string[]) => list.map((id) => constraintText(data, id) + (added.includes(id) ? " [new in this edit]" : "")).join(list.length === 2 ? " and " : ", ");
          if (!r.ok) { bad(`the sketch's constraints cannot all hold${r.conflicting.length ? ` (${said(r.conflicting)} conflict)` : ""}. Nothing was changed: give fewer constraints, or values that agree with the shapes`); return null; }
          if (!constrained && r.unmet.length) { bad(`the entities given do not agree with what the sketch's constraints say (${said(r.unmet)}). Nothing was changed: give the dimension its new value in the same edit (constraints: [{ id: "${r.unmet[0]}", value: ... }]), or redraw with shapes`); return null; }
          if (r.solved) data = r.solved;
          // each shape's ids, in a line: "rectangle: p1 p2 p3 p4 | l1 l2 l3 l4", "circle: p5 | c1 | tangent k1 k2"
          sketches[name] = ids.length ? { ...r.report, shapes: ids.map((s) => `${s.type}: ${s.points.join(" ")}${s.curves.length ? " | " + s.curves.join(" ") : ""}${s.constraints ? " | tangent " + s.constraints.join(" ") : ""}`) } : r.report;
          if (r.report.regions === 0 && Object.values(data.entities).some((x) => x.type !== "point" && x.construction !== true)) sketches[name].note = "The sketch encloses no region: an extrude of it will fail. Close the outline (lines that share end points, or a rectangle, circle or polygon).";
          if (toolsDone) sketches[name].tools = toolsDone;
        }
        params.sketch = data;
      }
      return params;
    };
    const place = (moving?: string): number | null => {
      const rest = features.filter((f) => f.id !== moving);
      if (e.before !== undefined && e.before !== null) { const f = find(e.before, "before"); if (!f) return null; return rest.findIndex((x) => x.id === f.id); }
      if (e.after !== undefined && e.after !== null) { const f = find(e.after, "after"); if (!f) return null; return rest.findIndex((x) => x.id === f.id) + 1; }
      if (e.index !== undefined) { if (!num(e.index)) { bad("index must be a number"); return null; } return Math.max(0, Math.min(Math.round(e.index), rest.length)); }
      return -1;
    };

    switch (e.op) {
      case "add": {
        const def = defs.find((d) => d.type === e.type);
        if (!def) {
          const near = similarTypes(defs, String(e.type || ""));
          bad(`unknown feature type "${String(e.type)}".${near.length ? ` Did you mean: ${near.join(", ")}?` : ""} cad_feature_types lists them (${defs.length}; search with query)`);
          return;
        }
        let at = place(); if (at === null) return;
        if (at < 0) at = rollbackIndex(work, features);
        const name = typeof e.name === "string" && e.name.trim() ? e.name.trim() : nextName(features, def.title);
        const base = def.defaults();
        const unknown = isObject(e.params) ? Object.keys(e.params).filter((k) => !k.startsWith("$") && k !== "sketch" && !def.schema.some((s) => s.key === k) && !(k in base)) : [];
        if (unknown.length) bad(`${def.type} has no parameter ${unknown.map((k) => `"${k}"`).join(", ")}. Its parameters are: ${def.schema.map((s) => s.key).join(", ")}`);
        const params = normal(def, base, e, name); if (!params) return;
        const issues = validate(def, params, features, at);
        if (issues.length || unknown.length) { issues.forEach(bad); return; }
        const feature: FeatureItem = { id: newId(), type: "feature", featureType: def.type, name, order: orderAt(features, at), params };
        take([{ id: feature.id, kind: "ADDED", typeName: "feature", item: feature }]);
        if (typeof e.ref === "string" && e.ref) refs.set(e.ref.replace(/^\$/, ""), feature.id);
        touched.add(feature.id);
        done.push(`added ${def.title.toLowerCase()} "${name}" (${feature.id})`);
        return;
      }
      case "set": {
        const f = find(e.feature); if (!f) return;
        const def = definitionFor(defs, f);
        if (!def) { bad(`"${f.name}" is of a type this server does not know (${f.featureType})`); return; }
        // every problem of the edit is said at once: a key that is not a parameter, and the values that are wrong
        const unknown = isObject(e.params) ? Object.keys(e.params).filter((k) => !k.startsWith("$") && k !== "sketch" && !def.schema.some((s) => s.key === k) && !(k in f.params)) : [];
        if (unknown.length) bad(`"${f.name}" (${def.type}) has no parameter ${unknown.map((k) => `"${k}"`).join(", ")}. Its parameters are: ${def.schema.map((s) => s.key).join(", ")}`);
        const params = normal(def, f.params, e, f.name); if (!params) return;
        const issues = validate(def, params, features, features.findIndex((x) => x.id === f.id));
        if (issues.length || unknown.length) { issues.forEach(bad); return; }
        const cs = edits.setParams(work, f.id, params);
        if (!cs.length) { done.push(`"${f.name}" already has those parameters`); return; }
        const paths = cs.flatMap((c) => (c.kind === "MODIFIED" ? c.props.map((p) => p.path.slice(1, 4).join(".")) : []));
        take(cs);
        touched.add(f.id);
        done.push(`set ${Array.from(new Set(paths)).slice(0, 8).join(", ")} of "${f.name}"`);
        return;
      }
      case "rename": {
        const f = find(e.feature); if (!f) return;
        if (typeof e.name !== "string" || !e.name.trim()) { bad("name is required"); return; }
        take(edits.renameFeature(work, f.id, e.name)); done.push(`renamed "${f.name}" to "${e.name.trim()}"`);
        return;
      }
      case "delete": {
        const f = find(e.feature); if (!f) return;
        const users = features.filter((x) => x.id !== f.id && JSON.stringify(x.params).includes(f.id)).map((x) => x.name);
        take(edits.deleteFeature(work, f.id));
        done.push(`deleted "${f.name}"` + (users.length ? ` (${users.join(", ")} used it and will report an error)` : ""));
        return;
      }
      case "suppress": {
        const f = find(e.feature); if (!f) return;
        const on = e.suppressed !== false;
        take(edits.suppressFeature(work, f.id, on)); touched.add(f.id); done.push(`${on ? "suppressed" : "unsuppressed"} "${f.name}"`);
        return;
      }
      case "move": {
        const f = find(e.feature); if (!f) return;
        const at = place(f.id); if (at === null) return;
        if (at < 0) { bad("say where: index, before or after"); return; }
        take(edits.moveFeature(work, f.id, at)); touched.add(f.id); done.push(`moved "${f.name}" to position ${at}`);
        return;
      }
      case "rollback": {
        if (e.before === null || e.before === undefined || e.before === "end") { take(edits.setRollback(work, null)); done.push("moved the rollback bar to the end"); return; }
        const f = find(e.before, "before"); if (!f) return;
        take(edits.setRollback(work, f.id)); done.push(`moved the rollback bar above "${f.name}"`);
        return;
      }
      case "set_variable": {
        if (typeof e.name !== "string" || !e.name.trim()) { bad("name is required"); return; }
        if (e.project === true) {
          if (!project) { bad("project variables cannot be reached from here"); return; }
          const value = num(e.value) ? String(e.value) : typeof e.value === "string" ? e.value.trim() : undefined;
          const r = setProjectVariable(project.items.values(), e.name, { expr: value, rename: typeof e.rename === "string" ? e.rename : undefined });
          if (!r.ok) { bad(r.error); return; }
          takeProject(r.changes);
          done.push(r.changes.length ? `${r.added ? "added" : "set"} project variable "${(typeof e.rename === "string" && e.rename.trim()) || e.name.trim()}"${value ? ` = ${value}` : ""} (every part studio of the project that uses it follows)` : `project variable "${e.name}" already has that value`);
          return;
        }
        const name = e.name.trim().replace(/^#/, ""), vars = localVariablesOf(work);
        const expr = num(e.value) ? String(e.value) : typeof e.value === "string" ? e.value.trim() : "";
        const has = vars.find((v) => v.name === name);
        if (!has) {
          const why = nameProblem(name, vars.map((v) => v.name));
          if (why) { bad(why); return; }
          if (!expr) { bad("value is required: a number (millimetres or degrees) or an expression (\"40 mm + 2 * wall\")"); return; }
        }
        const rename = typeof e.rename === "string" && e.rename.trim() ? e.rename.trim() : undefined;
        if (rename && rename !== name) { const why = nameProblem(rename, vars.filter((v) => v.name !== name).map((v) => v.name)); if (why) { bad(why); return; } }
        if (expr) {
          // the expression must have a value with the variables as they will be
          const others = variablesOf(work, { configuration: {} }).filter((v) => v.project || v.name !== name);
          const vv = variableValues([...others, { id: "~new", type: "variable", name, expr, order: "~" }]);
          if (vv.errors.has("~new")) { bad(`"${expr}" has no value: ${vv.errors.get("~new")}`); return; }
        }
        if (has) {
          // the sketches with a dimension that uses the variable are solved with it, in the same change
          const stuck: { feature: string; conflicting: string[] }[] = [];
          const cs = setVariable(work, has.id, { ...(expr ? { expr } : {}), ...(rename ? { name: rename } : {}) }, { solver: o.solver || null, failed: stuck });
          if (stuck.length) { bad(`variable "${name}"${expr ? ` = ${expr}` : ""}: ${stuck.map((x) => `sketch "${features.find((f) => f.id === x.feature)?.name || x.feature}" cannot be solved with it${x.conflicting.length ? ` (${x.conflicting.join(", ")} conflict)` : ""}`).join("; ")}. Nothing was changed`); return; }
          if (!cs.length) { done.push(`variable "${name}" already has that value`); return; }
          for (const c of cs) if (c.typeName === "feature") touched.add(c.id);
          take(cs); done.push(`set variable "${rename || name}"${expr ? ` to ${expr}` : ""}`);
        } else { take(addVariable(work, name, expr).changes); done.push(`added variable "${name}" = ${expr}`); }
        return;
      }
      case "delete_variable": {
        const name = typeof e.name === "string" ? e.name.trim().replace(/^#/, "") : "";
        if (e.project === true) {
          const cs = project ? deleteProjectVariable(project.items.values(), name) : [];
          if (!cs.length) { bad(`there is no project variable "${name}". The project's variables are: ${project ? projectVariablesOf(project.items.values()).map((x) => x.name).join(", ") || "(none)" : "(not reachable from here)"}`); return; }
          takeProject(cs); done.push(`deleted project variable "${name}" (features that used it keep the number they had)`);
          return;
        }
        const v = localVariablesOf(work).find((x) => x.name === name);
        if (!v) { bad(`there is no variable "${name}". The variables are: ${localVariablesOf(work).map((x) => x.name).join(", ") || "(none)"}`); return; }
        const users = usersOf(work, name).length;
        take(deleteVariable(work, v.id)); done.push(`deleted variable "${name}"` + (users ? ` (${users} feature${users === 1 ? "" : "s"} used it and keep the number they had)` : ""));
        return;
      }
      case "set_part": {
        if (typeof e.body !== "string" || !e.body) { bad("body is required: a body's id, its part name, or the feature that made it"); return; }
        const known = o.bodies || [];
        const ids = bodyIds(e.body).filter((id) => !known.length || known.some((b) => b.id === id));
        if (!ids.length) { bad(`there is no body "${e.body}". The bodies are: ${known.map((b) => `${partNamesOf(work)[b.id] || b.name} (${b.id})`).join(", ") || "(none)"}`); return; }
        const said: string[] = [];
        if (e.name !== undefined || e.description !== undefined) {
          if (e.name !== undefined && (typeof e.name !== "string" || ids.length > 1)) { bad(ids.length > 1 ? `"${e.body}" names ${ids.length} bodies; name them one at a time by id` : "name must be a string"); return; }
          for (const id of ids) take(updatePart(work, id, { ...(typeof e.name === "string" ? { name: e.name, fallback: known.find((b) => b.id === id)?.name || "" } : {}), ...(typeof e.description === "string" ? { description: e.description } : {}) }));
          if (typeof e.name === "string") said.push(`named "${e.name.trim()}"`);
          if (typeof e.description === "string") said.push("described");
        }
        if (e.material !== undefined) {
          const lib = materialsOf(work).library, at = (m: Material): string => `${m.density} g/cm3`;
          let id: string | null = null, how = "given no material";
          // { name } alone says no more than the name does
          const want = isObject(e.material) && typeof e.material.name === "string" && Object.keys(e.material).length === 1 ? e.material.name : e.material;
          if (isObject(want)) {
            // one of the person's own: what is there already is only changed when its id is given (document/mass-materials.ts)
            const got = customMaterial(work, want as MaterialWish);
            if ("error" in got) { bad(got.error); return; }
            take(got.changes); id = got.id;
            const { assign } = materialsOf(work), others = Object.keys(assign).filter((b) => assign[b] === got.id && !ids.includes(b) && (!known.length || known.some((k) => k.id === b))).length;
            const m = got.material, called = `"${m.name}" (${got.id}, ${at(m)})`;
            how = got.what === "found" ? `made of ${called}, which was there already${typeof want.color === "string" && want.color.toLowerCase() !== m.color.toLowerCase() ? ` and keeps its colour ${m.color} (color beside material colours the part)` : ""}`
              : got.what === "changed" ? `made of ${called}, changed from ${(["name", "density", "youngs", "poisson", "yield", "color"] as const).filter((k) => got.was![k] !== m[k]).map((k) => `${k} ${got.was![k] ?? "none"}`).join(", ")}${others ? ` for ${others} other part${others === 1 ? "" : "s"} too` : ""}`
                : `made of ${called}, new in this document${got.beside ? `: "${lib[got.beside].name}" (${got.beside}) stays ${at(lib[got.beside])}${isStarterMaterial(lib, got.beside) ? "" : `, and giving material that id changes it instead`}` : ""}`;
            if (got.what !== "found" && m.youngs === undefined) how += " (no youngs: a simulation would take steel's stiffness)";
          } else if (want !== null) {
            const said1 = String(want), got = findMaterial(lib, said1), list = (l: readonly string[]): string => l.map((k, i) => `${k} (${lib[k].density}${i ? "" : " g/cm3"})`).join(", ");
            if (got.id === null) {
              bad(`${got.between.length ? `"${said1}" can be ${list(got.between)}: give the id` : `there is no material "${said1}". ${got.near.length ? `Nearest: ${list(got.near)}. ` : ""}The materials are: ${list(Object.keys(lib))}`}. Your own: material: { name, density (g/cm3), color?, youngs? (GPa), poisson?, yield? (MPa) }; null takes the material away`);
              return;
            }
            id = got.id; how = `made of ${lib[id].name} (${at(lib[id])})${got.exact ? "" : `, which is what "${said1}" was read as`}`;
          }
          take(assignMaterial(work, ids, id)); said.push(how);
        }
        if (e.color !== undefined) {
          if (e.color !== null && !isColor(e.color)) { bad("color is \"#rrggbb\", or null for the default"); return; }
          take(setBodyLook(work, ids, { color: e.color as string | null })); said.push(e.color ? `coloured ${e.color}` : "given the default colour");
        }
        if (!said.length) { bad("give name, material, color or description"); return; }
        done.push(`part ${ids.join(", ")}: ${said.join(", ")}`);
        return;
      }
      case "configure": {
        const plan = planConfigure(work, e, {
          numbers: true,
          target: (key) => configTarget(key, byKey, defs, localVariablesOf(work)),
          cell: (target, value) => (target.target === "suppress" && typeof value !== "boolean" ? "true (not built) or false"
            : (target.target === "dimension" || target.target === "variable") && typeof value !== "number" && typeof value !== "string" ? "a number or an expression"
            : { value: subst(value as Json) as Json }),
        });
        if (!plan.ok) { bad(plan.error); return; }
        take(plan.changes);
        for (const t of plan.drives) if ("feature" in t && t.feature) touched.add(t.feature);
        done.push(plan.done);
        return;
      }
      default: bad(`unknown op "${e.op}" (${EDIT_OPS.join(", ")})`);
    }
  });
  if (problems.length) return empty();
  return { changes, inverse, done, problems, after: work, sketches, touched: Array.from(touched), ...(projectChanges.length ? { project: projectChanges } : {}) };
}

/** What a key of a configure edit's `set` drives, or why it drives nothing. */
function configTarget(key: string, byKey: (key: string) => FeatureItem | undefined, defs: Defs, vars: readonly { id: string; name: string }[]): ConfigTarget | string {
  const k = key.trim();
  if (k.startsWith("#")) { const v = vars.find((x) => x.name === k.slice(1)); return v ? { target: "variable", variable: v.id } : `there is no variable "${k.slice(1)}" in this part studio. The variables are: ${vars.map((x) => x.name).join(", ") || "(none)"}`; }
  const at = k.lastIndexOf(".");
  if (at <= 0) return 'a target is "<feature>.<parameter>", "<feature>.suppressed", "<sketch>.<dimension id>" or "#<variable>"';
  const f = byKey(k.slice(0, at)), param = k.slice(at + 1);
  if (!f) return `there is no feature "${k.slice(0, at)}"`;
  if (param === "suppressed") return { target: "suppress", feature: f.id };
  const def = definitionFor(defs, f);
  if (def && def.schema.some((x) => x.key === param)) return { target: "param", feature: f.id, key: param };
  const sketch = f.featureType === "sketch" ? (f.params.sketch as unknown as SketchData | undefined) : undefined;
  if (sketch && sketch.constraints && sketch.constraints[param] && typeof sketch.constraints[param].value === "number") return { target: "dimension", feature: f.id, constraint: param };
  return `"${f.name}" has no parameter${sketch ? " or dimension" : ""} "${param}". Its parameters are: ${def ? def.schema.map((x) => x.key).join(", ") : "(unknown type)"}${sketch ? `; its dimensions: ${Object.keys(sketch.constraints || {}).filter((c) => typeof sketch.constraints[c].value === "number").join(", ") || "(none)"}` : ""}`;
}

// ---------------------------------------------------------------- picks: references by description

const hasPick = (v: unknown): boolean => {
  if (Array.isArray(v)) return v.some(hasPick);
  if (!isObject(v)) return false;
  if (v.pick !== undefined && (v.kind === "face" || v.kind === "edge" || v.kind === "vertex")) return true;
  return Object.values(v).some(hasPick);
};
/** Whether an edit can only be planned against the model as built (it picks geometry, or names a part). */
export const needsModel = (e: unknown): boolean => isObject(e) && (e.op === "set_part" || hasPick(e));

/**
 * Whether an add or set names, in a bodies parameter, something that is neither a body known now nor a feature:
 * a body that edits before it in the same call make (by its part name), so the model must be built to find it.
 */
function namesUnbuilt(e: unknown, defs: Defs, work: ItemDoc, bodies: readonly KnownBody[], refs: ReadonlyMap<string, string>): boolean {
  if (!isObject(e) || (e.op !== "add" && e.op !== "set") || !isObject(e.params)) return false;
  const features = featuresOf(work);
  const had = e.op === "set" && typeof e.feature === "string" ? features.find((f) => f.id === e.feature || f.name === e.feature) : null;
  const type = e.op === "add" ? e.type : had ? had.featureType : null;
  const def = typeof type === "string" ? definitionFor(defs, { featureType: type, params: (had ? had.params : {}) as JsonObject }) : undefined;
  if (!def) return false;
  const names = partNamesOf(work);
  for (const f of def.schema) {
    if (f.kind !== "bodies") continue;
    const v = (e.params as JsonObject)[f.key], l = typeof v === "string" ? [v] : Array.isArray(v) ? v : [];
    for (const x of l) {
      if (typeof x !== "string" || !x) continue;
      if (x.startsWith("$") && refs.has(x.slice(1))) continue;
      if (bodiesNamed(bodies, x, features, refs, names).length || features.some((g) => g.id === x || g.name.toLowerCase() === x.toLowerCase())) continue;
      return true;
    }
  }
  return false;
}

/** The body a reference names among the built ones; throws a PickError that lists them. */
export function findBody(bodies: readonly KnownBody[], key: unknown, features: readonly FeatureItem[], refs: ReadonlyMap<string, string>, names: { [id: string]: string } = {}): KnownBody {
  const listed = () => bodies.map((b) => `${names[b.id] || b.name} (made by ${features.find((f) => f.id === b.createdBy)?.name || b.createdBy})`).join(", ") || "(none: nothing has been built yet)";
  if (key === undefined || key === null || key === "") {
    if (bodies.length === 1) return bodies[0];
    throw new PickError(`Say which body: ${listed()}.`);
  }
  if (typeof key !== "string") throw new PickError("body is a body's id, its part name, or the name of the feature that made it.");
  const k = key.startsWith("$") && refs.has(key.slice(1)) ? refs.get(key.slice(1))! : key, low = k.toLowerCase();
  const f = features.find((x) => x.id === k) || features.find((x) => x.name.toLowerCase() === low);
  const hit = bodiesNamed(bodies, key, features, refs, names)[0];
  if (!hit) throw new PickError(`There is no body "${key}"${f ? ` (the feature "${f.name}" made none: it may have failed, or changed a body another feature made)` : ""}. The bodies are: ${listed()}.`);
  return hit;
}

/** An edit with every pick turned into the name it finds on the bodies as built.  Throws a PickError. */
export function resolvePicks(edit: Json, bodies: readonly KnownBody[], features: readonly FeatureItem[], refs: ReadonlyMap<string, string>, names: { [id: string]: string } = {}): Json {
  const one = (v: JsonObject): JsonObject[] => {
    const body = findBody(bodies, v.body, features, refs, names);
    if (!body.mesh) throw new PickError(`The body "${body.name}" has no geometry to pick from.`);
    const found = pickGeometry(body.mesh, v.kind as GeoKind, v.pick);
    return found.map((g) => ({ kind: v.kind, body: body.id, name: g.name }));
  };
  const walk = (v: Json): Json => {
    if (Array.isArray(v)) return v.flatMap((x) => (isObject(x) && x.pick !== undefined && (x.kind === "face" || x.kind === "edge" || x.kind === "vertex") ? (one(x) as Json[]) : [walk(x)]));
    if (!isObject(v)) return v;
    if (v.pick !== undefined && (v.kind === "face" || v.kind === "edge" || v.kind === "vertex")) {
      const found = one(v);
      if (found.length !== 1) throw new PickError(`${JSON.stringify(v.pick)} finds ${found.length} ${v.kind}s, and one is wanted here. Leave "all" out, or narrow it (nearest: [x, y, z]).`);
      // a frame turn riding on a sketch plane's pick survives the pick being resolved
      return { ...found[0], ...(v.x_axis !== undefined ? { x_axis: v.x_axis } : {}), ...(v.flip_y !== undefined ? { flip_y: v.flip_y } : {}) };
    }
    const out: JsonObject = {};
    for (const [k, x] of Object.entries(v)) out[k] = walk(x as Json);
    return out;
  };
  return walk(edit);
}

/**
 * Plan a batch whose edits may pick geometry of the model: the edits before a pick are planned, the document as
 * it would then be is built (`build`), the pick is resolved on those bodies, and planning goes on.  So one call
 * can extrude a block and sketch on its top face.  Nothing is changed: the result is one Plan for the whole
 * batch, or the problems.
 */
export async function planStaged(doc: ItemDoc, defs: Defs, list: unknown, o: PlanOptions, build: (doc: ItemDoc) => Promise<{ bodies: KnownBody[]; failed: { name: string; message: string }[] }>): Promise<Plan> {
  if (!Array.isArray(list) || !list.length || !list.some((e) => needsModel(e) || namesUnbuilt(e, defs, doc, o.bodies || [], o.refs || new Map()))) return planEdits(doc, defs, list, o);
  const refs = o.refs || new Map<string, string>();
  const total: Plan = { changes: [], inverse: [], done: [], problems: [], after: doc, sketches: {}, touched: [] };
  const fail = (problems: string[]): Plan => ({ changes: [], inverse: [], done: [], problems, after: doc, sketches: {}, touched: [] });
  let work = doc, at = 0, projectItems = o.projectItems;
  const run = (edits: unknown[], bodies?: readonly KnownBody[]): string[] | null => {
    if (!edits.length) return null;
    const p = planEdits(work, defs, edits, { ...o, refs, offset: at, bodies: bodies || o.bodies, projectItems });
    if (p.problems.length) return p.problems;
    if (p.project && projectItems) { const d = newItemDoc("project", projectItems.slice()); applyChanges(d, p.project); projectItems = Array.from(d.items.values()); total.project = [...(total.project || []), ...p.project]; }
    total.changes.push(...p.changes); total.inverse.unshift(...p.inverse); total.done.push(...p.done);
    Object.assign(total.sketches, p.sketches); total.touched.push(...p.touched);
    work = p.after; at += edits.length;
    return null;
  };
  let pending: unknown[] = [];
  let known: readonly KnownBody[] = o.bodies || [];
  for (const e of list) {
    // a body named by its part name that an earlier edit of this call makes (the Front of a Box generator) is
    // only known once that edit is built: build first, as for a pick, so that the name is stored as its id
    if (!needsModel(e) && !namesUnbuilt(e, defs, work, known, refs)) { pending.push(e); continue; }
    const bad = run(pending); pending = [];
    if (bad) return fail(bad);
    const built = await build(work);
    known = built.bodies;
    let resolved: Json;
    try { resolved = resolvePicks(e as Json, built.bodies, featuresOf(work), refs, partNamesOf(work)); }
    catch (err) {
      if (!(err instanceof PickError)) throw err;
      const why = built.failed.length ? ` (${built.failed.map((f) => `"${f.name}" failed: ${f.message}`).join("; ")})` : "";
      return fail([`edit ${at + 1} (${String((e as JsonObject).op)}): ${err.message}${why}`]);
    }
    const bad2 = run([resolved], built.bodies);
    if (bad2) return fail(bad2);
  }
  const bad = run(pending);
  if (bad) return fail(bad);
  total.after = work; total.touched = Array.from(new Set(total.touched));
  return total;
}

/** What the model answers for a sketch that follows it: the "sketch-follow" worker service's answer. */
export interface Followed { data: SketchData; changed: boolean; lost: string[] }
/**
 * The projections an assistant asked for are written as placeholders (`pending`: a point at 0,0, mcp/sketch.ts)
 * because the planner has no kernel.  This puts the real curves in the document at edit time: every sketch that
 * still holds a placeholder is handed to `follow` (the worker's "sketch-follow" service, on the model as it was
 * just before that sketch), and what comes back is stored.  A placeholder whose source is not in the model is
 * taken out and named in `lost`.  `follow` answers null for a sketch that was not built (suppressed, failed,
 * after the rollback bar): its placeholders wait.  The changes are ordinary edits: commit them and keep their
 * inverse with the call's, so that one change_id takes the whole edit back.
 */
export async function resolvePending(doc: ItemDoc, follow: (feature: FeatureItem, data: SketchData) => Promise<Followed | null>): Promise<{ changes: ItemChange[]; resolved: string[]; lost: string[] }> {
  const changes: ItemChange[] = [], resolved: string[] = [], lost: string[] = [];
  for (const f of featuresOf(doc)) {
    const data = f.featureType === "sketch" ? (f.params.sketch as unknown as SketchData | undefined) : undefined;
    if (!data || !data.entities || !Object.values(data.entities).some((e) => e && (e as { pending?: unknown }).pending === true)) continue;
    let got: Followed | null = null;
    try { got = await follow(f, data); } catch (e) { got = null; }
    if (!got) continue;
    lost.push(...got.lost.map((m) => `${f.name}: ${m}`));
    if (!got.changed) continue;
    const c = edits.setParams(doc, f.id, { ...f.params, sketch: got.data as unknown as JsonObject });
    if (c.length) { changes.push(...c); resolved.push(f.name); }
  }
  return { changes, resolved, lost };
}

/** What undoes `changes` on `doc` as it is now, and the document afterwards. */
export function applyRecorded(doc: ItemDoc, changes: readonly ItemChange[]): { applied: ItemChange[]; inverse: ItemChange[] } {
  const work = copyDoc(doc), applied: ItemChange[] = [], inverse: ItemChange[] = [];
  for (const c of changes) { const inv = invertChange(work, c); if (applyChanges(work, [c]).size) { applied.push(c); if (inv) inverse.unshift(inv); } }
  return { applied, inverse };
}

// ---------------------------------------------------------------- one change_id, more than one document

/** What a change also wrote OUTSIDE its own document, as what takes it back: the project's variables, a part's properties in its part studio. */
export interface UndoAlso { docId: string; inverse: ItemChange[] }
/** A document that can be read and committed to: an open part studio, the project's own document. */
export interface UndoTarget { doc(): Promise<ItemDoc>; commit(changes: ItemChange[]): Promise<void> }

/**
 * Take back (or put back) what a change wrote in other documents than its own.  `open` gives a document by id
 * (null: it is no longer in the project, or is of a kind that is not opened here).  Returns what puts it all
 * back again (the redo record's `also`), how many item changes were made, and the documents that were missing.
 */
export async function undoAlso(also: readonly UndoAlso[] | undefined, open: (docId: string) => Promise<UndoTarget | null>): Promise<{ swap: UndoAlso[]; changes: number; missing: string[] }> {
  const swap: UndoAlso[] = [], missing: string[] = [];
  let changes = 0;
  for (const a of Array.isArray(also) ? also : []) {
    if (!a || typeof a.docId !== "string" || !Array.isArray(a.inverse)) continue;
    const target = await open(a.docId);
    if (!target) { missing.push(a.docId); continue; }
    const { applied, inverse } = applyRecorded(await target.doc(), a.inverse);
    if (applied.length) await target.commit(applied);
    changes += applied.length;
    swap.push({ docId: a.docId, inverse });
  }
  return { swap, changes, missing };
}

/** What a call that MADE documents leaves to be undone by, and what its undo leaves to be redone by. */
export interface UndoDocuments { created?: string[]; trashed?: { batch: string; paths: string[] } }
/**
 * Undo of a change that made documents (enclosure_from_board's new part studio): they go to the project's trash,
 * with their history, and redo brings that batch back.  `io` is the project's trash (the server's routes).
 * Null when the record made no document.
 */
export async function undoDocuments(undo: UndoDocuments | undefined, io: { trash(paths: string[]): Promise<string>; restore(batch: string, paths: string[]): Promise<void> }): Promise<{ swap: UndoDocuments; said: string } | null> {
  const created = undo && Array.isArray(undo.created) ? undo.created.filter((x): x is string => typeof x === "string" && !!x) : [];
  if (created.length) {
    const batch = await io.trash(created);
    return { swap: { trashed: { batch, paths: created } }, said: `${created.join(", ")} went to the project's trash (redo_changes brings ${created.length === 1 ? "it" : "them"} back).` };
  }
  const t = undo && undo.trashed;
  if (t && typeof t.batch === "string" && Array.isArray(t.paths)) {
    await io.restore(t.batch, t.paths);
    return { swap: { created: t.paths.slice() }, said: `${t.paths.join(", ")} came back from the trash.` };
  }
  return null;
}

export { materialOf };
