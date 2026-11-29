// symedit/index.ts — publishes the Symbol Editor (window.KiCadSymbolEditor, which the Symbol Properties dialog's
// "Edit Symbol..." / "Edit Library Symbol..." buttons look for) and its schematic actions: Tools > Symbol Editor
// (showSymbolEditor), Edit Symbol (editWithLibEdit, Ctrl+E) and Edit Library Symbol (editLibSymbolWithLibEdit,
// Ctrl+Shift+E).  It is part of editor.js, which is one IIFE bundle: the frame is built on first use.
import { editor } from "./editor";
import { editSchematicSymbol } from "./schematic";
import { E, appState, store, toast } from "../dialogs/editor";
import { editTable } from "../editor/tablecells";

type Handler = (anchor?: unknown) => void;
/**
 * SCH_SELECTION_TOOL::RequestSelection( { SCH_SYMBOL_T } ) then selection.Front(): the first selected symbol (the
 * hover selection of Ctrl+E / Ctrl+Shift+E is made, and let go after, by editor/index.ts hoverSelect).
 */
const selectedSymbol = (): string | null => {
  const doc = E.kdoc; if (!doc) return null;
  const ids = E.selection && E.selection.size ? [...E.selection] : E.selected ? [E.selected.id] : [];
  const sym = ids.map((id) => doc.items.get(id)).find((it) => it && it.kind === "symbol");
  return sym ? sym.id : null;
};
/** SCH_SYMBOL::IsMissingLibSymbol: the sheet's (lib_symbols) holds no copy for it. */
const missingLibSymbol = (id: string): boolean => {
  const doc = E.kdoc; const it = doc && doc.items.get(id); if (!doc || !it) return true;
  const K = window.KiCadCanvas; const ln = K.kid(it.node, "lib_name"), lid = K.kid(it.node, "lib_id");
  return !doc.lib.get(ln ? K.str(ln[1]) : lid ? K.str(lid[1]) : "") && !doc.lib.get(lid ? K.str(lid[1]) : "");
};
/**
 * SCH_EDITOR_CONTROL::EditWithSymbolEditor.  With no symbol the table tool gets the key (it shares Ctrl+E); a symbol
 * with a broken library link is refused on the info bar.
 */
function editWith(lib: boolean): void {
  const id = selectedSymbol();
  if (!id) { editTable(); return; }
  if (missingLibSymbol(id)) { toast("Symbols with broken library symbol links cannot be edited.", 6000, undefined, "error"); return; }
  if (!lib) { void editSchematicSymbol(editor, id); return; }
  const it = E.kdoc!.items.get(id)!, K = window.KiCadCanvas;
  const lid = K.kid(it.node, "lib_id"), u = K.kid(it.node, "unit"), bs = K.kid(it.node, "body_style") || K.kid(it.node, "convert");
  void editor.editLibrarySymbol(lid ? K.str(lid[1]) : "", u ? K.num(u[1], 1) : 1, bs ? K.num(bs[1], 1) : 1, true);
}
export const KiCadSymbolEditor = {
  open(): void { editor.open(); },
  isOpen(): boolean { return editor.isOpen; },
  close(): Promise<void> { return editor.close(); },
  editSchematicSymbol(id: string): Promise<boolean> { return editSchematicSymbol(editor, id); },
  editLibrarySymbol(libId: string): Promise<void> { return editor.editLibrarySymbol(libId); },
  /** for tests and tooling */
  editor,
};
declare global { interface Window { KiCadSymbolEditor: typeof KiCadSymbolEditor } }

export function installSymbolEditor(handlers: Record<string, Handler>): void {
  window.KiCadSymbolEditor = KiCadSymbolEditor;
  handlers.showSymbolEditor = () => editor.open();
  handlers.editWithLibEdit = () => editWith(false);
  handlers.editLibSymbolWithLibEdit = () => editWith(true);
  // ?symedit=<library>:<symbol> reopens the editor on that symbol once the project is in
  let want: string | null = null;
  try { want = new URL(location.href).searchParams.get("symedit"); } catch (e) { want = null; }
  if (want) {
    const target = want; let done = false;
    const tryOpen = () => { if (done || !appState.project || !E.kdoc) return; done = true; unsub(); if (target.includes(":")) void editor.editLibrarySymbol(target); else editor.open(); };
    const unsub = store.subscribe(tryOpen); setTimeout(tryOpen, 0);
  }
}
