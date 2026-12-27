// dialogs/index.ts — wires the schematic-editor dialogs into the app: the handlers behind the KiCad action ids
// (pageSettings, findAndReplace, editSymbolFields, generateBOM, assignFootprints, schematicSetup, syncAllSheetsPins,
// toggleGridOverrides, openPreferences), the group commands on the schematic module, their hotkeys, the project
// settings the renderer and the ERC honour, and the preferences applied when a document opens.
import { openBomLegacy } from "./bom-legacy";
import { openSimulator } from "../sim/frame";
import { installSimLive } from "../sim/live";
import { showPane } from "../editor/panes";
import { openEditSymbolsLibId } from "./edit-libid";
import { openUpdateFromPcb } from "./update-from-pcb";
import { state as appState } from "../editor/appstore";
import { openDocId } from "../editor/doc";
import { openImportSheet } from "./import-sheet";
import { openDiffSymbol } from "./diff-symbol";
import { E, isSch, requestRender, setToggle, store, toast, toolCtx } from "./editor";
import { openAssignFootprints } from "./assign-footprints";
import { clearVariantSymbol, openChangeSymbols, setVariantSymbol } from "./change-symbols";
import { openGlobalEdit } from "./global-edit";
import { installSchItemDialogs } from "./sch-items";
import { installSimModel } from "./sim-model";
import { KD } from "./dom";
import { openAnnotate, openIncrementAnnotations, refreshOtherRefs } from "./annotate";
import { ercCrossProbe, ercExcludeMarker, ercNextMarker, ercPrevMarker, findNextMarker, openErc, selectMarker, type ErcViolation, withExclusions } from "./erc";
import { syntaxHelp } from "../editor/syntax-help";
import { openImportGraphics } from "../importgfx/dialog";
import { applySeverities } from "./erc-rules";
import { openFieldsTable } from "./fields-table";
import { findNext as schFindNext, openFind } from "./find";
import { installGroups } from "./groups";
import * as logic from "./logic";
import { commitPageSettings, openPageSettings } from "./page-settings";
import { openPreferences } from "./preferences";
import { GRID_PAGE, applyPcbToolPrefs, applyPrefs, defaultGrid, defaultGridIndex, editorId, fastGrid, gridLabel, prefs, rememberGrid, toggleGridOverrides } from "./prefs";
import { obj, onProjectChanged, projectJson, readDoc, saveProject, submitDocOp } from "./project";
import { openSchematicSetup, schRenderSettings } from "./schematic-setup";
import { autoplaceAllSheetPins, openSyncSheetPins } from "./sync-pins";
import { openFabOutputs } from "../editor/fab-outputs";
import { editPageNumber } from "../editor/panels/hierarchy";
import { findNetInNavigator } from "../editor/panels/netnav";
import { assignNetclass } from "./assign-netclass";
import { installSubSheets } from "./subsheets";
import { installIntersheetRefs, refreshIntersheetRefs } from "./intersheet-refs";
import { onSheetOpened } from "./erc-hier";
import { selectionIds } from "../editor/gestures";
import { sendSelection } from "../editor/crossprobe";

type Handler = import("../editor/types").ActionHandler;
interface Marker { code: string; severity: string }

/** Push the project's schematic settings into the open document and the renderer. */
function applyProjectSettings(): void {
  const doc = E.kdoc as (KDoc & { schSettings?: { junctionDiameter: number } }) | null; if (!doc || doc.type !== "sch") return;
  const s = schRenderSettings(projectJson());
  const ratios = KiCadCanvas.DASH_RATIOS as { dash: number; gap: number }; ratios.dash = s.dash; ratios.gap = s.gap;
  const before = doc.schSettings ? doc.schSettings.junctionDiameter : 0.9144; doc.schSettings = { junctionDiameter: s.junctionDiameter };
  if (Math.abs(before - s.junctionDiameter) > 1e-6) for (const it of doc.items.values()) if (it.kind === "junction") KiCadCanvas.replaceChange(doc, it);   // rebuilds the dot at its new size
  // Schematic Setup > Annotation: the unit notation the references show, the numbering new symbols take and the
  // designator tracker (SCHEMATIC_SETTINGS: subpart_first_id / subpart_id_separator, annotate_start_num,
  // annotation.method / sort_order, reuse_designators / used_designators)
  const sc = (projectJson().schematic || {}) as Record<string, unknown>, an = (sc.annotation || {}) as Record<string, unknown>;
  const firstId = typeof sc.subpart_first_id === "number" && sc.subpart_first_id >= 49 && sc.subpart_first_id <= 122 ? sc.subpart_first_id : 65;
  const separator = typeof sc.subpart_id_separator === "number" && sc.subpart_id_separator >= 0 && sc.subpart_id_separator <= 126 ? sc.subpart_id_separator : 0;
  const tools = CollabTools.sch as unknown as { deserializeTracker?(d: string): Set<string>; state: { annotation?: unknown; refTracker?: { reuse: boolean; used: Set<string> } | null } } | undefined;
  if (tools && tools.state) {
    tools.state.annotation = { startNum: typeof sc.annotate_start_num === "number" ? sc.annotate_start_num : 0, method: an.method === 1 || an.method === 2 ? an.method : 0, sortY: an.sort_order === 1 };
    const used = tools.deserializeTracker ? tools.deserializeTracker(typeof sc.used_designators === "string" ? sc.used_designators : "") : new Set<string>();
    if (tools.state.refTracker) for (const d of tools.state.refTracker.used) used.add(d);   // the ones handed out this session
    tools.state.refTracker = { reuse: sc.reuse_designators !== false, used };
  }
  // the project's field name templates: a ${NAME} of one a symbol does not carry reads as empty (SCH_SYMBOL::ResolveTextVar)
  const names = ((sc.drawing || {}) as Record<string, unknown>).field_names;
  (doc as KDoc & { templateFieldNames?: string[] }).templateFieldNames = Array.isArray(names) ? (names as { name?: unknown }[]).map((f) => String((f && f.name) || "")).filter(Boolean) : [];
  KiCadCanvas.setSchFormatting({ textOffsetRatio: s.textOffsetRatio, labelSizeRatio: s.labelSizeRatio, pinSymbolSize: s.pinSymbolSize, showDnpMarkers: s.showDnpMarkers, lineWidth: s.lineWidth, overbarHeight: s.overbarHeight, hopOverChoice: s.hopOverChoice, subpartIdSeparator: separator, subpartFirstId: firstId }, doc);   // Formatting page
  requestRender();
}
/** The ERC takes the project's rule severities and pin conflicts map (Schematic Setup > Electrical Rules). */
function wrapErc(): void {
  const sch = CollabTools.sch;
  const a = sch && sch.actions ? (sch.actions.runERC as unknown as { run(ctx: ToolCtx, opts?: Record<string, unknown>): unknown } | undefined) : undefined; if (!sch || !a) return;
  const run = a.run;
  a.run = (ctx, opts) => {
    const erc = obj(projectJson().erc), sev = obj(erc.rule_severities) as Record<string, unknown>;
    const wrapped = Object.assign({}, ctx, { setMarkers(list: Marker[]) { const kept = withExclusions(applySeverities(list, sev) as unknown as ErcViolation[]) as unknown as Marker[]; sch.state.markers = kept; (ctx as ToolCtx & { setMarkers(l: Marker[]): void }).setMarkers(kept); },
      toast(msg: string, ms?: number) { const m = (sch.state.markers as Marker[] | undefined) || []; if (/^ERC: /.test(msg)) { const e = m.filter((x) => x.severity === "error").length, w = m.filter((x) => x.severity === "warning").length; ctx.toast(m.length ? `ERC: ${e} error${e === 1 ? "" : "s"}, ${w} warning${w === 1 ? "" : "s"}` : "ERC: no problems found", ms); } else ctx.toast(msg, ms); } });
    return run(wrapped as ToolCtx, Object.assign({ pinMap: Array.isArray(erc.pin_map) ? erc.pin_map : undefined }, opts || {}));
  };
}

// the board editor's Find (editor/pcbdialogs/find.ts) registers itself on E.hooks: importing it here would pull the
// editor's view modules in ahead of their DOM setup
const openBoardFind = (): void => { const f = (E as unknown as { hooks: { boardFind?: () => void } }).hooks.boardFind; if (f) f(); };
const boardFindNext = (reverse: boolean): void => { const f = (E as unknown as { hooks: { boardFindNext?: (r: boolean) => void } }).hooks.boardFindNext; if (f) f(reverse); };

function typing(ev: KeyboardEvent): boolean { const t = ev.target as HTMLElement | null; return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.tagName === "K-SELECT" || t.isContentEditable); }

/** Register everything; called once from editor/index.ts before the handled ids are published. */
export function installDialogs(HANDLERS: Record<string, Handler>): void {
  installSubSheets(); installIntersheetRefs();
  const needDoc = (fn: () => void, schOnly = false): Handler => () => { if (!E.kdoc) { toast("Open a document first"); return; } if (schOnly && !isSch()) { toast("This command belongs to the schematic editor"); return; } fn(); };
  const find = HANDLERS.find, prevUpdateSch = HANDLERS.updateSchematicFromPcb;
  Object.assign(HANDLERS, {
    pageSettings: needDoc(openPageSettings),
    find: ((a?: Parameters<Handler>[0]) => { if (E.kdoc && isSch()) openFind(false); else if (E.kdoc && !(E.kdoc as KDoc).fpEditor) openBoardFind(); else if (find) find(a); }) as Handler,   // the footprint editor has no Find (FOOTPRINT_EDIT_FRAME)
    // ACTIONS::findNext / findPrevious (F3 / Shift+F3)
    findNext: (() => { if (E.kdoc && isSch()) void schFindNext(false); else if (E.kdoc && !(E.kdoc as KDoc).fpEditor) boardFindNext(false); }) as Handler,
    findPrevious: (() => { if (E.kdoc && isSch()) void schFindNext(true); else if (E.kdoc && !(E.kdoc as KDoc).fpEditor) boardFindNext(true); }) as Handler,
    // ACTIONS::findNextMarker (Ctrl+Shift+F3): SCH_FIND_REPLACE_TOOL::FindNext with markersOnly
    findNextMarker: (() => { if (E.kdoc && isSch()) findNextMarker(); }) as Handler,
    // SCH_INSPECTION_TOOL::ShowBusSyntaxHelp: SCH_TEXT::ShowSyntaxHelp's HTML box
    showBusSyntaxHelp: (() => syntaxHelp(false)) as Handler,
    findAndReplace: needDoc(() => openFind(true), true),
    editSymbolFields: needDoc(() => openFieldsTable(false), true),
    // the board editor's File > Fabrication Outputs > Bill of Materials is the fabrication package; the schematic's is the fields table
    generateBOM: (() => { if (E.kdoc && !isSch()) openFabOutputs("bom"); else needDoc(() => openFieldsTable(true), true)(); }) as Handler,
    // the schematic's Tools > Generate Legacy Bill of Materials (DIALOG_BOM); the board's is its own action
    generateBOMLegacy: (() => {
      if (E.kdoc && isSch()) { void openBomLegacy(); return; }
      const m = CollabTools.pcb as ToolModule | undefined, a = m && m.actions ? m.actions.generateBOMLegacy : undefined;
      if (E.kdoc && a) a.run(toolCtx());
    }) as Handler,
    assignFootprints: needDoc(openAssignFootprints, true),
    schematicSetup: needDoc(() => openSchematicSetup(), true),
    syncAllSheetsPins: needDoc(openSyncSheetPins, true),
    autoplaceAllSheetPins: needDoc(() => { void autoplaceAllSheetPins(); }, true),
    runERC: needDoc(openErc, true),
    // File > Import > Graphics... (EE_GRAPHIC_TOOL::ImportGraphics, DRAWING_TOOL::PlaceImportedGraphics)
    importGraphics: needDoc(() => openImportGraphics("sch"), true),
    placeImportedGraphics: needDoc(() => { if (!isSch() && !(E.kdoc as KDoc).fpEditor) openImportGraphics("pcb"); }),
    prevMarker: ercPrevMarker as Handler, nextMarker: ercNextMarker as Handler,   // the schematic's; the board's are the module's (EDITOR_ONLY)
    excludeMarker: (() => { if (E.kdoc && isSch()) ercExcludeMarker(); }) as Handler,
    editPageNumber: needDoc(() => { editPageNumber(); }, true),   // SCH_EDIT_TOOL::EditPageNumber
    assignNetclass: needDoc(assignNetclass, true),   // SCH_EDITOR_CONTROL::AssignNetclass
    // SCH_EDITOR_CONTROL::FindNetInInspector
    findNetInInspector: (() => { if (!E.kdoc || !isSch()) return; if (!findNetInNavigator(selectionIds())) toast("No connected net selected.", 8000, undefined, "error"); }) as Handler,
    annotate: needDoc(() => { void openAnnotate(); }, true),
    incrementAnnotations: needDoc(openIncrementAnnotations, true),
    // DIALOG_CHANGE_SYMBOLS: Edit > Change Symbols…, Tools > Update Symbols from Library…, the symbol context menu
    changeSymbols: needDoc(() => openChangeSymbols("change"), true), changeSymbol: needDoc(() => openChangeSymbols("change"), true),
    // SCH_EDIT_TOOL::SetVariantSymbol / ClearVariantSymbol: the symbol context menu under a design variant
    setVariantSymbol: needDoc(() => { if (isSch()) void setVariantSymbol(); }, true), clearVariantSymbol: needDoc(() => { if (isSch()) void clearVariantSymbol(); }, true),
    updateSymbols: needDoc(() => openChangeSymbols("update"), true), updateSymbol: needDoc(() => openChangeSymbols("update"), true),
    toggleGridOverrides: (() => { const on = toggleGridOverrides(); toast(on ? "Grid overrides on" : "Grid overrides off"); }) as Handler,
    openPreferences: (() => openPreferences()) as Handler,
    // Inspect > Simulate: the Simulation pane and the schematic's probing mode (sim/live); the classic
    // SCH_EDITOR_CONTROL::Simulate window (sim/frame.ts) is Inspect > Classic Simulator...
    showSimulator: needDoc(() => { showPane("sim"); }, true),
    classicSimulator: needDoc(() => { void openSimulator(); }, true),
    // SCH_EDITOR_CONTROL::CrossProbeToPcb / PCB_SELECTION_TOOL::CrossProbeToSch: the selection to the project's other editor (editor/crossprobe.ts)
    selectOnPCB: needDoc(() => sendSelection(true), true),
    selectOnSchematic: (() => { if (E.kdoc && !isSch()) sendSelection(true); }) as Handler,
    // SCH_EDITOR_CONTROL::EditSymbolLibraryLinks (DIALOG_EDIT_SYMBOLS_LIBID)
    editSymbolLibraryLinks: needDoc(() => { void openEditSymbolsLibId(); }, true),
    // SCH_DRAWING_TOOLS::ImportSheet: Place > Import Sheet... (dialogs/import-sheet.ts)
    importSheet: needDoc(() => openImportSheet(), true), diffSymbol: needDoc(() => openDiffSymbol(), true),
    // SCH_EDITOR_CONTROL::UpdateFromPCB (DIALOG_UPDATE_FROM_PCB); the board editor's entry is its own module's
    // from the board editor (as pcbnew's Tools menu has it): open the project's root schematic, then the dialog there
    updateSchematicFromPcb: (() => { if (E.kdoc && isSch()) openUpdateFromPcb(); else if (!openSchematicThen(openUpdateFromPcb)) { if (prevUpdateSch) prevUpdateSch(); else toast("This project has no schematic to update from the PCB"); } }) as Handler,
    // ACTIONS::gridProperties ("Edit Grids..."): COMMON_TOOLS::GridProperties opens Preferences on the editor's Grids page
    gridProperties: (() => openPreferences(GRID_PAGE[editorId()])) as Handler,
    gridFast1: (() => { fastGrid(1); }) as Handler, gridFast2: (() => { fastGrid(2); }) as Handler, gridFastCycle: (() => { fastGrid("cycle"); }) as Handler,
  });
  installGroups(); wrapErc(); installSchItemDialogs(); installSimModel(); installSimLive();
  // the canvas side of a selected ERC marker (SCH_INSPECTION_TOOL::CrossProbe): gestures.ts / index.ts ask here
  Object.assign((E as unknown as { hooks: Record<string, unknown> }).hooks, {
    ercSelectMarker: (m: ErcViolation | null) => { selectMarker(m); if (m) ercCrossProbe(m, false); },
    ercOpenMarker: (m: ErcViolation) => { selectMarker(m); ercCrossProbe(m, true); },
  });
  // the old one-sheet fields table action now opens the full dialog
  const sch = CollabTools.sch as (SchToolModule & { actions: Record<string, { run(ctx: ToolCtx): unknown }> }) | undefined;
  if (sch && sch.actions && sch.actions.fieldsTable) sch.actions.fieldsTable.run = () => { openFieldsTable(false); return true; };
  // SCH_EDIT_TOOL::GlobalEdit (Edit > Edit Text & Graphics Properties…)
  if (sch && sch.actions) (sch.actions as Record<string, unknown>).editTextAndGraphics = { id: "editTextAndGraphics", label: "Edit Text & Graphics Properties...", run: () => { openGlobalEdit(); return true; } };

  // KiCad's hotkeys for these commands; a dialog that is open keeps the keyboard
  window.addEventListener("keydown", (ev) => {
    if (store.get().view !== "editor" || !E.kdoc) return;
    if (document.getElementById("symedit")) return;   // the Symbol Editor frame is up: its own keys
    const mod = ev.ctrlKey || ev.metaKey, k = ev.key.toLowerCase(); let run: (() => void) | null = null;
    if (mod && !ev.shiftKey && k === "f" && isSch()) run = () => openFind(ev.altKey);
    else if (mod && !ev.shiftKey && !ev.altKey && k === "f" && !(E.kdoc as KDoc).fpEditor) run = () => openBoardFind();
    else if (ev.key === "F3" && !mod && !ev.altKey && !isSch() && !(E.kdoc as KDoc).fpEditor) run = () => boardFindNext(ev.shiftKey);
    // ACTIONS::findNext (F3), findPrevious (Shift+F3), findNextMarker (Ctrl+Shift+F3): SCH_FIND_REPLACE_TOOL::FindNext
    else if (ev.key === "F3" && !mod && !ev.altKey && isSch()) run = () => { void schFindNext(ev.shiftKey); };
    else if (ev.key === "F3" && mod && ev.shiftKey && !ev.altKey && isSch()) run = () => { findNextMarker(); };
    else if (mod && !ev.altKey && !ev.shiftKey && ev.key === ",") run = () => openPreferences();
    else if (mod && ev.shiftKey && !ev.altKey && k === "g") run = () => HANDLERS.toggleGridOverrides();
    // ACTIONS::gridFast1 / gridFast2 / gridFastCycle (Alt+1, Alt+2, Alt+4); the physical key, as Option+digit types a symbol on macOS
    else if (ev.altKey && !mod && !ev.shiftKey && /^Digit[124]$/.test(ev.code)) run = () => { fastGrid(ev.code === "Digit1" ? 1 : ev.code === "Digit2" ? 2 : "cycle"); };
    if (!run) return;
    if (KD().isOpen() && !(mod && k === "f") && ev.key !== "F3") return;
    if (typing(ev) && !mod) return;
    ev.preventDefault(); ev.stopPropagation(); run();
  }, true);

  // a newly opened document takes the preferences (grids, colours, display) and the project's schematic settings
  let lastDoc: unknown = null, lastPro: unknown = null, first = true;
  store.subscribe(() => {
    if (E.kdoc && E.kdoc !== lastDoc) { lastDoc = E.kdoc; lastPro = E.proSettings; applyPrefs(first); first = false; applyProjectSettings(); void refreshOtherRefs(); void refreshIntersheetRefs(); onSheetOpened(); }
    else if (E.kdoc && E.proSettings !== lastPro) { lastPro = E.proSettings; applyProjectSettings(); void refreshIntersheetRefs(); }   // the .kicad_pro arrives after the first sheet
  });
  onProjectChanged(applyProjectSettings);
  E.gridDefault = () => defaultGrid();
  E.gridDefaultIdx = () => defaultGridIndex();
  E.gridPicked = (mm: number, idx?: number) => rememberGrid(mm, editorId(), idx);
  applyPrefs(true);
  window.addEventListener("kc-pcb-tools", () => applyPcbToolPrefs());   // the board tools load lazily
  setToggle("toggleGridOverrides", prefs().grids[editorId()].overrides.enabled);
  // for tests and other modules
  E.dialogs = { logic, openPageSettings, commitPageSettings, openFind, openFieldsTable, openAssignFootprints, openSchematicSetup, openSyncSheetPins, openPreferences, prefs, readDoc, submitDocOp, saveProject, applyProjectSettings, toolCtx };
}

/** Switch to the project's root schematic (the one named like the board, else the first) and run `fn` once it is open. */
function openSchematicThen(fn: () => void): boolean {
  const docs = (appState.docs || []) as { docId: string; docType: string; path: string }[]; const schs = docs.filter((d) => d.docType === "kicad_sch"); if (!schs.length) return false;
  const stem = String((appState.doc && appState.doc.path) || "").replace(/\.kicad_pcb$/, "");
  const root = schs.find((d) => d.path.replace(/\.kicad_sch$/, "") === stem) || schs.slice().sort((a, b) => a.path.split("/").length - b.path.split("/").length)[0];
  openDocId(root.docId);
  const t0 = Date.now(); const wait = (): void => { if (E.kdoc && isSch()) { setTimeout(fn, 300); return; } if (Date.now() - t0 < 30000) setTimeout(wait, 200); else toast("The schematic did not open"); };
  setTimeout(wait, 200); return true;
}
