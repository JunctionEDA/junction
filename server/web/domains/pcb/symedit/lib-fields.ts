// symedit/lib-fields.ts — SYMBOL_EDITOR_CONTROL::ShowLibraryTable: DIALOG_LIB_FIELDS_TABLE over the target library
// (eeschema/dialogs/dialog_lib_fields_table.cpp).  The table's symbols are the library buffer's (the canvas edits the
// buffer itself, so the open symbol is the one in the list, as loadSymbols takes GetCurSymbol); Apply / OK write the
// changed symbols back into the buffer as one change, parents first (LIB_SYMBOL_LIBRARY_MANAGER::UpdateSymbol), the
// derived symbols the table created among them, then the tree is refreshed (SyncLibraries / RefreshLibraryTree).
import * as M from "./model";
import { KD, h, textInput, select, type PopItem } from "../dialogs/dom";
import { messageBox } from "../dialogs/sch-items";
import { E } from "../dialogs/editor";
import { chooseFootprint, datasheetButton, footprintButton, openDatasheet } from "../dialogs/browse-cells";
import { commonChooserFilters } from "../library/fpchoice";
import { globalFieldTemplates } from "../dialogs/field-templates";
import { openLibFieldsTable } from "../dialogs/lib-fields-table";
import { LibSymbolFieldsModel, inheritanceDepth, isDerivedSym, libFieldNames, rootSym, type LibScope, type LibSym } from "../dialogs/lib-fields-model";
import { derivedSymbolNode, libSymbolsFromNodes, writeLibSymbol } from "../dialogs/lib-fields-nodes";
import type { Lib, SymbolEditor } from "./editor";

/** DIALOG_NEW_SYMBOL as the table opens it over itself: the symbol names (derived ones in italics) with the row's
 *  symbol preselected as the parent; the validator refuses an empty name with a message and a taken one silently. */
function newDerivedSymbolDialog(names: string[], derived: Set<string>, parent: string): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    const name = textInput("", undefined, { id: "lft-ns-name" });
    name.title = "The symbol name in library and also the default\nsymbol value when loaded in the schematic.";
    const par = select(names.map((n) => [n, n] as [string, string]), M.unescapeLibId(parent), undefined, { id: "lft-ns-parent", disabled: true });
    for (const o of Array.from(par.querySelectorAll("option"))) if (derived.has(o.value)) o.style.fontStyle = "italic";
    const info = h("div", { style: "padding:4px 8px;margin-bottom:6px;background:color-mix(in srgb,var(--blue) 14%,var(--panel));border-radius:3px", id: "lft-ns-info" }, `Deriving from symbol '${M.unescapeLibId(parent)}'.`);
    KD().open({ title: "New Symbol", width: 460, child: true,
      build(body) { body.append(info, h("div", { class: "kv" }, h("label", null, "Symbol name:"), name, h("label", null, "Derive from existing symbol:"), par)); setTimeout(() => name.focus(), 0); },
      ok() {
        const v = name.value;
        if (!v) { void messageBox("Symbol must have a name.", "Message"); return false; }
        if (names.some((n) => n.toLowerCase() === M.unescapeLibId(v).toLowerCase())) return false;
        done = true; resolve(M.escapeLibId(v)); return true;
      },
      cancel() { if (!done) resolve(null); return true; } });
  });
}

async function librarySymbols(se: SymbolEditor, lib: Lib): Promise<Map<string, M.Node> | null> {
  if (lib.doc) return new Map(lib.doc.lib.symbols);
  // an official library: every symbol of its index, with the parents the server sends along
  if (!lib.rows) await se.loadOfficial(lib);
  const names = (lib.rows || []).map((r) => r.name);
  const out = new Map<string, M.Node>();
  let i = 0;
  const worker = async () => { while (i < names.length) { const n = names[i++]; const s = await se.fetchOfficial(lib, n, true); if (s) out.set(n, s); } };
  await Promise.all(Array.from({ length: Math.min(8, names.length) }, worker));
  // GetSymbolNames' order: the library's own
  return new Map(names.filter((n) => out.has(n)).map((n) => [n, out.get(n)!]));
}

/** SYMBOL_EDITOR_CONTROL::ShowLibraryTable( SCOPE_LIBRARY | SCOPE_RELATED_SYMBOLS ) for GetTargetLibId. */
export async function showLibFieldsTable(se: SymbolEditor, lib: Lib, targetName: string | null, scope: LibScope): Promise<void> {
  const nodes = await librarySymbols(se, lib);
  if (!nodes) return;
  // loadSymbols
  if (!nodes.size) { await messageBox(`No symbols found in library '${lib.nick}'.`, "Message"); return; }
  const symbols = libSymbolsFromNodes(lib.nick, nodes);
  if (!symbols.length) { await messageBox("No symbols could be loaded from the library.", "Message"); return; }
  const readOnly = !(lib.kind === "project" && lib.doc && lib.doc.canEdit) || !!E.viewOnly;
  const model = new LibSymbolFieldsModel(symbols, (t) => (t === "LIBRARY" ? lib.nick : null));
  model.scope = scope;
  const target = targetName ? symbols.find((s) => s.name === targetName) : null;
  if (target) model.relatedRoot = rootSym(target).name;
  const parentNode = (s: LibSym): M.Node | null => { const n = nodes.get(s.name); return n || null; };
  const libMap = { head: [], version: 0, symbols: nodes } as unknown as M.SymLib;
  const rowNodes = (row: number): M.Node[] => model.rowItems(row).map((s) => parentNode(s)).filter((n): n is M.Node => !!n).map((n) => M.flatten(libMap, n));
  /** getDatasheetContext: the row's symbols' embedded files, then their parents' */
  const filesOf = (row: number): M.Node[] => { const out: M.Node[] = []; for (const s of model.rowItems(row)) { let c: LibSym | null = s; const seen = new Set<LibSym>(); while (c && !seen.has(c)) { seen.add(c); const n = parentNode(c); if (n) out.push(n); c = c.parent; } } return out.reverse(); };

  openLibFieldsTable<LibSym>({
    kind: "symbol", readOnly, applyLabel: "Apply", model,
    title: `Symbol Fields Table ('${lib.nick}' Library)` + (readOnly ? " [Read Only]" : ""),
    scopes: ["Whole Library", "Related Symbols Only"], scope: scope === "related" ? 1 : 0, onScope: (i) => { model.scope = i === 1 ? "related" : "library"; },
    nameScopeLabel: "Symbol Names",
    menu: { dnp: "Include 'DNP' Symbols", dnpTip: "Show symbols marked 'DNP' in the table.  This setting also controls whether or not 'DNP' symbols are included on export.",
      bom: "Include 'Exclude from BOM' Symbols", bomTip: "Show symbols marked 'Exclude from BOM' in the table.  Symbols marked 'Exclude from BOM' are never included on export." },
    prefsKey: "kicad.libFieldsTable.symbol",
    // DIALOG_LIB_FIELDS_TABLE::LoadFieldNames: the user fields of every symbol (non-mandatory, non-private)
    fieldNames: () => libFieldNames("symbol", symbols.flatMap((s) => s.fields.filter((f) => !f.mandatory && !f.private).map((f) => f.name)), globalFieldTemplates().map((t) => t.name)),
    cellButton(row, col) {
      const n = model.cols[col].fieldName;
      // GRID_CELL_FPID_EDITOR with BuildFootprintChooserSymbolNetlist( the row's symbols ), GRID_CELL_URL_EDITOR with getDatasheetContext
      if (n === "Footprint") return footprintButton(() => commonChooserFilters(rowNodes(row)));
      if (n === "Datasheet") return datasheetButton(() => ({ files: filesOf(row) }));
      return null;
    },
    // LIB_FIELDS_EDITOR_GRID_TRICKS::showFieldsTablePopupMenu / doFieldsTablePopupSelection
    cellMenu(row, col, refresh) {
      const editable = !readOnly, n = model.cols[col].fieldName;
      const items: PopItem[] = [
        { label: "Use Parent Value", title: "Remove the local override and inherit the parent's value", disabled: !(editable && model.canUseParentValue(row, col)), run: () => { model.useParentValue(row, col); refresh(); } },
        { label: "Create Derived Symbol", title: "Create a new symbol derived from the selected one", disabled: !(editable && model.isRowSingleSymbol(row)), run: () => {
          const parent = model.rows[row].items[0];
          const all = model.symbolNames("all", M.unescapeLibId), derived = new Set(model.symbolNames("derived", M.unescapeLibId));
          void newDerivedSymbolDialog(all, derived, parent.name).then((name) => { if (!name) return; model.createDerivedSymbol(row, name); refresh(); });
        } },
      ];
      if (n === "Footprint") items.push({ label: "Select Footprint...", title: "Browse for footprint", disabled: !editable, run: () => { void chooseFootprint(model.getValue(row, col), commonChooserFilters(rowNodes(row))).then((fp) => { if (fp) { model.setValue(row, col, fp); refresh(); } }); } }, { sep: true });
      else if (n === "Datasheet") items.push({ label: "Show Datasheet", title: "Show datasheet in browser", disabled: false, run: () => openDatasheet(model.getValue(row, col), { files: filesOf(row) }) }, { sep: true });
      return items;
    },
    // DIALOG_LIB_FIELDS_TABLE::TransferDataFromWindow
    async transfer() {
      const bad = model.validateReferences(M.unescapeLibId);
      if (bad) { await messageBox(`Invalid reference for symbol '${bad.symbol}'.\n${bad.message}`); return false; }
      const createdBefore = new Set(model.created);
      const changed: LibSym[] = model.applyData(() => {});
      // the post-apply handler: UpdateSymbol for each created derived symbol, then SyncLibraries
      const write = [...new Set([...changed, ...createdBefore])].sort((a, b) => inheritanceDepth(a) - inheritanceDepth(b));
      if (!write.length) return true;
      const ops: ([string, string] | [string, string, string])[] = [];
      for (const s of write) {
        const old = nodes.get(s.name);
        let next: M.Node;
        if (old) next = writeLibSymbol(old, s);
        else { const p = s.parent ? nodes.get(s.parent.name) : null; if (!p) continue; next = derivedSymbolNode(p, s); }
        ops.push(old ? [s.name, M.text(next), M.text(old)] : [s.name, M.text(next)]);
        nodes.set(s.name, next);
      }
      model.created = [];
      try { if (lib.doc) await lib.doc.commit(ops); } catch (e) { await messageBox("Failed to update library: " + (e as Error).message); return false; }
      se.libFieldsApplied(lib);
      model.rebuildRows();
      return true;
    },
  });
}
/** relatedSymbolSelectedCondition for the tree menu: the target symbol is derived, or the library has symbols derived
 *  from it (LIB_SYMBOL_LIBRARY_MANAGER::HasDerivedSymbols). */
export function relatedSelected(parentOf: (name: string) => string, names: string[], name: string | null): boolean {
  if (!name) return false;
  if (parentOf(name)) return true;
  return names.some((n) => parentOf(n) === name);
}
export { isDerivedSym };
