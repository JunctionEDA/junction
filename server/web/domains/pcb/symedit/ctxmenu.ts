// symedit/ctxmenu.ts — the Symbol Editor canvas context menus as KiCad's CONDITIONAL_MENUs build them: an entry
// whose condition is false is left out (not greyed), entries sort by their order number, and separators collapse.
//   - selection tool: SCH_SELECTION_TOOL::Init (symbolProperties / pinTable at 400, AddStandardSubMenus at 1000)
//     plus what SYMBOL_EDITOR_MOVE_TOOL (move, alignToGrid at 150), SYMBOL_EDITOR_EDIT_TOOL (200 / 250 / 300 / 400)
//     and SYMBOL_EDITOR_PIN_TOOL (push pin properties at 250) add to it;
//   - drawing tools: SCH_TOOL_BASE::Init (cancelInteractive at 1, zoom / grid), finishInteractive while an item is
//     new (SYMBOL_EDITOR_DRAWING_TOOLS::Init), and the edit tool's drawMenu rows at 200;
//   - zoom tool: ZOOM_TOOL::Init (cancelInteractive, zoom / grid).
// DOM-free: the node tests run it.

export interface SymMenuCtx {
  tool: "select" | "draw" | "zoom";
  /** an item is being drawn or placed (IsNew) */
  drawing: boolean;
  /** kinds of the selected items, in selection order ("pin", "property", "text", "rectangle", …) */
  kinds: string[];
  haveSymbol: boolean;
  /** IsSymbolEditable (not a read-only library / view-only) */
  editable: boolean;
  /** IsSymbolAlias: a derived symbol, whose only editable items are its fields */
  alias: boolean;
  canConvertStacked: boolean;
  canExplodeStacked: boolean;
}
export type SymMenuRow = string;   // an action id, "-" for a separator, "zoomMenu" / "gridMenu" for the submenus

const SWAPPABLE = new Set(["pin", "rectangle", "circle", "arc", "polyline", "bezier", "ellipse", "ellipse_arc", "text", "text_box", "property"]);
const COPY_TEXT = new Set(["text", "text_box", "property", "pin"]);

/** Collapse leading, trailing and repeated separators (CONDITIONAL_MENU::Evaluate). */
export function tidy(rows: SymMenuRow[]): SymMenuRow[] {
  const out: SymMenuRow[] = [];
  for (const r of rows) { if (r === "-" && (!out.length || out[out.length - 1] === "-")) continue; out.push(r); }
  while (out.length && out[out.length - 1] === "-") out.pop();
  return out;
}

export function symCanvasMenu(c: SymMenuCtx): SymMenuRow[] {
  const n = c.kinds.length, notEmpty = n > 0, idle = !c.drawing;
  const canEdit = c.editable && (!c.alias || c.kinds.every((k) => k === "property"));
  const rows: [number, SymMenuRow, boolean][] = [];
  const add = (order: number, id: SymMenuRow, cond = true) => rows.push([order, id, cond]);
  if (c.tool === "zoom" || c.tool === "draw") {
    add(1, "cancelInteractive"); add(1, "-");
    if (c.tool === "draw") {
      add(2, "finishInteractive", c.drawing);
      add(200, "-");
      for (const id of ["rotateCCW", "rotateCW", "mirrorV", "mirrorH"]) add(200, id, canEdit && notEmpty && idle);
      add(200, "properties", canEdit && n === 1);
    }
  } else {
    const canMove = c.editable && (!c.alias || c.kinds.every((k) => k === "property"));
    add(150, "move", canMove && notEmpty && idle); add(150, "alignToGrid", canMove && notEmpty && idle);
    add(200, "-");
    for (const id of ["rotateCCW", "rotateCW", "mirrorV", "mirrorH"]) add(200, id, canEdit && notEmpty);
    add(200, "swap", canEdit && n > 1 && c.kinds.every((k) => SWAPPABLE.has(k)));
    add(200, "properties", canEdit && n === 1);
    add(250, "-"); add(250, "convertStackedPins", canEdit && c.canConvertStacked); add(250, "explodeStackedPin", canEdit && c.canExplodeStacked);
    const onePin = n === 1 && c.kinds[0] === "pin" && c.editable && !c.alias;
    add(250, "-"); for (const id of ["pushPinLength", "pushPinNameSize", "pushPinNumSize"]) add(250, id, onePin);
    add(300, "-");
    add(300, "cut", notEmpty && idle); add(300, "copy", notEmpty && idle);
    add(300, "copyAsText", notEmpty && idle && c.kinds.every((k) => COPY_TEXT.has(k)));
    add(300, "paste", canEdit && idle); add(300, "duplicate", canEdit && notEmpty); add(300, "doDelete", canEdit && notEmpty);
    add(400, "-"); add(400, "symbolProperties", c.haveSymbol && !notEmpty); add(400, "pinTable", c.haveSymbol && !notEmpty);
    add(400, "-"); add(400, "selectAll", c.haveSymbol); add(400, "unselectAll", c.haveSymbol);
  }
  add(1000, "-"); add(1000, "zoomMenu"); add(1000, "gridMenu");
  return tidy(rows.map((r, i) => [r, i] as const).sort((a, b) => a[0][0] - b[0][0] || a[1] - b[1]).filter(([r]) => r[2]).map(([r]) => r[1]));
}

/** What the library tree's selection is (SYMBOL_EDITOR_CONTROL::Init's conditions). */
export interface SymTreeCtx {
  /** a library row is selected (libSelectedCondition) */
  libSelected: boolean;
  /** a library is known from the selection: a library or one of its symbols (libInferredCondition) */
  libInferred: boolean;
  /** one symbol (symbolSelectedCondition) */
  symbolSelected: boolean;
  /** that symbol is derived (derivedSymbolSelectedCondition) */
  derived: boolean;
  /** the selected library rows are all pinned / all unpinned (LIBRARY_EDITOR_CONTROL checkPinnedStatus) */
  allPinned: boolean;
  allUnpinned: boolean;
  /** more than one row is selected and each names a symbol (multiSymbolSelectedCondition) */
  multiSymbol?: boolean;
  /** the target library is a directory library (isUnpackedLibraryCondition) / one file (isPackedLibraryCondition) */
  unpacked?: boolean;
  packed?: boolean;
  /** the target symbol is derived or has derived symbols (relatedSymbolSelectedCondition) */
  related?: boolean;
}

// ---------------------------------------------------------------- the tree's selection (LIB_TREE with MULTISELECT)
/** A tree row: a library, a symbol of it, or one unit of that symbol. */
export interface TreeRowId { lib: string; name?: string; unit?: number }
export const sameRow = (a: TreeRowId, b: TreeRowId): boolean => a.lib === b.lib && a.name === b.name && a.unit === b.unit;
/**
 * A click on a row of the symbol tree (wxDataViewCtrl with wxDV_MULTIPLE, SYMBOL_TREE_PANE's LIB_TREE::MULTISELECT):
 * a plain click selects that row alone, Ctrl (Cmd) adds or removes it, Shift selects the rows from the anchor to it in
 * display order (Ctrl+Shift adds that range).  The anchor moves on a plain or Ctrl click.
 */
export function treeClick(rows: TreeRowId[], selection: TreeRowId[], anchor: TreeRowId | null, clicked: TreeRowId, mods: { ctrl: boolean; shift: boolean }): { selection: TreeRowId[]; anchor: TreeRowId } {
  if (mods.shift && anchor) {
    const a = rows.findIndex((r) => sameRow(r, anchor)), b = rows.findIndex((r) => sameRow(r, clicked));
    if (a >= 0 && b >= 0) {
      const range = rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((r) => ({ ...r }));
      const sel = mods.ctrl ? selection.concat(range.filter((r) => !selection.some((x) => sameRow(x, r)))) : range;
      return { selection: sel, anchor };
    }
  }
  if (mods.ctrl) {
    const on = selection.some((x) => sameRow(x, clicked));
    return { selection: on ? selection.filter((x) => !sameRow(x, clicked)) : selection.concat([{ ...clicked }]), anchor: { ...clicked } };
  }
  return { selection: [{ ...clicked }], anchor: { ...clicked } };
}
/** A right click: on a selected row the selection stays, elsewhere that row alone is selected (wxDataViewCtrl). */
export function treeRightClick(selection: TreeRowId[], clicked: TreeRowId): TreeRowId[] {
  return selection.some((x) => sameRow(x, clicked)) ? selection : [{ ...clicked }];
}
/** LIB_TREE::GetSelectedLibId: wxDataViewCtrl::GetSelection is the one selected row, and nothing when several are. */
export function treeLibId(selection: TreeRowId[]): TreeRowId | null { return selection.length === 1 ? selection[0] : null; }
/** SYMBOL_EDIT_FRAME::GetTargetLibId: the tree's row, else (no library known from it) the symbol on the canvas. */
export function targetLibId(selection: TreeRowId[], canvas: TreeRowId | null): TreeRowId | null {
  const t = treeLibId(selection);
  return t && t.lib ? t : canvas;
}
/** multiSymbolSelectedCondition: several rows, every one a valid LIB_ID (a symbol or one of its units). */
export function multiSymbolSelected(selection: TreeRowId[]): boolean { return selection.length > 1 && selection.every((r) => !!r.lib && !!r.name); }
/** SYMBOL_EDIT_FRAME::GetSelectedLibIds: the LIB_IDs of every selected row (a unit row is its symbol's). */
export function selectedLibIds(selection: TreeRowId[]): { lib: string; name: string }[] { return selection.map((r) => ({ lib: r.lib, name: r.name || "" })); }
/** SYMBOL_EDIT_FRAME::ensureUniqueName: "<name>_<n>" (n from 1) until the library has no symbol of that name. */
export function uniqueSymbolName(base: string, inUse: (n: string) => boolean): string { let n = base, i = 1; while (inUse(n)) n = `${base}_${i++}`; return n; }
/** SYMBOL_EDITOR_CONTROL::Init's library tree menu plus LIBRARY_EDITOR_CONTROL::AddContextMenuItems. */
export function symTreeMenu(c: SymTreeCtx): SymMenuRow[] {
  const rows: [number, SymMenuRow, boolean][] = [];
  const add = (order: number, id: SymMenuRow, cond = true) => rows.push([order, id, cond]);
  add(10, "newSymbol", c.libInferred); add(10, "deriveFromExistingSymbol", c.symbolSelected);
  add(10, "-"); add(10, "save", c.symbolSelected || c.libInferred); add(10, "saveLibraryAs", c.libSelected);
  add(10, "saveLibraryAsPacked", !!c.unpacked); add(10, "saveLibraryAsUnpacked", !!c.packed);
  add(10, "saveSymbolAs", c.symbolSelected); add(10, "saveSymbolCopyAs", c.symbolSelected); add(10, "revert", c.symbolSelected || c.libInferred);
  add(20, "-"); add(20, "importSymbol", c.libInferred); add(20, "exportSymbol", c.symbolSelected);
  const multi = !!c.multiSymbol;
  add(100, "-"); add(100, "cutSymbol", c.symbolSelected || multi); add(100, "copySymbol", c.symbolSelected || multi); add(100, "pasteSymbol", c.libInferred);
  add(100, "duplicateSymbol", c.symbolSelected); add(100, "deleteSymbol", c.symbolSelected || multi);
  add(120, "-"); add(120, "renameSymbol", c.symbolSelected); add(120, "symbolProperties", c.symbolSelected); add(120, "flattenSymbol", c.derived);
  // symbol_editor_control.cpp:292-294: the fields tables of the inferred library / of the target symbol's relatives
  add(300, "-"); add(300, "showLibFieldsTable", c.libInferred); add(300, "showRelatedLibFieldsTable", !!c.related);
  // LIBRARY_EDITOR_CONTROL::AddContextMenuItems (added last, so its order-1 rows lead)
  add(1, "pinLibrary", c.allUnpinned); add(1, "unpinLibrary", c.allPinned); add(1, "-");
  add(400, "-"); add(400, "hideLibraryTree");
  return tidy(rows.map((r, i) => [r, i] as const).sort((a, b) => a[0][0] - b[0][0] || a[1] - b[1]).filter(([r]) => r[2]).map(([r]) => r[1]));
}
