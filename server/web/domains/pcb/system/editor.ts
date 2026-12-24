// system/editor.ts — the System Editor (a `.jsys`) and the Harness Editor (a `.jhar`): document editors the app shell
// opens in their own tabs (web/platform/documents/host.ts), built like KiCad's other frames here (the symbol editor,
// the Drawing Editor): a menu bar and a toolbar, the tree of what is in the document on the left, the view in the
// middle with its tabs, the properties of the selection on the right, the messages of the checks along the bottom.
//
// Both documents are opened over the collaboration socket like every document (an ItemDocSession: two people see each
// other's edits, undo is per person); every edit is system/ops.ts, so an edit here is the same as the MCP tools' one.
// The boards are read live (the mechanical domain's BoardSource joins each board document, read-only), so the system's
// checks, nets and views follow the boards as people edit them.  The pictures are fab/system-drawing.ts and
// fab/harness-drawing.ts (in fab.js, loaded on first use).
import { h, confirmBox, promptText, select, textInput, form } from "../dialogs/dom";
import { closeMenus, ensureStyle, showMenu, type MenuEntry } from "../symedit/ui";
import { bitmapButton } from "../../../shared/components/kicon-dom";
import { ItemDocSession, type SessionStatus } from "../../../shared/itemdoc/sync";
import type { ItemChange, ItemDoc, JsonObject } from "../../../shared/itemdoc/itemdoc";
import { BoardSource } from "../../mechanical/board/source";
import type { DocumentHostContext } from "../../../platform/documents/host";
import { systemBoard, type BoardFacts } from "./boards";
import * as F from "./format";
import { analyseSystem, systemNetlistCsv, type SystemReport, type SystemMessage } from "./check";
import { checkHarness, harnessBom, harnessBomCsv, wireTable, wireTableCsv, pinList, type HarnessMessage } from "./harness";
import { EditError, harnessEdits, systemEdits, type Edit, type EditEnv } from "./ops";
import { pickDiagram, wiringDiagram } from "./diagram";
import { inside, toBoard, toSystem } from "./space";
import { linksOf } from "./format";

type Pt = [number, number];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fab = any;
const W = window as unknown as { KiCadFab?: Fab };

let fabLoading: Promise<Fab> | null = null;
/** fab.js: the plot writers and the system and harness pictures. */
export function loadFab(): Promise<Fab> {
  if (W.KiCadFab && W.KiCadFab.renderSystem) return Promise.resolve(W.KiCadFab);
  if (fabLoading) return fabLoading;
  fabLoading = new Promise((resolve, reject) => {
    const own = document.querySelector<HTMLScriptElement>('script[src*="/static/dist/system.js"]');
    const q = own ? (own.getAttribute("src") || "").split("?")[1] : "";
    const s = document.createElement("script"); s.src = "/static/dist/fab.js" + (q ? "?" + q : "");
    s.onload = () => (W.KiCadFab ? resolve(W.KiCadFab) : reject(new Error("fab.js did not register")));
    s.onerror = () => { fabLoading = null; reject(new Error("could not load fab.js")); };
    document.head.append(s);
  });
  return fabLoading;
}

function saveFile(name: string, data: Uint8Array | string, type: string): void {
  const blob = new Blob([data as BlobPart], { type }); const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
const stem = (p: string) => p.replace(/^.*\//, "").replace(/\.[^.]+$/, "");
const fmt = (v: number) => String(Math.round(v * 1000) / 1000);
const dark = () => document.documentElement.classList.contains("dark") || document.documentElement.dataset.theme === "dark" || matchMedia("(prefers-color-scheme: dark)").matches && document.documentElement.dataset.theme !== "light";

const CSS = `
.sy-root{position:absolute !important;inset:0;z-index:auto}
.sy-root .se-tree{width:240px}
.sy-root .se-side{width:300px}
.sy-root .se-canvas{background:var(--bench);cursor:default}
.sy-root .se-canvas canvas{position:absolute;inset:0;width:100%;height:100%;display:block}
.sy-root .se-canvas.wiring{cursor:crosshair}
.sy-root .sy-grp{padding:4px 6px 2px;color:var(--ink-3);font-weight:600;text-transform:none}
.sy-root .se-row{padding-left:14px}
.sy-root .se-row .ds{color:var(--ink-3);margin-left:auto;padding-left:8px}
.sy-root .se-row.cur .ds{color:inherit}
.sy-root .sy-bottom{flex:none;height:190px;display:flex;flex-direction:column;border-top:1px solid var(--line);background:var(--panel);min-height:0}
.sy-root .sy-bottom .se-tabs{min-height:24px}
.sy-root .sy-msgs{flex:1;overflow:auto;min-height:0}
.sy-root .sy-msg{display:flex;gap:8px;align-items:flex-start;padding:2px 8px;cursor:default;border-bottom:1px solid var(--line-2,var(--line))}
.sy-root .sy-msg:hover{background:var(--hover,rgba(127,127,127,.08))}
.sy-root .sy-msg .sev{flex:none;width:58px;font-weight:600}
.sy-root .sy-msg .sev.error{color:var(--err,#d33)} .sy-root .sy-msg .sev.warning{color:var(--warn,#c80)} .sy-root .sy-msg .sev.info{color:var(--ink-3)}
.sy-root .sy-msg.waived{opacity:.5}
.sy-root .sy-msg .t{flex:1;white-space:normal}
.sy-root .sy-msg button,.sy-root .sy-pbtn{height:18px;padding:0 8px;background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:3px;font:inherit;cursor:pointer}
.sy-root table.sy-t{border-collapse:collapse;width:100%;font-size:11px}
.sy-root table.sy-t th,.sy-root table.sy-t td{border-bottom:1px solid var(--line);padding:1px 6px;text-align:left;white-space:nowrap}
.sy-root table.sy-t th{position:sticky;top:0;background:var(--panel-2,var(--panel));font-weight:600}
.sy-root table.sy-t tr.bad td{color:var(--warn,#c80)} .sy-root table.sy-t tr.err td{color:var(--err,#d33)}
.sy-root .sy-pins{max-height:280px;overflow:auto;margin:4px 6px;border:1px solid var(--line)}
.sy-root .se-props .se-pgrid{flex:none;overflow:visible}
.sy-root .sy-actions{display:flex;flex-wrap:wrap;gap:4px;padding:6px}
.sy-root .sy-status .sp{flex:1}
`;
let styled = false;
function ensureCss(): void { ensureStyle(); if (styled) return; styled = true; document.head.append(h("style", { id: "system-editor-css" }, CSS)); }

/** A modal form: rows of [label, control], OK / Cancel; resolves true on OK. */
function dialog(title: string, rows: [string, HTMLElement][], width = 420, okLabel = "OK"): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (v: boolean) => { ov.remove(); resolve(v); };
    const ok = h("button", { class: "btn primary", onclick: () => done(true) }, okLabel), cancel = h("button", { class: "btn", onclick: () => done(false) }, "Cancel");
    const dlg = h("div", { class: "kd-dialog", style: `width:${width}px;min-width:0` }, h("div", { class: "kd-title" }, h("span", null, title)), h("div", { class: "kd-body" }, form(rows)), h("div", { class: "kd-foot" }, cancel, ok));
    const ov = h("div", { class: "kd-overlay kd-prompt", style: "z-index:70" }, dlg);
    ov.addEventListener("keydown", (ev) => { ev.stopPropagation(); if (ev.key === "Enter" && !(ev.target instanceof HTMLTextAreaElement)) { ev.preventDefault(); done(true); } else if (ev.key === "Escape") { ev.preventDefault(); done(false); } });
    document.body.append(ov); const first = dlg.querySelector<HTMLElement>("input,k-select"); if (first) first.focus();
  });
}

// ---------------------------------------------------------------- the frame both editors share

abstract class Frame {
  readonly root: HTMLElement; readonly menubar: HTMLElement; readonly toolbar: HTMLElement; readonly tree: HTMLElement; readonly tabs: HTMLElement;
  readonly canvasWrap: HTMLElement; readonly canvas: HTMLCanvasElement; readonly props: HTMLElement; readonly bottomTabs: HTMLElement; readonly bottomBody: HTMLElement; readonly status: HTMLElement; readonly empty: HTMLElement;
  readonly session: ItemDocSession;
  status_: SessionStatus = { state: "connecting", text: "connecting…", role: null, canEdit: false };
  sel = ""; tab = ""; bottomTab = "messages";
  view = { s: 4, ox: 40, oy: 40 }; fitted = false;
  fab: Fab | null = null;
  private keyHandler = (ev: KeyboardEvent) => this.onKey(ev);
  private ro: ResizeObserver | null = null;
  private frameReq = 0;

  constructor(readonly ctx: DocumentHostContext, kind: string) {
    ensureCss();
    this.root = h("div", { class: "se-root sy-root" });
    this.menubar = h("div", { class: "se-menubar" }); this.toolbar = h("div", { class: "se-tb" });
    this.tree = h("div", { class: "se-tree" }); this.props = h("div", { class: "se-props" });
    this.tabs = h("div", { class: "se-tabs" });
    this.canvas = h("canvas", { tabindex: "0" }) as HTMLCanvasElement; this.empty = h("div", { class: "se-empty" });
    this.canvasWrap = h("div", { class: "se-canvas" }, this.canvas, this.empty);
    this.bottomTabs = h("div", { class: "se-tabs" }); this.bottomBody = h("div", { class: "sy-msgs" });
    this.status = h("div", { class: "se-status sy-status" });
    this.root.append(this.menubar, this.toolbar, h("div", { class: "se-main" }, h("div", { class: "se-tree" }, this.tree), h("div", { class: "se-centre" }, this.tabs, this.canvasWrap, h("div", { class: "sy-bottom" }, this.bottomTabs, this.bottomBody)), h("div", { class: "se-side" }, this.props)), this.status);
    this.tree.style.cssText = "flex:1;overflow:auto;width:auto;border:0";
    ctx.el.style.position = ctx.el.style.position || "relative";
    ctx.el.append(this.root);
    this.session = new ItemDocSession({
      docId: ctx.doc.docId, signedIn: ctx.signedIn, expectKind: kind,
      onChange: () => { this.changed(); this.schedule(); },
      onStatus: (s) => { this.status_ = s; ctx.setConnection(s.state === "live" ? "live" : s.state === "error" ? "error" : "offline", s.text); this.schedule(); },
      onNotice: (t) => ctx.toast(t),
    });
    this.session.start();
    this.canvas.addEventListener("pointerdown", (ev) => this.down(ev));
    this.canvas.addEventListener("pointermove", (ev) => this.move(ev));
    this.canvas.addEventListener("pointerup", (ev) => this.up(ev));
    this.canvas.addEventListener("wheel", (ev) => { ev.preventDefault(); this.wheel(ev); }, { passive: false });
    this.canvas.addEventListener("contextmenu", (ev) => { ev.preventDefault(); this.context(ev); });
    window.addEventListener("keydown", this.keyHandler);
    if (typeof ResizeObserver !== "undefined") { this.ro = new ResizeObserver(() => this.paint()); this.ro.observe(this.canvasWrap); }
    void loadFab().then((f) => { this.fab = f; this.schedule(); }).catch((e) => ctx.toast(`The drawings could not be loaded: ${e.message}`));
  }

  get doc(): ItemDoc | null { return this.session.doc; }
  get canEdit(): boolean { return this.status_.canEdit; }
  close(): void { this.session.close(); window.removeEventListener("keydown", this.keyHandler); if (this.ro) this.ro.disconnect(); closeMenus(); this.root.remove(); }

  /** Commit edits made by ops.ts; a refused edit is told, nothing applied. */
  edit(run: (d: ItemDoc) => { changes: ItemChange[] }): boolean {
    const d = this.doc; if (!d) return false;
    if (!this.canEdit) { this.ctx.toast("You can only view this document."); return false; }
    try { const r = run(d); if (!r.changes.length) return false; this.session.commit(r.changes); return true; }
    catch (e) { this.ctx.toast(e instanceof EditError ? e.problems.join(" ") : e instanceof Error ? e.message : String(e), 6000); return false; }
  }
  schedule(): void { if (this.frameReq) return; this.frameReq = requestAnimationFrame(() => { this.frameReq = 0; this.renderAll(); }); }
  renderAll(): void { this.buildMenubar(); this.renderToolbar(); this.renderTabs(); this.renderTree(); this.renderProps(); this.renderBottom(); this.renderStatus(); this.paint(); }
  buildMenubar(): void {
    this.menubar.innerHTML = "";
    for (const [title, entries] of this.menus()) {
      const b = h("div", { class: "se-mb", "data-menu": title }, title);
      b.addEventListener("click", (ev) => { ev.stopPropagation(); const r = b.getBoundingClientRect(); b.classList.add("open"); showMenu(r.left, r.bottom, entries, 0, { row: r, below: true } as never); });
      this.menubar.append(b);
    }
  }
  btn(icon: string, title: string, run: () => void, on = true, active = false): HTMLButtonElement { return bitmapButton(icon, title, () => run(), { size: 22, disabled: !on, cls: "se-btn" + (active ? " on" : "") }); }
  sep(): HTMLElement { return h("span", { class: "se-sep" }); }
  renderTabs(): void {
    this.tabs.innerHTML = "";
    for (const [id, label] of this.viewTabs()) { const t = h("div", { class: "se-tab" + (id === this.tab ? " cur" : "") }, label); t.addEventListener("click", () => { this.tab = id; this.fitted = false; this.schedule(); }); this.tabs.append(t); }
  }
  row(id: string, label: string, ds = "", cls = ""): HTMLElement {
    const r = h("div", { class: `se-row ${cls}${this.sel === id ? " cur" : ""}`, "data-id": id }, h("span", { class: "nm" }, label), ds ? h("span", { class: "ds" }, ds) : null);
    r.addEventListener("click", () => { this.select(id); });
    r.addEventListener("dblclick", () => this.activate(id));
    return r;
  }
  select(id: string): void { this.sel = id; this.schedule(); }
  activate(_id: string): void { /* the editor's own */ }
  field(label: string, value: string, save: ((v: string) => void) | null): [string, HTMLElement] {
    const i = textInput(value); i.disabled = !save || !this.canEdit;
    i.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); i.blur(); } else if (ev.key === "Escape") { i.value = value; i.blur(); } });
    if (save) i.addEventListener("change", () => save(i.value));
    return [label, i];
  }
  propsPanel(title: string, rows: [string, HTMLElement][], extra: HTMLElement[] = []): void {
    this.props.innerHTML = ""; this.props.append(h("div", { class: "se-pcap" }, title));
    const grid = h("div", { class: "se-pgrid" });
    for (const [k, v] of rows) grid.append(h("div", { class: "se-prow" + (this.canEdit ? "" : " ro") }, h("div", { class: "k", title: k }, k), h("div", { class: "v" }, v)));
    this.props.append(grid, ...extra);
  }
  renderStatus(): void {
    this.status.innerHTML = "";
    this.status.append(h("span", null, this.status_.text), h("span", null, this.status_.canEdit ? "" : "View only"), h("span", { class: "sp" }), h("span", null, this.statusRight()));
  }
  setup2d(): { g: CanvasRenderingContext2D; w: number; h: number; dpr: number } | null {
    const r = this.canvasWrap.getBoundingClientRect(); const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(r.width)), hh = Math.max(1, Math.round(r.height));
    if (this.canvas.width !== w * dpr || this.canvas.height !== hh * dpr) { this.canvas.width = w * dpr; this.canvas.height = hh * dpr; }
    const g = this.canvas.getContext("2d"); if (!g) return null;
    g.setTransform(1, 0, 0, 1, 0, 0); return { g, w, h: hh, dpr };
  }
  screen(ev: PointerEvent | MouseEvent | WheelEvent): Pt { const r = this.canvas.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; }
  toWorld(p: Pt): Pt { return [(p[0] - this.view.ox) / this.view.s, (p[1] - this.view.oy) / this.view.s]; }
  zoom(k: number, at?: Pt): void {
    const r = this.canvas.getBoundingClientRect(); const c = at || [r.width / 2, r.height / 2];
    const w = this.toWorld(c); this.view.s = Math.max(0.2, Math.min(80, this.view.s * k)); this.view.ox = c[0] - w[0] * this.view.s; this.view.oy = c[1] - w[1] * this.view.s; this.paint();
  }
  fitTo(ext: [number, number, number, number]): void {
    const r = this.canvas.getBoundingClientRect(); if (!(r.width > 0)) return;
    const s = Math.min((r.width - 60) / Math.max(1, ext[2] - ext[0]), (r.height - 60) / Math.max(1, ext[3] - ext[1]));
    this.view.s = Math.max(0.2, Math.min(40, s)); this.view.ox = (r.width - (ext[2] - ext[0]) * this.view.s) / 2 - ext[0] * this.view.s; this.view.oy = (r.height - (ext[3] - ext[1]) * this.view.s) / 2 - ext[1] * this.view.s;
    this.fitted = true; this.paint();
  }
  drag: null | { kind: string; id?: string; start: Pt; world: Pt; moved: boolean; ox?: number; oy?: number; data?: JsonObject } = null;
  wheel(ev: WheelEvent): void { this.zoom(ev.deltaY < 0 ? 1.15 : 1 / 1.15, this.screen(ev)); }
  panStart(ev: PointerEvent): boolean {
    if (ev.button === 1 || ev.button === 2 || (ev.button === 0 && ev.altKey)) { this.drag = { kind: "pan", start: this.screen(ev), world: [0, 0], moved: false, ox: this.view.ox, oy: this.view.oy }; this.canvas.setPointerCapture(ev.pointerId); return true; }
    return false;
  }
  panMove(ev: PointerEvent): boolean {
    if (!this.drag || this.drag.kind !== "pan") return false; const p = this.screen(ev);
    this.view.ox = this.drag.ox! + p[0] - this.drag.start[0]; this.view.oy = this.drag.oy! + p[1] - this.drag.start[1]; this.drag.moved = true; this.paint(); return true;
  }
  onKey(ev: KeyboardEvent): void {
    if (!this.root.isConnected || this.root.offsetParent === null) return;
    const t = ev.target as HTMLElement | null; if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable || document.querySelector(".kd-overlay"))) return;
    const mod = ev.ctrlKey || ev.metaKey;
    if (mod && ev.key.toLowerCase() === "z" && !ev.shiftKey) { ev.preventDefault(); this.session.undo(); }
    else if (mod && (ev.key.toLowerCase() === "y" || (ev.key.toLowerCase() === "z" && ev.shiftKey))) { ev.preventDefault(); this.session.redo(); }
    else if (ev.key === "Home") { ev.preventDefault(); this.fitted = false; this.paint(); }
    else if (ev.key === "Delete" || ev.key === "Backspace") { if (this.sel) { ev.preventDefault(); void this.deleteSelected(); } }
    else if (ev.key === "Escape") { this.escape(); }
    else this.key(ev);
  }
  escape(): void { this.sel = ""; this.schedule(); }
  abstract menus(): [string, MenuEntry[]][];
  abstract renderToolbar(): void;
  abstract viewTabs(): [string, string][];
  abstract renderTree(): void;
  abstract renderProps(): void;
  abstract renderBottom(): void;
  abstract statusRight(): string;
  abstract paint(): void;
  abstract changed(): void;
  abstract down(ev: PointerEvent): void;
  abstract move(ev: PointerEvent): void;
  abstract up(ev: PointerEvent): void;
  context(_ev: MouseEvent): void { /* the editor's own */ }
  key(_ev: KeyboardEvent): void { /* the editor's own */ }
  abstract deleteSelected(): Promise<void>;
  bottom(tabs: [string, string][]): void {
    this.bottomTabs.innerHTML = "";
    for (const [id, label] of tabs) { const t = h("div", { class: "se-tab" + (id === this.bottomTab ? " cur" : "") }, label); t.addEventListener("click", () => { this.bottomTab = id; this.schedule(); }); this.bottomTabs.append(t); }
  }
  table(heads: string[], rows: (string | number)[][], cls: (i: number) => string = () => "", onRow?: (i: number) => void): HTMLTableElement {
    const t = h("table", { class: "sy-t" }) as HTMLTableElement;
    t.append(h("tr", null, ...heads.map((x) => h("th", null, x))));
    rows.forEach((r, i) => { const tr = h("tr", { class: cls(i) }, ...r.map((x) => h("td", null, String(x)))); if (onRow) tr.addEventListener("click", () => onRow(i)); t.append(tr); });
    return t;
  }
  messages(list: { severity: string; text: string; waived?: boolean; key?: string; go?: () => void }[], waive?: (key: string, on: boolean) => void): void {
    this.bottomBody.innerHTML = "";
    if (!list.length) { this.bottomBody.append(h("div", { style: "padding:6px 10px;color:var(--ink-3)" }, "No problems.")); return; }
    for (const m of list) {
      const r = h("div", { class: "sy-msg" + (m.waived ? " waived" : "") }, h("span", { class: `sev ${m.severity}` }, m.severity === "error" ? "Error" : m.severity === "warning" ? "Warning" : "Info"), h("span", { class: "t" }, m.text));
      if (waive && m.key) { const b = h("button", { type: "button", title: m.waived ? "Count this message again" : "Accept this message: it stays listed but no longer counts" }, m.waived ? "Unwaive" : "Waive"); b.addEventListener("click", (ev) => { ev.stopPropagation(); waive(m.key!, !m.waived); }); r.append(b); }
      if (m.go) r.addEventListener("click", m.go);
      this.bottomBody.append(r);
    }
  }
}

// ---------------------------------------------------------------- the System Editor

class SystemEditor extends Frame {
  boards = new Map<string, BoardFacts | null>();
  private sources = new Map<string, BoardSource>();
  harnessDocs = new Map<string, ItemDoc | null>();
  private harnessSessions = new Map<string, ItemDocSession>();
  report: SystemReport | null = null;
  orbit = { az: -35, el: 32 };
  private lastRender: { scale: number; offset: Pt } | null = null;
  private seen = "";
  private preview: ItemDoc | null = null;
  constructor(ctx: DocumentHostContext) { super(ctx, F.SYSTEM_KIND); this.tab = "layout"; this.syncBoards(); }

  env(): EditEnv { return { docs: this.ctx.docs, boards: this.boards }; }
  override close(): void { for (const s of this.sources.values()) s.close(); for (const s of this.harnessSessions.values()) s.close(); super.close(); }
  /** Every board of the project is followed (the Add Board dialog shows their connectors); harnesses of the system too. */
  syncBoards(): void {
    for (const e of this.ctx.docs.filter((d) => d.docType === "kicad_pcb")) {
      if (this.sources.has(e.docId)) continue;
      const src = new BoardSource({ docId: e.docId, signedIn: this.ctx.signedIn, onChange: () => { const r = src.reader; this.boards.set(e.docId, r ? systemBoard(r.doc, stem(e.path)) : null); this.changed(); this.schedule(); }, onStatus: (s) => { if (s.state === "error" && !this.boards.get(e.docId)) { this.boards.set(e.docId, null); this.schedule(); } } });
      this.sources.set(e.docId, src); src.start();
    }
    const d = this.doc; if (!d) return;
    for (const hh of F.harnessesOf(d)) {
      if (this.harnessSessions.has(hh.docId)) continue;
      const s = new ItemDocSession({ docId: hh.docId, signedIn: this.ctx.signedIn, expectKind: F.HARNESS_KIND, onChange: () => { this.harnessDocs.set(hh.docId, s.doc); this.changed(); this.schedule(); } });
      this.harnessSessions.set(hh.docId, s); s.start();
    }
  }
  changed(): void {
    this.syncBoards();
    const d = this.doc; if (!d) { this.report = null; return; }
    this.report = analyseSystem(d, { boards: this.boards, harnesses: this.harnessDocs });
    // a board added, removed or read for the first time: the view is fitted again
    const seen = F.boardsOf(d).filter((b) => this.boards.get(b.docId)).map((b) => b.id).join(",");
    if (seen !== this.seen) { this.seen = seen; this.fitted = false; }
  }
  shown(): ItemDoc | null { return this.preview || this.doc; }
  boardName = (id: string) => { const b = this.doc && this.doc.items.get(id); return b ? F.str(b.name) : "?"; };

  menus(): [string, MenuEntry[]][] {
    const has = !!this.doc, ed = has && this.canEdit, b = this.selBoard(), l = this.selLink();
    return [
      ["File", [
        { label: "Export System Netlist...", icon: "netlist", enabled: () => !!this.report, run: () => this.report && saveFile(`${stem(this.ctx.doc.path)}-netlist.csv`, systemNetlistCsv(this.report), "text/csv") },
        { label: "Export Layout (PDF)...", icon: "plot", enabled: () => !!this.fab && has, run: () => this.exportPdf() },
        { sep: true },
        { label: "Update 3D Assembly", icon: "export3d", tip: "An assembly document with every board where the system puts them: the full 3D model, mates and the interference check", enabled: () => ed, run: () => void this.makeAssembly() },
      ]],
      ["Edit", [
        { label: "Undo", icon: "undo", key: "Ctrl+Z", enabled: () => this.session.canUndo, run: () => this.session.undo() },
        { label: "Redo", icon: "redo", key: "Ctrl+Y", enabled: () => this.session.canRedo, run: () => this.session.redo() },
        { sep: true },
        { label: "Rotate Board", icon: "rotate_ccw", key: "R", enabled: () => ed && !!b, run: () => b && this.move1(b.id, { rot: ((F.num(b.rot) + 90) % 360) }) },
        { label: "Flip Board", icon: "flip_board", key: "F", enabled: () => ed && !!b, run: () => b && this.move1(b.id, { flip: !b.flip }) },
        { label: "Delete", icon: "trash", key: "Del", enabled: () => ed && !!this.sel, run: () => void this.deleteSelected() },
      ]],
      ["View", [
        { label: "Layout", check: () => this.tab === "layout", run: () => { this.tab = "layout"; this.fitted = false; this.schedule(); } },
        { label: "3D View", icon: "axis3d_front", check: () => this.tab === "3d", run: () => { this.tab = "3d"; this.fitted = false; this.schedule(); } },
        { sep: true },
        { label: "Zoom to Fit", icon: "zoom_fit_in_page", key: "Home", run: () => { this.fitted = false; this.paint(); } },
      ]],
      ["Place", [
        { label: "Add Board...", icon: "add_board", enabled: () => ed, run: () => void this.addBoard() },
        { label: "Connect Boards...", icon: "add_line", tip: "Two board connectors that mate, pin by pin", enabled: () => ed && F.boardsOf(this.doc!).length > 1, run: () => void this.connect() },
        { label: "Mate Link", icon: "move", tip: "Move the second board so the link's connectors meet", enabled: () => ed && !!l, run: () => l && this.edit((d) => systemEdits(d, [{ op: "mate", link: l.id }], this.env())) },
        { label: "Add Harness...", icon: "add_component", enabled: () => ed, run: () => void this.addHarness() },
      ]],
      ["Inspect", [
        { label: "Check System", icon: "drc", run: () => { this.changed(); this.bottomTab = "messages"; this.schedule(); this.ctx.toast(this.report ? `${this.report.errors} errors, ${this.report.warnings} warnings` : "Nothing to check"); } },
        { label: "System Nets", icon: "netlist", run: () => { this.bottomTab = "nets"; this.schedule(); } },
        { label: "Check Collisions", icon: "drc", run: () => { this.bottomTab = "messages"; this.changed(); const n = this.report ? this.report.messages.filter((m) => m.code === "collision").length : 0; this.ctx.toast(n ? `${n} collisions` : "No collisions"); this.schedule(); } },
      ]],
    ];
  }
  renderToolbar(): void {
    const tb = this.toolbar; tb.innerHTML = ""; const ed = !!this.doc && this.canEdit; const b = this.selBoard();
    tb.append(
      this.btn("undo", "Undo (Ctrl+Z)", () => this.session.undo(), this.session.canUndo), this.btn("redo", "Redo (Ctrl+Y)", () => this.session.redo(), this.session.canRedo), this.sep(),
      this.btn("zoom_in", "Zoom In", () => this.zoom(1.25)), this.btn("zoom_out", "Zoom Out", () => this.zoom(0.8)), this.btn("zoom_fit_in_page", "Zoom to Fit (Home)", () => { this.fitted = false; this.paint(); }), this.sep(),
      this.btn("add_board", "Add Board", () => void this.addBoard(), ed), this.btn("add_line", "Connect Boards", () => void this.connect(), ed && !!this.doc && F.boardsOf(this.doc).length > 1),
      this.btn("add_component", "Add Harness", () => void this.addHarness(), ed),
      this.btn("rotate_ccw", "Rotate Board (R)", () => b && this.move1(b.id, { rot: (F.num(b.rot) + 90) % 360 }), ed && !!b), this.btn("flip_board", "Flip Board (F)", () => b && this.move1(b.id, { flip: !b.flip }), ed && !!b), this.sep(),
      this.btn("drc", "Check System", () => { this.changed(); this.bottomTab = "messages"; this.schedule(); }), this.btn("netlist", "System Nets", () => { this.bottomTab = "nets"; this.schedule(); }),
      this.btn("axis3d_front", "3D View", () => { this.tab = this.tab === "3d" ? "layout" : "3d"; this.fitted = false; this.schedule(); }, true, this.tab === "3d"), this.btn("export3d", "Update 3D Assembly", () => void this.makeAssembly(), ed),
    );
  }
  viewTabs(): [string, string][] { return [["layout", "Layout"], ["3d", "3D"]]; }
  selBoard(): F.SystemBoard | null { const it = this.doc && this.doc.items.get(this.sel); return it && F.isBoard(it) ? it : null; }
  selLink(): F.SystemLink | null { const it = this.doc && this.doc.items.get(this.sel); return it && F.isLink(it) ? it : null; }
  renderTree(): void {
    const t = this.tree; t.innerHTML = ""; const d = this.doc;
    if (!d) { t.append(h("div", { class: "sy-grp" }, this.status_.text)); return; }
    t.append(h("div", { class: "sy-grp" }, `Boards (${F.boardsOf(d).length})`));
    for (const b of F.boardsOf(d)) { const f = this.boards.get(b.docId); t.append(this.row(b.id, b.name, f === null ? "missing" : f ? `${fmt(f.box[2] - f.box[0])} × ${fmt(f.box[3] - f.box[1])}` : "…")); }
    t.append(h("div", { class: "sy-grp" }, `Connections (${linksOf(d).length})`));
    for (const l of linksOf(d)) { const lr = this.report && this.report.links.find((x) => x.id === l.id); const bad = lr ? lr.rows.filter((r) => r.state !== "ok" && r.state !== "empty").length : 0; t.append(this.row(l.id, l.name, bad ? `${bad} ⚠` : lr && lr.offset !== undefined && lr.offset > 0.5 ? "not mated" : "")); }
    t.append(h("div", { class: "sy-grp" }, `Harnesses (${F.harnessesOf(d).length})`));
    for (const x of F.harnessesOf(d)) t.append(this.row(x.id, x.name, this.harnessDocs.get(x.docId) ? `${F.wiresOf(this.harnessDocs.get(x.docId)!).length} wires` : ""));
  }
  override activate(id: string): void { const it = this.doc && this.doc.items.get(id); if (it && F.isSysHarness(it)) this.ctx.openDoc(it.docId); }
  renderProps(): void {
    const d = this.doc; if (!d) { this.props.innerHTML = ""; return; }
    const it = d.items.get(this.sel);
    if (it && F.isBoard(it)) {
      const f = this.boards.get(it.docId);
      const n = (k: string) => (v: string) => { const x = Number(v); if (!Number.isFinite(x)) { this.ctx.toast(`${k} is a number.`); this.schedule(); return; } this.move1(it.id, { [k]: x }); };
      const flip = h("input", { type: "checkbox" }) as HTMLInputElement; flip.checked = it.flip; flip.disabled = !this.canEdit; flip.addEventListener("change", () => this.move1(it.id, { flip: flip.checked }));
      const hid = h("input", { type: "checkbox" }) as HTMLInputElement; hid.checked = !!it.hidden; hid.disabled = !this.canEdit; hid.addEventListener("change", () => this.move1(it.id, { hidden: hid.checked }));
      const open = h("button", { class: "sy-pbtn", type: "button" }, "Open Board"); open.addEventListener("click", () => this.ctx.openDoc(it.docId));
      const conns = f ? f.parts.filter((p) => p.connector) : [];
      this.propsPanel(`Board: ${it.name}`, [
        this.field("Name", it.name, (v) => v.trim() && this.move1(it.id, { name: v.trim() })), ["Board file", h("span", { style: "padding:0 4px" }, it.path)],
        this.field("X (mm)", fmt(F.num(it.x)), n("x")), this.field("Y (mm)", fmt(F.num(it.y)), n("y")), this.field("Z (mm)", fmt(F.num(it.z)), n("z")), this.field("Rotation (°)", fmt(F.num(it.rot)), n("rot")),
        ["Flipped (back up)", flip], ["Hidden", hid],
        ["Size", h("span", { style: "padding:0 4px" }, f ? `${fmt(f.box[2] - f.box[0])} × ${fmt(f.box[3] - f.box[1])} × ${fmt(f.thickness)} mm` : f === null ? "the board could not be read" : "reading…")],
      ], [h("div", { class: "sy-actions" }, open), h("div", { class: "se-pcap" }, `Connectors (${conns.length})`), this.table(["Ref", "Pins", "Side", "Used by"], conns.map((p) => [p.ref, p.pins.length, p.side, this.usedBy(it, p.ref)]))]);
      return;
    }
    if (it && F.isLink(it)) {
      const lr = this.report && this.report.links.find((x) => x.id === it.id);
      const straight = (): [string, string][] => (lr ? lr.rows.map((r) => [r.pinA || r.pinB, r.pinA || r.pinB] as [string, string]).filter((p) => p[0]) : []);
      const map = select(F.MAPPINGS.map((m) => [m.id, m.title] as [string, string]), it.mapping, (v) => this.edit((dd) => systemEdits(dd, [{ op: "set_link", link: it.id, mapping: v, ...(v === "custom" && !(it.pins && it.pins.length) ? { pins: straight() } : {}) } as Edit], this.env())));
      const pairs = it.mapping === "custom" ? [this.field("Pin pairs (a-b …)", (it.pins || []).map((p) => `${p[0]}-${p[1]}`).join(" "), (v) => {
        const ps = v.trim().split(/[\s,]+/).filter(Boolean).map((s) => s.split(/[-:]/)).filter((p) => p.length === 2 && p[0] && p[1]) as [string, string][];
        if (!ps.length) { this.ctx.toast("Pin pairs are written like 1-2 2-1 3-4."); this.schedule(); return; }
        this.edit((dd) => systemEdits(dd, [{ op: "set_link", link: it.id, pins: ps } as Edit], this.env()));
      })] : [];
      (map as unknown as { disabled: boolean }).disabled = !this.canEdit;
      const mate = h("button", { class: "sy-pbtn", type: "button", disabled: !this.canEdit }, "Mate"); mate.title = `Move ${this.boardName(it.b.board)} so ${it.b.ref} meets ${it.a.ref}`;
      mate.addEventListener("click", () => this.edit((dd) => systemEdits(dd, [{ op: "mate", link: it.id }], this.env())));
      const rows = lr ? lr.rows : [];
      this.propsPanel(`Connection: ${it.name}`, [
        this.field("Name", it.name, (v) => v.trim() && this.edit((dd) => systemEdits(dd, [{ op: "set_link", link: it.id, name: v.trim() }], this.env()))),
        ["From", h("span", { style: "padding:0 4px" }, `${this.boardName(it.a.board)} ${it.a.ref}`)], ["To", h("span", { style: "padding:0 4px" }, `${this.boardName(it.b.board)} ${it.b.ref}`)],
        ["Pin mapping", map], ...pairs,
        this.field("Stack gap (mm)", it.gap !== undefined ? fmt(F.num(it.gap)) : "", (v) => { const x = v.trim() === "" ? null : Number(v); if (x !== null && !(x > 0)) { this.ctx.toast("The gap is a distance in mm."); return; } this.edit((dd) => systemEdits(dd, [{ op: "set_link", link: it.id, gap: x as number }], this.env())); }),
        ["Where placed", h("span", { style: "padding:0 4px" }, lr && lr.offset !== undefined ? (lr.offset <= 0.5 && lr.facing ? `mated, ${fmt(lr.gap || 0)} mm apart` : !lr.facing ? "not facing each other" : `${fmt(lr.offset)} mm off`) : "")],
      ], [h("div", { class: "sy-actions" }, mate), h("div", { class: "se-pcap" }, "Pins"), h("div", { class: "sy-pins" }, this.table(["Pin", `${this.boardName(it.a.board)} ${it.a.ref}`, "Pin", `${this.boardName(it.b.board)} ${it.b.ref}`], rows.map((r) => [r.pinA, r.netA || "—", r.pinB, r.netB || "—"]), (i) => (rows[i].state === "mismatch" || rows[i].state === "one_sided" || rows[i].state === "unmatched" ? "bad" : "")))]);
      return;
    }
    if (it && F.isSysHarness(it)) {
      const open = h("button", { class: "sy-pbtn", type: "button" }, "Open Harness"); open.addEventListener("click", () => this.ctx.openDoc(it.docId));
      const hd = this.harnessDocs.get(it.docId);
      this.propsPanel(`Harness: ${it.name}`, [["File", h("span", { style: "padding:0 4px" }, it.path)], ["Connectors", h("span", { style: "padding:0 4px" }, hd ? F.connectorsOf(hd).map((c) => `${c.name}${c.mates ? ` → ${c.mates.boardName || ""} ${c.mates.ref}` : ""}`).join(", ") : "…")], ["Wires", h("span", { style: "padding:0 4px" }, hd ? String(F.wiresOf(hd).length) : "…")]], [h("div", { class: "sy-actions" }, open)]);
      return;
    }
    const set = F.systemSettings(d);
    this.propsPanel("System", [this.field("Name", set.name || stem(this.ctx.doc.path), (v) => this.edit((dd) => systemEdits(dd, [{ op: "settings", name: v.trim() }], this.env()))),
      ["Boards", h("span", { style: "padding:0 4px" }, String(F.boardsOf(d).length))], ["Cross-board nets", h("span", { style: "padding:0 4px" }, this.report ? String(this.report.nets.filter((n) => n.boards > 1).length) : "")]],
      [h("div", { style: "padding:8px;color:var(--ink-3);white-space:normal" }, "Drag a board to move it, R turns it, F flips it. Connect Boards joins two connectors pin by pin; Mate moves the second board onto the first. The checks below follow every net across the boards.")]);
  }
  usedBy(b: F.SystemBoard, ref: string): string {
    const d = this.doc!; for (const l of linksOf(d)) if ((l.a.board === b.id && l.a.ref === ref) || (l.b.board === b.id && l.b.ref === ref)) return l.name;
    for (const x of F.harnessesOf(d)) { const hd = this.harnessDocs.get(x.docId); if (hd && F.connectorsOf(hd).some((c) => c.mates && c.mates.board === b.docId && c.mates.ref === ref)) return x.name; }
    return "";
  }
  renderBottom(): void {
    const r = this.report;
    this.bottom([["messages", `Messages${r ? ` (${r.errors + r.warnings})` : ""}`], ["nets", `System Nets${r ? ` (${r.nets.filter((n) => n.boards > 1).length})` : ""}`]]);
    if (!r) { this.bottomBody.innerHTML = ""; return; }
    if (this.bottomTab === "nets") {
      this.bottomBody.innerHTML = "";
      const nets = r.nets.filter((n) => n.boards > 1 || n.wires.length);
      this.bottomBody.append(this.table(["System net", "Boards", "Board nets", "Through"], nets.map((n) => [n.name, n.boards, n.members.map((m) => `${m.boardName}:${m.net}`).join("  "), n.wires.join(", ")]), (i) => (nets[i].aliases.length ? "bad" : "")));
      return;
    }
    this.messages(r.messages.map((m: SystemMessage) => ({ ...m, go: () => { const id = m.link || m.board || m.harness || ""; if (id) this.select(id); } })), (key, on) => this.edit((d) => systemEdits(d, [{ op: on ? "waive" : "unwaive", key }], this.env())));
  }
  statusRight(): string { const r = this.report; return r ? `${r.errors} errors  ${r.warnings} warnings  ${r.nets.filter((n) => n.boards > 1).length} cross-board nets` : ""; }

  move1(id: string, p: JsonObject): void { this.edit((d) => systemEdits(d, [{ op: "place", board: id, ...p } as Edit], this.env())); }
  async deleteSelected(): Promise<void> {
    const d = this.doc; if (!d || !this.canEdit) return; const it = d.items.get(this.sel); if (!it) return;
    if (F.isBoard(it)) { if (!(await confirmBox("Remove Board", `Remove ${it.name} from the system? Its connections go with it; the board itself stays in the project.`, "Remove"))) return; this.edit((dd) => systemEdits(dd, [{ op: "remove_board", board: it.id }], this.env())); }
    else if (F.isLink(it)) this.edit((dd) => systemEdits(dd, [{ op: "disconnect", link: it.id }], this.env()));
    else if (F.isSysHarness(it)) this.edit((dd) => systemEdits(dd, [{ op: "remove_harness", harness: it.id }], this.env()));
    this.sel = "";
  }
  async addBoard(): Promise<void> {
    const d = this.doc; if (!d) return;
    const inSys = new Set(F.boardsOf(d).map((b) => b.docId));
    const free = this.ctx.docs.filter((x) => x.docType === "kicad_pcb" && !inSys.has(x.docId));
    if (!free.length) { this.ctx.toast("Every board of the project is in the system already. Add a PCB to the project first."); return; }
    const sel = select(free.map((x) => [x.docId, x.path] as [string, string]), free[0].docId); const name = textInput("");
    name.placeholder = "the board's folder name";
    if (!(await dialog("Add Board", [["Board", sel], ["Name", name]]))) return;
    this.edit((dd) => systemEdits(dd, [{ op: "add_board", board: sel.value, ...(name.value.trim() ? { name: name.value.trim() } : {}) }], this.env()));
    this.fitted = false;
  }
  async connect(): Promise<void> {
    const d = this.doc; if (!d) return; const bs = F.boardsOf(d); if (bs.length < 2) { this.ctx.toast("Add two boards first."); return; }
    const opts = (b: F.SystemBoard) => { const f = this.boards.get(b.docId); return f ? f.parts.filter((p) => p.pins.length).sort((x, y) => Number(y.connector) - Number(x.connector)).map((p) => [p.ref, `${p.ref}  ${p.pins.length} pins${p.connector ? "" : " (not a connector)"}`] as [string, string]) : []; };
    const ba = select(bs.map((b) => [b.id, b.name] as [string, string]), bs[0].id), bb = select(bs.map((b) => [b.id, b.name] as [string, string]), bs[1].id);
    const refSelect = (b: F.SystemBoard) => select(opts(b), (opts(b)[0] || [""])[0]);
    let ra = refSelect(bs[0]), rb = refSelect(bs[1]);
    // another board: its connectors (a new control, so the themed drop-down lists them)
    ba.addEventListener("change", () => { const n = refSelect(bs.find((x) => x.id === ba.value)!); ra.replaceWith(n); ra = n; });
    bb.addEventListener("change", () => { const n = refSelect(bs.find((x) => x.id === bb.value)!); rb.replaceWith(n); rb = n; });
    const map = select(F.MAPPINGS.map((m) => [m.id, m.title] as [string, string]), "straight");
    const gap = textInput(""); gap.placeholder = "both connectors' heights";
    const mate = h("input", { type: "checkbox" }) as HTMLInputElement; mate.checked = true;
    if (!(await dialog("Connect Boards", [["Board", ba], ["Connector", ra], ["Mates with board", bb], ["Connector", rb], ["Pin mapping", map], ["Stack gap (mm)", gap], ["Move it to mate", mate]], 460, "Connect"))) return;
    const g = gap.value.trim() ? Number(gap.value) : undefined;
    if (mate.checked) this.fitted = false;
    this.edit((dd) => systemEdits(dd, [{ op: "connect", a: { board: ba.value, ref: ra.value }, b: { board: bb.value, ref: rb.value }, mapping: map.value, ...(g && g > 0 ? { gap: g } : {}), mate: mate.checked } as Edit], this.env()));
  }
  async addHarness(): Promise<void> {
    const d = this.doc; if (!d) return;
    const have = new Set(F.harnessesOf(d).map((x) => x.docId));
    const list = this.ctx.docs.filter((x) => x.docType === F.HARNESS_DOC_TYPE && !have.has(x.docId));
    if (!list.length) {
      // none yet: make one beside the system
      const name = await promptText("Add Harness", "A new harness's name", "Harness 1"); if (!name) return;
      try {
        const path = `${name.trim().replace(/\.jhar$/i, "")}.jhar`;
        const r = await fetch(`/api/projects/${this.ctx.project.projectId}/docs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, docType: F.HARNESS_DOC_TYPE }) });
        if (!r.ok) throw new Error(await r.text()); const made = await r.json();
        await fetch(`/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: F.newHarnessText(stem(path)) });
        this.ctx.docs.push({ docId: made.docId, path: made.path || path, docType: F.HARNESS_DOC_TYPE });
        this.edit((dd) => systemEdits(dd, [{ op: "add_harness", harness: made.docId }], this.env()));
        this.ctx.toast(`${path} made. Double-click it in the tree to open the Harness Editor.`);
      } catch (e) { this.ctx.toast(`The harness could not be made: ${e instanceof Error ? e.message : String(e)}`); }
      return;
    }
    const sel = select(list.map((x) => [x.docId, x.path] as [string, string]), list[0].docId);
    if (!(await dialog("Add Harness", [["Harness", sel]]))) return;
    this.edit((dd) => systemEdits(dd, [{ op: "add_harness", harness: sel.value }], this.env()));
  }
  async makeAssembly(): Promise<void> {
    const d = this.doc; if (!d) return;
    const path = `${stem(this.ctx.doc.path)} assembly.jasm`;
    const had = this.ctx.docs.find((x) => x.path.toLowerCase() === path.toLowerCase());
    const items: JsonObject[] = [];
    for (const b of F.boardsOf(d)) {
      const f = this.boards.get(b.docId); if (!f) continue; const pl = F.placementOf(b);
      const map = (s: [number, number, number]): [number, number, number] => { const q = toSystem(pl, f, [s[0], -s[1]]); return [q[0], -q[1], pl.flip ? pl.z + f.thickness - s[2] : pl.z + s[2]]; };
      const o = map([0, 0, 0]), ex = map([1, 0, 0]), ey = map([0, 1, 0]), ez = map([0, 0, 1]);
      items.push({ id: `sys-${b.id}`, type: "instance", name: b.name, order: b.order, source: { kind: "board", docId: b.docId }, transform: [ex[0] - o[0], ey[0] - o[0], ez[0] - o[0], o[0], ex[1] - o[1], ey[1] - o[1], ez[1] - o[1], o[1], ex[2] - o[2], ey[2] - o[2], ez[2] - o[2], o[2]].map((v) => Math.round(v * 1e6) / 1e6), fixed: true });
    }
    try {
      if (had) {
        const s = new ItemDocSession({ docId: had.docId, signedIn: true, expectKind: "assembly", onChange: (ids) => {
          if (ids !== null || !s.doc) return;
          const ch: ItemChange[] = items.map((it) => (s.doc!.items.has(String(it.id)) ? { id: String(it.id), kind: "MODIFIED", typeName: "instance", props: [{ path: ["transform"], value: it.transform! }, { path: ["name"], value: it.name! }] } : { id: String(it.id), kind: "ADDED", typeName: "instance", item: it as never }));
          s.commit(ch); setTimeout(() => s.close(), 4000); this.ctx.toast(`${had.path} updated.`); this.ctx.openDoc(had.docId);
        } });
        s.start(); return;
      }
      const r = await fetch(`/api/projects/${this.ctx.project.projectId}/docs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, docType: "assembly" }) });
      if (!r.ok) throw new Error(await r.text()); const made = await r.json();
      const text = '{"junction":"assembly","version":1,"items":[\n' + [{ id: "assembly", type: "assembly", units: "mm" }, ...items].sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1)).map((x) => JSON.stringify(x)).join(",\n") + "\n]}\n";
      await fetch(`/api/docs/${made.docId}/snapshots?seq=0`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: text });
      this.ctx.docs.push({ docId: made.docId, path: made.path || path, docType: "assembly" });
      this.ctx.toast(`${path} made: the boards as the system places them, for the full 3D model.`); this.ctx.openDoc(made.docId);
    } catch (e) { this.ctx.toast(`The assembly could not be made: ${e instanceof Error ? e.message : String(e)}`); }
  }
  exportPdf(): void {
    const d = this.doc; if (!d || !this.fab) return;
    const pages = [this.fab.renderSystem(d, this.boards, { view: "top" }).page, this.fab.renderSystem(d, this.boards, { view: "3d" }).page];
    saveFile(`${stem(this.ctx.doc.path)}.pdf`, this.fab.writePdf({ pages, creator: "Junction", title: stem(this.ctx.doc.path), subject: "Multi-board system", date: new Date() }), "application/pdf");
  }

  // ---- the view
  paint(): void {
    const c = this.setup2d(); if (!c) return; const { g, w, h: hh, dpr } = c; const d = this.shown();
    this.empty.textContent = !d ? this.status_.text : !F.boardsOf(d).length ? "Place > Add Board puts a board of the project into the system." : !this.fab ? "Loading…" : "";
    g.fillStyle = getComputedStyle(this.canvasWrap).backgroundColor || "#222"; g.fillRect(0, 0, this.canvas.width, this.canvas.height);
    if (!d || !this.fab || !F.boardsOf(d).length) return;
    const hl = this.sel ? [this.sel] : [];
    if (this.tab === "3d") {
      const r = this.fab.renderSystem(d, this.boards, { view: "3d", azimuth: this.orbit.az, elevation: this.orbit.el, size: [w, hh], highlight: hl, dark: dark() });
      g.setTransform(dpr, 0, 0, dpr, 0, 0); this.fab.paintPage(g, r.page, false); return;
    }
    const r = this.fab.renderSystem(d, this.boards, { view: "top", highlight: hl, dark: dark() });
    // the page is in system mm placed by (scale, offset): draw it so system mm map to the view
    this.lastRender = { scale: r.scale, offset: r.offset };
    if (!this.fitted) { this.fitTo(r.extent); return; }
    const k = this.view.s / r.scale;
    g.setTransform(dpr * k, 0, 0, dpr * k, dpr * (this.view.ox - r.offset[0] * k), dpr * (this.view.oy - r.offset[1] * k));
    this.fab.paintPage(g, { ...r.page, background: null }, false);
  }
  /** The board under a system point: the highest. */
  pick(p: Pt): F.SystemBoard | null {
    const d = this.doc; if (!d) return null; let best: F.SystemBoard | null = null, z = -Infinity;
    for (const b of F.boardsOf(d)) { const f = this.boards.get(b.docId); if (!f || b.hidden) continue; const loop = f.outline[0].map((q) => toSystem(F.placementOf(b), f, q)); if (inside(loop, p) && F.num(b.z) + f.thickness > z) { best = b; z = F.num(b.z) + f.thickness; } }
    return best;
  }
  down(ev: PointerEvent): void {
    this.canvas.focus(); if (this.panStart(ev)) return;
    if (this.tab === "3d") { this.drag = { kind: "orbit", start: this.screen(ev), world: [this.orbit.az, this.orbit.el], moved: false }; this.canvas.setPointerCapture(ev.pointerId); return; }
    const w = this.toWorld(this.screen(ev)); const b = this.pick(w);
    if (b) { this.sel = b.id; this.drag = { kind: "board", id: b.id, start: this.screen(ev), world: w, moved: false, ox: F.num(b.x), oy: F.num(b.y) }; this.canvas.setPointerCapture(ev.pointerId); }
    else this.sel = "";
    this.schedule();
  }
  move(ev: PointerEvent): void {
    if (this.panMove(ev)) return; const dr = this.drag; if (!dr) return;
    const p = this.screen(ev);
    if (dr.kind === "orbit") { this.orbit.az = dr.world[0] + (p[0] - dr.start[0]) * 0.4; this.orbit.el = Math.max(-89, Math.min(89, dr.world[1] + (p[1] - dr.start[1]) * 0.4)); dr.moved = true; this.paint(); return; }
    if (dr.kind === "board" && this.canEdit && this.doc) {
      if (!dr.moved && Math.hypot(p[0] - dr.start[0], p[1] - dr.start[1]) < 3) return; dr.moved = true;
      const w = this.toWorld(p); const nx = Math.round((dr.ox! + w[0] - dr.world[0]) * 2) / 2, ny = Math.round((dr.oy! + w[1] - dr.world[1]) * 2) / 2;
      const pv: ItemDoc = { ...this.doc, items: new Map(this.doc.items) }; const b = pv.items.get(dr.id!)!; pv.items.set(dr.id!, { ...b, x: nx, y: ny });
      this.preview = pv; dr.data = { x: nx, y: ny }; this.paint();
    }
  }
  up(_ev: PointerEvent): void {
    const dr = this.drag; this.drag = null; this.preview = null;
    if (dr && dr.kind === "board" && dr.moved && dr.data) this.move1(dr.id!, dr.data);
    this.schedule();
  }
  override key(ev: KeyboardEvent): void {
    const b = this.selBoard(); if (!b || !this.canEdit) return;
    if (ev.key === "r" || ev.key === "R") { ev.preventDefault(); this.move1(b.id, { rot: ((F.num(b.rot) + (ev.shiftKey ? -90 : 90)) % 360 + 360) % 360 }); }
    else if (ev.key === "f" || ev.key === "F") { ev.preventDefault(); this.move1(b.id, { flip: !b.flip }); }
  }
  override context(ev: MouseEvent): void {
    if (this.drag && this.drag.moved) return;
    const w = this.toWorld(this.screen(ev)); const b = this.tab === "layout" ? this.pick(w) : this.selBoard(); if (b) this.sel = b.id;
    const items: MenuEntry[] = b ? [
      { label: "Rotate Board", icon: "rotate_ccw", key: "R", run: () => this.move1(b.id, { rot: (F.num(b.rot) + 90) % 360 }) },
      { label: "Flip Board", icon: "flip_board", key: "F", run: () => this.move1(b.id, { flip: !b.flip }) },
      { label: "Open Board", run: () => this.ctx.openDoc(b.docId) },
      { sep: true }, { label: "Remove from System", icon: "trash", run: () => void this.deleteSelected() },
    ] : [{ label: "Add Board...", icon: "add_board", run: () => void this.addBoard() }, { label: "Connect Boards...", icon: "add_line", run: () => void this.connect() }, { label: "Zoom to Fit", run: () => { this.fitted = false; this.paint(); } }];
    showMenu(ev.clientX, ev.clientY, items); this.schedule();
  }
}

// ---------------------------------------------------------------- the Harness Editor

class HarnessEditor extends Frame {
  boards = new Map<string, BoardFacts | null>();
  private sources = new Map<string, BoardSource>();
  msgs: HarnessMessage[] = [];
  private wiring: { conn: string; pin: string } | null = null;
  private mouse: Pt = [0, 0];
  private preview: ItemDoc | null = null;
  tool: "select" | "wire" = "select";
  constructor(ctx: DocumentHostContext) { super(ctx, F.HARNESS_KIND); this.tab = "diagram"; this.bottomTab = "messages"; }
  env(): EditEnv { return { docs: this.ctx.docs, boards: this.boards }; }
  override close(): void { for (const s of this.sources.values()) s.close(); super.close(); }
  changed(): void {
    const d = this.doc; if (!d) return;
    for (const c of F.connectorsOf(d)) if (c.mates && c.mates.board && !this.sources.has(c.mates.board)) this.follow(c.mates.board);
    this.msgs = checkHarness(d, { boards: this.boards, boardNames: new Map(this.ctx.docs.map((x) => [x.docId, stem(x.path)])) });
  }
  follow(docId: string): void {
    const e = this.ctx.docs.find((x) => x.docId === docId); if (!e || this.sources.has(docId)) return;
    const src = new BoardSource({ docId, signedIn: this.ctx.signedIn, onChange: () => { const r = src.reader; this.boards.set(docId, r ? systemBoard(r.doc, stem(e.path)) : null); this.changed(); this.schedule(); } });
    this.sources.set(docId, src); src.start();
  }
  shown(): ItemDoc | null { return this.preview || this.doc; }
  he(edits: Edit[]): boolean { return this.edit((d) => harnessEdits(d, edits, this.env())); }
  menus(): [string, MenuEntry[]][] {
    const ed = !!this.doc && this.canEdit;
    return [
      ["File", [
        { label: "Export Harness Drawing (PDF)...", icon: "plot", enabled: () => !!this.fab && !!this.doc, run: () => this.exportPdf() },
        { label: "Export Harness BOM (CSV)...", icon: "file_bom", enabled: () => !!this.doc, run: () => this.doc && saveFile(`${stem(this.ctx.doc.path)}-bom.csv`, harnessBomCsv(this.doc), "text/csv") },
        { label: "Export Wire Cut List (CSV)...", icon: "export_file", enabled: () => !!this.doc, run: () => this.doc && saveFile(`${stem(this.ctx.doc.path)}-wires.csv`, wireTableCsv(this.doc), "text/csv") },
        { sep: true }, { label: "Title Block...", icon: "sheetset", enabled: () => ed, run: () => void this.titleBlock() },
      ]],
      ["Edit", [
        { label: "Undo", icon: "undo", key: "Ctrl+Z", enabled: () => this.session.canUndo, run: () => this.session.undo() },
        { label: "Redo", icon: "redo", key: "Ctrl+Y", enabled: () => this.session.canRedo, run: () => this.session.redo() },
        { sep: true }, { label: "Delete", icon: "trash", key: "Del", enabled: () => ed && !!this.sel, run: () => void this.deleteSelected() },
      ]],
      ["View", [
        { label: "Wiring Diagram", check: () => this.tab === "diagram", run: () => this.setTab("diagram") },
        { label: "Drawing: Layout and Cut List", check: () => this.tab === "layout", run: () => this.setTab("layout") },
        { label: "Drawing: Bill of Materials", check: () => this.tab === "bom", run: () => this.setTab("bom") },
        { sep: true }, { label: "Zoom to Fit", icon: "zoom_fit_in_page", key: "Home", run: () => { this.fitted = false; this.paint(); } },
      ]],
      ["Place", [
        { label: "Add Connector...", icon: "add_component", key: "A", enabled: () => ed, run: () => void this.addConnector() },
        { label: "Add Splice", key: "S", enabled: () => ed, run: () => this.he([{ op: "add_splice" }]) },
        { label: "Add Wire", icon: "add_line", key: "W", enabled: () => ed, run: () => this.setTool("wire") },
        { label: "Wire Connectors Pin to Pin...", enabled: () => ed && !!this.doc && F.connectorsOf(this.doc).length > 1, run: () => void this.wireAll() },
        { label: "Add Cable...", enabled: () => ed, run: () => void this.addCable() },
        { label: "Add Part...", enabled: () => ed, run: () => void this.addPart() },
      ]],
      ["Inspect", [{ label: "Check Harness", icon: "erc", run: () => { this.changed(); this.bottomTab = "messages"; this.schedule(); } }, { label: "Wire Cut List", run: () => { this.bottomTab = "wires"; this.schedule(); } }, { label: "Harness BOM", icon: "file_bom", run: () => { this.bottomTab = "bom"; this.schedule(); } }]],
    ];
  }
  setTab(t: string): void { this.tab = t; this.fitted = false; this.schedule(); }
  setTool(t: "select" | "wire"): void { this.tool = t; this.wiring = null; this.canvasWrap.classList.toggle("wiring", t === "wire"); this.schedule(); }
  renderToolbar(): void {
    const tb = this.toolbar; tb.innerHTML = ""; const ed = !!this.doc && this.canEdit;
    tb.append(
      this.btn("plot", "Export Harness Drawing (PDF)", () => this.exportPdf(), !!this.fab && !!this.doc), this.btn("file_bom", "Export Harness BOM", () => this.doc && saveFile(`${stem(this.ctx.doc.path)}-bom.csv`, harnessBomCsv(this.doc), "text/csv"), !!this.doc), this.sep(),
      this.btn("undo", "Undo (Ctrl+Z)", () => this.session.undo(), this.session.canUndo), this.btn("redo", "Redo (Ctrl+Y)", () => this.session.redo(), this.session.canRedo), this.sep(),
      this.btn("zoom_in", "Zoom In", () => this.zoom(1.25)), this.btn("zoom_out", "Zoom Out", () => this.zoom(0.8)), this.btn("zoom_fit_in_page", "Zoom to Fit (Home)", () => { this.fitted = false; this.paint(); }), this.sep(),
      this.btn("cursor", "Select (Esc)", () => this.setTool("select"), true, this.tool === "select"),
      this.btn("add_component", "Add Connector (A)", () => void this.addConnector(), ed), this.btn("add_junction", "Add Splice (S)", () => this.he([{ op: "add_splice" }]), ed),
      this.btn("add_line", "Add Wire (W): click a pin, then another", () => this.setTool("wire"), ed, this.tool === "wire"),
      this.btn("add_bus", "Add Cable", () => void this.addCable(), ed), this.sep(),
      this.btn("erc", "Check Harness", () => { this.changed(); this.bottomTab = "messages"; this.schedule(); }),
    );
  }
  viewTabs(): [string, string][] { return [["diagram", "Wiring Diagram"], ["sheet:diagram", "Sheet 1: Diagram"], ["layout", "Sheet 2: Layout"], ["bom", "Sheet 3: BOM"]]; }
  renderTree(): void {
    const t = this.tree; t.innerHTML = ""; const d = this.doc; if (!d) { t.append(h("div", { class: "sy-grp" }, this.status_.text)); return; }
    const cs = F.connectorsOf(d), ws = F.wiresOf(d), cb = F.cablesOf(d), ps = F.partsOf(d); const conns = new Map(cs.map((c) => [c.id, c]));
    t.append(h("div", { class: "sy-grp" }, `Connectors (${cs.length})`)); for (const c of cs) t.append(this.row(c.id, c.name, c.kind === "splice" ? "splice" : c.mates ? `→ ${c.mates.boardName || ""} ${c.mates.ref}` : `${c.pins} pins`));
    t.append(h("div", { class: "sy-grp" }, `Wires (${ws.length})`)); for (const w of ws) t.append(this.row(w.id, w.name, `${conns.get(w.from.conn)?.name}.${w.from.pin} – ${conns.get(w.to.conn)?.name}.${w.to.pin}`));
    t.append(h("div", { class: "sy-grp" }, `Cables (${cb.length})`)); for (const c of cb) t.append(this.row(c.id, c.name, `${c.cores} cores`));
    t.append(h("div", { class: "sy-grp" }, `Parts (${ps.length})`)); for (const p of ps) t.append(this.row(p.id, p.name, p.description));
  }
  renderProps(): void {
    const d = this.doc; if (!d) { this.props.innerHTML = ""; return; } const it = d.items.get(this.sel);
    const set = (k: string, num = false) => (v: string) => { const val = num ? (v.trim() === "" ? null : Number(v)) : v.trim() === "" ? null : v.trim(); if (num && val !== null && !Number.isFinite(val as number)) { this.ctx.toast(`${k} is a number.`); this.schedule(); return; } this.he([{ op: "update", item: it!.id, set: { [k]: val } } as Edit]); };
    if (it && F.isConnector(it)) {
      const boards = this.ctx.docs.filter((x) => x.docType === "kicad_pcb");
      const bsel = select([["", "(none)"], ...boards.map((b) => [b.docId, stem(b.path)] as [string, string])], it.mates ? it.mates.board : "");
      const f = it.mates ? this.boards.get(it.mates.board) : null;
      const refs = f ? f.parts.filter((p) => p.connector).map((p) => [p.ref, `${p.ref} (${p.pins.length})`] as [string, string]) : [];
      const rsel = select([["", "—"], ...refs], it.mates ? it.mates.ref : "");
      const save = () => { if (!bsel.value) { this.he([{ op: "update", item: it.id, set: { mates: null } } as Edit]); return; } this.follow(bsel.value); if (rsel.value) this.he([{ op: "update", item: it.id, set: { mates: { board: bsel.value, ref: rsel.value } } } as Edit]); else this.schedule(); };
      bsel.addEventListener("change", () => { this.follow(bsel.value); if (!bsel.value) save(); else this.ctx.toast("Now choose the board's connector."); }); rsel.addEventListener("change", save);
      for (const s of [bsel, rsel]) (s as unknown as { disabled: boolean }).disabled = !this.canEdit;
      this.propsPanel(`${it.kind === "splice" ? "Splice" : it.kind === "flying" ? "Flying leads" : "Connector"}: ${it.name}`, [
        this.field("Name", it.name, set("name")), ...(it.kind === "splice" ? [] : [this.field("Pins", String(it.pins), set("pins", true))]),
        this.field("Part number", F.str(it.mpn), set("mpn")), this.field("Manufacturer", F.str(it.manufacturer), set("manufacturer")), this.field("Description", F.str(it.description), set("description")),
        ...(it.kind === "connector" ? [this.field("Terminal", F.str(it.terminal && it.terminal.mpn), (v) => this.he([{ op: "update", item: it.id, set: { terminal: v.trim() ? { mpn: v.trim() } : null } } as Edit]))] : []),
        ...(it.kind === "connector" ? [["Plugs into board", bsel] as [string, HTMLElement], ["Board connector", rsel] as [string, HTMLElement]] : []),
      ], it.kind === "splice" ? [] : [h("div", { class: "se-pcap" }, "Pins"), h("div", { class: "sy-pins" }, this.table(["Pin", "Name", "Board net", "Wires"], pinList(it).map((p, i) => { const bn = f && it.mates ? (f.parts.find((x) => x.ref === it.mates!.ref)?.pins.find((q) => q.pin === p)?.net || "") : ""; return [p, (it.pinNames && it.pinNames[i]) || "", bn, F.wiresOf(d).filter((w) => (w.from.conn === it.id && w.from.pin === p) || (w.to.conn === it.id && w.to.pin === p)).map((w) => w.name).join(", ")]; })))]);
      return;
    }
    if (it && F.isWire(it)) {
      const cab = select([["", "(none)"], ...F.cablesOf(d).map((c) => [c.id, c.name] as [string, string])], it.cable || "", (v) => this.he([{ op: "update", item: it.id, set: { cable: v } } as Edit]));
      (cab as unknown as { disabled: boolean }).disabled = !this.canEdit;
      const conns = new Map(F.connectorsOf(d).map((c) => [c.id, c]));
      this.propsPanel(`Wire: ${it.name}`, [this.field("Name", it.name, set("name")), this.field("From", `${conns.get(it.from.conn)?.name}.${it.from.pin}`, (v) => this.he([{ op: "update", item: it.id, set: { from: v } } as Edit])), this.field("To", `${conns.get(it.to.conn)?.name}.${it.to.pin}`, (v) => this.he([{ op: "update", item: it.id, set: { to: v } } as Edit])),
        this.field("Signal", F.str(it.signal), set("signal")), this.field("Colour (RD, BK/WH…)", F.str(it.color), set("color")), this.field("Gauge (AWG)", it.gauge ? String(it.gauge) : "", set("gauge", true)), this.field("Length (mm)", it.length ? String(it.length) : "", set("length", true)), this.field("Part number", F.str(it.mpn), set("mpn")), ["Cable", cab],
        ["Section / rating", h("span", { style: "padding:0 4px" }, it.gauge ? `${F.awgArea(it.gauge)} mm², ${F.awgAmps(it.gauge)} A bundled` : "")]]);
      return;
    }
    if (it && F.isCable(it)) {
      const sh = h("input", { type: "checkbox" }) as HTMLInputElement; sh.checked = !!it.shield; sh.disabled = !this.canEdit; sh.addEventListener("change", () => this.he([{ op: "update", item: it.id, set: { shield: sh.checked } } as Edit]));
      this.propsPanel(`Cable: ${it.name}`, [this.field("Name", it.name, set("name")), this.field("Cores", String(it.cores), set("cores", true)), ["Shielded", sh], this.field("Part number", F.str(it.mpn), set("mpn")), this.field("Manufacturer", F.str(it.manufacturer), set("manufacturer")), this.field("Description", F.str(it.description), set("description")), this.field("Length (mm)", it.length ? String(it.length) : "", set("length", true)),
        ["Wires in it", h("span", { style: "padding:0 4px;white-space:normal" }, F.wiresOf(d).filter((w) => w.cable === it.id).map((w) => w.name).join(", ") || "none: pick the cable on a wire")]]);
      return;
    }
    if (it && F.isPart(it)) {
      this.propsPanel(`Part: ${it.name}`, [this.field("Name", it.name, set("name")), this.field("Description", it.description, set("description")), this.field("Part number", F.str(it.mpn), set("mpn")), this.field("Quantity", String(it.qty), set("qty", true)), this.field("Unit (pcs, mm)", F.str(it.unit, "pcs"), set("unit"))]);
      return;
    }
    const s = F.harnessSettings(d);
    const st = (k: string, num = false) => (v: string) => this.he([{ op: "settings", [k]: num ? Number(v) : v.trim() } as Edit]);
    this.propsPanel("Harness", [this.field("Title", s.title, st("title")), this.field("Revision", s.revision, st("revision")), this.field("Company", s.company, st("company")), this.field("Drawn by", s.drawnBy, st("drawnBy")), this.field("Strip allowance (mm)", String(s.allowance), st("allowance", true))],
      [h("div", { style: "padding:8px;color:var(--ink-3);white-space:normal" }, "Add connectors (one that plugs into a board takes its pins and nets from it), then wires: pick Add Wire, click a pin, then another. Drag connectors to arrange the diagram; the drawing sheets follow.")]);
  }
  renderBottom(): void {
    const d = this.doc;
    this.bottom([["messages", `Messages (${this.msgs.filter((m) => m.severity !== "info").length})`], ["wires", "Cut List"], ["bom", "BOM"]]);
    if (!d) { this.bottomBody.innerHTML = ""; return; }
    if (this.bottomTab === "wires") { this.bottomBody.innerHTML = ""; const rows = wireTable(d); this.bottomBody.append(this.table(["Wire", "From", "To", "Signal", "Colour", "Gauge", "Length", "Cut", "Cable", "Terminal from", "Terminal to"], rows.map((w) => [w.name, w.from, w.to, w.signal, w.color, w.gauge, w.length || "", w.cut || "", w.cable, w.terminalFrom, w.terminalTo]), () => "", (i) => this.select(rows[i].id))); return; }
    if (this.bottomTab === "bom") { this.bottomBody.innerHTML = ""; this.bottomBody.append(this.table(["Item", "Qty", "Unit", "Part number", "Manufacturer", "Description", "References"], harnessBom(d).map((l) => [l.item, l.qty, l.unit, l.mpn, l.manufacturer, l.description, l.refs.join(", ")]))); return; }
    this.messages(this.msgs.map((m) => ({ ...m, go: () => m.item && this.select(m.item) })));
  }
  statusRight(): string { const d = this.doc; return d ? `${F.connectorsOf(d).length} connectors  ${F.wiresOf(d).length} wires  ${this.msgs.filter((m) => m.severity === "error").length} errors${this.tool === "wire" ? "  ·  Add Wire: click a pin, then another (Esc ends)" : ""}` : ""; }
  async deleteSelected(): Promise<void> { if (this.sel && this.doc && this.doc.items.has(this.sel)) { this.he([{ op: "remove", item: this.sel }]); this.sel = ""; } }
  override escape(): void { if (this.tool === "wire") { this.setTool("select"); return; } super.escape(); }
  override key(ev: KeyboardEvent): void {
    if (!this.canEdit) return; const k = ev.key.toLowerCase();
    if (k === "w") { ev.preventDefault(); this.setTool("wire"); } else if (k === "a") { ev.preventDefault(); void this.addConnector(); } else if (k === "s") { ev.preventDefault(); this.he([{ op: "add_splice" }]); }
  }
  async addConnector(): Promise<void> {
    const boards = this.ctx.docs.filter((x) => x.docType === "kicad_pcb");
    const bsel = select([["", "(not on a board)"], ...boards.map((b) => [b.docId, stem(b.path)] as [string, string])], "");
    const ref = textInput(""); ref.placeholder = "J1"; const pins = textInput(""); pins.placeholder = "from the board connector";
    const mpn = textInput(""); const term = textInput(""); const name = textInput(""); name.placeholder = "X1, X2…";
    for (const b of boards) this.follow(b.docId);
    if (!(await dialog("Add Connector", [["Name", name], ["Plugs into board", bsel], ["Board connector", ref], ["Pins", pins], ["Housing part number", mpn], ["Terminal part number", term]], 440, "Add"))) return;
    const e: Edit = { op: "add_connector" };
    if (name.value.trim()) e.name = name.value.trim(); if (pins.value.trim()) e.pins = Number(pins.value); if (mpn.value.trim()) e.mpn = mpn.value.trim(); if (term.value.trim()) e.terminal = { mpn: term.value.trim() };
    if (bsel.value) { if (!ref.value.trim()) { this.ctx.toast("Say which connector of the board it plugs into."); return; } e.mates = { board: bsel.value, ref: ref.value.trim() }; }
    if (this.he([e])) this.fitted = false;
  }
  async wireAll(): Promise<void> {
    const cs = F.connectorsOf(this.doc!).filter((c) => c.kind !== "splice"); const opts = cs.map((c) => [c.id, c.name] as [string, string]);
    const a = select(opts, cs[0].id), b = select(opts, cs[1].id); const map = select([["straight", "Straight (1 to 1)"], ["reverse", "Reversed (1 to N)"]], "straight");
    const g = textInput("24"); const len = textInput(""); const col = textInput("");
    if (!(await dialog("Wire Connectors Pin to Pin", [["From", a], ["To", b], ["Mapping", map], ["Gauge (AWG)", g], ["Length (mm)", len], ["Colour", col]], 420, "Wire"))) return;
    this.he([{ op: "wire_all", from: a.value, to: b.value, mapping: map.value, ...(g.value ? { gauge: Number(g.value) } : {}), ...(len.value ? { length: Number(len.value) } : {}), ...(col.value ? { color: col.value.toUpperCase() } : {}) } as Edit]);
  }
  async addCable(): Promise<void> {
    const cores = textInput("4"); const mpn = textInput(""); const len = textInput(""); const sh = h("input", { type: "checkbox" }) as HTMLInputElement;
    const sel = this.doc && this.doc.items.get(this.sel);
    if (!(await dialog("Add Cable", [["Cores", cores], ["Shielded", sh], ["Part number", mpn], ["Length (mm)", len]], 380, "Add"))) return;
    this.he([{ op: "add_cable", cores: Number(cores.value), shield: sh.checked, ...(mpn.value ? { mpn: mpn.value } : {}), ...(len.value ? { length: Number(len.value) } : {}), ...(sel && F.isWire(sel) ? { wires: [sel.id] } : {}) } as Edit]);
  }
  async addPart(): Promise<void> {
    const desc = textInput(""); desc.placeholder = "Heat shrink, 6 mm"; const mpn = textInput(""); const qty = textInput("1"); const unit = select([["pcs", "pieces"], ["mm", "mm"]], "pcs");
    if (!(await dialog("Add Part", [["Description", desc], ["Part number", mpn], ["Quantity", qty], ["Unit", unit]], 400, "Add"))) return;
    this.he([{ op: "add_part", description: desc.value, ...(mpn.value ? { mpn: mpn.value } : {}), qty: Number(qty.value) || 1, unit: unit.value } as Edit]);
  }
  async titleBlock(): Promise<void> {
    const s = F.harnessSettings(this.doc!); const t = textInput(s.title), r = textInput(s.revision), c = textInput(s.company), d = textInput(s.drawnBy), dt = textInput(s.date); dt.placeholder = "today";
    if (!(await dialog("Title Block", [["Title", t], ["Revision", r], ["Company", c], ["Drawn by", d], ["Date", dt]]))) return;
    this.he([{ op: "settings", title: t.value, revision: r.value, company: c.value, drawnBy: d.value, date: dt.value }]);
  }
  exportPdf(): void {
    const d = this.doc; if (!d || !this.fab) return;
    const r = this.fab.renderHarness(d, { projectName: this.ctx.project.name });
    saveFile(`${stem(this.ctx.doc.path)}.pdf`, this.fab.writePdf({ pages: r.pages, creator: "Junction", title: F.harnessSettings(d).title || stem(this.ctx.doc.path), subject: "Harness drawing", date: new Date() }), "application/pdf");
  }
  paint(): void {
    const c = this.setup2d(); if (!c) return; const { g, dpr } = c; const d = this.shown();
    g.fillStyle = getComputedStyle(this.canvasWrap).backgroundColor || "#222"; g.fillRect(0, 0, this.canvas.width, this.canvas.height);
    this.empty.textContent = !d ? this.status_.text : !this.fab ? "Loading…" : this.tab === "diagram" && !F.connectorsOf(d).length ? "Place > Add Connector puts the first connector of the harness." : "";
    if (!d || !this.fab) return;
    if (this.tab === "diagram") {
      const r = this.fab.renderHarness(d, { sheet: "diagram", noFrame: true, placing: { scale: 1, offset: [0, 0] }, selected: this.sel ? [this.sel] : [] });
      if (!this.fitted) { const e = wiringDiagram(d).extent; this.fitTo([e[0] - 10, e[1] - 10, e[2] + 10, e[3] + 10]); return; }
      g.setTransform(dpr * this.view.s, 0, 0, dpr * this.view.s, dpr * this.view.ox, dpr * this.view.oy);
      // the sheet's paper under the diagram
      const e = wiringDiagram(d).extent; g.fillStyle = "#FFFFFF"; g.fillRect(e[0] - 10, e[1] - 10, e[2] - e[0] + 20, e[3] - e[1] + 20);
      this.fab.paintPage(g, { ...r.pages[0], background: null }, false);
      if (this.wiring) {
        const cn = d.items.get(this.wiring.conn); if (cn && F.isConnector(cn)) {
          const gg = wiringDiagram(d).connectors.find((x) => x.id === cn.id); const row = gg && gg.rows.find((x) => x.pin === this.wiring!.pin);
          const y = row ? row.y : F.num(cn.y); const m = this.toWorld(this.mouse); const x = m[0] > (gg ? (gg.box[0] + gg.box[2]) / 2 : 0) ? (gg ? gg.box[2] : 0) : (gg ? gg.box[0] : 0);
          g.strokeStyle = "#3B82F6"; g.lineWidth = 0.5; g.setLineDash([1.5, 1]); g.beginPath(); g.moveTo(x, y); g.lineTo(m[0], m[1]); g.stroke(); g.setLineDash([]);
        }
      }
      return;
    }
    // a sheet of the drawing, fitted
    const r = this.fab.renderHarness(d, { projectName: this.ctx.project.name });
    const id = this.tab === "sheet:diagram" ? "diagram" : this.tab; const i = Math.max(0, r.sheets.findIndex((s: { id: string }) => s.id === id));
    const page = r.pages[i];
    if (!this.fitted) { this.fitTo([0, 0, page.w, page.h]); return; }
    g.setTransform(dpr * this.view.s, 0, 0, dpr * this.view.s, dpr * this.view.ox, dpr * this.view.oy);
    this.fab.paintPage(g, page, true);
  }
  down(ev: PointerEvent): void {
    this.canvas.focus(); if (this.panStart(ev)) return; if (this.tab !== "diagram" || !this.doc) return;
    const d = this.doc; const w = this.toWorld(this.screen(ev)); const hit = pickDiagram(wiringDiagram(d), d, w);
    if (this.tool === "wire" && this.canEdit) {
      if (hit && hit.kind === "pin") {
        if (!this.wiring) { this.wiring = { conn: hit.id, pin: hit.pin! }; }
        else { const from = this.wiring; this.wiring = null; if (from.conn !== hit.id || from.pin !== hit.pin) this.he([{ op: "add_wire", from: { conn: from.conn, pin: from.pin }, to: { conn: hit.id, pin: hit.pin! } } as unknown as Edit]); }
      } else this.wiring = null;
      this.schedule(); return;
    }
    this.sel = hit ? hit.id : "";
    if (hit && (hit.kind === "connector" || hit.kind === "pin")) { const c = d.items.get(hit.id)!; this.drag = { kind: "conn", id: hit.id, start: this.screen(ev), world: w, moved: false, ox: F.num(c.x), oy: F.num(c.y) }; this.canvas.setPointerCapture(ev.pointerId); }
    this.schedule();
  }
  move(ev: PointerEvent): void {
    this.mouse = this.screen(ev);
    if (this.panMove(ev)) return;
    if (this.wiring) { this.paint(); return; }
    const dr = this.drag; if (!dr || dr.kind !== "conn" || !this.doc || !this.canEdit) return;
    const p = this.screen(ev); if (!dr.moved && Math.hypot(p[0] - dr.start[0], p[1] - dr.start[1]) < 3) return; dr.moved = true;
    const w = this.toWorld(p); const nx = Math.round(dr.ox! + w[0] - dr.world[0]), ny = Math.round(dr.oy! + w[1] - dr.world[1]);
    const pv: ItemDoc = { ...this.doc, items: new Map(this.doc.items) }; pv.items.set(dr.id!, { ...pv.items.get(dr.id!)!, x: nx, y: ny }); this.preview = pv; dr.data = { x: nx, y: ny }; this.paint();
  }
  up(): void {
    const dr = this.drag; this.drag = null; this.preview = null;
    if (dr && dr.kind === "conn" && dr.moved && dr.data) this.he([{ op: "update", item: dr.id!, set: dr.data } as Edit]);
    this.schedule();
  }
  override context(ev: MouseEvent): void {
    if (this.tab !== "diagram" || !this.doc) return; const d = this.doc;
    const hit = pickDiagram(wiringDiagram(d), d, this.toWorld(this.screen(ev))); if (hit) this.sel = hit.id;
    const items: MenuEntry[] = hit ? [{ label: "Properties", run: () => this.select(hit.id) }, { label: "Delete", icon: "trash", run: () => void this.deleteSelected() }]
      : [{ label: "Add Connector...", icon: "add_component", run: () => void this.addConnector() }, { label: "Add Splice", run: () => this.he([{ op: "add_splice", ...(() => { const w = this.toWorld(this.screen(ev)); return { x: Math.round(w[0]), y: Math.round(w[1]) }; })() } as Edit]) }, { label: "Add Wire", icon: "add_line", run: () => this.setTool("wire") }, { label: "Zoom to Fit", run: () => { this.fitted = false; this.paint(); } }];
    showMenu(ev.clientX, ev.clientY, items); this.schedule();
  }
}

export function openSystemEditor(ctx: DocumentHostContext): { close(): void } { const e = new SystemEditor(ctx); (window as unknown as { JunctionSystem?: unknown }).JunctionSystem = e; return e; }
export function openHarnessEditor(ctx: DocumentHostContext): { close(): void } { const e = new HarnessEditor(ctx); (window as unknown as { JunctionHarness?: unknown }).JunctionHarness = e; return e; }
void toBoard;
