// drawing/format.ts — a drawing document: a `.jdrw` file, Junction's take on Altium's Draftsman.
//
// A board's fabrication or assembly drawing as a document of its own: several sheets, each with board views
// (whole board, detail and cross-section views), a drill table, the layer stack legend, a bill of materials,
// notes and dimensions.  Nothing of the board is copied in: every view, table and dimension is drawn from the
// board as it is now (fab/drawing.ts), so the drawing follows the board as people work on it ("live-linked").
//
// A JSON item document (web/shared/itemdoc/itemdoc.ts) whose `junction` kind is "drawing".  Its items:
//
//   drawing        one item, id "drawing": the title block and settings
//                  { title?, revision?, company?, drawnBy?, checkedBy?, date?, units: "mm" | "inch", board? }
//   sheet          a page: { name, order, paper: "A4" … "A0" | "A" … "E" | "Letter" | "Tabloid", portrait? }
//   board_view     { sheet, x, y, scale, side, preset, layers?, rotation?, label?, showScale?, values?, ... }
//   detail_view    a board view of an area: board_view's keys and { of: <board_view id>, area: [x0, y0, x1, y1] (board mm), letter }
//   section_view   a cut through the board: { of: <board_view id>, axis: "x" | "y", at (board mm), letter, scale, exaggerate }
//   drill_table    { sheet, x, y, units?, symbols? }
//   layer_stack    { sheet, x, y, graphic?, columns? }
//   bom_table      { sheet, x, y, side: "all" | "top" | "bottom", columns, maxRows? }
//   notes          { sheet, x, y, w, title, lines: string[], numbered? }  (text variables: ${BOARD_THICKNESS} …)
//   text           { sheet, x, y, text, size, bold? }
//   dimension      { view: <board_view id>, a: Anchor, b: Anchor, direction: "horizontal" | "vertical" | "aligned", offset (page mm), precision? }
//
// x, y are the top left of the object on its sheet, millimetres from the page's top left; a board view's x, y is
// the centre of the board (or area) it draws.  A dimension sits on the sheet of its view, and its ends are
// anchored to the board: a corner of the outline, a part, a pad (so the number changes when the board does).
//
// Pure: no DOM, no network.  Unknown item types and keys are kept as they are.
import { MECH_OBJECT_TYPES, isMechType, mechDefaults, mechProblem, type MechType } from "./mech/format";
import { byOrder, newItemDoc, newId, orderBetween, serializeItemDoc, type Item, type ItemDoc, type Json, type JsonObject } from "../../../shared/itemdoc/itemdoc";

export const DRAWING_KIND = "drawing";
export const DRAWING_EXT = ".jdrw";
export const DRAWING_ITEM_ID = "drawing";
export const DRAWING_DOC_TYPE = "drawing";

/** Paper sizes, landscape, mm (KiCad's PAGE_INFO). */
export const PAPERS: Record<string, [number, number]> = {
  A5: [210, 148], A4: [297, 210], A3: [420, 297], A2: [594, 420], A1: [841, 594], A0: [1189, 841],
  A: [279.4, 215.9], B: [431.8, 279.4], C: [558.8, 431.8], D: [863.6, 558.8], E: [1117.6, 863.6],
  Letter: [279.4, 215.9], Legal: [355.6, 215.9], Tabloid: [431.8, 279.4],
};
export const PAPER_NAMES = Object.keys(PAPERS);

export type Side = "top" | "bottom";
/** What a board view draws. */
export type ViewPreset = "assembly" | "fabrication" | "drill_map" | "silkscreen" | "copper" | "outline" | "custom";
export const VIEW_PRESETS: { id: ViewPreset; title: string; note: string }[] = [
  { id: "assembly", title: "Assembly", note: "board outline, pads in grey, part outlines and references (the Fab layer)" },
  { id: "fabrication", title: "Fabrication", note: "board outline, copper in grey and the drill symbols" },
  { id: "drill_map", title: "Drill map", note: "board outline and a drill symbol at every hole" },
  { id: "silkscreen", title: "Silkscreen", note: "board outline, pads in grey and the legend" },
  { id: "copper", title: "Copper", note: "board outline and the copper of the side, in its layer colour" },
  { id: "outline", title: "Outline", note: "the board outline only" },
  { id: "custom", title: "Custom layers", note: "the layers listed in `layers`" },
];

/** The board's object types; a drawing of a part or an assembly has more (mech/format.ts MechType). */
export type BoardObjectType = "board_view" | "detail_view" | "section_view" | "drill_table" | "layer_stack" | "cavity_table" | "bom_table" | "notes" | "text" | "dimension";
export type ObjectType = BoardObjectType | MechType;
export const OBJECT_TYPES: { type: BoardObjectType; title: string; note: string }[] = [
  { type: "board_view", title: "Board View", note: "the board from the top or bottom, at a round scale" },
  { type: "detail_view", title: "Detail View", note: "an area of a board view, enlarged, with a callout on the view" },
  { type: "section_view", title: "Section View", note: "a cut through the board along a line of a board view: the layers, holes and vias" },
  { type: "drill_table", title: "Drill Table", note: "every drill group with its symbol, size, plating, layer span and count" },
  { type: "layer_stack", title: "Layer Stack Legend", note: "the board's stackup: layers, materials, thicknesses, with a drawing of the stack" },
  { type: "cavity_table", title: "Cavity Table", note: "the board's cavities: floor and ceiling layers, open or closed, routed depth, room and the embedded parts in each" },
  { type: "bom_table", title: "Bill of Materials", note: "the parts on the board, grouped by value and footprint" },
  { type: "notes", title: "Notes", note: "numbered notes; ${BOARD_THICKNESS}, ${COPPER_LAYERS}, ${FINISH}, ${BOARD_WIDTH}, ${BOARD_HEIGHT} … are filled in from the board" },
  { type: "text", title: "Text", note: "a line of text" },
  { type: "dimension", title: "Dimension", note: "a linear dimension between two points of the board in a board view" },
];
/** Every type of object a sheet can hold: the board's and the model's. */
export const ALL_OBJECT_TYPES: { type: ObjectType; title: string; note: string }[] = [...OBJECT_TYPES, ...MECH_OBJECT_TYPES];
export const isObjectType = (t: string): t is ObjectType => OBJECT_TYPES.some((o) => o.type === t) || isMechType(t);

/** Where a dimension's end is, on the board. */
export type Anchor =
  | { corner: "top_left" | "top_right" | "bottom_left" | "bottom_right" }
  | { edge: "left" | "right" | "top" | "bottom" }
  | { ref: string; pad?: string }
  | { at: [number, number] };

export const BOM_COLUMNS = ["item", "qty", "refs", "value", "footprint", "mpn", "manufacturer", "description", "side"] as const;
export const BOM_COLUMN_TITLES: Record<string, string> = { item: "#", qty: "Qty", refs: "References", value: "Value", footprint: "Footprint", mpn: "MPN", manufacturer: "Manufacturer", description: "Description", side: "Side" };
export const STACK_COLUMNS = ["layer", "type", "material", "thickness", "epsilon_r", "loss_tangent", "color"] as const;
export const STACK_COLUMN_TITLES: Record<string, string> = { layer: "Layer", type: "Type", material: "Material", thickness: "Thickness", epsilon_r: "εr", loss_tangent: "Loss tan", color: "Colour" };
export const DRILL_COLUMNS = ["symbol", "size", "plated", "span", "count", "slots"] as const;
export const CAVITY_COLUMN_TITLES: Record<string, string> = { cavity: "Cavity", layers: "Floor to ceiling", opens: "Opens", depth: "Routed depth", room: "Room", dielectric: "Dielectric", area: "Area", parts: "Parts" };
export const DRILL_COLUMN_TITLES: Record<string, string> = { symbol: "Symbol", size: "Diameter", plated: "Plated", span: "Layers", count: "Count", slots: "Slots" };

/** The text variables a note may use, and what each is. */
export const NOTE_VARIABLES: [string, string][] = [
  ["BOARD_THICKNESS", "finished thickness, mm (the stackup's, else the board's)"], ["COPPER_LAYERS", "number of copper layers"],
  ["BOARD_WIDTH", "outline width, mm"], ["BOARD_HEIGHT", "outline height, mm"], ["FINISH", "copper finish"],
  ["MIN_HOLE", "smallest drill, mm"], ["HOLE_COUNT", "number of holes"], ["PART_COUNT", "parts on the board"],
  ["SOLDER_MASK", "solder mask colour"], ["SILKSCREEN", "silkscreen colour"], ["TITLE", "the drawing's title"], ["REVISION", "the revision"], ["DATE", "the date"],
];

export interface DrawingSettings extends Item { type: "drawing"; title?: string; revision?: string; company?: string; drawnBy?: string; checkedBy?: string; date?: string; units?: "mm" | "inch"; board?: string }
export interface SheetItem extends Item { type: "sheet"; name: string; order: string; paper: string; portrait?: boolean }

const isObj = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
export const num = (v: Json | undefined, d: number): number => (typeof v === "number" && isFinite(v) ? v : d);
export const strOf = (v: Json | undefined, d = ""): string => (typeof v === "string" ? v : d);

export function settingsOf(doc: ItemDoc): DrawingSettings {
  const it = doc.items.get(DRAWING_ITEM_ID);
  return (it && it.type === "drawing" ? it : { id: DRAWING_ITEM_ID, type: "drawing", units: "mm" }) as DrawingSettings;
}
export function sheetsOf(doc: ItemDoc): SheetItem[] {
  return byOrder([...doc.items.values()].filter((i) => i.type === "sheet") as (SheetItem & { order?: Json })[]) as SheetItem[];
}
/** The objects drawn on a sheet, in drawing order (dimensions on the sheet of their view). */
export function objectsOn(doc: ItemDoc, sheetId: string): Item[] {
  const all = [...doc.items.values()].filter((i) => isObjectType(i.type));
  const on = all.filter((i) => sheetOf(doc, i) === sheetId);
  return byOrder(on as (Item & { order?: Json })[]) as Item[];
}
/** The sheet an object is on: its own, or (a dimension, a detail or section view without one) its view's. */
export function sheetOf(doc: ItemDoc, it: Item): string {
  if (typeof it.sheet === "string" && it.sheet) return it.sheet;
  const v = typeof it.view === "string" ? it.view : typeof it.of === "string" ? it.of : "";
  const parent = v ? doc.items.get(v) : undefined;
  return parent && parent !== it ? sheetOf(doc, parent) : "";
}
export function pageSize(s: Pick<SheetItem, "paper" | "portrait">): [number, number] {
  const p = PAPERS[s.paper] || PAPERS.A3;
  return s.portrait ? [p[1], p[0]] : [p[0], p[1]];
}
/** The default name of an object of a type: "Board View 2". */
export function nextName(doc: ItemDoc, type: ObjectType): string {
  const title = (ALL_OBJECT_TYPES.find((o) => o.type === type) || { title: type }).title;
  const taken = new Set([...doc.items.values()].map((i) => strOf(i.name)));
  for (let n = 1; ; n++) if (!taken.has(`${title} ${n}`)) return `${title} ${n}`;
}
/** The next free view letter ("A", "B" …) for detail and section views. */
export function nextLetter(doc: ItemDoc): string {
  const used = new Set([...doc.items.values()].map((i) => strOf(i.letter)).filter(Boolean));
  for (let i = 0; i < 26; i++) { const c = String.fromCharCode(65 + i); if (!used.has(c)) return c; }
  return "Z";
}
/** An order key after every object of the document. */
export function lastOrder(doc: ItemDoc): string {
  let last: string | null = null;
  for (const i of doc.items.values()) { const o = strOf(i.order); if (o && (!last || o > last)) last = o; }
  return orderBetween(last, null);
}

/** The defaults of each object type, beside what the caller gives. */
export function defaultsFor(type: ObjectType): JsonObject {
  if (isMechType(type)) return mechDefaults(type);
  switch (type) {
    case "board_view": return { side: "top", preset: "assembly", scale: 1, rotation: 0, showScale: true, values: false };
    case "detail_view": return { side: "top", preset: "assembly", scale: 4, showScale: true };
    case "section_view": return { axis: "x", scale: 4, exaggerate: 1 };
    case "drill_table": return { units: "mm", symbols: true };
    case "layer_stack": return { graphic: true, columns: ["layer", "type", "material", "thickness", "epsilon_r"] };
    case "cavity_table": return { columns: ["cavity", "layers", "opens", "depth", "room", "parts"] };
    case "bom_table": return { side: "all", columns: ["item", "qty", "refs", "value", "footprint"], maxRows: 0 };
    case "notes": return { title: "NOTES", w: 120, numbered: true, lines: [] };
    case "text": return { text: "Text", size: 3.5, bold: false };
    case "dimension": return { direction: "horizontal", offset: 8, precision: 2 };
  }
}

/** A new object item. */
export function newObject(doc: ItemDoc, type: ObjectType, props: JsonObject = {}): Item {
  const it: Item = { ...defaultsFor(type), ...props, id: typeof props.id === "string" && props.id ? props.id : newId(), type } as Item;
  if (!strOf(it.name)) it.name = nextName(doc, type);
  if (!strOf(it.order)) it.order = lastOrder(doc);
  if ((type === "detail_view" || type === "section_view" || type === "model_section" || type === "model_detail") && !strOf(it.letter)) it.letter = nextLetter(doc);
  return it;
}

/** What is wrong with an object, in words (null when it is fine). */
export function objectProblem(doc: ItemDoc, it: Item): string | null {
  if (!isObjectType(it.type)) return `unknown object type "${it.type}"`;
  if (isMechType(it.type)) { const p = mechProblem(doc, it); if (p) return p; }
  const sheet = sheetOf(doc, it);
  if (isMechType(it.type)) return !sheet || !doc.items.has(sheet) ? `${it.name || it.id} is on no sheet` : null;
  if (!sheet || !doc.items.has(sheet)) return it.type === "dimension" || it.type === "detail_view" || it.type === "section_view" ? `${it.name || it.id} names no board view that is on a sheet` : `${it.name || it.id} is on no sheet`;
  if (it.type === "dimension") {
    const v = doc.items.get(strOf(it.view)); if (!v || (v.type !== "board_view" && v.type !== "detail_view")) return `dimension ${it.name || it.id}: "view" must be a board view or detail view`;
    for (const k of ["a", "b"]) if (!isAnchor(it[k])) return `dimension ${it.name || it.id}: "${k}" must be {corner}, {edge}, {ref, pad?} or {at: [x, y]}`;
  }
  if ((it.type === "detail_view" || it.type === "section_view")) {
    const v = doc.items.get(strOf(it.of)); if (!v || v.type !== "board_view") return `${it.name || it.id}: "of" must be a board view`;
  }
  if (it.type === "detail_view") { const a = it.area; if (!Array.isArray(a) || a.length !== 4 || !a.every((x) => typeof x === "number")) return `${it.name || it.id}: "area" is [x0, y0, x1, y1] in board millimetres`; }
  if (it.type === "section_view" && typeof it.at !== "number") return `${it.name || it.id}: "at" is where the cut is, in board millimetres`;
  return null;
}
export function isAnchor(v: unknown): v is Anchor {
  if (!isObj(v)) return false;
  if (typeof v.corner === "string") return ["top_left", "top_right", "bottom_left", "bottom_right"].includes(v.corner);
  if (typeof v.edge === "string") return ["left", "right", "top", "bottom"].includes(v.edge);
  if (typeof v.ref === "string") return true;
  return Array.isArray(v.at) && v.at.length === 2 && v.at.every((x) => typeof x === "number");
}
export function anchorText(a: Anchor): string {
  if ("corner" in a) return a.corner.replace("_", " ") + " corner";
  if ("edge" in a) return a.edge + " edge";
  if ("ref" in a) return a.pad ? `${a.ref} pad ${a.pad}` : a.ref;
  return `(${a.at[0]}, ${a.at[1]})`;
}

/** An anchor as a person types it: "top_left" (a corner), "left edge", "U1" (a part's centre), "J1.3" or "J1 pad 3", "12.5, 40". */
export function anchorFromText(t: string): Anchor | null {
  const s = t.trim(); if (!s) return null;
  const k = s.toLowerCase().replace(/[\s-]+/g, "_").replace(/_corner$/, "");
  if (["top_left", "top_right", "bottom_left", "bottom_right"].includes(k)) return { corner: k as "top_left" };
  const e = /^(left|right|top|bottom)_edge$/.exec(k); if (e) return { edge: e[1] as "left" };
  const xy = /^\(?\s*(-?[\d.]+)\s*[, ]\s*(-?[\d.]+)\s*\)?$/.exec(s); if (xy) return { at: [+xy[1], +xy[2]] };
  const pad = /^([A-Za-z#_][\w#]*?)\s*(?:\.|:|\s+pad\s+)\s*([\w.+-]+)$/.exec(s); if (pad) return { ref: pad[1], pad: pad[2] };
  if (/^[A-Za-z#_][\w#]*$/.test(s)) return { ref: s };
  return null;
}
export function anchorToText(a: Anchor): string {
  if ("corner" in a) return a.corner;
  if ("edge" in a) return `${a.edge} edge`;
  if ("ref" in a) return a.pad ? `${a.ref}.${a.pad}` : a.ref;
  return `${a.at[0]}, ${a.at[1]}`;
}

// ---------------------------------------------------------------- new documents

export interface TemplateBoard {
  /** the board outline's box, board mm */
  box: [number, number, number, number] | null;
  /** parts on each side */
  top: number; bottom: number;
  /** drill groups and stackup rows: how tall their tables will be */
  drillGroups: number; stackRows: number; bomLines: number;
  /** cavities (embedded components): a cavity table goes on the fabrication sheet when there are any */
  cavities?: number;
  /** BOM lines of each side (a parts list longer than a sheet goes on over more sheets) */
  bomTop?: number; bomBottom?: number;
  /** where a section through the most holes would cut (board y, mm) */
  sectionAt?: number | null;
}
/** A table row's height on the page, mm (fab/drawing.ts draws them so). */
export const TABLE_ROW = 4.6;
export type Template = "fabrication" | "assembly" | "fabrication_assembly" | "blank";
export const TEMPLATES: { id: Template; title: string; note: string }[] = [
  { id: "fabrication", title: "Fabrication drawing", note: "one sheet: drill map view with outline dimensions, drill table, layer stack and fabrication notes" },
  { id: "assembly", title: "Assembly drawing", note: "a sheet per populated side: assembly view and its bill of materials, with assembly notes" },
  { id: "fabrication_assembly", title: "Fabrication and assembly", note: "the fabrication sheet, then the assembly sheets" },
  { id: "blank", title: "Blank", note: "one empty sheet" },
];

/** KiCad's built-in sheet: a 10 mm frame margin and a 110 × 32 mm title block in the lower right corner. */
export const FRAME = { margin: 10, tbW: 110, tbH: 32 };
const SCALES = [20, 10, 8, 5, 4, 3, 2.5, 2, 1.5, 1, 0.75, 0.5, 0.4, 0.25, 0.2, 0.1];
/** The biggest round scale at which a w × h box fits in aw × ah. */
export function fitScale(w: number, h: number, aw: number, ah: number): number {
  const k = Math.min(aw / Math.max(w, 0.1), ah / Math.max(h, 0.1));
  return SCALES.find((s) => s <= k * 0.98) || SCALES[SCALES.length - 1];
}
export const scaleText = (k: number): string => (k >= 1 ? `${+k.toFixed(2)}:1` : `1:${+(1 / k).toFixed(2)}`);

const FAB_NOTES = [
  "Fabricate per IPC-6012, class 2. Workmanship per IPC-A-600.",
  "Material: FR-4, Tg 150 °C or better, ${COPPER_LAYERS} copper layers, finished thickness ${BOARD_THICKNESS} mm ±10%.",
  "Board size ${BOARD_WIDTH} × ${BOARD_HEIGHT} mm. Outline and cut-outs per the Edge.Cuts layer.",
  "Finish: ${FINISH}. Solder mask: ${SOLDER_MASK} both sides. Legend: ${SILKSCREEN}.",
  "Hole sizes are finished sizes. Smallest hole ${MIN_HOLE} mm; ${HOLE_COUNT} holes in all (see drill table).",
  "Dimensions in millimetres. Do not scale the drawing.",
];
const ASM_NOTES = [
  "Assemble per IPC-A-610, class 2. Lead-free solder, RoHS.",
  "Parts crossed out are not fitted (DNP).",
  "Place parts per the placement file; refer to the BOM for part numbers.",
  "Clean the board after assembly. No flux residue on connectors.",
];

/** A new drawing document from a template, laid out for the board. */
export function newDrawing(template: Template, board: TemplateBoard, o: { title?: string; paper?: string } = {}): ItemDoc {
  const doc = newItemDoc(DRAWING_KIND);
  const add = (it: Item) => { doc.items.set(it.id, it); return it; };
  add({ id: DRAWING_ITEM_ID, type: "drawing", title: o.title || "", revision: "", company: "", drawnBy: "", checkedBy: "", date: "", units: "mm" } as Item);
  const bw = board.box ? board.box[2] - board.box[0] : 100, bh = board.box ? board.box[3] - board.box[1] : 80;
  const cx0 = board.box ? (board.box[0] + board.box[2]) / 2 : 0, cy0 = board.box ? (board.box[1] + board.box[3]) / 2 : 0;
  // A3 unless the board is small, then A4; a big board takes A2
  const paper = o.paper && PAPERS[o.paper] ? o.paper : bw > 260 || bh > 170 ? "A2" : bw > 130 || bh > 95 ? "A3" : "A4";
  const [W, H] = PAPERS[paper];
  const M = FRAME.margin + 6, colW = paper === "A4" ? 100 : 128;
  let orderN = 0; const order = () => `a${String(++orderN).padStart(4, "0")}`;
  const sheet = (name: string): SheetItem => add({ id: newId(), type: "sheet", name, order: order(), paper } as Item) as SheetItem;
  const obj = (type: ObjectType, props: JsonObject): Item => add({ ...defaultsFor(type), ...props, id: newId(), type, order: order() } as Item);
  const fab = template === "fabrication" || template === "fabrication_assembly";
  const asm = template === "assembly" || template === "fabrication_assembly";
  if (fab) {
    const s = sheet("Fabrication");
    // the tables in a column on the right; the view on the left above the section
    const secH = 34;
    const areaW = W - 2 * M - colW - 10, areaH = H - 2 * M - secH - 22;
    const k = fitScale(bw + 24, bh + 22, areaW, areaH);
    const vx = M + areaW / 2, vy = M + 14 + areaH / 2;
    const v = obj("board_view", { sheet: s.id, name: "Drill Map", x: vx, y: vy, scale: k, side: "top", preset: "drill_map", label: "DRILL MAP (TOP VIEW)" });
    obj("dimension", { view: v.id, name: "Board Width", a: { corner: "top_left" }, b: { corner: "top_right" }, direction: "horizontal", offset: 8 });
    obj("dimension", { view: v.id, name: "Board Height", a: { corner: "top_right" }, b: { corner: "bottom_right" }, direction: "vertical", offset: 8 });
    const tx = W - M - colW;
    let ty = M;
    obj("drill_table", { sheet: s.id, name: "Drill Table", x: tx, y: ty, w: colW });
    ty += TABLE_ROW * (3 + board.drillGroups) + 6;
    obj("layer_stack", { sheet: s.id, name: "Layer Stack", x: tx, y: ty, w: colW, columns: colW < 110 ? ["layer", "type", "thickness"] : ["layer", "type", "material", "thickness", "epsilon_r"] });
    ty += TABLE_ROW * (3 + (board.stackRows || 9)) + 6;
    if (board.cavities) { obj("cavity_table", { sheet: s.id, name: "Cavity Table", x: tx, y: ty, w: colW }); ty += TABLE_ROW * (2 + board.cavities) + 6; }
    obj("notes", { sheet: s.id, name: "Fabrication Notes", x: tx, y: ty, w: colW, title: "FABRICATION NOTES", lines: FAB_NOTES, size: paper === "A4" ? 2 : 2.3 });
    const at = typeof board.sectionAt === "number" ? board.sectionAt : cy0;
    obj("section_view", { of: v.id, name: "Section A-A", at, axis: "x", x: M, y: H - M - secH + 4, scale: fitScale(bw, 4, areaW - 40, 60), exaggerate: 4, letter: "A" });
  }
  if (asm) {
    // a side with parts to fit (in the BOM, when it is known) gets an assembly sheet
    const top = typeof board.bomTop === "number" ? board.bomTop : board.top, bottom = typeof board.bomBottom === "number" ? board.bomBottom : board.bottom;
    const sides: Side[] = top || !bottom ? (bottom ? ["top", "bottom"] : ["top"]) : ["bottom"];
    for (const side of sides) {
      const s = sheet(side === "top" ? "Assembly Top" : "Assembly Bottom");
      // the notes under the view, the parts list down the right (as far as the title block: the rest is left out, and the total says how many)
      const notesH = 8 + ASM_NOTES.length * 5.2;
      const areaW = W - 2 * M - colW - 8, areaH = H - 2 * M - 16 - notesH;
      const k = fitScale(bw + 10, bh + 10, areaW, areaH);
      const bomRows = Math.max(5, Math.floor((H - FRAME.margin - FRAME.tbH - 6 - M) / (TABLE_ROW * 1.15)) - 3);
      obj("board_view", { sheet: s.id, name: side === "top" ? "Assembly Top" : "Assembly Bottom", x: M + areaW / 2 + 4, y: M + 8 + areaH / 2, scale: k, side, preset: "assembly", label: side === "top" ? "TOP SIDE" : "BOTTOM SIDE (VIEWED FROM BELOW)" });
      obj("bom_table", { sheet: s.id, name: side === "top" ? "Top Parts" : "Bottom Parts", x: W - M - colW, y: M, side, columns: ["qty", "refs", "value", "footprint"], w: colW, maxRows: bomRows });
      obj("notes", { sheet: s.id, name: "Assembly Notes", x: M, y: H - M - notesH, w: Math.min(areaW, 170), title: "ASSEMBLY NOTES", lines: ASM_NOTES });
      // the rest of a long parts list, on sheets of its own, two columns of tables each
      const sideLines = side === "top" ? board.bomTop : board.bomBottom;
      const fullRows = Math.max(5, Math.floor((H - 2 * M) / (TABLE_ROW * 1.15)) - 3);
      const perCol = Math.max(5, fullRows - 2);
      let from = bomRows, page = 1;
      while (typeof sideLines === "number" && from < sideLines) {
        const c = sheet(`${side === "top" ? "Top" : "Bottom"} Parts ${++page}`);
        const tw = (W - 2 * M - 10) / 2;
        for (let col = 0; col < 2 && from < sideLines; col++, from += perCol)
          obj("bom_table", { sheet: c.id, name: `${side === "top" ? "Top" : "Bottom"} Parts (${page}${col ? "b" : "a"})`, x: M + col * (tw + 10), y: M, side, columns: ["qty", "refs", "value", "footprint"], w: tw, startRow: from, maxRows: perCol, title: `${side.toUpperCase()} SIDE PARTS (CONTINUED)` });
      }
    }
  }
  if (!fab && !asm) sheet("Sheet 1");
  void cx0;
  return doc;
}

export function newDrawingText(template: Template, board: TemplateBoard, o: { title?: string; paper?: string } = {}): string {
  return serializeItemDoc(newDrawing(template, board, o));
}
