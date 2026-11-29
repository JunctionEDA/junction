// dialogs/lib-fields-model.ts — the data models of the library fields tables, DOM-free so the node tests run them:
//   - FIELDS_TABLE_DATA_MODEL<T> (include/fields_table_data_model.h, common/dialogs/fields_table_data_model.cpp): the
//     columns, the data store of staged values (present / baseline per field), the rows (filter, grouping, sorting,
//     expand / collapse), grouped values, export, presets;
//   - LIB_FIELDS_EDITOR_GRID_DATA_MODEL (eeschema/lib_fields_data_model.cpp): the Symbol Editor's table of one
//     library's symbols, derived symbols inheriting empty mandatory fields and keywords, the power-symbol rules,
//     ApplyData and ValidateReferences;
//   - LIB_FOOTPRINT_FIELDS_EDITOR_GRID_DATA_MODEL (pcbnew/footprint_fields_data_model.cpp): the Footprint Editor's
//     table of one library's footprints.
// The lib tables have no design variants (DIALOG_LIB_*_FIELDS_TABLE hide the variants panel), so the data store keeps
// the default variant only.
import { permissiveMatcher, strNumCmp } from "../editor/panels/search-model";
import { valueStringCompare } from "../canvas/net-chains";
import { expandTextVars } from "../canvas/sheet";
import { fieldNamesAreDuplicates, fieldValidationError, isGeneratedField, refDesPrefix } from "./sch-items-logic";
import { BOM_PRESETS, type BomField, type BomFilterScope, type BomFmt, type BomPreset } from "./logic";

export const MANDATORY = ["Reference", "Value", "Footprint", "Datasheet", "Description"];
/** INDETERMINATE_STATE (include/widgets/ui_common.h). */
export const INDETERMINATE = "-- mixed values --";
export const QUANTITY = "${QUANTITY}", ITEM_NUMBER = "${ITEM_NUMBER}";
/** IsGeneratedValue (common/common.cpp). */
export const isGeneratedValue = (v: string): boolean => v.includes("${") || v.includes("@{");
/** GetGeneratedFieldDisplayName: a ${TOKEN} name shown as the token. */
export const generatedFieldDisplayName = (name: string): string => name.replace(/\$\{([^}]*)\}/g, "$1");
const dup = (a: string, b: string): boolean => fieldNamesAreDuplicates(a, b, MANDATORY);

// ---------------------------------------------------------------- rows (include/widgets/wx_grid.h ROW_STATE)
export type RowState = "NON_EXPANDABLE" | "GROUP_COLLAPSED" | "GROUP_COLLAPSED_DURING_SORT" | "GROUP_EXPANDED" | "PARENT_COLLAPSED" | "PARENT_COLLAPSED_DURING_SORT" | "PARENT_EXPANDED" | "EXPANDED_CHILD";
export const isParentRow = (s: RowState): boolean => s === "PARENT_COLLAPSED" || s === "PARENT_COLLAPSED_DURING_SORT" || s === "PARENT_EXPANDED";
export const isRowCollapsed = (s: RowState): boolean => s === "GROUP_COLLAPSED" || s === "PARENT_COLLAPSED";
export const isRowExpanded = (s: RowState): boolean => s === "GROUP_EXPANDED" || s === "PARENT_EXPANDED";
export interface DataRow<T> { items: T[]; state: RowState; itemNumber: number }
/** DATA_MODEL_ROW::GetCellItems: a real parent's row shows and edits the parent only. */
export const cellItems = <T,>(r: DataRow<T>): T[] => (isParentRow(r.state) ? r.items.slice(0, 1) : r.items);
export interface DataCol { fieldName: string; label: string; userAdded: boolean; show: boolean; group: boolean }
/** FIELD_STORE_VALUE with its one (default) variant: `v` is made the first time the field is read for the item. */
interface StoreField { present: boolean; baselinePresent: boolean; v?: { value: string; baseline: string } }
/** GetAttr's look of a cell: bold when modified, the background KiCad gives it, the cleared-field stripes, and the
 *  resolved-text renderer (the cell shows GetResolvedValue). */
export interface CellLook { bold: boolean; bg: string | null; striped: boolean; resolved: boolean; tint: boolean; readOnly: boolean }
const RGB = (r: number, g: number, b: number): string => `rgb(${r},${g},${b})`;
/** FIELDS_TABLE_COLOR (include/fields_table_data_model.h); "window" / "windowframe" are the theme's colours. */
export const COLOR = { TEXT_VARIABLE_LIGHT_YELLOW: RGB(255, 252, 200), STRIPED_CLEARED_EMPTY_FIELD_LIGHT_GREEN: RGB(180, 220, 180), STRIPED_CLEARED_NONEMPTY_FIELD_LIGHT_RED: RGB(220, 180, 180),
  STRIPED_EDITED_EMPTY_FIELD_MUTED_GREEN: RGB(180, 200, 180), STRIPED_EDITED_NONEMPTY_FIELD_MUTED_RED: RGB(200, 180, 180), EDITED_EMPTY_FIELD_BRIGHT_GREEN: RGB(192, 255, 192), WINDOW: "window", WINDOWFRAME: "windowframe" };

// ---------------------------------------------------------------- FIELDS_TABLE_DATA_MODEL<T>
export abstract class FieldsTableModel<T> {
  cols: DataCol[] = []; rows: DataRow<T>[] = [];
  protected store = new Map<string, Map<string, StoreField>>();
  edited = false; sortColumn = 0; sortAscending = false;
  filter = ""; filterScope: BomFilterScope = "reference";
  groupingEnabled = false; excludeDNP = false; includeExcluded = false; rebuildsEnabled = true;

  abstract items(): T[];
  abstract key(item: T): string;
  abstract identifier(item: T): string;
  /** getLiveFieldValue: the item's value, or null when it has no such field */
  abstract liveValue(item: T, field: string): string | null;
  abstract colIsItemIdentifier(col: number): boolean;
  abstract resolvedLive(item: T, field: string): string;
  abstract resolveVars(item: T, text: string): string;
  abstract rebuildRows(): void;
  unitMatch(a: T, b: T): boolean { return a === b; }
  fieldIsAttribute(name: string): boolean { return ["${DNP}", "${EXCLUDE_FROM_BOARD}", "${EXCLUDE_FROM_BOM}", "${EXCLUDE_FROM_POS_FILES}", "${EXCLUDE_FROM_SIM}"].includes(name); }
  fieldIsItemProperty(name: string): boolean { return this.fieldIsAttribute(name); }
  attributeResolved(name: string, on: boolean): string {
    if (!on) return "";
    return ({ "${DNP}": "DNP", "${EXCLUDE_FROM_BOARD}": "Excluded from board", "${EXCLUDE_FROM_BOM}": "Excluded from BOM", "${EXCLUDE_FROM_POS_FILES}": "Excluded from position files", "${EXCLUDE_FROM_SIM}": "Excluded from simulation" } as Record<string, string>)[name] || "";
  }
  /** getEffectiveFieldValue: what the cell shows resolved (a derived symbol's inherited value). */
  effective(item: T, field: string): string { return this.stored(item, field).value; }

  // ------------------------------------------------ the data store
  private storeOf(item: T): Map<string, StoreField> { const k = this.key(item); let m = this.store.get(k); if (!m) { m = new Map(); this.store.set(k, m); } return m; }
  /** storedField: the field's entry, its value read from the item the first time. */
  storedField(item: T, name: string): StoreField {
    const fields = this.storeOf(item); let f = fields.get(name); const isNew = !f;
    if (!f) { f = { present: false, baselinePresent: false }; fields.set(name, f); }
    if (!f.v) { const live = this.liveValue(item, name); f.v = { value: live ?? "", baseline: live ?? "" }; if (isNew) f.present = f.baselinePresent = live !== null; }
    return f;
  }
  /** getStoredFieldValue */
  stored(item: T, name: string): { present: boolean; value: string } {
    const f = this.store.get(this.key(item))?.get(name);
    return f && f.present ? { present: true, value: f.v ? f.v.value : "" } : { present: false, value: "" };
  }
  hasStore(item: T): boolean { return this.store.has(this.key(item)); }
  setStored(item: T, name: string, value: string): void { const f = this.storedField(item, name); f.present = true; f.v!.value = value; }
  clearStored(item: T, name: string): void { const f = this.storedField(item, name); f.present = false; f.v!.value = f.v!.baseline; }
  fieldIsModified(item: T, name: string): boolean { const live = this.liveValue(item, name), s = this.stored(item, name); return (live !== null) !== s.present || (live ?? "") !== s.value; }
  updateFromLive(item: T, name: string): void { const f = this.storedField(item, name); const live = this.liveValue(item, name); f.v = { value: live ?? "", baseline: live ?? "" }; f.present = f.baselinePresent = live !== null; }
  initializeField(item: T, col: DataCol): void { const f = this.storedField(item, col.fieldName); if (col.userAdded) f.present = true; }
  initializeItem(item: T): void { for (const c of this.cols) this.initializeField(item, c); }
  /** acceptDataStoreItem: every stored field of the item takes the item's (new) live value. */
  acceptItem(item: T): void { for (const name of [...this.storeOf(item).keys()]) this.updateFromLive(item, name); }
  /** storedFieldIsRemoved */
  storedRemoved(item: T, name: string): boolean { const f = this.store.get(this.key(item))?.get(name); return !!f && !f.present && f.baselinePresent; }
  /** getStoredFields: the present, edited (or new) fields of the item. */
  storedFields(item: T): Map<string, string> {
    const out = new Map<string, string>(); const m = this.store.get(this.key(item)); if (!m) return out;
    for (const [name, f] of m) { if (!f.present || !f.v) continue; if (!f.baselinePresent || f.v.value !== f.v.baseline) out.set(name, f.v.value); }
    return out;
  }
  updateEditedState(): void {
    this.edited = false;
    for (const m of this.store.values()) for (const f of m.values()) {
      if (f.present !== f.baselinePresent) { this.edited = true; return; }
      if (f.present && f.v && f.v.value !== f.v.baseline) { this.edited = true; return; }
    }
  }

  // ------------------------------------------------ columns
  getFieldNameCol(name: string): number { return this.cols.findIndex((c) => dup(c.fieldName, name)); }
  colIsReference(c: number): boolean { return this.cols[c].fieldName === "Reference"; }
  colIsQuantity(c: number): boolean { return this.cols[c].fieldName === QUANTITY; }
  colIsItemNumber(c: number): boolean { return this.cols[c].fieldName === ITEM_NUMBER; }
  colIsValue(c: number): boolean { return this.cols[c].fieldName === "Value"; }
  colIsFootprint(c: number): boolean { return this.cols[c].fieldName === "Footprint"; }
  colIsAttribute(c: number): boolean { return this.fieldIsAttribute(this.cols[c].fieldName); }
  colIsItemProperty(c: number): boolean { return this.fieldIsItemProperty(this.cols[c].fieldName); }
  colIsComputed(c: number): boolean { return isGeneratedField(this.cols[c].fieldName) && !this.colIsItemProperty(c); }
  colIsReadOnly(c: number): boolean { return this.colIsItemIdentifier(c) || this.colIsComputed(c); }
  isCellReadOnly(_row: number, col: number): boolean { return this.colIsReadOnly(col); }
  addColumn(fieldName: string, label: string, userAdded: boolean): void {
    if (this.getFieldNameCol(fieldName) !== -1) return;
    this.cols.push({ fieldName, label, userAdded, show: false, group: false });
    for (const it of this.items()) this.initializeField(it, this.cols[this.cols.length - 1]);
    if (userAdded) this.edited = true;
  }
  removeColumn(col: number): void {
    const name = this.cols[col].fieldName;
    for (const m of this.store.values()) { let f = m.get(name); if (!f) { f = { present: false, baselinePresent: false }; m.set(name, f); } f.present = false; if (f.v) f.v.value = f.v.baseline; }
    this.cols.splice(col, 1);
    if (this.sortColumn === col) this.sortColumn = 0; else if (this.sortColumn > col) this.sortColumn--;
    this.edited = true;
  }
  renameColumn(col: number, newName: string): void {
    const oldName = this.cols[col].fieldName, wasComputed = this.colIsComputed(col), willBeComputed = isGeneratedField(newName) && !this.fieldIsItemProperty(newName);
    for (const m of this.store.values()) {
      const old = m.get(oldName); if (!old) continue;
      let nf = m.get(newName); if (!nf) { nf = { present: false, baselinePresent: false }; m.set(newName, nf); }
      nf.present = old.present || wasComputed || willBeComputed;
      if (old.v) { const value = willBeComputed ? newName : wasComputed ? "" : old.v.value; if (nf.v) nf.v.value = value; else nf.v = { value, baseline: "" }; }
      old.present = false;
    }
    this.cols[col].fieldName = newName; this.edited = true;
  }
  moveColumn(col: number, newPos: number): void {
    if (col === newPos) return;
    if (col < newPos) { if (this.sortColumn === col) this.sortColumn = newPos; else if (this.sortColumn > col && this.sortColumn <= newPos) this.sortColumn--; }
    else { if (this.sortColumn === col) this.sortColumn = newPos; else if (this.sortColumn >= newPos && this.sortColumn < col) this.sortColumn++; }
    const [c] = this.cols.splice(col, 1); this.cols.splice(newPos, 0, c);
  }
  setColLabel(col: number, label: string): void { this.cols[col].label = label; }
  setGroupColumn(col: number, on: boolean): void { this.cols[col].group = this.colIsQuantity(col) || this.colIsItemNumber(col) ? false : on; }
  setSorting(col: number, asc: boolean): void { this.sortColumn = col; this.sortAscending = asc; }
  fieldsOrdered(): BomField[] { return this.cols.map((c) => ({ name: c.fieldName, label: c.label, show: c.show, group_by: c.group })); }
  setFieldsOrder(order: string[]): void {
    let found = 0;
    for (const n of order) { if (found >= this.cols.length) break; const i = this.cols.findIndex((c) => c.fieldName === n); if (i >= 0) { [this.cols[found], this.cols[i]] = [this.cols[i], this.cols[found]]; found++; } }
  }
  /** FIELDS_TABLE_DATA_MODEL_BASE::ApplyBomPreset */
  applyBomPreset(p: BomPreset): void {
    for (let i = 0; i < this.cols.length; i++) { this.cols[i].show = false; this.setGroupColumn(i, false); }
    const seen = new Set<string>(), order: string[] = [];
    for (const f of p.fields_ordered) {
      if (!f.name || seen.has(f.name)) continue; seen.add(f.name); order.push(f.name);
      let col = this.getFieldNameCol(f.name);
      if (col === -1) { this.addColumn(f.name, f.label, false); col = this.getFieldNameCol(f.name); } else this.setColLabel(col, f.label);
      this.setGroupColumn(col, f.group_by); this.cols[col].show = f.show;
    }
    this.groupingEnabled = p.group_symbols; this.setFieldsOrder(order);
    let sortCol = this.getFieldNameCol(p.sort_field);
    if (sortCol === -1) for (let c = 0; c < this.cols.length; c++) if (this.colIsItemIdentifier(c)) { sortCol = c; break; }
    this.setSorting(sortCol, p.sort_asc);
    this.filter = p.filter_string; this.filterScope = p.filter_scope || "reference"; this.excludeDNP = p.exclude_dnp; this.includeExcluded = p.include_excluded_from_bom;
    this.rebuildRows();
  }
  /** GetBomSettings */
  bomSettings(): BomPreset {
    return { name: "", fields_ordered: this.fieldsOrdered(), sort_field: this.sortColumn >= 0 && this.sortColumn < this.cols.length ? this.cols[this.sortColumn].fieldName : "", sort_asc: this.sortAscending,
      filter_string: this.filter, filter_scope: this.filterScope, group_symbols: this.groupingEnabled, exclude_dnp: this.excludeDNP, include_excluded_from_bom: this.includeExcluded };
  }

  // ------------------------------------------------ cells
  /** GetGroupedValue */
  groupedValue(row: DataRow<T>, col: number, refDelim = ", ", resolve = false, forExport = false): string {
    const name = this.cols[col].fieldName, ident = this.colIsItemIdentifier(col), qty = this.colIsQuantity(col), itemNo = this.colIsItemNumber(col);
    const list = forExport ? row.items : cellItems(row);
    let items: T[] = []; const mixed = new Set<string>(); let value = "";
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (ident || qty || itemNo) { items.push(item); continue; }
      let v = this.stored(item, name).value;
      if (resolve) v = this.effective(item, name);
      if (resolve) {
        if (this.colIsAttribute(col)) v = this.attributeResolved(name, v === "1");
        else if (this.colIsComputed(col)) v = this.resolvedLive(item, name);
        else if (isGeneratedValue(v)) v = this.resolveVars(item, v);
      }
      if (forExport) mixed.add(v);
      else if (i === 0) value = v;
      else if (value !== v) return INDETERMINATE;
    }
    if (forExport) { value = ""; for (const v of [...mixed].sort()) { if (!v) continue; value = value ? value + "," + v : v; } }
    if (ident || qty || itemNo) {
      items.sort((a, b) => this.cmpRowItems(a, b));
      const u: T[] = []; for (const it of items) if (!u.length || !this.unitMatch(u[u.length - 1], it)) u.push(it); items = u;
    }
    if (ident) value = items.map((it) => this.identifier(it)).join(refDelim);
    else if (qty) value = String(items.length);
    else if (itemNo && row.state !== "EXPANDED_CHILD") value = String(row.itemNumber);
    return value;
  }
  getValue(r: number, c: number): string { return this.groupedValue(this.rows[r], c); }
  getResolvedValue(r: number, c: number): string { return this.groupedValue(this.rows[r], c, ", ", true); }
  getExportValue(r: number, c: number, refDelim: string): string { return this.groupedValue(this.rows[r], c, refDelim, true, true); }
  cmpRowItems(a: T, b: T): number { return strNumCmp(this.identifier(a), this.identifier(b)); }
  rowItems(r: number): T[] { return cellItems(this.rows[r]); }
  isCellClear(r: number, c: number): boolean { return this.rowItems(r).every((it) => !this.stored(it, this.cols[c].fieldName).present); }
  isCellEdited(r: number, c: number): boolean { return this.rowItems(r).some((it) => this.fieldIsModified(it, this.cols[c].fieldName)); }
  isRowEdited(r: number): boolean { for (let c = 0; c < this.cols.length; c++) if (this.isCellEdited(r, c)) return true; return false; }
  /** CanClearCell: never a read-only, already clear, generated or mandatory field. */
  canClearCell(r: number, c: number): boolean {
    const n = this.cols[c].fieldName;
    return !(this.isCellReadOnly(r, c) || this.isCellClear(r, c) || isGeneratedField(n) || MANDATORY.includes(n));
  }
  clearCell(r: number, c: number): void { if (!this.canClearCell(r, c)) return; for (const it of this.rowItems(r)) this.clearStored(it, this.cols[c].fieldName); this.edited = true; }
  revertRow(r: number): void { for (const it of this.rowItems(r)) for (const c of this.cols) this.updateFromLive(it, c.fieldName); this.updateEditedState(); }
  abstract setValue(r: number, c: number, value: string): void;
  cellUsesResolvedTextRenderer(r: number, c: number): boolean {
    return !this.colIsItemIdentifier(c) && !this.colIsQuantity(c) && !this.colIsItemNumber(c) && (this.colIsComputed(c) || isGeneratedValue(this.getValue(r, c)));
  }
  /** applyFieldPresenceRenderer: a cleared field is striped. */
  striped(r: number, c: number): boolean { return this.isCellClear(r, c) && !this.colIsAttribute(c) && !this.colIsComputed(c); }
  look(r: number, c: number): CellLook { return { bold: false, bg: null, striped: this.striped(r, c), resolved: this.cellUsesResolvedTextRenderer(r, c), tint: this.cellUsesResolvedTextRenderer(r, c), readOnly: this.isCellReadOnly(r, c) }; }

  // ------------------------------------------------ rows
  matchesFilter(item: T, reference: string, m: (texts: string[]) => boolean): boolean {
    if (!this.filter) return true;
    if (this.filterScope === "reference") return m([reference.toLowerCase()]);
    for (let i = 0; i < this.cols.length; i++) {
      const col = this.cols[i]; if (this.filterScope === "visible" && !col.show) continue;
      let v = this.stored(item, col.fieldName).value;
      if (this.colIsAttribute(i)) v = this.attributeResolved(col.fieldName, v === "1");
      else if (this.colIsComputed(i)) v = this.resolvedLive(item, col.fieldName);
      else if (isGeneratedValue(v)) v = this.resolveVars(item, v);
      if (m([v.toLowerCase()])) return true;
    }
    return false;
  }
  matcher(): (texts: string[]) => boolean { return permissiveMatcher(this.filter.toLowerCase()); }
  groupMatch(a: T, b: T): boolean {
    let found = false;
    for (let i = 0; i < this.cols.length; i++) {
      if (!this.cols[i].group) continue;
      if (this.colIsItemIdentifier(i) && this.colIsReference(i)) { if (refDesPrefix(this.identifier(a)) !== refDesPrefix(this.identifier(b))) return false; found = true; continue; }
      const name = this.cols[i].fieldName; let lh = this.stored(a, name).value, rh = this.stored(b, name).value;
      if (this.colIsAttribute(i)) { if ((lh === "1") !== (rh === "1")) return false; found = true; continue; }
      else if (this.colIsComputed(i)) { lh = this.resolvedLive(a, name); rh = this.resolvedLive(b, name); }
      else { if (isGeneratedValue(lh)) lh = this.resolveVars(a, lh); if (isGeneratedValue(rh)) rh = this.resolveVars(b, rh); }
      if (lh !== rh) return false;
      found = true;
    }
    return found;
  }
  cmpRows(l: DataRow<T>, r: DataRow<T>, sortCol: number, asc: boolean): number {
    if (sortCol < 0 || sortCol >= this.cols.length) sortCol = 0;
    const lhs = this.groupedValue(l, sortCol, ", ", true).trim(), rhs = this.groupedValue(r, sortCol, ", ", true).trim();
    if (lhs === rhs || this.colIsItemIdentifier(sortCol)) return asc ? this.cmpRowItems(l.items[0], r.items[0]) : this.cmpRowItems(r.items[0], l.items[0]);
    const v = valueStringCompare(lhs, rhs); return asc ? v : -v;
  }
  expandRow(r: number): void {
    const row = this.rows[r], parent = isParentRow(row.state), children: DataRow<T>[] = [];
    for (const it of row.items.slice(parent ? 1 : 0)) { const c = children.find((x) => this.unitMatch(it, x.items[0])); if (c) c.items.push(it); else children.push({ items: [it], state: "EXPANDED_CHILD", itemNumber: 0 }); }
    if (!children.length || (!parent && children.length < 2)) return;
    children.sort((a, b) => this.cmpRows(a, b, this.sortColumn, this.sortAscending));
    row.state = parent ? "PARENT_EXPANDED" : "GROUP_EXPANDED";
    this.rows.splice(r + 1, 0, ...children);
  }
  collapseRow(r: number): void {
    let n = 0; while (r + 1 + n < this.rows.length && this.rows[r + 1 + n].state === "EXPANDED_CHILD") n++;
    this.rows[r].state = isParentRow(this.rows[r].state) ? "PARENT_COLLAPSED" : "GROUP_COLLAPSED";
    this.rows.splice(r + 1, n);
  }
  expandCollapseRow(r: number): void { if (isRowCollapsed(this.rows[r].state)) this.expandRow(r); else if (isRowExpanded(this.rows[r].state)) this.collapseRow(r); }
  sort(): void {
    for (let i = 0; i < this.rows.length; i++) if (isRowExpanded(this.rows[i].state)) { const p = isParentRow(this.rows[i].state); this.collapseRow(i); this.rows[i].state = p ? "PARENT_COLLAPSED_DURING_SORT" : "GROUP_COLLAPSED_DURING_SORT"; }
    for (const row of this.rows) { const first = isParentRow(row.state) ? 1 : 0; const rest = row.items.slice(first).sort((a, b) => this.cmpRowItems(a, b)); row.items.splice(first, rest.length, ...rest); }
    // std::sort is not stable; KiCad's comparator is a total order over distinct identifiers
    this.rows.sort((a, b) => this.cmpRows(a, b, this.sortColumn, this.sortAscending));
    this.rows.forEach((row, i) => { row.itemNumber = i + 1; });
    for (let i = 0; i < this.rows.length; i++) {
      const s = this.rows[i].state;
      if (s === "GROUP_COLLAPSED_DURING_SORT" || s === "PARENT_COLLAPSED_DURING_SORT") { this.rows[i].state = s === "GROUP_COLLAPSED_DURING_SORT" ? "GROUP_COLLAPSED" : "PARENT_COLLAPSED"; this.expandRow(i); }
    }
  }
  /** FIELDS_TABLE_DATA_MODEL_BASE::Export */
  exportText(fmt: BomFmt): string {
    let last = -1; this.cols.forEach((c, i) => { if (c.show) last = i; }); if (last === -1) return "";
    let out = fmt.include_bom ? "﻿" : "";
    const sd = fmt.string_delimiter || "";
    const field = (s: string, isLast: boolean): string => {
      if (!fmt.keep_line_breaks) s = s.replace(/[\r\n]/g, "");
      if (!fmt.keep_tabs) s = s.replace(/\t/g, "");
      if (sd) s = s.split(sd).join(sd + sd);
      return sd + s + sd + (isLast ? "\n" : fmt.field_delimiter);
    };
    this.cols.forEach((c, i) => { if (c.show) out += field(c.label, i === last); });
    for (let r = 0; r < this.rows.length; r++) {
      if (this.rows[r].state === "EXPANDED_CHILD") continue;
      this.cols.forEach((c, i) => { if (c.show) out += field(this.getExportValue(r, i, fmt.ref_delimiter), i === last); });
    }
    return out;
  }
  /** SaveGridSelection / RestoreGridSelection: the rows by their items' keys. */
  rowKeys(r: number): string[] { return this.rowItems(r).map((it) => this.key(it)); }
}

// ---------------------------------------------------------------- the Symbol Editor's items
export interface LibField { name: string; text: string; mandatory: boolean; private: boolean }
/** A library symbol as LIB_SYMBOL holds what the table reads and writes. */
export interface LibSym {
  key: string; name: string; lib: string;
  /** GetParent: the symbol it extends (null for a root, or a parent not in the library) */
  parent: LibSym | null; parentName: string;
  fields: LibField[]; keywords: string;
  dnp: boolean; excludeBom: boolean; excludeBoard: boolean; excludeSim: boolean; excludePos: boolean;
  /** m_options of a root symbol */
  power: "" | "global" | "local";
}
export const isDerivedSym = (s: LibSym): boolean => !!s.parentName;
/** GetRootSymbol: the top of the parent chain. */
export function rootSym(s: LibSym): LibSym { let c = s; const seen = new Set<LibSym>([s]); while (c.parent && !seen.has(c.parent)) { seen.add(c.parent); c = c.parent; } return c; }
export const symIsPower = (s: LibSym): boolean => rootSym(s).power !== "";
export const symIsLocalPower = (s: LibSym): boolean => rootSym(s).power === "local";
export function inheritanceDepth(s: LibSym): number { let d = 0, c = s; const seen = new Set<LibSym>([s]); while (c.parent && !seen.has(c.parent)) { seen.add(c.parent); c = c.parent; d++; } return d; }
export const symField = (s: LibSym, name: string): LibField | undefined => s.fields.find((f) => f.name === name);

export const SYMBOL_NAME = "${SYMBOL_NAME}", SYMBOL_PARENT = "${SYMBOL_PARENT}", SYMBOL_ROOT = "${SYMBOL_ROOT}", SYMBOL_KEYWORDS = "${SYMBOL_KEYWORDS}", SYMBOL_IS_POWER = "${SYMBOL_IS_POWER}", SYMBOL_IS_LOCAL_POWER = "${SYMBOL_IS_LOCAL_POWER}";
const EXCLUSIONS = ["${EXCLUDE_FROM_BOARD}", "${EXCLUDE_FROM_BOM}", "${EXCLUDE_FROM_POS_FILES}", "${EXCLUDE_FROM_SIM}"];

/** LIB_SYMBOL::ResolveTextVar */
export function libSymbolResolveVar(s: LibSym, token: string, depth = 0): string | null {
  const up = token.toUpperCase();
  let footprint = "";
  for (const f of s.fields) {
    if (f.name === "Footprint" && f.mandatory) footprint = libFieldShownText(s, f, depth + 1);
    if ((f.mandatory && token === f.name.toUpperCase()) || up === f.name.toUpperCase()) return libFieldShownText(s, f, depth + 1);
  }
  if (["SIM.DEVICE", "SIM.TYPE", "SIM.PINS", "SIM.PARAMS", "SIM.LIBRARY", "SIM.NAME"].includes(token)) return "";
  const parts = footprint.split(":");
  switch (token) {
    case "FOOTPRINT_LIBRARY": return parts.length > 0 ? parts[0] : "";
    case "FOOTPRINT_NAME": return parts.length > 1 ? parts[1] : "";
    case "SYMBOL_LIBRARY": return s.lib;
    case "SYMBOL_NAME": return s.name;
    case "SYMBOL_PARENT": return s.parent ? s.parent.name : "";
    case "SYMBOL_ROOT": return rootSym(s).name;
    case "SYMBOL_DESCRIPTION": { const d = symField(s, "Description"); return d ? libFieldShownText(s, d, depth + 1) : ""; }
    case "SYMBOL_KEYWORDS": return s.keywords;
    case "SYMBOL_IS_POWER": return symIsPower(s) ? "Power Symbol" : "";
    case "SYMBOL_IS_LOCAL_POWER": return symIsLocalPower(s) ? "Local Power Symbol" : "";
    case "EXCLUDE_FROM_BOM": return s.excludeBom ? "Excluded from BOM" : "";
    case "EXCLUDE_FROM_BOARD": return s.excludeBoard ? "Excluded from board" : "";
    case "EXCLUDE_FROM_SIM": return s.excludeSim ? "Excluded from simulation" : "";
    case "DNP": return s.dnp ? "DNP" : "";
    default: return null;
  }
}
/** SCH_FIELD::GetShownText of a library field: its text with ${…} resolved against the symbol. */
export function libFieldShownText(s: LibSym, f: LibField, depth = 0): string {
  if (depth > 10 || !isGeneratedValue(f.text)) return f.text;
  return expandTextVars(f.text, (t) => libSymbolResolveVar(s, t, depth + 1));
}

export type LibScope = "library" | "related";
/** LIB_FIELDS_EDITOR_GRID_DATA_MODEL */
export class LibSymbolFieldsModel extends FieldsTableModel<LibSym> {
  scope: LibScope = "library"; relatedRoot = "";
  /** m_createdDerivedSymbols */
  created: LibSym[] = [];
  private seq = 0;
  constructor(public symbols: LibSym[], private textVar: (token: string) => string | null = () => null) { super(); this.includeExcluded = true; }
  items(): LibSym[] { return this.symbols; }
  key(s: LibSym): string { return s.key; }
  identifier(s: LibSym): string { return s.name; }
  colIsItemIdentifier(c: number): boolean { return this.cols[c].fieldName === SYMBOL_NAME; }
  override fieldIsAttribute(n: string): boolean { return super.fieldIsAttribute(n) || n === SYMBOL_IS_POWER || n === SYMBOL_IS_LOCAL_POWER; }
  override fieldIsItemProperty(n: string): boolean { return n === SYMBOL_NAME || n === SYMBOL_KEYWORDS || super.fieldIsItemProperty(n); }
  override attributeResolved(n: string, on: boolean): string { if (!on) return ""; if (n === SYMBOL_IS_POWER) return "Power Symbol"; if (n === SYMBOL_IS_LOCAL_POWER) return "Local Power Symbol"; return super.attributeResolved(n, on); }
  attributeValue(s: LibSym, n: string): string {
    const b = (v: boolean): string => (v ? "1" : "0");
    switch (n) {
      case "${DNP}": return b(s.dnp); case "${EXCLUDE_FROM_BOARD}": return b(s.excludeBoard); case "${EXCLUDE_FROM_BOM}": return b(s.excludeBom);
      case "${EXCLUDE_FROM_SIM}": return b(s.excludeSim); case "${EXCLUDE_FROM_POS_FILES}": return b(s.excludePos);
      case SYMBOL_IS_POWER: return b(symIsPower(s)); case SYMBOL_IS_LOCAL_POWER: return b(symIsLocalPower(s)); default: return "0";
    }
  }
  setAttributeValue(s: LibSym, n: string, v: string): void {
    const on = v === "1";
    if (n === "${DNP}") s.dnp = on; else if (n === "${EXCLUDE_FROM_BOARD}") s.excludeBoard = on; else if (n === "${EXCLUDE_FROM_BOM}") s.excludeBom = on;
    else if (n === "${EXCLUDE_FROM_SIM}") s.excludeSim = on; else if (n === "${EXCLUDE_FROM_POS_FILES}") s.excludePos = on;
  }
  liveValue(s: LibSym, n: string): string | null {
    const col = this.getFieldNameCol(n);
    if (col !== -1 && this.colIsAttribute(col)) return this.attributeValue(s, n);
    const f = symField(s, n); if (f) return f.text;
    if (n === SYMBOL_KEYWORDS) return s.keywords;
    if (n === SYMBOL_NAME) return s.name;
    return null;
  }
  /** getEffectiveFieldValue: an empty mandatory field or keywords shows the nearest parent's value. */
  override effective(s: LibSym, n: string): string {
    let v = this.stored(s, n).value;
    const f = symField(s, n), kw = n === SYMBOL_KEYWORDS;
    if (v || (!kw && (!f || !f.mandatory))) return v;
    const seen = new Set<LibSym>([s]); let p = s.parent;
    while (p && !seen.has(p)) {
      seen.add(p);
      if (this.hasStore(p)) v = this.stored(p, n).value;
      else if (kw) v = p.keywords;
      else { const pf = symField(p, n); if (pf) v = pf.text; }
      if (v) return v;
      p = p.parent;
    }
    return v;
  }
  resolvedLive(s: LibSym, n: string): string {
    const f = symField(s, n);
    if (f) return f.private ? "" : libFieldShownText(s, f);
    if (isGeneratedField(n)) return expandTextVars(n, (t) => libSymbolResolveVar(s, t, 1));
    return "";
  }
  resolveVars(s: LibSym, text: string): string {
    return expandTextVars(text, (t) => {
      const m = this.store.get(s.key); const hit = m && ([...m.keys()].find((k) => k === t) || [...m.keys()].find((k) => k.toLowerCase() === t.toLowerCase()));
      if (hit && !isGeneratedField(hit)) {
        const c = this.getFieldNameCol(hit);
        if (!(c >= 0 && this.colIsItemIdentifier(c))) { const f = m!.get(hit)!; if (f.present) return f.v ? f.v.value : ""; if (f.baselinePresent) return ""; }
      }
      const r = libSymbolResolveVar(s, t); return r !== null ? r : this.textVar(t);
    });
  }
  isPowerControlledField(n: string): boolean { return n === "Value" || EXCLUSIONS.includes(n); }
  storedPower(s: LibSym): boolean { const v = this.stored(s, SYMBOL_IS_POWER); if (v.present) return v.value === "1"; return this.getFieldNameCol(SYMBOL_IS_POWER) === -1 && symIsPower(s); }
  setPowerDefaults(s: LibSym): void {
    this.setStored(s, "Value", s.name);
    for (const n of EXCLUSIONS) if (this.getFieldNameCol(n) !== -1) this.setStored(s, n, "1");
  }
  override isCellReadOnly(r: number, c: number): boolean {
    if (super.isCellReadOnly(r, c)) return true;
    const n = this.cols[c].fieldName, items = this.rowItems(r);
    if ((n === SYMBOL_IS_POWER || n === SYMBOL_IS_LOCAL_POWER) && items.some(isDerivedSym)) return true;
    if (n === SYMBOL_IS_LOCAL_POWER) return !items.some((s) => this.storedPower(s));
    if (!this.isPowerControlledField(n)) return false;
    return items.every((s) => this.storedPower(s));
  }
  setValue(r: number, c: number, value: string): void {
    if (this.isCellReadOnly(r, c) || value === INDETERMINATE) return;
    const n = this.cols[c].fieldName;
    for (const s of this.rowItems(r)) {
      if (n === SYMBOL_IS_POWER) { this.setStored(s, n, value); if (value === "1") this.setPowerDefaults(s); else this.setStored(s, SYMBOL_IS_LOCAL_POWER, "0"); }
      else if (n === SYMBOL_IS_LOCAL_POWER) { if (this.storedPower(s)) { this.setStored(s, n, value); this.setPowerDefaults(s); } }
      else if (this.storedPower(s) && this.isPowerControlledField(n)) this.setStored(s, n, n === "Value" ? s.name : "1");
      else this.setStored(s, n, value);
      if (n === SYMBOL_IS_POWER || n === SYMBOL_IS_LOCAL_POWER) {
        const isPower = this.storedPower(s), local = this.stored(s, SYMBOL_IS_LOCAL_POWER).value;
        for (const child of this.symbols) {
          if (!isDerivedSym(child) || rootSym(child).key !== s.key) continue;
          this.setStored(child, SYMBOL_IS_POWER, isPower ? "1" : "0");
          this.setStored(child, SYMBOL_IS_LOCAL_POWER, isPower && local === "1" ? "1" : "0");
          if (isPower) this.setPowerDefaults(child);
        }
      }
    }
    this.edited = true;
  }
  canUseParentValue(r: number, c: number): boolean {
    if (this.isCellReadOnly(r, c) || this.colIsValue(c)) return false;
    const n = this.cols[c].fieldName; let override = false;
    for (const s of this.rowItems(r)) {
      if (!isDerivedSym(s)) return false;
      const f = symField(s, n); if (n !== SYMBOL_KEYWORDS && (!f || !f.mandatory)) return false;
      override = override || !!this.stored(s, n).value;
    }
    return override;
  }
  useParentValue(r: number, c: number): void { if (this.canUseParentValue(r, c)) this.setValue(r, c, ""); }
  isRowSingleSymbol(r: number): boolean { return this.rowItems(r).length === 1; }
  /** GetSymbolNames( ALL / DERIVED_ONLY / ROOT_ONLY ), unescaped */
  symbolNames(filter: "all" | "derived" | "root", unescape: (s: string) => string = (s) => s): string[] {
    return this.symbols.filter((s) => !((isDerivedSym(s) && filter === "root") || (!isDerivedSym(s) && filter === "derived"))).map((s) => unescape(s.name));
  }
  /** CreateDerivedSymbolImmediate / createActualDerivedSymbol: a copy of the row's symbol under the new name, its Value
   *  the name, extending the row's symbol. */
  createDerivedSymbol(r: number, name: string): LibSym {
    const parent = this.rows[r].items[0];
    const s: LibSym = { ...parent, key: `${parent.key}+derived:${++this.seq}`, name, parent, parentName: parent.name, fields: parent.fields.map((f) => ({ ...f })) };
    const v = symField(s, "Value"); if (v) v.text = name;
    this.symbols.push(s); this.initializeItem(s); this.created.push(s);
    this.rebuildRows(); this.edited = true;
    return s;
  }
  rebuildRows(): void {
    if (!this.rebuildsEnabled) return;
    this.rows = [];
    const m = this.matcher();
    const parentCol = this.getFieldNameCol(SYMBOL_PARENT), groupByParent = parentCol >= 0 && this.cols[parentCol].group;
    const rootCol = this.getFieldNameCol(SYMBOL_ROOT);
    let groupByRootOnly = this.groupingEnabled && rootCol >= 0 && this.cols[rootCol].group;
    for (const c of this.cols) if (c.group && c.fieldName !== SYMBOL_ROOT) groupByRootOnly = false;
    for (const s of this.symbols) {
      if (this.scope === "related" && rootSym(s).name !== this.relatedRoot) continue;
      if (!this.matchesFilter(s, s.name, m)) continue;
      if (this.excludeDNP && s.dnp) continue;
      if (!this.includeExcluded && s.excludeBom) continue;
      if (!this.groupingEnabled || (groupByParent && !isDerivedSym(s))) { this.rows.push({ items: [s], state: "NON_EXPANDABLE", itemNumber: 0 }); continue; }
      const row = this.rows.find((x) => this.groupMatch(s, x.items[0]));
      if (row) { row.items.push(s); row.state = "GROUP_COLLAPSED"; } else this.rows.push({ items: [s], state: "NON_EXPANDABLE", itemNumber: 0 });
    }
    if (groupByRootOnly) {
      const fam: DataRow<LibSym>[] = [];
      for (const row of this.rows) {
        const ri = row.items.findIndex((s) => !isDerivedSym(s));
        if (ri < 0) { for (const s of row.items) fam.push({ items: [s], state: "NON_EXPANDABLE", itemNumber: 0 }); continue; }
        [row.items[0], row.items[ri]] = [row.items[ri], row.items[0]];
        if (row.items.length > 1) row.state = "PARENT_COLLAPSED";
        fam.push(row);
      }
      this.rows = fam;
    }
    this.sort();
  }
  /**
   * ApplyData: the roots' power state first, then each symbol's attributes, keywords and fields (removing the user
   * fields whose columns are gone); `changed` gets the modified symbols, parents first (GetInheritanceDepth).
   */
  applyData(changed: (s: LibSym) => void): LibSym[] {
    const powerCol = this.getFieldNameCol(SYMBOL_IS_POWER), localCol = this.getFieldNameCol(SYMBOL_IS_LOCAL_POWER);
    const modified = new Set<LibSym>();
    for (const s of this.symbols) {
      if (isDerivedSym(s)) continue;
      let isPower = symIsPower(s), isLocal = symIsLocalPower(s);
      if (powerCol !== -1) { const v = this.stored(s, SYMBOL_IS_POWER); isPower = v.present && v.value === "1"; }
      if (localCol !== -1) { const v = this.stored(s, SYMBOL_IS_LOCAL_POWER); isLocal = v.present && v.value === "1"; }
      if (powerCol !== -1 && !isPower) isLocal = false; else if (isLocal) isPower = true;
      if (symIsPower(s) !== isPower || symIsLocalPower(s) !== isLocal) { s.power = isLocal ? "local" : isPower ? "global" : ""; modified.add(s); }
    }
    for (const s of this.symbols) {
      let mod = modified.has(s); const power = symIsPower(s);
      for (let i = 0; i < this.cols.length; i++) {
        const name = this.cols[i].fieldName, sv = this.stored(s, name);
        if (name === SYMBOL_NAME || name === SYMBOL_IS_POWER || name === SYMBOL_IS_LOCAL_POWER) continue;
        if (this.colIsAttribute(i)) { const nv = sv.present ? sv.value : "0"; if (this.attributeValue(s, name) !== nv) { this.setAttributeValue(s, name, nv); mod = true; } continue; }
        if (name === SYMBOL_KEYWORDS) { if (s.keywords !== sv.value) { s.keywords = sv.value; mod = true; } continue; }
        if (isGeneratedField(name)) continue;
        let dest = symField(s, name);
        if (!sv.present && dest) {
          if (dest.mandatory) { if (dest.name !== "Value" && dest.text) { dest.text = ""; mod = true; } }
          else if (!dest.private) { s.fields.splice(s.fields.indexOf(dest), 1); mod = true; }
          continue;
        }
        if (!dest && sv.present) { dest = { name, text: "", mandatory: false, private: false }; s.fields.push(dest); mod = true; }
        if (!dest) continue;
        if (dest.name === "Value" && dest.mandatory) { const nv = power ? s.name : sv.value; if (nv && dest.text !== nv) { dest.text = nv; mod = true; } }
        else if (dest.text !== sv.value) { dest.text = sv.value; mod = true; }
      }
      for (const f of [...s.fields]) { if (f.mandatory || f.private) continue; if (this.getFieldNameCol(f.name) === -1) { s.fields.splice(s.fields.indexOf(f), 1); mod = true; } }
      if (mod) modified.add(s);
    }
    const order = this.symbols.map((s, i) => ({ s, i, d: inheritanceDepth(s) })).sort((a, b) => a.d - b.d || a.i - b.i).map((x) => x.s);
    const out: LibSym[] = [];
    for (const s of order) { if (modified.has(s)) { changed(s); out.push(s); } this.acceptItem(s); }
    this.edited = false;
    return out;
  }
  /** ValidateReferences: the first symbol whose staged Reference FIELD_VALIDATOR refuses (a derived one may be empty). */
  validateReferences(unescape: (s: string) => string = (s) => s): { symbol: string; message: string } | null {
    for (const s of this.symbols) {
      const ref = this.stored(s, "Reference").value;
      if (isDerivedSym(s) && !ref) continue;
      const msg = fieldValidationError("REFERENCE", ref);
      if (msg) return { symbol: unescape(s.name), message: msg };
    }
    return null;
  }
  /** GetAttr's look (LIB_FIELDS_EDITOR_GRID_DATA_MODEL::GetAttr). */
  override look(r: number, c: number): CellLook {
    const items = this.rowItems(r), name = this.cols[c].fieldName;
    let resolved = this.cellUsesResolvedTextRenderer(r, c);
    for (const s of items) if (this.stored(s, name).value !== this.effective(s, name)) resolved = true;
    let rowModified = false, cellModified = false, cellEmpty = true, blankModified = false;
    const state = (s: LibSym) => { const live = this.liveValue(s, name), st = this.stored(s, name); return { live, st, modified: (live !== null) !== st.present || (live ?? "") !== st.value }; };
    for (const s of items) {
      const { live, st, modified } = state(s);
      if (modified) cellModified = true;
      const elementEmpty = !st.present || (live === null && !modified);
      if (!elementEmpty) cellEmpty = false;
      if (!st.value && modified) blankModified = true;
      if (!rowModified) rowModified = this.cols.some((col) => this.fieldIsModified(s, col.fieldName));
      if (cellModified && rowModified && !cellEmpty) break;
    }
    let bg: string | null = null;
    if (cellEmpty && !this.colIsAttribute(c)) {
      bg = COLOR.WINDOW;
      for (const s of items) {
        const { live, st, modified } = state(s); if (!modified) continue;
        if (!st.present) bg = live === null ? COLOR.WINDOW : !live ? COLOR.STRIPED_CLEARED_EMPTY_FIELD_LIGHT_GREEN : COLOR.STRIPED_CLEARED_NONEMPTY_FIELD_LIGHT_RED;
        else bg = !st.value ? COLOR.STRIPED_EDITED_EMPTY_FIELD_MUTED_GREEN : COLOR.STRIPED_EDITED_NONEMPTY_FIELD_MUTED_RED;
      }
    } else {
      if (rowModified) bg = COLOR.WINDOWFRAME;
      if (blankModified) bg = COLOR.EDITED_EMPTY_FIELD_BRIGHT_GREEN;
    }
    return { bold: cellModified, bg, striped: this.striped(r, c), resolved, tint: resolved && !rowModified, readOnly: this.isCellReadOnly(r, c) };
  }
}

// ---------------------------------------------------------------- the Footprint Editor's items
/** A library footprint as FOOTPRINT holds what the table reads and writes. */
export interface LibFp {
  key: string; name: string; lib: string;
  fields: LibField[]; keywords: string; libDescription: string;
  dnp: boolean; excludeBom: boolean; excludeSim: boolean; excludePos: boolean;
  layer: string;
}
export const FOOTPRINT_NAME = "${FOOTPRINT_NAME}", FOOTPRINT_KEYWORDS = "${FOOTPRINT_KEYWORDS}", FOOTPRINT_LIBRARY_DESCRIPTION = "${FOOTPRINT_LIBRARY_DESCRIPTION}";
const fpField = (f: LibFp, name: string): LibField | undefined => f.fields.find((x) => x.name === name);
/** FOOTPRINT::ResolveTextVar (no pads' nets in a library footprint). */
export function footprintResolveVar(f: LibFp, token: string, depth = 0): string | null {
  const shown = (x: LibField | undefined): string => (x ? (depth < 10 && isGeneratedValue(x.text) ? expandTextVars(x.text, (t) => footprintResolveVar(f, t, depth + 1)) : x.text) : "");
  switch (token) {
    case "REFERENCE": return shown(fpField(f, "Reference"));
    case "VALUE": return shown(fpField(f, "Value"));
    case "LAYER": return f.layer;
    case "FOOTPRINT_LIBRARY": return f.lib;
    case "FOOTPRINT_NAME": return f.name;
    case "EXCLUDE_FROM_BOM": return f.excludeBom ? "Excluded from BOM" : "";
    case "EXCLUDE_FROM_POS_FILES": return f.excludePos ? "Excluded from position files" : "";
    case "EXCLUDE_FROM_SIM": return f.excludeSim ? "Excluded from simulation" : "";
    case "DNP": return f.dnp ? "DNP" : "";
    default: { const x = fpField(f, token); return x ? shown(x) : null; }
  }
}
/** LIB_FOOTPRINT_FIELDS_EDITOR_GRID_DATA_MODEL over FOOTPRINT_FIELDS_EDITOR_GRID_DATA_MODEL */
export class LibFootprintFieldsModel extends FieldsTableModel<LibFp> {
  constructor(public footprints: LibFp[], private textVar: (token: string) => string | null = () => null) { super(); this.includeExcluded = true; }
  items(): LibFp[] { return this.footprints; }
  key(f: LibFp): string { return f.key; }
  identifier(f: LibFp): string { return f.name; }
  colIsItemIdentifier(c: number): boolean { return this.cols[c].fieldName === FOOTPRINT_NAME; }
  override fieldIsItemProperty(n: string): boolean { return n === FOOTPRINT_NAME || n === FOOTPRINT_KEYWORDS || n === FOOTPRINT_LIBRARY_DESCRIPTION || super.fieldIsItemProperty(n); }
  override colIsReadOnly(c: number): boolean { return super.colIsReadOnly(c) || this.colIsFootprint(c) || this.cols[c].fieldName === "${EXCLUDE_FROM_BOARD}"; }
  attributeValue(f: LibFp, n: string): string {
    const b = (v: boolean): string => (v ? "1" : "0");
    switch (n) { case "${DNP}": return b(f.dnp); case "${EXCLUDE_FROM_BOM}": return b(f.excludeBom); case "${EXCLUDE_FROM_SIM}": return b(f.excludeSim); case "${EXCLUDE_FROM_POS_FILES}": return b(f.excludePos); default: return "0"; }
  }
  liveValue(f: LibFp, n: string): string | null {
    if (n === FOOTPRINT_NAME) return f.name;
    if (n === FOOTPRINT_KEYWORDS) return f.keywords;
    if (n === FOOTPRINT_LIBRARY_DESCRIPTION) return f.libDescription;
    if (this.fieldIsAttribute(n)) return this.attributeValue(f, n);
    if (n === "Footprint") return `${f.lib}:${f.name}`;
    const x = fpField(f, n); if (x) return x.private ? null : x.text;
    if (isGeneratedField(n)) return n;
    return null;
  }
  resolvedLive(f: LibFp, n: string): string {
    const x = fpField(f, n); if (x) return x.private ? "" : footprintResolveVar(f, n) ?? x.text;
    if (isGeneratedField(n)) return expandTextVars(n, (t) => footprintResolveVar(f, t, 1));
    return "";
  }
  resolveVars(f: LibFp, text: string): string {
    return expandTextVars(text, (t) => {
      const tok = t === "VALUE" ? "Value" : t, m = this.store.get(f.key), st = m && m.get(tok);
      if (st && !isGeneratedField(tok)) { const c = this.getFieldNameCol(tok); if (!(c >= 0 && this.colIsItemIdentifier(c))) { if (st.present) return st.v ? st.v.value : ""; if (st.baselinePresent) return ""; } }
      const r = footprintResolveVar(f, t); return r !== null ? r : this.textVar(t);
    });
  }
  setValue(r: number, c: number, value: string): void {
    if (this.isCellReadOnly(r, c) || value === INDETERMINATE) return;
    for (const f of this.rows[r].items) this.setStored(f, this.cols[c].fieldName, value);
    this.edited = true;
  }
  rebuildRows(): void {
    if (!this.rebuildsEnabled) return;
    this.rows = []; const m = this.matcher();
    for (const f of this.footprints) {
      if (!this.matchesFilter(f, f.name, m)) continue;
      if (this.excludeDNP && f.dnp) continue;
      if (!this.includeExcluded && f.excludeBom) continue;
      if (!this.groupingEnabled) { this.rows.push({ items: [f], state: "NON_EXPANDABLE", itemNumber: 0 }); continue; }
      let hit = false;
      for (const row of this.rows) {
        if (this.unitMatch(f, row.items[0])) { hit = true; row.items.push(f); break; }
        if (this.groupMatch(f, row.items[0])) { hit = true; row.items.push(f); row.state = "GROUP_COLLAPSED"; break; }
      }
      if (!hit) this.rows.push({ items: [f], state: "NON_EXPANDABLE", itemNumber: 0 });
    }
    this.sort();
  }
  /**
   * applyDataToFootprint on a copy: the keywords and library description, then each staged field (attributes; a new
   * field is made hidden on the Fab layer of its side; never the Footprint or name columns), and the removed fields go.
   * Returns null when nothing changed.
   */
  changedCopy(f: LibFp): LibFp | null {
    const d: LibFp = { ...f, fields: f.fields.map((x) => ({ ...x })) }; let mod = false;
    const kw = this.stored(f, FOOTPRINT_KEYWORDS); if (kw.present && d.keywords !== kw.value) { d.keywords = kw.value; mod = true; }
    const ld = this.stored(f, FOOTPRINT_LIBRARY_DESCRIPTION); if (ld.present && d.libDescription !== ld.value) { d.libDescription = ld.value; mod = true; }
    for (const [name, value] of this.storedFields(f)) {
      if (this.fieldIsAttribute(name)) {
        const on = value === "1";
        if (name === "${DNP}" && d.dnp !== on) { d.dnp = on; mod = true; }
        else if (name === "${EXCLUDE_FROM_BOM}" && d.excludeBom !== on) { d.excludeBom = on; mod = true; }
        else if (name === "${EXCLUDE_FROM_SIM}" && d.excludeSim !== on) { d.excludeSim = on; mod = true; }
        else if (name === "${EXCLUDE_FROM_POS_FILES}" && d.excludePos !== on) { d.excludePos = on; mod = true; }
        continue;
      }
      if (this.fieldIsItemProperty(name) || isGeneratedField(name) || name === "Footprint") continue;
      const col = this.getFieldNameCol(name); if (col !== -1 && this.colIsItemIdentifier(col)) continue;
      let dest = fpField(d, name);
      if (dest && dest.private) { if (!value) continue; dest.private = false; mod = true; }
      if (!dest) { dest = { name, text: "", mandatory: false, private: false }; d.fields.push(dest); mod = true; }
      if (dest.text !== value) { dest.text = value; mod = true; }
    }
    for (let i = d.fields.length - 1; i >= 0; i--) { const x = d.fields[i]; if (x.mandatory || x.private) continue; if (this.storedRemoved(f, x.name)) { d.fields.splice(i, 1); mod = true; } }
    return mod ? d : null;
  }
  /** ApplyData: each changed footprint is handed to `save` (SaveFootprintInLibrary); a refusal stops there. */
  async applyData(save: (changed: LibFp, original: LibFp) => Promise<boolean>): Promise<boolean> {
    let all = true;
    for (let i = 0; i < this.footprints.length; i++) {
      const f = this.footprints[i], d = this.changedCopy(f);
      if (!d) { this.acceptItem(f); continue; }
      if (!(await save(d, f))) { all = false; break; }
      Object.assign(f, d); this.acceptItem(f);
    }
    this.updateEditedState();
    return all;
  }
  override look(r: number, c: number): CellLook {
    const resolved = this.cellUsesResolvedTextRenderer(r, c);
    return { bold: false, bg: null, striped: this.striped(r, c), resolved, tint: resolved, readOnly: this.isCellReadOnly(r, c) };
  }
}

// ---------------------------------------------------------------- presets (getBuiltInBomPresets)
const F = (name: string, label: string, show: boolean, group_by: boolean): BomField => ({ name, label, show, group_by });
/** DIALOG_LIB_FIELDS_TABLE / DIALOG_LIB_FOOTPRINT_FIELDS_TABLE ::getBuiltInBomPresets: BOM_PRESET::BuiltInPresets with
 *  the Reference column turned into the name column, and their own Default Editing. */
export function libBuiltInPresets(kind: "symbol" | "footprint"): BomPreset[] {
  const nameField = kind === "symbol" ? SYMBOL_NAME : FOOTPRINT_NAME, nameLabel = kind === "symbol" ? "Symbol Name" : "Footprint Name";
  const keywords = kind === "symbol" ? SYMBOL_KEYWORDS : FOOTPRINT_KEYWORDS;
  return BOM_PRESETS.map((p0) => {
    const p: BomPreset = { ...p0, readOnly: true, fields_ordered: p0.fields_ordered.map((f) => (f.name === "Reference" ? F(nameField, nameLabel, f.show, false) : { ...f })) };
    if (p.sort_field === "Reference") p.sort_field = nameField;
    if (p.name === "Default Editing") {
      p.group_symbols = false;
      p.fields_ordered = [F(nameField, nameLabel, true, false),
        ...(kind === "symbol" ? [F(SYMBOL_PARENT, "Parent Symbol", false, false), F(SYMBOL_ROOT, "Root Symbol", false, false)] : []),
        F("Reference", "Reference", false, false), F("Value", "Value", true, false), F("Footprint", "Footprint", true, false), F("Datasheet", "Datasheet", true, false), F("Description", "Description", false, false),
        F(keywords, "Keywords", true, false), F("${EXCLUDE_FROM_BOM}", "Exclude From BOM", true, false), F("${EXCLUDE_FROM_SIM}", "Exclude From Simulation", true, false),
        F("${EXCLUDE_FROM_BOARD}", "Exclude From Board", true, false), F("${EXCLUDE_FROM_POS_FILES}", "Exclude From Position Files", true, false),
        ...(kind === "symbol" ? [F(SYMBOL_IS_POWER, "Power Symbol", true, false), F(SYMBOL_IS_LOCAL_POWER, "Local Power Symbol", true, false)] : [])];
    }
    return p;
  });
}
/** DIALOG_*::LoadFieldNames: the view-control rows (field, label, show, group by) in KiCad's order; `user` are the
 *  items' non-mandatory, non-private field names (a std::set: sorted, case-sensitive), `templates` the global
 *  template field names. */
export function libFieldNames(kind: "symbol" | "footprint", user: Iterable<string>, templates: string[]): BomField[] {
  const out: BomField[] = [];
  const add = (name: string, label: string, show: boolean) => { if (!out.some((f) => dup(f.name, name))) out.push(F(name, label, show, false)); };
  if (kind === "symbol") { add(SYMBOL_NAME, "Symbol Name", true); add(SYMBOL_PARENT, "Parent Symbol", false); add(SYMBOL_ROOT, "Root Symbol", false); }
  else add(FOOTPRINT_NAME, "Footprint Name", true);
  add("Reference", "Reference", false); add("Value", "Value", true); add("Footprint", "Footprint", true); add("Datasheet", "Datasheet", true); add("Description", "Description", false);
  add(kind === "symbol" ? SYMBOL_KEYWORDS : FOOTPRINT_KEYWORDS, "Keywords", true);
  add("${EXCLUDE_FROM_BOM}", "Exclude From BOM", true); add("${EXCLUDE_FROM_SIM}", "Exclude From Simulation", true);
  add("${EXCLUDE_FROM_BOARD}", "Exclude From Board", true); add("${EXCLUDE_FROM_POS_FILES}", "Exclude From Position Files", true);
  if (kind === "symbol") { add(SYMBOL_IS_POWER, "Power Symbol", true); add(SYMBOL_IS_LOCAL_POWER, "Local Power Symbol", true); }
  const names = [...new Set(user)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const n of names) add(n, generatedFieldDisplayName(n), true);
  for (const t of templates) if (!names.includes(t)) add(t, generatedFieldDisplayName(t), false);
  return out;
}
/** syncBomPresetSelection's comparison: the simple settings, the sort field, then the shown or grouped fields. */
export function presetMatches(p: BomPreset, cur: BomPreset): boolean {
  if (!(p.sort_asc === cur.sort_asc && p.filter_string === cur.filter_string && (p.filter_scope || "reference") === (cur.filter_scope || "reference") && p.group_symbols === cur.group_symbols && p.exclude_dnp === cur.exclude_dnp && p.include_excluded_from_bom === cur.include_excluded_from_bom)) return false;
  if (p.sort_field !== cur.sort_field) return false;
  const pick = (fs: BomField[]) => fs.filter((f) => f.show || f.group_by).map((f) => [f.name, f.label, f.show, f.group_by].join("\u0000"));
  return JSON.stringify(pick(p.fields_ordered)) === JSON.stringify(pick(cur.fields_ordered));
}
/** The symbol tree conditions of the order-300 rows (SYMBOL_EDITOR_CONTROL::Init): relatedSymbolSelectedCondition is a
 *  derived symbol, or one that has derived symbols (LIB_SYMBOL_LIBRARY_MANAGER::HasDerivedSymbols). */
export function hasRelatedSymbols(name: string, parentOf: Map<string, string>): boolean {
  if (parentOf.get(name)) return true;
  for (const p of parentOf.values()) if (p === name) return true;
  return false;
}
