// drawing/frame.ts — the Drawing Editor: Junction's Draftsman, a frame of the board editor (File > Fabrication
// Outputs > Fabrication Drawings…), built like KiCad's other frames here (the simulator, the symbol editor): its own menu bar,
// toolbar, a tree of sheets and objects on the left, the sheet in the middle, the properties on the right.
//
// A drawing is a document of its own (drawing/format.ts, a `.jdrw` beside the board), opened over the collaboration
// socket like every document: two people editing a drawing see each other's edits, and undo is per person.  The
// pages are drawn by the fabrication writers (fab/drawing.ts) from the board open in the editor, and drawn again
// whenever the board changes, so the views, tables and dimensions always show the board as it is.
import { h, confirmBox, promptFields, promptText } from "../dialogs/dom";
import { E, toast } from "../dialogs/editor";
import { closeMenus, ensureStyle, showMenu, type MenuEntry } from "../symedit/ui";
import { bitmapButton } from "../../../shared/components/kicon-dom";
import { createSelect } from "../../../shared/components/kselect";
import { state, store } from "../editor/appstore";
import { fabContext, loadFab } from "../editor/fab-outputs";
import { api } from "../editor/util";
import { projectDocs } from "../editor/projectfile";
import { saveBlob } from "../editor/pcbdialogs/plot-out";
import { ItemDocSession, type SessionStatus } from "../../../shared/itemdoc/sync";
import { storedJournal } from "../../../shared/itemdoc/journal";
import { newId, type Item, type ItemChange, type ItemDoc, type Json, type JsonObject } from "../../../shared/itemdoc/itemdoc";
import * as F from "./format";
import type { KiCadFabApi } from "../fab/index";
import type { RenderedDrawing, RenderedObject } from "../fab/drawing";

type Box = [number, number, number, number];
interface DocEntry { docId: string; path: string; docType: string }

const S = {
  root: null as HTMLElement | null,
  fab: null as KiCadFabApi | null,
  entry: null as DocEntry | null,
  session: null as ItemDocSession | null,
  status: { state: "connecting", text: "connecting…", role: null, canEdit: false } as SessionStatus,
  r: null as RenderedDrawing | null,
  sheet: "",
  sel: "" as string,              // an object id, a sheet id, or "" (the drawing)
  tool: null as F.BoardObjectType | null,
  pending: null as null | { view: string; a: F.Anchor; at: [number, number] },   // a dimension's first end
  view: { s: 2, ox: 40, oy: 40 },
  fitted: "",
  boardV: -1, ctx: null as Awaited<ReturnType<typeof fabContext>> | null, anchors: null as null | { anchor: F.Anchor; x: number; y: number }[],
  drag: null as null | { id: string; x0: number; y0: number; dx: number; dy: number; moved: boolean; pan?: boolean; sx?: number; sy?: number; ox?: number; oy?: number },
  hover: "", mouse: [0, 0] as [number, number],
  unsub: null as null | (() => void), timer: 0, renderBusy: false, renderAgain: false,
};
let els: { menubar: HTMLElement; toolbar: HTMLElement; tree: HTMLElement; tabs: HTMLElement; canvasWrap: HTMLElement; canvas: HTMLCanvasElement; props: HTMLElement; status: HTMLElement; empty: HTMLElement; docSel: HTMLSelectElement };

const CSS = `
#drawframe[hidden]{display:none !important}
#drawframe .dw-tree{width:250px}
#drawframe .dw-side{width:310px}
#drawframe .se-canvas{background:var(--bench);cursor:default}
#drawframe .se-canvas.placing{cursor:crosshair}
#drawframe .dw-back{width:auto;gap:4px;padding:0 8px 0 4px;display:inline-flex;align-items:center;font:12px var(--ui,inherit);color:var(--ink)}
#drawframe .dw-docsel{height:24px;min-width:180px;max-width:260px;margin:0 4px}
#drawframe .se-row .warn{color:var(--warn);margin-left:auto;padding-left:6px}
#drawframe .se-row.sheet .nm{font-weight:600}
#drawframe .se-row.obj{padding-left:20px}
#drawframe .dw-start{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:auto}
#drawframe .dw-card{max-width:560px;padding:18px 22px;background:var(--panel);border:1px solid var(--line);border-radius:6px;box-shadow:var(--shadow)}
#drawframe .dw-card h3{margin:0 0 4px;font-size:14px}
#drawframe .dw-card p{margin:0 0 12px;color:var(--ink-2)}
#drawframe .dw-tpl{display:flex;flex-direction:column;gap:6px}
#drawframe .dw-tpl button{display:flex;flex-direction:column;align-items:flex-start;gap:2px;padding:8px 10px;text-align:left;background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:4px;cursor:pointer;font:inherit}
#drawframe .dw-tpl button:hover{border-color:var(--sel);background:var(--sel-soft)}
#drawframe .dw-tpl button span{color:var(--ink-3)}
#drawframe .dw-prob{padding:6px 8px;color:var(--warn);border-bottom:1px solid var(--line);white-space:normal}
#drawframe .se-prow .v button.txt{height:18px;margin:0 2px;padding:0 8px;background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:3px;font:inherit;cursor:pointer}
#drawframe .dw-status .sp{flex:1}
`;
let styled = false;
function ensureCss(): void { ensureStyle(); if (styled) return; styled = true; document.head.append(h("style", { id: "drawframe-css" }, CSS)); }

// ---------------------------------------------------------------- documents of the project

/** The board's folder in the project (a project may hold several PCBs, each in a folder of its own). */
function boardDir(): string {
  const docs = projectDocs(); const id = (state as unknown as { docId?: string | null }).docId;
  const b = docs.find((d) => d.docId === id && d.docType === "kicad_pcb") || docs.find((d) => d.docType === "kicad_pcb");
  return b && b.path.includes("/") ? b.path.slice(0, b.path.lastIndexOf("/") + 1) : "";
}
function drawingDocs(): DocEntry[] {
  const dir = boardDir();
  return projectDocs().filter((d) => d.docType === F.DRAWING_DOC_TYPE && d.path.startsWith(dir) && (dir || !d.path.slice(0, -5).includes(".kicad")));
}
const stem = (p: string): string => (p.split("/").pop() || p).replace(/\.jdrw$/i, "");
const LAST = (): string => `junction.drawing.last.${(state.project && state.project.projectId) || ""}`;
const canEdit = (): boolean => !!S.session && S.status.canEdit && !E.viewOnly;

// ---------------------------------------------------------------- open / close

export function isDrawingEditorOpen(): boolean { return !!S.root && !S.root.hidden; }

/** File > Fabrication Outputs > Fabrication Drawings…: the frame, with the drawing used last (or the start page). */
export async function openDrawingEditor(docId?: string): Promise<void> {
  const kdoc = E.kdoc as KDoc | null;
  if (!kdoc || kdoc.type !== "pcb") { toast("Open the board first: a drawing is drawn from the board."); return; }
  ensureCss();
  if (!S.root) { S.root = h("div", { class: "se-root", id: "drawframe" }); document.body.append(S.root); layout(); window.addEventListener("keydown", onKey, true); window.addEventListener("resize", paint); }
  S.root.hidden = false;
  // the page's view, for browser tests (scripts/drawings-ui.mjs) to turn page millimetres into screen points
  (window as unknown as { __drawView?: () => { s: number; ox: number; oy: number } }).__drawView = () => ({ ...S.view });
  try { S.fab = await loadFab(); } catch (e) { toast("The drawing writers could not be loaded: " + (e instanceof Error ? e.message : String(e))); closeDrawingEditor(); return; }
  if (!S.unsub) S.unsub = store.subscribe(() => { const v = store.get().document.version; if (v !== S.boardV && S.root && !S.root.hidden) schedule(350); });
  S.boardV = -1;
  const docs = drawingDocs();
  let want = docId ? docs.find((d) => d.docId === docId) : undefined;
  if (!want) { let last = ""; try { last = localStorage.getItem(LAST()) || ""; } catch { /* no storage */ } want = docs.find((d) => d.docId === last) || docs[0]; }
  if (want) openDoc(want); else { closeSession(); renderAll(); }
}
export function closeDrawingEditor(): void {
  if (!S.root) return;
  closeSession(); closeMenus();
  if (S.unsub) { S.unsub(); S.unsub = null; }
  window.removeEventListener("keydown", onKey, true); window.removeEventListener("resize", paint);
  S.root.remove(); S.root = null; S.r = null; S.ctx = null; S.anchors = null; S.fitted = ""; S.tool = null; S.pending = null;
}
function closeSession(): void { if (S.session) S.session.close(); S.session = null; S.entry = null; S.r = null; S.sel = ""; S.sheet = ""; }

function openDoc(d: DocEntry): void {
  closeSession();
  S.entry = d; S.fitted = "";
  try { localStorage.setItem(LAST(), d.docId); } catch { /* no storage */ }
  const signedIn = !!(state as unknown as { me?: unknown }).me;
  const sess = new ItemDocSession({
    docId: d.docId, signedIn, expectKind: F.DRAWING_KIND, journal: signedIn ? storedJournal(d.docId) : undefined,
    onChange: (ids) => { if (sess !== S.session) return; if (ids === null) S.fitted = S.fitted === d.docId ? S.fitted : ""; schedule(ids === null ? 0 : 30); },
    onStatus: (st) => { if (sess !== S.session) return; S.status = st; renderStatus(); renderToolbar(); },
    onNotice: (t) => toast(t),
  });
  S.session = sess; sess.start();
  renderAll();
}

/** A new drawing from a template, laid out for this board, beside it in drawings/. */
async function newDrawing(template: F.Template): Promise<void> {
  const project = state.project; if (!project || E.viewOnly) { toast("You can view this project but not add to it."); return; }
  const f = S.fab || await loadFab(); const ctx = await fabContext(); if (!ctx) return;
  const t = F.TEMPLATES.find((x) => x.id === template)!;
  const taken = new Set(projectDocs().map((d) => d.path.toLowerCase()));
  let name = t.title; for (let n = 2; taken.has(`${boardDir()}drawings/${name}.jdrw`.toLowerCase()); n++) name = `${t.title} ${n}`;
  const got = await promptText("New Drawing", "Name:", name, (v) => !!v.trim() && !/[\\/:*?"<>|]/.test(v) && !taken.has(`${boardDir()}drawings/${v.trim()}.jdrw`.toLowerCase()));
  if (!got) return;
  const board = f.drawingBoard(ctx);
  const tb = (ctx.doc as { titleBlock?: Record<string, string> }).titleBlock || {};
  const text = F.newDrawingText(template, board, { title: tb.title || ctx.projectName || "" });
  const path = `${boardDir()}drawings/${got.trim()}.jdrw`;
  try {
    const res = await api(`/api/projects/${project.projectId}/docs`, { method: "POST", body: JSON.stringify({ path, docType: F.DRAWING_DOC_TYPE }) }) as { docId?: string; path?: string };
    if (!res.docId) throw new Error("the server did not make the document");
    const r = await fetch(`/api/docs/${res.docId}/snapshots?seq=0`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: text });
    if (!r.ok) throw new Error(`the server answered ${r.status}`);
    const entry = { docId: res.docId, path: res.path || path, docType: F.DRAWING_DOC_TYPE };
    if (!project.docs.some((d) => d.docId === entry.docId)) project.docs.push(entry);
    store.set({ project: Object.assign({}, project) });
    openDoc(entry);
    toast(`${t.title} created: ${stem(entry.path)}`);
  } catch (e) { toast("The drawing could not be created: " + (e instanceof Error ? e.message : String(e)), 4000, undefined, "error"); }
}

async function deleteDrawing(): Promise<void> {
  const d = S.entry; if (!d || !canEdit()) return;
  if (!(await confirmBox("Delete Drawing", `Delete the drawing "${stem(d.path)}"? It can be brought back from the project's history.`, "Delete"))) return;
  try {
    await api(`/api/docs/${d.docId}`, { method: "DELETE" });
    const project = state.project; if (project) { project.docs = project.docs.filter((x) => x.docId !== d.docId); store.set({ project: Object.assign({}, project) }); }
    closeSession(); const next = drawingDocs()[0]; if (next) openDoc(next); else renderAll();
  } catch (e) { toast("The drawing could not be deleted: " + (e instanceof Error ? e.message : String(e))); }
}

// ---------------------------------------------------------------- editing

function commit(changes: ItemChange[]): void { if (!S.session || !changes.length) return; if (!canEdit()) { toast("You have view-only access to this drawing."); return; } S.session.commit(changes); }
function setProps(id: string, props: Record<string, Json | undefined>): void {
  const it = S.session && S.session.doc && S.session.doc.items.get(id); if (!it) return;
  const list = Object.entries(props).filter(([k, v]) => JSON.stringify(it[k]) !== JSON.stringify(v)).map(([k, v]) => (v === undefined ? { path: [k], del: true } : { path: [k], value: v as Json }));
  if (list.length) commit([{ id, kind: "MODIFIED", typeName: it.type, props: list }]);
}
const doc = (): ItemDoc | null => (S.session ? S.session.doc : null);
const item = (id: string): Item | undefined => { const d = doc(); return d ? d.items.get(id) : undefined; };

function addObject(type: F.ObjectType, props: JsonObject): void {
  const d = doc(); if (!d) return;
  const it = F.newObject(d, type, props);
  commit([{ id: it.id, kind: "ADDED", typeName: it.type, item: it }]);
  S.sel = it.id; renderTree(); renderProps();
}
function deleteSelected(): void {
  const d = doc(); if (!d || !S.sel) return; const it = d.items.get(S.sel); if (!it) return;
  if (it.type === "sheet") { void deleteSheet(it.id); return; }
  // a view takes its dimensions, details and sections with it
  const gone = [it, ...[...d.items.values()].filter((x) => x.view === it.id || x.of === it.id)];
  commit(gone.map((x) => ({ id: x.id, kind: "REMOVED", typeName: x.type })));
  S.sel = "";
}
function duplicateSelected(): void {
  const it = item(S.sel); if (!it || !F.isObjectType(it.type) || it.type === "dimension") return;
  const copy = JSON.parse(JSON.stringify(it)) as JsonObject; delete copy.id; delete copy.order; delete copy.letter;
  copy.name = `${F.strOf(it.name)} copy`; copy.x = F.num(it.x, 0) + 10; copy.y = F.num(it.y, 0) + 10;
  addObject(it.type, copy);
}
async function addSheet(): Promise<void> {
  const d = doc(); if (!d) return;
  const sheets = F.sheetsOf(d); const last = sheets[sheets.length - 1];
  const name = await promptText("Add Sheet", "Sheet name:", `Sheet ${sheets.length + 1}`, (v) => !!v.trim()); if (!name) return;
  const s: Item = { id: newId(), type: "sheet", name: name.trim(), order: F.lastOrder(d), paper: last ? last.paper : "A3", ...(last && last.portrait ? { portrait: true } : {}) };
  commit([{ id: s.id, kind: "ADDED", typeName: "sheet", item: s }]); S.sheet = s.id; S.sel = s.id; S.fitted = "";
}
async function deleteSheet(id: string): Promise<void> {
  const d = doc(); if (!d) return; const sheets = F.sheetsOf(d);
  if (sheets.length < 2) { toast("A drawing keeps at least one sheet."); return; }
  const s = d.items.get(id); if (!s) return;
  if (!(await confirmBox("Delete Sheet", `Delete sheet "${F.strOf(s.name)}" and everything on it?`, "Delete"))) return;
  const on = [...d.items.values()].filter((x) => F.sheetOf(d, x) === id && x.id !== id);
  commit([...on, s].map((x) => ({ id: x.id, kind: "REMOVED", typeName: x.type })));
  S.sheet = ""; S.sel = "";
}

// ---------------------------------------------------------------- rendering

function schedule(ms: number): void { if (S.timer) clearTimeout(S.timer); S.timer = window.setTimeout(() => { S.timer = 0; void render(); }, ms); }
async function render(): Promise<void> {
  if (!S.root || S.root.hidden) return;
  if (S.renderBusy) { S.renderAgain = true; return; }
  S.renderBusy = true;
  try {
    const d = doc();
    if (!d || !S.fab) { S.r = null; renderAll(); return; }
    const v = store.get().document.version;
    if (!S.ctx || v !== S.boardV) { S.ctx = await fabContext(); S.boardV = v; S.anchors = null; }
    if (!S.ctx) { S.r = null; renderAll(); return; }
    const sheets = F.sheetsOf(d);
    if (!sheets.some((s) => s.id === S.sheet)) S.sheet = sheets.length ? sheets[0].id : "";
    try { S.r = S.fab.drawing(S.ctx, d, { sheet: S.sheet }); }
    catch (e) { console.warn(e); S.r = null; toast("The drawing could not be drawn: " + (e instanceof Error ? e.message : String(e)), 4000, undefined, "error"); }
    if (S.fitted !== S.sheet + "|" + (S.entry ? S.entry.docId : "")) { fit(); S.fitted = S.sheet + "|" + (S.entry ? S.entry.docId : ""); }
    if (S.sel && !d.items.has(S.sel)) S.sel = "";
    renderAll();
  } finally {
    S.renderBusy = false;
    if (S.renderAgain) { S.renderAgain = false; schedule(0); }
  }
}

function curPage(): { w: number; h: number; items: unknown[] } | null {
  if (!S.r) return null; const i = S.r.sheets.findIndex((s) => s.id === S.sheet); return i >= 0 ? S.r.pages[i] as unknown as { w: number; h: number; items: unknown[] } : null;
}
function fit(): void {
  const p = curPage(); if (!p || !els) return;
  const W = els.canvasWrap.clientWidth || 800, H = els.canvasWrap.clientHeight || 600;
  const s = Math.min((W - 40) / p.w, (H - 40) / p.h);
  S.view = { s, ox: (W - p.w * s) / 2, oy: (H - p.h * s) / 2 };
  paint();
}
function zoom(k: number, at?: [number, number]): void {
  const W = els.canvasWrap.clientWidth, H = els.canvasWrap.clientHeight;
  const [cx, cy] = at || [W / 2, H / 2];
  const s = Math.max(0.2, Math.min(80, S.view.s * k)); const r = s / S.view.s;
  S.view = { s, ox: cx - (cx - S.view.ox) * r, oy: cy - (cy - S.view.oy) * r };
  paint(); renderStatus();
}
const toMm = (x: number, y: number): [number, number] => [(x - S.view.ox) / S.view.s, (y - S.view.oy) / S.view.s];

const cssVar = (n: string, d: string): string => { const v = getComputedStyle(S.root || document.documentElement).getPropertyValue(n).trim(); return v || d; };
function paint(): void {
  if (!S.root || !els) return;
  const c = els.canvas, wrap = els.canvasWrap, dpr = window.devicePixelRatio || 1;
  const W = wrap.clientWidth, H = wrap.clientHeight;
  if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
  const g = c.getContext("2d"); if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = cssVar("--bench", "#e5e7eb"); g.fillRect(0, 0, W, H);
  const p = curPage(); if (!p || !S.fab) return;
  const { s, ox, oy } = S.view;
  g.fillStyle = "rgba(0,0,0,.18)"; g.fillRect(ox + 3, oy + 3, p.w * s, p.h * s);
  // the page, with the dragged object's items moved by the drag
  let page = p as unknown as Parameters<KiCadFabApi["paintPage"]>[1];
  const ro = S.drag && !S.drag.pan && S.drag.moved ? objOf(S.drag.id) : null;
  if (ro && ro.range && S.drag) {
    const { dx, dy } = S.drag; const [a, b] = ro.range;
    const mv = (q: number[]): number[] => [q[0] + dx, q[1] + dy];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const items = (page.items as any[]).map((it, i) => (i < a || i >= b ? it : it.k === "line" ? { ...it, pts: it.pts.map(mv) } : it.k === "fill" ? { ...it, polys: it.polys.map((pl: number[][]) => pl.map(mv)) } : { ...it, x: it.x + dx, y: it.y + dy }));
    page = { ...page, items };
  }
  g.save(); g.setTransform(dpr * s, 0, 0, dpr * s, dpr * ox, dpr * oy);
  S.fab.paintPage(g, page, true);
  g.restore();
  // selection and hover outlines, screen pixels
  const outline = (id: string, color: string, dash: number[]): void => {
    const o = objOf(id); if (!o || !o.box || o.sheet !== S.sheet) return;
    const off = S.drag && !S.drag.pan && S.drag.id === id ? [S.drag.dx, S.drag.dy] : [0, 0];
    const x0 = ox + (o.box[0] + off[0]) * s - 3, y0 = oy + (o.box[1] + off[1]) * s - 3, x1 = ox + (o.box[2] + off[0]) * s + 3, y1 = oy + (o.box[3] + off[1]) * s + 3;
    g.setLineDash(dash); g.strokeStyle = color; g.lineWidth = 1.5; g.strokeRect(x0, y0, x1 - x0, y1 - y0); g.setLineDash([]);
  };
  if (S.hover && S.hover !== S.sel) outline(S.hover, "rgba(37,99,235,.45)", [4, 3]);
  if (S.sel) outline(S.sel, cssVar("--sel", "#2563eb"), []);
  // a dimension being placed: its first end, and a line to the cursor
  if (S.pending) {
    const v = item(S.pending.view); const box = S.r && S.r.facts.box;
    if (v && box) {
      const q = S.fab.drawingBoardToPage(v, box, S.pending.at[0], S.pending.at[1]);
      g.strokeStyle = "#1d4ed8"; g.lineWidth = 1; g.beginPath(); g.arc(ox + q[0] * s, oy + q[1] * s, 5, 0, Math.PI * 2); g.stroke();
      g.setLineDash([4, 3]); g.beginPath(); g.moveTo(ox + q[0] * s, oy + q[1] * s); g.lineTo(S.mouse[0], S.mouse[1]); g.stroke(); g.setLineDash([]);
    }
  }
}
const objOf = (id: string): RenderedObject | undefined => (S.r ? S.r.objects.find((o) => o.id === id) : undefined);

/** The object under a page point: the smallest box that holds it. */
function hitAt(x: number, y: number, types?: string[]): RenderedObject | null {
  if (!S.r) return null;
  let best: RenderedObject | null = null, area = Infinity; const m = 1.2;
  for (const o of S.r.objects) {
    if (o.sheet !== S.sheet || !o.box || (types && !types.includes(o.type))) continue;
    const b = o.box; if (x < b[0] - m || x > b[2] + m || y < b[1] - m || y > b[3] + m) continue;
    const a = (b[2] - b[0]) * (b[3] - b[1]); if (a < area) { area = a; best = o; }
  }
  return best;
}

// ---------------------------------------------------------------- placing

const TOOL_HINT: Record<F.BoardObjectType, string> = {
  board_view: "Click where the centre of the board view goes.",
  detail_view: "Click the area of a board view to enlarge.",
  section_view: "Click a board view where the cut goes (along its width).",
  drill_table: "Click where the drill table's top left corner goes.",
  cavity_table: "Click where the cavity table's top left corner goes.",
  layer_stack: "Click where the layer stack legend's top left corner goes.",
  bom_table: "Click where the bill of materials' top left corner goes.",
  notes: "Click where the notes go.",
  text: "Click where the text goes.",
  dimension: "Click the first point on a board view (corners, pads and parts snap).",
};
function setTool(t: F.BoardObjectType | null): void { S.tool = t; S.pending = null; if (els) els.canvasWrap.classList.toggle("placing", !!t); renderToolbar(); renderStatus(); paint(); }

async function anchorsNow(): Promise<{ anchor: F.Anchor; x: number; y: number }[]> {
  if (!S.anchors && S.fab && S.ctx) S.anchors = S.fab.drawingAnchors(S.ctx);
  return S.anchors || [];
}
/** The anchor nearest a page point of a view, within 3 mm on the page; else the point itself. */
async function snapAnchor(view: Item, px: number, py: number): Promise<{ a: F.Anchor; at: [number, number] }> {
  const box = S.r && S.r.facts.box; const f = S.fab!;
  const bp = f.drawingPageToBoard(view, box, px, py);
  let best: { a: F.Anchor; at: [number, number] } | null = null, bd = 3 / F.num(view.scale, 1);
  for (const c of await anchorsNow()) { const d = Math.hypot(c.x - bp[0], c.y - bp[1]); if (d < bd) { bd = d; best = { a: c.anchor, at: [c.x, c.y] }; } }
  return best || { a: { at: [+bp[0].toFixed(3), +bp[1].toFixed(3)] }, at: [bp[0], bp[1]] };
}

async function place(x: number, y: number): Promise<void> {
  const t = S.tool; const d = doc(); if (!t || !d || !S.r || !canEdit()) return;
  const sheet = S.sheet; const r = S.r; const box = r.facts.box;
  const page = curPage()!; const rx = +x.toFixed(1), ry = +y.toFixed(1);
  if (t === "board_view") {
    const bw = box ? box[2] - box[0] : 80, bh = box ? box[3] - box[1] : 60;
    addObject(t, { sheet, x: rx, y: ry, scale: F.fitScale(bw, bh, page.w * 0.45, page.h * 0.5) });
    setTool(null); return;
  }
  if (t === "detail_view" || t === "section_view" || t === "dimension") {
    const hit = hitAt(x, y, t === "dimension" ? ["board_view", "detail_view"] : ["board_view"]);
    if (!hit) { toast(t === "dimension" ? "Click on a board view or detail view." : "Click on a board view."); return; }
    const view = d.items.get(hit.id)!; const f = S.fab!;
    if (t === "detail_view") {
      const bp = f.drawingPageToBoard(view, box, x, y); const k = F.num(view.scale, 1);
      const half = 6 / k * 2;
      const scale = [1, 1.5, 2, 2.5, 3, 4, 5, 8, 10, 20].find((s) => s >= k * 3) || k * 3;
      const vb = hit.box!; const px = Math.min(page.w - 30, vb[2] + 20 + half * scale), py = Math.max(30, Math.min(page.h - 50, (vb[1] + vb[3]) / 2));
      addObject(t, { of: view.id, sheet, area: [+(bp[0] - half).toFixed(2), +(bp[1] - half).toFixed(2), +(bp[0] + half).toFixed(2), +(bp[1] + half).toFixed(2)], x: +px.toFixed(1), y: +py.toFixed(1), scale, side: view.side || "top", preset: view.preset || "assembly" });
      setTool(null); return;
    }
    if (t === "section_view") {
      const bp = f.drawingPageToBoard(view, box, x, y); const vb = hit.box!;
      addObject(t, { of: view.id, sheet, axis: "x", at: +bp[1].toFixed(2), x: +vb[0].toFixed(1), y: +Math.min(page.h - 40, vb[3] + 8).toFixed(1) });
      setTool(null); return;
    }
    // a dimension: first click its first end, second click its second
    const sn = await snapAnchor(view, x, y);
    if (!S.pending || S.pending.view !== view.id) { S.pending = { view: view.id, a: sn.a, at: sn.at }; renderStatus(); paint(); return; }
    const a = S.pending.a, p0 = S.pending.at; S.pending = null;
    const q0 = f.drawingBoardToPage(view, box, p0[0], p0[1]), q1 = f.drawingBoardToPage(view, box, sn.at[0], sn.at[1]);
    const dir = Math.abs(q1[0] - q0[0]) >= Math.abs(q1[1] - q0[1]) ? "horizontal" : "vertical";
    addObject(t, { view: view.id, a: a as unknown as Json, b: sn.a as unknown as Json, direction: dir, offset: 8 });
    renderStatus(); return;
  }
  addObject(t, { sheet, x: rx, y: ry });
  setTool(null);
}

// ---------------------------------------------------------------- input

function onPointerDown(ev: PointerEvent): void {
  closeMenus();
  const r = els.canvas.getBoundingClientRect(); const sx = ev.clientX - r.left, sy = ev.clientY - r.top;
  const [x, y] = toMm(sx, sy);
  if (ev.button === 1 || (ev.button === 0 && ev.shiftKey && !S.tool)) { S.drag = { id: "", x0: sx, y0: sy, dx: 0, dy: 0, moved: false, pan: true, ox: S.view.ox, oy: S.view.oy }; els.canvas.setPointerCapture(ev.pointerId); return; }
  if (ev.button === 2) { const hit = hitAt(x, y); if (hit) { S.sel = hit.id; renderTree(); renderProps(); paint(); } contextMenu(ev.clientX, ev.clientY); return; }
  if (ev.button !== 0) return;
  if (S.tool) { void place(x, y); return; }
  const hit = hitAt(x, y);
  S.sel = hit ? hit.id : (S.sheet || ""); renderTree(); renderProps(); paint();
  if (hit && canEdit()) { S.drag = { id: hit.id, x0: x, y0: y, dx: 0, dy: 0, moved: false }; els.canvas.setPointerCapture(ev.pointerId); }
}
function onPointerMove(ev: PointerEvent): void {
  const r = els.canvas.getBoundingClientRect(); const sx = ev.clientX - r.left, sy = ev.clientY - r.top;
  S.mouse = [sx, sy];
  const [x, y] = toMm(sx, sy);
  const dg = S.drag;
  if (dg && dg.pan) { S.view.ox = (dg.ox || 0) + sx - dg.x0; S.view.oy = (dg.oy || 0) + sy - dg.y0; paint(); return; }
  if (dg) {
    const snap = (v: number) => Math.round(v * 2) / 2;
    dg.dx = snap(x - dg.x0); dg.dy = snap(y - dg.y0);
    if (Math.abs(dg.dx) + Math.abs(dg.dy) > 0) dg.moved = true;
    paint(); renderStatus(x, y); return;
  }
  const hit = S.tool ? null : hitAt(x, y); const hv = hit ? hit.id : "";
  if (hv !== S.hover) { S.hover = hv; paint(); }
  else if (S.pending) paint();
  renderStatus(x, y);
}
function onPointerUp(): void {
  const dg = S.drag; S.drag = null; if (!dg || dg.pan || !dg.moved) { paint(); return; }
  const it = item(dg.id); if (!it) { paint(); return; }
  if (it.type === "dimension") {
    const dir = F.strOf(it.direction, "horizontal"), off = F.num(it.offset, 8);
    const next = dir === "vertical" ? off + dg.dx : dir === "horizontal" ? off - dg.dy : off;
    setProps(it.id, { offset: +next.toFixed(2) });
  } else setProps(it.id, { x: +(F.num(it.x, 0) + dg.dx).toFixed(2), y: +(F.num(it.y, 0) + dg.dy).toFixed(2) });
  paint();
}
function onWheel(ev: WheelEvent): void {
  ev.preventDefault();
  const r = els.canvas.getBoundingClientRect();
  if (ev.ctrlKey || ev.metaKey || Math.abs(ev.deltaY) >= Math.abs(ev.deltaX)) zoom(Math.pow(1.0018, -ev.deltaY), [ev.clientX - r.left, ev.clientY - r.top]);
  else { S.view.ox -= ev.deltaX; paint(); }
}
function onKey(ev: KeyboardEvent): void {
  if (!S.root || S.root.hidden || document.querySelector(".kd-overlay")) return;
  const t = ev.target as HTMLElement | null; if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "K-SELECT")) return;
  const mod = ev.ctrlKey || ev.metaKey, k = ev.key.toLowerCase(); let run: (() => void) | null = null;
  if (k === "escape") run = () => { if (S.tool || S.pending) setTool(null); else { S.sel = ""; renderTree(); renderProps(); paint(); } };
  else if (!mod && (k === "delete" || k === "backspace")) run = deleteSelected;
  else if (mod && k === "z" && !ev.shiftKey) run = () => { if (S.session) S.session.undo(); };
  else if (mod && (k === "y" || (k === "z" && ev.shiftKey))) run = () => { if (S.session) S.session.redo(); };
  else if (mod && k === "d") run = duplicateSelected;
  else if (mod && k === "w") run = closeDrawingEditor;
  else if (!mod && k === "home") run = fit;
  else if (!mod && (k === "+" || k === "=")) run = () => zoom(1.25);
  else if (!mod && (k === "-" || k === "_")) run = () => zoom(0.8);
  else if (!mod && k === "e" && S.sel) run = () => { const inp = els.props.querySelector<HTMLElement>("input,k-select"); if (inp) inp.focus(); };
  if (!run) return;
  ev.preventDefault(); ev.stopPropagation(); run();
}
function contextMenu(x: number, y: number): void {
  const it = item(S.sel); const obj = it && F.isObjectType(it.type);
  showMenu(x, y, [
    { label: "Properties", run: () => { const inp = els.props.querySelector<HTMLElement>("input,k-select"); if (inp) inp.focus(); }, enabled: () => !!it },
    { label: "Duplicate", key: "Ctrl+D", run: duplicateSelected, enabled: () => !!obj && it!.type !== "dimension" && canEdit() },
    { label: "Delete", key: "Del", run: deleteSelected, enabled: () => !!it && canEdit() },
    { sep: true },
    ...placeEntries(),
    { sep: true },
    { label: "Zoom to Fit", key: "Home", run: fit },
  ]);
}

// ---------------------------------------------------------------- chrome

const PLACE_ICONS: Record<F.BoardObjectType, string> = { board_view: "insert_module_board", detail_view: "zoom_area", section_view: "select_layer_pair", drill_table: "pad_table", layer_stack: "layers_manager", cavity_table: "pad_table", bom_table: "post_bom", notes: "add_textbox", text: "text", dimension: "add_aligned_dimension" };
function placeEntries(): MenuEntry[] {
  return F.OBJECT_TYPES.map((o) => ({ id: "drw_" + o.type, label: `Add ${o.title}`, icon: PLACE_ICONS[o.type], tip: o.note, run: () => setTool(o.type), enabled: () => canEdit() && !!S.r, check: () => S.tool === o.type }));
}
async function exportPdf(): Promise<void> {
  const d = doc(); if (!d || !S.fab) return; const ctx = S.ctx || await fabContext(); if (!ctx) return;
  try { const pdf = S.fab.drawingPdf(ctx, d); saveBlob(pdf, `${S.entry ? stem(S.entry.path) : "drawing"}.pdf`); toast(`Drawing exported: ${S.entry ? stem(S.entry.path) : "drawing"}.pdf`); }
  catch (e) { toast("The PDF could not be written: " + (e instanceof Error ? e.message : String(e)), 4000, undefined, "error"); }
}
async function printDrawing(): Promise<void> {
  const d = doc(); if (!d || !S.fab) return; const ctx = S.ctx || await fabContext(); if (!ctx) return;
  const pdf = S.fab.drawingPdf(ctx, d); const url = URL.createObjectURL(new Blob([pdf as BlobPart], { type: "application/pdf" }));
  const w = window.open(url, "_blank"); if (!w) saveBlob(pdf, `${S.entry ? stem(S.entry.path) : "drawing"}.pdf`);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
async function editTitleBlock(): Promise<void> {
  const d = doc(); if (!d) return; const s = F.settingsOf(d);
  const got = await promptFields("Title Block", [
    { key: "title", label: "Title", initial: F.strOf(s.title) }, { key: "revision", label: "Revision", initial: F.strOf(s.revision) }, { key: "company", label: "Company", initial: F.strOf(s.company) },
    { key: "drawnBy", label: "Drawn by", initial: F.strOf(s.drawnBy) }, { key: "checkedBy", label: "Checked by", initial: F.strOf(s.checkedBy) }, { key: "date", label: "Date (empty: today)", initial: F.strOf(s.date) },
  ]);
  if (!got) return;
  if (!d.items.has(F.DRAWING_ITEM_ID)) commit([{ id: F.DRAWING_ITEM_ID, kind: "ADDED", typeName: "drawing", item: { id: F.DRAWING_ITEM_ID, type: "drawing", units: "mm", ...got } }]);
  else setProps(F.DRAWING_ITEM_ID, got);
}

function menus(): [string, MenuEntry[]][] {
  const hasDoc = (): boolean => !!doc();
  const docs = drawingDocs();
  return [
    ["File", [
      { label: "New Drawing", sub: F.TEMPLATES.map((t) => ({ label: t.title + "...", tip: t.note, run: () => void newDrawing(t.id), enabled: () => !E.viewOnly })) },
      { label: "Open Drawing", sub: docs.length ? docs.map((d) => ({ label: stem(d.path), run: () => openDoc(d), check: () => !!S.entry && S.entry.docId === d.docId })) : [{ label: "(none yet)", enabled: () => false }], enabled: () => docs.length > 0 },
      { sep: true },
      { label: "Title Block...", icon: "sheetset", run: () => void editTitleBlock(), enabled: () => hasDoc() && canEdit() },
      { label: "Export PDF...", icon: "plot", key: "Ctrl+Shift+P", run: () => void exportPdf(), enabled: hasDoc },
      { label: "Print...", icon: "print_button", key: "Ctrl+P", run: () => void printDrawing(), enabled: hasDoc },
      { sep: true },
      { label: "Delete Drawing...", run: () => void deleteDrawing(), enabled: () => hasDoc() && canEdit() },
      { sep: true },
      { label: "Close", key: "Ctrl+W", run: closeDrawingEditor },
    ]],
    ["Edit", [
      { label: "Undo", icon: "undo", key: "Ctrl+Z", run: () => { if (S.session) S.session.undo(); }, enabled: () => !!S.session && S.session.canUndo },
      { label: "Redo", icon: "redo", key: "Ctrl+Y", run: () => { if (S.session) S.session.redo(); }, enabled: () => !!S.session && S.session.canRedo },
      { sep: true },
      { label: "Duplicate", icon: "duplicate", key: "Ctrl+D", run: duplicateSelected, enabled: () => { const it = item(S.sel); return !!it && F.isObjectType(it.type) && it.type !== "dimension" && canEdit(); } },
      { label: "Delete", key: "Del", run: deleteSelected, enabled: () => !!item(S.sel) && canEdit() },
    ]],
    ["View", [
      { label: "Zoom In", icon: "zoom_in", key: "+", run: () => zoom(1.25), enabled: hasDoc },
      { label: "Zoom Out", icon: "zoom_out", key: "-", run: () => zoom(0.8), enabled: hasDoc },
      { label: "Zoom to Fit", icon: "zoom_fit_in_page", key: "Home", run: fit, enabled: hasDoc },
      { sep: true },
      { label: "Redraw from Board", icon: "refresh", run: () => { S.boardV = -1; schedule(0); }, enabled: hasDoc },
    ]],
    ["Place", placeEntries()],
    ["Sheet", [
      { label: "Add Sheet...", icon: "add_hierarchical_subsheet", run: () => void addSheet(), enabled: () => hasDoc() && canEdit() },
      { label: "Delete Sheet...", run: () => void deleteSheet(S.sheet), enabled: () => hasDoc() && canEdit() && F.sheetsOf(doc()!).length > 1 },
      { label: "Sheet Properties", icon: "sheetset", run: () => { S.sel = S.sheet; renderTree(); renderProps(); }, enabled: hasDoc },
    ]],
  ];
}
function buildMenubar(): void {
  els.menubar.innerHTML = "";
  for (const [title, entries] of menus()) {
    const b = h("div", { class: "se-mb", "data-menu": title }, title);
    b.addEventListener("click", (ev) => { ev.stopPropagation(); const r = b.getBoundingClientRect(); b.classList.add("open"); showMenu(r.left, r.bottom, menus().find((m) => m[0] === title)![1], 0, { row: r, below: true } as never); });
    els.menubar.append(b);
  }
}

function layout(): void {
  const root = S.root!;
  const menubar = h("div", { class: "se-menubar" }), toolbar = h("div", { class: "se-tb" });
  const tree = h("div", { class: "se-tree dw-tree" }), side = h("div", { class: "se-side dw-side" });
  const props = h("div", { class: "se-props" }); side.append(props);
  const tabs = h("div", { class: "se-tabs" });
  const canvas = h("canvas", { tabindex: "0" }) as HTMLCanvasElement;
  const empty = h("div", { class: "se-empty" });
  const canvasWrap = h("div", { class: "se-canvas" }, canvas, empty);
  const status = h("div", { class: "se-status dw-status" });
  root.append(menubar, toolbar, h("div", { class: "se-main" }, tree, h("div", { class: "se-centre" }, tabs, canvasWrap), side), status);
  const docSel = createSelect(); docSel.className = "dw-docsel"; docSel.title = "Drawing";
  docSel.addEventListener("change", () => { const d = drawingDocs().find((x) => x.docId === docSel.value); if (d) openDoc(d); });
  els = { menubar, toolbar, tree, tabs, canvasWrap, canvas, props, status, empty, docSel };
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointerleave", () => { if (S.hover) { S.hover = ""; paint(); } });
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("contextmenu", (ev) => ev.preventDefault());
  canvas.addEventListener("dblclick", () => { const inp = els.props.querySelector<HTMLElement>("input,k-select"); if (inp) inp.focus(); });
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => paint()).observe(canvasWrap);
  buildMenubar();
}

function renderAll(): void {
  if (!S.root) return;
  buildMenubar(); renderToolbar(); renderTabs(); renderTree(); renderProps(); renderStatus(); renderEmpty(); paint();
}
function renderToolbar(): void {
  if (!els) return; const tb = els.toolbar; tb.innerHTML = "";
  const back = h("button", { class: "se-btn dw-back", title: "Back to the board editor (Ctrl+W)", onclick: closeDrawingEditor }, "◂ Board");
  tb.append(back, h("span", { class: "se-sep" }));
  // the drawings of this board
  const sel = els.docSel; sel.innerHTML = "";
  const docs = drawingDocs();
  for (const d of docs) { const o = document.createElement("option"); o.value = d.docId; o.textContent = stem(d.path); sel.append(o); }
  if (S.entry) sel.value = S.entry.docId;
  (sel as unknown as { disabled: boolean }).disabled = !docs.length;
  const btn = (icon: string, title: string, run: () => void, on = true, active = false): HTMLButtonElement => {
    const b = bitmapButton(icon, title, () => run(), { size: 22, disabled: !on, cls: "se-btn" + (active ? " on" : "") }); return b;
  };
  const has = !!doc();
  tb.append(sel,
    btn("plot", "Export PDF (Ctrl+Shift+P)", () => void exportPdf(), has), btn("print_button", "Print (Ctrl+P)", () => void printDrawing(), has),
    h("span", { class: "se-sep" }),
    btn("undo", "Undo (Ctrl+Z)", () => { if (S.session) S.session.undo(); }, !!S.session && S.session.canUndo), btn("redo", "Redo (Ctrl+Y)", () => { if (S.session) S.session.redo(); }, !!S.session && S.session.canRedo),
    h("span", { class: "se-sep" }),
    btn("zoom_in", "Zoom In (+)", () => zoom(1.25), has), btn("zoom_out", "Zoom Out (-)", () => zoom(0.8), has), btn("zoom_fit_in_page", "Zoom to Fit (Home)", fit, has), btn("refresh", "Redraw from the board", () => { S.boardV = -1; schedule(0); }, has),
    h("span", { class: "se-sep" }),
    btn("cursor", "Select (Esc)", () => setTool(null), has, !S.tool),
    ...F.OBJECT_TYPES.map((o) => btn(PLACE_ICONS[o.type], `Add ${o.title}\n${o.note}`, () => setTool(S.tool === o.type ? null : o.type), has && canEdit(), S.tool === o.type)),
    h("span", { class: "se-sep" }),
    btn("sheetset", "Title Block", () => void editTitleBlock(), has && canEdit()), btn("add_hierarchical_subsheet", "Add Sheet", () => void addSheet(), has && canEdit()),
  );
}
function renderTabs(): void {
  if (!els) return; els.tabs.innerHTML = ""; const d = doc(); if (!d) return;
  for (const s of F.sheetsOf(d)) {
    const tab = h("div", { class: "se-tab" + (s.id === S.sheet ? " cur" : ""), "data-sheet": s.id, title: `${s.paper}${s.portrait ? " portrait" : ""}` }, s.name);
    tab.addEventListener("click", () => { if (S.sheet === s.id) return; S.sheet = s.id; S.sel = ""; S.fitted = ""; schedule(0); renderTabs(); });
    tab.addEventListener("dblclick", () => { S.sel = s.id; renderTree(); renderProps(); });
    els.tabs.append(tab);
  }
}
function renderTree(): void {
  if (!els) return; const t = els.tree; t.innerHTML = ""; const d = doc();
  const list = h("div", { class: "se-list" });
  t.append(h("div", { class: "se-sfcap" }, S.entry ? stem(S.entry.path) : "Drawings"), list);
  if (!d) return;
  const row = (cls: string, label: string, ds: string, id: string, problem?: string): HTMLElement => {
    const r = h("div", { class: `se-row ${cls}${S.sel === id ? " cur" : ""}`, "data-id": id }, h("span", { class: "nm" }, label), ds ? h("span", { class: "ds" }, ds) : null, problem ? h("span", { class: "warn", title: problem }, "⚠") : null);
    r.addEventListener("click", () => { const it = d.items.get(id); const sh = it ? (it.type === "sheet" ? id : F.sheetOf(d, it)) : ""; S.sel = id; if (sh && sh !== S.sheet) { S.sheet = sh; S.fitted = ""; schedule(0); } renderTree(); renderTabs(); renderProps(); paint(); });
    return r;
  };
  list.append(row("", "Title block", F.strOf(F.settingsOf(d).title), F.DRAWING_ITEM_ID));
  for (const s of F.sheetsOf(d)) {
    list.append(row("sheet", s.name, s.paper, s.id));
    for (const o of F.objectsOn(d, s.id)) {
      const ro = objOf(o.id);
      const title = (F.OBJECT_TYPES.find((x) => x.type === o.type) || { title: o.type }).title;
      list.append(row("obj", F.strOf(o.name, title), title, o.id, ro && ro.problem ? ro.problem : undefined));
    }
  }
}

// ---------------------------------------------------------------- properties

type FieldKind = "text" | "num" | "check" | "select" | "anchor" | "lines" | "list" | "area";
interface Field { key: string; label: string; kind: FieldKind; options?: [string, string][]; group?: string; ro?: boolean }
const SCALE_OPTS: [string, string][] = [20, 10, 8, 5, 4, 3, 2.5, 2, 1.5, 1, 0.75, 0.5, 0.4, 0.25, 0.2, 0.1].map((k) => [String(k), F.scaleText(k)]);
function viewOptions(d: ItemDoc, types: string[]): [string, string][] { return [...d.items.values()].filter((x) => types.includes(x.type)).map((x) => [x.id, F.strOf(x.name, x.id)]); }
function fieldsFor(it: Item, d: ItemDoc): Field[] {
  const sheets: [string, string][] = F.sheetsOf(d).map((s) => [s.id, s.name]);
  const base: Field[] = [{ key: "name", label: "Name", kind: "text" }];
  const pos: Field[] = [{ key: "sheet", label: "Sheet", kind: "select", options: sheets }, { key: "x", label: "X (mm)", kind: "num" }, { key: "y", label: "Y (mm)", kind: "num" }];
  const view: Field[] = [
    { key: "side", label: "Side", kind: "select", options: [["top", "Top"], ["bottom", "Bottom (seen from below)"]], group: "View" },
    { key: "preset", label: "Shows", kind: "select", options: F.VIEW_PRESETS.map((p) => [p.id, p.title]), group: "View" },
    { key: "layers", label: "Layers", kind: "list", group: "View" },
    { key: "scale", label: "Scale", kind: "select", options: SCALE_OPTS, group: "View" },
    { key: "rotation", label: "Rotation", kind: "select", options: [["0", "0°"], ["90", "90°"], ["180", "180°"], ["270", "270°"]], group: "View" },
    { key: "label", label: "Label", kind: "text", group: "View" }, { key: "showScale", label: "Show scale", kind: "check", group: "View" },
    { key: "values", label: "Part values", kind: "check", group: "View" }, { key: "mono", label: "Black and white", kind: "check", group: "View" },
  ];
  switch (it.type) {
    case "drawing": return [{ key: "title", label: "Title", kind: "text" }, { key: "revision", label: "Revision", kind: "text" }, { key: "company", label: "Company", kind: "text" }, { key: "drawnBy", label: "Drawn by", kind: "text" }, { key: "checkedBy", label: "Checked by", kind: "text" }, { key: "date", label: "Date", kind: "text" }];
    case "sheet": return [{ key: "name", label: "Name", kind: "text" }, { key: "paper", label: "Paper", kind: "select", options: F.PAPER_NAMES.map((p) => [p, p]) }, { key: "portrait", label: "Portrait", kind: "check" }];
    case "board_view": return [...base, ...pos, ...view];
    case "detail_view": return [...base, ...pos, { key: "of", label: "Detail of", kind: "select", options: viewOptions(d, ["board_view"]), group: "Detail" }, { key: "letter", label: "Letter", kind: "text", group: "Detail" }, { key: "area", label: "Area (board mm)", kind: "area", group: "Detail" }, ...view.filter((f) => f.key !== "rotation")];
    case "section_view": return [...base, ...pos, { key: "of", label: "Cut on", kind: "select", options: viewOptions(d, ["board_view"]), group: "Section" }, { key: "letter", label: "Letter", kind: "text", group: "Section" },
      { key: "axis", label: "Cut along", kind: "select", options: [["x", "X (horizontal line)"], ["y", "Y (vertical line)"]], group: "Section" }, { key: "at", label: "At (board mm)", kind: "num", group: "Section" },
      { key: "scale", label: "Scale", kind: "select", options: SCALE_OPTS, group: "Section" }, { key: "exaggerate", label: "Thickness ×", kind: "num", group: "Section" }, { key: "label", label: "Label", kind: "text", group: "Section" }];
    case "drill_table": return [...base, ...pos, { key: "title", label: "Title", kind: "text", group: "Table" }, { key: "units", label: "Units", kind: "select", options: [["mm", "mm"], ["inch", "inch"]], group: "Table" }, { key: "symbols", label: "Symbols", kind: "check", group: "Table" }, { key: "w", label: "Width (mm)", kind: "num", group: "Table" }];
    case "cavity_table": return [...base, ...pos, { key: "title", label: "Title", kind: "text", group: "Table" }, { key: "columns", label: "Columns", kind: "list", group: "Table" }, { key: "w", label: "Width (mm)", kind: "num", group: "Table" }];
    case "layer_stack": return [...base, ...pos, { key: "title", label: "Title", kind: "text", group: "Table" }, { key: "columns", label: "Columns", kind: "list", group: "Table" }, { key: "graphic", label: "Stack drawing", kind: "check", group: "Table" }, { key: "w", label: "Width (mm)", kind: "num", group: "Table" }];
    case "bom_table": return [...base, ...pos, { key: "title", label: "Title", kind: "text", group: "Table" }, { key: "side", label: "Parts", kind: "select", options: [["all", "Both sides"], ["top", "Top side"], ["bottom", "Bottom side"]], group: "Table" },
      { key: "columns", label: "Columns", kind: "list", group: "Table" }, { key: "startRow", label: "From line", kind: "num", group: "Table" }, { key: "maxRows", label: "Max lines (0: all)", kind: "num", group: "Table" }, { key: "w", label: "Width (mm)", kind: "num", group: "Table" }];
    case "notes": return [...base, ...pos, { key: "title", label: "Title", kind: "text", group: "Notes" }, { key: "lines", label: "Notes", kind: "lines", group: "Notes" }, { key: "numbered", label: "Numbered", kind: "check", group: "Notes" }, { key: "w", label: "Width (mm)", kind: "num", group: "Notes" }, { key: "size", label: "Text size (mm)", kind: "num", group: "Notes" }];
    case "text": return [...base, ...pos, { key: "text", label: "Text", kind: "text", group: "Text" }, { key: "size", label: "Size (mm)", kind: "num", group: "Text" }, { key: "bold", label: "Bold", kind: "check", group: "Text" }];
    case "dimension": return [...base, { key: "view", label: "View", kind: "select", options: viewOptions(d, ["board_view", "detail_view"]), group: "Dimension" }, { key: "a", label: "From", kind: "anchor", group: "Dimension" }, { key: "b", label: "To", kind: "anchor", group: "Dimension" },
      { key: "direction", label: "Direction", kind: "select", options: [["horizontal", "Horizontal"], ["vertical", "Vertical"], ["aligned", "Aligned"]], group: "Dimension" }, { key: "offset", label: "Offset (mm)", kind: "num", group: "Dimension" },
      { key: "precision", label: "Decimals", kind: "num", group: "Dimension" }, { key: "units", label: "Units", kind: "select", options: [["mm", "mm"], ["inch", "inch"]], group: "Dimension" }, { key: "prefix", label: "Prefix", kind: "text", group: "Dimension" }, { key: "suffix", label: "Suffix", kind: "text", group: "Dimension" }];
  }
  return base;
}
function valueText(it: Item, f: Field): string {
  const v = it[f.key];
  if (f.kind === "anchor") return F.isAnchor(v) ? F.anchorToText(v) : "";
  if (f.kind === "list") return Array.isArray(v) ? v.map((x) => F.strOf(x)).join(", ") : "";
  if (f.kind === "area") return Array.isArray(v) ? v.map((x) => (typeof x === "number" ? +x.toFixed(3) : "")).join(", ") : "";
  if (f.kind === "lines") return Array.isArray(v) ? `${v.length} line${v.length === 1 ? "" : "s"}` : "0 lines";
  if (f.key === "scale" && typeof v === "number") return String(v);
  return v === undefined || v === null ? (f.kind === "select" && f.key === "rotation" ? "0" : "") : String(v);
}
function parseField(it: Item, f: Field, raw: string): { ok: true; v: Json | undefined } | { ok: false; why: string } {
  const s = raw.trim();
  if (f.kind === "num") { if (!s) return { ok: true, v: undefined }; const n = Number(s); return isFinite(n) ? { ok: true, v: n } : { ok: false, why: `${f.label}: a number` }; }
  if (f.kind === "anchor") { const a = F.anchorFromText(s); return a ? { ok: true, v: a as unknown as Json } : { ok: false, why: `${f.label}: a corner (top_left), an edge (left edge), a part (U1), a pad (J1.3) or x, y` }; }
  if (f.kind === "list") return { ok: true, v: s ? s.split(/\s*,\s*/).filter(Boolean) : undefined };
  if (f.kind === "area") { const n = s.split(/[\s,]+/).map(Number); return n.length === 4 && n.every(isFinite) ? { ok: true, v: n } : { ok: false, why: "Area: x0, y0, x1, y1 in board millimetres" }; }
  if (f.kind === "select" && (f.key === "scale" || f.key === "rotation")) return { ok: true, v: Number(s) };
  return { ok: true, v: s };
}
function renderProps(): void {
  if (!els) return; const p = els.props; p.innerHTML = ""; const d = doc();
  if (!d) return;
  const id = S.sel || F.DRAWING_ITEM_ID;
  const it = d.items.get(id) || (id === F.DRAWING_ITEM_ID ? F.settingsOf(d) : undefined);
  if (!it) return;
  const title = it.type === "drawing" ? "Title block" : it.type === "sheet" ? `Sheet: ${F.strOf(it.name)}` : `${(F.OBJECT_TYPES.find((x) => x.type === it.type) || { title: it.type }).title}: ${F.strOf(it.name)}`;
  p.append(h("div", { class: "se-pcap" }, title));
  const ro = objOf(it.id);
  if (ro && ro.problem) p.append(h("div", { class: "dw-prob" }, ro.problem));
  const grid = h("div", { class: "se-pgrid" }); p.append(grid);
  const editable = canEdit();
  let group = "";
  for (const f of fieldsFor(it, d)) {
    if (f.key === "layers" && it.preset !== "custom") continue;
    if (f.key === "values" && it.preset !== "assembly") continue;
    if (f.key === "mono" && it.preset !== "custom") continue;
    if (f.group && f.group !== group) { group = f.group; grid.append(h("div", { class: "se-pgroup" }, h("span", { class: "nm" }, group))); }
    const v = h("div", { class: "v" });
    const save = (raw: string): void => {
      const r = parseField(it, f, raw); if (!r.ok) { toast(r.why); renderProps(); return; }
      if (it.type === "drawing" && !d.items.has(F.DRAWING_ITEM_ID)) commit([{ id: F.DRAWING_ITEM_ID, kind: "ADDED", typeName: "drawing", item: { ...F.settingsOf(d), [f.key]: r.v } as Item }]);
      else setProps(it.id, { [f.key]: r.v });
    };
    if (f.kind === "check") {
      const cb = h("input", { type: "checkbox" }) as HTMLInputElement; cb.checked = f.key === "showScale" || f.key === "numbered" || f.key === "graphic" || f.key === "symbols" ? it[f.key] !== false : it[f.key] === true; cb.disabled = !editable;
      cb.addEventListener("change", () => setProps(it.id, { [f.key]: cb.checked })); v.append(h("span", { class: "cb" }, cb));
    } else if (f.kind === "select") {
      const sel = createSelect(); for (const [val, label] of f.options || []) { const o = document.createElement("option"); o.value = val; o.textContent = label; sel.append(o); }
      const cur = valueText(it, f); if (cur && !(f.options || []).some((o) => o[0] === cur)) { const o = document.createElement("option"); o.value = cur; o.textContent = f.key === "scale" ? F.scaleText(Number(cur)) : cur; sel.append(o); }
      sel.value = cur || (f.options && f.options[0] ? f.options[0][0] : ""); (sel as unknown as { disabled: boolean }).disabled = !editable;
      sel.addEventListener("change", () => save(sel.value)); v.append(sel);
    } else if (f.kind === "lines") {
      const b = h("button", { class: "txt", type: "button", disabled: !editable }, "Edit...") as HTMLButtonElement;
      b.addEventListener("click", async () => {
        const lines = Array.isArray(it.lines) ? (it.lines as Json[]).map((x) => F.strOf(x)) : [];
        const got = await promptFields("Notes", [{ key: "lines", label: `One note per line. Board facts: ${F.NOTE_VARIABLES.map((x) => "${" + x[0] + "}").join(" ")}`, initial: lines.join("\n"), multiline: true }], 560);
        if (got) setProps(it.id, { lines: got.lines.split(/\r?\n/).map((x) => x.trim()).filter(Boolean) });
      });
      v.append(h("span", { style: "padding:0 4px;color:var(--ink-2)" }, valueText(it, f)), b);
    } else {
      const inp = h("input", { type: "text", value: valueText(it, f) }) as HTMLInputElement; inp.disabled = !editable || !!f.ro;
      inp.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); inp.blur(); } else if (ev.key === "Escape") { inp.value = valueText(it, f); inp.blur(); } });
      inp.addEventListener("change", () => save(inp.value)); v.append(inp);
    }
    grid.append(h("div", { class: "se-prow" + (editable ? "" : " ro") }, h("div", { class: "k", title: f.label }, f.label), v));
  }
  // what the board says about the object, read-only
  if (ro && ro.facts) {
    grid.append(h("div", { class: "se-pgroup" }, h("span", { class: "nm" }, "From the board")));
    for (const [k, val] of Object.entries(ro.facts)) grid.append(h("div", { class: "se-prow ro" }, h("div", { class: "k" }, k.replace(/_/g, " ")), h("div", { class: "v" }, h("span", { style: "padding:0 4px" }, Array.isArray(val) ? val.map((x) => (typeof x === "number" ? +x.toFixed(3) : x)).join(", ") : typeof val === "number" ? String(+val.toFixed(4)) : String(val)))));
  }
}
function renderStatus(x?: number, y?: number): void {
  if (!els) return; const st = els.status; st.innerHTML = "";
  const conn = S.session ? `${S.status.state === "live" ? "Live" : S.status.text}${S.status.state === "live" && !S.status.canEdit ? " (view only)" : ""}` : "";
  const probs = S.r ? S.r.problems.length : 0;
  const hint = S.tool ? (S.tool === "dimension" && S.pending ? "Click the second point." : TOOL_HINT[S.tool]) : "";
  st.append(
    h("span", null, conn),
    h("span", null, S.r ? `Drawn from ${(E.kdoc as { fileName?: string } | null)?.fileName || "the board"}, live` : ""),
    h("span", { style: "color:var(--warn)", title: probs ? S.r!.problems.join("\n") : "" }, probs ? `⚠ ${probs} problem${probs === 1 ? "" : "s"}` : ""),
    h("span", { class: "sp" }, hint),
    h("span", null, x !== undefined && y !== undefined ? `X ${x.toFixed(2)}  Y ${y.toFixed(2)} mm` : ""),
    h("span", null, `Z ${(S.view.s / 3.78 * 100).toFixed(0)}%`),
  );
}
function renderEmpty(): void {
  if (!els) return; const e = els.empty; e.innerHTML = ""; e.className = "se-empty";
  if (S.session && S.session.doc) return;
  if (S.session) { e.append(h("div", null, S.status.state === "error" ? `The drawing could not be opened: ${S.status.text}` : "Opening the drawing…")); return; }
  // the start page: no drawing yet
  e.className = "dw-start";
  const card = h("div", { class: "dw-card" }, h("h3", null, "Drawings"),
    h("p", null, "A drawing is a document of fabrication and assembly sheets drawn from this board: board views, drill table, layer stack, bill of materials, notes and dimensions. It follows the board as it changes, and exports to PDF."));
  const tpl = h("div", { class: "dw-tpl" });
  for (const t of F.TEMPLATES) {
    const b = h("button", { type: "button", "data-template": t.id, disabled: E.viewOnly }, h("b", null, t.title), h("span", null, t.note)) as HTMLButtonElement;
    b.addEventListener("click", () => void newDrawing(t.id)); tpl.append(b);
  }
  card.append(tpl); e.append(card);
}
