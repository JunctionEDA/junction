// editor/editor.ts — the drawing editor of a part studio or an assembly: a document editor the app shell opens in
// its own tab (web/platform/documents/host.ts), built like KiCad's other frames here (the board's Drawing Editor
// ../../frame.ts, the System Editor): a menu bar and a toolbar, the tree of sheets and objects on the left, the
// sheet in the middle with its tabs, the properties of the selection on the right, a status bar.
//
// The drawing is opened over the collaboration socket like every document (an ItemDocSession: two people see
// each other's edits, undo is per person).  Its model is built on this page (./model.ts): the part studio or the
// assembly is joined live, so the views are projected again whenever the model changes, and a dimension whose
// edge is gone says so.  The pages are drawn by the writers every drawing uses (fab/drawing.ts in fab.js, loaded
// on first use), so what is on screen is what the PDF, SVG and DXF hold.
//
// A view that is being projected shows a spinner where it stands; what was drawn before stays until the new
// projection arrives.  Everything a person does with the pointer is ../ops.ts (a node test runs the same code).
import { h, confirmBox, promptFields, promptText } from "../../../dialogs/dom";
import { closeMenus, ensureStyle, showMenu, type MenuEntry } from "../../../symedit/ui";
import { bitmapButton } from "../../../../../shared/components/kicon-dom";
import { createSelect } from "../../../../../shared/components/kselect";
import { ItemDocSession, type SessionPeer, type SessionStatus } from "../../../../../shared/itemdoc/sync";
import { storedJournal } from "../../../../../shared/itemdoc/journal";
import { newId, type Item, type ItemChange, type ItemDoc, type Json, type JsonObject } from "../../../../../shared/itemdoc/itemdoc";
import type { DocumentHostContext } from "../../../../../platform/documents/host";
import * as F from "../../format";
import * as MF from "../format";
import { MechCache, generateMech, modelRefs, modelSizeOf, type DrawingModel, type MechData } from "../generate";
import { measure, type P2 } from "../geometry";
import * as O from "../ops";
import { toPage, toView, viewTf } from "../render";
import { standardViews } from "../template";
import { BUILDING, PageModels } from "./model";

type Box = [number, number, number, number];
type Pt = [number, number];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fab = any;
interface RObject { id: string; type: string; name: string; sheet: string; box: Box | null; facts?: Record<string, Json>; problem?: string; range?: [number, number] }
interface RDrawing { pages: { w: number; h: number; items: unknown[] }[]; sheets: { id: string; name: string; w: number; h: number }[]; objects: RObject[]; problems: string[] }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const W = window as unknown as { KiCadFab?: Fab; KiCadCanvas?: any };

let fabLoading: Promise<Fab> | null = null;
/** fab.js: the page writers (the drawing's pages, PDF, SVG, DXF). */
function loadFab(): Promise<Fab> {
  if (W.KiCadFab && W.KiCadFab.drawing) return Promise.resolve(W.KiCadFab);
  if (fabLoading) return fabLoading;
  fabLoading = new Promise((resolve, reject) => {
    const own = document.querySelector<HTMLScriptElement>('script[src*="/static/dist/assembly.js"]');
    const q = own ? (own.getAttribute("src") || "").split("?")[1] : "";
    const s = document.createElement("script"); s.src = "/static/dist/fab.js" + (q ? "?" + q : "");
    s.onload = () => (W.KiCadFab && W.KiCadFab.drawing ? resolve(W.KiCadFab) : reject(new Error("fab.js did not register")));
    s.onerror = () => { fabLoading = null; reject(new Error("could not load fab.js")); };
    document.head.append(s);
  });
  return fabLoading;
}
function saveFile(name: string, data: Uint8Array | string, type: string): void {
  const blob = new Blob([data as BlobPart], { type }); const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
const stem = (p: string): string => p.replace(/^.*\//, "").replace(/\.[^.]+$/, "");
const PENDING = "\u0000pending";

const CSS = `
.mdw-root{position:absolute !important;inset:0;z-index:auto}
.mdw-root .se-tree{width:240px}
.mdw-root .se-side{width:300px}
.mdw-root .se-canvas{background:var(--bench);cursor:default}
.mdw-root .se-canvas.placing{cursor:crosshair}
.mdw-root .se-canvas canvas{position:absolute;inset:0;width:100%;height:100%;display:block}
.mdw-root .se-row .warn{color:var(--warn);margin-left:auto;padding-left:6px}
.mdw-root .se-row .busy{margin-left:auto;padding-left:6px;color:var(--ink-3);display:inline-flex}
.mdw-root .se-row .busy .spinner{width:9px;height:9px;border-width:1.5px}
.mdw-root .se-row.sheet .nm{font-weight:600}
.mdw-root .se-row.obj{padding-left:20px}
.mdw-root .se-row .ds{color:var(--ink-3);margin-left:8px}
.mdw-root .se-row.cur .ds{color:inherit}
.mdw-root .mdw-prob{padding:6px 8px;color:var(--warn);border-bottom:1px solid var(--line);white-space:normal}
.mdw-root .mdw-status .sp{flex:1;overflow:hidden;text-overflow:ellipsis}
.mdw-root .mdw-busy{position:absolute;display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 8px;transform:translate(-50%,-50%);background:var(--panel);color:var(--ink-2);border:1px solid var(--line);border-radius:3px;box-shadow:var(--shadow);font-size:11px;white-space:nowrap;pointer-events:none}
.mdw-root .mdw-busy .spinner{width:10px;height:10px;border-width:1.5px}
.mdw-root .mdw-card{max-width:520px;padding:16px 20px;background:var(--panel);border:1px solid var(--line);border-radius:6px;box-shadow:var(--shadow);pointer-events:auto;text-align:left;color:var(--ink)}
.mdw-root .mdw-card h3{margin:0 0 4px;font-size:14px;font-weight:600}
.mdw-root .mdw-card p{margin:0;color:var(--ink-2)}
.mdw-root .se-prow .v button.txt{height:18px;margin:0 2px;padding:0 8px;background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:3px;font:inherit;cursor:pointer}
.mdw-root .se-tab.add{color:var(--ink-3);padding:3px 8px}
.mdw-root .se-tab.add:hover{color:var(--ink)}
.mdw-root .se-menubar .sp{flex:1}
.mdw-root .mdw-peers{display:flex;align-items:center;gap:4px}
.mdw-root .mdw-peer{display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 7px;background:transparent;color:var(--ink-2);border:1px solid var(--line);border-radius:10px;font:inherit;font-size:11px;cursor:pointer}
.mdw-root .mdw-peer:hover{color:var(--ink);background:var(--sel-soft)}
.mdw-root .mdw-peer .dot{width:8px;height:8px;border-radius:50%;flex:none}
`;
let styled = false;
function ensureCss(): void { ensureStyle(); if (styled) return; styled = true; document.head.append(h("style", { id: "model-drawing-css" }, CSS)); }

type ToolId = "view" | "projected" | "section" | "detail" | "aux" | "dim" | "note" | "center" | "callout" | "gdt" | "datum" | "bom" | "holes" | "revisions" | "cutlist" | "bends";
interface Tool { id: ToolId; orientation?: string; parent?: string; a?: O.Picked; b?: O.Picked; p?: P2; view?: string }
const TOOL_TITLE: Record<ToolId, string> = { view: "Model View", projected: "Projected View", section: "Section View", detail: "Detail View", aux: "Auxiliary View", dim: "Dimension", note: "Note", center: "Centre Mark", callout: "Hole Callout", gdt: "Feature Control Frame", datum: "Datum", bom: "Bill of Materials", holes: "Hole Table", revisions: "Revision Table", cutlist: "Cut List", bends: "Bend Table" };
const TOOL_ICON: Record<ToolId, string> = { view: "axis3d_front", projected: "axis3d_right", section: "slice_line", detail: "zoom_area", aux: "axis3d", dim: "add_aligned_dimension", note: "add_leader", center: "add_center_dimension", callout: "add_radial_dimension", gdt: "add_textbox", datum: "add_class_flag", bom: "post_bom", holes: "pad_table", revisions: "post_rpt", cutlist: "cut", bends: "add_arc" };
const ORIENT_TITLE: Record<string, string> = { front: "Front", back: "Back", top: "Top", bottom: "Bottom", left: "Left", right: "Right", iso: "Isometric", dimetric: "Dimetric", trimetric: "Trimetric" };
const SCALE_OPTS: [string, string][] = [20, 10, 5, 4, 2, 1, 0.5, 0.4, 0.25, 0.2, 0.1, 0.05].map((k) => [String(k), F.scaleText(k)]);
const TITLES = new Map<string, string>(F.ALL_OBJECT_TYPES.map((o) => [o.type, o.title]));

type FieldKind = "text" | "num" | "check" | "select" | "list" | "long";
interface Field { key: string; label: string; kind: FieldKind; options?: [string, string][]; group?: string; on?: boolean }

export class ModelDrawingEditor {
  readonly root: HTMLElement;
  private readonly menubar: HTMLElement; private readonly toolbar: HTMLElement; private readonly tree: HTMLElement; private readonly tabs: HTMLElement;
  private readonly canvasWrap: HTMLElement; private readonly canvas: HTMLCanvasElement; private readonly props: HTMLElement; private readonly statusBar: HTMLElement; private readonly empty: HTMLElement; private readonly busy: HTMLElement;
  readonly session: ItemDocSession;
  private status: SessionStatus = { state: "connecting", text: "connecting…", role: null, canEdit: false };
  readonly models: PageModels;
  private readonly cache = new MechCache(96);
  private fab: Fab | null = null;
  private fctx: unknown = null;
  /** what is drawn: the views projected so far (the ones before, until the new ones arrive) */
  private shown: MechData | null = null;
  /** the views that are being projected */
  private building = new Set<string>();
  private r: RDrawing | null = null;
  sheet = ""; sel = "";
  /** everybody else in the drawing, and what they told us they have selected ({ sheet, sel }) */
  private peers: SessionPeer[] = [];
  private presenceSent = "";
  private readonly peersEl: HTMLElement = h("div", { class: "mdw-peers", "data-peers": "0" });
  private tool: Tool | null = null;
  view = { s: 2, ox: 40, oy: 40 };
  private fitted = "";
  private drag: null | { id: string; x0: number; y0: number; dx: number; dy: number; moved: boolean; pan?: boolean; sx: number; sy: number; ox: number; oy: number } = null;
  private hover = ""; private mouse: Pt = [0, 0]; private snap: O.Picked | null = null;
  private genTimer = 0; private genBusy = false; private genAgain = false; private frameReq = 0; private closed = false;
  private standardTried = false;
  private readonly keyHandler = (ev: KeyboardEvent): void => this.onKey(ev);
  private ro: ResizeObserver | null = null;
  /** how many times the views were generated in full, and when a model last changed (a browser test waits on them) */
  generations = 0;

  constructor(readonly ctx: DocumentHostContext) {
    ensureCss();
    this.root = h("div", { class: "se-root mdw-root" });
    this.menubar = h("div", { class: "se-menubar" }); this.toolbar = h("div", { class: "se-tb" });
    this.tree = h("div", { class: "se-tree" }); this.props = h("div", { class: "se-props" });
    this.tabs = h("div", { class: "se-tabs" });
    this.canvas = h("canvas", { tabindex: "0" }) as HTMLCanvasElement; this.empty = h("div", { class: "se-empty" }); this.busy = h("div", { style: "position:absolute;inset:0;pointer-events:none;overflow:hidden" });
    this.canvasWrap = h("div", { class: "se-canvas" }, this.canvas, this.busy, this.empty);
    this.statusBar = h("div", { class: "se-status mdw-status" });
    this.root.append(this.menubar, this.toolbar, h("div", { class: "se-main" }, this.tree, h("div", { class: "se-centre" }, this.tabs, this.canvasWrap), h("div", { class: "se-side" }, this.props)), this.statusBar);
    ctx.el.style.position = ctx.el.style.position || "relative";
    ctx.el.append(this.root);
    this.models = new PageModels(ctx.doc.docId, ctx.signedIn, ctx.docs, () => this.regen(120));
    this.session = new ItemDocSession({
      docId: ctx.doc.docId, signedIn: ctx.signedIn, expectKind: F.DRAWING_KIND, journal: ctx.signedIn ? storedJournal(ctx.doc.docId) : undefined,
      onChange: (ids) => { if (ids === null) this.fitted = ""; this.draw(); this.regen(ids === null ? 0 : 30); },
      onStatus: (s) => { this.status = s; ctx.setConnection(s.state === "live" ? "live" : s.state === "error" ? "error" : "offline", s.text); this.schedule(); },
      onNotice: (t) => ctx.toast(t),
      onPeers: (peers) => { this.peers = peers; this.presenceSent = ""; this.renderPeers(); this.paint(); },
    });
    this.session.start();
    this.canvas.addEventListener("pointerdown", (ev) => this.down(ev));
    this.canvas.addEventListener("pointermove", (ev) => this.move(ev));
    this.canvas.addEventListener("pointerup", () => this.up());
    this.canvas.addEventListener("pointerleave", () => { if (this.hover || this.snap) { this.hover = ""; this.snap = null; this.paint(); } });
    this.canvas.addEventListener("wheel", (ev) => this.wheel(ev), { passive: false });
    this.canvas.addEventListener("contextmenu", (ev) => ev.preventDefault());
    this.canvas.addEventListener("dblclick", () => { const inp = this.props.querySelector<HTMLElement>("input,k-select"); if (inp) inp.focus(); });
    window.addEventListener("keydown", this.keyHandler, true);
    if (typeof ResizeObserver !== "undefined") { this.ro = new ResizeObserver(() => { if (!this.fitted) this.fit(); else this.paint(); }); this.ro.observe(this.canvasWrap); }
    this.renderAll();
    void loadFab().then((f) => {
      if (this.closed) return;
      this.fab = f;
      this.fctx = { doc: W.KiCadCanvas.parseDoc(MF.EMPTY_BOARD_TEXT, "kicad_pcb"), setup: MF.EMPTY_BOARD_TEXT, projectName: ctx.project.name };
      this.draw(); this.regen(0);
    }).catch((e) => ctx.toast(`The drawing could not be drawn: ${e instanceof Error ? e.message : String(e)}`, 6000));
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.genTimer); if (this.frameReq) cancelAnimationFrame(this.frameReq);
    this.session.close(); this.models.dispose();
    window.removeEventListener("keydown", this.keyHandler, true);
    if (this.ro) this.ro.disconnect();
    closeMenus(); this.root.remove();
  }

  get doc(): ItemDoc | null { return this.session.doc; }
  get canEdit(): boolean { return this.status.canEdit; }
  private item(id: string): Item | undefined { const d = this.doc; return d ? d.items.get(id) : undefined; }
  private modelRef(): MF.ModelRef | null { const d = this.doc, s = d && d.items.get(F.DRAWING_ITEM_ID); return s && MF.isModelRef(s.model) ? s.model : null; }
  /** what a browser test reads: the state of the views and where a page point is on screen */
  state(): { building: string[]; objects: RObject[]; problems: string[]; sheet: string; generations: number; tool: string | null; view: { s: number; ox: number; oy: number } } {
    return { building: [...this.building], objects: this.r ? this.r.objects : [], problems: this.problems(), sheet: this.sheet, generations: this.generations, tool: this.tool ? this.tool.id : null, view: { ...this.view } };
  }

  /** Where a point of a view's own plane (model millimetres) is on the page, once the view is drawn. */
  pageOf(viewId: string, u: number, v: number): Pt | null {
    const d = this.doc, it = d && d.items.get(viewId), t = d && it && this.shown ? viewTf(d, it, this.shown) : null;
    return t ? toPage(t, u, v) : null;
  }

  // ---------------------------------------------------------------- editing

  private commit(changes: ItemChange[], undoable = true): boolean {
    if (!changes.length) return false;
    if (!this.canEdit) { this.ctx.toast("You can view this drawing but not change it."); return false; }
    return this.session.commit(changes, { undoable });
  }
  private setProps(id: string, props: Record<string, Json | undefined>): void {
    const d = this.doc; if (!d) return;
    const it = d.items.get(id);
    if (!it) { if (id === F.DRAWING_ITEM_ID) this.commit([{ id, kind: "ADDED", typeName: "drawing", item: { ...F.settingsOf(d), ...Object.fromEntries(Object.entries(props).filter(([, v]) => v !== undefined)) } as Item }]); return; }
    const list = Object.entries(props).filter(([k, v]) => JSON.stringify(it[k]) !== JSON.stringify(v)).map(([k, v]) => (v === undefined ? { path: [k], del: true } : { path: [k], value: v as Json }));
    if (list.length) this.commit([{ id, kind: "MODIFIED", typeName: it.type, props: list }]);
  }
  private add(type: F.ObjectType, props: JsonObject, select = true): Item | null {
    const d = this.doc; if (!d) return null;
    const r = O.addChange(d, type, props);
    if (!this.commit([r.change])) return null;
    if (select) this.sel = r.item.id;
    return r.item;
  }
  private addAll(list: { type: F.ObjectType; props: JsonObject }[]): number {
    const d = this.doc; if (!d || !list.length) return 0;
    return this.commit(O.addChanges(d, list).changes) ? list.length : 0;
  }
  deleteSelected(): void {
    const d = this.doc; if (!d || !this.sel) return;
    const it = d.items.get(this.sel); if (!it) return;
    if (it.type === "sheet") { void this.deleteSheet(it.id); return; }
    if (it.type === "drawing") return;
    if (this.commit(O.deleteChanges(d, it.id))) this.sel = "";
  }
  private async addSheet(): Promise<void> {
    const d = this.doc; if (!d) return;
    const sheets = F.sheetsOf(d), last = sheets[sheets.length - 1];
    const name = await promptText("Add Sheet", "Sheet name:", `Sheet ${sheets.length + 1}`, (v) => !!v.trim()); if (!name) return;
    const s: Item = { id: newId(), type: "sheet", name: name.trim(), order: F.lastOrder(d), paper: last ? last.paper : "A3", ...(last && last.portrait ? { portrait: true } : {}) };
    if (this.commit([{ id: s.id, kind: "ADDED", typeName: "sheet", item: s }])) { this.sheet = s.id; this.sel = s.id; this.fitted = ""; this.draw(); }
  }
  private async deleteSheet(id: string): Promise<void> {
    const d = this.doc; if (!d) return;
    if (F.sheetsOf(d).length < 2) { this.ctx.toast("A drawing keeps at least one sheet."); return; }
    const s = d.items.get(id); if (!s) return;
    if (!(await confirmBox("Delete Sheet", `Delete sheet "${F.strOf(s.name)}" and everything on it?`, "Delete"))) return;
    const on = [...d.items.values()].filter((x) => x.id !== id && F.sheetOf(d, x) === id);
    if (this.commit([...on, s].map((x) => ({ id: x.id, kind: "REMOVED" as const, typeName: x.type })))) { this.sheet = ""; this.sel = ""; this.fitted = ""; }
  }
  private async editTitleBlock(): Promise<void> {
    const d = this.doc; if (!d) return; const s = F.settingsOf(d);
    const got = await promptFields("Title Block", [
      { key: "title", label: "Title", initial: F.strOf(s.title) }, { key: "revision", label: "Revision", initial: F.strOf(s.revision) }, { key: "company", label: "Company", initial: F.strOf(s.company) },
      { key: "drawnBy", label: "Drawn by", initial: F.strOf(s.drawnBy) }, { key: "checkedBy", label: "Checked by", initial: F.strOf(s.checkedBy) }, { key: "date", label: "Date (empty: today)", initial: F.strOf(s.date) },
    ]);
    if (got) this.setProps(F.DRAWING_ITEM_ID, got);
  }

  // ---------------------------------------------------------------- the views, from the model

  /** Project the views again soon: the drawing or a model changed. */
  regen(ms: number): void { clearTimeout(this.genTimer); this.genTimer = window.setTimeout(() => { void this.generate(); }, ms); }

  private async modelFor(ref: MF.ModelRef, real: boolean, done: () => void): Promise<DrawingModel | string> {
    const m = await this.models.modelFor(ref);
    if (typeof m === "string") return m;
    // a quick look takes only what was projected before: nothing is asked of the kernel
    if (!real) return { kind: m.kind, name: m.name, revision: m.revision, parts: m.parts, view: () => Promise.reject(new Error(PENDING)), bom: m.bom };
    return { ...m, view: async (frame, req) => { const r = await m.view(frame, req); done(); return r; } };
  }
  /** Draw what there is of `data`, keeping the views drawn before for the ones it does not have yet. */
  private show(d: ItemDoc, data: MechData, final: boolean): void {
    const old = this.shown;
    if (old && !final) {
      const views = { ...data.views };
      for (const [id, g] of Object.entries(old.views)) if (!views[id] && d.items.has(id)) views[id] = g;
      data = { ...data, views, boms: { ...old.boms, ...data.boms }, props: { ...old.props, ...data.props }, cutLists: { ...old.cutLists, ...data.cutLists } };
    }
    this.shown = data;
    this.draw();
  }
  private async generate(): Promise<void> {
    if (this.closed) return;
    if (this.genBusy) { this.genAgain = true; return; }
    this.genBusy = true;
    try {
      const d = this.doc;
      if (!d || !this.fab) return;
      this.models.sync(modelRefs(d));
      const views = MF.viewOrder(d);
      // 1. what is projected already
      const quick = await generateMech(d, (ref) => this.modelFor(ref, false, () => undefined), this.cache);
      if (this.closed || d !== this.doc) return;
      const waiting = (data: MechData): Set<string> => {
        const out = new Set<string>();
        for (const v of views) {
          if (data.views[v.id] || MF.mechProblem(d, v)) continue;
          const ref = MF.modelOf(d, v), why = ref ? data.missing[ref.docId] : undefined;
          if (ref && (!why || why === BUILDING)) out.add(v.id);
        }
        return out;
      };
      this.building = waiting(quick);
      this.show(d, quick, false);
      // 2. the rest, from the kernel; each view is drawn as it arrives
      let ticking = false;
      const tick = (): void => {
        if (ticking || this.closed) return; ticking = true;
        void generateMech(d, (ref) => this.modelFor(ref, false, () => undefined), this.cache).then((part) => {
          ticking = false;
          if (this.closed || d !== this.doc || !this.genBusy) return;
          this.building = waiting(part); this.show(d, part, false);
        }, () => { ticking = false; });
      };
      const full = await generateMech(d, (ref) => this.modelFor(ref, true, tick), this.cache);
      if (this.closed || d !== this.doc) return;
      // a view is still on its way only while its model is being built (the model says when it is ready)
      this.building = new Set([...waiting(full)].filter((id) => { const ref = MF.modelOf(d, d.items.get(id)); return !!ref && full.missing[ref.docId] === BUILDING; }));
      this.generations++;
      this.show(d, full, this.building.size === 0);
      this.standard(d);
    } catch (e) {
      console.warn(e);
      this.ctx.toast(`The views could not be drawn: ${e instanceof Error ? e.message : String(e)}`, 6000);
    } finally {
      this.genBusy = false;
      if (this.genAgain) { this.genAgain = false; this.regen(0); }
    }
  }

  /** A drawing made by "+" asks for the standard views (registry.ts modelDrawingOf): they are laid out once the model's size is known. */
  private standard(d: ItemDoc): void {
    const set = d.items.get(F.DRAWING_ITEM_ID), ref = this.modelRef();
    if (this.standardTried || !set || set.standard !== true || !ref || !this.canEdit) return;
    const held = this.models.loading(ref);
    if (held) return;
    void this.models.modelFor(ref).then((m) => {
      if (this.closed || this.standardTried || typeof m === "string" || d !== this.doc || d.items.get(F.DRAWING_ITEM_ID)?.standard !== true) return;
      this.standardTried = true;
      const sheet = F.sheetsOf(d)[0];
      const changes: ItemChange[] = [{ id: F.DRAWING_ITEM_ID, kind: "MODIFIED", typeName: "drawing", props: [{ path: ["standard"], del: true }] }];
      if (sheet && !MF.viewOrder(d).length) for (const it of standardViews(d, sheet, ref, modelSizeOf(m))) changes.push({ id: it.id, kind: "ADDED", typeName: it.type, item: it });
      this.commit(changes, false);
    });
  }

  // ---------------------------------------------------------------- the pages

  private draw(): void {
    const d = this.doc;
    if (!d || !this.fab || !this.fctx) { this.r = null; this.renderAll(); return; }
    const sheets = F.sheetsOf(d);
    if (!sheets.some((s) => s.id === this.sheet)) { this.sheet = sheets.length ? sheets[0].id : ""; this.fitted = ""; }
    const data: MechData = this.shown || { views: {}, boms: {}, props: {}, cutLists: {}, missing: {}, problems: [] };
    try { this.r = this.fab.drawing(this.fctx, d, { sheet: this.sheet, mech: data }) as RDrawing; }
    catch (e) { console.warn(e); this.r = null; this.ctx.toast(`The drawing could not be drawn: ${e instanceof Error ? e.message : String(e)}`, 6000); }
    if (this.sel && !d.items.has(this.sel)) this.sel = "";
    if (this.r && this.fitted !== this.sheet) this.fit();
    this.renderAll();
  }
  private page(): { w: number; h: number; items: unknown[] } | null {
    if (!this.r) return null; const i = this.r.sheets.findIndex((s) => s.id === this.sheet); return i >= 0 ? this.r.pages[i] : null;
  }
  private obj(id: string): RObject | undefined { return this.r ? this.r.objects.find((o) => o.id === id) : undefined; }
  /** an object's box on its page; a view that is not drawn yet has a small one where it will stand */
  private boxOf(o: RObject): Box | null {
    if (o.box) return o.box;
    const it = this.item(o.id);
    if (it && MF.isViewType(it.type) && this.building.has(o.id)) { const p = this.placeOf(it); return [p[0] - 22, p[1] - 14, p[0] + 22, p[1] + 14]; }
    return null;
  }
  /** where a view that has no geometry yet will stand: its own place, in line with its parent */
  private placeOf(it: Item): Pt {
    let x = F.num(it.x, 100), y = F.num(it.y, 100);
    const parent = typeof it.of === "string" ? this.item(it.of) : undefined;
    if (parent && it.type === "projected_view") { const p = this.placeOf(parent); if (it.direction === "up" || it.direction === "down") x = p[0]; else y = p[1]; }
    return [x, y];
  }
  /** whether an object's trouble is only that its view is still being projected */
  private waiting(o: RObject): boolean {
    if (this.building.has(o.id)) return true;
    const it = this.item(o.id); if (!it) return false;
    for (const k of ["view", "of"]) { const v = it[k]; if (typeof v === "string" && (this.building.has(v) || this.waitingId(v, 0))) return true; }
    return false;
  }
  private waitingId(id: string, depth: number): boolean {
    if (this.building.has(id)) return true;
    const it = this.item(id); const up = it && typeof it.of === "string" ? it.of : "";
    return !!up && depth < 8 && this.waitingId(up, depth + 1);
  }
  private problemOf(o: RObject | undefined): string { return o && o.problem && !this.waiting(o) ? o.problem : ""; }
  private problems(): string[] { return this.r ? [...new Set(this.r.objects.map((o) => this.problemOf(o)).filter(Boolean))] : []; }

  fit(): void {
    const p = this.page(); if (!p) return;
    const Wd = this.canvasWrap.clientWidth, H = this.canvasWrap.clientHeight;
    if (!(Wd > 0) || !(H > 0)) return;
    const s = Math.min((Wd - 40) / p.w, (H - 40) / p.h);
    this.view = { s, ox: (Wd - p.w * s) / 2, oy: (H - p.h * s) / 2 };
    this.fitted = this.sheet;
    this.paint(); this.renderStatus();
  }
  private zoom(k: number, at?: Pt): void {
    const Wd = this.canvasWrap.clientWidth, H = this.canvasWrap.clientHeight;
    const [cx, cy] = at || [Wd / 2, H / 2];
    const s = Math.max(0.2, Math.min(80, this.view.s * k)), r = s / this.view.s;
    this.view = { s, ox: cx - (cx - this.view.ox) * r, oy: cy - (cy - this.view.oy) * r };
    this.paint(); this.renderStatus();
  }
  private toMm(x: number, y: number): Pt { return [(x - this.view.ox) / this.view.s, (y - this.view.oy) / this.view.s]; }
  private cssVar(n: string, d: string): string { const v = getComputedStyle(this.root).getPropertyValue(n).trim(); return v || d; }

  /** where each object the drag takes along is drawn while it lasts */
  private dragOffsets(): Map<string, Pt> {
    const out = new Map<string, Pt>(), dg = this.drag, d = this.doc;
    if (!dg || dg.pan || !dg.moved || !d) return out;
    const it = d.items.get(dg.id); if (!it) return out;
    if (it.type === "model_dim") { const k = F.strOf(it.kind, "linear"); out.set(it.id, k === "linear" ? (it.direction === "vertical" ? [dg.dx, 0] : [0, dg.dy]) : [dg.dx, dg.dy]); return out; }
    for (const c of O.moveChanges(d, dg.id, dg.dx, dg.dy)) {
      const x = d.items.get(c.id); if (!x || c.kind !== "MODIFIED") continue;
      let mx = 0, my = 0;
      for (const p of c.props || []) { if (p.path[0] === "x") mx = Number(p.value) - F.num(x.x, 0); if (p.path[0] === "y") my = Number(p.value) - F.num(x.y, 0); }
      out.set(c.id, [mx, my]);
    }
    // what is drawn on a view goes with it: its dimensions, centre marks and centrelines
    for (const a of d.items.values()) { const v = typeof a.view === "string" ? out.get(a.view) : undefined; if (v && !out.has(a.id) && !["hole_table", "bend_table"].includes(a.type)) out.set(a.id, v); }
    return out;
  }

  paint(): void {
    if (this.closed) return;
    const c = this.canvas, wrap = this.canvasWrap, dpr = window.devicePixelRatio || 1;
    const Wd = wrap.clientWidth, H = wrap.clientHeight;
    if (c.width !== Math.round(Wd * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(Wd * dpr); c.height = Math.round(H * dpr); }
    const g = c.getContext("2d"); if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = this.cssVar("--bench", "#F4F4F5"); g.fillRect(0, 0, Wd, H);
    this.busy.replaceChildren();
    const p = this.page(); if (!p || !this.fab || !this.r) return;
    const { s, ox, oy } = this.view;
    g.strokeStyle = this.cssVar("--line-2", "#C8C8CE"); g.lineWidth = 1; g.strokeRect(ox - 0.5, oy - 0.5, p.w * s + 1, p.h * s + 1);
    // the page, with what is being dragged moved by the drag
    const offs = this.dragOffsets();
    let page = p;
    if (offs.size) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const items = (p.items as any[]).slice();
      for (const o of this.r.objects) {
        const off = offs.get(o.id); if (!off || !o.range || o.sheet !== this.sheet) continue;
        const mv = (q: number[]): number[] => [q[0] + off[0], q[1] + off[1]];
        for (let i = o.range[0]; i < o.range[1]; i++) { const it = items[i]; items[i] = it.k === "line" ? { ...it, pts: it.pts.map(mv) } : it.k === "fill" ? { ...it, polys: it.polys.map((pl: number[][]) => pl.map(mv)) } : { ...it, x: it.x + off[0], y: it.y + off[1] }; }
      }
      page = { ...p, items };
    }
    g.save(); g.setTransform(dpr * s, 0, 0, dpr * s, dpr * ox, dpr * oy);
    this.fab.paintPage(g, page, true);
    g.restore();
    // outlines over the paper, which is white in both themes: the canvas tokens, the same in both
    const ink = this.cssVar("--canvas", "#001023"), mark = this.cssVar("--mark", "#FFB43A"), warn = this.cssVar("--warn", "#B87A00");
    const outline = (o: RObject, color: string, dash: number[], width = 1.5): void => {
      const b = this.boxOf(o); if (!b || o.sheet !== this.sheet) return;
      const off = offs.get(o.id) || [0, 0];
      g.setLineDash(dash); g.strokeStyle = color; g.lineWidth = width;
      g.strokeRect(ox + (b[0] + off[0]) * s - 3, oy + (b[1] + off[1]) * s - 3, (b[2] - b[0]) * s + 6, (b[3] - b[1]) * s + 6); g.setLineDash([]);
    };
    for (const o of this.r.objects) if (o.sheet === this.sheet && o.facts && o.facts.dangling === true && !this.waiting(o)) outline(o, warn, [3, 2], 1);
    const hov = this.hover && this.hover !== this.sel ? this.obj(this.hover) : undefined; if (hov && !this.tool) { g.globalAlpha = 0.45; outline(hov, ink, [4, 3], 1); g.globalAlpha = 1; }
    // what the others in the drawing have selected on this sheet, in their colours
    for (const p of this.peers) {
      const st = p.state && typeof p.state === "object" && !Array.isArray(p.state) ? (p.state as JsonObject) : null;
      const o = st && st.sheet === this.sheet && typeof st.sel === "string" && st.sel !== this.sel ? this.obj(st.sel) : undefined;
      if (o) outline(o, p.color || mark, [6, 3], 2);
    }
    const sel = this.sel ? this.obj(this.sel) : undefined; if (sel) outline(sel, ink, []);
    this.sendPresence();
    // what a tool has picked, and what is under the pointer
    const dot = (q: Pt, fill: string): void => { const x = ox + q[0] * s, y = oy + q[1] * s; g.fillStyle = fill; g.strokeStyle = ink; g.lineWidth = 1; g.beginPath(); g.rect(x - 3.5, y - 3.5, 7, 7); g.fill(); g.stroke(); };
    const showPick = (pk: O.Picked, strong: boolean): void => {
      const d = this.doc, view = d && d.items.get(pk.view), t = d && view && this.shown ? viewTf(d, view, this.shown) : null;
      g.strokeStyle = mark; g.lineWidth = strong ? 3 : 2.5;
      if (t && pk.what === "line" && pk.line) { const a = toPage(t, pk.line[0][0], pk.line[0][1]), b = toPage(t, pk.line[1][0], pk.line[1][1]); g.beginPath(); g.moveTo(ox + a[0] * s, oy + a[1] * s); g.lineTo(ox + b[0] * s, oy + b[1] * s); g.stroke(); }
      else if (t && pk.what === "round" && pk.c && pk.r) { const cc = toPage(t, pk.c[0], pk.c[1]); g.beginPath(); g.arc(ox + cc[0] * s, oy + cc[1] * s, Math.max(2, pk.r * t.k * s), 0, Math.PI * 2); g.stroke(); }
      else dot(pk.page, mark);
    };
    const tl = this.tool;
    if (tl) {
      if (tl.a) showPick(tl.a, true); if (tl.b) showPick(tl.b, true);
      if (this.snap) showPick(this.snap, false);
      const from = tl.b ? tl.b.page : tl.a ? tl.a.page : tl.p && tl.view && this.shown && this.doc && this.item(tl.view) ? (() => { const t = viewTf(this.doc!, this.item(tl.view!)!, this.shown!); return t ? toPage(t, tl.p![0], tl.p![1]) : null; })() : null;
      if (from) {
        g.setLineDash([4, 3]); g.strokeStyle = ink; g.lineWidth = 1; g.beginPath();
        if (tl.id === "detail") { const r = Math.hypot(this.mouse[0] - (ox + from[0] * s), this.mouse[1] - (oy + from[1] * s)); g.arc(ox + from[0] * s, oy + from[1] * s, r, 0, Math.PI * 2); }
        else { g.moveTo(ox + from[0] * s, oy + from[1] * s); g.lineTo(this.mouse[0], this.mouse[1]); }
        g.stroke(); g.setLineDash([]);
      }
    }
    // a spinner on every view that is being projected
    const d = this.doc;
    if (d) for (const id of this.building) {
      const it = d.items.get(id); if (!it || F.sheetOf(d, it) !== this.sheet) continue;
      const o = this.obj(id), b = o && o.box, at = b ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : this.placeOf(it);
      const tag = h("div", { class: "mdw-busy", "data-view": id }, h("span", { class: "spinner" }), b ? "Updating…" : `Building ${F.strOf(it.name, "view")}…`);
      tag.style.left = `${ox + at[0] * s}px`; tag.style.top = `${oy + at[1] * s}px`;
      this.busy.append(tag);
    }
  }

  /** The object under a page point: the smallest box that holds it. */
  private hitAt(x: number, y: number, types?: (t: string) => boolean): RObject | null {
    if (!this.r) return null;
    let best: RObject | null = null, area = Infinity; const m = 1.2;
    for (const o of this.r.objects) {
      if (o.sheet !== this.sheet || (types && !types(o.type))) continue;
      const b = this.boxOf(o); if (!b || x < b[0] - m || x > b[2] + m || y < b[1] - m || y > b[3] + m) continue;
      const a = (b[2] - b[0]) * (b[3] - b[1]); if (a < area) { area = a; best = o; }
    }
    return best;
  }
  private viewsHere(): Item[] { const d = this.doc; return d ? MF.viewOrder(d).filter((v) => F.sheetOf(d, v) === this.sheet) : []; }
  private pick(x: number, y: number, points = true): O.Picked | null {
    const d = this.doc; if (!d || !this.shown) return null;
    return O.pickAt(d, this.shown, this.viewsHere(), x, y, 9 / this.view.s, { points });
  }

  // ---------------------------------------------------------------- tools

  private hint(): string {
    const t = this.tool; if (!t) return "";
    switch (t.id) {
      case "view": return `Click where the ${(ORIENT_TITLE[t.orientation || "front"] || "model").toLowerCase()} view goes.`;
      case "projected": return t.parent ? "Move to the side of the view to look from, and click where the new view goes." : "Click the view to project from.";
      case "section": return t.p ? "Click where the cut line ends." : "Click a view where the cut line starts.";
      case "detail": return t.p ? "Click to set the size of the detail's circle." : "Click the middle of the area of a view to enlarge.";
      case "dim": return t.b ? "Click where the number goes." : t.a ? (t.a.what === "point" ? "Click the second point or edge." : "Click where the number goes, or a second edge or point.") : "Click an edge, a circle or a point of a view (they light up under the pointer).";
      case "note": return t.a ? "Click where the note's text goes." : "Click what the note points to, or an empty place for a note without an arrow.";
      case "center": return "Click a circle or a hole. Esc when done.";
      case "callout": return t.a ? "Click where the callout's text goes." : "Click a hole.";
      case "bom": return "Click where the parts list's top left corner goes.";
      case "holes": return t.view ? "Click where the hole table's top left corner goes." : "Click the view whose holes the table lists.";
      case "aux": return t.a ? "Click where the auxiliary view goes." : "Click a slanted straight edge of a view: the new view looks square at it.";
      case "gdt": return t.a ? "Click where the frame goes." : "Click the edge or face the tolerance is on, or an empty place for a frame without a leader.";
      case "datum": return t.a ? "Click where the datum letter goes." : "Click the edge or face that is the datum.";
      case "revisions": return "Click where the revision table's top left corner goes.";
      case "cutlist": return "Click where the cut list's top left corner goes.";
      case "bends": return t.view ? "Click where the bend table's top left corner goes." : "Click the flat pattern view whose bends the table lists.";
    }
  }
  setTool(t: Tool | null): void {
    this.tool = t; this.snap = null;
    this.canvasWrap.classList.toggle("placing", !!t);
    this.renderToolbar(); this.renderStatus(); this.paint();
  }
  private startTool(id: ToolId, more: Partial<Tool> = {}): void {
    if (!this.canEdit) { this.ctx.toast("You can view this drawing but not change it."); return; }
    if (this.tool && this.tool.id === id && !more.orientation) { this.setTool(null); return; }
    const t: Tool = { id, ...more };
    // a view that is selected is the one a projected view or a hole table is of
    const sel = this.item(this.sel);
    if (sel && MF.isViewType(sel.type)) { if (id === "projected") t.parent = sel.id; if (id === "holes" || id === "bends") t.view = sel.id; }
    this.setTool(t);
  }
  private baseScale(page: { w: number; h: number }): number {
    const d = this.doc!, first = MF.viewOrder(d).find((v) => v.type === "model_view" && typeof v.scale === "number");
    if (first) return first.scale as number;
    const ref = this.modelRef(), held = ref && this.shown ? Object.values(this.shown.views)[0] : null;
    const b = held && held.box; return b ? F.fitScale(b[2] - b[0], b[3] - b[1], page.w * 0.3, page.h * 0.3) : 1;
  }
  private async place(x: number, y: number): Promise<void> {
    const t = this.tool, d = this.doc, page = this.page();
    if (!t || !d || !page || !this.canEdit) return;
    const data = this.shown, sheet = this.sheet, rx = +x.toFixed(1), ry = +y.toFixed(1);
    const viewHit = (): { it: Item; box: Box } | null => { const o = this.hitAt(x, y, MF.isViewType), it = o && d.items.get(o.id), b = o && this.boxOf(o); return it && b ? { it, box: b } : null; };
    const inView = (id: string): { it: Item; t: NonNullable<ReturnType<typeof viewTf>> } | null => { const it = d.items.get(id), tf = it && data ? viewTf(d, it, data) : null; return it && tf ? { it, t: tf } : null; };
    switch (t.id) {
      case "view": {
        const ref = this.modelRef(); if (!ref) { this.ctx.toast("This drawing names no part studio or assembly."); return; }
        const o = t.orientation || "front";
        this.add("model_view", { sheet, x: rx, y: ry, model: ref, orientation: o, scale: this.baseScale(page), name: ORIENT_TITLE[o] || "View", label: (ORIENT_TITLE[o] || "").toUpperCase() });
        this.setTool(null); return;
      }
      case "projected": {
        if (!t.parent) { const v = viewHit(); if (!v) { this.ctx.toast("Click a view of the model."); return; } t.parent = v.it.id; this.sel = v.it.id; this.renderAll(); return; }
        const parent = d.items.get(t.parent), o = parent && this.obj(parent.id), b = o && this.boxOf(o);
        if (!parent || !b) { this.setTool(null); return; }
        const pr = O.projectedProps(parent, b, x, y);
        this.add("projected_view", { ...pr, sheet: F.sheetOf(d, parent), label: "" });
        this.setTool(null); return;
      }
      case "section": case "detail": {
        if (!t.p || !t.view) {
          const v = viewHit(), iv = v && inView(v.it.id);
          if (!v || !iv) { this.ctx.toast("Click on a view of the model that is drawn."); return; }
          t.view = v.it.id; t.p = toView(iv.t, x, y); this.renderStatus(); this.paint(); return;
        }
        const iv = inView(t.view), o = this.obj(t.view), b = o && this.boxOf(o);
        if (!iv || !b) { this.setTool(null); return; }
        const q = toView(iv.t, x, y);
        if (Math.hypot(q[0] - t.p[0], q[1] - t.p[1]) * iv.t.k < 1) { this.ctx.toast(t.id === "section" ? "The cut line needs two different points." : "Drag out from the middle to size the detail."); return; }
        // the new view goes beside its parent, clear of the views and tables that are on the sheet
        const taken = (this.r ? this.r.objects : []).filter((x) => x.sheet === this.sheet && x.box && (MF.isViewType(x.type) || /table|bom|list|notes/.test(x.type))).map((x) => x.box as Box);
        if (t.id === "section") this.add("model_section", { ...O.sectionProps(d, iv.it, b, t.p, q, taken), sheet: F.sheetOf(d, iv.it) });
        else this.add("model_detail", { ...O.detailProps(d, iv.it, iv.t, b, t.p, Math.hypot(q[0] - t.p[0], q[1] - t.p[1]), taken), sheet: F.sheetOf(d, iv.it) });
        this.setTool(null); return;
      }
      case "dim": {
        if (!data) return;
        const pk = this.pick(x, y);
        if (!t.a) { if (!pk) { this.ctx.toast("Click an edge, a circle or a point of a view."); return; } t.a = pk; this.renderStatus(); this.paint(); return; }
        if (!t.b && pk && pk.view === t.a.view && JSON.stringify(pk.attach) !== JSON.stringify(t.a.attach) && t.a.what !== "round") { t.b = pk; this.renderStatus(); this.paint(); return; }
        const props = O.dimensionProps(d, data, t.a, t.b || null, [x, y]);
        if (!props) { this.ctx.toast(t.a.what === "point" ? "Click a second point or edge of the same view." : "These two cannot be dimensioned together."); return; }
        this.add("model_dim", props);
        // the tool stays for the next dimension, as KiCad's does
        this.setTool({ id: "dim" }); return;
      }
      case "note": {
        if (!t.a && !t.p) {
          const pk = this.pick(x, y);
          if (pk) { t.a = pk; this.renderStatus(); this.paint(); return; }
        }
        const text = await promptFields("Note", [{ key: "text", label: "Text", initial: "", multiline: true }], 420);
        if (text && text.text.trim()) this.add("leader_note", t.a ? { view: t.a.view, at: t.a.attach as unknown as JsonObject, x: rx, y: ry, text: text.text.trim() } : { sheet, x: rx, y: ry, text: text.text.trim() });
        this.setTool(null); return;
      }
      case "center": {
        const pk = this.pick(x, y);
        if (!pk || (pk.what !== "round" && !(pk.what === "point" && pk.attach.at === "center"))) { this.ctx.toast("Click a circle or a hole."); return; }
        const at = { ...pk.attach }; delete at.at;
        this.add("center_mark", { view: pk.view, at: at as unknown as JsonObject }, false);
        return;
      }
      case "callout": {
        if (!t.a) {
          const pk = this.pick(x, y, false);
          if (!pk || pk.what !== "round" || !pk.attach.face) { this.ctx.toast("Click the rim of a hole."); return; }
          t.a = pk; this.renderStatus(); this.paint(); return;
        }
        this.add("hole_callout", { view: t.a.view, at: t.a.attach as unknown as JsonObject, x: rx, y: ry });
        this.setTool(null); return;
      }
      case "bom": {
        const ref = this.modelRef();
        this.add("model_bom", { sheet, x: rx, y: ry, ...(ref ? { model: ref } : {}) });
        this.setTool(null); return;
      }
      case "holes": case "bends": {
        if (!t.view) { const v = viewHit(); if (!v) { this.ctx.toast("Click a view of the model."); return; } t.view = v.it.id; this.sel = v.it.id; this.renderAll(); return; }
        this.add(t.id === "holes" ? "hole_table" : "bend_table", { sheet, x: rx, y: ry, view: t.view });
        this.setTool(null); return;
      }
      case "aux": {
        if (!t.a) {
          const pk = this.pick(x, y, false);
          if (!pk || pk.what !== "line") { this.ctx.toast("Click a straight edge of a view."); return; }
          t.a = pk; this.renderStatus(); this.paint(); return;
        }
        const parent = d.items.get(t.a.view);
        this.add("aux_view", { sheet: parent ? F.sheetOf(d, parent) : sheet, of: t.a.view, edge: t.a.attach as unknown as JsonObject, x: rx, y: ry, name: "Auxiliary view", ...(parent && typeof parent.scale === "number" ? { scale: parent.scale } : {}) });
        this.setTool(null); return;
      }
      case "gdt": case "datum": {
        if (!t.a && !t.p) {
          const pk = this.pick(x, y);
          if (pk) { t.a = pk; this.renderStatus(); this.paint(); return; }
          if (t.id === "datum") { this.ctx.toast("Click the edge or face that is the datum."); return; }
        }
        if (t.id === "datum") this.add("datum_tag", { view: t.a!.view, at: t.a!.attach as unknown as JsonObject, letter: this.nextDatum(d), x: rx, y: ry });
        else this.add("gdt_frame", { ...(t.a ? { view: t.a.view, at: t.a.attach as unknown as JsonObject } : { sheet }), x: rx, y: ry, symbol: "position", tolerance: "0.1", datums: [...d.items.values()].filter((x) => x.type === "datum_tag").map((x) => F.strOf(x.letter)).filter(Boolean).sort().slice(0, 1) });
        // the frame's symbol, tolerance and datums are set in its properties
        this.setTool(null); return;
      }
      case "revisions": {
        const rid = newId();
        this.add("revision_table", { sheet, x: rx, y: ry, rows: { [rid]: { rev: F.strOf(F.settingsOf(d).revision) || "A", description: "First issue", date: new Date().toISOString().slice(0, 10), by: "", order: 1 } } });
        this.setTool(null); return;
      }
      case "cutlist": {
        const ref = this.modelRef();
        this.add("cut_list", { sheet, x: rx, y: ry, ...(ref ? { model: ref } : {}) });
        this.setTool(null); return;
      }
    }
  }
  /** The first datum letter the drawing does not use yet (A, B, C …; I, O and Q are skipped, as ASME Y14.5 says). */
  private nextDatum(d: ItemDoc): string {
    const used = new Set([...d.items.values()].filter((x) => x.type === "datum_tag").map((x) => F.strOf(x.letter)));
    for (const c of "ABCDEFGHJKLMNPRSTUVWXYZ") if (!used.has(c)) return c;
    return "A";
  }
  /** A row of the selected revision table. */
  private async addRevision(): Promise<void> {
    const d = this.doc, it = this.item(this.sel);
    if (!d || !it || it.type !== "revision_table") return;
    const rows = it.rows && typeof it.rows === "object" && !Array.isArray(it.rows) ? (it.rows as JsonObject) : {};
    const list = Object.values(rows).filter((r): r is JsonObject => !!r && typeof r === "object" && !Array.isArray(r));
    const last = list.sort((a, b) => F.num(a.order, 0) - F.num(b.order, 0))[list.length - 1];
    const next = last ? String.fromCharCode((F.strOf(last.rev, "A").charCodeAt(0) || 64) + 1) : "A";
    const got = await promptFields("Add Revision", [{ key: "rev", label: "Revision", initial: next }, { key: "description", label: "Description", initial: "" }, { key: "date", label: "Date", initial: new Date().toISOString().slice(0, 10) }, { key: "by", label: "By", initial: "" }]);
    if (!got || !got.rev.trim()) return;
    const row: JsonObject = { rev: got.rev.trim(), description: got.description.trim(), date: got.date.trim(), by: got.by.trim(), order: (last ? F.num(last.order, 0) : 0) + 1 };
    this.setProps(it.id, { rows: { ...rows, [newId()]: row } });
    if (got.rev.trim() !== F.strOf(F.settingsOf(d).revision)) this.setProps(F.DRAWING_ITEM_ID, { revision: got.rev.trim() });
  }
  private centerMarks(): void {
    const d = this.doc, v = this.item(this.sel), g = v && this.shown ? this.shown.views[v.id] : undefined;
    if (!d || !v || !g) { this.ctx.toast("Select a view that is drawn first."); return; }
    const n = this.addAll(O.centerMarkProps(d, v.id, g).map((props) => ({ type: "center_mark" as const, props })));
    this.ctx.toast(n ? `${n} centre mark${n === 1 ? "" : "s"} added.` : "Every hole of this view has its centre mark.");
  }
  private balloons(): void {
    const d = this.doc, v = this.item(this.sel), g = v && this.shown ? this.shown.views[v.id] : undefined, o = v && this.obj(v.id), b = o && o.box;
    const ref = v ? MF.modelOf(d!, v) : null, rows = ref && this.shown ? this.shown.boms[ref.docId] : undefined;
    if (!d || !v || !g || !b) { this.ctx.toast("Select a view that is drawn first."); return; }
    if (!rows) {
      // the item numbers are the parts list's: with none on the drawing yet, the balloons would have nothing to say
      if (!ref || ref.kind !== "assembly") { this.ctx.toast("Balloons number the parts of an assembly."); return; }
      this.ctx.toast("Add the bill of materials first: balloons carry its item numbers."); return;
    }
    const n = this.addAll(O.balloonProps(d, v.id, g, b, rows).map((props) => ({ type: "balloon" as const, props })));
    this.ctx.toast(n ? `${n} balloon${n === 1 ? "" : "s"} added.` : "Every part of this view has its balloon.");
  }

  // ---------------------------------------------------------------- input

  private down(ev: PointerEvent): void {
    closeMenus();
    const r = this.canvas.getBoundingClientRect(), sx = ev.clientX - r.left, sy = ev.clientY - r.top;
    const [x, y] = this.toMm(sx, sy);
    const base = { id: "", x0: x, y0: y, dx: 0, dy: 0, moved: false, sx, sy, ox: this.view.ox, oy: this.view.oy };
    if (ev.button === 1 || (ev.button === 0 && (ev.shiftKey || ev.altKey) && !this.tool)) { this.drag = { ...base, pan: true }; this.canvas.setPointerCapture(ev.pointerId); return; }
    if (ev.button === 2) { if (this.tool) { this.setTool(null); return; } const hit = this.hitAt(x, y); if (hit) { this.sel = hit.id; this.renderAll(); } this.contextMenu(ev.clientX, ev.clientY); return; }
    if (ev.button !== 0) return;
    if (this.tool) { void this.place(x, y); return; }
    const hit = this.hitAt(x, y);
    this.sel = hit ? hit.id : ""; this.renderTree(); this.renderProps(); this.renderToolbar(); this.paint();
    if (hit && this.canEdit) { this.drag = { ...base, id: hit.id }; this.canvas.setPointerCapture(ev.pointerId); }
    else if (!hit) { this.drag = { ...base, pan: true }; this.canvas.setPointerCapture(ev.pointerId); }
  }
  private move(ev: PointerEvent): void {
    const r = this.canvas.getBoundingClientRect(), sx = ev.clientX - r.left, sy = ev.clientY - r.top;
    this.mouse = [sx, sy];
    const [x, y] = this.toMm(sx, sy), dg = this.drag;
    if (dg && dg.pan) { this.view.ox = dg.ox + sx - dg.sx; this.view.oy = dg.oy + sy - dg.sy; if (Math.abs(sx - dg.sx) + Math.abs(sy - dg.sy) > 2) dg.moved = true; this.paint(); return; }
    if (dg) {
      const snap = (v: number): number => Math.round(v * 2) / 2;
      dg.dx = snap(x - dg.x0); dg.dy = snap(y - dg.y0);
      if (Math.abs(dg.dx) + Math.abs(dg.dy) > 0) dg.moved = true;
      this.paint(); this.renderStatus(x, y); return;
    }
    const t = this.tool;
    if (t) {
      const wants = t.id === "dim" || t.id === "center" || ((t.id === "note" || t.id === "callout" || t.id === "aux" || t.id === "gdt" || t.id === "datum") && !t.a);
      const pk = wants && !(t.id === "dim" && t.b) ? this.pick(x, y, t.id !== "callout" && t.id !== "aux") : null;
      this.snap = pk && !(t.a && JSON.stringify(t.a.attach) === JSON.stringify(pk.attach)) ? pk : null;
      this.paint(); this.renderStatus(x, y); return;
    }
    const hit = this.hitAt(x, y), hv = hit ? hit.id : "";
    if (hv !== this.hover) { this.hover = hv; this.canvas.style.cursor = hv && this.canEdit ? "move" : ""; this.paint(); }
    this.renderStatus(x, y);
  }
  private up(): void {
    const dg = this.drag; this.drag = null;
    const d = this.doc;
    if (!dg || dg.pan || !dg.moved || !d) { this.paint(); return; }
    const it = d.items.get(dg.id); if (!it) { this.paint(); return; }
    if (it.type === "model_dim") {
      const view = d.items.get(F.strOf(it.view)), g = view && this.shown ? this.shown.views[view.id] : undefined;
      const m = g ? measure(g, F.strOf(it.kind, "linear"), it.a as MF.Attach, it.b as MF.Attach | undefined, F.strOf(it.direction, "horizontal")) : null;
      const [x, y] = this.toMm(this.mouse[0], this.mouse[1]);
      const props = this.shown && m && typeof m !== "string" ? O.dimensionMoved(d, this.shown, it, [x, y], m) : null;
      if (props) this.setProps(it.id, props);
    } else this.commit(O.moveChanges(d, dg.id, dg.dx, dg.dy));
    this.paint();
  }
  private wheel(ev: WheelEvent): void {
    ev.preventDefault();
    const r = this.canvas.getBoundingClientRect();
    if (ev.ctrlKey || ev.metaKey || Math.abs(ev.deltaY) >= Math.abs(ev.deltaX)) this.zoom(Math.pow(1.0018, -ev.deltaY), [ev.clientX - r.left, ev.clientY - r.top]);
    else { this.view.ox -= ev.deltaX; this.paint(); }
  }
  private onKey(ev: KeyboardEvent): void {
    if (this.closed || !this.root.isConnected || this.root.offsetParent === null || document.querySelector(".kd-overlay")) return;
    const t = ev.target as HTMLElement | null; if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "K-SELECT" || t.isContentEditable)) return;
    const mod = ev.ctrlKey || ev.metaKey, k = ev.key.toLowerCase(); let run: (() => void) | null = null;
    if (k === "escape") run = () => { if (this.tool) this.setTool(null); else { this.sel = ""; this.renderAll(); } };
    else if (!mod && (k === "delete" || k === "backspace")) run = () => this.deleteSelected();
    else if (mod && k === "z" && !ev.shiftKey) run = () => { this.session.undo(); };
    else if (mod && (k === "y" || (k === "z" && ev.shiftKey))) run = () => { this.session.redo(); };
    else if (!mod && k === "home") run = () => this.fit();
    else if (!mod && (k === "+" || k === "=")) run = () => this.zoom(1.25);
    else if (!mod && (k === "-" || k === "_")) run = () => this.zoom(0.8);
    else if (!mod && k === "d") run = () => this.startTool("dim");
    else if (!mod && k === "n") run = () => this.startTool("note");
    else if (!mod && k.startsWith("arrow") && this.sel && this.canEdit) { const step = ev.shiftKey ? 10 : 1, dx = k === "arrowleft" ? -step : k === "arrowright" ? step : 0, dy = k === "arrowup" ? -step : k === "arrowdown" ? step : 0; run = () => { const d = this.doc; if (d) this.commit(O.moveChanges(d, this.sel, dx, dy)); }; }
    if (!run) return;
    ev.preventDefault(); ev.stopPropagation(); run();
  }
  private contextMenu(x: number, y: number): void {
    const it = this.item(this.sel), isView = !!it && MF.isViewType(it.type), ed = this.canEdit;
    showMenu(x, y, [
      { label: "Properties", run: () => { const inp = this.props.querySelector<HTMLElement>("input,k-select"); if (inp) inp.focus(); }, enabled: () => !!it },
      { label: "Delete", key: "Del", icon: "trash", run: () => this.deleteSelected(), enabled: () => !!it && it.type !== "drawing" && ed },
      { sep: true },
      { label: "Projected View", icon: TOOL_ICON.projected, run: () => this.startTool("projected"), enabled: () => isView && ed },
      { label: "Centre Marks on Every Hole", icon: TOOL_ICON.center, run: () => this.centerMarks(), enabled: () => isView && ed },
      { label: "Balloons on Every Part", run: () => this.balloons(), enabled: () => isView && ed },
      { label: "Hole Table of This View", icon: TOOL_ICON.holes, run: () => this.startTool("holes"), enabled: () => isView && ed },
      { label: "Auxiliary View", icon: TOOL_ICON.aux, run: () => this.startTool("aux"), enabled: () => isView && ed },
      { label: "Add Revision...", icon: TOOL_ICON.revisions, run: () => void this.addRevision(), enabled: () => !!it && it.type === "revision_table" && ed },
      { sep: true },
      { label: "Zoom to Fit", key: "Home", icon: "zoom_fit_in_page", run: () => this.fit() },
    ]);
  }

  // ---------------------------------------------------------------- export

  private exportAs(kind: "pdf" | "svg" | "dxf"): void {
    const d = this.doc; if (!d || !this.fab || !this.fctx) return;
    const name = stem(this.ctx.doc.path), data = this.shown || undefined;
    if (this.building.size) this.ctx.toast("Some views are still being drawn: the file holds them as they are now.", 4000);
    try {
      if (kind === "pdf") { saveFile(`${name}.pdf`, this.fab.drawingPdf(this.fctx, d, { mech: data }), "application/pdf"); this.ctx.toast(`Drawing exported: ${name}.pdf`); return; }
      const r = this.fab.drawing(this.fctx, d, { sheet: this.sheet, mech: data }) as RDrawing, i = r.sheets.findIndex((s) => s.id === this.sheet);
      if (i < 0) return;
      const sheets = F.sheetsOf(d), file = `${name}${sheets.length > 1 ? "-" + r.sheets[i].name.replace(/[^\w.-]+/g, "_") : ""}.${kind}`;
      if (kind === "svg") saveFile(file, this.fab.writeSvg(r.pages[i]), "image/svg+xml");
      else saveFile(file, this.fab.writeDxf([{ name: "0", color: "#000000", page: r.pages[i] }], { polygonMode: false }), "application/dxf");
      this.ctx.toast(`Sheet exported: ${file}`);
    } catch (e) { this.ctx.toast(`The file could not be written: ${e instanceof Error ? e.message : String(e)}`, 6000); }
  }

  // ---------------------------------------------------------------- chrome

  private schedule(): void { if (this.frameReq || this.closed) return; this.frameReq = requestAnimationFrame(() => { this.frameReq = 0; this.renderAll(); }); }
  private renderAll(): void {
    if (this.closed) return;
    this.buildMenubar(); this.renderToolbar(); this.renderTabs(); this.renderTree(); this.renderProps(); this.renderStatus(); this.renderEmpty(); this.paint();
  }
  private viewEntries(): MenuEntry[] {
    return ["front", "top", "right", "left", "back", "bottom", "iso", "dimetric", "trimetric"].map((o) => ({ label: `${ORIENT_TITLE[o]} View`, icon: o === "iso" || o === "dimetric" || o === "trimetric" ? "three_d" : `axis3d_${o}`, run: () => this.startTool("view", { orientation: o }), enabled: () => this.canEdit && !!this.modelRef(), check: () => !!this.tool && this.tool.id === "view" && this.tool.orientation === o }));
  }
  private menus(): [string, MenuEntry[]][] {
    const has = (): boolean => !!this.doc, ed = (): boolean => !!this.doc && this.canEdit;
    const ref = this.modelRef(), isView = (): boolean => { const it = this.item(this.sel); return !!it && MF.isViewType(it.type); };
    const tool = (id: ToolId, label = TOOL_TITLE[id], key?: string): MenuEntry => ({ label, icon: TOOL_ICON[id], key, run: () => this.startTool(id), enabled: ed, check: () => !!this.tool && this.tool.id === id });
    return [
      ["File", [
        { label: "Title Block...", icon: "sheetset", run: () => void this.editTitleBlock(), enabled: ed },
        { sep: true },
        { label: "Export PDF...", icon: "plot", run: () => this.exportAs("pdf"), enabled: has },
        { label: "Export Sheet as SVG...", icon: "export_svg", run: () => this.exportAs("svg"), enabled: has },
        { label: "Export Sheet as DXF...", icon: "export_file", run: () => this.exportAs("dxf"), enabled: has },
        { sep: true },
        { label: ref ? `Open ${stem(ref.path || "") || (ref.kind === "assembly" ? "the Assembly" : "the Part Studio")}` : "Open the Model", icon: "export3d", run: () => { if (ref) this.ctx.openDoc(ref.docId); }, enabled: () => !!ref },
      ]],
      ["Edit", [
        { label: "Undo", icon: "undo", key: "Ctrl+Z", run: () => { this.session.undo(); }, enabled: () => this.session.canUndo },
        { label: "Redo", icon: "redo", key: "Ctrl+Y", run: () => { this.session.redo(); }, enabled: () => this.session.canRedo },
        { sep: true },
        { label: "Delete", icon: "trash", key: "Del", run: () => this.deleteSelected(), enabled: () => { const it = this.item(this.sel); return !!it && it.type !== "drawing" && this.canEdit; } },
      ]],
      ["View", [
        { label: "Zoom In", icon: "zoom_in", key: "+", run: () => this.zoom(1.25), enabled: has },
        { label: "Zoom Out", icon: "zoom_out", key: "-", run: () => this.zoom(0.8), enabled: has },
        { label: "Zoom to Fit", icon: "zoom_fit_in_page", key: "Home", run: () => this.fit(), enabled: has },
        { sep: true },
        { label: "Redraw from the Model", icon: "refresh", run: () => { this.cache.clear(); this.regen(0); }, enabled: has },
      ]],
      ["Place", [
        { label: "Model View", icon: TOOL_ICON.view, sub: this.viewEntries(), enabled: () => ed() && !!ref },
        tool("projected"), tool("section"), tool("detail"), tool("aux"),
        { sep: true },
        tool("dim", "Dimension", "D"), tool("note", "Note", "N"), tool("center"), tool("callout"),
        { label: "Centre Marks on Every Hole", run: () => this.centerMarks(), enabled: () => ed() && isView() },
        tool("gdt"), tool("datum"),
        { sep: true },
        { ...tool("bom"), enabled: () => ed() && !!ref && ref.kind === "assembly" },
        { label: "Balloons on Every Part", run: () => this.balloons(), enabled: () => ed() && isView() && !!ref && ref.kind === "assembly" },
        tool("holes"), tool("revisions"),
        { label: "Add Revision...", icon: TOOL_ICON.revisions, run: () => void this.addRevision(), enabled: () => { const it = this.item(this.sel); return ed() && !!it && it.type === "revision_table"; } },
        { ...tool("cutlist"), enabled: () => ed() && !!ref && ref.kind === "part" }, tool("bends"),
      ]],
      ["Sheet", [
        { label: "Add Sheet...", icon: "add_hierarchical_subsheet", run: () => void this.addSheet(), enabled: ed },
        { label: "Delete Sheet...", run: () => void this.deleteSheet(this.sheet), enabled: () => ed() && F.sheetsOf(this.doc!).length > 1 },
        { label: "Sheet Properties", icon: "sheetset", run: () => { this.sel = this.sheet; this.renderAll(); }, enabled: has },
      ]],
    ];
  }
  /** Tell the others which sheet this person is on and what they have selected (only when it changed). */
  private sendPresence(): void {
    const key = `${this.sheet}|${this.sel}`;
    if (key === this.presenceSent || this.status.state !== "live") return;
    this.presenceSent = key;
    this.session.setPresence({ sheet: this.sheet, sel: this.sel });
  }
  /** Who else is in the drawing: a chip each at the right of the menu bar; a click goes to the sheet and the item they have selected. */
  private renderPeers(): void {
    const el = this.peersEl; el.innerHTML = "";
    const d = this.doc;
    el.setAttribute("data-peers", String(this.peers.length));
    for (const p of this.peers) {
      const name = p.name || p.login || "Someone";
      const st = p.state && typeof p.state === "object" && !Array.isArray(p.state) ? (p.state as JsonObject) : null;
      const sheet = st && typeof st.sheet === "string" && d ? d.items.get(st.sheet) : undefined;
      const it = st && typeof st.sel === "string" && d ? d.items.get(st.sel) : undefined;
      const where = sheet ? ` · on ${F.strOf(sheet.name, "a sheet")}${it && it.id !== sheet.id ? `, ${F.strOf(it.name, TITLES.get(it.type) || it.type)}` : ""}` : "";
      const chip = h("button", { class: "mdw-peer", "data-peer": p.clientId, title: `${name}${p.client === "mcp" ? " (assistant)" : ""}${where}` },
        h("span", { class: "dot", style: `background:${p.color}` }), h("span", { class: "nm" }, name.split(/\s+/)[0]));
      chip.addEventListener("click", () => {
        if (!sheet) return;
        if (sheet.id !== this.sheet) { this.sheet = sheet.id; this.fitted = ""; }
        this.sel = it ? it.id : ""; this.draw();
      });
      el.append(chip);
    }
  }
  private buildMenubar(): void {
    this.menubar.innerHTML = "";
    for (const [title] of this.menus()) {
      const b = h("div", { class: "se-mb", "data-menu": title }, title);
      b.addEventListener("click", (ev) => { ev.stopPropagation(); const r = b.getBoundingClientRect(); b.classList.add("open"); showMenu(r.left, r.bottom, this.menus().find((m) => m[0] === title)![1], 0, { row: r, below: true } as never); });
      this.menubar.append(b);
    }
    this.menubar.append(h("span", { class: "sp" }), this.peersEl);
    this.renderPeers();
  }
  private renderToolbar(): void {
    const tb = this.toolbar; tb.innerHTML = "";
    const btn = (icon: string, title: string, run: () => void, on = true, active = false, key = ""): HTMLButtonElement => { const b = bitmapButton(icon, title, () => run(), { size: 22, disabled: !on, cls: "se-btn" + (active ? " on" : "") }); if (key) b.dataset.tool = key; return b; };
    const sep = (): HTMLElement => h("span", { class: "se-sep" });
    const has = !!this.doc, ed = has && this.canEdit, ref = this.modelRef(), t = this.tool, asm = !!ref && ref.kind === "assembly";
    const is = (id: ToolId): boolean => !!t && t.id === id;
    const tool = (id: ToolId, tip: string, on = ed): HTMLButtonElement => btn(TOOL_ICON[id], `${TOOL_TITLE[id]}\n${tip}`, () => this.startTool(id), on, is(id), id);
    const view = btn(TOOL_ICON.view, "Model View\nThe model seen from the front, top, right, isometric… Choose which, then click where it goes.", () => { const r = view.getBoundingClientRect(); showMenu(r.left, r.bottom, this.viewEntries(), 0, { row: r, below: true } as never); }, ed && !!ref, is("view"), "view");
    tb.append(
      btn("plot", "Export PDF", () => this.exportAs("pdf"), has, false, "pdf"), btn("export_svg", "Export this sheet as SVG", () => this.exportAs("svg"), has, false, "svg"), btn("export_file", "Export this sheet as DXF", () => this.exportAs("dxf"), has, false, "dxf"),
      sep(),
      btn("undo", "Undo (Ctrl+Z)", () => { this.session.undo(); }, this.session.canUndo, false, "undo"), btn("redo", "Redo (Ctrl+Y)", () => { this.session.redo(); }, this.session.canRedo, false, "redo"),
      sep(),
      btn("zoom_in", "Zoom In (+)", () => this.zoom(1.25), has), btn("zoom_out", "Zoom Out (-)", () => this.zoom(0.8), has), btn("zoom_fit_in_page", "Zoom to Fit (Home)", () => this.fit(), has), btn("refresh", "Redraw from the model", () => { this.cache.clear(); this.regen(0); }, has),
      sep(),
      btn("cursor", "Select (Esc)", () => this.setTool(null), has, !t, "select"),
      view,
      tool("projected", "The model seen from beside a view, kept in line with it. Select a view, then click on the side to look from."),
      tool("section", "The model cut along a line of a view: click the two ends of the cut line."),
      tool("detail", "A circle of a view, enlarged: click its middle, then its size."),
      tool("aux", "The model seen square to a slanted edge of a view: click the edge, then where the view goes."),
      sep(),
      tool("dim", "A length, a distance, an angle, a radius or a diameter read from the model (D). Click an edge or a circle, or two points, then where the number goes."),
      tool("note", "Text with an arrow to the model (N). Click what it points to, then where the text goes."),
      tool("center", "The cross at the middle of a circle or a hole."),
      tool("callout", "A hole's diameter, depth and thread, read from the model. Click a hole, then where the text goes."),
      tool("gdt", "A geometric tolerance: symbol, tolerance and datums. Click what it is on (or an empty place), then where the frame goes; set it in the properties."),
      tool("datum", "A datum letter on an edge or a face. Click it, then where the letter goes."),
      sep(),
      tool("bom", asm ? "The assembly's parts with item numbers. Click where it goes." : "A parts list is of an assembly: this drawing is of a part studio.", ed && asm),
      btn("add_circle", "Balloons\nAn item number of the parts list on every part of the selected view.", () => this.balloons(), ed && asm, false, "balloons"),
      tool("holes", "Every hole of a view with X, Y and size. Select a view, then click where the table goes."),
      tool("bends", "The bends of a sheet metal flat pattern: direction, angle, radius. Select the flat view, then click where the table goes."),
      tool("cutlist", ref && ref.kind === "part" ? "The frame members of the part studio: profile, length and end angles. Click where it goes." : "A cut list is of a part studio's frame: this drawing is of an assembly.", ed && !!ref && ref.kind === "part"),
      tool("revisions", "The drawing's revisions: what changed, when and by whom. Click where it goes; add rows from its right-click menu."),
      sep(),
      btn("sheetset", "Title Block", () => void this.editTitleBlock(), ed, false, "title"), btn("add_hierarchical_subsheet", "Add Sheet", () => void this.addSheet(), ed), btn("trash", "Delete (Del)", () => this.deleteSelected(), ed && !!this.item(this.sel) && this.sel !== F.DRAWING_ITEM_ID, false, "delete"),
    );
  }
  private renderTabs(): void {
    this.tabs.innerHTML = ""; const d = this.doc; if (!d) return;
    for (const s of F.sheetsOf(d)) {
      const tab = h("div", { class: "se-tab" + (s.id === this.sheet ? " cur" : ""), "data-sheet": s.id, title: `${s.paper}${s.portrait ? " portrait" : ""}` }, s.name);
      tab.addEventListener("click", () => { if (this.sheet === s.id) return; this.sheet = s.id; this.sel = ""; this.fitted = ""; this.setTool(null); this.draw(); });
      tab.addEventListener("dblclick", () => { this.sel = s.id; this.renderAll(); });
      this.tabs.append(tab);
    }
    if (this.canEdit) { const add = h("div", { class: "se-tab add", title: "Add a sheet", "data-add-sheet": "" }, "+"); add.addEventListener("click", () => void this.addSheet()); this.tabs.append(add); }
  }
  private renderTree(): void {
    const t = this.tree; t.innerHTML = ""; const d = this.doc;
    const list = h("div", { class: "se-list" });
    t.append(h("div", { class: "se-sfcap" }, stem(this.ctx.doc.path)), list);
    if (!d) return;
    const row = (cls: string, label: string, ds: string, id: string, problem = "", busy = false): HTMLElement => {
      const r = h("div", { class: `se-row ${cls}${this.sel === id ? " cur" : ""}`, "data-id": id }, h("span", { class: "nm" }, label), ds ? h("span", { class: "ds" }, ds) : null, busy ? h("span", { class: "busy", title: "Being drawn from the model" }, h("span", { class: "spinner" })) : problem ? h("span", { class: "warn", title: problem }, "⚠") : null);
      r.addEventListener("click", () => { const it = d.items.get(id), sh = it ? (it.type === "sheet" ? id : F.sheetOf(d, it)) : ""; this.sel = id; if (sh && sh !== this.sheet) { this.sheet = sh; this.fitted = ""; this.draw(); } else this.renderAll(); });
      return r;
    };
    list.append(row("", "Title block", F.strOf(F.settingsOf(d).title), F.DRAWING_ITEM_ID));
    for (const s of F.sheetsOf(d)) {
      list.append(row("sheet", s.name, s.paper, s.id));
      for (const o of F.objectsOn(d, s.id)) {
        const ro = this.obj(o.id), title = TITLES.get(o.type) || o.type;
        list.append(row("obj", F.strOf(o.name, title), F.strOf(o.name) ? title : "", o.id, s.id === this.sheet ? this.problemOf(ro) : "", this.building.has(o.id)));
      }
    }
  }

  private fieldsFor(it: Item, d: ItemDoc): Field[] {
    const base: Field[] = [{ key: "name", label: "Name", kind: "text" }];
    const pos: Field[] = [{ key: "x", label: "X (mm)", kind: "num" }, { key: "y", label: "Y (mm)", kind: "num" }];
    const lines: Field[] = [{ key: "hidden", label: "Hidden lines", kind: "check", group: "View" }, { key: "tangent", label: "Tangent edges", kind: "check", group: "View", on: true }, { key: "label", label: "Label", kind: "text", group: "View" }, { key: "showScale", label: "Show scale", kind: "check", group: "View", on: true }];
    const scale: Field = { key: "scale", label: "Scale", kind: "select", options: SCALE_OPTS, group: "View" };
    const views: [string, string][] = MF.viewOrder(d).map((v) => [v.id, F.strOf(v.name, v.id)]);
    switch (it.type) {
      case "drawing": return [{ key: "title", label: "Title", kind: "text" }, { key: "revision", label: "Revision", kind: "text" }, { key: "company", label: "Company", kind: "text" }, { key: "drawnBy", label: "Drawn by", kind: "text" }, { key: "checkedBy", label: "Checked by", kind: "text" }, { key: "date", label: "Date", kind: "text" },
        { key: "projection", label: "Projection", kind: "select", options: [["third", "Third angle"], ["first", "First angle"]], group: "Drawing" }, { key: "units", label: "Units", kind: "select", options: [["mm", "Millimetres"], ["inch", "Inches"]], group: "Drawing" }];
      case "sheet": return [{ key: "name", label: "Name", kind: "text" }, { key: "paper", label: "Paper", kind: "select", options: F.PAPER_NAMES.map((p) => [p, p]) }, { key: "portrait", label: "Portrait", kind: "check" }];
      case "model_view": return [...base, ...pos, { key: "orientation", label: "Seen from", kind: "select", options: Object.entries(ORIENT_TITLE), group: "View" }, scale, ...lines];
      case "projected_view": return [...base, ...pos, { key: "direction", label: "Side", kind: "select", options: [["right", "Right"], ["left", "Left"], ["up", "Above"], ["down", "Below"]], group: "View" }, ...lines];
      case "model_section": return [...base, ...pos, { key: "letter", label: "Letter", kind: "text", group: "Section" }, { key: "flip", label: "Look the other way", kind: "check", group: "Section" }, scale, ...lines];
      case "model_detail": return [...base, ...pos, { key: "letter", label: "Letter", kind: "text", group: "Detail" }, { key: "radius", label: "Radius (mm)", kind: "num", group: "Detail" }, scale, { key: "label", label: "Label", kind: "text", group: "View" }];
      case "aux_view": return [...base, ...pos, { key: "flip", label: "Look the other way", kind: "check", group: "View" }, scale, ...lines];
      case "model_dim": return [...base, { key: "kind", label: "Measures", kind: "select", options: [["linear", "Length (level or upright)"], ["aligned", "Length (aligned)"], ["angular", "Angle"], ["radius", "Radius"], ["diameter", "Diameter"]], group: "Dimension" },
        { key: "direction", label: "Direction", kind: "select", options: [["horizontal", "Across"], ["vertical", "Up and down"]], group: "Dimension" }, { key: "offset", label: "Offset (mm)", kind: "num", group: "Dimension" }, { key: "precision", label: "Decimals", kind: "num", group: "Dimension" },
        { key: "tol", label: "Tolerance ±", kind: "num", group: "Dimension" }, { key: "prefix", label: "Prefix", kind: "text", group: "Dimension" }, { key: "suffix", label: "Suffix", kind: "text", group: "Dimension" }, { key: "text", label: "Text instead", kind: "text", group: "Dimension" }];
      case "leader_note": return [...base, ...pos, { key: "text", label: "Text", kind: "long", group: "Note" }, { key: "size", label: "Text size (mm)", kind: "num", group: "Note" }];
      case "hole_callout": return [...base, ...pos, { key: "text", label: "Text instead", kind: "text", group: "Callout" }, { key: "precision", label: "Decimals", kind: "num", group: "Callout" }];
      case "center_mark": return [...base, { key: "size", label: "Size (mm)", kind: "num", group: "Centre mark" }];
      case "balloon": return [...base, ...pos];
      case "datum_tag": return [...base, ...pos, { key: "letter", label: "Letter", kind: "text" }];
      case "gdt_frame": return [...base, ...pos, { key: "symbol", label: "Symbol", kind: "select", options: MF.GDT_SYMBOLS.map((s) => [s, s.replace(/_/g, " ")]) }, { key: "tolerance", label: "Tolerance", kind: "text" }, { key: "datums", label: "Datums", kind: "list" }];
      case "model_bom": return [...base, ...pos, { key: "title", label: "Title", kind: "text", group: "Table" }, { key: "columns", label: "Columns", kind: "list", group: "Table" }, { key: "w", label: "Width (mm)", kind: "num", group: "Table" }];
      case "hole_table": case "bend_table": return [...base, ...pos, { key: "view", label: "View", kind: "select", options: views, group: "Table" }, { key: "title", label: "Title", kind: "text", group: "Table" }, { key: "w", label: "Width (mm)", kind: "num", group: "Table" }];
      case "revision_table": case "cut_list": return [...base, ...pos, { key: "title", label: "Title", kind: "text", group: "Table" }, { key: "w", label: "Width (mm)", kind: "num", group: "Table" }];
      case "text": return [...base, ...pos, { key: "text", label: "Text", kind: "text", group: "Text" }, { key: "size", label: "Size (mm)", kind: "num", group: "Text" }];
      case "notes": return [...base, ...pos, { key: "title", label: "Title", kind: "text", group: "Notes" }, { key: "w", label: "Width (mm)", kind: "num", group: "Notes" }];
    }
    return [...base, ...pos];
  }
  private renderProps(): void {
    const p = this.props; p.innerHTML = ""; const d = this.doc; if (!d) return;
    const id = this.sel || F.DRAWING_ITEM_ID;
    const it = d.items.get(id) || (id === F.DRAWING_ITEM_ID ? F.settingsOf(d) : undefined);
    if (!it) return;
    const kind = TITLES.get(it.type) || it.type;
    p.append(h("div", { class: "se-pcap" }, it.type === "drawing" ? "Title block" : it.type === "sheet" ? `Sheet: ${F.strOf(it.name)}` : `${kind}: ${F.strOf(it.name)}`));
    const ro = this.obj(it.id), problem = this.problemOf(ro);
    if (problem) p.append(h("div", { class: "mdw-prob" }, problem));
    const grid = h("div", { class: "se-pgrid" }); p.append(grid);
    const editable = this.canEdit;
    const text = (f: Field): string => {
      const v = it[f.key];
      if (f.key === "tol") { const t = v && typeof v === "object" && !Array.isArray(v) ? (v as JsonObject) : null; return t && typeof t.plus === "number" ? String(t.plus) : ""; }
      if (f.kind === "list") return Array.isArray(v) ? v.map((x) => String(x)).join(", ") : "";
      if (f.key === "scale" && typeof v !== "number") { const tf = this.shown ? viewTf(d, it, this.shown) : null; return tf ? String(tf.k) : ""; }
      return v === undefined || v === null ? "" : typeof v === "number" ? String(+v.toFixed(4)) : String(v);
    };
    const save = (f: Field, raw: string): void => {
      const s = raw.trim(); let v: Json | undefined;
      if (f.key === "tol") { const n = Number(s); v = s && Number.isFinite(n) && n > 0 ? { type: "sym", plus: n } : undefined; }
      else if (f.kind === "num" || f.key === "scale") { if (!s) v = undefined; else { const n = Number(s); if (!Number.isFinite(n)) { this.ctx.toast(`${f.label}: a number`); this.renderProps(); return; } v = n; } }
      else if (f.kind === "list") v = s ? s.split(/\s*,\s*/).filter(Boolean) : undefined;
      else v = f.kind === "long" ? raw : s;
      if ((f.key === "name" || f.key === "letter") && !s) { this.renderProps(); return; }
      this.setProps(it.id, { [f.key]: v });
    };
    let group = "";
    for (const f of this.fieldsFor(it, d)) {
      if (f.key === "direction" && it.type === "model_dim" && F.strOf(it.kind, "linear") !== "linear") continue;
      if (f.group && f.group !== group) { group = f.group; grid.append(h("div", { class: "se-pgroup" }, h("span", { class: "nm" }, group))); }
      const v = h("div", { class: "v" });
      if (f.kind === "check") {
        const cb = h("input", { type: "checkbox" }) as HTMLInputElement; cb.checked = f.on ? it[f.key] !== false : it[f.key] === true; cb.disabled = !editable;
        cb.addEventListener("change", () => this.setProps(it.id, { [f.key]: cb.checked })); v.append(h("span", { class: "cb" }, cb));
      } else if (f.kind === "select") {
        const sel = createSelect(); for (const [val, label] of f.options || []) { const o = document.createElement("option"); o.value = val; o.textContent = label; sel.append(o); }
        const cur = text(f); if (cur && !(f.options || []).some((o) => o[0] === cur)) { const o = document.createElement("option"); o.value = cur; o.textContent = f.key === "scale" ? F.scaleText(Number(cur)) : cur; sel.append(o); }
        sel.value = cur || (f.options && f.options[0] ? f.options[0][0] : ""); (sel as unknown as { disabled: boolean }).disabled = !editable || (f.key === "scale" && it.type === "projected_view");
        sel.addEventListener("change", () => save(f, sel.value)); v.append(sel);
      } else if (f.kind === "long") {
        const b = h("button", { class: "txt", type: "button", disabled: !editable }, "Edit...") as HTMLButtonElement;
        b.addEventListener("click", async () => { const got = await promptFields(f.label, [{ key: "v", label: f.label, initial: F.strOf(it[f.key]), multiline: true }], 420); if (got) save(f, got.v); });
        v.append(h("span", { style: "padding:0 4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1" }, F.strOf(it[f.key]).split("\n")[0]), b);
      } else {
        const inp = h("input", { type: "text", value: text(f), "data-field": f.key }) as HTMLInputElement; inp.disabled = !editable;
        inp.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); inp.blur(); } else if (ev.key === "Escape") { inp.value = text(f); inp.blur(); } });
        inp.addEventListener("change", () => save(f, inp.value)); v.append(inp);
      }
      grid.append(h("div", { class: "se-prow" + (editable ? "" : " ro") }, h("div", { class: "k", title: f.label }, f.label), v));
    }
    // what the model says about the object, read-only
    const facts = ro && ro.facts ? Object.entries(ro.facts).filter(([k, val]) => k !== "dangling" && k !== "holes" || typeof val === "number") : [];
    if (it.type === "drawing") { const ref = this.modelRef(); if (ref) facts.unshift(["drawing_of", ref.path || ref.docId]); }
    if (facts.length) {
      grid.append(h("div", { class: "se-pgroup" }, h("span", { class: "nm" }, "From the model")));
      for (const [k, val] of facts) grid.append(h("div", { class: "se-prow ro" }, h("div", { class: "k" }, k.replace(/_/g, " ")), h("div", { class: "v" }, h("span", { style: "padding:0 4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" }, Array.isArray(val) ? val.map((x) => (typeof x === "number" ? +x.toFixed(3) : typeof x === "object" ? "…" : x)).join(", ") : typeof val === "number" ? String(+val.toFixed(4)) : String(val)))));
    }
  }
  private renderStatus(x?: number, y?: number): void {
    const st = this.statusBar; st.innerHTML = "";
    const conn = `${this.status.state === "live" ? "Live" : this.status.text}${this.status.state === "live" && !this.status.canEdit ? " (view only)" : ""}`;
    const ref = this.modelRef(), probs = this.problems(), act = this.models.activity;
    const from = !ref ? "" : this.building.size ? `Drawing ${this.building.size} view${this.building.size === 1 ? "" : "s"} from ${stem(ref.path || "the model")}…` : act.failure ? act.failure : `Drawn from ${stem(ref.path || "the model")}, live`;
    st.append(
      h("span", null, conn),
      h("span", { "data-model-state": this.building.size ? "building" : "ready" }, from),
      h("span", { style: "color:var(--warn)", title: probs.join("\n"), "data-problems": String(probs.length) }, probs.length ? `⚠ ${probs.length} problem${probs.length === 1 ? "" : "s"}` : ""),
      h("span", { class: "sp" }, this.hint()),
      h("span", null, x !== undefined && y !== undefined ? `X ${x.toFixed(2)}  Y ${y.toFixed(2)} mm` : ""),
      h("span", null, `Z ${(this.view.s / 3.78 * 100).toFixed(0)}%`),
    );
  }
  private renderEmpty(): void {
    const e = this.empty; e.innerHTML = "";
    const d = this.doc;
    if (!d) { e.append(h("div", null, this.status.state === "error" ? `The drawing could not be opened: ${this.status.text}` : "Opening the drawing…")); return; }
    if (!this.fab) { e.append(h("div", null, "Loading the page writers…")); return; }
    if (!this.modelRef() && !MF.viewOrder(d).length) e.append(h("div", { class: "mdw-card" }, h("h3", null, "This drawing shows no model yet"), h("p", null, "A drawing is made of a part studio or an assembly: open one and choose Create drawing, or use + in the tab bar and pick what the drawing is of.")));
  }
}

export function openModelDrawingEditor(ctx: DocumentHostContext): ModelDrawingEditor { return new ModelDrawingEditor(ctx); }
