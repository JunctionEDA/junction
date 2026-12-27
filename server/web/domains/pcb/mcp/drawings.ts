// mcp/drawings.ts — the `drawings` tool: the board's Draftsman drawings (web/domains/pcb/drawing), as the Drawing
// Editor makes them.  A drawing is an item document (.jdrw) beside the board, opened here as the editor opens it (an
// ItemDocSession over the collaboration socket, as the person), so the people with the drawing open see the
// assistant's edits live.  Its pages are drawn from the board by the fabrication writers (fab/drawing.ts).
import { ItemDocSession } from "../../../shared/itemdoc/sync";
import { parseItemDoc, type Item, type ItemChange, type ItemDoc, type Json, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import * as F from "../drawing/format";
import { ToolError } from "../ai/design";
import { newModelDrawing, standardViews } from "../drawing/mech/template";
import type { MechData } from "../drawing/mech/generate";
import { MODEL_DRAWING_DOC_TYPE, MODEL_DRAWING_EXT } from "../drawing/mech/format";
import { MECH_KEYS, MECH_SNAKE, emptyBoardContext, findModel, isMechDrawing, isMechType, isViewType, mechCatalog, mechData, mechNote, modelLine, modelSize, viewGeometry, type ModelSource } from "./drawings-mech";
import { serializeItemDoc } from "../../../shared/itemdoc/itemdoc";

const W = globalThis as any;

export interface DrawingDeps {
  conn: () => { base: string; token: string; agent: string };
  /** The board, open, as the fabrication writers take it. */
  boardContext: () => Promise<any>;
  /** Store a file of the project's exports; its download path. */
  store: (name: string, data: Uint8Array) => Promise<{ path: string; name: string; bytes: number; keptDays?: number }>;
  /** Add a document to the project (POST docs + its first snapshot). */
  create: (path: string, text: string) => Promise<{ docId: string; path: string; docType: string }>;
  site: string;
  /** A part studio or an assembly as a drawing reads it (mechanical/mcp/drawing-model.ts); absent where models are not built. */
  model?: ModelSource;
  /** A drawing held somewhere else than over the socket (the harness's local files). */
  open?: (entry: Entry) => { doc(): Promise<ItemDoc>; commit(changes: ItemChange[]): Promise<void> };
}
export interface Entry { docId: string; path: string; docType: string }
export interface Project { projectId: string; name: string; role: string; docs: Entry[] }

/** The socket that tells the people in the drawing an assistant is editing. */
function agentSocket(agent: () => string): typeof WebSocket {
  return class {
    private ws: any;
    onopen: any = null; onclose: any = null; onmessage: any = null; onerror: any = null;
    constructor(url: string) {
      this.ws = new W.WebSocket(url);
      this.ws.onopen = (e: any) => this.onopen && this.onopen(e);
      this.ws.onclose = (e: any) => this.onclose && this.onclose(e);
      this.ws.onmessage = (e: any) => this.onmessage && this.onmessage(e);
      this.ws.onerror = (e: any) => this.onerror && this.onerror(e);
    }
    get readyState(): number { return this.ws.readyState; }
    send(data: string): void {
      if (typeof data === "string" && data.startsWith("{\"type\":\"hello\"")) { const m = JSON.parse(data); m.client = "mcp"; m.agent = agent(); data = JSON.stringify(m); }
      this.ws.send(data);
    }
    close(): void { this.ws.close(); }
  } as unknown as typeof WebSocket;
}

/** An item document held open over the collaboration socket as the person (a drawing; systems.ts opens systems and harnesses with it). */
export class OpenDrawing {
  readonly session: ItemDocSession;
  lastUsed = Date.now();
  private loaded: Promise<void>; private failed = "";
  constructor(readonly entry: Entry, private conn: () => { base: string; token: string; agent: string }, kind: string = F.DRAWING_KIND) {
    let ok!: () => void; this.loaded = new Promise<void>((r) => { ok = r; });
    const c = conn();
    this.session = new ItemDocSession({
      docId: entry.docId, signedIn: true, expectKind: kind,
      onChange: (ids) => { if (ids === null) ok(); },
      onStatus: (s) => { if (s.state === "error") { this.failed = s.text; ok(); } },
      socketUrl: c.base.replace(/^http/, "ws") + "/ws",
      fetchTicket: async () => this.conn().token,
      WebSocketImpl: agentSocket(() => this.conn().agent || "AI assistant"),
    });
    this.session.start();
  }
  async doc(): Promise<ItemDoc> {
    await Promise.race([this.loaded, new Promise((r) => setTimeout(r, 20000))]);
    if (this.failed) throw new ToolError(`${this.entry.path} could not be opened: ${this.failed}.`);
    if (!this.session.doc) throw new ToolError(`${this.entry.path} could not be opened in time. Try again.`);
    return this.session.doc;
  }
  async commit(changes: ItemChange[]): Promise<void> {
    if (!changes.length) return;
    if (!this.session.status.canEdit) throw new ToolError(`This person cannot edit ${this.entry.path}.`);
    if (!this.session.commit(changes, { undoable: false })) return;
    const until = Date.now() + 15000;
    while (this.session.unsaved && Date.now() < until) await new Promise((r) => setTimeout(r, 15));
    if (this.session.unsaved) throw new ToolError("The edit was made but the server has not confirmed it yet. Read the drawing again before changing more.");
  }
  close(): void { this.session.close(); }
}

const open = new Map<string, OpenDrawing>();
/** Drawings nobody asked about for a while are let go. */
export function sweepDrawings(idleMs: number): void { const now = Date.now(); for (const [id, d] of open) if (now - d.lastUsed > idleMs) { d.close(); open.delete(id); } }
function opened(entry: Entry, deps: DrawingDeps): { doc(): Promise<ItemDoc>; commit(changes: ItemChange[]): Promise<void> } {
  if (deps.open) return deps.open(entry);
  let d = open.get(entry.docId); if (!d) { d = new OpenDrawing(entry, deps.conn); open.set(entry.docId, d); }
  d.lastUsed = Date.now(); return d;
}

const baseName = (p: string): string => p.split("/").pop() || p;
const stemOf = (p: string): string => baseName(p).replace(/\.(jdrw|jmdw)$/i, "");
const drawingsOf = (p: Project): Entry[] => p.docs.filter((d) => d.docType === F.DRAWING_DOC_TYPE || d.docType === MODEL_DRAWING_DOC_TYPE || /\.(jdrw|jmdw)$/i.test(d.path));
function findDrawing(p: Project, name: unknown): Entry {
  const docs = drawingsOf(p); const listed = docs.map((d) => d.path).join(", ") || "(none; action \"create\" makes one)";
  if (typeof name !== "string" || !name.trim()) { if (docs.length === 1) return docs[0]; throw new ToolError(docs.length ? `Say which drawing (drawing): ${listed}.` : `This board has no drawing yet. drawings action "create" makes one from a template (${F.TEMPLATES.map((t) => t.id).join(", ")}).`); }
  const q = name.trim().toLowerCase();
  const hit = docs.find((d) => d.path.toLowerCase() === q || d.docId === q || baseName(d.path).toLowerCase() === q) || docs.filter((d) => stemOf(d.path).toLowerCase() === q.replace(/\.(jdrw|jmdw)$/, ""))[0];
  if (!hit) throw new ToolError(`There is no drawing "${name}". The drawings are: ${listed}.`);
  return hit;
}
const b64 = (u: Uint8Array): string => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
const r3 = (v: number): number => Math.round(v * 1000) / 1000;
const roundBox = (b: number[] | null | undefined) => (b ? b.map((v) => Math.round(v * 10) / 10) : undefined);

/** The drawing as an assistant reads it: its sheets and objects, each with what it shows and where it sits. */
function describe(entry: Entry, d: ItemDoc, r: any, mech: MechData | null = null): unknown {
  const of = modelLine(d, mech);
  const ro = new Map<string, any>((r ? r.objects : []).map((o: any) => [o.id, o]));
  const set = F.settingsOf(d);
  const objOut = (it: Item) => {
    const o = ro.get(it.id); const props: JsonObject = {};
    for (const [k, v] of Object.entries(it)) if (!["id", "type", "order", "name"].includes(k)) props[k] = v as Json;
    return { id: it.id, type: it.type, name: it.name, ...props, page_box_mm: o ? roundBox(o.box) : undefined, ...(isMechType(it.type) ? { from_model: o && o.facts ? o.facts : undefined } : { from_board: o && o.facts ? o.facts : undefined }), problem: o && o.problem ? o.problem : undefined };
  };
  return {
    drawing: entry.path,
    of,
    title_block: { title: set.title || "", revision: set.revision || "", company: set.company || "", drawn_by: set.drawnBy || "", checked_by: set.checkedBy || "", date: set.date || "(today)" },
    sheets: F.sheetsOf(d).map((s) => { const [w, h] = F.pageSize(s); return { id: s.id, name: s.name, paper: s.paper, portrait: !!s.portrait, size_mm: [w, h], objects: F.objectsOn(d, s.id).map(objOut) }; }),
    board: r && !(of && !r.facts.box) ? { width_mm: r3(r.facts.width), height_mm: r3(r.facts.height), thickness_mm: r.facts.thickness, copper_layers: r.facts.copperLayers, holes: r.facts.holes, parts: r.facts.parts } : undefined,
    problems: r && r.problems.length ? r.problems : undefined,
    mechanical_note: of || isMechDrawing(d) ? mechNote : undefined,
    note: "Page coordinates are millimetres from the sheet's top left, y down. Board views, detail and section views: x, y is the view's centre (a section view's top left); tables, notes and text: x, y is the top left. Areas and cuts (detail area, section at) are in board millimetres. Dimension ends are anchors: {corner: top_left|top_right|bottom_left|bottom_right}, {edge: left|right|top|bottom}, {ref: \"U1\", pad?: \"3\"} or {at: [x, y]}.",
  };
}

/** Prop keys that a caller may set on each object type (the rest are refused, so a typo is not stored silently). */
const KEYS: Record<string, string[]> = {
  common: ["name", "sheet", "x", "y", "w"],
  board_view: ["side", "preset", "layers", "scale", "rotation", "label", "showScale", "values", "mono"],
  detail_view: ["of", "letter", "area", "side", "preset", "layers", "scale", "label", "showScale", "values", "mono"],
  section_view: ["of", "letter", "axis", "at", "scale", "exaggerate", "label"],
  drill_table: ["title", "units", "symbols"],
  layer_stack: ["title", "columns", "graphic"],
  cavity_table: ["title", "columns"],
  bom_table: ["title", "side", "columns", "maxRows", "startRow"],
  notes: ["title", "lines", "numbered", "size"],
  text: ["text", "size", "bold"],
  dimension: ["view", "a", "b", "direction", "offset", "precision", "units", "prefix", "suffix"],
};
const SNAKE: Record<string, string> = { show_scale: "showScale", max_rows: "maxRows", start_row: "startRow", drawn_by: "drawnBy", checked_by: "checkedBy", ...MECH_SNAKE };
function propsFor(type: string, raw: unknown, partial: boolean): JsonObject {
  if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) throw new ToolError("props is an object of the object's properties.");
  const allowed = new Set([...KEYS.common, ...(KEYS[type] || MECH_KEYS[type] || [])]); const out: JsonObject = {};
  for (const [k0, v] of Object.entries((raw || {}) as Record<string, unknown>)) {
    const k = SNAKE[k0] || k0;
    if (!allowed.has(k)) throw new ToolError(`A ${type} has no property "${k0}". It takes: ${[...allowed].join(", ")}.`);
    let val = v as Json;
    if ((k === "a" || k === "b") && typeof v === "string" && !isMechType(type)) { const a = F.anchorFromText(v); if (!a) throw new ToolError(`"${k0}": "${v}" is not an anchor (top_left, left edge, U1, J1.3, or "x, y").`); val = a as unknown as Json; }
    if (k === "preset" && !isMechType(type) && !F.VIEW_PRESETS.some((p) => p.id === v)) throw new ToolError(`preset is one of ${F.VIEW_PRESETS.map((p) => p.id).join(", ")}.`);
    if (k === "side" && !isMechType(type) && type !== "bom_table" && v !== "top" && v !== "bottom") throw new ToolError("side is top or bottom.");
    out[k] = val;
  }
  if (!partial) for (const [k, v] of Object.entries(out)) if (v === null) delete out[k];
  return out;
}
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The drawings tool (see tools.json for what it takes). */
export async function drawingsTool(req: { args: any; canWrite: boolean; project: Project | null }, deps: DrawingDeps, o: { local?: boolean } = {}): Promise<{ result: unknown; svg?: string; svgs?: string[]; pdf?: string }> {
  const p = req.project; if (!p) throw new ToolError("This tool needs a project.");
  const a = req.args || {}; const action = String(a.action || "list");
  const write = (): void => {
    if (!req.canWrite) throw new ToolError("This connection was allowed to read only. Reconnect it and tick \"Let it make changes\" to edit.");
    if (p.role !== "editor") throw new ToolError(`You have view-only access to ${p.name}.`);
  };
  const FAB = W.KiCadFab;

  if (action === "list") {
    return { result: { drawings: drawingsOf(p).map((d) => ({ drawing: d.path, name: stemOf(d.path) })), templates: F.TEMPLATES.map((t) => ({ id: t.id, title: t.title, note: t.note })), object_types: F.OBJECT_TYPES.map((o) => ({ type: o.type, note: o.note, defaults: F.defaultsFor(o.type) })), view_presets: F.VIEW_PRESETS.map((v) => ({ id: v.id, note: v.note })), papers: F.PAPER_NAMES, note_variables: F.NOTE_VARIABLES.map(([k, d]) => ({ variable: "${" + k + "}", is: d })),
      models: p.docs.filter((d) => d.docType === "part_studio" || d.docType === "assembly").map((d) => d.path), ...(mechCatalog() as object),
      mechanical: "A drawing of a part studio or an assembly: create with model (and template standard or blank); standard_views adds front, top, right and isometric with overall dimensions (and an assembly's bill of materials with balloons) in one step. " + mechNote } };
  }

  // the pages of a drawing: the board's, and what a drawing of a part studio or an assembly reads from its model
  const mechOf = (id: string, doc: ItemDoc): Promise<MechData | null> => mechData(id, doc, p.docs, deps.model);
  const contextFor = async (doc: ItemDoc | null): Promise<any> => {
    try { return await deps.boardContext(); }
    catch (e) { if (doc && isMechDrawing(doc)) return emptyBoardContext(p.name); throw e; }
  };

  if (action === "create" && (a.model !== undefined || a.template === "standard")) {
    write();
    const { entry: modelEntry, ref } = findModel(p.docs, a.model);
    if (!deps.model) throw new ToolError("Part studios and assemblies are not built here, so a drawing of one cannot be laid out.");
    if (a.paper !== undefined && !F.PAPER_NAMES.includes(String(a.paper))) throw new ToolError(`paper is one of ${F.PAPER_NAMES.join(", ")}.`);
    if (a.template !== undefined && a.template !== "standard" && a.template !== "blank") throw new ToolError("A drawing of a part studio or an assembly starts from template standard (front, top, right and isometric views with overall dimensions) or blank.");
    // a drawing of a model is a document type of its own (.jmdw): it opens in its own tab, in the drawing editor
    let stem = typeof a.name === "string" ? a.name.trim().replace(/\.(jdrw|jmdw)$/i, "") : "";
    if (/[\\/:*?"<>|]/.test(stem)) throw new ToolError("The name cannot contain / \\ : * ? \" < > |.");
    const taken = new Set(p.docs.map((d) => d.path.toLowerCase()));
    const base = (modelEntry.path.split("/").pop() || "Model").replace(/\.[^.]+$/, "") + " Drawing";
    if (!stem) { stem = base; for (let n = 2; taken.has(`drawings/${stem}${MODEL_DRAWING_EXT}`.toLowerCase()); n++) stem = `${base} ${n}`; }
    const path = `drawings/${stem}${MODEL_DRAWING_EXT}`;
    if (taken.has(path.toLowerCase())) throw new ToolError(`There is already a drawing ${path}. Use it, or choose another name.`);
    const model = await deps.model(modelEntry);
    const made = newModelDrawing(ref, modelSize(model), { title: typeof a.title === "string" ? a.title : "", paper: a.paper ? String(a.paper) : undefined, blank: a.template === "blank", projection: a.projection === "first" ? "first" : "third", hidden: a.hidden === true });
    const text = serializeItemDoc(made);
    const entry = await deps.create(path, text);
    if (!p.docs.some((d) => d.docId === entry.docId)) p.docs.push(entry);
    const mech = await mechOf(entry.docId, made);
    const out: any = describe(entry, made, FAB.drawing(emptyBoardContext(p.name), made, { mech }), mech);
    out.created = entry.path; out.next = "render shows the sheet; view_geometry lists what a view's dimensions can attach to; add / update / remove change objects; export writes PDF, SVG or DXF.";
    return { result: out };
  }

  if (action === "create") {
    write();
    const template = (String(a.template || "fabrication_assembly")) as F.Template;
    if (!F.TEMPLATES.some((t) => t.id === template)) throw new ToolError(`template is one of ${F.TEMPLATES.map((t) => t.id).join(", ")}.`);
    if (a.paper !== undefined && !F.PAPER_NAMES.includes(String(a.paper))) throw new ToolError(`paper is one of ${F.PAPER_NAMES.join(", ")}.`);
    let stem = typeof a.name === "string" ? a.name.trim().replace(/\.jdrw$/i, "") : "";
    if (/[\\/:*?"<>|]/.test(stem)) throw new ToolError("The name cannot contain / \\ : * ? \" < > |.");
    const taken = new Set(p.docs.map((d) => d.path.toLowerCase()));
    const title = F.TEMPLATES.find((t) => t.id === template)!.title;
    if (!stem) { stem = title; for (let n = 2; taken.has(`drawings/${stem}.jdrw`.toLowerCase()); n++) stem = `${title} ${n}`; }
    const path = `drawings/${stem}.jdrw`;
    if (taken.has(path.toLowerCase())) throw new ToolError(`There is already a drawing ${path}. Use it, or choose another name.`);
    const ctx = await deps.boardContext();
    const tb = (ctx.doc && ctx.doc.titleBlock) || {};
    const text = F.newDrawingText(template, FAB.drawingBoard(ctx), { title: typeof a.title === "string" ? a.title : (tb.title || ctx.projectName || ""), paper: a.paper ? String(a.paper) : undefined });
    const entry = await deps.create(path, text);
    if (!p.docs.some((d) => d.docId === entry.docId)) p.docs.push(entry);
    const r = FAB.drawing(ctx, text);
    const out: any = describe(entry, parseItemDoc(text, F.DRAWING_KIND), r);
    out.created = entry.path; out.next = "render shows a sheet; add/update/remove change objects; export writes the PDF.";
    return { result: out };
  }

  const entry = findDrawing(p, a.drawing);
  const od = opened(entry, deps); const d = await od.doc();
  const ctx = await contextFor(d);
  const mech = await mechOf(entry.docId, d);

  if (action === "get") return { result: describe(entry, d, FAB.drawing(ctx, d, { mech }), mech) };

  if (action === "view_geometry") {
    const id = String(a.id || a.view || "");
    const views = [...d.items.values()].filter((x) => isViewType(x.type));
    const v = views.find((x) => x.id === id || F.strOf(x.name).toLowerCase() === id.toLowerCase()) || (views.length === 1 && !id ? views[0] : undefined);
    if (!v || !mech) throw new ToolError(`Say which view (id): ${views.map((x) => F.strOf(x.name, x.id)).join(", ") || "this drawing has no view of a part studio or an assembly"}.`);
    return { result: viewGeometry(d, mech, v, { limit: typeof a.limit === "number" ? a.limit : undefined, hidden: a.hidden === true }) };
  }

  if (action === "render") {
    const sheets = F.sheetsOf(d); let which = sheets;
    if (a.sheet !== undefined) { const q = String(a.sheet).toLowerCase(); const s = sheets.find((x) => x.id === a.sheet || x.name.toLowerCase() === q) || sheets[Number(a.sheet) - 1]; if (!s) throw new ToolError(`There is no sheet "${a.sheet}". The sheets: ${sheets.map((x) => x.name).join(", ")}.`); which = [s]; }
    const svgs: string[] = []; const shown: unknown[] = [];
    for (const s of which.slice(0, 6)) { const r = FAB.drawing(ctx, d, { sheet: s.id, mech }); const i = r.sheets.findIndex((x: any) => x.id === s.id); svgs.push(FAB.writeSvg(r.pages[i])); shown.push({ sheet: s.name, size_mm: F.pageSize(s), problems: r.problems.length ? r.problems : undefined }); }
    const result = { drawing: entry.path, shown, note: "Each picture is a whole sheet; page coordinates are millimetres from its top left." };
    return svgs.length === 1 ? { result, svg: svgs[0] } : { result, svgs };
  }

  if (action === "export" && (a.format === "svg" || a.format === "dxf")) {
    // one file per sheet: SVG as it is drawn, DXF with every line, circle and stroke of the lettering
    const r = FAB.drawing(ctx, d, { mech }); const files: unknown[] = []; const enc = new TextEncoder();
    for (let i = 0; i < r.pages.length && i < 12; i++) {
      const text: string = a.format === "svg" ? FAB.writeSvg(r.pages[i]) : FAB.writeDxf([{ name: "0", color: "#000000", page: r.pages[i] }], { polygonMode: false });
      const name = `${stemOf(entry.path)}${r.pages.length > 1 ? "-" + (i + 1) : ""}.${a.format}`;
      if (o.local) { files.push({ file: name, sheet: r.sheets[i].name, text }); continue; }
      const stored = await deps.store(name, enc.encode(text));
      files.push({ file: stored.name, sheet: r.sheets[i].name, download: `${deps.site}${stored.path}`, size_kb: Math.round(stored.bytes / 102.4) / 10 });
    }
    return { result: { drawing: entry.path, format: a.format, files, problems: r.problems.length ? r.problems : undefined, note: "Give the person the download links: they open for members of the project signed in to the site." } };
  }

  if (action === "export") {
    const pdf: Uint8Array = FAB.drawingPdf(ctx, d, { mech });
    if (o.local) { const r = FAB.drawing(ctx, d, { mech }); return { result: { drawing: entry.path, pages: r.pages.length, bytes: pdf.length, problems: r.problems.length ? r.problems : undefined }, pdf: b64(pdf) }; }
    const stored = await deps.store(`${stemOf(entry.path)}.pdf`, pdf);
    const r = FAB.drawing(ctx, d, { mech });
    return { result: { drawing: entry.path, download: `${deps.site}${stored.path}`, file: stored.name, pages: r.pages.length, size_kb: Math.round(stored.bytes / 102.4) / 10, kept_days: stored.keptDays, problems: r.problems.length ? r.problems : undefined, note: "Give the person the download link: it opens for members of the project signed in to the site." } };
  }

  // edits
  write();
  const changes: ItemChange[] = [];
  const touched: string[] = [];
  if (action === "add") {
    const list: unknown[] = Array.isArray(a.objects) ? a.objects : [{ type: a.type, props: a.props }];
    if (!list.length) throw new ToolError("Give objects: [{type, props}], or type and props.");
    for (const o of list) {
      if (!isObj(o) || typeof o.type !== "string" || !F.isObjectType(o.type)) throw new ToolError(`Each object has a type: ${F.ALL_OBJECT_TYPES.map((x) => x.type).join(", ")}.`);
      const props = propsFor(o.type, o.props, false);
      if (typeof props.model === "string") props.model = findModel(p.docs, props.model).ref;
      if (props.sheet !== undefined) { const s = F.sheetsOf(d).find((x) => x.id === props.sheet || x.name.toLowerCase() === String(props.sheet).toLowerCase()); if (!s) throw new ToolError(`There is no sheet "${props.sheet}".`); props.sheet = s.id; }
      else if (o.type !== "dimension" && o.type !== "detail_view" && o.type !== "section_view" && !(isMechType(o.type) && (typeof props.view === "string" || typeof props.of === "string"))) { const s = F.sheetsOf(d)[0]; if (s) props.sheet = s.id; }
      for (const k of ["of", "view"]) if (typeof props[k] === "string") { const v = [...d.items.values(), ...changes.filter((c) => c.kind === "ADDED").map((c) => (c as any).item as Item)].find((x) => x.id === props[k] || F.strOf(x.name).toLowerCase() === String(props[k]).toLowerCase()); if (v) props[k] = v.id; }
      const it = F.newObject(d, o.type, props);
      const problem = F.objectProblem({ ...d, items: new Map([...d.items, ...changes.filter((c) => c.kind === "ADDED").map((c) => [c.id, (c as any).item] as [string, Item]), [it.id, it]]) } as ItemDoc, it);
      if (problem) throw new ToolError(`Nothing was added: ${problem}.`);
      changes.push({ id: it.id, kind: "ADDED", typeName: it.type, item: it }); touched.push(it.id);
    }
  } else if (action === "update") {
    const list: unknown[] = Array.isArray(a.objects) ? a.objects : [{ id: a.id, props: a.props }];
    for (const o of list) {
      if (!isObj(o)) throw new ToolError("Each update is {id, props}.");
      const id = String(o.id || "");
      if (id === "title_block" || id === F.DRAWING_ITEM_ID) {
        const set = F.settingsOf(d); const next: JsonObject = {};
        for (const [k0, v] of Object.entries(isObj(o.props) ? o.props : {})) { const k = SNAKE[k0] || k0; if (!["title", "revision", "company", "drawnBy", "checkedBy", "date", "projection", "units"].includes(k)) throw new ToolError(`The title block takes title, revision, company, drawn_by, checked_by, date, projection (third or first), units (mm or inch); not "${k0}".`); if (k === "projection" && v !== "third" && v !== "first") throw new ToolError("projection is third or first."); next[k] = String(v); }
        if (!d.items.has(F.DRAWING_ITEM_ID)) changes.push({ id: F.DRAWING_ITEM_ID, kind: "ADDED", typeName: "drawing", item: { ...set, ...next } as Item });
        else changes.push({ id: F.DRAWING_ITEM_ID, kind: "MODIFIED", typeName: "drawing", props: Object.entries(next).map(([k, v]) => ({ path: [k], value: v })) });
        touched.push(F.DRAWING_ITEM_ID); continue;
      }
      const it = d.items.get(id) || [...d.items.values()].find((x) => F.strOf(x.name).toLowerCase() === id.toLowerCase());
      if (!it) throw new ToolError(`There is no object "${id}" in ${entry.path}. get lists them.`);
      if (it.type === "sheet") {
        const next: JsonObject = {};
        for (const [k, v] of Object.entries(isObj(o.props) ? o.props : {})) { if (!["name", "paper", "portrait"].includes(k)) throw new ToolError(`A sheet takes name, paper, portrait; not "${k}".`); if (k === "paper" && !F.PAPER_NAMES.includes(String(v))) throw new ToolError(`paper is one of ${F.PAPER_NAMES.join(", ")}.`); next[k] = v as Json; }
        changes.push({ id: it.id, kind: "MODIFIED", typeName: "sheet", props: Object.entries(next).map(([k, v]) => ({ path: [k], value: v })) }); touched.push(it.id); continue;
      }
      const props = propsFor(it.type, o.props, true);
      if (props.sheet !== undefined) { const s = F.sheetsOf(d).find((x) => x.id === props.sheet || x.name.toLowerCase() === String(props.sheet).toLowerCase()); if (!s) throw new ToolError(`There is no sheet "${props.sheet}".`); props.sheet = s.id; }
      const after = { ...it, ...props } as Item; for (const [k, v] of Object.entries(props)) if (v === null) delete after[k];
      const problem = F.objectProblem(d, after); if (problem) throw new ToolError(`Nothing was changed: ${problem}.`);
      changes.push({ id: it.id, kind: "MODIFIED", typeName: it.type, props: Object.entries(props).map(([k, v]) => (v === null ? { path: [k], del: true } : { path: [k], value: v })) }); touched.push(it.id);
    }
  } else if (action === "remove") {
    const ids: string[] = Array.isArray(a.ids) ? a.ids.map(String) : a.id !== undefined ? [String(a.id)] : [];
    if (!ids.length) throw new ToolError("Give id (or ids) of what to remove.");
    const gone = new Set<string>();
    for (const id of ids) {
      const it = d.items.get(id) || [...d.items.values()].find((x) => F.strOf(x.name).toLowerCase() === id.toLowerCase());
      if (!it || it.type === "drawing") throw new ToolError(`There is no object "${id}" in ${entry.path}.`);
      if (it.type === "sheet") {
        if (F.sheetsOf(d).filter((s) => !gone.has(s.id)).length < 2) throw new ToolError("A drawing keeps at least one sheet.");
        for (const x of d.items.values()) if (x.id !== it.id && F.sheetOf(d, x) === it.id) gone.add(x.id);
      }
      gone.add(it.id);
      // what hangs on it goes with it, and what hangs on that
      for (let more = true; more;) { more = false; for (const x of d.items.values()) if (!gone.has(x.id) && ((typeof x.view === "string" && gone.has(x.view)) || (typeof x.of === "string" && gone.has(x.of)))) { gone.add(x.id); more = true; } }
    }
    for (const id of gone) { const it = d.items.get(id)!; changes.push({ id, kind: "REMOVED", typeName: it.type }); touched.push(id); }
  } else if (action === "standard_views") {
    // front, top and right in line with an isometric view and the overall sizes, in one step
    if (!deps.model) throw new ToolError("Part studios and assemblies are not built here.");
    const set = F.settingsOf(d) as Item;
    const { entry: modelEntry, ref } = a.model !== undefined || !set.model ? findModel(p.docs, a.model) : findModel(p.docs, (set.model as any).docId);
    const sheets = F.sheetsOf(d);
    const s = a.sheet !== undefined ? sheets.find((x) => x.id === a.sheet || x.name.toLowerCase() === String(a.sheet).toLowerCase()) || sheets[Number(a.sheet) - 1] : sheets[0];
    if (!s) throw new ToolError(`There is no sheet "${a.sheet}". The sheets: ${sheets.map((x) => x.name).join(", ")}.`);
    const model = await deps.model(modelEntry);
    if (!set.model) { if (d.items.has(F.DRAWING_ITEM_ID)) changes.push({ id: F.DRAWING_ITEM_ID, kind: "MODIFIED", typeName: "drawing", props: [{ path: ["model"], value: ref as unknown as Json }] }); else changes.push({ id: F.DRAWING_ITEM_ID, kind: "ADDED", typeName: "drawing", item: { ...set, model: ref } as Item }); }
    for (const it of standardViews(d, s, ref, modelSize(model), { projection: a.projection === "first" ? "first" : a.projection === "third" ? "third" : undefined, hidden: a.hidden === true, dimensions: a.dimensions !== false, iso: a.iso !== false, bom: a.bom !== false, scale: typeof a.scale === "number" ? a.scale : undefined })) {
      if (!F.strOf(it.name)) it.name = F.nextName(d, it.type as F.ObjectType);
      changes.push({ id: it.id, kind: "ADDED", typeName: it.type, item: it }); touched.push(it.id);
    }
  } else if (action === "add_sheet") {
    const sheets = F.sheetsOf(d); const last = sheets[sheets.length - 1];
    const paper = a.paper !== undefined ? String(a.paper) : last ? last.paper : "A3";
    if (!F.PAPER_NAMES.includes(paper)) throw new ToolError(`paper is one of ${F.PAPER_NAMES.join(", ")}.`);
    const s: Item = { id: `sheet-${Math.random().toString(36).slice(2, 8)}`, type: "sheet", name: typeof a.name === "string" && a.name.trim() ? a.name.trim() : `Sheet ${sheets.length + 1}`, order: F.lastOrder(d), paper, ...(a.portrait === true ? { portrait: true } : {}) };
    changes.push({ id: s.id, kind: "ADDED", typeName: "sheet", item: s }); touched.push(s.id);
  } else throw new ToolError(`action is one of list, create, get, view_geometry, render, export, add, update, remove, add_sheet, standard_views; not "${action}".`);

  if (a.dry_run === true) {
    const plan: ItemDoc = { ...d, items: new Map(d.items) } as ItemDoc;
    for (const c of changes) { if (c.kind === "REMOVED") plan.items.delete(c.id); else if (c.kind === "ADDED") plan.items.set(c.id, c.item); else { const it = { ...plan.items.get(c.id)! }; for (const pc of c.props) { if ("del" in pc && pc.del) delete it[pc.path[0]]; else it[pc.path[0]] = (pc as any).value; } plan.items.set(c.id, it); } }
    const pm = await mechOf(entry.docId, plan);
    const r = FAB.drawing(ctx, plan, { mech: pm });
    return { result: { dry_run: true, would_change: touched, ...(describe(entry, plan, r, pm) as object) } };
  }
  await od.commit(changes);
  const now = await od.doc();
  const nm = await mechOf(entry.docId, now);
  const r = FAB.drawing(ctx, now, { mech: nm });
  return { result: { changed: touched, ...(describe(entry, now, r, nm) as object) } };
}

/** export_fab outputs "drawings": each drawing of the board as a PDF; a board with none gets the fabrication + assembly template's. */
export async function drawingPdfs(p: Project, ctx: any, deps: DrawingDeps): Promise<{ name: string; data: Uint8Array; note: string }[]> {
  const FAB = W.KiCadFab; const docs = drawingsOf(p);
  if (!docs.length) {
    const tb = (ctx.doc && ctx.doc.titleBlock) || {};
    const d = F.newDrawing("fabrication_assembly", FAB.drawingBoard(ctx), { title: tb.title || p.name });
    return [{ name: "drawing.pdf", data: FAB.drawingPdf(ctx, d), note: "Fabrication and assembly drawing (the template's: the board has no drawing document yet; drawings action \"create\" makes one to edit)" }];
  }
  const out: { name: string; data: Uint8Array; note: string }[] = [];
  for (const e of docs.slice(0, 12)) { const dd = await opened(e, deps).doc(); out.push({ name: `${stemOf(e.path).replace(/\s+/g, "_")}.pdf`, data: FAB.drawingPdf(ctx, dd, { mech: await mechData(e.docId, dd, p.docs, deps.model) }), note: `Drawing ${e.path}` }); }
  return out;
}
