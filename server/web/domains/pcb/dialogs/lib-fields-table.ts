// dialogs/lib-fields-table.ts — the library fields tables over common/dialogs/dialog_fields_table_base.fbp:
//   DIALOG_LIB_FIELDS_TABLE (eeschema/dialogs/dialog_lib_fields_table.cpp), the Symbol Editor's
//     "Symbol Fields Table ('%s' Library)" (Bulk Edit Symbol Fields... / Bulk Edit Related Symbol Fields...);
//   DIALOG_LIB_FOOTPRINT_FIELDS_TABLE (pcbnew/dialogs/dialog_lib_footprint_fields_table.cpp), the Footprint Editor's
//     "Footprint Fields Table ('%s' Library)" (Bulk Edit Footprint Fields...).
// The shared DIALOG_FIELDS_TABLE parts: on the left (collapsible) the view-controls grid (Field / BOM Name / Include /
// Group By) with add / rename / remove field and "View presets:" (the variants panel is unsplit: library tables have
// no design variants); on the right the Edit page (filter and its scope, the item scope, "Group symbols", Refresh
// Grouping, the menu button) and the Export page.  The grid is FIELDS_TABLE_DATA_MODEL's: every column, the hidden
// ones left out, the header's right-click lists them all to show or hide (GRID_TRICKS::onGridLabelRightClick), a
// click sorts, a drag moves a column, the expander opens a group or a parent's family.  The presets live with the
// editor's own settings (libeditconfig()->m_LibFieldEditorBom, the footprint editor's m_LibFieldEditorBom): this
// browser's storage.
import { bitmapButton, treeExpander } from "../../../shared/components/kicon-dom";
import { KD, checkbox, download, h, popupMenu, promptText, select, textInput, unsavedChangesBox, type GridApi, type GridCellButton, type GridColumn, type PopItem } from "./dom";
import { messageBox } from "./sch-items";
import { listDialog, messageBox as buttonBox } from "../editor/pcbdialogs/ui";
import { fieldNamesAreDuplicates } from "./sch-items-logic";
import { BOM_FMT_PRESETS, type BomFilterScope, type BomFmt, type BomPreset } from "./logic";
import { FieldsTableModel, INDETERMINATE, MANDATORY, generatedFieldDisplayName, libBuiltInPresets, presetMatches } from "./lib-fields-model";

const DIALOG_WIDTH = 1120;
const UNSAVED = "(unsaved)", SAVE = "Save preset...", DELETE = "Delete preset...";
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const isOK = (message: string): Promise<boolean> => new Promise((resolve) => { buttonBox("Confirmation", message, [{ label: "No", fn: () => resolve(false) }, { label: "Yes", fn: () => resolve(true) }], 0); });
const okOrCancel = (warning: string, message: string): Promise<boolean> => new Promise((resolve) => { buttonBox(warning, message, [{ label: "Cancel", fn: () => resolve(false) }, { label: "OK", fn: () => resolve(true) }], 0); });

/** What the two library dialogs give the shared table. */
export interface LibTableHost<T> {
  kind: "symbol" | "footprint";
  /** the title with " [Read Only]" for a library that cannot be written */
  title: string; readOnly: boolean;
  /** m_buttonApply's label: "Apply" in the Symbol Editor, "Save" in the Footprint Editor (each save writes the library) */
  applyLabel: string;
  model: FieldsTableModel<T>;
  /** m_scope's choices and the current one; onScope is SetScope */
  scopes: string[]; scope: number; onScope?(i: number): void;
  /** m_filterScope's REFERENCE label ("Symbol Names" / "Footprint Names") */
  nameScopeLabel: string;
  /** OnMenu's two check items */
  menu: { dnp: string; dnpTip: string; bom: string; bomTip: string };
  /** LoadFieldNames: the view-control rows, in order */
  fieldNames(): { name: string; label: string; show: boolean; group_by: boolean }[];
  /** showFieldsTablePopupMenu's own entries for the cell (after Revert Row / Clear Cell); refresh() repaints the table */
  cellMenu(row: number, col: number, refresh: (rebuild?: boolean) => void): PopItem[];
  /** the column's cell editor button (GRID_CELL_FPID_EDITOR, GRID_CELL_URL_EDITOR) */
  cellButton?(row: number, col: number): GridCellButton | null;
  /** TransferDataFromWindow: validate and apply; false keeps the dialog open */
  transfer(): Promise<boolean>;
  /** the prefs key of the editor's m_LibFieldEditorBom */
  prefsKey: string;
}
interface Prefs { current?: BomPreset & { presetName?: string }; presets?: BomPreset[]; fmt?: BomFmt & { fmtName?: string }; fmts?: BomFmt[]; outFile?: string; sidebar?: boolean }
function loadPrefs(key: string): Prefs { try { const s = localStorage.getItem(key); return s ? JSON.parse(s) as Prefs : {}; } catch { return {}; } }
function savePrefs(key: string, p: Prefs): void { try { localStorage.setItem(key, JSON.stringify(p)); } catch { /* storage refused: the settings last this session */ } }
type GRow = Record<string, unknown> & { _r: number };

/** DIALOG_FIELDS_TABLE with a library's data model. */
export function openLibFieldsTable<T>(host: LibTableHost<T>): void {
  const m = host.model, ro = host.readOnly, kind = host.kind;
  const prefs = loadPrefs(host.prefsKey);
  const builtIn = libBuiltInPresets(kind);
  let userPresets: BomPreset[] = (prefs.presets || []).filter((p) => p && p.name && Array.isArray(p.fields_ordered));
  let userFmts: BomFmt[] = (prefs.fmts || []).filter((p) => p && p.name);
  let presetName = builtIn[0].name;
  let fmt: BomFmt = clone(BOM_FMT_PRESETS[0]), fmtName = BOM_FMT_PRESETS[0].name;
  if (prefs.fmt) { fmt = clone(prefs.fmt); fmtName = prefs.fmt.fmtName || UNSAVED; }
  let outFile = prefs.outFile ?? "${PROJECTNAME}.csv";
  let sidebar = prefs.sidebar !== false;

  // TransferDataToWindow: LoadFieldNames, then the remembered view (or the first built-in preset), then RebuildRows
  m.rebuildsEnabled = false;
  const mandatoryRows: string[] = [];
  for (const f of host.fieldNames()) { m.addColumn(f.name, f.label, false); const c = m.getFieldNameCol(f.name); m.cols[c].show = f.show; m.setGroupColumn(c, f.group_by); if (MANDATORY.includes(f.name)) mandatoryRows.push(f.name); }
  m.rebuildsEnabled = true;
  const cur = prefs.current && Array.isArray(prefs.current.fields_ordered) ? prefs.current : null;
  const named = cur && cur.presetName ? builtIn.find((p) => p.name === cur.presetName) || userPresets.find((p) => p.name === cur.presetName) : null;
  m.applyBomPreset(clone(named || cur || builtIn[0]));
  if (named) presetName = named.name; else if (cur) presetName = UNSAVED;

  let dataGrid: GridApi<GRow> | null = null, fieldGrid: GridApi<{ name: string; label: string; show: boolean; group_by: boolean }> | null = null;
  let gridHost: HTMLElement = h("div"), previewEl: HTMLTextAreaElement | null = null, presetSel: HTMLSelectElement | null = null, fmtSel: HTMLSelectElement | null = null;
  let onExportTab = false;
  const fmtInputs: Record<string, HTMLInputElement> = {};
  let filterIn: HTMLInputElement | null = null, filterScopeSel: HTMLSelectElement | null = null, groupCb: HTMLLabelElement | null = null;

  const allPresets = (): BomPreset[] => [...builtIn, ...userPresets];
  /** syncBomPresetSelection: the preset whose shown / grouped fields and settings are the table's, else "(unsaved)" */
  const syncPresetSelection = () => { const now = m.bomSettings(); const hit = allPresets().find((p) => presetMatches(p, now)); presetName = hit ? hit.name : UNSAVED; fillPresetSel(); };
  const fillPresetSel = () => {
    if (!presetSel) return;
    const names = allPresets().map((p) => p.name);
    presetSel.replaceChildren(...names.map((n) => h("option", { value: n }, n)), ...(presetName === UNSAVED ? [h("option", { value: UNSAVED }, UNSAVED)] : []), h("option", { value: "-", disabled: true }, "---"), h("option", { value: SAVE }, SAVE), h("option", { value: DELETE }, DELETE));
    presetSel.value = presetName;
  };
  const fillFmtSel = () => {
    if (!fmtSel) return;
    const names = [...BOM_FMT_PRESETS, ...userFmts].map((p) => p.name);
    fmtSel.replaceChildren(...names.map((n) => h("option", { value: n }, n)), ...(fmtName === UNSAVED ? [h("option", { value: UNSAVED }, UNSAVED)] : []), h("option", { value: "-", disabled: true }, "---"), h("option", { value: SAVE }, SAVE), h("option", { value: DELETE }, DELETE));
    fmtSel.value = fmtName;
  };
  const syncFmtInputs = () => { for (const [k, el] of Object.entries(fmtInputs)) { const v = (fmt as unknown as Record<string, unknown>)[k]; if (el.type === "checkbox") el.checked = !!v; else el.value = String(v ?? "").replace(/\t/g, "\\t"); } };
  const remember = () => savePrefs(host.prefsKey, { current: Object.assign(m.bomSettings(), { presetName: presetName === UNSAVED ? "" : presetName }), presets: userPresets, fmt: Object.assign(clone(fmt), { fmtName: fmtName === UNSAVED ? "" : fmtName }), fmts: userFmts, outFile, sidebar });
  const refreshPreview = () => { if (previewEl) previewEl.value = m.exportText(fmt); };
  const syncEditBar = () => { if (filterIn) filterIn.value = m.filter; if (filterScopeSel) filterScopeSel.value = m.filterScope; if (groupCb) (groupCb.firstChild as HTMLInputElement).checked = m.groupingEnabled; };
  const viewRows = () => m.cols.map((c) => ({ name: c.fieldName, label: c.label, show: c.show, group_by: c.group }));
  const refreshFields = () => { if (!fieldGrid) return; fieldGrid.rows.splice(0, fieldGrid.rows.length, ...viewRows()); fieldGrid.refresh(); };

  // ---------------------------------------------------------------- the data grid
  const shownCols = (): number[] => m.cols.map((_c, i) => i).filter((i) => m.cols[i].show);
  const colKey = (i: number): string => "c" + i;
  const colOf = (key: string): number => Number(key.slice(1));
  const refreshGrid = (rebuild = false): void => {
    if (rebuild) m.rebuildRows();
    const shown = shownCols();
    const expander: GridColumn<GRow> = { key: "_x", label: "", type: "ro", width: 22, render(td, r) {
      const st = m.rows[r._r].state;
      if (st === "EXPANDED_CHILD" || st === "NON_EXPANDABLE") return;
      const open = st === "GROUP_EXPANDED" || st === "PARENT_EXPANDED";
      const x = treeExpander(open); x.style.cursor = "pointer";
      x.addEventListener("click", (ev) => { ev.stopPropagation(); m.expandCollapseRow(r._r); refreshGrid(); });
      td.append(x);
    } };
    const cols: GridColumn<GRow>[] = [...(m.groupingEnabled ? [expander] : []), ...shown.map((i): GridColumn<GRow> => ({
      key: colKey(i), label: m.cols[i].label, type: m.colIsAttribute(i) ? "bool" : "text", width: colWidth(i), keepWidth: true,
      sort: m.sortColumn === i ? (m.sortAscending ? "asc" : "desc") : undefined,
      ro: (r) => ro || m.isCellReadOnly(r._r, i),
      button: host.cellButton ? (r) => host.cellButton!(r._r, i) : undefined,
    }))];
    const data: GRow[] = m.rows.map((_row, r) => {
      const o: GRow = { _r: r };
      for (const i of shown) { const v = m.getValue(r, i); o[colKey(i)] = m.colIsAttribute(i) ? v === "1" : v; }
      return o;
    });
    gridHost.replaceChildren();
    dataGrid = KD().grid<GRow>(gridHost, cols, data, { readOnly: ro, height: "52vh",
      onHeader(c) {
        if (c.key === "_x") return;
        // OnColSort: the Item Number column is generated by the sort; the same column flips the order
        const i = colOf(c.key); if (m.colIsItemNumber(i)) return;
        const asc = m.sortColumn === i ? !m.sortAscending : true;
        m.setSorting(i, asc); m.rebuildRows(); syncPresetSelection(); refreshGrid();
      },
      // OnColMove: MoveColumn in the data model, the view controls follow
      onColMove(from, to) {
        const f = cols[from], t = cols[to]; if (!f || !t || f.key === "_x" || t.key === "_x") return;
        m.moveColumn(colOf(f.key), colOf(t.key)); syncPresetSelection(); refreshFields(); refreshGrid();
      },
      cellMenu(r, c) {
        if (c.key === "_x") return [];
        const row = r._r, col = colOf(c.key), editable = !ro;
        // FIELDS_TABLE_GRID_TRICKS::showPopupMenu: Revert Row, Clear Cell, then the dialog's own entries
        const items: PopItem[] = [
          { label: "Revert Row", title: "Revert the fields in this row", disabled: !editable || !m.isRowEdited(row), run: () => { m.revertRow(row); refreshGrid(); } },
          { label: "Clear Cell", title: "Clear the cell value", disabled: !editable || !m.canClearCell(row, col), run: () => { m.clearCell(row, col); refreshGrid(); } },
          { sep: true },
          ...host.cellMenu(row, col, (rebuild) => { refreshGrid(rebuild); syncPresetSelection(); })];
        return items;
      },
      onChange(r, key, value) {
        if (!key || key === "_x") return;
        const i = colOf(key);
        m.setValue(r._r, i, m.colIsAttribute(i) ? (value ? "1" : "0") : String(value ?? ""));
        refreshGrid();
      } });
    decorate(shown);
    // GRID_TRICKS::onGridLabelRightClick: every column as a check item, in the data model's order
    const thead = gridHost.querySelector("thead");
    if (thead) thead.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      popupMenu((ev as MouseEvent).clientX, (ev as MouseEvent).clientY, m.cols.map((c, i) => ({ label: c.label, check: true, checked: c.show, run: () => showHideColumn(i, !c.show) })));
    });
  };
  /** SetupAllColumnProperties: a column without a stored width is as wide as its widest text (GetColDataWidth, the
   *  label and every row's resolved value) plus COLUMN_MARGIN, clamped to [100, a third of the dialog]; the grid
   *  scrolls sideways rather than squeezing the columns (common/dialogs/dialog_fields_table.cpp). */
  let measure: CanvasRenderingContext2D | null = null;
  const textWidth = (t: string): number => {
    if (!measure) { measure = document.createElement("canvas").getContext("2d"); if (measure) { const cs = getComputedStyle(gridHost); measure.font = `${cs.fontSize || "12px"} ${cs.fontFamily || "sans-serif"}`; } }
    return measure ? Math.ceil(measure.measureText(t).width) : t.length * 7;
  };
  const colWidth = (i: number): number => {
    let w = textWidth(m.cols[i].label) + 14;   // the header's padding and sort arrow
    // the cell's padding, and the browse button a Footprint / Datasheet cell keeps at its right edge
    const pad = 12 + (host.cellButton && m.rows.length && host.cellButton(0, i) ? 24 : 0);
    if (!m.colIsAttribute(i)) for (let r = 0; r < m.rows.length; r++) w = Math.max(w, textWidth(m.getResolvedValue(r, i)) + pad);
    return Math.max(100, Math.min(w + 15, Math.round(DIALOG_WIDTH / 3)));
  };
  /** GetAttr: bold modified cells, KiCad's backgrounds, the resolved text of inherited values and variables, mixed bools */
  const decorate = (shown: number[]) => {
    const body = gridHost.querySelector("tbody"); if (!body) return;
    const off = m.groupingEnabled ? 1 : 0;
    Array.from(body.children).forEach((tr, r) => {
      shown.forEach((i, k) => {
        const td = (tr as HTMLElement).children[k + off] as HTMLElement | undefined; if (!td) return;
        const lk = m.look(r, i);
        if (lk.bold) td.style.fontWeight = "600";
        if (lk.bg && lk.bg !== "window") td.style.background = lk.bg === "windowframe" ? "var(--panel)" : lk.bg;
        if (lk.striped) td.style.backgroundImage = "repeating-linear-gradient(135deg, transparent 0 4px, rgba(220,180,180,.55) 4px 6px)";
        const input = td.querySelector<HTMLInputElement>("input[type=text]");
        const cb = td.querySelector<HTMLInputElement>("input[type=checkbox]");
        if (cb && m.getValue(r, i) === INDETERMINATE) cb.indeterminate = true;
        if (lk.resolved) {
          // GRID_CELL_TEXT_RENDERER over GetResolvedValue: the cell shows the resolved text, its editor the raw one
          const raw = m.getValue(r, i), shownText = m.getResolvedValue(r, i);
          if (input) {
            input.value = shownText; input.dataset.raw = raw;
            input.addEventListener("focus", () => { input.value = raw; });
            input.addEventListener("blur", () => { if (input.value === raw) input.value = shownText; });
          } else if (td.classList.contains("ro")) td.textContent = shownText;
          if (lk.tint) td.style.color = "var(--ink-2)";
        }
      });
    });
  };
  const showHideColumn = (i: number, show: boolean) => {
    m.cols[i].show = show;
    if (m.filterScope === "visible" && m.filter) m.rebuildRows();
    syncPresetSelection(); refreshFields(); refreshGrid(); refreshPreview();
  };

  // ---------------------------------------------------------------- Apply / OK / Cancel
  let busy = false;
  const transfer = async (): Promise<boolean> => {
    if (ro) return true;
    if (busy) return false; busy = true;
    try { return await host.transfer(); } finally { busy = false; refreshGrid(); }
  };
  // DIALOG_FIELDS_TABLE::OnExport
  const doExport = async (): Promise<void> => {
    if (m.edited && !(await okOrCancel("Unsaved data", "Changes have not yet been saved. Export unsaved data?"))) return;
    const path = outFile.replace(/\$\{PROJECTNAME\}/g, "project");
    if (!path.trim()) { void messageBox("No output file specified in Export tab."); return; }
    const name = path.split(/[\\/]/).pop() || path;
    try { download(name, m.exportText(fmt)); } catch { void messageBox(`Could not write BOM output '${name}'.`); return; }
    void messageBox(`Wrote BOM output to '${name}'`, "Information");
  };

  const api = KD().open({ title: host.title, width: DIALOG_WIDTH, cls: "kd-wide", readOnly: ro,
    extra: [{ label: "Export", fn: () => { void doExport(); }, id: "kd-lft-export" }, ...(ro ? [] : [{ label: host.applyLabel, id: "kd-lft-apply", fn: () => { void transfer().then((ok) => { if (ok) remember(); }); } }])],
    build(body) {
      // ---- left: the view controls and the view presets
      // m_viewControlsGrid over VIEW_CONTROLS_GRID_DATA_MODEL( true ) (DIALOG_FIELDS_TABLE's constructor): the columns are
      // "Field" (the untranslated name as is, ${SYMBOL_NAME} included), "BOM Name", "Include" and "Group By";
      // OnSizeViewControlsGrid sizes the two check columns to their labels and splits the rest between the other two,
      // which clip their text
      const left = h("div", { class: "kd-nowrap", id: "kd-lft-fields", style: "width:330px;flex:none;display:flex;flex-direction:column" });
      fieldGrid = KD().grid(left, [
        { key: "name", label: "Field", type: "ro", width: 108, title: (r) => r.name },
        { key: "label", label: "BOM Name", type: "text", width: 108 }, { key: "show", label: "Include", type: "bool", width: 52 }, { key: "group_by", label: "Group By", type: "bool", width: 62 }],
        viewRows(), { height: "44vh", readOnly: ro, onChange(row, key) {
          if (!row || !key) return;
          const c = m.getFieldNameCol(row.name); if (c < 0) return;
          // OnViewControlsCellChanged
          if (key === "label") { m.setColLabel(c, row.label); syncPresetSelection(); refreshGrid(); refreshPreview(); return; }
          if (key === "show") { showHideColumn(c, !!row.show); return; }
          if (key === "group_by") {
            if (row.group_by && m.colIsQuantity(c)) { row.group_by = false; fieldGrid!.refresh(); void messageBox("The Quantity column cannot be grouped by."); return; }
            if (row.group_by && m.colIsItemNumber(c)) { row.group_by = false; fieldGrid!.refresh(); void messageBox("The Item Number column cannot be grouped by."); return; }
            m.setGroupColumn(c, !!row.group_by); m.rebuildRows(); syncPresetSelection(); refreshGrid(); refreshPreview();
          }
        } });
      const ft = fieldGrid.el.querySelector("table"); if (ft) ft.style.tableLayout = "fixed";
      const bar = h("div", { class: "kd-grid-btns" }); left.append(bar);
      const fbtn = (icon: string, title: string, id: string, fn: () => void) => { const b = bitmapButton(icon, title, fn, { id, disabled: ro }); bar.append(b); return b; };
      const selField = (): { row: number; name: string; display: string } | null => { const at = fieldGrid!.selected(); const r = fieldGrid!.rows[at]; return r ? { row: at, name: r.name, display: r.name } : null; };   // GetValue( row, DISPLAY_NAME_COLUMN )
      // DIALOG_FIELDS_TABLE::OnAddField
      fbtn("small_plus", "Add a new field", "kd-lft-addfield", () => { void promptText("Add Field", "New field name:").then((n) => {
        if (n === null) return;
        if (!n) { void messageBox("Field must have a name."); return; }
        if (m.cols.some((c) => fieldNamesAreDuplicates(n, c.fieldName))) { void messageBox(`Field name '${n}' already in use.`); return; }
        m.addColumn(n, generatedFieldDisplayName(n), true); m.cols[m.cols.length - 1].show = true;
        syncPresetSelection(); refreshFields(); refreshGrid(); refreshPreview(); }); });
      // OnRenameField
      fbtn("small_edit", "Rename selected field", "kd-lft-renamefield", () => {
        const f = selField(); if (!f) return;
        if (mandatoryRows.includes(f.name)) { void messageBox(`The first ${mandatoryRows.length} fields are mandatory and names cannot be changed.`); return; }
        const col = m.getFieldNameCol(f.name); if (col < 0) return;
        const auto = m.cols[col].label === generatedFieldDisplayName(f.name);
        if (m.colIsItemIdentifier(col)) { void messageBox(`The '${f.display}' field cannot be renamed.`); return; }
        void promptText("Rename Field", "New field name:", f.name).then((n) => {
          if (n === null || n === f.name) return;
          if (!n) { void messageBox("Field must have a name."); return; }
          if (m.getFieldNameCol(n) !== -1) { void messageBox(`Field name ${n} already exists.`); return; }
          m.renameColumn(col, n);
          if (auto) m.setColLabel(col, generatedFieldDisplayName(n));
          m.rebuildRows(); syncPresetSelection(); refreshFields(); refreshGrid(); refreshPreview(); }); });
      // OnRemoveField
      bar.append(h("span", { style: "flex:1" }));
      fbtn("small_trash", "Remove selected field", "kd-lft-removefield", () => {
        const f = selField(); if (!f) return;
        if (mandatoryRows.includes(f.name)) { void messageBox(`The first ${mandatoryRows.length} fields are mandatory.`); return; }
        const col = m.getFieldNameCol(f.name);
        if (col !== -1 && m.colIsItemIdentifier(col)) { void messageBox(`The '${f.display}' field cannot be removed.`); return; }
        void isOK(`Are you sure you want to remove the field '${f.display}'?`).then((yes) => {
          if (!yes) return;
          if (col !== -1) m.removeColumn(col);
          for (const p of userPresets) p.fields_ordered = p.fields_ordered.filter((x) => x.name !== f.name);
          syncPresetSelection(); refreshFields(); refreshGrid(); refreshPreview(); }); });
      presetSel = select([], "", (v) => {
        if (v === SAVE) { fillPresetSel(); void promptText("Save BOM Preset", "BOM preset name:", presetName === UNSAVED ? "" : presetName).then((n) => { n = (n || "").trim(); if (!n) return;
          if (builtIn.some((p) => p.name === n)) { void messageBox("Default presets cannot be modified.\nPlease use a different name."); return; }
          const store = (): void => { userPresets = userPresets.filter((p) => p.name !== n); userPresets.push(Object.assign(m.bomSettings(), { name: n! })); presetName = n!; fillPresetSel(); remember(); };
          if (userPresets.some((p) => p.name === n)) void isOK("Overwrite existing preset?").then((yes) => { if (yes) store(); }); else store(); }); return; }
        if (v === DELETE) { fillPresetSel(); listDialog("Delete Preset", ["Presets"], userPresets.map((p) => [p.name]), (row) => { userPresets = userPresets.filter((p) => p.name !== row[0]); if (presetName === row[0]) presetName = UNSAVED; fillPresetSel(); remember(); }, { listLabel: "Select preset:", child: true }); return; }
        const p = allPresets().find((x) => x.name === v); if (!p) return;
        m.applyBomPreset(clone(p)); presetName = v; fillPresetSel(); syncEditBar(); refreshFields(); refreshGrid(); refreshPreview(); }, { id: "kd-lft-preset" });
      left.append(h("div", { class: "kd-row", style: "margin-top:10px" }, h("label", { style: "white-space:nowrap;color:var(--ink-2)" }, "View presets:"), presetSel)); fillPresetSel();

      // ---- right: Edit / Export
      const right = h("div", { style: "flex:1;min-width:0" });
      // m_filter is a wxSearchCtrl that takes the row's spare width (proportion 1, at least 240 wide in the .fbp)
      filterIn = textInput(m.filter, (v) => { m.filter = v; m.rebuildRows(); syncPresetSelection(); refreshGrid(); }, { id: "kd-lft-filter", placeholder: "Filter", style: "flex:1;min-width:120px;width:auto" });
      filterScopeSel = select([["reference", host.nameScopeLabel], ["visible", "Visible"], ["all", "All"]], m.filterScope, (v) => { m.filterScope = v as BomFilterScope; m.rebuildRows(); syncPresetSelection(); refreshGrid(); }, { id: "kd-lft-filterscope", style: "width:156px" });
      groupCb = checkbox("Group symbols", m.groupingEnabled, (on) => { m.groupingEnabled = on; m.rebuildRows(); syncPresetSelection(); refreshGrid(); refreshPreview(); }, { id: "kd-lft-group", title: "Group symbols together based on common properties" });
      // m_bMenu: OnMenu's two checks, then RebuildRows and syncBomPresetSelection
      const menuBtn = bitmapButton("config", "", () => {
        const r = menuBtn.getBoundingClientRect();
        popupMenu(r.left, r.bottom, [
          { label: host.menu.dnp, title: host.menu.dnpTip, check: true, checked: !m.excludeDNP, run: () => { m.excludeDNP = !m.excludeDNP; m.rebuildRows(); syncPresetSelection(); refreshGrid(); refreshPreview(); } },
          { label: host.menu.bom, title: host.menu.bomTip, check: true, checked: m.includeExcluded, run: () => { m.includeExcluded = !m.includeExcluded; m.rebuildRows(); syncPresetSelection(); refreshGrid(); refreshPreview(); } },
        ]);
      }, { id: "kd-lft-menu" });
      menuBtn.removeAttribute("title");
      KD().notebook(right, [
        { label: "Edit", build(page) {
          const scopeSel = select(host.scopes.map((s, i) => [String(i), s] as [string, string]), String(host.scope), (v) => { if (host.onScope) host.onScope(Number(v)); refreshGrid(true); }, { id: "kd-lft-scope", style: "width:180px", disabled: host.scopes.length < 2 });
          const vsep = () => h("span", { class: "kbmp-sep", style: "height:22px" });
          page.append(h("div", { class: "kd-row", style: "margin-bottom:6px;flex-wrap:nowrap;align-items:center" }, filterIn!, filterScopeSel!, vsep(), scopeSel, vsep(), groupCb!, vsep(), bitmapButton("small_refresh", "Refresh Grouping", () => refreshGrid(true), { id: "kd-lft-refresh" }), menuBtn));
          gridHost = h("div", { id: "kd-lft-grid", tabindex: -1, style: "outline:none" }); page.append(gridHost); refreshGrid();
        } },
        { label: "Export", build(page) {
          const fi = (key: keyof BomFmt, id: string, width = 70) => { const i = textInput("", (v) => { (fmt as unknown as Record<string, string>)[key] = v.replace(/\\t/g, "\t"); fmtName = UNSAVED; fillFmtSel(); refreshPreview(); }, { id, style: `width:${width}px` }); fmtInputs[key] = i; return i; };
          const fc = (key: keyof BomFmt, label: string, id: string, title?: string) => { const c = checkbox(label, false, (on) => { (fmt as unknown as Record<string, boolean>)[key] = on; fmtName = UNSAVED; fillFmtSel(); refreshPreview(); }, { id, title }); fmtInputs[key] = c.firstChild as HTMLInputElement; return c; };
          fmtSel = select([], "", (v) => {
            if (v === SAVE) { fillFmtSel(); void promptText("Save BOM Format Preset", "BOM preset name:", fmtName === UNSAVED ? "" : fmtName).then((n) => { n = (n || "").trim(); if (!n) return;
              if (BOM_FMT_PRESETS.some((p) => p.name === n)) { void messageBox("Default presets cannot be modified.\nPlease use a different name."); return; }
              const store = (): void => { userFmts = userFmts.filter((p) => p.name !== n); userFmts.push(Object.assign(clone(fmt), { name: n! })); fmtName = n!; fillFmtSel(); remember(); };
              if (userFmts.some((p) => p.name === n)) void isOK("Overwrite existing preset?").then((yes) => { if (yes) store(); }); else store(); }); return; }
            if (v === DELETE) { fillFmtSel(); listDialog("Delete Preset", ["Presets"], userFmts.map((p) => [p.name]), (row) => { userFmts = userFmts.filter((p) => p.name !== row[0]); if (fmtName === row[0]) fmtName = UNSAVED; fillFmtSel(); remember(); }, { listLabel: "Select preset:", child: true }); return; }
            const p = [...BOM_FMT_PRESETS, ...userFmts].find((x) => x.name === v); if (!p) return; fmt = clone(p); fmtName = v; fillFmtSel(); syncFmtInputs(); refreshPreview(); }, { id: "kd-lft-fmt", style: "width:220px" });
          page.append(h("div", { style: "display:grid;grid-template-columns:max-content max-content max-content max-content 1fr;gap:6px 12px;align-items:center" },
            h("label", null, "Field delimiter:"), fi("field_delimiter", "kd-lft-fd"), h("label", null, "String delimiter:"), fi("string_delimiter", "kd-lft-sd"), h("span"),
            h("label", null, "Reference delimiter:"), fi("ref_delimiter", "kd-lft-rd"), h("label", null, "Range delimiter:"), fi("ref_range_delimiter", "kd-lft-rr"), h("span", { class: "kd-note", style: "margin:0" }, "Leave blank to disable ranges.")),
            h("div", { class: "kd-row", style: "gap:18px;margin:8px 0" }, fc("keep_tabs", "Keep tabs", "kd-lft-tabs"), fc("keep_line_breaks", "Keep line breaks", "kd-lft-lb"), fc("include_bom", "Include byte order mark", "kd-lft-bom", "Can increase compatibility with older software that does not import UTF-8 correctly, such as Excel. Can worsen compatibility in some cases.")),
            h("div", { class: "kd-row", style: "margin:8px 0;border-top:1px solid var(--line);padding-top:8px" }, h("label", { style: "color:var(--ink-2)" }, "Format presets:"), fmtSel),
            h("div", { class: "kd-row", style: "margin:8px 0" }, h("label", { style: "white-space:nowrap;color:var(--ink-2)" }, "Output file:"), textInput(outFile, (v) => { outFile = v; }, { id: "kd-lft-out" })),
            h("div", { class: "kd-row", style: "justify-content:space-between" }, h("label", { style: "color:var(--ink-2)" }, "Preview:"), bitmapButton("small_refresh", "Refresh preview", () => refreshPreview(), { key: "refresh-preview" })),
            (previewEl = h("textarea", { id: "kd-lft-preview", readonly: true, wrap: "off", style: "height:34vh;margin-top:4px;white-space:pre;font-size:12px" })));
          fillFmtSel(); syncFmtInputs(); refreshPreview();
        } },
      ], { selected: 0, onSelect(i) { onExportTab = i === 1; if (onExportTab) refreshPreview(); } });
      // m_sidebarButton
      const side = bitmapButton(sidebar ? "left" : "right", sidebar ? "Collapse left panel" : "Expand left panel", () => {
        sidebar = !sidebar; left.style.display = sidebar ? "flex" : "none";
        const next = bitmapButton(sidebar ? "left" : "right", "", null); side.innerHTML = next.innerHTML; side.title = sidebar ? "Collapse left panel" : "Expand left panel"; remember();
      }, { id: "kd-lft-sidebar" });
      if (!sidebar) left.style.display = "none";
      right.prepend(h("div", { style: "float:left;margin-right:6px" }, side));
      body.append(h("div", { style: "display:flex;gap:14px" }, left, right));
    },
    // OnOk: TransferDataFromWindow, then EndModal
    ok() { void transfer().then((ok) => { if (ok) { remember(); api.close(); } }); return false; },
    // OnCancel / OnClose: HandleUnsavedChanges( "Save changes?" ) while the model is edited
    cancel() {
      remember();
      if (ro || !m.edited) return true;
      void unsavedChangesBox("Save changes?").then((r) => { if (r === "cancel") return; if (r === "discard") { api.close(); return; } void transfer().then((ok) => { if (ok) api.close(); }); });
      return false;
    } });
  // SetInitialFocus( m_grid ): the table takes the keyboard, not the view controls' first label cell
  const ae = document.activeElement as HTMLElement | null; if (ae && api.body.contains(ae)) ae.blur();
  gridHost.focus();
}
