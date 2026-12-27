import { netLabel } from "../../../platform/review/names";
// contextmenu.ts — the right-click menu: KiCad's selection rule, the menu for the active tool
// (ctxmenus.ts), and what each entry does here.
//
// The editor resolves every entry to a plain row (label, icon name, hotkey hint, check mark and
// either a run token or the reason it is dimmed) and publishes the tree on the store; the React
// ContextMenu component renders it and answers with dispatch({ type: "contextMenu", run }).
import { actions as CTX_ACTIONS } from "../generated/kicad-context-spec.json";
import { stitchMenuState } from "./pcbdialogs/via-stitch";
import { menuMeta } from "../menuspec";
import type { AppAction, CtxItem, Editor } from "../../../shared/store";
import { ZOOM_LIST, toolFor } from "../tables";
import { gridChoiceText } from "../../../shared/units";
import { deleteSelectedField } from "./fieldops";
import { HANDLERS } from "./actions";
import { canComment, commentOnItem, commentOnNet, netOfItem, showThread, startThread, threadsOnItem } from "./comments";
import { APP_TOOLS, state, store } from "./appstore";
import { enterSheet, gridIndex, rootSchematic, setGridIndex, topLevelSchematics } from "./doc";
import { FP } from "./fpedit";
import { ARC_EDIT_MODE_MENU, JUNCTION_ACTIONS, evaluate, GRID_ORIGIN, menuFor, type MenuCtx, type MenuDef, type Resolved } from "./ctxmenus";
import { activeModuleTool, applyPickMode, clearAllSelection, selectedAnywhere, hitsAt, markerUnder, interactionBusy, pcbState, pickAt, schState, selectAt, selectionBox, selectionChanged, selectionIds, selectionItems, selectItemId, stage, startFieldMove, startMove, toolCtx, worldMm, zoomBy } from "./gestures";
import { E } from "./state";
import { symbolVariantOverride } from "../canvas/variant-model";
import { boardTerminalPadState, netChainMenuRows, setTerminalPad, type ChainRow } from "./netchains";
import { isPastDragThreshold } from "../tools/drag-threshold";
import { placeCrosshair } from "./crosshair";
import { rightClickKeepsSelection } from "./kicad-input";
import { HIT_PX, nearestFootprint, schCands, filterAllows, groupExpand, selectedFields } from "./selection";
import { activeModule, deleteSelection, moduleTool, runModuleAction, selectAll, setTool } from "./tools";
import { isSch, kicadZoom, pxPerMm, requestRender } from "./view";
import { measureCopy, openSelectionProperties } from "./pointer";
/** The table cell selection's view for the menu, filled in by editor/tablecells.ts at install. */
export const tableMenu: { state(): { n: number; block: boolean; merged: boolean; structure: boolean } | null; pick(mm: Mm): boolean; actions: Record<string, () => boolean> } = { state: () => null, pick: () => false, actions: {} };
import { toast } from "./util";
import { prefs } from "../dialogs/prefs";
import { IS_MAC } from "../../../shared/keys";
import { editableCornersSelected } from "./pcbdialogs/vertex-editor";
import { gateSwapMenuState, selectedPadsInOrder, swapGateNets } from "./pcbdialogs/swap-nets";
import { clickMode, modifiersState } from "./selmodes";
import { analyzePointHere } from "./pcbdialogs/point-probe";

type Mm = [number, number];
type Run = () => void;
interface Meta { id: string; label: string; tip: string | null; icon: string | null; key: string | null }
const META = CTX_ACTIONS as unknown as Record<string, Meta>;
/** Junction's own entries (ctxmenus.ts JUNCTION_ACTIONS). */
const junctionMeta = (act: string): Meta | null => { const j = JUNCTION_ACTIONS[act]; return j ? { id: act, label: j.label, tip: null, icon: j.icon || null, key: null } : null; };
/** The context spec holds what the generator saw in context menus; entries added by hand (PCB_POINT_EDITOR) fall back to the action table. */
const metaOf = (act: string): Meta | null => META[act] || junctionMeta(act) || (menuMeta(act.startsWith("SCH_") ? "sch" : act.startsWith("PCB_") ? "pcb" : null, act.split("::").pop() as string) as Meta | null);


const DESKTOP = "runs in the desktop app";
const NOT_YET = "not available in the web editor yet";
const VIEW_ONLY = "view-only access";

// ---------------------------------------------------------------- the menu's view of the editor
const editor = (): Editor => (isSch() ? "sch" : "pcb");
const ptsCount = (node: SNode): number => { const p = KiCadCanvas.kid(node, "pts"); return p ? KiCadCanvas.kids(p, "xy").length : 0; };
/** The kind a SELECTION_CONDITION sees: a two-point graphic polyline is KiCad's SCH_LINE on the notes layer. */
function kindOf(it: KItem): string { return it.docType === "sch" && it.kind === "polyline" && ptsCount(it.node) === 2 ? "gline" : it.kind; }
const isLocked = (node: SNode): boolean => { const l = KiCadCanvas.kid(node, "locked"); return node.includes("locked") || (!!l && KiCadCanvas.str(l[1]) !== "no"); };
const flag = (node: SNode, key: string): string => { const k = KiCadCanvas.kid(node, key); return k ? KiCadCanvas.str(k[1]) : ""; };
const attrHas = (node: SNode, word: string): boolean => { const a = KiCadCanvas.kid(node, "attr"); return !!a && a.includes(word); };

const SCH_ARC_MODES = ["drawArcCenter", "drawArcStartEndMid", "drawArcStartEndCenter", "drawArcTangent", "drawArcStartDirEnd"];
function schArcChecks(): Record<string, boolean> {
  const m = CollabTools.sch as unknown as { _?: { schArcDrawMode?: () => number } } | undefined; const f = m && m._ && m._.schArcDrawMode; if (!f) return {};
  const cur = f(); return Object.fromEntries(SCH_ARC_MODES.map((id, i) => ["SCH_ACTIONS::" + id, cur === i]));
}
function attributeChecks(items: KItem[]): Record<string, boolean> {
  const some = (f: (n: SNode) => boolean) => items.length > 0 && items.every((it) => f(it.node));
  if (isSch()) return {
    "SCH_ACTIONS::setDNP": some((n) => flag(n, "dnp") === "yes"),
    "SCH_ACTIONS::setExcludeFromBOM": some((n) => flag(n, "in_bom") === "no"),
    "SCH_ACTIONS::setExcludeFromBoard": some((n) => flag(n, "on_board") === "no"),
    "SCH_ACTIONS::setExcludeFromSim": some((n) => flag(n, "exclude_from_sim") === "yes"),
    "SCH_ACTIONS::setExcludeFromPosFiles": some((n) => flag(n, "in_pos_files") === "no"),
    // EE_GRAPHIC_TOOL's arc mode check items: the mode ARC_MODE_SESSION draws in
    ...schArcChecks(),
  };
  // ROUTER_TOOL's check items (router mode, corner mode) as pcb-tools.js's router settings stand
  const router = (CollabTools.pcb as unknown as { routerChecks?: () => Record<string, boolean> } | undefined);
  return {
    ...(router && router.routerChecks ? router.routerChecks() : {}),
    "PCB_ACTIONS::toggleExcludeFromBOM": some((n) => attrHas(n, "exclude_from_bom")),
    "PCB_ACTIONS::toggleExcludeFromPosFiles": some((n) => attrHas(n, "exclude_from_pos_files")),
    "PCB_ACTIONS::toggleExcludeFromSim": some((n) => attrHas(n, "exclude_from_sim")),
  };
}

/** SCH_EDIT_TOOL::Init's variantActiveCondition and symbolHasVariantSymbol (one symbol whose variant record on the
 *  current sheet holds a symbol override). */
function schVariantState(sch: boolean, items: KItem[]): { variantActive: boolean; hasVariantSymbol: boolean } {
  const v = sch ? String((E as { currentVariant?: string }).currentVariant || "") : "";
  if (!v) return { variantActive: false, hasVariantSymbol: false };
  const path = (E as { currentSheetPathOf?: () => string | null }).currentSheetPathOf?.() || null;
  const one = items.length === 1 && items[0].kind === "symbol" ? items[0] : null;
  return { variantActive: true, hasVariantSymbol: !!one && !!symbolVariantOverride(one.node, v, path) };
}
function menuCtx(): MenuCtx {
  const s = schState(), p = pcbState(), sch = isSch();
  // PlaceSymbol / TwoClickPlace: the item riding the cursor is the selection (selectionClear, AddItemToSel( item ))
  const carryItem = sch && s && s.carry && (s.carry as { item?: KItem | null }).item ? (s.carry as { item: KItem }).item : null;
  const items = carryItem ? [carryItem] : selectionItems();
  const kinds = items.map(kindOf);
  // the fields and pins (SCH_FIELD_T, SCH_PIN_T, SCH_SHEET_PIN_T) a schematic selection holds alongside its items
  if (sch && !carryItem) { for (let i = 0; i < selectedFields().length; i++) kinds.push("field"); for (const q of E.selPins as { id: string }[]) kinds.push(E.kdoc && E.kdoc.items.get(q.id)?.kind === "sheet" ? "sheet_pin" : "pin"); }
  else if (E.selField && !kinds.length) kinds.push("field");
  const cells = tableMenu.state(); if (cells) for (let i = 0; i < cells.n; i++) kinds.push("table_cell");   // PCB_TABLECELL_T / SCH_TABLECELL_T
  const boardPads = sch ? [] : selectedPadsInOrder(); for (let i = 0; i < boardPads.length; i++) kinds.push("pad");   // pads picked on their own: PCB_PAD_T in m_selection
  if (sch && !kinds.length) { const mk = ((E.markers || []) as { selected?: boolean; severity?: string }[]).find((m) => m && m.selected); if (mk) kinds.push(mk.severity === "exclusion" ? "marker_excluded" : "marker"); }   // SCH_MARKER_T
  const draw = sch ? (s && s.draw) : (p && p.draw);
  const n = draw && Array.isArray(draw.pts) ? draw.pts.length : 0;
  const outline = !!draw && (sch ? draw.shape === "polygon" || draw.shape === "rulearea" : ["gpoly", "zone", "thievingzone", "viastitch", "rulearea"].includes(draw.shape));
  const drawingLine = sch && !!s && (!!s.wire || (!!s.draw && s.draw.shape === "lines"));
  const routing = !sch && !!p && !!p.route;
  const root = sch ? rootSchematic() : null;
  // PCB_POINT_EDITOR's corner conditions, asked of the module for the one selected item at the cursor
  const P = (window as unknown as { PcbTools?: { canAddCorner?: (it: unknown) => boolean; canRemoveCorner?: (d: KDoc, id: string, at: number[] | null) => boolean; handleKeyAt?: (d: KDoc, at: number[] | null) => string | null; snapAllLayersOn?: (ctx: unknown) => boolean } }).PcbTools;
  const one = !sch && items.length === 1 ? items[0] : null;
  // SCH_POINT_EDITOR's, asked of the schematic module for its edited item at the cursor
  const SP = sch ? (CollabTools as unknown as { sch?: { canAddCorner?: (ctx: unknown, at: number[] | null) => boolean; canRemoveCorner?: (ctx: unknown, at: number[] | null) => boolean } }).sch : null;
  const schCorner = (fn?: (ctx: unknown, at: number[] | null) => boolean): boolean => { try { return !!(fn && items.length === 1 && E.kdoc && fn(toolCtx(), (E.lastCursorMm as number[] | null) || null)); } catch (e) { return false; } };
  const canAddCorner = sch ? schCorner(SP ? SP.canAddCorner : undefined) : !!(one && P && P.canAddCorner && P.canAddCorner(one));
  const canRemoveCorner = sch ? schCorner(SP ? SP.canRemoveCorner : undefined) : !!(one && P && P.canRemoveCorner && E.kdoc && P.canRemoveCorner(E.kdoc as KDoc, one.id, (E.lastCursorMm as number[] | null) || null));
  // PCB_POINT_EDITOR::HasCorner / HasMidpoint (the handle under the cursor) and CanChamferCorner (a polygon or a zone)
  let handleKey: string | null = null; try { handleKey = one && P && P.handleKeyAt && E.kdoc ? P.handleKeyAt(E.kdoc as KDoc, (E.lastCursorMm as number[] | null) || null) : null; } catch (e) { handleKey = null; }
  const midHandle = !!handleKey && /^[em]\d/.test(handleKey);
  return {
    snapAllLayers: (() => { try { return !sch && !!(P && P.snapAllLayersOn && P.snapAllLayersOn(toolCtx())); } catch (e) { return false; } })(),
    hasCorner: !!handleKey && !midHandle, hasMidpoint: midHandle, canChamferCorner: !!one && (one.kind === "gr_poly" || one.kind === "zone"),
    editor: editor(), kinds, tool: E.tool, drawingLine, routing,
    routeOtherEnd: routing && !!(P && (P as { routeHasOtherEnd?: (ctx: unknown) => boolean }).routeHasOtherEnd && (P as { routeHasOtherEnd: (ctx: unknown) => boolean }).routeHasOtherEnd(toolCtx())),
    inRouteSelected: !sch && !!p && !!(p as { routeQueue?: unknown }).routeQueue,
    fpEditor: !sch && !!(E.kdoc && E.kdoc.fpEditor), padEdit: !sch && !!FP.padEdit,
    busy: interactionBusy() || drawingLine || routing || !!draw || (sch && !!s && !!s.carry),
    canAddCorner, canRemoveCorner, editableCorners: !sch && editableCornersSelected(),
    canClose: outline && n >= 3, canUndoPoint: (outline || (!!draw && (draw.shape === "lines" || draw.shape === "gcurve"))) && n >= 1,
    ...symbolMenuState(sch),
    pinAlts: !!(E.selPins.length === 1 && E.kdoc && schPins() && schPins()!.pinAlternates(E.kdoc as KDoc, E.selPins[0])),   // ALT_PIN_FUNCTION_MENU: one pin only
    unitsSelection: sch && !!E.kdoc && !!schPins() && !!schPins()!.sameSymbolMultiUnitSelection && schPins()!.sameSymbolMultiUnitSelection!(E.kdoc as KDoc, items).length > 0,
    pinSwaps: sch && !!prefs().schEditing.unconstrainedPinSwaps,
    ...schVariantState(sch, items),
    highlight: !!E.highlightIds, belowRoot: !!root && !topLevelSchematics().some((t) => t.doc === (state as { doc?: unknown }).doc),
    hasLocked: items.some((it) => isLocked(it.node)), hasUnlocked: items.some((it) => !isLocked(it.node)),
    groupSelected: sch ? schGroupSelected(items) : boardGroupSelected(), ...boardMenuState(sch), ...(sch ? {} : stitchState()), ...(sch ? {} : multichannelState(items as KItem[])),
    inGroup: sch ? !!((CollabTools.sch as unknown as { enteredGroupId?: () => string | null } | undefined)?.enteredGroupId?.()) : !!(CollabTools.pcb && (CollabTools.pcb.state as { enteredGroup?: string | null }).enteredGroup),
    hasItems: !!E.kdoc && E.kdoc.items.size > 0, checks: attributeChecks(items),
    overDrawingSheet: sch && !items.length && overDrawingSheet(),
    cells: cells ? { block: cells.block, merged: cells.merged, structure: cells.structure } : null,
    gateSwap: boardPads.length ? gateSwapMenuState() : undefined,
  };
}

/** SCH_CONDITIONS::SingleMultiUnitSymbol / SingleMultiBodyStyleSymbol, asked of the schematic module for its menu symbol. */
function symbolMenuState(sch: boolean): Pick<MenuCtx, "multiUnitSymbol" | "multiBodyStyleSymbol"> {
  const m = sch && CollabTools.sch ? CollabTools.sch.symbolMenus : undefined; if (!m || !E.kdoc) return {};
  try { const c = m.conditions(toolCtx()); return { multiUnitSymbol: c.multiUnit, multiBodyStyleSymbol: c.multiBodyStyle }; } catch (e) { return {}; }
}

// ---------------------------------------------------------------- what an entry does
const moduleKey = (key: string): Run => () => { const m = activeModule(); if (m && m.onKey) { try { m.onKey(key, {}, toolCtx()); } catch (e) { console.warn(e); } requestRender(); } };
const escape: Run = () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); };

/** The cursor lies on a drawing-sheet item (SCH_EDIT_TOOL propertiesCondition with nothing selected). */
function overDrawingSheet(): boolean {
  const K = window.KDialogs as unknown as { overDrawingSheet?: (p: [number, number]) => boolean } | undefined, c = E.lastCursorMm as [number, number] | null;
  return !!(K && K.overDrawingSheet && c && K.overDrawingSheet(c));
}
/** The same action as E (SCH_EDIT_TOOL / EDIT_TOOL::Properties): one item's dialog, Track & Via Properties over tracks
 *  and vias, or the infobar's "Use Properties panel" for any other multiple selection. */
function openProperties(): void { openSelectionProperties(); }
/** SCH_MOVE_TOOL: selected pins move as their parent symbols. */
function promotePin(): void {
  if (!E.selPins.length) return; const ids = Array.from(new Set((E.selPins as { id: string }[]).map((p) => p.id))); E.selPins = [];
  const fps = ids.map((id) => (E.items as { id: string }[]).find((f) => f.id === id)).filter((f): f is { id: string } => !!f);
  if (fps.length) E.selected = fps[0] as typeof E.selected; if (fps.length > 1) E.selection = new Set(fps.map((f) => f.id));
}
function deleteAll(): void {
  const ids = selectionIds(); if (!ids.length) return;
  clearAllSelection(false); E.selection = new Set(ids); deleteSelection(); selectionChanged();
}

/** Entries with behaviour of their own.  A function returns the runner, or a string saying why the row is dimmed. */
const SPECIAL: Record<string, (c: MenuCtx) => Run | string> = {
  "ACTIONS::cancelInteractive": () => escape,
  "ACTIONS::finishInteractive": (c) => (c.drawingLine || c.routing || c.canUndoPoint || (c.editor === "sch" && (c.tool === "arc" || c.tool === "bezier")) || (c.editor === "pcb" && (c.tool === "garc" || c.tool === "gcurve")) ? moduleKey("End") : "nothing is being drawn"),
  "SCH_ACTIONS::undoLastSegment": (c) => (schState()?.wire ? moduleKey("Backspace") : c.canUndoPoint ? moduleKey("Backspace") : "no segment to take back"),
  "ACTIONS::deleteLastPoint": () => moduleKey("Backspace"),
  "SCH_ACTIONS::switchSegmentPosture": () => (schState()?.wire ? moduleKey("/") : "no wire is being drawn"),
  "ACT_SwitchPosture": (c) => (c.routing ? moduleKey("/") : "no track is being routed"),
  "ACT_PlaceThroughVia": (c) => (c.routing ? moduleKey("v") : "no track is being routed"),
  "PCB_ACTIONS::routerUndoLastSegment": (c) => (c.routing ? moduleKey("Backspace") : "no track is being routed"),
  "SCH_ACTIONS::closeOutline": () => moduleKey("End"),
  "PCB_ACTIONS::closeOutline": () => moduleKey("End"),
  "PCB_ACTIONS::analyzePoint": () => analyzePointHere,   // at the menu's position (contextMenuAction puts it in E.lastCursorMm)
  "SCH_ACTIONS::properties": () => (window.KDialogs ? openProperties : NOT_YET),
  "PCB_ACTIONS::properties": () => (window.KDialogs ? openProperties : NOT_YET),
  "ACTIONS::selectAll": () => () => { clearAllSelection(false); selectAll(); requestRender(); },
  "ACTIONS::unselectAll": () => () => clearAllSelection(),
  // SCH_EDIT_TOOL::SwapPinLabels (the error goes to the infobar)
  "SCH_ACTIONS::swapPinLabels": () => (schPins() ? () => { const P = schPins()!; const err = P.swapPinLabels(toolCtx(), (E.selPins as PinRef[]).slice()); if (err) toast(err, 5000); selectionChanged(); requestRender(); } : NOT_YET),
  // SCH_EDIT_TOOL::SwapUnitLabels and SwapPins (the errors go to the infobar)
  "SCH_ACTIONS::swapUnitLabels": () => (schPins() && schPins()!.swapUnitLabels ? () => { const err = schPins()!.swapUnitLabels!(toolCtx(), selectionItems()); if (err) toast(err, 5000); selectionChanged(); requestRender(); } : NOT_YET),
  "SCH_ACTIONS::swapPins": () => (schPins() && schPins()!.swapPins ? () => { const err = schPins()!.swapPins!(toolCtx(), (E.selPins as PinRef[]).slice(), !!prefs().schEditing.unconstrainedPinSwaps); if (err) toast(err, 5000); selectionChanged(); requestRender(); } : NOT_YET),
  // a field selected on its own: a schematic field is hidden (SCH_EDIT_TOOL::DoDelete, fieldops.ts); a board footprint field
  // goes to the board module's Delete (EDIT_TOOL::DeleteItems, PCB_FIELD_T: "Hide Field")
  "ACTIONS::doDelete": () => (E.selField && !selectionItems().length ? (isSch() ? () => { deleteSelectedField(); } : moduleKey("Delete")) : E.selPins.length ? () => { /* SCH_EDIT_TOOL::DoDelete: a pin is never deleted on its own */ } : deleteAll),
  // SCH_MOVE_TOOL with a field selected on its own: the field follows the cursor (gestures.ts startFieldMove)
  "SCH_ACTIONS::move": () => (E.selField && !selectionItems().length ? () => { startFieldMove((E.lastCursorMm || [0, 0]) as [number, number]); } : selectionItems().length || E.selPins.length ? () => { promotePin(); startMove("move"); } : NOT_YET),
  "SCH_ACTIONS::drag": () => (E.selField && !selectionItems().length ? () => { startFieldMove((E.lastCursorMm || [0, 0]) as [number, number]); } : selectionItems().length || E.selPins.length ? () => { promotePin(); startMove("drag"); } : NOT_YET),
  "PCB_ACTIONS::move": () => (selectionItems().length || E.selField ? () => { startMove("move"); } : NOT_YET),
  "PCB_ACTIONS::drag45Degree": () => dragTrack(false), "PCB_ACTIONS::dragFreeAngle": () => dragTrack(true),
  "SCH_ACTIONS::enterSheet": () => { const it = selectionItems()[0]; const file = it && it.file; return file ? () => enterSheet(file) : NOT_YET; },
  "SCH_ACTIONS::leaveSheet": () => () => HANDLERS.navigateUp(),
  "SCH_ACTIONS::clearHighlight": () => clearHighlight, "PCB_ACTIONS::clearHighlight": () => clearHighlight,
};
function clearHighlight(): void { if (!runModuleAction("clearHighlight")) { E.highlightIds = null; } requestRender(); }
function dragTrack(free: boolean): Run | string {
  const it = selectionItems()[0]; if (!it) return NOT_YET;
  if (it.kind === "footprint") return () => { const m = CollabTools.pcb as unknown as { dragSelection?: (c: unknown) => boolean }; if (!(m.dragSelection && m.dragSelection(toolCtx()))) startMove("move"); };   // attached tracks follow
  if ((it.kind !== "segment" && it.kind !== "via") || !moduleTool("drag")) return NOT_YET;
  // EDIT_TOOL::Drag -> ROUTER_TOOL::InlineDrag: the selection is dragged by the router, 45° or free angle
  return () => { const m = CollabTools.pcb as unknown as { inlineDrag?: (c: unknown, f: boolean) => boolean }; if (m.inlineDrag) m.inlineDrag(toolCtx(), free); selectionChanged(); };
}

/** KiCad action → module action id, where the web's id differs. */
const ALIAS: Record<Editor, Record<string, string>> = {
  sch: { rotateCCW: "rotateSelection", rotateCW: "rotateSelectionCW", mirrorH: "mirrorSelectionX", mirrorV: "mirrorSelectionY", autoplaceFields: "autoplace", groupEnter: "enterGroup", groupLeave: "leaveGroup" },
  pcb: { flip: "flipSelection", moveExact: "moveExactly", packAndMoveFootprints: "pack", rotateCcw: "rotateSelection", rotateCw: "rotateSelectionCw", groupEnter: "enterGroup", groupLeave: "leaveGroup" },
};
/** Board entries whose short id collides with a handler that means something else here. */
const NO_HANDLER = new Set(["PCB_ACTIONS::mirrorH", "PCB_ACTIONS::mirrorV"]);
/** What a view-only visitor may still run: looking, selecting, navigating, copying. */
const READ_ONLY_OK = new Set(["cancelInteractive", "selectAll", "unselectAll", "properties", "enterSheet", "leaveSheet", "clearHighlight", "highlightNetSelection", "highlightNet",
  "selectConnection", "selectNet", "selectNode", "selectSameSheet", "selectUnconnected", "filterSelection", "copy", "copyAsText", "showDatasheet", "selectColumns", "selectRows", "selectTable", "exportTableCSV", "editTable", "inspectClearance", "showNetInRatsnest", "hideNetInRatsnest", "analyzePoint"]);

/** SCH_SELECTION_TOOL's groupEnterCondition: the selection is one SCH_GROUP (held here as the group with its members). */
function schGroupSelected(items: KItem[]): boolean {
  const groups = items.filter((it) => it.kind === "group"); if (!groups.length) return false;
  const sm = CollabTools.sch as unknown as { expandGroups?: (d: KDoc, ids: string[]) => string[] } | undefined; if (!sm || !sm.expandGroups || !E.kdoc) return groups.length === 1 && items.length === 1;
  // one top-level group: every selected item is that group or one of its (nested) members
  for (const g of groups) { let all: Set<string>; try { all = new Set(sm.expandGroups(E.kdoc as KDoc, [g.id])); } catch (e) { continue; } if (items.every((it) => all.has(it.id))) return true; }
  return false;
}
/** VIA_STITCH_TOOL's conditions. */
function stitchState(): { stitchExcludable?: boolean; stitchClearable?: boolean } {
  try { const s = stitchMenuState(); return { stitchExcludable: s.excludable, stitchClearable: s.clearable }; } catch (e) { return {}; }
}
/** The board module's view of the selection for the Grouping and Zone Priority sub-menus (their update() greys entries). */
function boardMenuState(sch: boolean): Pick<MenuCtx, "grouping" | "zoneCanRaise" | "zoneCanLower" | "constrained" | "constraintsAlways"> {
  if (sch || !CollabTools.pcb || !CollabTools.pcb.menuState || !E.kdoc) return {};
  try { return CollabTools.pcb.menuState(toolCtx()); } catch (e) { return {}; }
}
/**
 * MULTICHANNEL_CONTEXT_MENU's conditions (offChannel: no selected group is a repeated channel; the linked rule areas
 * the selection stands for) and PCB_SELECTION_TOOL's applyDesignBlockLayoutCondition (a selected group has a design
 * block link), asked of the board tools' multichannel module.
 */
function multichannelState(items: KItem[]): Pick<MenuCtx, "mcOffChannel" | "mcLinked" | "designBlockGroup"> {
  type McLike = { Multichannel: new (doc: KDoc) => { channelZone(g: KItem): string | null; linkedAreasIn(ids: Iterable<string>): string[] } };
  const M = (window as unknown as { PcbTools?: { multichannel?: McLike } }).PcbTools?.multichannel;
  if (!M || !E.kdoc) return {};
  try {
    const mc = new M.Multichannel(E.kdoc as KDoc), groups = items.filter((it) => it.kind === "group");
    return { mcOffChannel: !groups.some((g) => !!mc.channelZone(g)), mcLinked: mc.linkedAreasIn(items.map((it) => it.id)).length,
      designBlockGroup: groups.some((g) => g.node.some((c) => Array.isArray(c) && c[0] === "lib_id" && !!KiCadCanvas.str(c[1]))) };
  } catch (e) { return {}; }
}
/** PCB_SELECTION_TOOL's groupEnterCondition: the selection is one group. */
function boardGroupSelected(): boolean {
  if (isSch() || !CollabTools.pcb || !CollabTools.pcb.selectedTopGroup) return false;
  try { return !!CollabTools.pcb.selectedTopGroup(toolCtx()); } catch (e) { return false; }
}
function resolve(act: string, c: MenuCtx): { run?: Run; why?: string; key?: string } {
  const sid = act.split("::").pop() as string, ed = c.editor, m = activeModule();
  if (E.viewOnly && !READ_ONLY_OK.has(sid)) return { why: VIEW_ONLY };
  // the table edit tool: its own actions, and Properties / clipboard / Delete on a cell selection
  const ta = tableMenu.actions[act];
  if (ta && (act.startsWith("ACTIONS::") && !["ACTIONS::copy", "ACTIONS::paste", "ACTIONS::cut", "ACTIONS::doDelete"].includes(act) || c.kinds.some((k) => k === "table_cell"))) return { run: () => { ta(); selectionChanged(); } };
  // MeasureTool's loop takes ACTIONS::copy while it runs: the ruler's readout
  if (act === "ACTIONS::copy" && c.tool === "measure" && ed !== "sch") return { run: () => { measureCopy(); } };
  const special = SPECIAL[act];
  if (special) { const r = special(c); return typeof r === "string" ? { why: r } : { run: r }; }
  const mid = ALIAS[ed][sid] || sid, ma = m && m.actions ? m.actions[mid] : undefined;
  if (ma) return { run: () => { runModuleAction(mid); selectionChanged(); }, key: ma.key || undefined };
  const h = (HANDLERS as Record<string, ((a: unknown) => void) | undefined>)[sid];
  if (h && !NO_HANDLER.has(act)) return { run: () => h(null) };
  const tid = toolFor(ed, sid);
  // a context-menu action carries the position the menu was opened at (ACTION_MENU::OnMenuEvent): a schematic tool
  // started from it is primed there, so Add Junction places at once and the label entries open their dialog
  const primed = ed === "sch" && moduleTool(tid || "") ? (m as unknown as { hotkeyTool?: (id: string, ctx: unknown, at?: number[] | null) => unknown }).hotkeyTool : undefined;
  if (tid && primed) return { run: () => { primed(tid, toolCtx(), (E.lastCursorMm as number[] | null) || null); } };
  if (tid) return (APP_TOOLS as string[]).includes(tid) || moduleTool(tid) ? { run: () => setTool(tid) } : { why: NOT_YET };
  return { why: DESKTOP };
}

// ---------------------------------------------------------------- rows
let runners = new Map<number, Run>(), token = 0, menuId = 0;
let anchor: { x: number; y: number; mm: Mm } | null = null;
const runRow = (fn: Run): number => { runners.set(++token, fn); return token; };

function zoomRows(): CtxItem[] {
  const cur = kicadZoom();
  return ZOOM_LIST[editor()].map((f) => ({ label: `Zoom: ${f.toFixed(2)}`, check: true, checked: Math.abs(f - cur) / cur < 0.1, run: runRow(() => zoomBy(f / cur)) }));
}
function gridRows(c: MenuCtx): CtxItem[] {
  const rows: CtxItem[] = [row(GRID_ORIGIN, false, c), { sep: true }];
  // GRID_MENU::update: every grid of the list in the user units, the current one checked
  const vp = store.get().viewport;
  const cur = gridIndex();
  vp.gridChoices.forEach((g, i) => {
    rows.push({ label: gridChoiceText(g, vp.units, vp.lastImperial, isSch() ? "sch" : "pcb"), check: true, checked: i === cur, run: runRow(() => setGridIndex(i)) });
  });
  return rows;
}
function row(act: string, check: boolean, c: MenuCtx, disabled?: boolean): CtxItem {
  const meta = metaOf(act), r = resolve(act, c);
  // an action that is ours (no KiCad TOOL_ACTION): the board / schematic module's own label
  const own = meta ? null : (activeModule()?.actions?.[act.split("::").pop() as string] as { label?: string } | undefined);
  const it: CtxItem = { act, label: meta ? meta.label : own && own.label ? own.label : (act.split("::").pop() as string), icon: meta && meta.icon ? meta.icon : undefined, key: r.key || (meta && meta.key) || undefined };
  if (check) { it.check = true; it.checked = !!c.checks[act]; }
  if (disabled) it.why = r.why || " ";   // greyed by the menu's update() (ACTION_MENU::Enable( id, false ))
  else if (r.run) it.run = runRow(r.run); else it.why = r.why || DESKTOP;
  return it;
}
function rows(list: Resolved[], c: MenuCtx): CtxItem[] {
  return list.map((e): CtxItem => {
    if ("sep" in e) return { sep: true };
    if ("menu" in e) return { label: e.menu.title, icon: e.menu.icon, sub: subRows(e.menu, e.items, c) };
    return row(e.act, e.check, c, e.disabled);
  });
}
/** DIFF_PAIR_MENU's rows, from the board module (pcb-tools.js diffPairMenu). */
interface DpRow { sep?: boolean; label?: string; tip?: string; checked?: boolean; run?: () => void }
function diffPairRows(): CtxItem[] {
  const pcb = (CollabTools as unknown as { pcb?: { diffPairMenu?: (ctx: unknown) => DpRow[] } }).pcb;
  if (!pcb || !pcb.diffPairMenu) return [];
  return pcb.diffPairMenu(toolCtx()).map((r): CtxItem => (r.sep ? { sep: true } : { label: r.label, check: true, checked: !!r.checked, run: runRow(() => { if (r.run) r.run(); }) }));
}
/** TRACK_WIDTH_MENU's rows, from the board module (pcb-tools.js trackWidthMenu). */
function trackWidthRows(): CtxItem[] {
  const pcb = (CollabTools as unknown as { pcb?: { trackWidthMenu?: (ctx: unknown) => DpRow[] } }).pcb;
  if (!pcb || !pcb.trackWidthMenu) return [];
  return pcb.trackWidthMenu(toolCtx()).map((r): CtxItem => (r.sep ? { sep: true } : { label: r.label, check: true, checked: !!r.checked, run: runRow(() => { if (r.run) r.run(); }) }));
}
/** VIA_SIZE_MENU's rows, from the board module (pcb-tools.js viaSizeMenu). */
function viaSizeRows(): CtxItem[] {
  const pcb = (CollabTools as unknown as { pcb?: { viaSizeMenu?: (ctx: unknown) => DpRow[] } }).pcb;
  if (!pcb || !pcb.viaSizeMenu) return [];
  return pcb.viaSizeMenu(toolCtx()).map((r): CtxItem => (r.sep ? { sep: true } : { label: r.label, check: true, checked: !!r.checked, run: runRow(() => { if (r.run) r.run(); }) }));
}
/** The schematic module's pin helpers (sch-tools pins.ts). */
interface PinRef { id: string; number: string }
interface SchPins {
  pinAlternates(d: KDoc, r: PinRef): { base: string; alts: string[]; current: string } | null;
  setAltPinFunction(ctx: unknown, r: PinRef, alt: string): boolean;
  pinHelper(ctx: unknown, pins: PinRef[], what: string, ref?: (it: KItem) => string): string[];
  swapPinLabels(ctx: unknown, pins: PinRef[]): string | null;
  swapUnitLabels?(ctx: unknown, items: KItem[]): string | null;
  swapPins?(ctx: unknown, pins: PinRef[], allow: boolean, project?: string): string | null;
  sameSymbolMultiUnitSelection?(d: KDoc, items: KItem[]): KItem[];
  PIN_HELPERS: { id: string; label: string; icon: string }[];
}
function schPins(): SchPins | null { const m = CollabTools.sch; const u = m && (m._ as unknown as SchPins | undefined); return u && typeof u.pinHelper === "function" ? u : null; }
/** ALT_PIN_FUNCTION_MENU::update: the base function, then the alternates (a std::map, so by name), as check items. */
function pinFunctionRows(): CtxItem[] {
  const P = schPins(), pin = (E.selPins.length === 1 ? E.selPins[0] : null) as PinRef | null; if (!P || !pin || !E.kdoc) return [];
  const info = P.pinAlternates(E.kdoc as KDoc, pin); if (!info) return [];
  const ro = !!E.viewOnly;
  const one = (name: string, on: boolean): CtxItem => { const it: CtxItem = { label: name, check: true, checked: on }; if (ro) it.why = VIEW_ONLY; else it.run = runRow(() => { P.setAltPinFunction(toolCtx(), pin, name); requestRender(); }); return it; };
  const out = [one(info.base, !info.current || info.current === info.base)];
  for (const a of info.alts.slice().sort()) if (a !== info.base) out.push(one(a, a === info.current));
  return out;
}
/** GATE_SWAP_MENU::update: "Swap with %s" for each unit the one hit unit can swap with (Swap Gate Nets with its name). */
function gateSwapRows(c: MenuCtx): CtxItem[] {
  return (c.gateSwap ? c.gateSwap.targets : []).map((name): CtxItem => {
    const it: CtxItem = { label: `Swap with ${name}` };
    if (E.viewOnly) it.why = VIEW_ONLY; else it.run = runRow(() => { swapGateNets(toolCtx() as ToolCtx, name); requestRender(); });
    return it;
  });
}
/**
 * SYMBOL_UNIT_MENU::update: the units as check items (the symbol's ticked, " (already placed)" after the held ones),
 * then "Place unit %s" for the free ones.  A choice is SCH_EDIT_FRAME::SelectUnit / placeNextSymbolUnit on the
 * selected symbol, or SelectUnit on the one being placed (PlaceSymbol's TA_CHOICE_MENU_CHOICE).
 */
function symbolUnitRows(): CtxItem[] {
  const m = CollabTools.sch ? CollabTools.sch.symbolMenus : undefined; if (!m || !E.kdoc) return [];
  const ro = !!E.viewOnly;
  return m.units(toolCtx()).map((r): CtxItem => {
    if (r.sep) return { sep: true };
    const it: CtxItem = r.place ? { label: r.label } : { label: r.label, check: true, checked: !!r.checked };
    if (ro) it.why = VIEW_ONLY;
    else it.run = runRow(() => { const c = toolCtx(); if (r.place) m.placeUnit(c, r.place); else m.selectUnit(c, r.unit || 1); selectionChanged(); requestRender(); });
    return it;
  });
}
/** BODY_STYLE_MENU::update: Standard / Alternate (De Morgan) or the library's body style names, the symbol's ticked. */
function bodyStyleRows(): CtxItem[] {
  const m = CollabTools.sch ? CollabTools.sch.symbolMenus : undefined; if (!m || !E.kdoc) return [];
  const ro = !!E.viewOnly;
  return m.bodyStyles(toolCtx()).map((r): CtxItem => {
    const it: CtxItem = { label: r.label, check: true, checked: !!r.checked };
    if (ro) it.why = VIEW_ONLY; else it.run = runRow(() => { m.selectBodyStyle(toolCtx(), r.bodyStyle || 1); selectionChanged(); requestRender(); });
    return it;
  });
}
/** PIN_TRICKS_MENU::update: Wire, No Connect, Net Label, Hierarchical Label, Global Label on the selected pins. */
function pinHelperRows(): CtxItem[] {
  const P = schPins(), pins = E.selPins.slice() as PinRef[]; if (!P || !pins.length) return [];
  return P.PIN_HELPERS.map((h): CtxItem => {
    const it: CtxItem = { label: h.label, icon: h.icon };
    if (E.viewOnly) it.why = VIEW_ONLY;
    else it.run = runRow(() => { E.selPins = []; P.pinHelper(toolCtx(), pins, h.id); selectionChanged(); requestRender(); });
    return it;
  });
}
/** NET_CHAIN_MENU::update's rows (editor/netchains.ts); an action row takes the action's label unless it names its own. */
function netChainRows(c: MenuCtx): CtxItem[] {
  const conv = (r: ChainRow): CtxItem => {
    if (r.sub) return { label: r.label, sub: r.sub.map(conv) };
    if (r.act) { const it = row(r.act, false, c, r.disabled); if (r.label) it.label = r.label; return it; }
    const it: CtxItem = { label: r.label };
    if (r.disabled || !r.run) it.why = " "; else it.run = runRow(r.run);
    return it;
  };
  return netChainMenuRows().map(conv);
}
/** REPLACE_TERMINAL_PAD_MENU::update: Terminal A / B for a selected pad on a chain, greyed when the pad already is that terminal. */
function terminalPadRows(): CtxItem[] {
  const st = boardTerminalPadState(); if (!st) return [];
  return [0, 1].map((j): CtxItem => {
    const it: CtxItem = { label: j ? "Terminal B" : "Terminal A" };
    if (st.old[j] && st.old[j] === st.pad) it.why = " ";
    else if (E.viewOnly) it.why = VIEW_ONLY;
    else it.run = runRow(() => { setTerminalPad(st.old[j], st.pad); });
    return it;
  });
}
/** The schematic module's bus unfolding (sch-tools unfold.ts). */
interface UnfoldEntry { name: string; bus: boolean; members: string[] }
interface SchUnfold { unfoldEntries(d: KDoc, bus: KItem): UnfoldEntry[]; busForUnfolding(ctx: unknown): KItem | null; printBusForUI(s: string): string; unfoldAction(ctx: unknown, o: unknown): boolean }
function schUnfold(): SchUnfold | null { const m = CollabTools.sch; const u = m && (m._ as unknown as SchUnfold | undefined); return u && typeof u.unfoldEntries === "function" ? u : null; }
/**
 * BUS_UNFOLD_MENU::update as popup entries: "No bus selected" / "Bus has no members" dimmed, else the members (a nested
 * bus, and a differential pair's common stem, as a submenu); `title` adds the dimmed "Unfold from Bus" row on top.
 */
function unfoldPopup(entries: UnfoldEntry[], bus: KItem | null, at: Mm, title: boolean): PopupEntry[] {
  const U = schUnfold(); if (!U) return [];
  if (!bus) return [{ label: "No bus selected", disabled: true }];
  if (!entries.length) return [{ label: "Bus has no members", disabled: true }];
  const run = (net: string) => () => { U.unfoldAction(toolCtx(), { bus, member: net, at }); requestRender(); };
  const out: PopupEntry[] = title ? [{ label: "Unfold from Bus", disabled: true }] : [];
  const diff = new Map<string, PopupEntry>();
  const stem = (n: string) => (/[+\-PN]$/.test(n) ? n.slice(0, -1) : null);
  for (const e of entries) {
    if (!e.bus) { out.push({ label: U.printBusForUI(e.name), run: run(e.name) }); continue; }
    let sub: PopupEntry;
    const st = stem(e.name);
    if (st !== null && e.members.length) { const had = diff.get(st); if (had) sub = had; else { sub = { label: U.printBusForUI(st), sub: [] }; diff.set(st, sub); out.push(sub); } }
    else { sub = { label: U.printBusForUI(e.name), sub: [] }; out.push(sub); }
    for (const n of e.members) {
      const s2 = stem(n);
      if (s2 !== null) { let d = diff.get(s2); if (!d) { d = { label: U.printBusForUI(s2), sub: [] }; diff.set(s2, d); sub.sub!.push(d); } d.sub!.push({ label: U.printBusForUI(n), run: run(n) }); }
      else sub.sub!.push({ label: U.printBusForUI(n), run: run(n) });
    }
  }
  return out;
}
function unfoldRows(): CtxItem[] {
  const U = schUnfold(), d = E.kdoc as KDoc | null; if (!U || !d) return [];
  const bus = U.busForUnfolding(toolCtx()), at: Mm = [E.lastCursorMm[0], E.lastCursorMm[1]];
  return popupRows(unfoldPopup(bus ? U.unfoldEntries(d, bus) : [], bus, at, false));
}
// SCH_LINE_WIRE_BUS_TOOL::UnfoldBus (C, Edit / context menu with no net given): the titled menu at the cursor
(E.hooks as Record<string, unknown>).busUnfoldMenu = (entries: UnfoldEntry[], bus: KItem | null, at: Mm): void => {
  const c = (E.lastClient as [number, number] | null) || [window.innerWidth / 2, window.innerHeight / 2];
  openPopupMenu(c[0], c[1], unfoldPopup(entries, bus, at, true));
};
function subRows(menu: MenuDef, items: Resolved[], c: MenuCtx): CtxItem[] { return menu.dynamic === "unfold" ? unfoldRows() : menu.dynamic === "zoom" ? zoomRows() : menu.dynamic === "grid" ? gridRows(c) : menu.dynamic === "diffpair" ? diffPairRows() : menu.dynamic === "trackwidth" ? trackWidthRows() : menu.dynamic === "viasize" ? viaSizeRows() : menu.dynamic === "pinfunction" ? pinFunctionRows() : menu.dynamic === "pinhelpers" ? pinHelperRows() : menu.dynamic === "gateswap" ? gateSwapRows(c) : menu.dynamic === "netchain" ? netChainRows(c) : menu.dynamic === "terminalpad" ? terminalPadRows() : menu.dynamic === "symbolunit" ? symbolUnitRows() : menu.dynamic === "bodystyle" ? bodyStyleRows() : rows(items, c); }

/** "Symbol R1 (10k)", "Wire", "Track [VCC] on B.Cu, length 0.6400 mm": how KiCad names an item in a disambiguation menu. */
function describe(it: KItem | string): string {
  const P = (window as unknown as { PcbTools?: { itemDescription?: (d: KDoc, id: string, u: string) => string } }).PcbTools;
  if (!isSch() && P && P.itemDescription && E.kdoc) { const t = P.itemDescription(E.kdoc as KDoc, typeof it === "string" ? it : it.id, E.units); if (t) return t; }
  const S = CollabTools.sch as unknown as { itemDescription?: (d: KDoc, id: string, u: string) => string } | undefined;
  if (isSch() && S && S.itemDescription && E.kdoc) {
    // a collected pin ("id#pin:N") or field ("id@field:Name") is described as SCH_PIN / SCH_FIELD::GetItemDescription
    const key = typeof it === "string" ? it : it.id, pi = key.indexOf("#pin:"), fi = key.indexOf("@field:");
    const t = pi > 0 ? (S.itemDescription as (d: KDoc, id: string, u: string, sub?: { field?: string; pin?: string }) => string)(E.kdoc as KDoc, key.slice(0, pi), E.units, { pin: key.slice(pi + 5) })
      : fi > 0 ? (S.itemDescription as (d: KDoc, id: string, u: string, sub?: { field?: string; pin?: string }) => string)(E.kdoc as KDoc, key.slice(0, fi), E.units, { field: key.slice(fi + 7) })
      : S.itemDescription(E.kdoc as KDoc, key, E.units);
    if (t) return t;
  }
  if (typeof it === "string") return it;
  const names = (CollabTools.props && CollabTools.props.KIND_NAMES) || {};
  const kind = names[it.kind] || it.kind.replace(/^gr_/, "").replace(/_/g, " ").replace(/^./, (ch) => ch.toUpperCase());
  const what = it.ref ? `${it.ref}${it.value ? ` (${it.value})` : ""}` : it.name || (it.kind.includes("label") || it.kind === "text" || it.kind === "gr_text" ? KiCadCanvas.str(it.node[1]) : "");
  const layer = it.docType === "pcb" && it.layer ? ` on ${it.layer}` : "";
  return `${kind}${what ? " " + what : ""}${layer}`;
}
/**
 * The candidates under the cursor, as ids: on a board a pad under the cursor is its own candidate
 * ("footprintId#padIndex", ahead of its footprint), as PCB_SELECTION_TOOL's collector lists PCB_PAD_T.
 */
export function candidatesAt(mm: Mm, withFields = false, info?: CollectInfo | null): string[] {
  // schematic: disambiguateCursor's SelectPoint with m_skip_heuristics: every collected item, pin and field that is
  // Selectable and passes the filter
  if (isSch() && E.kdoc && CollabTools.sch && CollabTools.sch._ && (CollabTools.sch._ as { clickCandidates?: unknown }).clickCandidates) return schCands(mm, { skip: true }).cands.map((c) => c.key);
  if (isSch() || !E.kdoc) return hitsAt(mm).map((it) => it.id);
  const d = E.kdoc as KDoc, hidden = E.hiddenLayers as Set<string>;
  const P = (window as unknown as { PcbTools?: { itemPassesFilter?: PassesFilter } }).PcbTools;
  const f = store.get().filter as Record<string, boolean>;
  // collectAtPoint: everything Selectable under the cursor first, then the Selection Filter (itemPassesFilter)
  const ids = hitsAt(mm, true).map((it) => it.id);
  // FOOTPRINT::HitTestAccurate: a footprint is hit inside its bounding hull, not only on its drawn shapes;
  // GuessSelectionCandidates then weighs it against what else is there
  for (const it of d.items.values()) {
    if (it.kind !== "footprint" || ids.includes(it.id) || !it.bbox || (E.objectHidden && E.objectHidden(it))) continue;
    if (KiCadCanvas.itemVisible(it, hidden) && footprintHullHit(it, mm)) ids.push(it.id);
  }
  let pad: { item?: KItem; index?: number } | null = null;
  try { pad = (KiCadCanvas.padAt as (d: KDoc, x: number, y: number) => { item?: KItem; index?: number } | null)(d, mm[0], mm[1]); } catch { pad = null; }
  if (pad && pad.item && pad.index !== undefined && !(E.objectHidden && E.objectHidden(pad.item))) { const i = ids.indexOf(pad.item.id); const key = `${pad.item.id}#${pad.index}`; if (i >= 0) ids.splice(i, 0, key); else ids.unshift(key); }
  // GENERAL_COLLECTOR collects the PCB_FIELD under the cursor too ("fpId@field:Name"); the menus list it, the board
  // module's hover selection takes fields through its own requestField
  if (withFields) {
    const hit = KiCadCanvas.fieldAt(d, mm[0], mm[1], hidden);
    const fid = hit && hit.item.kind === "footprint" ? fieldId(hit.item.id, hit.name) : null;
    if (fid && !ids.includes(fid)) ids.unshift(fid);
  }
  if (info) info.preFilter = ids.length;
  const base = (id: string): KItem | undefined => { const h = id.indexOf("#"), fi = id.indexOf("@field:"); return d.items.get(h > 0 ? id.slice(0, h) : fi > 0 ? id.slice(0, fi) : id); };
  // FilterCollectedItems: the Selection Filter, "Locked items" by the item or its parent footprint (a single clicked pad excepted)
  let kept = ids.filter((id) => {
    const it = base(id); if (!it) return false;
    if (P && P.itemPassesFilter) return P.itemPassesFilter(d, f, it, { pad: id.includes("#"), child: id.includes("@field:"), multi: false, rejected: info ? info.rejected : undefined });
    return id.includes("#") ? f.pads !== false : id.includes("@field:") ? f.text !== false : filterAllows(it.kind, it);
  });
  // FilterCollectorForHierarchy: nothing outside an entered group
  const pm = CollabTools.pcb;
  if (pm && pm.withinEnteredGroup) { try { const ok = new Set(pm.withinEnteredGroup(d, kept.map((id) => base(id)!.id))); kept = kept.filter((id) => ok.has(base(id)!.id)); } catch (e) { console.warn(e); } }
  return kept;
}
/** collectAtPoint's by-products: how many items were under the cursor before the filter, and which filter boxes turned them away. */
export interface CollectInfo { preFilter?: number; rejected?: Set<string> }
type PassesFilter = (d: KDoc, f: Record<string, boolean>, it: KItem, o: { pad?: boolean; child?: boolean; multi?: boolean; rejected?: Set<string> }) => boolean;
const fieldId = (fpId: string, name: string): string => `${fpId}@field:${name}`;   // pcb-tools guess.ts fieldCandidateId
/** The item a candidate row brightens: a pad's or a field's footprint. */
const candidateHover = (id: string): string => (id.includes("#") ? id.slice(0, id.indexOf("#")) : id.includes("@field:") ? id.slice(0, id.indexOf("@field:")) : id);
/** Select one candidate: a pad key goes to the board module's pad selection, a field key selects that field alone. */
function selectCandidate(id: string): void {
  const fi = id.indexOf("@field:");
  if (fi > 0 && !isSch()) { E.selField = { id: id.slice(0, fi), name: id.slice(fi + 7) }; requestRender(); return; }
  if (isSch()) {   // a symbol's field or pin picked from the list is the selection on its own
    const pi = id.indexOf("#pin:");
    if (fi > 0) { E.selField = { id: id.slice(0, fi), name: id.slice(fi + 7) }; requestRender(); return; }
    if (pi > 0) { E.selPins = [{ id: id.slice(0, pi), number: id.slice(pi + 5) }]; requestRender(); return; }
  }
  const hash = id.indexOf("#");
  if (hash > 0 && !isSch()) { const ps = pcbState() as unknown as { padSel?: string | null } | null; if (ps) ps.padSel = id; requestRender(); return; }
  // FilterCollectorForHierarchy: a member of a group (or generator) selects its top-level parent, which this
  // selection model holds as the parent's id with all its members
  const g = isSch() ? null : groupExpand([id]);
  if (g && g.size > 1) {
    const d = E.kdoc as KDoc, ps = pcbState(), fps = [...g].filter((m) => (E.items as { id: string }[]).some((q) => q.id === m));
    if (fps.length) { for (const m of g) E.selection.add(m); E.selected = (E.items as { id: string }[]).find((q) => q.id === (fps.includes(id) ? id : fps[0])) as typeof E.selected; if (ps) for (const m of g) { const it = d.items.get(m); if (it && it.kind !== "footprint") ps.sel.delete(m); } }
    else if (ps) ps.sel = new Set(g);
    requestRender(); return;
  }
  selectItemId(id);
}
/**
 * PCB_SELECTION_TOOL::GuessSelectionCandidates (pcb-tools.js guessCandidates): exact hits beat sloppy ones, a small
 * item beats a much larger one around it, the active layer beats the others — so only real overlaps (stacked tracks,
 * a via on a track, two pads) stay ambiguous.
 */
type Guess = (d: KDoc, ids: string[], where: Mm, o: { px: number; hidden: Set<string>; viewport: [number, number]; activeLayer?: string; highContrast?: boolean; marker?: { pts: number[][]; layer?: string } }) => string[];
/**
 * BOARD_INSPECTION_TOOL::pickItemForInspection's click: GENERAL_COLLECTOR over the inspection's types (`kinds`; a pad
 * as "fpId#index"), the selectable ones, filterCollectorForInspection (a group's members under the point stand for
 * the group, a footprint goes when a pad, via, track, arc or zone is there too) and GuessSelectionCandidates; the
 * first that is left, or null.
 */
export function inspectionPickAt(mm: Mm, kinds: Set<string>): string | null {
  if (isSch() || !E.kdoc) return null;
  const d = E.kdoc as KDoc;
  const kindOf = (id: string): string => { const fi = id.indexOf("@field:"); if (fi > 0) return "field"; if (id.indexOf("#") > 0) return "pad"; const it = d.items.get(id); return it ? it.kind : ""; };
  const typeOk = (k: string): boolean => kinds.has(k) || (kinds.has("shape") && /^gr_(line|rect|circle|arc|poly|curve|ellipse|ellipse_arc)$/.test(k)) || (kinds.has("text") && (k === "gr_text" || k === "gr_text_box"));
  let ids = candidatesAt(mm, kinds.has("field"));
  const add: string[] = [];
  for (const id of ids) { const it = d.items.get(id); if (it && it.kind === "group") for (const m of groupExpand([id])) if (m !== id && !ids.includes(m) && (E.kdoc as KDoc).items.has(m)) add.push(m); }
  ids = ids.concat(add).filter((id) => typeOk(kindOf(id)));
  if (ids.some((id) => ["pad", "via", "segment", "arc", "zone"].includes(kindOf(id)))) ids = ids.filter((id) => kindOf(id) !== "footprint");
  ids = ids.filter((id) => kindOf(id) !== "group");
  const P = (window as unknown as { PcbTools?: { guessCandidates?: Guess } }).PcbTools;
  if (ids.length > 1 && P && P.guessCandidates) { try { ids = P.guessCandidates(d, ids, mm, guessOpts()); } catch (e) { console.warn(e); } }
  return ids.length ? ids[0] : null;
}
/**
 * selectPoint with a DRC marker under the cursor: GENERAL_COLLECTOR collects the marker (PCB_MARKER_T) with the
 * items there and GuessSelectionCandidates weighs it like them (an exact hit on its polygon, its small area), so a
 * marker drawn over a track or a pad is still picked.  True when the marker is among what the heuristics keep.
 */
export function markerWinsAt(mm: Mm, marker: { x: number; y: number; layer?: string }): boolean {
  if (isSch() || !E.kdoc) return false;
  const ids = candidatesAt(mm, true); if (!ids.length) return true;
  const P = (window as unknown as { PcbTools?: { guessCandidates?: Guess } }).PcbTools; if (!P || !P.guessCandidates) return false;
  const scale = (KiCadCanvas.MARKER_SCALE as { pcb: number }).pcb;
  const pts = (KiCadCanvas.markerPolygon as (m: { x: number; y: number }, s: number) => number[][])(marker, scale);
  try { return P.guessCandidates(E.kdoc as KDoc, ids, mm, Object.assign(guessOpts(), { marker: { pts, layer: marker.layer } })).includes("@marker"); } catch (e) { console.warn(e); return false; }
}
/** GuessSelectionCandidates' view of the editor: a pixel in mm, the hidden layers, the viewport, the real active layer and high-contrast mode. */
function guessOpts(): { px: number; hidden: Set<string>; viewport: [number, number]; activeLayer?: string; highContrast?: boolean } {
  const ppm = Math.max(1e-6, pxPerMm()), r = stage.getBoundingClientRect();
  return { px: 1 / ppm, hidden: E.hiddenLayers as Set<string>, viewport: [r.width / ppm, r.height / ppm], activeLayer: (E.activeLayer as string) || undefined, highContrast: !!(E.renderOpts && E.renderOpts.highContrast) };
}
function ambiguousAt(mm: Mm, withFields = false): string[] {
  // schematic: what SCH_SELECTION_TOOL::GuessSelectionCandidates leaves of the collector (sch-tools guess.ts)
  if (isSch() && E.kdoc && CollabTools.sch && CollabTools.sch._ && (CollabTools.sch._ as { clickCandidates?: unknown }).clickCandidates) return schCands(mm).cands.map((c) => c.key);
  const ids = candidatesAt(mm, withFields); if (isSch() || !E.kdoc) return ids;
  const P = (window as unknown as { PcbTools?: { guessCandidates?: Guess } }).PcbTools;
  if (P && P.guessCandidates) {
    try { return P.guessCandidates(E.kdoc as KDoc, ids, mm, guessOpts()); } catch (e) { console.warn(e); }
  }
  const others = ids.filter((id) => { const it = (E.kdoc as KDoc).items.get(id); return !(it && it.kind === "footprint"); });
  return others.length ? others : ids;
}
/**
 * The board module's hover selection (PCB_SELECTION_TOOL::RequestSelection with nothing selected) asks here: the
 * candidates under a point after GuessSelectionCandidates, and doSelectionMenu between them at the pointer.
 */
E.hooks.candidatesAt = (mm: Mm): string[] => (E.kdoc ? ambiguousAt(mm) : []);
/**
 * A left click on a footprint field: GENERAL_COLLECTOR collects the PCB_FIELD beside the tracks, pads and footprints
 * under the cursor, and GuessSelectionCandidates weighs them together (exact hits, a small item within a much larger
 * one, the active layer).  "field" when the field alone is left, "other" when it lost (a track on the active copper
 * layer under a silkscreen reference, say) so the click picks what won instead, and "menu" when more than one
 * candidate is left: selectPoint then opens doSelectionMenu (Clarify Selection, with Show More Choices over all).
 */
E.hooks.fieldWins = (mm: Mm, fpId: string, name: string, ev?: { clientX: number; clientY: number }): "field" | "other" | "menu" => {
  if (isSch() || !E.kdoc) return "field";
  const P = (window as unknown as { PcbTools?: { guessCandidates?: Guess; fieldCandidateId?: (id: string, n: string) => string } }).PcbTools;
  if (!P || !P.guessCandidates || !P.fieldCandidateId) return "field";
  const fid = P.fieldCandidateId(fpId, name);
  const ids = candidatesAt(mm).filter((id) => id !== fid); if (!ids.length) return "field";
  ids.unshift(fid);
  let kept: string[]; try { kept = P.guessCandidates(E.kdoc as KDoc, ids, mm, guessOpts()); } catch (e) { console.warn(e); return "field"; }
  if (!kept.includes(fid)) return "other";
  if (kept.length === 1) return "field";
  if (!ev) return "field";
  E.lastCursorMm = mm; clarifyPopup(ev, kept, null, ids); return "menu";
};
/**
 * The footprint field (PCB_FIELD) RequestSelection's collector keeps at a point, or null: the field's text quad is
 * under the point, the selection filter lets text through, and its own footprint is not collected there too —
 * FilterCollectorForHierarchy drops a child whose footprint is a candidate, and GENERAL_COLLECTOR collects a
 * footprint by its hull (FOOTPRINT::HitTestAccurate, which leaves the fields out) within the 5 px accuracy.
 */
E.hooks.fieldAt = (mm: Mm): { id: string; name: string } | null => {
  if (isSch() || !E.kdoc) return null;
  const f = store.get().filter as Record<string, boolean>; if (f.text === false) return null;
  const hit = KiCadCanvas.fieldAt(E.kdoc as KDoc, mm[0], mm[1], E.hiddenLayers as Set<string>); if (!hit || hit.item.kind !== "footprint") return null;
  if (f.footprints !== false && footprintHullHit(hit.item, mm)) return null;
  return { id: hit.item.id, name: hit.name };
};
/** FOOTPRINT::HitTestAccurate as the editor approximates it (canvas hitTestDetail): the box of its shapes and pads, never its texts, within 5 px. */
function footprintHullHit(it: KItem, mm: Mm): boolean {
  const tol = HIT_PX / Math.max(1e-6, pxPerMm()), hidden = E.hiddenLayers as Set<string>;
  const geomBox = KiCadCanvas.geomBox as (g: KGeom) => number[] | null;
  let hull: number[] | null = null;
  for (const g of it.geom) {
    if ((g.layer && hidden.has(g.layer)) || g.padText || g.padNum || g.noBox || g.t === "text") continue;
    const b = geomBox(g); if (!b) continue;
    hull = hull ? [Math.min(hull[0], b[0]), Math.min(hull[1], b[1]), Math.max(hull[2], b[2]), Math.max(hull[3], b[3])] : b.slice();
  }
  return !!hull && mm[0] >= hull[0] - tol && mm[0] <= hull[2] + tol && mm[1] >= hull[1] - tol && mm[1] <= hull[3] + tol;
}
E.hooks.clarify = (ids: string[], then: (picked: string[]) => void, all?: string[] | null): void => {
  const c = (E.lastClient as [number, number] | null) || [window.innerWidth / 2, window.innerHeight / 2];
  const mm = E.lastCursorMm as Mm | null;
  clarifyPopup({ clientX: c[0], clientY: c[1] }, ids, then, all !== undefined ? all : mm && !isSch() ? candidatesAt(mm, true) : null);
};
/** getItemDescription of SELECTION_TOOL::doSelectionMenu: a footprint that reads like another candidate adds its library id. */
function describeAmong(id: string, ids: string[]): string {
  const PA = (window as unknown as { PcbTools?: { itemDescriptionAmong?: (d: KDoc, id: string, ids: string[], u: string) => string } }).PcbTools;
  if (!isSch() && PA && PA.itemDescriptionAmong && E.kdoc) { const t = PA.itemDescriptionAmong(E.kdoc as KDoc, id, ids, E.units); if (t) return t; }
  return describe(id);
}
/**
 * Alt+click in the select tool (SELECTION_TOOL::setModifiersState: m_skip_heuristics off Windows): every item under
 * the cursor in KiCad's "Clarify Selection" popup (doSelectionMenu) — numbered rows, then Select All.  False when the
 * click is not ambiguous, and the click selects as usual.
 */
export function openClarifyMenu(ev: { clientX: number; clientY: number }, mode: PickMode | null = null): boolean {
  if (!E.kdoc || state.view !== "editor" || (E.tool !== "select" && E.tool !== "highlight") || interactionBusy()) return false;
  const mm = worldMm(ev); E.lastCursorMm = mm;
  const ids = candidatesAt(mm, true).slice(0, 100); if (ids.length < 2) return false;
  clarifyPopup(ev, ids, null, null, mode); return true;
}
/** A zone hit on its outline (ZONE::HitTest( point ): corners and edges), not merely on its filled area. */
function zoneOutlineHit(it: KItem, mm: Mm, tol: number): boolean {
  const geomHit = KiCadCanvas.geomHit as (g: KGeom, x: number, y: number, tol: number) => boolean, hidden = E.hiddenLayers as Set<string>;
  for (const g of it.geom) { if (g.fill || (g.layer && hidden.has(g.layer)) || g.noBox) continue; try { if (geomHit(g, mm[0], mm[1], tol)) return true; } catch { /* unknown record */ } }
  return false;
}
/**
 * PCB_SELECTION_TOOL::selectPoint without modifiers, on a board: collect what is under the point, filter it
 * (Selection Filter, entered group), run GuessSelectionCandidates; one candidate replaces the selection, several open
 * Clarify Selection (doSelectionMenu), none clears the selection — and when only the filter emptied the list its
 * boxes flash (HighlightSelectionFilter).  onDrag (the press of a drag with nothing selected): zones hit only on
 * their filled area do not count (zoneFilledAreaFilter) and an ambiguous point selects nothing ("menu": KiCad waits
 * for the button and then asks).  True when something was selected.
 */
export function boardSelectPoint(mm: Mm, ev: { clientX: number; clientY: number }, onDrag = false): boolean | "menu" {
  if (isSch() || !E.kdoc) return false;
  const d = E.kdoc as KDoc;
  if (CollabTools.pcb && CollabTools.pcb.leaveGroupOutside) { try { CollabTools.pcb.leaveGroupOutside(mm, toolCtx()); } catch (e) { console.warn(e); } }
  const info: CollectInfo = { rejected: new Set<string>() };
  let all = candidatesAt(mm, true, info);
  if (onDrag) { const tol = HIT_PX / Math.max(1e-6, pxPerMm()); all = all.filter((id) => { const it = d.items.get(id); return !(it && it.kind === "zone" && !zoneOutlineHit(it, mm, tol)); }); }
  let ids = all;
  const P = (window as unknown as { PcbTools?: { guessCandidates?: Guess } }).PcbTools;
  if (ids.length > 1 && P && P.guessCandidates) { try { ids = P.guessCandidates(d, ids, mm, guessOpts()); } catch (e) { console.warn(e); } }
  // one top-level group per candidate: two members of the same group are one choice
  { const seen = new Set<string>(); ids = ids.filter((id) => { if (id.includes("#") || id.includes("@field:")) return true; const g = groupExpand([id]); const key = g.size > 1 ? [...g].sort()[0] : id; if (seen.has(key)) return false; seen.add(key); return true; }); }
  if (!ids.length) {
    if (!all.length && (info.preFilter || 0) > 0 && info.rejected && info.rejected.size) flashSelectionFilter([...info.rejected]);
    if (selectedAnywhere().size || E.selField) { clearAllSelection(false); selectionChanged(); }
    return false;
  }
  E.lastCursorMm = mm;
  if (ids.length > 1) { if (onDrag) return "menu"; clarifyPopup(ev, ids.slice(0, 100), null, all); return false; }
  clearAllSelection(false); selectCandidate(ids[0]); selectionChanged();
  return true;
}
/**
 * selectPoint with a modifier held (Shift adds, Ctrl toggles): the same collection and heuristics as the plain click;
 * one item is added / toggled, several open Clarify Selection for that mode.  False when the point holds no single
 * item of its own (nothing, or a pad — the caller's pad pick takes those).
 */
export function boardModifierPick(mm: Mm, ev: { clientX: number; clientY: number }, mode: "add" | "toggle"): boolean {
  if (isSch() || !E.kdoc) return false;
  const all = candidatesAt(mm); let ids = all;
  const P = (window as unknown as { PcbTools?: { guessCandidates?: Guess } }).PcbTools;
  if (ids.length > 1 && P && P.guessCandidates) { try { ids = P.guessCandidates(E.kdoc as KDoc, ids, mm, guessOpts()); } catch (e) { console.warn(e); } }
  if (!ids.length || ids.some((id) => id.includes("#"))) return false;
  E.lastCursorMm = mm;
  if (ids.length > 1) { clarifyPopup(ev, ids, null, all, mode); return true; }
  applyPickMode(ids[0], mode); return true;
}
/** PANEL_SELECTION_FILTER::flashCheckbox: the Selection Filter boxes that turned a click away blink (SelectionFilter.tsx). */
export function flashSelectionFilter(keys: string[]): void {
  const prev = (store.get() as unknown as { filterFlash?: { n: number } }).filterFlash;
  store.set({ filterFlash: { keys, n: ((prev && prev.n) || 0) + 1 } } as never);
}
/**
 * PCB_SELECTION_TOOL::SelectionContains( point ): is the point on a selected item, within the 20 px GRIP_MARGIN?
 * Each item by its own HitTest( point, margin ): a footprint by its bounding box without its texts, a pad by its
 * shape, a field by its text box, a zone by its outline (not its fill), everything else by its drawn shape.
 */
export function boardSelectionContains(mm: Mm): boolean {
  if (isSch() || !E.kdoc) return false;
  const d = E.kdoc as KDoc, m = 20 / Math.max(1e-6, pxPerMm()), hidden = E.hiddenLayers as Set<string>, [x, y] = mm;
  const geomHit = KiCadCanvas.geomHit as (g: KGeom, x: number, y: number, tol: number) => boolean;
  const geomBox = KiCadCanvas.geomBox as (g: KGeom) => number[] | null;
  const inBox = (b: number[] | null | undefined) => !!b && x >= b[0] - m && x <= b[2] + m && y >= b[1] - m && y <= b[3] + m;
  const ps = pcbState() as unknown as { padSel?: string | null; padAlso?: { anchor: string; keys: string[] } | null } | null;
  const pads = ps && ps.padSel ? [ps.padSel, ...(ps.padAlso && ps.padAlso.anchor === ps.padSel ? ps.padAlso.keys : [])] : [];
  for (const key of pads) {
    const h = key.lastIndexOf("#"), it = d.items.get(key.slice(0, h)), idx = +key.slice(h + 1); if (!it) continue;
    for (const g of it.geom) { if ((g as { padIndex?: number }).padIndex !== idx || g.padText || g.padNum || (g.layer && hidden.has(g.layer))) continue; try { if (geomHit(g, x, y, m)) return true; } catch { /* unknown record */ } }
  }
  for (const f of selectedFields()) {
    const it = d.items.get(f.id); if (!it) continue;
    for (const fb of (KiCadCanvas.fieldBoxes as (it: KItem, hidden: Set<string>) => { name: string; pts: number[][] }[])(it, hidden)) {
      if (fb.name !== f.name) continue;
      const xs = fb.pts.map((p) => p[0]), ys = fb.pts.map((p) => p[1]); if (inBox([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)])) return true;
    }
  }
  for (const id of selectionIds()) {
    const it = d.items.get(id); if (!it || it.kind === "group" || it.kind === "generated") continue;
    if (it.kind === "footprint") {   // FOOTPRINT::HitTest( point, accuracy ): GetBoundingBox( false ) — no texts — inflated
      let hull: number[] | null = null;
      for (const g of it.geom) { if (g.padText || g.padNum || g.noBox || g.t === "text") continue; const b = geomBox(g); if (!b) continue; hull = hull ? [Math.min(hull[0], b[0]), Math.min(hull[1], b[1]), Math.max(hull[2], b[2]), Math.max(hull[3], b[3])] : b.slice(); }
      if (inBox(hull || it.bbox)) return true; continue;
    }
    if (!inBox(it.bbox)) continue;
    for (const g of it.geom) {
      if ((g.layer && hidden.has(g.layer)) || g.noBox || (it.kind === "zone" && g.fill)) continue;
      try { if (geomHit(g, x, y, m)) return true; } catch { /* unknown record */ }
    }
  }
  return false;
}
/** selectPoint's m_additive / m_subtractive / m_exclusive_or for what the Clarify Selection menu picks. */
type PickMode = "add" | "toggle" | "remove";
/** BOARD_ITEM::GetMenuImage for a board candidate id (a pad key, a field key or an item id); undefined on a schematic. */
const SHAPE_KINDS = new Set(["gr_line", "gr_rect", "gr_circle", "gr_arc", "gr_poly", "gr_curve", "gr_bbox", "fp_line", "fp_rect", "fp_circle", "fp_arc", "fp_poly", "fp_curve"]);
function menuImage(id: string): string | undefined {
  if (isSch() || !E.kdoc) return undefined;
  if (id.includes("@field:")) return "text";   // PCB_FIELD is a PCB_TEXT
  if (id.includes("#")) return "pad";
  const it = (E.kdoc as KDoc).items.get(id); if (!it) return undefined;
  const k = it.kind;
  if (k === "footprint" || k === "group") return "module";   // PCB_GROUP::GetMenuImage is BITMAPS::module too
  if (k === "segment" || k === "arc") return "add_tracks";
  if (k === "via") return "via";
  if (k === "zone") return "add_zone";
  if (k === "gr_text") return "text";
  if (k === "gr_text_box") return "add_textbox";
  if (k === "table") return "table";
  if (k === "image") return "image";
  if (k === "target") return "add_pcb_target";
  if (k === "barcode") return "add_barcode";
  if (k === "point") return "add_point";
  if (k === "dimension") {
    const t = KiCadCanvas.kid(it.node, "type"), ty = t ? KiCadCanvas.str(t[1]) : "aligned";
    return ty === "orthogonal" ? "add_orthogonal_dimension" : ty === "leader" ? "add_leader" : ty === "radial" ? "add_radial_dimension" : ty === "center" ? "add_center_dimension" : "add_aligned_dimension";
  }
  if (SHAPE_KINDS.has(k)) return k.startsWith("fp_") ? "show_mod_edge" : "add_dashed_line";
  return undefined;
}
/**
 * SELECTION_TOOL::doSelectionMenu: up to 100 rows, the first nine numbered ("&1  …", the number also the accelerator;
 * macOS shows the accelerator only) with the item's GetMenuImage, then Select All (A) and, when the heuristics set
 * candidates aside (COLLECTOR::HasAdditionalItems), Show More Choices... (M), which opens the menu again over all of
 * them.  `then` runs after a pick (the context menu).
 */
function clarifyPopup(ev: { clientX: number; clientY: number }, ids: string[], then: ((picked: string[]) => void) | null, all?: string[] | null, mode: PickMode | null = null): void {
  runners = new Map(); anchor = null;
  ids = ids.slice(0, 100);
  const hoverOf = candidateHover;
  // selectPoint after doSelectionMenu: without a modifier the pick replaces the selection, with one it is added,
  // toggled or taken out (a pad or a field, which this selection model keeps on its own, still replaces)
  const pick = (list: string[]): void => {
    const items = list.filter((id) => !id.includes("#") && !id.includes("@field:"));
    if (mode && items.length === list.length) { for (const id of items) applyPickMode(id, mode); if (then) then(list); return; }
    // "Select All": every listed item joins one selection (on a schematic pins and fields stay out of a multi-selection;
    // on a board the pads join the pad selection, the first one its anchor)
    if (list.length > 1 && (items.length || !isSch())) {
      clearAllSelection(false); for (const id of items) applyPickMode(id, "add");
      const pads = isSch() ? [] : list.filter((id) => id.includes("#") && !id.includes("@field:")), ps = pads.length ? pcbState() as unknown as { padSel?: string | null; padAlso?: { anchor: string; keys: string[] } | null } | null : null;
      if (ps) { ps.padSel = pads[0]; ps.padAlso = pads.length > 1 ? { anchor: pads[0], keys: pads.slice() } : null; }
      selectionChanged(); if (then) then(list); return;
    }
    clearAllSelection(false); for (const id of list) selectCandidate(id); selectionChanged(); if (then) then(list);
  };
  const items: CtxItem[] = ids.map((id, i): CtxItem => ({ label: i < 9 && !IS_MAC ? `${i + 1}  ${describeAmong(id, ids)}` : describeAmong(id, ids), key: i < 9 ? String(i + 1) : undefined, mnemonic: i < 9 ? String(i + 1) : undefined, icon: menuImage(id), hover: hoverOf(id), run: runRow(() => pick([id])) }));
  // hovering Select All brightens every candidate (TA_CHOICE_MENU_UPDATE on limit + 1); choosing it selects them all, pads included
  items.push({ sep: true }, { label: "Select All", key: "A", mnemonic: "A", hover: [...new Set(ids.map(hoverOf))].join("\n"), run: runRow(() => pick(ids)) });
  const more = all ? all.filter((id) => !ids.includes(id)) : [];
  if (more.length) items.push({ label: "Show More Choices...", key: "M", mnemonic: "M", run: runRow(() => clarifyPopup(ev, ids.concat(more), then, null, mode)) });
  E.contextMenuOpen = true; E.hoverId = null; stage.classList.remove("over-sel");
  store.set({ contextMenu: { id: ++menuId, x: ev.clientX, y: ev.clientY, items } });
  requestRender();
}

/**
 * Design review rows, after KiCad's own: start a comment thread on the item under the menu (a part, a
 * track, a label …), on its net, or on the spot; and open the threads already pinned to it.
 */
function reviewRows(mm: Mm, c: MenuCtx): CtxItem[] {
  if (c.busy || (E.tool !== "select" && E.tool !== "highlight")) return [];
  const out: CtxItem[] = [], sel = selectionItems(), it = sel.length === 1 ? sel[0] : null;
  if (it) for (const t of threadsOnItem(it.id).slice(0, 4)) out.push({ label: `Show Comment: ${t.body.replace(/\s+/g, " ").slice(0, 32)}${t.body.length > 32 ? "…" : ""}`, run: runRow(() => showThread(t.id)) });
  if (canComment()) {
    if (it) {
      const what = it.ref || it.name || describe(it);
      out.push({ label: `Add Comment on ${what}…`, hover: it.id, run: runRow(() => commentOnItem(it.id, it.ref || it.name ? undefined : mm)) });
      const net = netOfItem(it, mm);
      if (net) out.push({ label: `Add Comment on Net ${netLabel(net.name)}…`, run: runRow(() => commentOnNet(it.id, mm)) });
    } else if (!sel.length) out.push({ label: "Add Comment Here…", run: runRow(() => startThread(mm, null)) });
  }
  return out;
}

// ---------------------------------------------------------------- long-press disambiguation
// SCH_SELECTION_TOOL's and PCB_SELECTION_TOOL's m_disambiguateTimer: a left press held still for
// m_DisambiguationMenuDelay (500 ms) over more than one candidate opens the Clarify Selection popup; moving or
// releasing first cancels it.  The timer runs with Shift / Ctrl held too, and disambiguateCursor's selectPoint then
// adds, toggles or removes the pick; a press the point editor took starts none (HasPoint without a modifier).
let lpTimer = 0, lpAt: { x: number; y: number } | null = null;
export function startLongPress(ev: PointerEvent): void {
  cancelLongPress();
  if (ev.button !== 0 || ev.altKey || E.tool !== "select" || !E.kdoc) return;
  const ms = modifiersState(ev, { ctrlHighlights: !isSch() && !!E.ctrlClickHighlight && E.DOC_TYPE !== "footprint" });
  if (ms.highlight) return;   // a Ctrl click that highlights a net
  const mode = clickMode(ms);
  lpAt = { x: ev.clientX, y: ev.clientY };
  const at = lpAt;
  lpTimer = window.setTimeout(() => {
    lpTimer = 0; if (!lpAt || lpAt !== at) return;
    const g = E.drag as { moved?: boolean; engine?: boolean } | null; if (g && g.moved) return;
    const ps = pcbState() as unknown as { drag?: { moved?: boolean } | null; move?: unknown; pending?: unknown; pedit?: unknown; blockDrag?: unknown } | null;
    const ss = schState() as unknown as { drag?: { moved?: boolean } | null; pending?: unknown; pedit?: unknown; wire?: unknown } | null;
    if (isSch() ? (ss && (ss.pedit || ss.wire || (ss.drag && ss.drag.moved))) : (ps && ((ps.drag && ps.drag.moved) || ps.move || ps.pedit || ps.blockDrag))) return;
    if (E.fdrag && E.fdrag.moved) return;
    // SELECTION_TOOL::onDisambiguationExpire: with two or more items selected and no modifier it is more likely a
    // paused drag than a long click
    if (selectedAnywhere().size >= 2 && !mode) return;
    if (candidatesAt(worldMm({ clientX: at.x, clientY: at.y } as PointerEvent), true).length < 2) return;
    // the press becomes the disambiguation: whatever it started (a box, a pending drag) is dropped
    E.boxSel = null; if (g) E.drag = null; if (ps) ps.pending = null; E.fdrag = null; if (E.hooks.cancelPress) E.hooks.cancelPress();
    if (isSch() && ss) {
      ss.pending = null;
      const sm = CollabTools.sch as unknown as { endDrag?: (c: unknown, commit: boolean) => void } | undefined;
      if (ss.drag && sm && sm.endDrag) { try { sm.endDrag(toolCtx(), false); } catch (e) { console.warn(e); } }
    }
    openClarifyMenu({ clientX: at.x, clientY: at.y }, mode);
  }, 500);
}
export function moveLongPress(ev: PointerEvent): void { if (lpAt && isPastDragThreshold(ev.clientX - lpAt.x, ev.clientY - lpAt.y)) cancelLongPress(); }
export function cancelLongPress(): void { if (lpTimer) window.clearTimeout(lpTimer); lpTimer = 0; lpAt = null; }

// ---------------------------------------------------------------- open / close
function show(x: number, y: number, mm: Mm): void {
  runners = new Map(); anchor = { x, y, mm };
  const c = menuCtx();
  const items = rows(evaluate(menuFor(c, activeModuleTool()), c), c);
  const review = reviewRows(mm, c);
  if (review.length) {
    // before the Zoom / Grid sub-menus that close every KiCad menu
    let at = items.length; while (at > 0 && (items[at - 1].sub || items[at - 1].sep)) at--;
    items.splice(at, 0, ...(at > 0 && !items[at - 1].sep ? [{ sep: true } as CtxItem] : []), ...review);
  }
  E.contextMenuOpen = true; E.hoverId = null; stage.classList.remove("over-sel");
  store.set({ contextMenu: { id: ++menuId, x, y, items } });
  requestRender();
}

/** SELECTION::GetBoundingBox of the selected pins and fields (their own boxes) together with any selected items. */
function schSubSelectionBox(): [number, number, number, number] | null {
  let b = selectionBox(); const d = E.kdoc as KDoc | null; if (!d) return b;
  const add = (q: number[] | null | undefined) => { if (q) b = b ? [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[2]), Math.max(b[3], q[3])] : [q[0], q[1], q[2], q[3]]; };
  const m = CollabTools.sch as unknown as { _?: { candOfKey?: (d: KDoc, key: string, hidden?: Set<string> | null) => unknown; candBox?: (d: KDoc, c: unknown) => number[]; pinKey?: (id: string, n: string) => string; fieldKey?: (id: string, n: string) => string } } | undefined;
  if (!m || !m._ || !m._.candOfKey || !m._.candBox) return b;
  const keys: string[] = [];
  for (const p of E.selPins as PinRef[]) keys.push(m._.pinKey!(p.id, p.number));
  for (const f of [E.selField, ...((E.selFields || []) as { id: string; name: string }[])]) if (f) keys.push(m._.fieldKey!(f.id, f.name));
  for (const k of keys) { try { const c = m._.candOfKey(d, k, E.hiddenLayers as Set<string>); if (c) add(m._.candBox(d, c)); } catch (e) { /* gone */ } }
  return b;
}
/**
 * SCH_SELECTION_TOOL::selectPoint on a plain click that leaves more than one candidate: the Clarify Selection popup
 * at the pointer; a pick replaces the selection, closing it without one leaves the selection as it was.
 */
export function schClarifyClick(ev: { clientX: number; clientY: number }, keys: string[], all: string[]): void {
  if (!E.kdoc || state.view !== "editor") return;
  clarifyPopup(ev, keys, null, all);
}
/**
 * A right click at a client position.  SCH_SELECTION_TOOL / PCB_SELECTION_TOOL: with nothing selected
 * the item under the cursor is selected first; with a selection, a click away from it (outside its
 * bounding box grown by a grid square) on another item replaces it; then the menu opens.
 */
export function openContextMenu(ev: { clientX: number; clientY: number }): void {
  if (!E.kdoc || state.view !== "editor") return;
  // a modal dialog takes the input; a modeless pane (PCB_VERTEX_EDITOR_PANE, Find, DRC) leaves the canvas menu working
  if (window.KDialogs && (window.KDialogs.isModalOpen ? window.KDialogs.isModalOpen() : window.KDialogs.isOpen())) return;
  const mm = worldMm(ev);
  E.lastCursorMm = mm;
  if ((E.tool === "select" || E.tool === "highlight") && !interactionBusy() && tableMenu.pick(mm)) { /* a table cell under the cursor (selectPoint collects cells) */ }
  else if ((E.tool === "select" || E.tool === "highlight") && !interactionBusy() && isSch() && markerUnder(mm)) {
    // an ERC marker under the cursor is the selection (SCH_SELECTION_TOOL collects SCH_MARKER_T)
    const mk = markerUnder(mm)!;
    if (!mk.selected) { clearAllSelection(false); const hk = E.hooks as { ercSelectMarker?: (m: unknown) => void }; if (hk.ercSelectMarker) hk.ercSelectMarker(mk); selectionChanged(); }
  }
  else if ((E.tool === "select" || E.tool === "highlight") && !interactionBusy()) {
    if (E.selPins.length || E.selField) {
      // SCH_SELECTION_TOOL: a selection of any kind (pins and fields too) changes only when the cursor is outside its
      // bounding box grown by a grid square and something else is under it; otherwise the menu is for the selection.
      // PCB_SELECTION_TOOL selects under the cursor only with nothing selected (pcb_selection_tool.cpp 514-518)
      if (!rightClickKeepsSelection(isSch(), 1, schSubSelectionBox(), mm, E.gridPitch || 0) && pickAt(mm)) selectAt(mm);
    } else if (!selectionIds().length && !(pcbState() as unknown as { padSel?: string | null } | null)?.padSel) {
      // PCB_SELECTION_TOOL::selectPoint on a right-click with nothing selected: more than one candidate left after the
      // heuristics opens the stand-alone Clarify Selection popup, and the context menu follows the pick
      const amb = ambiguousAt(mm, true);
      if (amb.length > 1) { clarifyPopup(ev, amb.slice(0, 100), () => show(ev.clientX, ev.clientY, mm), candidatesAt(mm, true)); return; }
      if (amb.length === 1 && (amb[0].includes("#") || amb[0].includes("@field:"))) { clearAllSelection(false); selectCandidate(amb[0]); selectionChanged(); }
      else if (amb.length || isSch()) selectAt(mm);
    }
    else if (!rightClickKeepsSelection(isSch(), 1, selectionBox(), mm, E.gridPitch || 0) && pickAt(mm)) selectAt(mm);
  }
  show(ev.clientX, ev.clientY, mm);
}

/**
 * The "Track routing tools" toolbar group's context menu (toolbars_pcb_editor.cpp): the three router modes as check
 * items, then Interactive Router Settings, opened under the button.
 */
export function openRouterModeMenu(at?: { left: number; bottom: number } | null): void {
  if (!E.kdoc || state.view !== "editor" || isSch()) return;
  const c = menuCtx();
  const items: CtxItem[] = [row("PCB_ACTIONS::routerHighlightMode", true, c), row("PCB_ACTIONS::routerShoveMode", true, c), row("PCB_ACTIONS::routerWalkaroundMode", true, c),
    { sep: true }, row("PCB_ACTIONS::routerSettingsDialog", false, c)];
  const x = at ? at.left : stage.getBoundingClientRect().left + 40, y = at ? at.bottom : stage.getBoundingClientRect().top + 40;
  E.contextMenuOpen = true; anchor = null;
  store.set({ contextMenu: { id: ++menuId, x, y, items } });
  requestRender();
}

/** The Draw Zone button's menu (toolbars_pcb_editor.cpp drawZone WithContextMenu): Fill All, Unfill All, Zone Manager. */
export function openZoneButtonMenu(at?: { left: number; bottom: number } | null): void {
  if (!E.kdoc || state.view !== "editor" || isSch()) return;
  const c = menuCtx();
  const items: CtxItem[] = [row("PCB_ACTIONS::zoneFillAll", false, c), row("PCB_ACTIONS::zoneUnfillAll", false, c), { sep: true }, row("PCB_ACTIONS::zonesManager", false, c)];
  const x = at ? at.left : stage.getBoundingClientRect().left + 40, y = at ? at.bottom : stage.getBoundingClientRect().top + 40;
  E.contextMenuOpen = true; anchor = null;
  store.set({ contextMenu: { id: ++menuId, x, y, items } });
  requestRender();
}

/**
 * The left toolbar's grid button menu: eeschema's holds Edit Grids... alone (toolbars_sch_editor.cpp), pcbnew's adds
 * Grid Origin... (toolbars_pcb_editor.cpp).
 */
export function openGridButtonMenu(at?: { left: number; bottom: number } | null): void {
  if (!E.kdoc || state.view !== "editor") return;
  const c = menuCtx();
  const items: CtxItem[] = [row("ACTIONS::gridProperties", false, c)];
  if (!isSch()) items.push(row(GRID_ORIGIN, false, c));
  const x = at ? at.left : stage.getBoundingClientRect().left + 40, y = at ? at.bottom : stage.getBoundingClientRect().top + 40;
  E.contextMenuOpen = true; anchor = null;
  store.set({ contextMenu: { id: ++menuId, x, y, items } });
}

/** The Arc toolbar group's menu (toolbars_pcb_editor.cpp): the three arc editing modes as check items. */
export function openArcEditModeMenu(at?: { left: number; bottom: number } | null): void {
  if (!E.kdoc || state.view !== "editor" || isSch()) return;
  const c = menuCtx();
  const items: CtxItem[] = ARC_EDIT_MODE_MENU.map((act) => row(act, true, c));
  const x = at ? at.left : stage.getBoundingClientRect().left + 40, y = at ? at.bottom : stage.getBoundingClientRect().top + 40;
  E.contextMenuOpen = true; anchor = null;
  store.set({ contextMenu: { id: ++menuId, x, y, items } });
  requestRender();
}

/** A plain entry of a stand-alone popup (a dialog's wxMenu): a label and what it runs, a separator, or a radio / check row. */
export interface PopupEntry { sep?: boolean; label?: string; tip?: string; run?: () => void; check?: boolean; checked?: boolean; disabled?: boolean; sub?: PopupEntry[] }
function popupRows(entries: PopupEntry[]): CtxItem[] {
  return entries.map((e): CtxItem => {
    if (e.sep) return { sep: true };
    if (e.sub) return { label: e.label || "", sub: popupRows(e.sub) };
    const it: CtxItem = { label: e.label || "" };
    if (e.check) { it.check = true; it.checked = !!e.checked; }
    if (e.run && !e.disabled) it.run = runRow(e.run); else it.why = e.tip || " ";
    return it;
  });
}
/** wxWindow::GetPopupMenuSelectionFromUser: a popup of plain rows at a client position, drawn by the chrome's context menu. */
export function openPopupMenu(x: number, y: number, entries: PopupEntry[]): void {
  runners = new Map(); anchor = null;
  const items = popupRows(entries);
  E.contextMenuOpen = true;
  store.set({ contextMenu: { id: ++menuId, x, y, items } });
}

export function closeContextMenu(): void {
  if (!E.contextMenuOpen && !store.get().contextMenu) return;
  E.contextMenuOpen = false; runners = new Map(); anchor = null;
  if (E.hoverId) { E.hoverId = null; }
  store.set({ contextMenu: null }); requestRender();
}

/** The chrome's answer: run a row, brighten the item a row stands for, or (neither) close. */
export function contextMenuAction(a: Extract<AppAction, { type: "contextMenu" }>): void {
  if (a.hover !== undefined) { const hs = a.hover ? a.hover.split("\n") : []; E.hoverId = hs[0] || null; E.hoverExtra = hs.slice(1); E.hoverPinned = !!a.hover; requestRender(); if (a.run === undefined) return; }
  const fn = a.run !== undefined ? runners.get(a.run) : undefined;
  const keep = anchor;
  closeContextMenu(); E.hoverPinned = false; E.hoverExtra = [];
  if (!fn) return;
  anchor = keep;                                   // Clarify Selection reopens the menu where it was
  // ACTION_MENU: evt->SetMousePosition( g_menu_open_position ) — the entry acts where the menu was opened (Paste, Add
  // Wire Here, Set Grid Origin ...), and TOOL_MANAGER puts the cursor back there (m_menuCursor)
  if (keep) { E.lastCursorMm = [keep.mm[0], keep.mm[1]]; const c = placeCrosshair(E.lastCursorMm); if (c) store.slice("viewport", { cursor: [c[0]!, c[1]!] }); }
  try { fn(); } catch (e) { console.warn("context menu action failed", e); } finally { if (!E.contextMenuOpen) anchor = null; }
}
