// drawing/mech/format.ts — the items of a drawing document (../format.ts, a `.jdrw`) that draw a part studio or an
// assembly: views made by the modelling kernel's hidden line removal, dimensions and annotations tied to the
// model's geometry by name, and tables read from the model.  The sheets, the title block, the notes and the text
// are the drawing's own; these item types sit beside the board's.
//
//   drawing (id "drawing")   gains  model: { docId, kind: "part" | "assembly", path? }   what the drawing is of
//                                   projection: "third" | "first"                          the projection symbol and where projected views show
//
//   model_view      a base view: { sheet, x, y, scale, orientation: "front" | "back" | "top" | "bottom" | "left" | "right" |
//                   "iso" | "dimetric" | "trimetric" | "custom", frame? (custom: { x, y, z }), bodies?: [ids], model?,
//                   hidden?, tangent?, label?, showScale?, crop?: [u0, v0, u1, v1], breaks?: { [id]: { axis, from, to } },
//                   explode?: <a saved exploded view of the assembly, by id or name>, flat?: <a sheet metal model's id> }
//   projected_view  { of: <view>, direction: "left" | "right" | "up" | "down", x, y }: stays in line with its parent
//   model_section   { of, a: [u, v], b: [u, v], flip?, letter, hatch?: { spacing, angle }, uncut?: [part ids], x, y }
//   model_detail    { of, center: [u, v], radius, scale, letter, x, y }
//   aux_view        { of, edge: Attach (a straight edge of the parent), flip?, x, y }
//   model_dim       { view, kind: "linear" | "aligned" | "angular" | "radius" | "diameter", a: Attach, b?: Attach,
//                   direction?: "horizontal" | "vertical", offset, precision?, tol?: Tolerance, prefix?, suffix?, text? }
//                   (an Attach may also be { box: "top_left" … }: a point of the box round the view, for overall sizes)
//   center_mark     { view, at: Attach (a circle or an arc), size? }
//   centerline      { view, a: Attach, b: Attach }: midway between two straight edges, or along a hole seen from the side
//   leader_note     { view?, at?: Attach, x, y, text, symbol?: "surface" | "weld", value? }
//   gdt_frame       { view?, at?: Attach, x, y, symbol, tolerance, diameter?, modifier?, datums: [letters] }
//   datum_tag       { view, at: Attach, letter, x, y }
//   hole_callout    { view, at: Attach (a hole's circle), x, y, text? }
//   model_bom       { sheet, x, y, w?, columns, model? }       balloon { view, part, x, y }
//   hole_table      { sheet, x, y, view, origin?: Attach }     revision_table { sheet, x, y, rows: { [id]: { rev, description, date, by, order } } }
//   cut_list        { sheet, x, y, model? }                    bend_table { sheet, x, y, view }
//
// A view's u, v are model millimetres in its own plane (u right, v up).  An Attach names what an annotation hangs
// on: an edge, a face (its silhouette or hole) or a vertex of a part by its geometry name, and which point of it;
// so the annotation follows the model, and says so when the name is gone ("dangling").  x, y of a view is where
// the middle of what it shows sits on the page; of an annotation, where its text is.
//
// Pure.  Unknown keys are kept.
import type { Item, ItemDoc, Json, JsonObject } from "../../../../shared/itemdoc/itemdoc";

/**
 * A drawing of a part studio or an assembly is a document type of its own (the server's `model_drawing`, a
 * `.jmdw` file): the same JSON as a board's drawing (a `drawing` item document), opened in a tab of its own by
 * the drawing editor (./editor) instead of from inside a PCB.
 */
export const MODEL_DRAWING_DOC_TYPE = "model_drawing";
export const MODEL_DRAWING_EXT = ".jmdw";
/** True for a document a model drawing's tab opens (by type, or by name where only the path is known). */
export const isModelDrawingDoc = (d: { docType?: string; path: string }): boolean => d.docType === MODEL_DRAWING_DOC_TYPE || /\.jmdw$/i.test(d.path);

/** An empty board: what the page writers are given for a drawing with no board, so the sheet frame and title block are drawn. */
export const EMPTY_BOARD_TEXT = "(kicad_pcb (version 20241229) (generator \"pcbnew\") (generator_version \"9.0\") (general (thickness 1.6)) (paper \"A4\") (layers (0 \"F.Cu\" signal) (2 \"B.Cu\" signal) (25 \"Edge.Cuts\" user)) (setup (pad_to_mask_clearance 0)) (net 0 \"\"))";

export type Vec3 = [number, number, number];
export interface Frame3 { x: Vec3; y: Vec3; z: Vec3 }

export type MechType =
  | "model_view" | "projected_view" | "model_section" | "model_detail" | "aux_view"
  | "model_dim" | "center_mark" | "centerline" | "leader_note" | "gdt_frame" | "datum_tag" | "hole_callout"
  | "model_bom" | "balloon" | "hole_table" | "revision_table" | "cut_list" | "bend_table";

export const MECH_OBJECT_TYPES: { type: MechType; title: string; note: string }[] = [
  { type: "model_view", title: "Model View", note: "a part or an assembly seen from the front, top, right, isometric or a direction of your own, hidden lines found" },
  { type: "projected_view", title: "Projected View", note: "the model seen from beside a view, kept in line with it" },
  { type: "model_section", title: "Section View", note: "the model cut along a line of a view, the cut faces hatched" },
  { type: "model_detail", title: "Detail View", note: "a circle of a view, enlarged" },
  { type: "aux_view", title: "Auxiliary View", note: "the model seen square to a slanted edge of a view" },
  { type: "model_dim", title: "Dimension", note: "a length, an angle, a radius or a diameter measured from the model, with a tolerance" },
  { type: "center_mark", title: "Centre Mark", note: "the cross at the middle of a circle" },
  { type: "centerline", title: "Centreline", note: "the chain line midway between two edges" },
  { type: "leader_note", title: "Note with Leader", note: "text with an arrow to the model; a surface finish or weld symbol" },
  { type: "gdt_frame", title: "Feature Control Frame", note: "a geometric tolerance: symbol, tolerance, datums" },
  { type: "datum_tag", title: "Datum", note: "a datum letter on an edge" },
  { type: "hole_callout", title: "Hole Callout", note: "a hole's diameter, depth and thread, read from the model" },
  { type: "model_bom", title: "Bill of Materials", note: "the assembly's parts with item numbers" },
  { type: "balloon", title: "Balloon", note: "an item number of the bill of materials on a part of a view" },
  { type: "hole_table", title: "Hole Table", note: "every hole of a view: X, Y and size from an origin" },
  { type: "revision_table", title: "Revision Table", note: "the drawing's revisions" },
  { type: "cut_list", title: "Cut List", note: "the frame members of a part studio: profile, length, end angles" },
  { type: "bend_table", title: "Bend Table", note: "the bends of a sheet metal flat pattern" },
];
export const isMechType = (t: string): t is MechType => MECH_OBJECT_TYPES.some((o) => o.type === t);
export const VIEW_TYPES = ["model_view", "projected_view", "model_section", "model_detail", "aux_view"] as const;
export const isViewType = (t: string): boolean => (VIEW_TYPES as readonly string[]).includes(t);

export type Orientation = "front" | "back" | "top" | "bottom" | "left" | "right" | "iso" | "dimetric" | "trimetric" | "custom";
export const ORIENTATIONS: Orientation[] = ["front", "back", "top", "bottom", "left", "right", "iso", "dimetric", "trimetric", "custom"];
export type DimKind = "linear" | "aligned" | "angular" | "radius" | "diameter";
export const DIM_KINDS: DimKind[] = ["linear", "aligned", "angular", "radius", "diameter"];

/** What an annotation hangs on, in a view. */
export interface Attach extends JsonObject {
  part?: string;
  edge?: string; face?: string; vertex?: string;
  /** which point of an edge: an end, the middle, or the centre of a circle or an arc (the default for those) */
  at?: "start" | "end" | "mid" | "center";
  /** a free point of the view plane, model mm */
  point?: [number, number];
  /** a point of the box round everything the view shows: a corner or the middle of a side (overall sizes) */
  box?: "left" | "right" | "top" | "bottom" | "top_left" | "top_right" | "bottom_left" | "bottom_right" | "center";
}
export function isAttach(v: unknown): v is Attach {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const a = v as Attach;
  if (Array.isArray(a.point)) return a.point.length === 2 && a.point.every((n) => typeof n === "number" && Number.isFinite(n));
  if (typeof a.box === "string") return BOX_POINTS.includes(a.box);
  return typeof a.edge === "string" || typeof a.face === "string" || typeof a.vertex === "string";
}
export const BOX_POINTS = ["left", "right", "top", "bottom", "top_left", "top_right", "bottom_left", "bottom_right", "center"];
export function attachText(a: Attach): string {
  if (a.point) return `(${a.point[0]}, ${a.point[1]})`;
  if (a.box) return `the view's ${a.box.replace("_", " ")}`;
  const what = a.vertex ? `vertex ${a.vertex}` : a.edge ? `edge ${a.edge}` : `face ${a.face}`;
  return what + (a.at ? ` ${a.at}` : "") + (a.part ? ` of ${a.part}` : "");
}

/** A dimension's tolerance: ±t, +p/−m, limits, or a fit class written after the number. */
export interface Tolerance extends JsonObject { type: "sym" | "dev" | "limits" | "fit"; plus?: number; minus?: number; fit?: string }

export interface ModelRef extends JsonObject { docId: string; kind: "part" | "assembly"; path?: string }
export function isModelRef(v: unknown): v is ModelRef {
  return !!v && typeof v === "object" && typeof (v as ModelRef).docId === "string" && ((v as ModelRef).kind === "part" || (v as ModelRef).kind === "assembly");
}
/** The model a view draws: its own, else its parent's, else the drawing's. */
export function modelOf(doc: ItemDoc, it: Item | undefined): ModelRef | null {
  for (let i = 0, cur = it; cur && i < 8; i++) {
    if (isModelRef(cur.model)) return cur.model;
    const up = typeof cur.of === "string" ? cur.of : typeof cur.view === "string" ? cur.view : "";
    cur = up ? doc.items.get(up) : undefined;
  }
  const set = doc.items.get("drawing");
  return set && isModelRef(set.model) ? set.model : null;
}
export const projectionOf = (doc: ItemDoc): "third" | "first" => (doc.items.get("drawing")?.projection === "first" ? "first" : "third");

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: Vec3): Vec3 => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const neg = (a: Vec3): Vec3 => [-a[0], -a[1], -a[2]];
const isVec = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n));

/** A view plane looking from where `eye` points, with `up` as near to the paper's up as it can be. */
export function frameLooking(eye: Vec3, up: Vec3 = [0, 0, 1]): Frame3 {
  const z = norm(eye);
  let y = sub(up, [z[0] * dot(up, z), z[1] * dot(up, z), z[2] * dot(up, z)]);
  if (Math.hypot(y[0], y[1], y[2]) < 1e-6) y = Math.abs(z[2]) > 0.9 ? [0, 1, 0] : [0, 0, 1];
  y = norm(sub(y, [z[0] * dot(y, z), z[1] * dot(y, z), z[2] * dot(y, z)]));
  return { x: norm(cross(y, z)), y, z };
}
/** The view planes of the named orientations (Z is up in a part studio; the front is seen from −Y). */
export function orientationFrame(o: string, custom?: unknown): Frame3 {
  switch (o) {
    case "back": return { x: [-1, 0, 0], y: [0, 0, 1], z: [0, 1, 0] };
    case "top": return { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
    case "bottom": return { x: [1, 0, 0], y: [0, -1, 0], z: [0, 0, -1] };
    case "right": return { x: [0, 1, 0], y: [0, 0, 1], z: [1, 0, 0] };
    case "left": return { x: [0, -1, 0], y: [0, 0, 1], z: [-1, 0, 0] };
    case "iso": return frameLooking([1, -1, 1]);
    case "dimetric": return frameLooking([1, -1, 0.5]);
    case "trimetric": return frameLooking([1, -0.6, 0.45]);
    case "custom": {
      const f = custom as Partial<Frame3> | undefined;
      if (f && isVec(f.z)) return isVec(f.x) ? { x: norm(f.x), y: norm(cross(norm(f.z), norm(f.x))), z: norm(f.z) } : frameLooking(f.z, isVec(f.y) ? f.y : [0, 0, 1]);
      return orientationFrame("front");
    }
    default: return { x: [1, 0, 0], y: [0, 0, 1], z: [0, -1, 0] };
  }
}
/**
 * The plane of a view projected from another: `direction` is where it sits on the sheet beside its parent.  In
 * third angle the view on the right shows the model from the right; in first angle, from the left.
 */
export function projectedFrame(p: Frame3, direction: string, projection: "third" | "first"): Frame3 {
  const third = projection !== "first";
  const from = third ? direction : ({ left: "right", right: "left", up: "down", down: "up" } as Record<string, string>)[direction] || direction;
  switch (from) {
    case "right": return { x: neg(p.z), y: p.y, z: p.x };
    case "left": return { x: p.z, y: p.y, z: neg(p.x) };
    case "up": return { x: p.x, y: neg(p.z), z: p.y };
    default: return { x: p.x, y: p.z, z: neg(p.y) };
  }
}

export function mechDefaults(type: MechType): JsonObject {
  switch (type) {
    case "model_view": return { orientation: "front", scale: 1, hidden: false, tangent: true, showScale: true };
    case "projected_view": return { direction: "right", hidden: false, tangent: true };
    case "model_section": return { flip: false, hidden: false, hatch: { spacing: 3, angle: 45 } };
    case "model_detail": return { radius: 10, scale: 2 };
    case "aux_view": return { flip: false, hidden: false };
    case "model_dim": return { kind: "linear", direction: "horizontal", offset: 8, precision: 2 };
    case "center_mark": return { size: 2 };
    case "centerline": return {};
    case "leader_note": return { text: "NOTE" };
    case "gdt_frame": return { symbol: "position", tolerance: "0.1", datums: [] };
    case "datum_tag": return { letter: "A" };
    case "hole_callout": return {};
    case "model_bom": return { columns: ["item", "qty", "name", "partNumber", "material"] };
    case "balloon": return {};
    case "hole_table": return {};
    case "revision_table": return { rows: {} };
    case "cut_list": return {};
    case "bend_table": return {};
  }
}

export const GDT_SYMBOLS = ["straightness", "flatness", "circularity", "cylindricity", "profile_line", "profile_surface", "perpendicularity", "angularity", "parallelism", "position", "concentricity", "symmetry", "runout", "total_runout"] as const;
export const BOM_COLUMNS = ["item", "qty", "name", "partNumber", "description", "material", "supplier"] as const;
export const BOM_TITLES: Record<string, string> = { item: "Item", qty: "Qty", name: "Name", partNumber: "Part number", description: "Description", material: "Material", supplier: "Supplier" };

const str = (v: Json | undefined): string => (typeof v === "string" ? v : "");
const isPt = (v: unknown): boolean => Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === "number" && Number.isFinite(n));

/** What is wrong with a mechanical item, in words (null when it is fine). */
export function mechProblem(doc: ItemDoc, it: Item): string | null {
  const name = str(it.name) || it.id;
  const parent = (key: "of" | "view", must: boolean): string | null => {
    const v = doc.items.get(str(it[key]));
    if (!v) return must ? `${name}: "${key}" must name a view of the model` : null;
    return isViewType(v.type) ? null : `${name}: "${key}" must name a view of the model`;
  };
  switch (it.type as MechType) {
    case "model_view":
      if (it.orientation !== undefined && !ORIENTATIONS.includes(it.orientation as Orientation)) return `${name}: orientation is one of ${ORIENTATIONS.join(", ")}`;
      return modelOf(doc, it) ? null : `${name} names no part studio or assembly (model: { docId, kind })`;
    case "projected_view":
      if (!["left", "right", "up", "down"].includes(str(it.direction))) return `${name}: direction is left, right, up or down`;
      return parent("of", true);
    case "model_section": return parent("of", true) || (isPt(it.a) && isPt(it.b) ? null : `${name}: "a" and "b" are the ends of the cut line, [u, v] in the parent view's millimetres`);
    case "model_detail": return parent("of", true) || (isPt(it.center) && typeof it.radius === "number" && it.radius > 0 ? null : `${name}: "center" is [u, v] in the parent view's millimetres and "radius" its size`);
    case "aux_view": return parent("of", true) || (isAttach(it.edge) ? null : `${name}: "edge" names a straight edge of the parent view`);
    case "model_dim": {
      const k = str(it.kind) || "linear";
      if (!DIM_KINDS.includes(k as DimKind)) return `${name}: kind is one of ${DIM_KINDS.join(", ")}`;
      if (!isAttach(it.a)) return `${name}: "a" is what the dimension is attached to: { edge | face | vertex, part?, at? } or { point: [u, v] }`;
      if ((k === "linear" || k === "aligned" || k === "angular") && it.b !== undefined && !isAttach(it.b)) return `${name}: "b" is the other end, like "a"`;
      if (k === "angular" && !isAttach(it.b)) return `${name}: an angle is between two straight edges, "a" and "b"`;
      return parent("view", true);
    }
    case "center_mark": case "hole_callout": case "datum_tag":
      return parent("view", true) || (isAttach(it.at) ? null : `${name}: "at" is what it is attached to`);
    case "centerline": return parent("view", true) || (isAttach(it.a) && isAttach(it.b) ? null : `${name}: "a" and "b" are the two edges it lies between`);
    case "leader_note": case "gdt_frame":
      if (it.at !== undefined && !isAttach(it.at)) return `${name}: "at" is what the leader points to`;
      return it.view !== undefined ? parent("view", true) : null;
    case "balloon": return parent("view", true) || (str(it.part) ? null : `${name}: "part" is the instance the balloon is on`);
    case "hole_table": case "bend_table": return parent("view", true);
    default: return null;
  }
}

/** The views of a drawing's model, each after the view it is made from. */
export function viewOrder(doc: ItemDoc): Item[] {
  const views = [...doc.items.values()].filter((i) => isViewType(i.type));
  const out: Item[] = [], seen = new Set<string>();
  const visit = (v: Item, depth: number): void => {
    if (seen.has(v.id) || depth > 12) return;
    const p = typeof v.of === "string" ? doc.items.get(v.of) : undefined;
    if (p && isViewType(p.type)) visit(p, depth + 1);
    if (!seen.has(v.id)) { seen.add(v.id); out.push(v); }
  };
  for (const v of views) visit(v, 0);
  return out;
}
