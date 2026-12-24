// editor/fp-lib-fields.ts — DIALOG_LIB_FOOTPRINT_FIELDS_TABLE (pcbnew/dialogs/dialog_lib_footprint_fields_table.cpp):
// the Footprint Editor's "Footprint Fields Table ('%s' Library)" over the footprints of one library.  Each changed
// footprint is saved into its library at once (SaveFootprintInLibrary; the button is "Save"), a failed save stops the
// rest, and the library tree follows (SyncLibraryTree).
import { openLibFieldsTable } from "../dialogs/lib-fields-table";
import { LibFootprintFieldsModel, libFieldNames, type LibFp } from "../dialogs/lib-fields-model";
import { libFootprintFromNode, writeLibFootprint } from "../dialogs/lib-fields-nodes";
import { datasheetButton, openDatasheet } from "../dialogs/browse-cells";
import { globalFieldTemplates } from "../dialogs/field-templates";
import { messageBox } from "../dialogs/sch-items";
import type { PopItem } from "../dialogs/dom";

export interface FpLibSource {
  lib: string; readOnly: boolean;
  /** GetFootprintNames( libName ) with LoadFootprint's text for each (a name that failed to load is null) */
  load(): Promise<{ name: string; key: string; text: string | null }[] | { error: string }>;
  parse(text: string): SNode | null;
  /** the footprint node as its .kicad_mod text (Prettify) */
  format(node: SNode): string;
  newUuid(): string;
  /** SaveFootprintInLibrary + RefreshLibraryFootprintTab */
  save(key: string, text: string): Promise<boolean>;
  /** SyncLibraryTree( true ) */
  syncTree(): void;
}

/** FOOTPRINT_EDITOR_CONTROL::ShowLibraryFieldsTable's dialog for the target library. */
export async function showLibFootprintFieldsTable(src: FpLibSource): Promise<void> {
  // loadFootprints
  const got = await src.load();
  if (!Array.isArray(got)) { await messageBox(`Error loading footprints from library '${src.lib}': ${got.error}`, "Message"); return; }
  if (!got.length) { await messageBox(`No footprints found in library '${src.lib}'.`, "Message"); return; }
  const nodes = new Map<string, SNode>(), fps: LibFp[] = [];
  for (const f of got) {
    const n = f.text ? src.parse(f.text) : null; if (!n) continue;   // "Error loading footprint '%s'" goes to the log only
    nodes.set(f.key, n); const item = libFootprintFromNode(src.lib, f.key, n); item.name = f.name; fps.push(item);
  }
  if (!fps.length) { await messageBox("No footprints could be loaded from the library.", "Message"); return; }
  const model = new LibFootprintFieldsModel(fps, (t) => (t === "FOOTPRINT_LIBRARY" ? src.lib : null));
  const filesOf = (row: number): SNode[] => model.rowItems(row).map((f) => nodes.get(f.key)).filter((n): n is SNode => !!n);
  openLibFieldsTable<LibFp>({
    kind: "footprint", readOnly: src.readOnly, applyLabel: "Save", model,
    title: `Footprint Fields Table ('${src.lib}' Library)` + (src.readOnly ? " [Read Only]" : ""),
    scopes: ["Whole Library"], scope: 0, nameScopeLabel: "Footprint Names",
    menu: { dnp: "Include 'DNP' Footprints", dnpTip: "Show footprints marked 'DNP' in the table.  This setting also controls whether or not 'DNP' footprints are included on export.",
      bom: "Include 'Exclude from BOM' Footprints", bomTip: "Show footprints marked 'Exclude from BOM' in the table.  Footprints marked 'Exclude from BOM' are never included on export." },
    prefsKey: "kicad.libFieldsTable.footprint",
    fieldNames: () => libFieldNames("footprint", fps.flatMap((f) => f.fields.filter((x) => !x.mandatory && !x.private).map((x) => x.name)), globalFieldTemplates().map((t) => t.name)),
    cellButton(row, col) { return model.cols[col].fieldName === "Datasheet" ? datasheetButton(() => ({ files: filesOf(row) })) : null; },
    // LIB_FOOTPRINT_FIELDS_EDITOR_GRID_TRICKS::showFieldsTablePopupMenu: Show Datasheet on the Datasheet column
    cellMenu(row, col): PopItem[] {
      if (model.cols[col].fieldName !== "Datasheet") return [];
      return [{ label: "Show Datasheet", title: "Show datasheet in browser", run: () => openDatasheet(model.getValue(row, col), { files: filesOf(row) }) }, { sep: true }];
    },
    // TransferDataFromWindow
    async transfer() {
      let libraryChanged = false;
      const all = await model.applyData(async (d) => {
        const n = nodes.get(d.key); if (!n) return false;
        const next = writeLibFootprint(n, d, src.newUuid);
        const saved = await src.save(d.key, src.format(next));
        libraryChanged = libraryChanged || saved;
        if (saved) nodes.set(d.key, next);
        return saved;
      });
      model.rebuildRows();
      if (libraryChanged) src.syncTree();
      return all;
    },
  });
}
