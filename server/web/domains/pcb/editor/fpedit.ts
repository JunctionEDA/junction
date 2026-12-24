// editor/fpedit.ts — the Footprint Editor (pcbnew/footprint_edit_frame.cpp) on the board editor's machinery.
//
// A footprint opens at /p/{project}/edit?fp=<docId> (a .kicad_mod of the project, joined over the socket like any
// document: every edit is an item op, the undo list is the document's) or ?fp=board:<boardDocId>:<fpUuid> (Edit
// Footprint, Ctrl+E on the board: a private copy, FOOTPRINT_EDIT_FRAME::LoadFootprintFromBoard, that only Save
// writes back, through BOARD::ExchangeFootprint, as one "Update Footprint" step of the board).
//
//   modified ('*')   a library footprint differs from its newest snapshot; a board copy from what it was loaded as
//   Save             library: the file through KiCad's writer (canvas/footprint-doc.ts) becomes the newest
//                    snapshot (POST /api/docs/{id}/snapshots?seq=<head>); board copy: SaveFootprintToBoard
//   Revert           the newest snapshot (or the board's footprint) back, as one undoable step
//   New Footprint    CreateNewFootprint ("Untitled", REF** / value / ${REFERENCE}) as a new .kicad_mod document
//   Save As          the footprint under another name / library, as a new document
//   New Library      a <name>.pretty row in the project's fp-lib-table
//   Insert into PCB  the board tab (BroadcastChannel "kc-fpedit") carries it on the cursor, as KiCad's placement
import { loadPinnedLibs, setLibPinned } from "../library/pinned";
import { GENERATOR, GENERATOR_VERSION, SEXPR_FOOTPRINT_LIB_FILE_VERSION } from "../canvas/format-version";
import { setStatusBar, state, store } from "./appstore";
import { keyName } from "../../../shared/keys";
import { getInactiveMode, setInactiveMode } from "./panels/appearance";
import { E } from "./state";
import { showPane, syncSchModes } from "./panes";
import { commitObservers, setTool, toolCtx, undoStack } from "./tools";
import { api, toast } from "./util";
import { liveDocument, saveTextDocument, sendDocOps } from "./projectfile";
import { confirmBox, promptText, download } from "../dialogs/dom";
import { datasheetPartDialog } from "./datasheet";
import { listDialog, messageBox } from "./pcbdialogs/ui";
import { enumPadsDialog, footprintCheckerDialog, footprintUsersDialog, footprintPropertiesDialog, padTableDialog, pushPadDialog } from "./pcbdialogs/fp-editor";
import type { DocEntry, ProjectInfo } from "../../../shared/store";
import { footprintWizardDialog } from "./fpwizard";
import { showLibFootprintFieldsTable } from "./fp-lib-fields";
import { wizardFootprintTree } from "./fpwizard-model";
import { packLibrary, unpackLibrary } from "../tools/pcb-tools/packed-library";
import type { ActionHandler } from "./types";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
const W = window as unknown as { PcbTools: Any; KDialogs?: Any; KiCadLibrary?: Any };
const FD = (): Any => KiCadCanvas.footprintDoc;
const PT = () => W.PcbTools;
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));
/** The file version a new footprint is written with: FormatFootprintLibFile's SEXPR_FOOTPRINT_LIB_FILE_VERSION. */
const NEW_FILE_VERSION = SEXPR_FOOTPRINT_LIB_FILE_VERSION;

interface BoardCopy { boardDocId: string; fpUuid: string; uuidMap: Record<string, string>; link: string; reference: string; boardPath: string; text: string }
/** A footprint of a library outside the project (the official libraries): read-only, opened as a private copy. */
interface LibCopy { lib: string; name: string; text: string }
export const FP: { board: BoardCopy | null; lib: LibCopy | null; snapSeq: number; title: string; timer: number; padEdit: string | null; framed: boolean } = { board: null, lib: null, snapSeq: 0, title: "", timer: 0, padEdit: null, framed: false };

export const isFpEdit = (): boolean => E.DOC_TYPE === "footprint";
/** The open footprint is a private copy of a board footprint (nothing goes over the socket until Save). */
export const isFpPrivate = (): boolean => isFpEdit() && !!state.docId && state.docId.startsWith("board:");
/** The open footprint comes from a read-only library outside the project (nothing goes over the socket). */
export const isFpReadOnlyLib = (): boolean => isFpEdit() && !!state.docId && state.docId.startsWith("lib:");
export const libCopyId = (lib: string, name: string) => `lib:${lib}:${name}`;
export const boardCopyId = (boardDocId: string, fpUuid: string) => `board:${boardDocId}:${fpUuid}`;

// ---------------------------------------------------------------- libraries of the project
export interface FpLib { name: string; uri: string; footprints: { name: string; docId: string; path: string; descr?: string }[]; descr?: string; readOnly?: boolean; loaded?: boolean; pinned?: boolean }
/** "Lib:Name" of a footprint document: its .pretty folder is the library, the file name the footprint. */
export function fpLibIdOf(path: string): { lib: string; name: string } {
  const parts = path.split("/"); const file = parts.pop() || ""; const dir = parts.pop() || "";
  return { lib: dir.replace(/\.pretty$/i, ""), name: file.replace(/\.kicad_mod$/i, "") };
}
/** fp-lib-table rows: (lib (name "X")(type "KiCad")(uri "${KIPRJMOD}/X.pretty")(options "")(descr "")). */
export function parseLibTable(text: string): { name: string; uri: string; type: string; descr: string }[] {
  const t = text ? KiCadCanvas.parse(text) : null; if (!t) return [];
  return (KiCadCanvas.kids(t, "lib") as SNode[]).map((l) => ({ name: str((KiCadCanvas.kid(l, "name") || [])[1]), uri: str((KiCadCanvas.kid(l, "uri") || [])[1]), type: str((KiCadCanvas.kid(l, "type") || [])[1]), descr: str((KiCadCanvas.kid(l, "descr") || [])[1]) }))
    .filter((r) => r.name);
}
let libTableCache: { docId: string; rows: ReturnType<typeof parseLibTable> } | null = null;
const libTableDoc = (): DocEntry | undefined => (state.project ? state.project.docs.find((d) => d.path === "fp-lib-table") : undefined);
async function libTableRows(fresh = false): Promise<ReturnType<typeof parseLibTable>> {
  const d = libTableDoc(); if (!d) return [];
  if (!fresh && libTableCache && libTableCache.docId === d.docId) return libTableCache.rows;
  try { const r = await fetch(`/api/docs/${d.docId}/content?v=${Date.now()}`, { credentials: "same-origin" }); const rows = r.ok ? parseLibTable(await r.text()) : []; libTableCache = { docId: d.docId, rows }; return rows; } catch { return []; }
}
/** The libraries the Libraries pane lists: every .pretty folder of the project and every project row of fp-lib-table. */
export function projectFpLibs(): FpLib[] {
  const out = new Map<string, FpLib>();
  for (const r of libTableCache ? libTableCache.rows : []) if (/\$\{KIPRJMOD\}/.test(r.uri)) out.set(r.name, { name: r.name, uri: r.uri, footprints: [] });
  for (const d of state.project ? state.project.docs : []) {
    if (d.docType !== "footprint") continue;
    const { lib, name } = fpLibIdOf(d.path); if (!lib) continue;
    let l = out.get(lib); if (!l) { l = { name: lib, uri: "${KIPRJMOD}/" + d.path.split("/").slice(0, -1).join("/"), footprints: [] }; out.set(lib, l); }
    l.footprints.push({ name, docId: d.docId, path: d.path });
  }
  for (const l of out.values()) l.footprints.sort((a, b) => a.name.localeCompare(b.name));
  return Array.from(out.values()).sort((a, b) => a.name.localeCompare(b.name));
}
/** The folder a library's footprints are written to (its fp-lib-table uri under ${KIPRJMOD}). */
function libFolder(lib: FpLib): string { return lib.uri.replace(/^\$\{KIPRJMOD\}\/?/, "") || lib.name + ".pretty"; }
/** Publish the library list to the chrome (the Libraries pane). */
export function publishLibs(): void { store.set({ fpLibs: { libs: treeLibs(), current: state.docId || null, version: Date.now() } }); }

// ---------------------------------------------------------------- the libraries outside the project
/** The global (official) footprint libraries: GET /api/libs/footprints, each library's footprints on demand. */
const official: { list: { name: string; descr: string }[] | null; fps: Map<string, { n: string; d: string }[]>; loading: boolean } = { list: null, fps: new Map(), loading: false };
async function loadOfficialLibs(): Promise<void> {
  if (official.list || official.loading) return; official.loading = true;
  try {
    const r = await fetch("/api/libs/footprints", { credentials: "same-origin", headers: { accept: "application/json" } });
    const j = r.ok && /json/.test(r.headers.get("content-type") || "") ? await r.json() as { libraries?: { name: string; description?: string }[] } : null;
    official.list = j && Array.isArray(j.libraries) ? j.libraries.filter((l) => l && typeof l.name === "string").map((l) => ({ name: l.name, descr: l.description || "" })) : [];
  } catch { official.list = []; }
  official.loading = false; publishLibs();
}
async function loadOfficialLib(lib: string): Promise<void> {
  if (official.fps.has(lib)) return;
  official.fps.set(lib, []);
  try {
    const r = await fetch(`/api/libs/footprints/${encodeURIComponent(lib)}`, { credentials: "same-origin", headers: { accept: "application/json" } });
    const j = r.ok ? await r.json() as { footprints?: { n: string; d?: string }[] } : null;
    official.fps.set(lib, j && Array.isArray(j.footprints) ? j.footprints.filter((f) => f && f.n).map((f) => ({ n: f.n, d: f.d || "" })) : []);
  } catch { official.fps.delete(lib); }
  publishLibs();
}
/** Pinned footprint libraries (LIB_TREE_MODEL_ADAPTER "pinned_footprint_libs"), shared with the footprint chooser (library/pinned.ts). */
export function pinnedFpLibs(): Set<string> { return loadPinnedLibs("footprint"); }
function setPinnedFpLib(name: string, on: boolean): void { setLibPinned("footprint", name, on); publishLibs(); }
/** The library tree's selection (LIB_TREE::GetSelectedLibId): a library, or one of its footprints. */
let treeSel: { lib: string; docId?: string } | null = null;
/** FOOTPRINT_EDIT_FRAME::GetTargetFPID: the tree's selection, else the open footprint. */
function targetLibName(): string {
  if (treeSel && treeSel.lib) return treeSel.lib;
  if (isFpReadOnlyLib()) return state.docId!.slice(4).split(":")[0];
  return state.doc && state.doc.docType === "footprint" && !isFpPrivate() ? fpLibIdOf(state.doc.path).lib : "";
}
/** FOOTPRINT_EDIT_FRAME's library tree: every library of the project and the global ones, by StrNumCmp. */
export function treeLibs(): FpLib[] {
  const out = projectFpLibs().map((l) => Object.assign({}, l, { descr: (libTableCache ? libTableCache.rows : []).find((r) => r.name === l.name)?.descr || "", loaded: true }));
  const have = new Set(out.map((l) => l.name));
  for (const g of official.list || []) {
    if (have.has(g.name)) continue;
    const names = official.fps.get(g.name);
    out.push({ name: g.name, uri: "${KICAD10_FOOTPRINT_DIR}/" + g.name + ".pretty", descr: g.descr, readOnly: true, loaded: !!names,
      footprints: (names || []).map((f) => ({ name: f.n, docId: libCopyId(g.name, f.n), path: g.name + ".pretty/" + f.n + ".kicad_mod", descr: f.d })) });
  }
  // FP_TREE_SYNCHRONIZING_ADAPTER DESC_COL: the open footprint's own description
  if (E.kdoc && E.kdoc.fpEditor && state.docId) { const d = KiCadCanvas.footprintDoc.headerKids(E.kdoc, "descr")[0]; for (const l of out) for (const f of l.footprints) if (f.docId === state.docId) f.descr = d ? str(d[1]) : ""; }
  const cmp = PT() && PT().pad ? PT().pad.strNumCmp : (a: string, b: string) => a.localeCompare(b);
  const pinned = pinnedFpLibs();
  return out.sort((a, b) => (pinned.has(a.name) !== pinned.has(b.name) ? (pinned.has(a.name) ? -1 : 1) : cmp(a.name, b.name))).map((l) => (pinned.has(l.name) ? Object.assign(l, { pinned: true }) : l));
}

// ---------------------------------------------------------------- opening
/** The ?fp= value of the address bar. */
export const fpParam = (): string | null => new URLSearchParams(location.search).get("fp");

/** A board footprint as the editor gets it: the live board (snapshot + journal) normalised by editableCopy. */
async function loadBoardCopy(boardDocId: string, fpUuid: string, info: ProjectInfo): Promise<BoardCopy | null> {
  const board = info.docs.find((d) => d.docId === boardDocId); if (!board) return null;
  let file = "", ops: { changes: KChange[] }[] = [];
  try { const live = await liveDocument(boardDocId); file = live.file; ops = live.ops; }
  catch { try { const r = await fetch(`/api/docs/${boardDocId}/content?v=${Date.now()}`, { credentials: "same-origin" }); if (r.ok) file = await r.text(); } catch { /* reported below */ } }
  if (!file) return null;
  const bd = KiCadCanvas.parseDoc(file, "kicad_pcb");
  for (const op of ops) for (const c of op.changes || []) { try { KiCadCanvas.applyChange(bd, c, 1e6); } catch { /* a change the board no longer takes */ } }
  const it = bd.items.get(fpUuid); if (!it || it.kind !== "footprint") return null;
  const m = /\(version (\d+)\)/.exec(file.slice(0, 200));
  const e = PT().exchange.editableCopy(it.node, m ? Number(m[1]) : NEW_FILE_VERSION);
  // the editor names it by its FPID item name (a .kicad_mod has no library part)
  const name = str(e.node[1]); const colon = name.indexOf(":"); if (colon >= 0) e.node[1] = name.slice(colon + 1);
  const text = FD().prettify(KiCadCanvas.serialize(e.node));
  return { boardDocId, fpUuid, uuidMap: e.uuidMap, link: e.link, reference: e.reference, boardPath: board.path, text };
}

/** openEditor: the document ?fp= names (a library footprint, or a board footprint's private copy). */
export async function fpEntryFor(info: ProjectInfo, param: string): Promise<DocEntry | null> {
  if (param.startsWith("board:")) {
    const [, b, u] = param.split(":");
    const copy = await loadBoardCopy(b, u, info);
    if (!copy) { toast("Unable to find the footprint on the main board.", 4000); return null; }
    FP.board = copy;
    return { docId: boardCopyId(b, u), path: copy.reference + " [" + copy.boardPath + "]", docType: "footprint" };
  }
  FP.board = null;
  if (param.startsWith("lib:")) {
    const rest = param.slice(4); const i = rest.indexOf(":"); const lib = rest.slice(0, i), name = rest.slice(i + 1);
    const text = await fetchLibFootprint(lib, name);
    if (!text) { toast(`Footprint '${name}' not found in library '${lib}'.`, 4000); return null; }
    FP.lib = { lib, name, text };
    return { docId: libCopyId(lib, name), path: lib + ".pretty/" + name + ".kicad_mod", docType: "footprint" };
  }
  FP.lib = null;
  return info.docs.find((d) => d.docId === param && d.docType === "footprint") || null;
}
/** A footprint of a global library, as KiCad's library writes it. */
async function fetchLibFootprint(lib: string, name: string): Promise<string | null> {
  try {
    const r = await fetch(`/api/libs/footprints/${encodeURIComponent(lib)}/${encodeURIComponent(name)}`, { credentials: "same-origin", headers: { accept: "application/json" } });
    if (!r.ok) return null; const j = await r.json() as { footprint?: string };
    return j && typeof j.footprint === "string" ? j.footprint : null;
  } catch { return null; }
}

/** openDoc: the text of a private board copy (null for a document the server holds). */
export function privateText(doc: DocEntry): string | null {
  if (doc.docType !== "footprint") return null;
  if (doc.docId.startsWith("lib:")) return FP.lib && libCopyId(FP.lib.lib, FP.lib.name) === doc.docId ? FP.lib.text : null;
  return doc.docId.startsWith("board:") && FP.board && boardCopyId(FP.board.boardDocId, FP.board.fpUuid) === doc.docId ? FP.board.text : null;
}

/** After the text loaded: the snapshot seq it came from, the title, the pad dialog for pads, the libraries. */
export function onFootprintOpened(snapSeq: number): void {
  FP.snapSeq = snapSeq;
  if (state.project && state.docId) rememberFootprint(state.project.projectId, state.docId);
  // FOOTPRINT_EDITOR_SETTINGS' design settings for new graphics and text, never the project board's
  if (PT() && PT().useFootprintEditorDefaults) PT().useFootprintEditorDefaults(true);
  syncSchModes();   // the Line Modes radio shows this frame's own mode (LEADER_MODE::DEG45 unless changed here)
  if (!FP.framed) {
    // FOOTPRINT_EDIT_FRAME's constructor: SetActiveLayer( F_SilkS )
    FP.framed = true;
    E.activeLayer = "F.SilkS"; E.renderOpts.activeLayer = "F.SilkS"; store.slice("viewport", { activeLayer: "F.SilkS" });
    const mod = CollabTools.pcb as Any; if (mod && mod.setLayer) { try { mod.setLayer(toolCtx(), "F.SilkS"); } catch { /* module without layer API */ } }
  }
  hookPadDialog();
  libTableRows().then(publishLibs).catch(() => publishLibs());
  void loadOfficialLibs();
  // FOOTPRINT_EDIT_FRAME::UpdateMsgPanel's infobar: a footprint of a library that cannot be written
  if (isFpReadOnlyLib()) toast("Library is read-only.  Changes cannot be saved to this library.", 0);   // ShowMessage: stays until closed
  refreshTitle();
  clearInterval(FP.timer);
  FP.timer = window.setInterval(() => { if (!isFpEdit()) { clearInterval(FP.timer); FP.timer = 0; document.title = FP.title = ""; return; } refreshTitle(); }, 700);
  if (isFpPrivate() && FP.board) setStatusBar({ message: `Footprint ${FP.board.reference} from ${FP.board.boardPath}` });
}

/** The window title: KiCad's "Footprint Editor", after the footprint (lib:name, '*' when modified). */
export function refreshTitle(): void {
  if (!isFpEdit() || !E.kdoc) return;
  const name = FD().footprintName(E.kdoc);
  const lib = isFpPrivate() ? "" : state.doc ? fpLibIdOf(state.doc.path).lib : "";
  const mod = FD().footprintModified(E.kdoc);
  const t = `${isFpPrivate() && FP.board ? FP.board.reference : (lib ? lib + ":" : "") + name}${mod ? " *" : ""} — Footprint Editor`;
  if (t !== FP.title) { FP.title = t; document.title = t; store.set({ fpTitle: { label: (lib ? lib + ":" : "") + name, modified: mod, fromBoard: isFpPrivate() } }); }
}
commitObservers.push((phase) => { if (phase === "after" && isFpEdit()) refreshTitle(); });

// ---------------------------------------------------------------- Pad Properties on a pad of the footprint itself
/** DIALOG_PAD_PROPERTIES works on a footprint's pad: the pad goes in a footprint at the origin, the commit comes back as the pad's own change. */
export function fpPadProperties(ctx: ToolCtx, pad: KItem): boolean {
  const mod = CollabTools.pcb as Any; if (!mod || !mod.padProperties) return false;
  const host: KItem = { id: "__fpedit_host", kind: "footprint", node: ["footprint", "", ["layer", "F.Cu"], ["at", 0, 0], KiCadCanvas.cloneNode(pad.node)] } as Any;
  const proxy = Object.assign({}, ctx, {
    commit(changes: KChange[], label?: string) {
      const c = changes.find((x) => x.id === host.id); if (!c || !c.sexpr) return;
      const t = KiCadCanvas.parse(c.sexpr); const fp = t && (t[0] === "footprint" ? t : KiCadCanvas.kid(t, "footprint")); const np = fp && KiCadCanvas.kid(fp, "pad");
      if (!np) return;
      ctx.commit([PT().replacedChange(pad, np)], label);
    },
  });
  return mod.padProperties(proxy, host, 0) !== false;
}
function hookPadDialog(): void {
  const KD = W.KDialogs; if (!KD || KD.__fpHooked) return;
  const orig = KD.openItem;
  KD.openItem = (ctx: ToolCtx, it: KItem, opts?: unknown) => (it && it.kind === "pad" && ctx.doc && (ctx.doc as Any).fpEditor ? fpPadProperties(ctx, it) : orig(ctx, it, opts));
  KD.__fpHooked = true;
}

// ---------------------------------------------------------------- save / revert
async function waitPending(ms: number): Promise<void> { const t0 = Date.now(); while (E.pendingOps.size && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 50)); }

/** FOOTPRINT_EDIT_FRAME::SaveFootprint: the file KiCad would write becomes the newest snapshot. */
export async function saveFootprint(): Promise<boolean> {
  if (!E.kdoc || !isFpEdit()) return false;
  // PAD_TOOL::InPadEditMode: the pad is recombined first (PCB_ACTIONS::recombinePad), so the file holds the custom pad
  if (FP.padEdit && !E.viewOnly) exitPadEditMode();
  if (isFpPrivate()) return saveToBoard();
  if (isFpReadOnlyLib() && FP.lib) {
    // SaveFootprintInLibrary into a library that cannot be written
    messageBox("Error", `Footprint '${FD().footprintName(E.kdoc)}' could not be saved to library '${FP.lib.lib}'.`, [{ label: "OK" }]);
    return false;
  }
  if (E.viewOnly) { toast("You can view this project but not change it"); return false; }
  const text = FD().serializeFootprintDoc(E.kdoc);
  await waitPending(4000);
  if (E.pendingOps.size) { toast("Not connected — the footprint is saved once the connection is back", 4000); return false; }
  const docId = state.docId!; const seq = Math.max(E.lastSeq, FP.snapSeq);
  const r = await fetch(`/api/docs/${docId}/snapshots?seq=${seq}&saved=true`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: text });
  const { lib, name } = fpLibIdOf(state.doc!.path);
  if (!r.ok) { toast(`Footprint '${name}' could not be saved to library '${lib}'.`, 5000); return false; }
  FD().markFootprintSaved(E.kdoc, text); FP.snapSeq = seq;
  // a .pretty footprint's name is its file name: a renamed footprint is saved under the new name and the old entry
  // goes (SaveFootprintInLibrary, then DeleteFootprintFromLibrary of the name it was loaded with)
  const newName = FD().footprintName(E.kdoc);
  if (newName && newName !== name && !/[\\/:"*?<>|]/.test(newName)) {
    const path = state.doc!.path.split("/").slice(0, -1).concat(newName + ".kicad_mod").join("/");
    const pr = await fetch(`/api/docs/${docId}`, { method: "PATCH", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) }).catch(() => null);
    if (pr && pr.ok) {
      const d = state.project && state.project.docs.find((x) => x.docId === docId); if (d) d.path = path;
      if (state.doc) state.doc.path = path;
      if (state.project) store.set({ project: Object.assign({}, state.project) });
      publishLibs(); refreshTitle();
      setStatusBar({ message: `Footprint '${newName}' saved in library '${lib}'.` });
      return true;
    }
    toast(pr && (pr.status === 404 || pr.status === 405) ? "This server cannot rename files yet" : `Footprint '${name}' could not be renamed to '${newName}'.`, 5000);
  }
  refreshTitle();
  setStatusBar({ message: `Footprint '${name}' saved in library '${lib}'.` });
  return true;
}

/** Changes that take the open footprint to `text` (a saved version): one step, so Undo brings the edits back. */
function changesTo(text: string): KChange[] { return changesBetween(E.kdoc!, text); }
/** Changes that take footprint document `doc` to the footprint `text`. */
function changesBetween(doc: KDoc, text: string): KChange[] {
  const target = KiCadCanvas.parseDoc(text, "footprint");
  const out: KChange[] = [];
  const wrap = (n: SNode) => PT().wrapBoard(n);
  for (const [id, it] of target.items) {
    const cur = doc.items.get(id);
    if (!cur) out.push({ id, kind: "ADDED", typeName: PT().typeNameOf(it), sexpr: wrap(it.node) });
    else if (KiCadCanvas.serialize(cur.node) !== KiCadCanvas.serialize(it.node)) out.push({ id, kind: "MODIFIED", typeName: PT().typeNameOf(it), sexpr: wrap(it.node) });
  }
  for (const [id, it] of doc.items) if (!target.items.has(id)) out.push({ id, kind: "REMOVED", typeName: PT().typeNameOf(it), properties: [] });
  const h = FD().footprintHeaderSexpr(target); if (h !== FD().footprintHeaderSexpr(doc)) out.push({ id: "footprint", kind: "MODIFIED", typeName: "FOOTPRINT", sexpr: h });
  return out;
}

/** FOOTPRINT_EDIT_FRAME::RevertFootprint. */
export async function revertFootprint(): Promise<void> {
  if (!E.kdoc || !isFpEdit() || !FD().footprintModified(E.kdoc)) return;
  const name = FD().footprintName(E.kdoc);
  const msg = isFpPrivate() && FP.board ? `Revert '${FP.board.reference}' to version from board?` : `Revert '${name}' to last version saved?`;
  if (!(await confirmBox("Confirmation", msg + "\n\nYour current changes will be permanently lost.", "Revert"))) return;
  let text: string | null = null;
  if (isFpPrivate() && FP.board) text = FP.board.text;
  else if (isFpReadOnlyLib() && FP.lib) text = FP.lib.text;
  else { try { const r = await fetch(`/api/docs/${state.docId}/content?v=${Date.now()}`, { credentials: "same-origin" }); if (r.ok) text = await r.text(); } catch { /* below */ } }
  if (!text) { toast("The saved footprint could not be read"); return; }
  const ch = changesTo(text); if (!ch.length) return;
  toolCtx().commit(ch, "Revert");
  FD().markFootprintSaved(E.kdoc, FD().serializeFootprintDoc(E.kdoc)); refreshTitle();
}

// ---------------------------------------------------------------- write back to the board
const bc: BroadcastChannel | null = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("kc-fpedit") : null;
/** This tab, as the board side of the channel names itself. */
const tabId = Math.random().toString(36).slice(2) + Date.now().toString(36);
let reqN = 0;
const waiting = new Map<string, { offer: (tab: string, ok: boolean, msg?: string) => void; reply: (ok: boolean, msg?: string) => void }>();
/**
 * A request to the board tabs: every board tab that could take it offers, the first that can is told to go, and only
 * that one applies it (KiCad has one board frame: two tabs of the same board must not both commit the update).
 */
function ask(msg: Record<string, unknown>, timeoutMs = 1200): Promise<{ ok: boolean; msg?: string } | null> {
  if (!bc) return Promise.resolve(null);
  const reqId = `${Date.now().toString(36)}-${++reqN}-${tabId}`;
  return new Promise((resolve) => {
    let chosen = false; let refusal: { ok: boolean; msg?: string } | null = null;
    const done = (r: { ok: boolean; msg?: string } | null) => { clearTimeout(t); waiting.delete(reqId); resolve(r); };
    const t = setTimeout(() => done(chosen ? { ok: false, msg: "The board did not answer." } : refusal), timeoutMs);
    waiting.set(reqId, {
      offer: (tab, ok, m) => { if (chosen) return; if (!ok) { refusal = { ok, msg: m }; return; } chosen = true; bc.postMessage({ type: "go", reqId, tabId: tab }); },
      reply: (ok, m) => done({ ok, msg: m }),
    });
    bc.postMessage(Object.assign({ reqId }, msg));
  });
}
/** Requests this board tab offered to take, until the footprint editor picks one tab. */
const offered = new Map<string, Record<string, unknown>>();

/** FOOTPRINT_EDIT_FRAME::SaveFootprintToBoard: ExchangeFootprint on the board, one "Update Footprint" step there. */
export async function saveToBoard(): Promise<boolean> {
  const cp = FP.board; if (!E.kdoc || !cp) return false;
  const text = FD().serializeFootprintDoc(E.kdoc);
  const msg = { type: "update", projectId: state.project!.projectId, boardDocId: cp.boardDocId, fpUuid: cp.fpUuid, text, uuidMap: cp.uuidMap };
  // a board tab that has the board open applies it there (its undo list gets the step)
  const r = await ask(msg);
  let ok = !!(r && r.ok);
  if (r && !r.ok) { toast(r.msg || "Unable to find the footprint on the main board.\nCannot save.", 5000); return false; }
  if (!r) {
    // nobody has the board open here: the same exchange against the live board, sent as one op
    try {
      const live = await liveDocument(cp.boardDocId);
      const bd = KiCadCanvas.parseDoc(live.file, "kicad_pcb");
      for (const op of live.ops) for (const c of op.changes || []) { try { KiCadCanvas.applyChange(bd, c, 1e6); } catch { /* skip */ } }
      const ch = exchangeChange(bd, cp.fpUuid, text, cp.uuidMap);
      if (!ch) { toast("Unable to find the footprint on the main board.\nCannot save.", 5000); return false; }
      await sendDocOps(cp.boardDocId, [ch]); ok = true;
    } catch (e) { toast("The board could not be updated: " + ((e as Error).message || e), 5000); return false; }
  }
  if (ok) { cp.text = text; FD().markFootprintSaved(E.kdoc, text); refreshTitle(); setStatusBar({ message: `Footprint ${cp.reference} updated on the board` }); }
  return ok;
}

/** The board change ExchangeFootprint makes: the edited copy in place of the board's footprint. */
export function exchangeChange(board: KDoc, fpUuid: string, text: string, uuidMap: Record<string, string> | null): KChange | null {
  const it = board.items.get(fpUuid); if (!it || it.kind !== "footprint") return null;
  const ed = KiCadCanvas.parse(text); if (!ed) return null;
  const back = PT().exchange.boardCopyFromEditor(ed, uuidMap);
  // the board's footprint keeps its library id ("Lib:Name"): the editor only knew the item name
  const libId = str(it.node[1]); const colon = libId.indexOf(":"); const edName = str(back[1]);
  if (colon >= 0 && edName.indexOf(":") < 0) back[1] = libId.slice(0, colon + 1) + edName;
  const { node } = PT().exchange.exchangeFootprint(it.node, back);
  return PT().replacedChange(it, node);
}

/** The board tab's side: requests from footprint editor tabs of the same project (offer, then apply on "go"). */
if (bc) bc.onmessage = (ev: MessageEvent) => {
  const m = ev.data as Any; if (!m || typeof m !== "object") return;
  if (m.type === "offer") { const w = waiting.get(m.reqId); if (w) w.offer(String(m.tabId), !!m.ok, m.msg); return; }
  if (m.type === "reply") { const w = waiting.get(m.reqId); if (w) w.reply(!!m.ok, m.msg); return; }
  if (m.type === "go") {
    const req = offered.get(m.reqId); offered.delete(m.reqId);
    if (!req || m.tabId !== tabId) return;
    const reply = (ok: boolean, msg?: string) => bc.postMessage({ type: "reply", reqId: m.reqId, ok, msg });
    const r = req as Any;
    if (!E.kdoc) { reply(false, "No board currently open."); return; }
    if (r.type === "update") {
      const ch = exchangeChange(E.kdoc, r.fpUuid, r.text, r.uuidMap);
      if (!ch) { reply(false, "Unable to find the footprint on the main board.\nCannot save."); return; }
      toolCtx().commit([ch], "Update Footprint"); reply(true); return;
    }
    if (r.type === "insert") {
      reply(true); window.focus();
      W.KiCadLibrary.placeFootprint({ fpid: r.fpid, footprint: r.text }).catch(() => {});
    }
    return;
  }
  if (isFpEdit() || !E.kdoc || !state.project || m.projectId !== state.project.projectId) return;
  const offer = (ok: boolean, msg?: string) => { if (ok) { offered.set(m.reqId, m); setTimeout(() => offered.delete(m.reqId), 5000); } bc.postMessage({ type: "offer", reqId: m.reqId, tabId, ok, msg }); };
  if (m.type === "update" && state.docId === m.boardDocId) {
    if (E.viewOnly) { offer(false, "You can view this board but not change it"); return; }
    if (!E.kdoc.items.has(m.fpUuid)) { offer(false, "Unable to find the footprint on the main board.\nCannot save."); return; }
    offer(true); return;
  }
  if (m.type === "insert" && E.DOC_TYPE === "kicad_pcb") {
    if (E.viewOnly) { offer(false, "You can view this board but not change it"); return; }
    if (!W.KiCadLibrary || !W.KiCadLibrary.placeFootprint) { offer(false, "No board currently open."); return; }
    offer(true);
  }
};

/** PCB_ACTIONS::saveFpToBoard outside a board copy: "Insert footprint into PCB" in the open board. */
async function insertIntoBoard(): Promise<void> {
  if (!E.kdoc) return;
  if (isFpPrivate()) { await saveToBoard(); return; }
  const text = FD().serializeFootprintDoc(E.kdoc); const { lib, name } = fpLibIdOf(state.doc!.path);
  const r = await ask({ type: "insert", projectId: state.project!.projectId, fpid: `${lib}:${name}`, text });
  if (!r) { toast("No board currently open.", 8000, undefined, "error"); return; }
  if (!r.ok) toast(r.msg || "No board currently open.", 3500);
}

// ---------------------------------------------------------------- new footprint / save as / new library
function nowUuid(): string { return KiCadCanvas.newUuid(); }
/** CreateNewFootprint with BOARD_DESIGN_SETTINGS' defaults (REF** on F.SilkS, the value on F.Fab, ${REFERENCE} on F.Fab), as the file is written. */
export function newFootprintText(name: string, attr: string): string {
  const q = (s: string) => JSON.stringify(s);
  const eff = (t: number) => `(effects (font (size 1 1) (thickness ${t})))`;
  const field = (n: string, v: string, y: number, layer: string, t: number, hide: boolean) => `(property ${q(n)} ${q(v)} (at 0 ${y} 0) (layer ${q(layer)})${hide ? " (hide yes)" : ""} (uuid ${q(nowUuid())}) ${eff(t)})`;
  // FormatFootprintLibFile: (kicad_footprint_lib (version …) (generator "kicad_footprint_editor") (generator_version …) (footprint …))
  const src = `(kicad_footprint_lib (version ${NEW_FILE_VERSION}) (generator "${GENERATOR.fplib}") (generator_version "${GENERATOR_VERSION}") (footprint ${q(name)} (layer "F.Cu")`
    + ` ${field("Reference", "REF**", -0.5, "F.SilkS", 0.1, false)} ${field("Value", name, 1, "F.Fab", 0.15, false)}`
    + ` ${field("Datasheet", "", 0, "F.Fab", 0.15, true)} ${field("Description", "", 0, "F.Fab", 0.15, true)}`
    + (attr ? ` (attr ${attr})` : "")
    + ` (fp_text user "\${REFERENCE}" (at 0 2.5 0) (layer "F.Fab") (uuid ${q(nowUuid())}) ${eff(0.15)}) (embedded_fonts no)))`;
  return FD().prettify(src);
}
/** A new .kicad_mod document holding `text` (snapshot 0), then opened. */
async function createFootprintDoc(lib: FpLib, name: string, text: string): Promise<DocEntry | null> {
  const project = state.project!; const path = `${libFolder(lib)}/${name}.kicad_mod`;
  if (lib.footprints.some((f) => f.name === name)) { toast(`Footprint '${name}' already exists in library '${lib.name}'.`, 4000); return null; }
  let res: { docId?: string; path?: string; existing?: boolean };
  try { res = await api(`/api/projects/${project.projectId}/docs`, { method: "POST", body: JSON.stringify({ path, docType: "footprint" }) }); }
  catch (e) { toast("The footprint could not be created: " + ((e as Error).message || e), 4000); return null; }
  if (!res.docId) return null;
  if (res.existing) { toast(`Footprint '${name}' already exists in library '${lib.name}'.`, 4000); return null; }
  const r = await fetch(`/api/docs/${res.docId}/snapshots?seq=0`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: text });
  if (!r.ok) { toast("The footprint could not be saved", 4000); return null; }
  const entry: DocEntry = { docId: res.docId, path: res.path || path, docType: "footprint" };
  project.docs.push(entry); store.set({ project: Object.assign({}, project) });
  return entry;
}
/**
 * SaveFootprintInLibrary over an existing footprint file: the document's items become `text`'s (one op, so the other
 * clients follow and Undo restores the old footprint) and the result is its saved snapshot; then it is opened.
 */
async function overwriteFootprintDoc(docId: string, text: string, label: string, open = true): Promise<boolean> {
  if (docId === state.docId && E.kdoc) {
    if (FP.padEdit) exitPadEditMode();
    const ch = changesTo(text); if (ch.length) toolCtx().commit(ch, label);
    return saveFootprint();
  }
  try {
    const live = await liveDocument(docId);
    const fd = KiCadCanvas.parseDoc(live.file, "footprint");
    let seq = live.seq;
    for (const op of live.ops) { seq = Math.max(seq, op.seq || 0); for (const c of op.changes || []) { try { KiCadCanvas.applyChange(fd, c, 1e6); } catch { /* skipped */ } } }
    const ch = changesBetween(fd, text);
    if (ch.length) { seq = await sendDocOps(docId, ch); for (const c of ch) KiCadCanvas.applyChange(fd, c, 1e6); }
    const out = FD().serializeFootprintDoc(fd);
    const r = await fetch(`/api/docs/${docId}/snapshots?seq=${seq}&saved=true`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: out });
    if (!r.ok) throw new Error(String(r.status));
  } catch (e) {
    const d = state.project && state.project.docs.find((x) => x.docId === docId); const id = d ? fpLibIdOf(d.path) : { lib: "", name: "" };
    toast(`Footprint '${id.name}' could not be saved to library '${id.lib}'.`, 5000); console.warn(e); return false;
  }
  if (open) openFootprintDoc(docId);
  return true;
}
/**
 * FOOTPRINT_EDITOR_CONTROL::ShowLibraryFieldsTable: nothing without a target library; the open footprint's unsaved
 * changes first (HasModifiedFootprintTabs); then DIALOG_LIB_FOOTPRINT_FIELDS_TABLE over GetTargetFPID's library.
 */
function libFootprintFieldsTable(): void {
  const libName = targetLibName(); if (!libName) return;
  if (E.kdoc && E.kdoc.fpEditor && FD().footprintModified(E.kdoc)) {
    messageBox("Information", "Save or discard the changes in all modified footprint tabs before opening the Footprint Fields Table.", [{ label: "OK" }]); return;
  }
  const proj = projectFpLibs().find((l) => l.name === libName);
  const readOnly = !proj || !!E.viewOnly;
  void showLibFootprintFieldsTable({
    lib: libName, readOnly,
    async load() {
      if (proj) {
        return Promise.all(proj.footprints.map(async (f) => {
          try {
            if (f.docId === state.docId && E.kdoc && E.kdoc.fpEditor) return { name: f.name, key: f.docId, text: FD().serializeFootprintDoc(E.kdoc) as string };
            const live = await liveDocument(f.docId); const fd = KiCadCanvas.parseDoc(live.file, "footprint");
            for (const op of live.ops) for (const c of op.changes || []) { try { KiCadCanvas.applyChange(fd, c, 1e6); } catch { /* skipped */ } }
            return { name: f.name, key: f.docId, text: FD().serializeFootprintDoc(fd) as string };
          } catch { return { name: f.name, key: f.docId, text: null }; }
        }));
      }
      await loadOfficialLib(libName);
      const names = (official.fps.get(libName) || []).map((f) => f.n);
      const out: { name: string; key: string; text: string | null }[] = []; let i = 0;
      const next = async (): Promise<void> => { while (i < names.length) { const n = names[i++]; out.push({ name: n, key: libCopyId(libName, n), text: await fetchLibFootprint(libName, n) }); } };
      await Promise.all(Array.from({ length: Math.min(8, names.length) }, next));
      return names.map((n) => out.find((o) => o.name === n)!).filter(Boolean);
    },
    parse: (t) => KiCadCanvas.parse(t) as SNode | null,
    format: (n) => FD().prettify(KiCadCanvas.serialize(n)) as string,
    newUuid: () => KiCadCanvas.newUuid() as string,
    save: (docId, text) => overwriteFootprintDoc(docId, text, "Footprint Fields Table", false),
    syncTree: () => publishLibs(),
  });
}
/**
 * Footprint files made outside the editors (a plugin's part import): each `<library>.pretty/<name>.kicad_mod` becomes
 * a document of the project (an existing one takes the new content as one op, so other clients follow), and a library
 * that is new gets its row in the project's fp-lib-table.  Nothing is opened.
 */
export async function importFootprintFiles(files: { path: string; text: string }[]): Promise<{ added: string[]; updated: string[]; failed: string[] }> {
  const out = { added: [] as string[], updated: [] as string[], failed: [] as string[] };
  const project = state.project;
  if (!project || E.viewOnly) { out.failed = files.map((f) => f.path); return out; }
  const rows = await libTableRows(true); const libs = new Set<string>();
  for (const f of files) {
    const m = /^((?:[^/]+\/)*)([^/]+)\.pretty\/([^/]+)\.kicad_mod$/i.exec(f.path);
    if (!m || !/^\s*\((footprint|module)\b/.test(f.text)) { out.failed.push(f.path); continue; }
    const have = project.docs.find((d) => d.path === f.path);
    try {
      if (have) {
        const live = await liveDocument(have.docId);
        const fd = KiCadCanvas.parseDoc(live.file, "footprint");
        let seq = live.seq;
        for (const op of live.ops) { seq = Math.max(seq, op.seq || 0); for (const c of op.changes || []) { try { KiCadCanvas.applyChange(fd, c, 1e6); } catch { /* skipped */ } } }
        const ch = changesBetween(fd, f.text);
        if (ch.length) { seq = await sendDocOps(have.docId, ch); for (const c of ch) KiCadCanvas.applyChange(fd, c, 1e6); }
        const r = await fetch(`/api/docs/${have.docId}/snapshots?seq=${seq}&saved=true`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: FD().serializeFootprintDoc(fd) });
        if (!r.ok) throw new Error(String(r.status));
        out.updated.push(f.path);
      } else {
        const res = await api(`/api/projects/${project.projectId}/docs`, { method: "POST", body: JSON.stringify({ path: f.path, docType: "footprint" }) }) as { docId?: string; path?: string };
        if (!res.docId) throw new Error("no document");
        const r = await fetch(`/api/docs/${res.docId}/snapshots?seq=0`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: f.text });
        if (!r.ok) throw new Error(String(r.status));
        if (!project.docs.some((d) => d.docId === res.docId)) project.docs.push({ docId: res.docId, path: res.path || f.path, docType: "footprint" });
        out.added.push(f.path);
      }
      libs.add(m[1] + m[2]);
    } catch (e) { console.warn(e); out.failed.push(f.path); }
  }
  for (const lib of libs) {
    const nick = lib.split("/").pop() as string;
    if (!rows.some((r) => r.name === nick)) await newLibraryRow(nick, "${KIPRJMOD}/" + lib + ".pretty");
  }
  if (out.added.length) store.set({ project: Object.assign({}, project) });
  publishLibs();
  return out;
}
function openFootprintDoc(docId: string): void {
  const url = `/p/${state.project!.projectId}/edit?fp=${encodeURIComponent(docId)}`;
  if (location.pathname + location.search === url) return;
  history.pushState(null, "", url);
  window.dispatchEvent(new CustomEvent("kc-fpedit-open", { detail: { docId } }));
}
/** PCB_BASE_FRAME::GetLibraryItemsForListDialog: Library / Description rows, by StrNumCmp. */
function libraryRows(): string[][] {
  const descr = new Map((libTableCache ? libTableCache.rows : []).map((r) => [r.name, r.descr]));
  return projectFpLibs().map((l) => [l.name, descr.get(l.name) || ""]).sort((a, b) => PT().pad.strNumCmp(a[0], b[0]));
}
/** Characters a footprint name cannot hold (FOOTPRINT::StringLibNameInvalidChars( false )). */
const FP_NAME_INVALID = "\\/:\"*?<>|\t\n\r";
/**
 * PCB_BASE_EDIT_FRAME::SelectLibrary: EDA_LIST_DIALOG of the libraries (Library / Description) with "New Library...",
 * which makes one and shows the list again with it selected.
 */
async function pickLibrary(title: string, listLabel = "Save in library:", preselect?: string): Promise<FpLib | null> {
  const cur = preselect || (state.doc && state.doc.docType === "footprint" && !isFpPrivate() ? fpLibIdOf(state.doc.path).lib : "");
  if (!projectFpLibs().length) { toast("Please create a library first (File > New Library...)", 4000); return null; }
  return new Promise((resolve) => {
    let api: Any = null;
    api = listDialog(title, ["Library", "Description"], libraryRows(), (row) => resolve(projectFpLibs().find((l) => l.name === row[0]) || null), {
      select: cur, width: 520, listLabel,
      extra: [{ label: "New Library...", fn: () => { if (api) api.close(); newLibrary().then((nick) => pickLibrary(title, listLabel, nick || cur).then(resolve)); } }],
    });
    if (!api) resolve(null);
  });
}
/**
 * FOOTPRINT_EDITOR_CONTROL::NewFootprint: the new footprint goes into the target library (GetTargetFPID: the tree's
 * selection, else the open footprint's) without asking; a read-only target warns as tryToSaveFootprintInLibrary
 * does.  A footprint has to live in a library here, so with no usable target the library is asked for.
 */
async function newFootprint(targetLib?: string): Promise<void> {
  if (E.viewOnly || !state.project) { toast("You can view this project but not change it"); return; }
  await libTableRows();
  const want = targetLib || targetLibName();
  let lib = want ? projectFpLibs().find((l) => l.name === want) || null : null;
  if (want && !lib) await messageBoxAsync(`The footprint could not be added to the selected library ('${want}'). This library is read-only.`);
  if (!lib) lib = await pickLibrary("New Footprint"); if (!lib) return;
  let name = "Untitled"; const base = name; let i = 1; while (lib.footprints.some((f) => f.name === name)) name = `${base}_${i++}`;
  // attributes from the library's last footprint, as CreateNewFootprint infers them (else SMD)
  let attr = "smd";
  const last = lib.footprints[lib.footprints.length - 1];
  if (last) { try { const r = await fetch(`/api/docs/${last.docId}/content`, { credentials: "same-origin" }); const t = r.ok ? KiCadCanvas.parse(await r.text()) : null; const a = t && KiCadCanvas.kid(t, "attr"); attr = a ? a.slice(1).map(str).join(" ") : ""; } catch { /* SMD */ } }
  const d = await createFootprintDoc(lib, name, newFootprintText(name, attr)); if (!d) return;
  publishLibs(); openFootprintDoc(d.docId);
}
/**
 * FOOTPRINT_EDITOR_CONTROL::CreateFootprintFromWizard: the Footprint Wizard (editor/fpwizard.ts); what it exports
 * becomes a new footprint (BeginNewFootprint / AddFootprintToBoard: at the origin, written as a new file) in the
 * target library (GetTargetFPID: the library picked in the tree, else the open footprint's), saved there as
 * tryToSaveFootprintInLibrary does; a read-only or missing target asks for a library.
 */
async function createFootprint(targetLib?: string): Promise<void> {
  if (E.viewOnly || !state.project) { toast("You can view this project but not change it"); return; }
  const text = await footprintWizardDialog(); if (!text) return;
  await addBuiltFootprint(text, "Create Footprint", targetLib);
}
/**
 * FOOTPRINT_EDITOR_CONTROL::CreateFootprintFromDatasheet: DIALOG_DATASHEET_PART (editor/datasheet.ts) reads a
 * datasheet's package and pins; its footprint goes into the target library the way the Footprint Wizard's does, and
 * the symbol is downloaded as a .kicad_sym when asked for.
 */
async function createFootprintFromDatasheet(targetLib?: string): Promise<void> {
  if (E.viewOnly || !state.project) { toast("You can view this project but not change it"); return; }
  const part = await datasheetPartDialog("footprint"); if (!part || !part.footprint) return;
  if (part.downloadSymbol && part.symbolLib) download(`${part.symbolName || "symbol"}.kicad_sym`, part.symbolLib, "text/plain;charset=utf-8");
  await addBuiltFootprint(part.footprint, "New Footprint from Datasheet", targetLib);
}
/** BeginNewFootprint / AddFootprintToBoard / tryToSaveFootprintInLibrary for a footprint a wizard built. */
async function addBuiltFootprint(text: string, title: string, targetLib?: string): Promise<void> {
  let t: Any = null; try { t = KiCadCanvas.parse(text); } catch { t = null; }
  if (!Array.isArray(t) || t[0] !== "footprint") { toast("The wizard did not build a footprint the editor can read.", 4000); return; }
  const t2: Any = wizardFootprintTree(t, NEW_FILE_VERSION, KiCadCanvas.parse);
  await libTableRows();
  const want = targetLib || (isFpReadOnlyLib() ? state.docId!.slice(4).split(":")[0] : state.doc && state.doc.docType === "footprint" && !isFpPrivate() ? fpLibIdOf(state.doc.path).lib : "");
  let lib = want ? projectFpLibs().find((l) => l.name === want) || null : null;
  if (want && !lib) await messageBoxAsync(`The footprint could not be added to the selected library ('${want}'). This library is read-only.`);
  if (!lib) lib = await pickLibrary(title); if (!lib) return;
  const name = str(t2[1]).split("").filter((c) => !FP_NAME_INVALID.includes(c)).join("") || "Untitled"; t2[1] = name;
  const text2 = FD().prettify(KiCadCanvas.serialize(t2));
  // tryToSaveFootprintInLibrary -> SaveFootprintInLibrary: an existing file of that name is written over (the same
  // document, so every client on it follows and Undo brings the old footprint back), nothing is deleted
  const existing = lib.footprints.find((f) => f.name === name);
  if (existing) {
    if (!(await confirmBox("Confirmation", `Footprint ${name} already exists in ${lib.name}.`, "Overwrite"))) return;
    if (await overwriteFootprintDoc(existing.docId, text2, title)) { setStatusBar({ message: `Footprint '${name}' saved in library '${lib.name}'.` }); publishLibs(); }
    return;
  }
  const d = await createFootprintDoc(lib, name, text2); if (!d) return;
  publishLibs(); openFootprintDoc(d.docId);
}
/** FOOTPRINT_EDIT_FRAME::SaveFootprintAs: SAVE_AS_DIALOG (Name, "Save in library:", New Library..., Save). */
async function saveAs(preselect?: string): Promise<void> {
  if (!E.kdoc || E.viewOnly || !state.project) return;
  await libTableRows();
  if (FP.padEdit) exitPadEditMode();
  const cur = FD().footprintName(E.kdoc);
  const curLib = preselect || (!isFpPrivate() && state.doc ? fpLibIdOf(state.doc.path).lib : "");
  let api: Any = null;
  api = listDialog("Save Footprint As", ["Library", "Description"], libraryRows(), () => { /* onOk below */ }, {
    select: curLib, width: 520, listLabel: "Save in library:", okLabel: "Save",
    name: { label: "Name:", value: cur, invalidChars: FP_NAME_INVALID },
    extra: [{ label: "New Library...", fn: () => { if (api) api.close(); newLibrary().then((nick) => saveAs(nick || curLib)); } }],
    validate: async (row, name) => {
      if (!row) { await messageBoxAsync("A library must be specified."); return false; }
      if (!name) { await messageBoxAsync("Footprint must have a name."); return false; }
      const lib = projectFpLibs().find((l) => l.name === row[0]); if (!lib) return false;
      const existing = lib.footprints.find((f) => f.name === name);
      if (existing) {
        if (!(await confirmBox("Confirmation", `Footprint ${name} already exists in ${lib.name}.`, "Overwrite"))) return false;
        return true;
      }
      return true;
    },
    onOk: (row, name) => { void saveAsTo(row ? row[0] : "", name, cur); },
  });
}
/** wxMessageBox: the themed message box over the dialog, resolved when it is dismissed. */
function messageBoxAsync(msg: string): Promise<void> { return new Promise((r) => { if (!messageBox("Message", msg, [{ label: "OK", fn: () => r() }])) { toast(msg, 4000); r(); } }); }
async function saveAsTo(libName: string, name: string, oldName: string): Promise<void> {
  const lib = projectFpLibs().find((l) => l.name === libName); if (!lib || !E.kdoc) return;
  const tree = KiCadCanvas.parse(FD().serializeFootprintDoc(E.kdoc))!; tree[1] = name;
  // SaveFootprintAs: a value that named the footprint follows the new name
  for (const c of tree) if (Array.isArray(c) && c[0] === "property" && c[1] === "Value" && c[2] === oldName) c[2] = name;
  const same = lib.footprints.find((f) => f.name === name && f.docId === state.docId);
  if (same) { await saveFootprint(); return; }
  // uuids stay the footprint's own: KiCad's Save As writes the same footprint under the new name
  const other = lib.footprints.find((f) => f.name === name);
  if (other) {
    // SaveFootprintInLibrary over the existing file (already confirmed): that document takes the footprint
    if (await overwriteFootprintDoc(other.docId, FD().prettify(KiCadCanvas.serialize(tree)), "Save Footprint As")) { setStatusBar({ message: `Footprint '${name}' saved in library '${lib.name}'.` }); publishLibs(); }
    return;
  }
  const d = await createFootprintDoc(lib, name, FD().prettify(KiCadCanvas.serialize(tree))); if (!d) return;
  setStatusBar({ message: `Footprint '${name}' saved in library '${lib.name}'.` });
  publishLibs(); openFootprintDoc(d.docId);
}
/** ACTIONS::newLibrary: a <name>.pretty row in the project's fp-lib-table (the folder appears with its first footprint). */
async function newLibrary(): Promise<string | null> {
  if (E.viewOnly || !state.project) { toast("You can view this project but not change it"); return null; }
  const name = await promptText("New Footprint Library", "Library name:", ""); if (!name) return null;
  const nick = name.trim().replace(/\.pretty$/i, "");
  if (!nick || /[\\/:"*?<>|]/.test(nick)) { toast("Library name contains illegal characters", 4000); return null; }
  const rows = await libTableRows(true);
  if (rows.some((r) => r.name === nick) || projectFpLibs().some((l) => l.name === nick)) { toast(`Library '${nick}' already exists.`, 4000); return null; }
  if (!(await newLibraryRow(nick, "${KIPRJMOD}/" + nick + ".pretty"))) return null;
  setStatusBar({ message: `Library '${nick}' added to the project library table` });
  return nick;
}
/** A (lib …) row appended to the project's fp-lib-table (the table made when there is none). */
async function newLibraryRow(nick: string, uri: string): Promise<boolean> {
  if (!state.project) return false;
  let d = libTableDoc(); let text = "";
  if (d) { try { const live = await liveDocument(d.docId); text = live.file; } catch { const r = await fetch(`/api/docs/${d.docId}/content?v=${Date.now()}`, { credentials: "same-origin" }); text = r.ok ? await r.text() : ""; } }
  else {
    const res = await api(`/api/projects/${state.project.projectId}/docs`, { method: "POST", body: JSON.stringify({ path: "fp-lib-table" }) }) as { docId?: string; path?: string; docType?: string };
    if (!res.docId) { toast("The library table could not be created"); return false; }
    d = { docId: res.docId, path: res.path || "fp-lib-table", docType: res.docType || "lib_table" }; state.project.docs.push(d);
  }
  // FP_LIB_TABLE::Format through Prettify's library-table mode: one row per line, the existing rows untouched
  const row = `(lib (name ${JSON.stringify(nick)}) (type "KiCad") (uri ${JSON.stringify(uri)}) (options "") (descr ""))`;
  let out: string;
  if (text.trim()) {
    const at = text.lastIndexOf(")"); const m = /\n([ \t]*)\(lib /.exec(text); const indent = m ? m[1] : "\t";
    out = text.slice(0, at).replace(/\s*$/, "") + "\n" + indent + row + "\n)\n";
  } else out = FD().prettify(`(fp_lib_table (version 7) ${row})`, "libraryTable");
  // a new table has no snapshot to join yet: its first content is snapshot 0
  const ok = text.trim() ? await saveTextDocument(d.docId, out, { id: "table", kind: "MODIFIED", typeName: "LIB_TABLE_FILE", properties: [{ name: "text", after: { type: "string", v: out } }] })
    : (await fetch(`/api/docs/${d.docId}/snapshots?seq=0`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: out })).ok;
  if (!ok) { toast("The library table could not be saved", 4000); return false; }
  libTableCache = { docId: d.docId, rows: parseLibTable(out) }; publishLibs();
  return true;
}

/** FOOTPRINT_EDIT_FRAME::DeleteFootprintFromLibrary: the document goes (DELETE /api/docs/{id}) after a themed confirmation. */
async function deleteFootprint(docId: string): Promise<void> { await deleteFootprintDoc(docId, false); }
/** The document goes; `confirmed` skips the question (Footprint Properties' Overwrite already asked). */
async function deleteFootprintDoc(docId: string, confirmed: boolean): Promise<boolean> {
  const project = state.project; if (!project || E.viewOnly) return false;
  const d = project.docs.find((x) => x.docId === docId); if (!d) return false;
  const { lib, name } = fpLibIdOf(d.path);
  if (!confirmed && !(await confirmBox("Confirmation", `Delete footprint '${name}' from library '${lib}'?`, "Delete"))) return false;
  const r = await fetch(`/api/docs/${docId}`, { method: "DELETE", credentials: "same-origin" });
  if (!r.ok) { toast(r.status === 404 || r.status === 405 ? "This server cannot delete files yet" : `Footprint '${name}' could not be deleted`, 4000); return false; }
  project.docs = project.docs.filter((x) => x.docId !== docId); store.set({ project: Object.assign({}, project) });
  publishLibs(); setStatusBar({ message: `Footprint '${name}' deleted from library '${lib}'` });
  if (state.docId === docId) { const next = projectFpLibs().flatMap((l) => l.footprints)[0]; if (next) openFootprintDoc(next.docId); else location.href = `/p/${project.projectId}/edit`; }
  return true;
}
/** PCB_ACTIONS::renameFootprint: the file moves (PATCH /api/docs/{id} {path}) and the footprint takes the name. */
async function renameFootprint(docId: string): Promise<void> {
  const project = state.project; if (!project || E.viewOnly) return;
  const d = project.docs.find((x) => x.docId === docId); if (!d) return;
  const { lib, name } = fpLibIdOf(d.path);
  const next = await promptText("Rename Footprint", "New name:", name); if (!next || next.trim() === name) return;
  const clean = next.trim(); if (/[\\/:"*?<>|]/.test(clean)) { toast("Footprint name contains illegal characters", 4000); return; }
  if (projectFpLibs().some((l) => l.name === lib && l.footprints.some((f) => f.name === clean))) { toast(`Footprint '${clean}' already exists in library '${lib}'.`, 4000); return; }
  const path = d.path.split("/").slice(0, -1).concat(clean + ".kicad_mod").join("/");
  const r = await fetch(`/api/docs/${docId}`, { method: "PATCH", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) });
  if (!r.ok) { toast(r.status === 404 || r.status === 405 ? "This server cannot rename files yet" : `Footprint '${name}' could not be renamed`, 4000); return; }
  d.path = path; store.set({ project: Object.assign({}, project) });
  // the name inside the file follows: a header op on the open footprint (one undo step), else on the document itself
  if (state.docId === docId && E.kdoc) {
    const h = KiCadCanvas.parse(FD().footprintHeaderSexpr(E.kdoc))!; h[1] = clean;
    toolCtx().commit([{ id: "footprint", kind: "MODIFIED", typeName: "FOOTPRINT", sexpr: KiCadCanvas.serialize(h) }], "Rename Footprint");
    if (state.doc) state.doc.path = path; refreshTitle();
  } else {
    try { const live = await liveDocument(docId); const fd = KiCadCanvas.parseDoc(live.file, "footprint"); for (const op of live.ops) for (const c of op.changes || []) KiCadCanvas.applyChange(fd, c, 1e6);
      const h = KiCadCanvas.parse(FD().footprintHeaderSexpr(fd))!; h[1] = clean; await sendDocOps(docId, [{ id: "footprint", kind: "MODIFIED", typeName: "FOOTPRINT", sexpr: KiCadCanvas.serialize(h) }]); } catch (e) { console.warn(e); }
  }
  publishLibs();
}
// ---------------------------------------------------------------- the library tree's commands (FOOTPRINT_EDITOR_CONTROL)
/** The text of a footprint the tree names: the open one as it is now, a project document, or a global library's. */
async function footprintTextOf(docId: string): Promise<string | null> {
  if (docId === state.docId && E.kdoc) return FD().serializeFootprintDoc(E.kdoc);
  if (docId.startsWith("lib:")) { const rest = docId.slice(4); const i = rest.indexOf(":"); return fetchLibFootprint(rest.slice(0, i), rest.slice(i + 1)); }
  try { const live = await liveDocument(docId); if (!live.ops.length) return live.file; const fd = KiCadCanvas.parseDoc(live.file, "footprint"); for (const op of live.ops) for (const c of op.changes || []) { try { KiCadCanvas.applyChange(fd, c, 1e6); } catch { /* skipped */ } } return FD().serializeFootprintDoc(fd); }
  catch { const r = await fetch(`/api/docs/${docId}/content?v=${Date.now()}`, { credentials: "same-origin" }).catch(() => null); return r && r.ok ? r.text() : null; }
}
/** FOOTPRINT_EDITOR_CONTROL::m_copiedFootprint. */
let copiedFootprint: { name: string; text: string } | null = null;
const readOnlyError = (lib: string) => messageBox("Error", `Library '${lib}' is read only.`, [{ label: "OK" }]);
/** CutCopyFootprint. */
async function cutCopyFootprint(docId: string, cut: boolean): Promise<void> {
  const text = await footprintTextOf(docId); if (!text) return;
  const t = KiCadCanvas.parse(text); copiedFootprint = { name: t ? str(t[1]).split(":").pop() || "" : "", text };
  if (cut) { if (docId.startsWith("lib:")) { readOnlyError(docId.slice(4).split(":")[0]); return; } await deleteFootprintDoc(docId, false); }
}
/** PasteFootprint: into the library the tree has selected, "_copy" appended until the name is free. */
async function pasteFootprint(libName: string): Promise<void> {
  if (!copiedFootprint || !libName) return;
  const lib = projectFpLibs().find((l) => l.name === libName); if (!lib) { readOnlyError(libName); return; }
  let name = copiedFootprint.name; while (lib.footprints.some((f) => f.name === name)) name += "_copy";
  const t = KiCadCanvas.parse(copiedFootprint.text)!; t[1] = name;
  const d = await createFootprintDoc(lib, name, FD().prettify(KiCadCanvas.serialize(t))); if (!d) return;
  publishLibs(); openFootprintDoc(d.docId);
}
/** DuplicateFootprint: "<name>_<n>" in the same library. */
async function duplicateFootprint(docId: string): Promise<void> {
  const libName = docId.startsWith("lib:") ? docId.slice(4).split(":")[0] : fpLibIdOf((state.project && state.project.docs.find((d) => d.docId === docId) || { path: "" }).path).lib;
  const lib = projectFpLibs().find((l) => l.name === libName); if (!lib) { readOnlyError(libName); return; }
  const text = await footprintTextOf(docId); if (!text) return;
  const t = KiCadCanvas.parse(text)!; const base = str(t[1]).split(":").pop() || "footprint";
  let name = base, i = 1; while (lib.footprints.some((f) => f.name === name)) name = `${base}_${i++}`;
  t[1] = name;
  const d = await createFootprintDoc(lib, name, FD().prettify(KiCadCanvas.serialize(t))); if (!d) return;
  publishLibs(); openFootprintDoc(d.docId);
}
/** A tree command on a footprint other than the open one first loads it (LoadFootprintFromLibrary), then runs. */
async function onOpenFootprint(docId: string, then: () => void): Promise<void> {
  if (docId === state.docId) { then(); return; }
  openFootprintDoc(docId);
  const t0 = Date.now(); while (Date.now() - t0 < 8000 && (state.docId !== docId || !E.kdoc || !E.kdoc.fpEditor)) await new Promise((r) => setTimeout(r, 100));
  if (state.docId === docId) then();
}
/** The Libraries pane's context menu (FOOTPRINT_EDITOR_CONTROL::Init's ctxMenu) and the tree's lazy loading. */
window.addEventListener("kc-fpedit-lib", ((ev: CustomEvent) => {
  const m = ev.detail || {}; if (!isFpEdit()) return;
  const id = m.docId as string | undefined; const ro = !!(id && id.startsWith("lib:"));
  switch (m.cmd) {
  case "loadLib": if (m.lib) void loadOfficialLib(m.lib); break;
  case "loadLibs": { // LIB_TREE::ExpandAll: every library opens, so the global ones not read yet are read now, a few at a time
    const todo = (official.list || []).map((l) => l.name).filter((n) => !official.fps.has(n));
    const next = async (): Promise<void> => { for (let n = todo.shift(); n; n = todo.shift()) await loadOfficialLib(n); };
    for (let i = 0; i < 6; i++) void next();
    break;
  }
  case "delete": if (id) { if (ro) readOnlyError(id.slice(4).split(":")[0]); else void deleteFootprint(id); } break;
  case "rename": if (id) { if (ro) readOnlyError(id.slice(4).split(":")[0]); else void renameFootprint(id); } break;
  case "new": if (m.lib && !projectFpLibs().some((l) => l.name === m.lib)) readOnlyError(m.lib); else void newFootprint(m.lib); break;
  case "select": treeSel = m.lib ? { lib: m.lib, docId: id } : null; break;
  case "pin": if (m.lib) setPinnedFpLib(m.lib, true); break;
  case "unpin": if (m.lib) setPinnedFpLib(m.lib, false); break;
  case "hideTree": showPane("libtree", false); break;
  case "fieldsTable": libFootprintFieldsTable(); break;
  case "create": void createFootprint(m.lib); break;
  case "newLibrary": void newLibrary(); break;
  case "save": void saveFootprint(); break;
  case "saveAs": if (id) void onOpenFootprint(id, () => void saveAs()); else void saveAs(m.lib); break;
  case "revert": void revertFootprint(); break;
  case "cut": if (id) void cutCopyFootprint(id, true); break;
  case "copy": if (id) void cutCopyFootprint(id, false); break;
  case "paste": if (m.lib) void pasteFootprint(m.lib); break;
  case "duplicate": if (id) void duplicateFootprint(id); break;
  case "properties": if (id) void onOpenFootprint(id, footprintProperties); break;
  case "import": importFootprint(); break;
  case "export": exportFootprint(); break;
  case "exportPacked": void exportPackedLibrary(m.lib); break;
  case "importPacked": importPackedLibrary(); break;
  default: break;
  }
}) as EventListener);
function runHandler(id: string): void { const h = handlersRef && handlersRef[id]; if (h) h(null); }

// ---------------------------------------------------------------- Inspect / Tools / File entries
/** GetFootprintDocumentationURL: the Datasheet field, else the first http(s) link of the description. */
export function footprintDocUrl(fields: Record<string, string>, descr: string): string | null { return FD().footprintDocUrl(fields, descr); }
/** FOOTPRINT_EDITOR_CONTROL::ShowDatasheet. */
function showDatasheet(): void {
  if (!E.kdoc) return;
  const d = KiCadCanvas.footprintDoc.headerKids(E.kdoc, "descr")[0]; const url = footprintDocUrl(FD().footprintFields(E.kdoc), d ? str(d[1]) : "");
  if (!url) { toast("No datasheet found in the footprint.", 4000); return; }
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) { toast(`Unable to open '${url}': only absolute URLs open from the web editor.`, 4000); return; }
  window.open(url, "_blank", "noopener");
}
/** BOARD_INSPECTION_TOOL's showDatasheet on the board: the selected footprint's. */
function boardDatasheet(): void {
  if (!E.kdoc || isFpEdit()) return;
  let it: KItem | null = E.selected ? E.kdoc.items.get(E.selected.id) || null : null;
  if (!it) for (const id of E.selection) { const x = E.kdoc.items.get(id); if (x && x.kind === "footprint") { it = x; break; } }
  if (!it || it.kind !== "footprint") return;
  const fields: Record<string, string> = {}; for (const p of KiCadCanvas.kids(it.node, "property")) fields[str(p[1])] = str(p[2]);
  const d = KiCadCanvas.kid(it.node, "descr"); const url = footprintDocUrl(fields, d ? str(d[1]) : "");
  if (!url) { toast("No datasheet defined.", 8000, undefined, "error"); return; }
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) window.open(url, "_blank", "noopener"); else toast(`Unable to open '${url}'.`, 3500);
}
/** FOOTPRINT_EDITOR_CONTROL::EditLibraryFootprint: the board copy's library footprint (by its FPID). */
async function editLibraryFootprint(): Promise<void> {
  if (!isFpPrivate() || !FP.board || !E.kdoc) return;
  const project = state.project; if (!project) return;
  // the board footprint's library id ("Lib:Name")
  let fpid = "";
  try { const live = await liveDocument(FP.board.boardDocId); const bd = KiCadCanvas.parseDoc(live.file, "kicad_pcb"); for (const op of live.ops) for (const c of op.changes || []) { try { KiCadCanvas.applyChange(bd, c, 1e6); } catch { /* skip */ } } const it = bd.items.get(FP.board.fpUuid); fpid = it ? str(it.node[1]) : ""; } catch { /* below */ }
  const i = fpid.indexOf(":"); const lib = i >= 0 ? fpid.slice(0, i) : "", name = i >= 0 ? fpid.slice(i + 1) : fpid;
  await libTableRows(); await loadOfficialLibs();
  const own = projectFpLibs().find((l) => l.name === lib); const f = own && own.footprints.find((x) => x.name === name);
  if (f) { openFootprintDoc(f.docId); showPane("libtree"); return; }
  if (lib && (official.list || []).some((l) => l.name === lib)) { openFootprintDoc(libCopyId(lib, name)); showPane("libtree"); return; }
  toast(`Footprint '${fpid || name}' not found.`, 4000);
}
/** ACTIONS::addLibrary: an existing .pretty folder of the project into fp-lib-table. */
async function addLibrary(): Promise<void> {
  if (E.viewOnly || !state.project) { toast("You can view this project but not change it"); return; }
  const rows = await libTableRows(true); const inTable = new Set(rows.map((r) => r.name));
  const folders = new Map<string, string>();
  for (const d of state.project.docs) { if (d.docType !== "footprint") continue; const dir = d.path.split("/").slice(0, -1).join("/"); const nick = (dir.split("/").pop() || "").replace(/\.pretty$/i, ""); if (nick && /\.pretty$/i.test(dir) && !inTable.has(nick)) folders.set(nick, dir); }
  if (!folders.size) { toast("Every footprint library of the project is already in the library table.", 4000); return; }
  listDialog("Add Library", ["Library", "Path"], Array.from(folders.entries()).map(([n, d]) => [n, "${KIPRJMOD}/" + d]), (row) => { void addLibraryRow(row[0], folders.get(row[0])!); }, { listLabel: "Libraries:", width: 520 });
}
async function addLibraryRow(nick: string, dir: string): Promise<void> {
  const ok = await newLibraryRow(nick, "${KIPRJMOD}/" + dir);
  if (ok) setStatusBar({ message: `Library '${nick}' added to the project library table` });
}
/** FOOTPRINT_EDITOR_CONTROL::RepairFootprint: duplicate ids replaced (the footprint's own first, then pads, fields, graphics, zones, groups). */
export function repairChanges(doc: KDoc): { changes: KChange[]; duplicates: number } {
  const ids = new Set<string>(); const out: KChange[] = []; let duplicates = 0;
  const own = FD().headerKids(doc, "uuid")[0]; if (own) ids.add(str(own[1]));
  const order = (k: string) => (k === "pad" ? 0 : k === "property" ? 1 : k === "zone" ? 3 : k === "group" ? 4 : 2);
  const items = Array.from(doc.items.values()).sort((a, b) => order(a.kind) - order(b.kind));
  for (const it of items) {
    const u = KiCadCanvas.kid(it.node, "uuid") || KiCadCanvas.kid(it.node, "tstamp"); const cur = u ? str(u[1]) : it.id;
    if (!ids.has(cur)) { ids.add(cur); continue; }
    duplicates++;
    // BOARD_ITEM::ResetUuid: a fresh id (the item's own key when that one is still free)
    const fresh = ids.has(it.id) ? KiCadCanvas.newUuid() : it.id; ids.add(fresh);
    const n = KiCadCanvas.cloneNode(it.node); const nu = KiCadCanvas.kid(n, "uuid") || KiCadCanvas.kid(n, "tstamp");
    if (nu) { nu[0] = "uuid"; nu[1] = fresh; } else n.push(["uuid", fresh]);
    if (fresh === it.id) out.push(PT().replacedChange(it, n));
    else { out.push(PT().removedChange(it)); out.push({ id: fresh, kind: "ADDED", typeName: PT().typeNameOf(it), sexpr: PT().wrapBoard(n) }); }
  }
  return { changes: out, duplicates };
}
function repairFootprint(): void {
  if (!E.kdoc) return;
  const r = repairChanges(E.kdoc);
  if (r.duplicates) {
    if (!E.viewOnly && r.changes.length) toolCtx().commit(r.changes, "Repair Footprint");
    messageBox("Info", `${r.duplicates} potential problems repaired.\n\n${r.duplicates} duplicate IDs replaced.`, [{ label: "OK" }]);
  } else messageBox("Info", "No footprint problems found.", [{ label: "OK" }]);
}

// ---------------------------------------------------------------- properties, pads, anchor
/** DIALOG_FOOTPRINT_PROPERTIES_FP_EDITOR (pcbdialogs/fp-editor.ts): every page; a rename onto an existing footprint asks to overwrite it. */
function footprintProperties(): void {
  const doc = E.kdoc as KDoc | null; if (!doc || !isFpEdit()) return;
  const lib = !isFpPrivate() && state.doc ? fpLibIdOf(state.doc.path).lib : "";
  const libFps = projectFpLibs().find((l) => l.name === lib);
  footprintPropertiesDialog(toolCtx() as unknown as ToolCtx, {
    projectModels: () => (state.project ? state.project.docs : []).filter((d) => d.docType === "model3d").map((d) => d.path),
    footprintText: () => FD().serializeFootprintDoc(doc),
    libHas: (name: string) => !!libFps && libFps.footprints.some((f) => f.name === name && f.docId !== state.docId),
    overwrite: async (name: string) => { const f = libFps && libFps.footprints.find((x) => x.name === name); if (!f) return true; return deleteFootprintDoc(f.docId, true); },
    activeLayer: E.activeLayer || "F.Fab",
    textStyle: (layer: string) => { const st = (PT().TEXT_STYLE || {})[/^[FB]\.SilkS$/.test(layer) ? "silk" : /\.Cu$/.test(layer) ? "copper" : layer === "Edge.Cuts" ? "edges" : /^[FB]\.CrtYd$/.test(layer) ? "courtyard" : /^[FB]\.Fab$/.test(layer) ? "fab" : "others"] || [1, 0.15]; return { w: st[0], h: st[0], thick: st[1], italic: false }; },
    libName: lib,
  } as unknown as Parameters<typeof footprintPropertiesDialog>[1]);
}

/** PAD_TOOL::EnumeratePads: DIALOG_ENUM_PADS, then the click-each-pad tool (pcb-tools fp-enum-tool.ts). */
function enumeratePads(): void {
  const doc = E.kdoc as KDoc | null; if (!doc || !isFpEdit() || FP.padEdit) return;
  if (!Array.from(doc.items.values()).some((i) => i.kind === "pad")) return;
  if (E.viewOnly) { toast("You can view this project but not change it"); return; }
  enumPadsDialog((p) => { PT().setEnumParams(p); setTool("enumpads"); });
}

/** FOOTPRINT_EDITOR_CONTROL::CheckFootprint: the modeless Footprint Checker. */
function checkFootprint(): void { if (E.kdoc) footprintCheckerDialog(toolCtx() as unknown as ToolCtx); }

/** PAD_TOOL::PadTable. */
function padTable(): void { if (E.kdoc && !FP.padEdit) padTableDialog(toolCtx() as unknown as ToolCtx); }

/** The one selected pad (a pad item of the footprint), else null. */
function selectedPadId(): string | null {
  const doc = E.kdoc as KDoc | null; if (!doc) return null;
  const pcbSel = CollabTools.pcb && (CollabTools.pcb.state as unknown as { sel?: Set<string> }).sel;
  const ids = new Set<string>([...(E.selection as Set<string>), ...(pcbSel ? Array.from(pcbSel) : [])]);
  const pads = Array.from(ids).filter((id) => { const it = doc.items.get(id); return it && it.kind === "pad"; });
  return pads.length === 1 && ids.size === 1 ? pads[0] : null;
}
/** Every selected item id (the app's selection and the board module's). */
function selectedIds(): string[] {
  const pcbSel = CollabTools.pcb && (CollabTools.pcb.state as unknown as { sel?: Set<string> }).sel;
  return Array.from(new Set<string>([...(E.selection as Set<string>), ...(pcbSel ? Array.from(pcbSel) : [])]));
}
/** PAD_TOOL::copyPadSettings: the one selected pad becomes the default (the buffer pad and the master pad of its type). */
function copyPadSettings(): void {
  const doc = E.kdoc as KDoc | null; if (!doc) return;
  if (isFpEdit()) PT().fpPads.copyPadSettings(doc, selectedIds());
  else PT().fpPads.copyBoardPadSettings(doc, selectedIds(), boardPadKeys());   // the board editor: a footprint's pad picked on its own
}
/** The board's pads picked on their own ("footprintId#index"). */
function boardPadKeys(): string[] { const P = CollabTools.pcb as unknown as { selectedPadKeys?: () => string[] } | undefined; return P && P.selectedPadKeys ? P.selectedPadKeys() : []; }
/** PAD_TOOL::pastePadProperties: the selected pads take the default pad's properties. */
function applyPadSettings(): void {
  const doc = E.kdoc as KDoc | null; if (!doc || E.viewOnly) return;
  const ch = (isFpEdit() ? PT().fpPads.pastePadChanges(doc, selectedIds()) : PT().fpPads.pasteBoardPadChanges(doc, boardPadKeys())) as KChange[];
  if (ch.length) toolCtx().commit(ch, "Paste Pad Properties");
}
/** PAD_TOOL::pushPadSettings: one selected pad (on a board: one footprint's pad; "Change Pads on Identical Footprints"
 *  reaches every footprint of its FPID). */
function pushPadSettings(): void {
  if (!isFpEdit()) {
    const keys = boardPadKeys(), doc = E.kdoc as KDoc | null;
    if (!doc || keys.length !== 1 || selectedIds().length) return;
    pushPadDialog(toolCtx() as unknown as ToolCtx, keys[0], (filters, same) => PT().fpPads.pushBoardPadChanges(doc, keys[0], filters, same) as KChange[]);
    return;
  }
  const id = selectedPadId(); if (!id) { toast("Select a pad first"); return; }
  setStatusBar({ message: "" }); pushPadDialog(toolCtx() as unknown as ToolCtx, id);
}

/** PAD_TOOL::EditPad: Ctrl+E on a selected pad explodes it (pad edit mode); Ctrl+E again recombines it ("Edit Pad"). */
/** PAD_TOOL::ExitPadEditMode / RecombinePad: the shapes drawn on the pad's layer go back into the custom pad. */
function exitPadEditMode(): void {
  const doc = E.kdoc as KDoc | null; const id = FP.padEdit; if (!doc || !id) return;
  const ctx = toolCtx(); FP.padEdit = null; leavePadEditContrast();
  if (doc.items.has(id)) { const r = PT().fpPads.recombinePadChanges(doc, id); ctx.setSelection([]); if (r.changes.length) { const n0 = undoStack.length; ctx.commit(r.changes, "Edit Pad"); if (undoStack.length > n0) flagPadEditStep(id, null); } }
  toast("", 1);
}
/**
 * The pad's ENTERED flag travels with its copy in the undo step: commit.Modify( pad ) before explodePad copies it
 * without the flag, before RecombinePad with it.  PAD_TOOL::OnUndoRedo then enters or leaves Pad Edit Mode for the
 * pad the undo or redo leaves flagged (no recombine on the way out).
 */
function flagPadEditStep(before: string | null, after: string | null): void {
  const e = undoStack[undoStack.length - 1]; if (!e) return;
  const pu = e.undoOthers, pr = e.redoOthers;
  e.undoOthers = () => { if (pu) pu(); padEditOnUndoRedo(before); };
  e.redoOthers = () => { if (pr) pr(); padEditOnUndoRedo(after); };
}
/** PAD_TOOL::OnUndoRedo. */
function padEditOnUndoRedo(flagged: string | null): void {
  const doc = E.kdoc as KDoc | null; if (!doc || !isFpEdit()) return;
  const id = flagged && doc.items.has(flagged) ? flagged : null;
  if (id === FP.padEdit) return;
  if (id) { FP.padEdit = id; enterPadEditMode(); }
  else { FP.padEdit = null; leavePadEditContrast(); toast("", 1); }
}
/** PAD_TOOL::enterPadEditMode: the contrast mode is remembered and Normal becomes Dimmed while the pad is edited. */
function enterPadEditMode(): void {
  padEditContrast = getInactiveMode(); if (padEditContrast === "normal") setInactiveMode("dim");
  toast(`Pad Edit Mode.  Press ${keyName("Ctrl+E")} again to exit.`, 0);   // infoBar->ShowMessage( msg, wxICON_INFORMATION )
}
/** PAD_TOOL::m_previousHighContrastMode: the inactive-layer mode pad edit mode was entered with. */
let padEditContrast: ReturnType<typeof getInactiveMode> | null = null;
/** PAD_TOOL::ExitPadEditMode: the contrast mode goes back to what it was when the mode was entered. */
function leavePadEditContrast(): void { const prev = padEditContrast; padEditContrast = null; if (prev && prev !== getInactiveMode()) setInactiveMode(prev); }
function editPad(): void {
  const doc = E.kdoc as KDoc | null; if (!doc || !isFpEdit() || E.viewOnly) return;
  const ctx = toolCtx();
  if (FP.padEdit) { exitPadEditMode(); return; }
  const id = selectedPadId(); if (!id) return;
  const it0 = doc.items.get(id);
  const ch = (PT().fpPads.explodePadChanges(doc, id) as KChange[]).filter((c) => !(c.kind === "MODIFIED" && c.id === id && it0 && c.sexpr === PT().wrapBoard(it0.node)));   // an unchanged pad is no step (an empty BOARD_COMMIT)
  const n0 = undoStack.length;
  if (ch.length) ctx.commit(ch, "Edit Pad");
  if (undoStack.length > n0) flagPadEditStep(null, id);
  ctx.setSelection([]); const pcbSel = CollabTools.pcb && (CollabTools.pcb.state as unknown as { sel?: Set<string> }).sel; if (pcbSel) pcbSel.clear();
  FP.padEdit = id;
  const it = doc.items.get(id); if (it) E.activeLayer = PT().fpPads.principalLayer(it.node);
  enterPadEditMode();
}
/** Somebody saved this footprint (the server's "saved" notice): the saved file is what this copy compares against,
 *  so the '*' goes when the copy here is that file (KiCad's library cache follows the file in the same way). */
window.addEventListener("kc-doc-saved", ((ev: CustomEvent) => {
  const m = ev.detail as { savedDocId?: string; seq?: number } | null;
  if (!m || !m.savedDocId || m.savedDocId !== state.docId || !isFpEdit() || isFpPrivate() || typeof m.seq !== "number") return;
  const seq = m.seq; if (seq < FP.snapSeq) return;
  void (async () => {
    let text = ""; try { const r = await fetch(`/api/docs/${m.savedDocId}/snapshots/${seq}`, { credentials: "same-origin" }); if (r.ok) text = await r.text(); } catch { return; }
    if (!text || !E.kdoc || state.docId !== m.savedDocId) return;
    FD().markFootprintSaved(E.kdoc, text); FP.snapSeq = Math.max(FP.snapSeq, seq); refreshTitle();
  })();
}) as EventListener);
commitObservers.push((phase) => { if (phase === "after" && FP.padEdit && E.kdoc && !E.kdoc.items.has(FP.padEdit)) { FP.padEdit = null; leavePadEditContrast(); toast("", 1); } });

/** FOOTPRINT_EDIT_FRAME::ExportFootprint: the .kicad_mod as KiCad writes it (PCB_IO_KICAD_SEXPR, Prettify). */
function exportFootprint(): void {
  if (!E.kdoc) return;
  const text = FD().serializeFootprintDoc(E.kdoc); const name = FD().footprintName(E.kdoc) || "footprint";
  saveBlob(new Blob([text], { type: "text/plain" }), `${name}.kicad_mod`);
  setStatusBar({ message: `Footprint exported to file '${name}.kicad_mod'.` });
}
/** FOOTPRINT_EDITOR_CONTROL::ExportFootprintAsSVG: every layer of the footprint, 1:1, in the editor's colours. */
function exportFootprintAsSVG(): void {
  if (!E.kdoc) return; const name = FD().footprintName(E.kdoc) || "footprint";
  const svg = KiCadCanvas.renderSvg(E.kdoc, { hidden: new Set<string>(), background: false, margin: 1 } as unknown as Record<string, unknown>);
  saveBlob(new Blob([svg], { type: "image/svg+xml" }), `${name}.svg`);
}
/** EDA_DRAW_FRAME's "View as PNG" (SaveCanvasImageToFile): the canvas as it is on screen. */
function exportFootprintAsPNG(): void {
  if (!E.kdoc) return; const name = FD().footprintName(E.kdoc) || "footprint";
  const cv = document.getElementById("canvas") as HTMLCanvasElement | null;
  if (cv && E.drawCanvasSettled) E.drawCanvasSettled();   // a zoom frame may show the view on a plate over a blank #canvas (paint.ts)
  if (cv && cv.toBlob) { cv.toBlob((b) => { if (b) saveBlob(b, `${name}.png`); else toast("Can't save file"); }, "image/png"); return; }
  KiCadCanvas.renderPng(E.kdoc, Object.assign({ hidden: E.hiddenLayers }, E.renderOpts) as unknown as Record<string, unknown>).then((b: Blob) => saveBlob(b, `${name}.png`)).catch(() => toast("Can't save file"));
}
function saveBlob(blob: Blob, filename: string): void {
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = filename; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

/** FOOTPRINT_EDIT_FRAME::ImportFootprint: a .kicad_mod file into a library of the project (then opened). */
function importFootprint(): void {
  if (E.viewOnly || !state.project) { toast("You can view this project but not change it"); return; }
  const inp = document.createElement("input"); inp.type = "file"; inp.accept = ".kicad_mod,.mod";
  inp.addEventListener("change", async () => {
    const f = inp.files && inp.files[0]; if (!f) return;
    const text = await f.text(); const t = FD().unwrapFootprintLib(KiCadCanvas.parse(text));
    if (!t || (t[0] !== "footprint" && t[0] !== "module")) { toast(`File '${f.name}' is not a KiCad footprint file.`, 4000); return; }
    await libTableRows();
    const lib = await pickLibrary("Import Footprint"); if (!lib) return;
    const name = str(t[1]).split(":").pop() || f.name.replace(/\.kicad_mod$/i, "");
    const d = await createFootprintDoc(lib, name, text); if (!d) return;
    publishLibs(); openFootprintDoc(d.docId);
  });
  inp.click();
}

/**
 * File > Export > Packed Library (ours, tools/pcb-tools/packed-library.ts): the target library (the tree's selection,
 * else the open footprint's; a project library or a global one) as one <Lib>.pretty.zip, every footprint as KiCad
 * writes it.  Unzipped, it is the .pretty folder the desktop app reads.
 */
async function exportPackedLibrary(libName?: string): Promise<void> {
  let name = libName || targetLibName();
  if (!name || !treeLibs().some((l) => l.name === name)) { await libTableRows(); const l = await pickLibrary("Export Packed Library", "Library:"); if (!l) return; name = l.name; }
  if (!projectFpLibs().some((l) => l.name === name)) await loadOfficialLib(name);
  const lib = treeLibs().find((l) => l.name === name); if (!lib) return;
  if (!lib.footprints.length) { toast(`Library '${name}' has no footprints to pack.`, 4000); return; }
  setStatusBar({ message: `Packing ${lib.footprints.length} footprints of '${name}'...` });
  const texts = await Promise.all(lib.footprints.map(async (f) => ({ name: f.name, text: (await footprintTextOf(f.docId)) || "" })));
  const missing = texts.filter((t) => !t.text).length;
  const r = await packLibrary(name, texts.filter((t) => t.text));
  saveBlob(new Blob([r.bytes as BlobPart], { type: "application/zip" }), r.fileName);
  setStatusBar({ message: `Library '${name}' packed to file '${r.fileName}' (${r.count} footprint${r.count === 1 ? "" : "s"}${missing ? `, ${missing} could not be read` : ""}).` });
}
/**
 * File > Import > Packed Library (ours): a <Lib>.pretty.zip (or any zip of .pretty folders or .kicad_mod files) into
 * the project: each footprint becomes a document under <Lib>.pretty/ and each new library gets its fp-lib-table row.
 * Footprints that already exist in the project are replaced after a confirmation.
 */
function importPackedLibrary(): void {
  if (E.viewOnly || !state.project) { toast("You can view this project but not change it"); return; }
  const inp = document.createElement("input"); inp.type = "file"; inp.accept = ".zip,application/zip";
  inp.addEventListener("change", async () => {
    const f = inp.files && inp.files[0]; if (!f || !state.project) return;
    let res: Awaited<ReturnType<typeof unpackLibrary>>;
    try { res = await unpackLibrary(new Uint8Array(await f.arrayBuffer()), f.name); } catch (e) { toast((e as Error).message, 5000); return; }
    if (!res.files.length) { toast(`File '${f.name}' holds no KiCad footprints.`, 4000); return; }
    const project = state.project;
    const clash = res.files.filter((x) => project.docs.some((d) => d.path === x.path));
    if (clash.length && !(await confirmBox("Import Packed Library", `${clash.length} footprint${clash.length === 1 ? "" : "s"} of ${res.libraries.join(", ")} already exist${clash.length === 1 ? "s" : ""} in this project and will be replaced by the packed version${clash.length === 1 ? "" : "s"}. Continue?`, "Replace"))) return;
    setStatusBar({ message: `Importing ${res.files.length} footprints...` });
    const out = await importFootprintFiles(res.files.map((x) => ({ path: x.path, text: x.text })));
    const msg = `Imported ${res.libraries.join(", ")}: ${out.added.length} added, ${out.updated.length} replaced${out.failed.length ? `, ${out.failed.length} failed` : ""}${res.skipped.length ? `, ${res.skipped.length} skipped` : ""}.`;
    setStatusBar({ message: msg }); toast(msg, 5000);
  });
  inp.click();
}

/** DIALOG_FOOTPRINT_USERS: the symbols of the project's symbol libraries (its *.kicad_sym documents, nicknamed by
 *  file name as the sym-lib-table rows of a project library are) that use this footprint. */
function showFootprintUsers(): void {
  if (!E.kdoc || !state.project) return;
  const name = FD().footprintName(E.kdoc); const lib = !isFpPrivate() && state.doc ? fpLibIdOf(state.doc.path).lib : "";
  const pads = new Set<string>(); let padCount = 0;
  for (const it of E.kdoc.items.values()) if (it.kind === "pad") { const n = str(it.node[1]); if (n && !pads.has(n)) { pads.add(n); padCount++; } }
  const project = state.project;
  footprintUsersDialog({ lib, name, padCount }, async () => {
    const docs = project.docs.filter((d) => /\.kicad_sym$/i.test(d.path));
    const out: { nickname: string; tree: SNode }[] = [];
    await Promise.all(docs.map(async (d) => {
      try { const r = await fetch(`/api/docs/${d.docId}/content`, { credentials: "same-origin" }); if (!r.ok) return; const t = KiCadCanvas.parse(await r.text()); if (t) out.push({ nickname: d.path.split("/").pop()!.replace(/\.kicad_sym$/i, ""), tree: t }); } catch { /* skipped */ }
    }));
    return out;
  });
}

/** Junction: Inspect > Where Used and Revisions...: the projects whose boards place this library footprint, and its
 *  revisions on the server (pcbdialogs/lifecycle.ts); a revision records the footprint as its library file holds it. */
let fpSavedText: string | null = null;
function whereUsedFootprint(): void {
  if (!E.kdoc || !state.doc || isFpPrivate()) { toast("Where Used is for a footprint of a library"); return; }
  const name = FD().footprintName(E.kdoc); const lib = fpLibIdOf(state.doc.path).lib; const docId = state.doc.docId;
  fpSavedText = null; void fetch(`/api/docs/${docId}/content?v=${Date.now()}`, { credentials: "same-origin" }).then((r) => (r.ok ? r.text() : null)).then((t) => { fpSavedText = t; }, () => { fpSavedText = null; });
  void import("./pcbdialogs/lifecycle").then((L) => L.openWhereUsed("footprint", `${lib}:${name}`, () => fpSavedText));
}

/** PCB_ACTIONS::loadFpFromBoard: a board footprint (by reference) into the editor. */
let lastBoardPick = "";
async function loadFromBoard(): Promise<void> {
  const project = state.project; if (!project) return;
  const board = project.docs.find((d) => d.docType === "kicad_pcb"); if (!board) { toast("No board currently open.", 8000, undefined, "error"); return; }
  let file = "";
  try { file = (await liveDocument(board.docId)).file; } catch { const r = await fetch(`/api/docs/${board.docId}/content`, { credentials: "same-origin" }); file = r.ok ? await r.text() : ""; }
  if (!file) { toast("No board currently open.", 8000, undefined, "error"); return; }
  const bd = KiCadCanvas.parseDoc(file, "kicad_pcb");
  const fps = Array.from(bd.items.values()).filter((i) => i.kind === "footprint").map((i) => ({ id: i.id, ref: i.ref || "?" })).sort((a, b) => PT().pad.strNumCmp(a.ref, b.ref));
  if (!fps.length) { toast("The board has no footprints", 3500); return; }
  // FOOTPRINT_EDIT_FRAME::SelectFootprintFromBoard: EDA_LIST_DIALOG "Footprints [N items]", one "Footprint" column of references
  listDialog(`Footprints [${fps.length} items]`, ["Footprint"], fps.map((f) => [f.ref]), (row) => {
    const f = fps.find((x) => x.ref === row[0]); if (!f) return; lastBoardPick = f.ref;
    location.href = `/p/${project.projectId}/edit?fp=${encodeURIComponent(boardCopyId(board.docId, f.id))}`;
  }, { select: lastBoardPick });
}

/** PCB_ACTIONS::editFpInFpEditor (Ctrl+E on the board): the selected footprint in a Footprint Editor window. */
function editFpInFpEditor(): void {
  if (!E.kdoc || isFpEdit() || !state.project || !state.docId) return;
  let id = E.selected ? E.selected.id : null;
  if (!id) for (const s of E.selection) { const it = E.kdoc.items.get(s); if (it && it.kind === "footprint") { id = s; break; } }
  if (!id && E.lastCursorMm) { const mod = CollabTools.pcb as Any; const sel = mod && mod.requestSelection ? mod.requestSelection(toolCtx(), { locks: false }) : null; const f = sel && sel.items && sel.items.find((i: KItem) => i.kind === "footprint"); if (f) id = f.id; }
  const it = id ? E.kdoc.items.get(id) : null;
  if (!it || it.kind !== "footprint") { toast("Select a footprint first"); return; }
  window.open(`/p/${state.project.projectId}/edit?fp=${encodeURIComponent(boardCopyId(state.docId, it.id))}`, "_blank");
}

/**
 * PCB_ACTIONS::editLibFpInFpEditor on the board (Footprint Properties' Edit Library Footprint...):
 * FOOTPRINT_EDIT_FRAME::LoadFootprintFromLibrary( fp->GetFPID() ) — the selected footprint's library footprint in a
 * Footprint Editor window: the project's own library document when it has one, else the global library's.
 */
function editLibFpFromBoard(): void {
  if (!E.kdoc || isFpEdit() || !state.project) return;
  let id = E.selected ? E.selected.id : null;
  if (!id) for (const s of E.selection) { const it = E.kdoc.items.get(s); if (it && it.kind === "footprint") { id = s; break; } }
  const it = id ? E.kdoc.items.get(id) : null;
  if (!it || it.kind !== "footprint") { toast("Select a footprint first"); return; }
  const fpid = String(it.node[1] ?? ""), colon = fpid.indexOf(":");
  if (colon <= 0) { toast(`Footprint '${fpid}' has no library nickname.`); return; }
  const lib = fpid.slice(0, colon), name = fpid.slice(colon + 1);
  const own = state.project.docs.find((d) => d.docType === "footprint" && d.path.endsWith(`${lib}.pretty/${name}.kicad_mod`));
  window.open(`/p/${state.project.projectId}/edit?fp=${encodeURIComponent(own ? own.docId : libCopyId(lib, name))}`, "_blank");
}

/** FOOTPRINT_EDIT_FRAME::OnCloseWindow: leaving a modified footprint asks first (themed, never the browser's). */
export async function canLeaveFootprint(): Promise<boolean> {
  if (!isFpEdit() || !E.kdoc || !FD().footprintModified(E.kdoc)) return true;
  if (!isFpPrivate() && !isFpReadOnlyLib()) return true;   // a library footprint's edits are already in its document for everyone; only Save makes the snapshot
  const what = isFpReadOnlyLib() && FP.lib ? FP.lib.name : FP.board ? FP.board.reference : "";
  return confirmBox("Footprint Editor", `Save changes to '${what}' before closing?`, "Discard Changes");
}

/** The footprint the Footprint Editor showed last in this project (FOOTPRINT_EDIT_FRAME reloads it on start). */
const lastKey = (projectId: string) => `kc.fpedit.last.${projectId}`;
export function rememberFootprint(projectId: string, docId: string): void { if (docId.startsWith("board:")) return; try { localStorage.setItem(lastKey(projectId), docId); } catch { /* storage off */ } }
/**
 * ACTIONS::showFootprintEditor (Tools > Footprint Editor, the top toolbar, both editors): the Footprint Editor frame in
 * its own window with its library tree, on the footprint it showed last (FOOTPRINT_EDIT_FRAME's startup reload), else the
 * project's first footprint, else the first footprint of the first global library.  In the Footprint Editor it is a no-op
 * (the frame is already up).
 */
async function showFootprintEditor(): Promise<void> {
  if (isFpEdit() || !state.project) return;
  const project = state.project; const fps = project.docs.filter((d) => d.docType === "footprint");
  let target: string | null = null;
  try { const last = localStorage.getItem(lastKey(project.projectId)); if (last && (last.startsWith("lib:") || fps.some((d) => d.docId === last))) target = last; } catch { /* storage off */ }
  if (!target && fps.length) target = fps.slice().sort((a, b) => a.path.localeCompare(b.path))[0].docId;
  const win = window.open("about:blank", "_blank");
  if (!target) {
    try {
      const r = await fetch("/api/libs/footprints", { credentials: "same-origin", headers: { accept: "application/json" } });
      const j = r.ok ? await r.json() as { libraries?: { name: string }[] } : null; const lib = j && j.libraries && j.libraries[0] && j.libraries[0].name;
      if (lib) { const r2 = await fetch(`/api/libs/footprints/${encodeURIComponent(lib)}`, { credentials: "same-origin", headers: { accept: "application/json" } }); const j2 = r2.ok ? await r2.json() as { footprints?: { n: string }[] } : null; const n = j2 && j2.footprints && j2.footprints[0] && j2.footprints[0].n; if (n) target = libCopyId(lib, n); }
    } catch { /* no global libraries */ }
  }
  if (!target) { if (win) win.close(); toast("No footprint libraries are available.", 4000); return; }
  const url = `/p/${project.projectId}/edit?fp=${encodeURIComponent(target)}`;
  if (win) win.location.href = url; else window.open(url, "_blank");
}

// ---------------------------------------------------------------- the handlers
const fpOnly = (fn: () => unknown): ActionHandler => () => { if (isFpEdit()) fn(); };
/**
 * File > Close (ACTION_MENU::AddClose): KiCad closes the Footprint Editor frame only, asking first about unsaved
 * changes.  A tab the board opened for it closes; otherwise the tab goes back to the project's editor (the board
 * whose footprint this was, for a board copy) instead of leaving the project.
 */
async function closeFootprintEditor(): Promise<void> {
  if (!(await canLeaveFootprint())) return;
  const project = state.project; if (!project) return;
  if (window.opener) { try { window.close(); } catch { /* not closable */ } if (window.closed) return; }
  const board = FP.board ? FP.board.boardDocId : null;
  location.href = `/p/${project.projectId}/edit` + (board ? `?doc=${encodeURIComponent(board)}` : "");
}

let installed = false;
/** Called once from editor/index.ts after every module has loaded (actions.ts and doc.ts import each other). */
let handlersRef: Record<string, ActionHandler> | null = null;
export function installFpEditHandlers(HANDLERS: Record<string, ActionHandler>): void {
  if (installed) return; installed = true; handlersRef = HANDLERS;
  const prevSave = HANDLERS.save; const prevRevert = HANDLERS.revert; const prevDatasheet = HANDLERS.showDatasheet; const prevClose = HANDLERS.close;
  Object.assign(HANDLERS, {
  close: ((a) => { if (isFpEdit()) { void closeFootprintEditor(); return; } if (prevClose) prevClose(a); }) as ActionHandler,
  save: ((a) => { if (isFpEdit()) { saveFootprint(); return; } prevSave(a); }) as ActionHandler,
  revert: ((a) => { if (isFpEdit()) { revertFootprint(); return; } if (prevRevert) prevRevert(a); }) as ActionHandler,
  saveAs: fpOnly(saveAs), newFootprint: fpOnly(() => newFootprint()), createFootprint: fpOnly(() => createFootprint()), createFootprintFromDatasheet: fpOnly(() => createFootprintFromDatasheet()), newLibrary: fpOnly(newLibrary), footprintProperties: fpOnly(footprintProperties),
  enumeratePads: fpOnly(enumeratePads), checkFootprint: fpOnly(checkFootprint), padTable: fpOnly(padTable), showLibFootprintFieldsTable: fpOnly(libFootprintFieldsTable), pushPadSettings,
  copyPadSettings, applyPadSettings,
  explodePad: fpOnly(editPad), recombinePad: fpOnly(editPad), exportFootprint: fpOnly(exportFootprint), exportFootprintAsSVG: fpOnly(exportFootprintAsSVG), exportFootprintAsPNG: fpOnly(exportFootprintAsPNG),
  importFootprint: fpOnly(importFootprint), exportPackedLibrary: fpOnly(() => void exportPackedLibrary()), importPackedLibrary: fpOnly(importPackedLibrary), showFootprintUsers: fpOnly(showFootprintUsers), whereUsedFootprint: fpOnly(whereUsedFootprint), loadFpFromBoard: fpOnly(loadFromBoard), saveFpToBoard: fpOnly(insertIntoBoard),
  setAnchor: fpOnly(() => setTool("anchor")),
  showLibraryTree: fpOnly(() => showPane("libtree")),
  editFpInFpEditor: () => { if (!isFpEdit()) editFpInFpEditor(); },
  editLibFpInFpEditor_board: () => { if (!isFpEdit()) editLibFpFromBoard(); },
  showFootprintEditor: () => { void showFootprintEditor(); },
  showDatasheet: ((a) => { if (isFpEdit()) { showDatasheet(); return; } if (prevDatasheet) { prevDatasheet(a); return; } boardDatasheet(); }) as ActionHandler,
  editLibFpInFpEditor: fpOnly(() => { if (isFpPrivate()) void editLibraryFootprint(); }),
  addLibrary: fpOnly(addLibrary), repairFootprint: fpOnly(repairFootprint),
  deleteFootprint: fpOnly(() => { if (state.docId && !isFpPrivate()) deleteFootprint(state.docId); }),
  renameFootprint: fpOnly(() => { if (state.docId && !isFpPrivate()) renameFootprint(state.docId); }),
  } as Record<string, ActionHandler>);
}

/** The library table dialog wrote fp-lib-table: the Libraries pane follows it (FOOTPRINT_EDIT_FRAME::SyncLibraryTree). */
window.addEventListener("kc-libtable-changed", ((ev: CustomEvent) => { if (ev.detail && ev.detail.kind === "footprint") void libTableRows(true).then(() => publishLibs()); }) as EventListener);
window.addEventListener("kc-fpedit-pick", ((ev: CustomEvent) => { const id = ev.detail && ev.detail.docId; if (id && isFpEdit() && id !== state.docId) openFootprintDoc(id); }) as EventListener);
/** The Libraries pane's click (and New Footprint / Save As) opens a footprint in place. */
window.addEventListener("kc-fpedit-open", ((ev: CustomEvent) => {
  const docId = ev.detail && ev.detail.docId; if (!docId || !state.project) return;
  if (String(docId).startsWith("lib:")) {
    void (async () => { if (!(await canLeaveFootprint())) return; const d = await fpEntryFor(state.project!, docId); if (d) { const m = await import("./doc"); await m.openDoc(d); publishLibs(); } })();
    return;
  }
  const d = state.project.docs.find((x) => x.docId === docId); if (!d) return;
  import("./doc").then((m) => m.openDoc(d)).catch((e) => console.warn(e));
}) as EventListener);

export const fpEditApi = { footprintDocUrl, repairChanges, treeLibs, doc: () => E.kdoc, ctx: () => toolCtx(), commit: (changes: KChange[], label?: string) => toolCtx().commit(changes, label), isFpEdit, isFpPrivate, saveFootprint, revertFootprint, saveToBoard, newFootprintText, parseLibTable, projectFpLibs, fpLibIdOf, exchangeChange, refreshTitle, FP,
  /** Run an editor action by id (as a menu item does). */
  undoLabels: () => undoStack.map((e) => e.label),
  /** A tree row's footprint text, for the Libraries pane's hover preview (LIB_TREE::showPreview). */
  footprintText: (docId: string): Promise<string | null> => footprintTextOf(docId),
  action: (id: string) => { const h = handlersRef && handlersRef[id]; if (h) h(null); return !!h; } };
(window as unknown as { KiCadFpEdit?: typeof fpEditApi }).KiCadFpEdit = fpEditApi;

/**
 * The symbol editor's "Also save the footprint in library" (New Symbol from Datasheet...): a footprint a wizard built
 * written into the project footprint library `libName` (an existing footprint of that name is replaced), as
 * SYMBOL_EDIT_FRAME::CreateSymbolFromDatasheet writes the .kicad_mod beside the symbol.  The "<lib>:<name>" it was
 * saved as, or null.
 */
export async function saveBuiltFootprint(libName: string, text: string): Promise<string | null> {
  await libTableRows();
  const lib = projectFpLibs().find((l) => l.name === libName); if (!lib) return null;
  let t: Any = null; try { t = KiCadCanvas.parse(text); } catch { t = null; }
  if (!Array.isArray(t) || t[0] !== "footprint") return null;
  const t2: Any = wizardFootprintTree(t, NEW_FILE_VERSION, KiCadCanvas.parse);
  const name = str(t2[1]).split("").filter((c) => !FP_NAME_INVALID.includes(c)).join("") || "Untitled"; t2[1] = name;
  const dir = lib.uri.replace(/^\$\{KIPRJMOD\}\/?/, "").replace(/\/+$/, "") || `${lib.name}.pretty`;
  const r = await importFootprintFiles([{ path: `${dir}/${name}.kicad_mod`, text: FD().prettify(KiCadCanvas.serialize(t2)) }]);
  if (r.failed.length) return null;
  publishLibs();
  return `${lib.name}:${name}`;
}
/** The project's footprint libraries, for a "save the footprint in" choice outside the footprint editor. */
export async function projectFpLibNames(): Promise<string[]> { await libTableRows(); return projectFpLibs().map((l) => l.name); }
