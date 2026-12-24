// dialogs/sch-items.ts — eeschema's item property dialogs and SCH_EDIT_TOOL::Properties' choice among them.
//
//   DIALOG_LABEL_PROPERTIES     labels, global / hierarchical / directive labels (also the creation dialog of the
//                               label tools, with the "Multiple label input" list)
//   DIALOG_TEXT_PROPERTIES      text and text boxes (also their creation dialog)
//   DIALOG_FIELD_PROPERTIES     a symbol, sheet or label field ("Edit Reference Designator Field", "Edit 'MPN' Field")
//   DIALOG_LINE_PROPERTIES      graphic lines, several at once
//   DIALOG_WIRE_BUS_PROPERTIES  wires, buses, bus entries and junctions, several at once
//   DIALOG_JUNCTION_PROPS       junctions, several at once
//   DIALOG_SHAPE_PROPERTIES     rectangles, circles, arcs, curves, polygons and rule areas
//   DIALOG_IMAGE_PROPERTIES     bitmaps
//
// kicad-dialogs.js asks KDialogs.schItemDialog / schFieldDialog first (openItem / openNew / openField), so the
// double-click, E and the tools' creation paths all reach these.  The document edits are in sch-items-logic.ts.
import { bitmapButton } from "../../../shared/components/kicon-dom";
import { schGroupPropertiesForSelection } from "./groups";
import { trapTab } from "../tools/kicad-dialogs/shell";
import { schTableDialog } from "../editor/tabledialogs";
import { keyName } from "../../../shared/keys";
import { syntaxHelp } from "../editor/syntax-help";
import { refImageDialog } from "../editor/pcbdialogs/refimage";
import { E, appState, toast, toolCtx } from "./editor";
import { KD, popupMenu, checkbox, confirmBox, h, select, textInput } from "./dom";
import { comboBox } from "../../../shared/components/kcombo";
import { loadSheets, pageNumbersAndNames } from "../editor/panels/hierarchy";
import { colorPicker, type RGBA } from "../editor/pcbdialogs/color-picker";
import { facesUsed, fontPicker, type FontPickerEl } from "./font-picker";
import * as L from "./sch-items-logic";
import * as HLB from "../canvas/hidden-labels";
import { commitWithOtherUnits } from "./sync-units";
import { HL, currentInstance as currentInstanceOf, netMap, suffixRefEditing } from "../editor/schnets";
import { fmtLen, parseLen, unitName } from "../editor/pcbdialogs/ui";
import { openSheetProperties, openSymbolProperties, setSymbolUnitHere, sheetPathNow, symbolUnits, unitLetter } from "./sch-symbol-sheet";
import { chooserFilters } from "../library/fpchoice";
import { openPageSettings } from "./page-settings";
import { datasheetButton, docFiles, footprintButton, projectVars, sheetFileButton } from "./browse-cells";
import { isURL, resolveUriVars, type FpChooserFilters } from "../library/fpchoice";
import type { GridCellButton } from "./dom";
import { sheetFileEntry } from "./sync-pins";
import { readDoc } from "./project";
import { itemColorsOverriddenNotice } from "./prefs";
import { textVarAutocompleter } from "../editor/pcbdialogs/xref";
import type { SimFile } from "./sim-model";
import { expandSpiceIncludes } from "./sim-model-logic";
import { embeddedModelFiles, projectModelFiles } from "./sim-files";
import { builtinLibrary } from "../sim/builtin-libs";

type Ctx = ToolCtx & { doc: KDoc };
interface ItemOpts { onCreate?(node: SNode, more?: SNode[]): boolean | void; cancel?(): void; title?: string; label?: string; generic?: boolean; isNew?: boolean; symbolEditor?: SymEditorTextOpts; pinMapPage?: boolean; carried?(node: SNode): void }
/** DIALOG_TEXT_PROPERTIES in the Symbol Editor (m_isSymbolEditor): no hyperlink, syntax help or simulation exclusion; Private
 *  to symbol editor and Common to all units / body styles instead, and the result goes back to the editor. */
export interface SymEditorTextOpts {
  private: boolean; multiUnit: boolean; allUnits: boolean; multiBody: boolean; allBodies: boolean;
  apply(node: SNode, o: { private: boolean; allUnits: boolean; allBodies: boolean }): void;
}
interface SchHelpers { autoplaceNode(doc: KDoc, item: KItem, opts?: unknown): SNode | null; selectedItems(ctx: ToolCtx): KItem[]; isPowerSymbol(doc: KDoc, libId: string): boolean }
const schH = (): SchHelpers | null => { const m = CollabTools.sch; return m && m._ ? m._ as unknown as SchHelpers : null; };

export type Swatch = ReturnType<typeof swatch>;
// ---------------------------------------------------------------- shared widgets
/** A modal message with one OK button (DisplayError / DisplayInfoMessage), on top of the open dialog. */
export function messageBox(message: string, title = "Error"): Promise<void> {
  return new Promise((resolve) => {
    const done = () => { ov.remove(); resolve(); };
    const ok = h("button", { class: "btn primary", onclick: done }, "OK");
    const dlg = h("div", { class: "kd-dialog", style: "width:380px;min-width:0" }, h("div", { class: "kd-title" }, h("span", null, title)), h("div", { class: "kd-body" }, h("p", { id: "kd-msgbox-text", style: "margin:4px 0;white-space:pre-wrap" }, message)), h("div", { class: "kd-foot" }, h("span", { class: "spacer" }), ok));
    const ov = h("div", { class: "kd-overlay kd-prompt kd-msgbox", style: "z-index:80" }, dlg);
    ov.addEventListener("keydown", (ev) => { ev.stopPropagation(); if (ev.key === "Tab") trapTab(ev, ov); if (ev.key === "Enter" || ev.key === "Escape") { ev.preventDefault(); done(); } });
    document.body.append(ov); ok.focus();
  });
}
/** COLOR_SWATCH: the colour or the checkered "unspecified"; a click opens DIALOG_COLOR_PICKER (opacity allowed, the
 *  default UNSPECIFIED, so its "Clear Color" button resets it). */
export function swatch(initial: L.Color, id: string, onPick?: (c: L.Color) => void, disabled = false): { el: HTMLElement; get(): L.Color; set(c: L.Color): void; enable(on: boolean): void; pick(): void } {
  let color: L.Color = initial;
  const face = h("span", { style: "display:inline-block;width:26px;height:16px;border:1px solid var(--line);border-radius:2px;vertical-align:middle" });
  const paint = (): void => { face.style.background = color ? `rgba(${color[0]},${color[1]},${color[2]},${color[3]})` : "repeating-conic-gradient(var(--ink-3) 0 25%, var(--panel) 0 50%) 0 0 / 8px 8px"; face.title = color ? L.colorToHex(color) : "Unspecified"; };
  const btn = h("button", { type: "button", class: "btn", id, style: "padding:1px 4px;position:relative", title: "Choose color", disabled, onclick: () => {
    colorPicker(swatchToRgba(color), true, (c) => { color = rgbaToSwatch(c); paint(); if (onPick) onPick(color); }, null);
  } }, face);
  paint();
  return { el: h("span", { style: "display:inline-flex;gap:2px;align-items:center", "data-swatch": id }, btn), get: () => color, set: (c) => { color = c; paint(); }, enable: (on) => { btn.disabled = !on; },
    // COLOR_SWATCH::GetNewSwatchColor: open the picker on the current colour
    pick: () => { if (!btn.disabled) btn.click(); } };
}
/** L.Color (0-255 channels, alpha 0-1, null for UNSPECIFIED) ↔ the picker's COLOR4D (0-1 channels); a fully transparent
 *  colour is UNSPECIFIED, as COLOR4D::UNSPECIFIED is (0, 0, 0, 0). */
export const swatchToRgba = (c: L.Color): RGBA | null => (c ? { r: c[0] / 255, g: c[1] / 255, b: c[2] / 255, a: c[3] } : null);
export const rgbaToSwatch = (c: RGBA): L.Color => (c.r === 0 && c.g === 0 && c.b === 0 && c.a === 0 ? null : [Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255), Math.round(c.a * 1000) / 1000]);
/** Faces a grid's font column offers: the stroke font and the faces the sheet already uses (the dialogs' own font
 *  choice, font-picker.ts, adds every Google Font). */
export function fontFaces(doc: KDoc | null): string[] { return [L.KICAD_FONT, ...facesUsed(doc)]; }
/** A BITMAP_BUTTON toggle (bold / italic / alignment); `group` makes it a radio among its siblings. */
/** BITMAP_BUTTON (IsToggle / SetIsRadioButton when it has a data-group): KiCad's `icon` from the icon pack. */
function toggle(icon: string, title: string, on: boolean, id: string): HTMLButtonElement {
  const b = bitmapButton(icon, title, null, { id, flat: true, cls: "kd-tog" + (on ? " on" : "") }); b.setAttribute("aria-pressed", on ? "true" : "false");
  b.addEventListener("click", () => { if (b.dataset.group) { for (const s of Array.from(b.parentElement ? b.parentElement.querySelectorAll(`[data-group="${b.dataset.group}"]`) : [])) { s.classList.remove("on"); s.setAttribute("aria-pressed", "false"); } b.classList.add("on"); b.setAttribute("aria-pressed", "true"); } else { const now = !b.classList.contains("on"); b.classList.toggle("on", now); b.setAttribute("aria-pressed", now ? "true" : "false"); } });
  return b;
}
/** SetInitialFocus: a dialog opened by a click keeps its first control focused once the click's pointerup lands. */
function initialFocus(el: HTMLInputElement | HTMLTextAreaElement | null, sel?: (el: HTMLInputElement) => void): void {
  if (!el) return;
  let first = !!sel;   // a custom selection is made once even when the box already has the focus (the shell selected it all)
  const f = (): void => { const act = document.activeElement as HTMLElement | null; if (document.contains(el) && (act !== el || first) && !(act && act.closest && act.closest(".kd-font-pop")) && !(act && act.closest && act.closest(".kd-dialog") && act.closest(".kd-dialog") !== el.closest(".kd-dialog"))) { first = false; el.focus(); if (sel) sel(el as HTMLInputElement); else el.select(); } };
  setTimeout(f, 0);
  const up = (): void => { setTimeout(f, 0); };
  window.addEventListener("pointerup", up, { once: true, capture: true });
  setTimeout(() => window.removeEventListener("pointerup", up, { capture: true }), 1500);
}
const isOn = (b: HTMLElement): boolean => b.classList.contains("on");
/** KIUI::SelectReferenceNumber on a text box: only the number (or the '?'s) of a reference designator. */
export function selectReferenceNumber(el: HTMLInputElement): void {
  const r = L.referenceNumberRange(el.value);
  if (r) el.setSelectionRange(r[0], r[1]); else el.select();
}
/** Schematic Setup > Formatting as the .kicad_pro holds it (schematic.drawing). */
function drawingSettings(): Record<string, unknown> {
  try { const j = E.proSettings ? JSON.parse(E.proSettings) as { schematic?: { drawing?: Record<string, unknown> } } : null; return (j && j.schematic && j.schematic.drawing) || {}; } catch { return {}; }
}
/** m_Drawing.default_line_thickness (mils) as a length: what a border ticked on with no width takes. */
export function defaultLineThickness(): number { const m = Number(drawingSettings().default_line_thickness); return L.r4((Number.isFinite(m) && m > 0 ? m : 6) * 0.0254); }
const INTERSHEET_NOTICE = "Intersheet reference visibility is controlled globally from Schematic Setup > General > Formatting";
/** UNIT_BINDER::Validate( 0.01, 1000.0, EDA_UNITS::MM ) on a text size / pin length box: the message, or null. */
const sizeError = (label: string, v: number | undefined): string | null => L.rangeError(label, v, 0.01, 1000, (mm) => `${fmtLen(mm)} ${unitName()}`);
/** The message, then the box selected and focused (UNIT_BINDER's DELAY_FOCUS). */
function sizeInvalid(label: string, box: HTMLInputElement | null, v: number | undefined): boolean {
  const err = sizeError(label, v); if (!err) return false;
  void messageBox(err).then(() => { if (box && document.contains(box)) { box.focus(); box.select(); } });
  return true;
}
/**
 * SCHEMATIC::ConvertKIIDsToRefs / ConvertRefsToKIIDs for the dialogs: every symbol instance of the hierarchy with its
 * reference on that sheet path (GetRef( path, true ): the sheet's reference suffix and, for a multi-unit part, the unit).
 */
export function schXref(doc: KDoc): { toRefs(t: string): string; toKiids(t: string): string; find(ref: string): L.XrefSymbol | null } {
  let list: L.XrefSymbol[] | null = null;
  const build = (): L.XrefSymbol[] => {
    const out: L.XrefSymbol[] = [], c = netMap(), H = schH(), here = sheetPathNow(doc);
    const add = (d: KDoc, path: string, suffix: string): void => {
      for (const it of d.items.values()) {
        if (it.kind !== "symbol") continue;
        const u = L.kid(it.node, "uuid"), lib = L.kid(it.node, "lib_id"); if (!u) continue;
        const e = L.instanceEntry(it.node, path, here.project), er = e && L.kid(e, "reference"), eu = e && L.kid(e, "unit");
        const rp = L.kids(it.node, "property").find((p) => L.fieldName(p) === "Reference");
        let ref = er ? L.str(er[1]) : rp ? L.fieldValue(rp) : "";
        if (suffix && !ref.endsWith("?")) ref += suffix;
        let units = 1; try { units = symbolUnits(d, it.node).count; } catch { units = 1; }
        if (units > 1) { const un = L.kid(it.node, "unit"); ref += unitLetter(eu ? L.num(eu[1], 1) : un ? L.num(un[1], 1) : 1); }
        out.push({ path: path + "/" + L.str(u[1]), uuid: L.str(u[1]), ref, power: !!(H && lib && H.isPowerSymbol(d, L.str(lib[1]))) });
      }
    };
    if (c && c.instances.length) {
      for (const inst of c.instances) {
        const d = c.docs.get(inst.file); if (!d) continue;
        let suffix = "";
        for (const id of inst.uuidPath.slice(1)) for (const sd of c.docs.values()) { const sh = sd.items.get(id); if (sh && sh.kind === "sheet") { const p = L.kids(sh.node, "property").find((q) => L.fieldName(q) === "Reference Suffix"); if (p) suffix += L.fieldValue(p); break; } }
        add(d, "/" + inst.uuidPath.join("/"), suffix);
      }
    } else add(doc, here.path || "", "");
    return out;
  };
  const get = (): L.XrefSymbol[] => list || (list = build());
  return { find: (ref: string) => get().find((x) => !x.power && x.ref === ref) || null, toRefs: (t) => (t && t.includes("${") ? L.schKiidsToRefs(t, get()) : t), toKiids: (t) => (t && t.includes("${") ? L.schRefsToKiids(t, get()) : t) };
}
function radioGroup(name: string, opts: [string, string][], value: string, onPick?: (v: string) => void, columns = 2): HTMLElement {
  const box = h("div", { style: `display:grid;grid-template-columns:repeat(${columns},max-content);gap:3px 18px` });
  for (const [v, label] of opts) {
    const r = h("input", { type: "radio", name, value: v, checked: v === value, id: name + "-" + v, style: "width:auto;margin:0" });
    if (onPick) r.addEventListener("change", () => { if ((r as HTMLInputElement).checked) onPick(v); });
    box.append(h("label", { class: "kd-chk" }, r, label));
  }
  return box;
}
const radioValue = (root: HTMLElement, name: string): string => { const r = root.querySelector(`input[name="${name}"]:checked`) as HTMLInputElement | null; return r ? r.value : ""; };
/** A UNIT_BINDER text box: shows the length in the user's units; read back with lenValue. */
function lenBox(mm: number | undefined, id: string, width = 90): HTMLInputElement {
  const i = textInput(mm === undefined ? "" : fmtLen(mm), undefined, { id, style: `width:${width}px` });
  i.addEventListener("change", () => { const v = parseLen(i.value); if (Number.isFinite(v)) i.value = fmtLen(v); });
  return i;
}
/** include/widgets/ui_common.h INDETERMINATE_ACTION: what a value box shows when the selected items differ. */
const INDETERMINATE_ACTION = "-- leave unchanged --";
const lenValue = (i: HTMLInputElement): number | undefined => { const t = i.value.trim(); if (!t) return undefined; const v = parseLen(t); return Number.isFinite(v) ? v : undefined; };
const units = () => h("span", { class: "kd-note" }, unitName());
const ensureCss = (() => { let done = false; return () => { if (done) return; done = true; document.head.append(h("style", { id: "kd-schitems-css" }, `
.kd-tog.on { background: var(--on, var(--sel-soft)); border-color: var(--on-line, var(--sel)); }
.kd-fmt { display: grid; grid-template-columns: max-content auto max-content; gap: 5px 8px; align-items: center; }
.kd-sep { display: inline-block; width: 1px; height: 18px; background: var(--line); margin: 0 4px; vertical-align: middle; }
.kd-help { font-size: 12px; color: var(--ink-2); }
.kd-help code { background: var(--panel); padding: 0 3px; border-radius: 2px; }
`)); }; })();
const commitItem = (ctx: Ctx, item: KItem, node: SNode, label: string): void => {
  if (JSON.stringify(node) === JSON.stringify(item.node)) return;
  ctx.commit([KiCadCanvas.replaceChange(ctx.doc, Object.assign({}, item, { node, geom: [], bbox: null }) as KItem)], label);
};

// ---------------------------------------------------------------- text variable autocompletion (SCINTILLA_TRICKS)
/** The sheet symbols from the top sheet down to the sheet on screen (the chain SCH_SHEET::GetContextualTextVars walks). */
function sheetChain(): SNode[] {
  const c = netMap(), here = c ? currentInstanceOf(c) : null, out: SNode[] = []; if (!c || !here) return out;
  for (const id of here.uuidPath.slice(1)) for (const d of c.docs.values()) { const it = d.items.get(id); if (it && it.kind === "sheet") { out.push(it.node); break; } }
  return out;
}
/** The node of the non-power symbol whose reference (GetRef( path, true )) is `ref`, anywhere in the hierarchy. */
function symbolByRef(doc: KDoc, ref: string): SNode | null {
  const hit = schXref(doc).find(ref); if (!hit) return null;
  const c = netMap(); const docs: KDoc[] = c ? Array.from(c.docs.values()) : [doc]; if (!docs.includes(doc)) docs.push(doc);
  for (const d of docs) for (const it of d.items.values()) if (it.kind === "symbol") { const u = L.kid(it.node, "uuid"); if (u && L.str(u[1]) === hit.uuid) return it.node; }
  return null;
}
/** Sim.Library texts read for the field dialog's "${OP:" list, by path (null: unreadable). */
const opLibraries = new Map<string, string | null>();
/** The symbol's library symbol (lib_name, else lib_id). */
function libSymbolOf(doc: KDoc, node: SNode): SNode | null {
  const li = L.kid(node, "lib_name") || L.kid(node, "lib_id"); return li ? (KiCadCanvas.resolveLib(doc, L.str(li[1])) as SNode | null) : null;
}
/** SCH_FIELD::OnScintillaCharAdded after "${OP:" (L.simModelPorts), with the Sim.Library loadOpLibrary read. */
export function opPortNames(doc: KDoc, sym: KItem): string[] {
  return L.simModelPorts(sym.node, libSymbolOf(doc, sym.node), (p) => opLibraries.get(p) ?? null);
}
/** Reads the symbol's Sim.Library (the built-in libraries, the project's model files and the embedded ones) for opPortNames. */
function loadOpLibrary(doc: KDoc, sym: KItem): void {
  const p = L.simLibraryPath(sym.node, libSymbolOf(doc, sym.node)); if (!p || opLibraries.has(p)) return;
  const ef = (doc as KDoc & { embeddedFiles?: SNode | null }).embeddedFiles;
  const files = [...projectModelFiles((appState.project && appState.project.docs) || []), ...embeddedModelFiles([ef ? (["kicad_sch", ef] as unknown as SNode) : null, libSymbolOf(doc, sym.node)])];
  const norm = (x: string): string => x.replace(/\\/g, "/").replace(/^\$\{KIPRJMOD\}\//, "").replace(/^\.\//, "");
  const find = (x: string): SimFile | null => files.find((f) => norm(f.path) === norm(x)) || files.find((f) => norm(x).endsWith("/" + norm(f.path))) || null;
  void (async (): Promise<void> => {
    let text: string | null = builtinLibrary(p);
    try { if (text === null) { const f = find(p); text = f ? await f.load() : null; } } catch (e) { text = null; }
    if (text !== null && !/\.ibs$/i.test(p)) text = await expandSpiceIncludes(text, p, async (cands) => { for (const c of cands) { const g = find(c); if (g) { try { const t = await g.load(); if (t !== null) return t; } catch (e) { /* the next one */ } } } return null; }, []);
    opLibraries.set(p, text);
  })();
}
/**
 * getContextualTextVars of the text, text box and table dialogs: after "${REF:" the variables of that symbol, else
 * those of the sheet on screen.  `parent` (SCH_FIELD::OnScintillaCharAdded): a field also offers its parent's own
 * variables and the project's text variables.
 */
export function contextualTextVars(doc: KDoc, xref: string, parent?: KItem | null): string[] {
  const pv = Object.keys(projectVars() || {});
  if (xref === "OP" && parent) return parent.kind === "symbol" ? opPortNames(doc, parent) : [];
  if (xref) { const n = symbolByRef(doc, xref); return n ? L.symbolTextVars(n) : []; }
  if (!parent) return L.sheetTextVars(sheetChain(), pv);
  const out: string[] = [];
  if (parent.kind === "symbol") out.push(...L.symbolTextVars(parent.node), ...L.sheetTextVars(sheetChain(), pv));
  else if (parent.kind === "sheet") out.push(...L.sheetTextVars([...sheetChain(), parent.node], pv));
  else if (L.LABEL_KINDS.has(parent.kind)) out.push(...L.labelTextVars(parent.kind, parent.node));
  out.push(...pv);
  return out;
}
/**
 * DoTextVarAutocomplete on a text box: each character typed after "${" (or "${REF:") shows the variable names that
 * contain what was typed; Up / Down move, Enter or Tab (or a click) put the name in place of the typed part, Escape
 * closes the list.
 */
export function textVarAutocomplete(input: HTMLInputElement | HTMLTextAreaElement, getTokens: (xref: string) => string[]): void {
  let pop: HTMLElement | null = null, list: string[] = [], cur = 0, from = 0;
  const close = (): void => { if (pop) { pop.remove(); pop = null; } };
  const mark = (): void => { if (!pop) return; Array.from(pop.children).forEach((r, i) => { r.classList.toggle("on", i === cur); if (i === cur) (r as HTMLElement).scrollIntoView({ block: "nearest" }); }); };
  const take = (i: number): void => {
    const t = list[i]; if (t === undefined) { close(); return; }
    const pos = input.selectionStart ?? input.value.length;
    input.value = input.value.slice(0, from) + t + input.value.slice(pos);
    const at = from + t.length; input.setSelectionRange(at, at); close();
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const show = (): void => {
    const pos = input.selectionStart ?? input.value.length, cx = L.textVarContext(input.value, pos);
    const found = cx ? L.autocompleteMatches(cx.partial, getTokens(cx.xref)) : [];
    if (!cx || !found.length) { close(); return; }
    list = found; cur = 0; from = cx.start;
    if (!pop) {
      pop = h("div", { class: "ksel-pop kd-textvar-pop", role: "listbox", "data-popup-open": "", style: "position:fixed;z-index:90;max-height:180px;overflow:auto;min-width:160px" });
      const p = pop;
      p.addEventListener("pointerdown", (ev) => ev.preventDefault());   // the text keeps the keyboard focus
      p.addEventListener("click", (ev) => { const r = (ev.target as HTMLElement).closest(".ksel-opt") as HTMLElement | null; if (r) take(Number(r.dataset.i)); });
      document.body.append(p);
    }
    pop.replaceChildren(...list.map((t, i) => h("div", { class: "ksel-opt", role: "option", "data-i": String(i) }, t)));
    const r = input.getBoundingClientRect(); pop.style.left = r.left + "px"; pop.style.top = Math.min(r.bottom + 2, window.innerHeight - 190) + "px";
    mark();
  };
  let taking = false;
  input.addEventListener("input", (ev) => { if (taking) return; const it = (ev as InputEvent).inputType; if (it && !it.startsWith("insert")) { close(); return; } if (!(ev as InputEvent).inputType) return; show(); });
  input.addEventListener("keydown", (ev) => {
    if (!pop) return;
    const k = (ev as KeyboardEvent).key;
    if (k === "ArrowDown" || k === "ArrowUp") { ev.preventDefault(); ev.stopPropagation(); cur = (cur + (k === "ArrowDown" ? 1 : list.length - 1)) % list.length; mark(); }
    else if (k === "Enter" || k === "Tab") { ev.preventDefault(); ev.stopPropagation(); taking = true; try { take(cur); } finally { taking = false; } }
    else if (k === "Escape") { ev.preventDefault(); ev.stopPropagation(); close(); }
  });
  input.addEventListener("blur", () => setTimeout(close, 0));
}
// the board's dialogs complete their text variables with the same list (editor/pcbdialogs/xref.ts)
textVarAutocompleter.fn = textVarAutocomplete;

// ---------------------------------------------------------------- the fields grid (FIELDS_GRID_TABLE)
interface GRow extends L.FieldRow { sizeT: string; xT: string; yT: string; hT: string; vT: string; orientT: string; colorT: string }
const toG = (r: L.FieldRow): GRow => Object.assign(r, { sizeT: fmtLen(r.size), xT: fmtLen(r.x), yT: fmtLen(r.y), hT: r.h, vT: r.v, orientT: r.orient === 90 ? "Vertical" : "Horizontal", colorT: r.color ? L.colorToHex(r.color) : "" });
function fromG(r: GRow): L.FieldRow {
  const len = (t: string, d: number): number => { const v = parseLen(t); return Number.isFinite(v) ? v : d; };
  r.size = Math.max(0.01, len(r.sizeT, r.size)); r.x = len(r.xT, r.x); r.y = len(r.yT, r.y);
  r.h = r.hT as L.HAlign; r.v = r.vT as L.VAlign; r.orient = r.orientT === "Vertical" ? 90 : 0;
  r.color = r.colorT.trim() ? (L.hexToColor(r.colorT, r.color ? r.color[3] : 1) || r.color) : null;
  return r;
}
/** The grid with its Add field / Delete field / Move up / Move down buttons.  -> rows() for TransferDataFromWindow */
/** FIELDS_GRID_TABLE::GetAttr's value editors: a symbol's Footprint gets GRID_CELL_FPID_EDITOR (with the symbol's
 *  chooser filters; read-only on a power symbol, `footprint` given only for a symbol), a sheet's Sheetfile
 *  GRID_CELL_PATH_EDITOR (`sheetFiles`), and GRID_CELL_URL_EDITOR goes to the Datasheet and to every other field whose
 *  value is a link (SCH_FIELD::HasHypertext, which an intersheet references field always has) or whose template field
 *  name is flagged URL.  `files` is the embedded-files stack a kicad-embed:// link opens from (the schematic's by
 *  default). */
export interface FieldsGridBrowse { footprint?(): FpChooserFilters | null; footprintReadOnly?: boolean; files?(): (SNode | null)[]; sheetFiles?(): { path: string; here: string }[] }
/** The template field names flagged URL (SCHEMATIC_SETTINGS m_TemplateFieldNames, .kicad_pro schematic.drawing.field_names). */
function urlTemplateNames(): Set<string> {
  try {
    const j = E.proSettings ? JSON.parse(E.proSettings) as { schematic?: { drawing?: { field_names?: { name?: unknown; url?: unknown }[] } } } : null;
    const list = j && j.schematic && j.schematic.drawing && j.schematic.drawing.field_names;
    return new Set(Array.isArray(list) ? list.filter((f) => f && f.url === true).map((f) => String(f.name)) : []);
  } catch { return new Set(); }
}
export interface FieldsGridOpts {
  readOnly?: boolean; doc: KDoc | null; newName?(rows: L.FieldRow[]): string; height?: number; shown?: number[]; browse?: FieldsGridBrowse;
  /** OnAddField: the row "Add field" appends (else a shown row named by newName). */
  addRow?(rows: L.FieldRow[]): L.FieldRow;
  /** The parent's untranslated mandatory field names (FieldNamesAreDuplicates folds their case). */
  mandatoryNames?: string[];
  /** A row that neither moves nor lets another row past it, besides the mandatory ones (a sheet's Reference Suffix). */
  pinned?(row: L.FieldRow): boolean;
  /** OnDeleteField's further refusals: a message for a row that cannot be deleted. */
  cannotRemove?(row: L.FieldRow): string | null;
  /** The Name column's shown text and the stored name of what was typed there (a label's fields). */
  displayName?: { show(name: string): string; store(shown: string): string };
  /** OnGridMotion: a row's tooltip. */
  rowTitle?(row: L.FieldRow): string;
}
export function fieldsGrid(host: HTMLElement, rows0: L.FieldRow[], opts: FieldsGridOpts): { rows(): L.FieldRow[]; setRows(rows: L.FieldRow[]): void } {
  const rows: GRow[] = rows0.map(toG);
  const names = new WeakMap<GRow, string>(); for (const r of rows) names.set(r, r.name);
  const dn = opts.displayName;
  const faces = fontFaces(opts.doc);
  const br = opts.browse || {}, urlNames = urlTemplateNames(), vars = projectVars();
  const fpBtn = br.footprint ? footprintButton(() => br.footprint!()) : null, fileBtn = br.sheetFiles ? sheetFileButton(() => br.sheetFiles!()) : null;
  const urlBtn = datasheetButton(() => ({ vars, files: br.files ? br.files() : [docFiles(opts.doc)] }));
  const isFp = (r: GRow): boolean => !!fpBtn && r.mandatory && r.name === "Footprint", isFile = (r: GRow): boolean => !!fileBtn && r.mandatory && /^Sheet ?file$/i.test(r.name);
  const isUrl = (r: GRow): boolean => r.mandatory ? r.name === "Datasheet" || r.name === "Intersheetrefs"
    : urlNames.has(r.name) || isURL(resolveUriVars(r.value, vars));
  const urlShown = new WeakMap<GRow, boolean>();   // the editor each row was drawn with: a value that becomes (or stops being) a link redraws
  const valueButton = (r: GRow): GridCellButton | null => { const u = !isFp(r) && !isFile(r) && isUrl(r); urlShown.set(r, u); return isFp(r) ? fpBtn : isFile(r) ? fileBtn : u ? urlBtn : null; };
  const cols = [
    { key: "name", label: "Name", width: 110, ro: (r: GRow) => r.mandatory, format: dn ? (v: unknown) => dn.show(String(v ?? "")) : undefined },
    { key: "value", label: "Value", width: 170, ro: (r: GRow) => !!br.footprintReadOnly && isFp(r), button: valueButton },
    { key: "show", label: "Show", type: "bool" as const, width: 42 },
    { key: "showName", label: "Show Name", type: "bool" as const, width: 42 },
    { key: "hT", label: "H Align", type: "choice" as const, options: [["left", "Left"], ["center", "Center"], ["right", "Right"]] as [string, string][], width: 70 },
    { key: "vT", label: "V Align", type: "choice" as const, options: [["top", "Top"], ["center", "Center"], ["bottom", "Bottom"]] as [string, string][], width: 70 },
    { key: "italic", label: "Italic", type: "bool" as const, width: 42 },
    { key: "bold", label: "Bold", type: "bool" as const, width: 42 },
    { key: "sizeT", label: "Text Size", width: 64 },
    { key: "orientT", label: "Orientation", type: "choice" as const, options: ["Horizontal", "Vertical"], width: 86 },
    { key: "xT", label: "X Position", width: 64 },
    { key: "yT", label: "Y Position", width: 64 },
    { key: "font", label: "Font", type: "choice" as const, options: faces, width: 110 },
    { key: "colorT", label: "Color", width: 70 },
    { key: "autoplace", label: "Allow Autoplacement", type: "bool" as const, width: 60 },
  ];
  // WX_GRID::ShowHideColumns: a dialog may start with only some columns; the header's right-click menu
  // (one check item per column) shows or hides the others
  const shown = new Set(opts.shown || cols.map((_c, i) => i));
  const visible = () => cols.filter((_c, i) => shown.has(i));
  const g = KD().grid<GRow>(host, visible(), rows, {
    readOnly: opts.readOnly, height: opts.height || 170,
    onChange(row, key) {
      titles();
      if (key === "name") {
        // OnGridCellChanging: a name already in use is vetoed ("Field name '%s' already in use."), the cell keeps its text
        if (dn) row.name = dn.store(row.name);
        const clash = L.fieldNameClash(rows, rows.indexOf(row), row.name, opts.mandatoryNames || []);
        if (clash) { row.name = names.get(row) ?? ""; g.refresh(); titles(); void messageBox(clash); return; }
        names.set(row, row.name);
        if (dn) { g.refresh(); titles(); }
      }
      if (key === "sizeT" || key === "xT" || key === "yT") { fromG(row); toG(row); g.refresh(); titles(); }
      else if ((key === "value" || key === "name") && urlShown.has(row) && urlShown.get(row) !== (!isFp(row) && !isFile(row) && isUrl(row))) g.refresh();
    },
    buttons: { add: () => { const r = toG(opts.addRow ? opts.addRow(rows) : L.newRow(opts.newName ? opts.newName(rows) : L.userFieldName(rows.length), [0, 0])); names.set(r, r.name); return r; }, addTitle: "Add field", remove: true, removeTitle: "Delete field", move: true,
      // OnMoveUp / OnMoveDown: only rows below the mandatory ones change places
      canMove: (r, other) => !r.mandatory && !other.mandatory && !(opts.pinned && (opts.pinned(r) || opts.pinned(other))),
      canRemove: (r) => {
        if (r.mandatory) { void messageBox(L.mandatoryFieldsMessage(rows.filter((x) => x.mandatory).length)); return false; }
        const why = opts.cannotRemove ? opts.cannotRemove(r) : null; if (why) { void messageBox(why); return false; }
        return true;
      } },
  });
  const titles = (): void => { if (!opts.rowTitle) return; Array.from(g.el.querySelectorAll<HTMLElement>("tbody tr")).forEach((tr, i) => { const t = rows[i] ? opts.rowTitle!(rows[i]) : ""; if (t) tr.title = t; else tr.removeAttribute("title"); }); };
  titles();
  g.el.style.maxWidth = "100%";
  if (opts.shown) g.el.addEventListener("contextmenu", (ev) => {
    const t = ev.target as Element | null; if (!t || !t.closest || !t.closest("thead")) return;
    ev.preventDefault();
    popupMenu(ev.clientX, ev.clientY, cols.map((c, i) => ({ label: c.label, check: true, checked: shown.has(i), disabled: i < 2, run: () => { if (shown.has(i)) shown.delete(i); else shown.add(i); g.columns = visible(); g.refresh(); titles(); } })));
  });
  return { rows: () => rows.map(fromG), setRows(next: L.FieldRow[]) { rows.splice(0, rows.length, ...next.map(toG)); for (const r of rows) names.set(r, r.name); g.refresh(); titles(); } };
}

// ---------------------------------------------------------------- DIALOG_LABEL_PROPERTIES
/**
 * The Label: combo of DIALOG_LABEL_PROPERTIES::TransferDataToWindow: every label text of this type across the project,
 * the values of the power symbols that act as labels of that type (global power symbols for a global label, local ones
 * for a local label) and the project's bus aliases as "{ALIAS}", in std::set order.
 */
export function existingLabels(kind: string, doc: KDoc, busAliases: string[] = projectBusAliases()): string[] {
  const out = new Set<string>(); const docs: KDoc[] = [doc];
  const c = netMap(); if (c) for (const d of c.docs.values()) if (d !== doc) docs.push(d);
  const H = schH();
  for (const d of docs) for (const it of d.items.values()) {
    if (it.kind === kind) out.add(L.unescapeString(L.str(it.node[1])));
    if ((kind === "global_label" || kind === "label") && it.kind === "symbol" && H) {
      const lib = L.kid(it.node, "lib_id"); if (!lib || !H.isPowerSymbol(d, L.str(lib[1]))) continue;
      // IsSymbolLikePowerGlobalLabel / IsSymbolLikePowerLocalLabel: (power local) in the library symbol
      const K = KiCadCanvas as unknown as { resolveLib?(d: KDoc, id: string): SNode | null }, ls = (K.resolveLib && K.resolveLib(d, L.str(lib[1]))) || d.lib.get(L.str(lib[1])) || null;
      const pw = ls ? L.kid(ls, "power") : null, local = !!pw && pw.slice(1).some((x) => L.str(x as SNode) === "local");
      if (local !== (kind === "label")) continue;
      const v = L.kids(it.node, "property").find((p) => L.fieldName(p) === "Value"); if (v) out.add(L.unescapeString(L.fieldValue(v)));
    }
  }
  for (const a of busAliases) out.add("{" + a + "}");
  out.delete("");
  return Array.from(out).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
/** SCHEMATIC::GetAllBusAliases: the names of the project's bus aliases (Schematic Setup > Bus Alias Definitions). */
function projectBusAliases(): string[] {
  try { const j = E.proSettings ? JSON.parse(E.proSettings) as { schematic?: { bus_aliases?: Record<string, unknown> } } : null; const ba = j && j.schematic && j.schematic.bus_aliases; return ba && typeof ba === "object" ? Object.keys(ba).filter(Boolean) : []; } catch { return []; }
}
/** Remembered between openings (DIALOG_SHIM saved control state): the multiple-label checkbox. */
const labelMem = { multi: false };
export function openLabelDialog(ctx: Ctx, item: KItem, opts: ItemOpts): void {
  ensureCss();
  const kind = item.kind, doc = ctx.doc, isNew = !!opts.onCreate, dir = L.isDirective(kind);
  const staged = L.clone(item.node), st = L.readLabel(kind, staged), [ox, oy] = L.atOf(staged), origin: [number, number] = [ox, oy];
  const xref = schXref(doc);
  // TransferDataToWindow shows control characters, then text variable cross-references, in a human-readable format
  st.text = xref.toRefs(L.unescapeString(st.text));
  const AR = (): { autoRotateOf(id: string): boolean; setAutoRotate(id: string, on: boolean): void; labelOrientationForPoint(d: KDoc, p: [number, number], dflt: number, skip?: string): 0 | 1 | 2 | 3; sameTextAutoplaceChanges(d: KDoc, text: string, except: string | null): KChange[] } | null => {
    const m = CollabTools.sch; return m && m._ && (m._ as Record<string, unknown>).labelOrientationForPoint ? m._ as never : null; };
  // a label on the cursor (TwoClickPlace passed Properties on) shows the auto-rotation it will be placed with
  const carry = opts.carried && CollabTools.sch ? (CollabTools.sch.state as { carry?: { autoRotate?: boolean } | null; lastAutoRotate?: boolean }) : null;
  if (carry && (kind === "global_label" || kind === "hierarchical_label")) st.autoRotate = carry.carry && carry.carry.autoRotate !== undefined ? !!carry.carry.autoRotate : !!carry.lastAutoRotate;
  else if (!isNew && (kind === "global_label" || kind === "hierarchical_label")) { const ar = AR(); st.autoRotate = !!ar && ar.autoRotateOf(item.id); }
  const mandatory = kind === "global_label" ? ["Intersheetrefs"] : [];
  const ro = !!ctx.viewOnly;
  let hideCb: HTMLInputElement | null = null;
  let textEl: HTMLInputElement | HTMLTextAreaElement | null = null, multiCb: HTMLInputElement | null = null, grid: { rows(): L.FieldRow[] } | null = null;
  let fontSel: FontPickerEl | null = null, sizeIn: HTMLInputElement | null = null, boldB: HTMLButtonElement | null = null, italB: HTMLButtonElement | null = null, autoCb: HTMLInputElement | null = null;
  const spins: HTMLButtonElement[] = [];
  let color: Swatch | null = null, body: HTMLElement | null = null;
  const help = (): void => syntaxHelp(false);   // SCH_TEXT::ShowSyntaxHelp: a child window beside the still-open dialog
  KD().open({
    title: opts.title || L.labelTitle(kind), width: 820, readOnly: ro, cancel: opts.cancel,
    build(b) {
      body = b;
      // Label: (a combo of the existing names for local and global labels, a single line for hierarchical ones)
      if (!dir) {
        // m_valueCombo: a FILTER_COMBOBOX (a themed list with its Filter: entry, never the browser's datalist popup)
        const single = textInput(st.text, undefined, { id: "kd-lbl-text", disabled: ro, style: "width:100%" });
        const host = h("div", { style: "flex:1;min-width:0" }, single);
        const combo = (kind === "label" || kind === "global_label") ? comboBox(single, existingLabels(kind, doc), { filter: true }) : null;
        const singleEl: HTMLElement = combo ? combo.el : single;
        const area = h("textarea", { id: "kd-lbl-multi", rows: 5, style: "width:100%;font-family:inherit", disabled: ro }) as HTMLTextAreaElement; area.value = st.text;
        textEl = single;
        const showMulti = (on: boolean): void => { if (combo) combo.close(); host.replaceChildren(on ? area : singleEl); if (on) area.value = single.value; else single.value = area.value.split("\n")[0] || ""; textEl = on ? area : single; textEl.focus(); };
        b.append(h("div", { style: "display:flex;gap:8px;align-items:flex-start" }, h("label", { style: "padding-top:4px;min-width:38px" }, "Label:"), host));
        // m_textEntrySizer's last row (bSizer7): the multiple-label checkbox, then "Syntax help" aligned right
        const link = h("a", { href: "#", "data-k": "syntax-help", title: "Show syntax help window", style: "white-space:nowrap", onclick: (ev: Event) => { ev.preventDefault(); help(); } }, "Syntax help");
        const row7 = h("div", { style: "display:flex;gap:8px;align-items:center;margin:4px 5px 0 46px" });
        if (isNew) {
          const cbRow = checkbox("Multiple label input", labelMem.multi, (on) => { labelMem.multi = on; showMulti(on); }, { id: "kd-lbl-multicb" });
          multiCb = cbRow.querySelector("input") as HTMLInputElement; row7.append(cbRow);
          if (labelMem.multi) showMulti(true);
        }
        // ours: a hidden net label names its wire without being drawn (canvas/hidden-labels.ts)
        if (HLB.canHide(kind)) {
          const hr = checkbox("Hide label (name the net without drawing it)", HLB.isLabelHidden(staged), undefined, { id: "kd-lbl-hide" });
          hr.title = "The label still connects and names the net; it shows in grey only with View > Show Hidden Fields, and is left out of plots";
          hideCb = hr.querySelector("input") as HTMLInputElement; row7.append(hr);
        }
        row7.append(h("span", { style: "flex:1" }), link); b.append(row7);
      }
      // Fields (sbFields)
      const fOuter = h("div", { style: "margin-top:8px" }); b.append(fOuter);
      const fHost = KD().staticBox(fOuter, "Fields"); fHost.dataset.k = "fields-box";
      grid = fieldsGrid(fHost, L.fieldRows(staged, origin, mandatory), { readOnly: ro, doc, height: 150, shown: [0, 1, 2, 3, 4, 5, 6, 7],
        addRow: L.newLabelFieldRow, mandatoryNames: mandatory, displayName: { show: L.labelFieldDisplayName, store: L.labelFieldStoredName } });
      // Shape + Formatting
      const bottom = h("div", { style: "display:flex;gap:12px;align-items:stretch;margin-top:4px" });
      const shapes = L.labelShapes(kind);
      if (shapes.length) { const sh = h("div"); const box = KD().staticBox(sh, "Shape"); box.append(radioGroup("kd-lbl-shape", shapes, st.shape, undefined, 1)); bottom.append(sh); }   // m_shapeSizer is wxVERTICAL
      const fm = h("div", { style: "flex:1" }); const fbox = KD().staticBox(fm, "Formatting");
      const grd = h("div", { class: "kd-fmt" });
      boldB = toggle("text_bold", "Bold", st.bold, "kd-lbl-bold"); italB = toggle("text_italic", "Italic", st.italic, "kd-lbl-italic");
      // the bitmaps DIALOG_LABEL_PROPERTIES gives m_spin0..3 per label type
      const spinIcon = dir ? ["pinorient_down", "pinorient_up", "pinorient_right", "pinorient_left"] : kind === "global_label" || kind === "hierarchical_label" ? ["label_align_left", "label_align_right", "label_align_bottom", "label_align_top"] : ["text_align_left", "text_align_right", "text_align_bottom", "text_align_top"];
      // m_spin0..3: RIGHT, LEFT, UP, BOTTOM (SPIN_STYLE 0, 2, 1, 3)
      const spinVal = [0, 2, 1, 3] as const;
      // m_iconBar: separator, bold, italic, separator, the four spin buttons, Auto, separator
      const bar = h("span", { style: "display:inline-flex;gap:2px;align-items:center" });
      if (!dir) bar.append(h("span", { class: "kd-sep" }), boldB, italB, h("span", { class: "kd-sep" }));
      spinVal.forEach((sv, i) => { const btn = toggle(spinIcon[i], "", st.spin === sv, "kd-lbl-spin" + i); btn.removeAttribute("title"); btn.dataset.group = "spin"; btn.dataset.spin = String(sv); spins.push(btn); bar.append(btn); });
      if (kind === "global_label" || kind === "hierarchical_label") {
        const S = CollabTools.sch ? CollabTools.sch.state as { lastAutoRotate?: boolean } : {};
        const a = checkbox("Auto", isNew ? !!S.lastAutoRotate : st.autoRotate, undefined, { id: "kd-lbl-auto" });
        a.style.margin = "0 5px"; autoCb = a.querySelector("input") as HTMLInputElement; bar.append(a);
      }
      if (!dir) bar.append(h("span", { class: "kd-sep" }));
      color = swatch(st.color, "kd-lbl-color", undefined, ro);
      if (dir) grd.append(h("label", null, "Orientation:"), bar, h("span"));
      else { fontSel = fontPicker(doc, st.font, { id: "kd-lbl-font", style: "width:200px", disabled: ro }); grd.append(h("label", null, "Font:"), h("span", { style: "display:flex;gap:6px;align-items:center" }, fontSel, bar), h("span")); }
      sizeIn = lenBox(st.size, "kd-lbl-size");
      // bSizer71: size, units, then (15 px on) "Color:" and the swatch
      grd.append(h("label", null, dir ? "Pin length:" : "Text size:"), h("span", { style: "display:flex;gap:3px;align-items:center" }, sizeIn, units(), h("label", { style: "margin-left:15px;margin-right:2px" }, "Color:"), color.el), h("span"));
      fbox.append(grd);
      bottom.append(fm); b.append(bottom);
      // a directive label starts in the first field's value (SetInitialFocus( m_grid ), m_delayedFocusRow 0)
      initialFocus(dir ? b.querySelector(".kd-grid tbody tr input[data-col=value]") as HTMLInputElement | null : textEl);
    },
    ok() {
      if (ro || !body || !grid) return;
      const size = sizeIn ? lenValue(sizeIn) : st.size;
      if (sizeInvalid(dir ? "Pin length:" : "Text size:", sizeIn, size) || size === undefined) return false;
      const raw = textEl ? textEl.value : "";
      const multi = !!(multiCb && multiCb.checked);
      if (!dir && !raw.trim()) { void messageBox("Label can not be empty."); return false; }
      const rows = L.tidyRows(grid.rows());
      const dup = L.duplicateFieldName(rows, mandatory); if (dup) { void messageBox(dup); return false; }
      // the intersheet references field's Show follows Schematic Setup, whatever the row says
      const isr = rows.find((r) => r.mandatory && r.name === "Intersheetrefs");
      if (isr && isr.show !== !!drawingSettings().intersheets_ref_show) void messageBox(INTERSHEET_NOTICE, "Information");
      const spinBtn = spins.find(isOn);
      const next: L.LabelState = { text: raw, shape: radioValue(body, "kd-lbl-shape") || st.shape, font: fontSel ? fontSel.value : st.font, size,
        bold: boldB ? isOn(boldB) : st.bold, italic: italB ? isOn(italB) : st.italic, color: color ? color.get() : st.color,
        spin: spinBtn ? Number(spinBtn.dataset.spin) as 0 | 1 | 2 | 3 : st.spin, autoRotate: !!(autoCb && autoCb.checked) };
      // "Auto": the label takes its spin from what it sits on (GetLabelOrientationForPoint) and the spin buttons are skipped
      const ar = AR();
      if (!isNew && !opts.carried && next.autoRotate && ar) next.spin = ar.labelOrientationForPoint(doc, origin, st.spin, item.id);
      const moved = rows.some((r) => L.rowMoved(r, origin));
      // labels need escaping; then any text variable cross-references become their UUIDs
      const lines = dir ? [""] : L.labelLines(raw, multi, isNew).map((t) => xref.toKiids(t));
      if (!lines.length) { void messageBox("Label can not be empty."); return false; }
      const build = (text: string): SNode => {
        const n = L.clone(staged); L.writeLabel(kind, n, Object.assign({}, next, { text }));
        if (hideCb) HLB.setLabelHidden(n, hideCb.checked);
        L.writeFields(n, rows, origin);
        if (moved) L.drop(n, "fields_autoplaced");
        // AutoplaceFields( screen, fieldsAutoplaced ) once the text, size, shape and spin are set: the fields follow the body
        else if (!isNew && L.yes(n, "fields_autoplaced")) autoplaceLabelFields(doc, kind, n);
        return n;
      };
      const S = CollabTools.sch ? CollabTools.sch.state as Record<string, unknown> : {};
      // createNewLabel remembers bold / italic / orientation / shape / auto-rotate for the next label
      if (!dir) { S.lastTextBold = next.bold; S.lastTextItalic = next.italic; }
      if (isNew) {
        S.lastTextSpin = next.spin;
        if (kind === "global_label" || kind === "hierarchical_label") { S.lastLabelShape = next.shape; S.lastAutoRotate = next.autoRotate; }
        if (dir) S.lastFlagShape = next.shape;
        const nodes = lines.map((t) => build(dir ? "" : t));
        for (let i = 1; i < nodes.length; i++) { const u = L.kid(nodes[i], "uuid"); if (u) u[1] = KiCadCanvas.newUuid() as unknown as SNode; }
        return opts.onCreate ? opts.onCreate(nodes[0], nodes.slice(1)) as boolean | undefined : undefined;
      }
      if (opts.carried) {
        // GetEditFlags() != 0: nothing is staged; the label goes on riding the cursor as edited
        if (carry && carry.carry && (kind === "global_label" || kind === "hierarchical_label")) carry.carry.autoRotate = next.autoRotate;
        opts.carried(build(dir ? "" : lines[0])); return undefined;
      }
      if (ar && (kind === "global_label" || kind === "hierarchical_label")) ar.setAutoRotate(item.id, next.autoRotate);
      // AutoRotateItem: a spin it changed re-autoplaces the fields of the other global labels of the same text
      const built = build(dir ? "" : lines[0]);
      const respun = ar && next.autoRotate && next.spin !== st.spin && ar.sameTextAutoplaceChanges ? ar.sameTextAutoplaceChanges(doc, String(built[1]), item.id) : [];
      if (respun.length) ctx.commit([KiCadCanvas.replaceChange(ctx.doc, Object.assign({}, item, { node: built, geom: [], bbox: null }) as KItem), ...respun], "Edit Label Properties");
      else commitItem(ctx, item, built, "Edit Label Properties");
      return undefined;
    },
  });
}

/** SCH_LABEL_BASE::AutoplaceFields on an edited label: its fields placed again for the body it now has (in place). */
function autoplaceLabelFields(doc: KDoc, kind: string, n: SNode): void {
  const H = schH() as (SchHelpers & { autoplaceLabelNode?(kind: string, node: SNode, labelLen?: number): SNode | null }) | null;
  if (!H || !H.autoplaceLabelNode || !L.kids(n, "property").length) return;
  let len = 0;
  if (kind === "global_label") {
    // GetBodyBoundingBox().GetSizeMax(): the longer side of the flag outline
    try {
      const probe = L.clone(n), u = L.kid(probe, "uuid"); if (u) u[1] = KiCadCanvas.newUuid() as unknown as SNode;
      const K = KiCadCanvas as unknown as { addItem(d: KDoc, n: SNode): KItem | null }, g = K.addItem(doc, probe); if (g) doc.items.delete(g.id);
      const body = g ? (g.geom as unknown as { t: string; close?: boolean; pts?: [number, number][] }[]).find((q) => q.t === "poly" && q.close && q.pts) : null;
      if (body && body.pts) { const xs = body.pts.map((q) => q[0]), ys = body.pts.map((q) => q[1]); len = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)); }
    } catch { len = 0; }
  }
  const placed = H.autoplaceLabelNode(kind, n, len); if (!placed) return;
  const next = L.kids(placed, "property"); let k = 0;
  for (let j = 1; j < n.length; j++) { const c = n[j]; if (Array.isArray(c) && c[0] === "property" && next[k]) n[j] = next[k++]; }
}

// ---------------------------------------------------------------- DIALOG_TEXT_PROPERTIES (text and text box)
export function openTextDialog(ctx: Ctx, item: KItem, opts: ItemOpts): void {
  ensureCss();
  const kind = item.kind, doc = ctx.doc, box = kind === "text_box", ro = !!ctx.viewOnly;
  const staged = L.clone(item.node), fx = L.readFx(staged), rot = L.atOf(staged)[2], vertical = Math.round(rot) % 180 !== 0;
  const strokeN = L.kid(staged, "stroke"), strokeW = strokeN && L.kid(strokeN, "width"), hasBorder = !strokeW || L.num(strokeW[1]) >= 0;
  const stroke = L.readStroke(staged), fill = L.readFill(staged), exclude = L.yes(staged, "exclude_from_sim");
  const xref = opts.symbolEditor ? null : schXref(doc);
  let body: HTMLElement | null = null;
  const els: Record<string, HTMLElement> = {};
  let tcol: Swatch | null = null, bcol: Swatch | null = null, fcol: Swatch | null = null;
  KD().open({
    title: opts.title || (box ? "Text Box Properties" : "Text Properties"), width: 640, readOnly: ro, cancel: opts.cancel,
    build(b) {
      body = b;
      if (box) itemColorsOverriddenNotice(b);   // DIALOG_TEXT_PROPERTIES: a text box only
      const ta = h("textarea", { id: "kd-txt-text", rows: 5, style: "width:100%;font-family:var(--mono, monospace)", disabled: ro }) as HTMLTextAreaElement; ta.value = xref ? xref.toRefs(L.str(staged[1])) : L.str(staged[1]); els.text = ta;   // ConvertKIIDsToRefs
      b.append(h("div", { style: "display:flex;gap:8px;align-items:flex-start" }, h("label", { style: "padding-top:4px" }, "Text:"), ta));
      // onCharFn: DoTextVarAutocomplete( getContextualTextVars )
      if (!ro && !opts.symbolEditor) textVarAutocomplete(ta, (x) => contextualTextVars(doc, x));
      // row 1: Exclude from simulation on the left, the Syntax help link on the right (SCH_TEXT::ShowSyntaxHelp);
      // the symbol editor hides both, and the hyperlink row (m_isSymbolEditor)
      if (!opts.symbolEditor) {
        const ex = checkbox("Exclude from simulation", exclude, undefined, { id: "kd-txt-exsim" }); els.exsim = ex.querySelector("input") as HTMLInputElement;
        const help = h("a", { href: "#", "data-k": "syntax-help", title: "Show syntax help window", onclick: (ev: Event) => { ev.preventDefault(); syntaxHelp(false); } }, "Syntax help");
        b.append(h("div", { style: "display:flex;align-items:center;margin:4px 0 6px" }, ex, h("span", { style: "flex:1" }), help));
      }
      const g = h("div", { class: "kd-fmt", style: "margin-top:6px" });
      const fontSel = fontPicker(doc, fx.font, { id: "kd-txt-font", style: "width:200px", disabled: ro }); els.font = fontSel;
      const bold = toggle("text_bold", "Bold", fx.bold, "kd-txt-bold"), ital = toggle("text_italic", "Italic", fx.italic, "kd-txt-italic"); els.bold = bold; els.italic = ital;
      const hb = (["left", "center", "right"] as const).map((v, i) => { const t = toggle(["text_align_left", "text_align_center", "text_align_right"][i], ["Align left", "Align horizontal center", "Align right"][i], fx.h === v, "kd-txt-h-" + v); t.dataset.group = "h"; t.dataset.v = v; return t; });
      const vb = (["top", "center", "bottom"] as const).map((v, i) => { const t = toggle(["text_valign_top", "text_valign_center", "text_valign_bottom"][i], ["Align top", "Align vertical center", "Align bottom"][i], fx.v === v, "kd-txt-v-" + v); t.dataset.group = "v"; t.dataset.v = v; return t; });
      const hz = toggle("text_horizontal", "Horizontal text", !vertical, "kd-txt-horiz"), vt = toggle("text_vertical", "Vertical text", vertical, "kd-txt-vert"); hz.dataset.group = "o"; vt.dataset.group = "o";
      hb.forEach((t, i) => { els["h" + i] = t; }); vb.forEach((t, i) => { els["v" + i] = t; }); els.horiz = hz; els.vert = vt;
      const bar = h("span", { style: "display:inline-flex;gap:2px;align-items:center;flex-wrap:wrap" }, bold, ital, h("span", { class: "kd-sep" }), ...hb, h("span", { class: "kd-sep" }), ...vb, h("span", { class: "kd-sep" }), hz, vt);
      g.append(h("label", null, "Font:"), h("span", { style: "display:flex;gap:6px;align-items:center;flex-wrap:wrap" }, fontSel, bar), h("span"));
      const size = lenBox(fx.size, "kd-txt-size"); els.size = size;
      tcol = swatch(fx.color, "kd-txt-color", undefined, ro);
      g.append(h("label", null, "Text size:"), h("span", { style: "display:flex;gap:6px;align-items:center" }, size, units(), h("label", { style: "margin-left:15px" }, "Color:"), tcol.el), h("span"));
      if (box) {
        // TransferDataToWindow: the width only when there is a border; m_borderStyleCombo holds lineTypeNames (no
        // "Default" entry: a default-styled border shows the first, Solid); width, colour and style follow the checkbox
        const bw = lenBox(hasBorder ? stroke.width : undefined, "kd-txt-bwidth"); els.bwidth = bw; bcol = swatch(stroke.color, "kd-txt-bcolor", undefined, ro || !hasBorder);
        const bst = select(L.LINE_STYLES.filter(([v]) => v !== "default"), stroke.style === "default" ? "solid" : stroke.style, undefined, { id: "kd-txt-bstyle", disabled: ro || !hasBorder, icons: L.LINE_STYLE_ICONS }); els.bstyle = bst;
        bw.disabled = ro || !hasBorder;
        // onBorderChecked: ticked with no width, the default line thickness
        const border = checkbox("Border", hasBorder, (on) => {
          if (on && lenValue(bw) === undefined) bw.value = fmtLen(defaultLineThickness());
          bw.disabled = !on; bst.disabled = !on; if (bcol) bcol.enable(on);
        }, { id: "kd-txt-border", disabled: ro }); els.border = border.querySelector("input") as HTMLInputElement;
        g.append(h("span"), border, h("span"), h("label", null, "Width:"), h("span", { style: "display:flex;gap:6px;align-items:center" }, bw, units()), h("span"),
          h("label", null, "Color:"), bcol.el, h("span"), h("label", null, "Style:"), bst, h("span"));
        const fillCb = checkbox("Background fill", fill.mode !== "none", (on) => fcol && fcol.enable(on), { id: "kd-txt-fill" }); els.fill = fillCb.querySelector("input") as HTMLInputElement;
        fcol = swatch(fill.color, "kd-txt-fcolor", undefined, ro || fill.mode === "none");
        g.append(h("span"), fillCb, h("span"), h("label", null, "Fill color:"), fcol.el, h("span"));
      }
      const se = opts.symbolEditor;
      if (se) {
        // m_fgSymbolEditor: Private to Symbol Editor, Common to all units / body styles
        const priv = checkbox("Private to symbol editor", se.private, undefined, { id: "kd-txt-private" }); els.private = priv.querySelector("input") as HTMLInputElement;
        const au = checkbox("Common to all units", se.multiUnit && se.allUnits, undefined, { id: "kd-txt-allunits", disabled: !se.multiUnit }); els.allUnits = au.querySelector("input") as HTMLInputElement;
        const ab = checkbox("Common to all body styles", se.multiBody && se.allBodies, undefined, { id: "kd-txt-allbodies", disabled: !se.multiBody }); els.allBodies = ab.querySelector("input") as HTMLInputElement;
        g.append(h("span"), h("span", { style: "display:flex;flex-direction:column;gap:3px;margin-top:6px" }, priv, au, ab), h("span"));
      } else {
        // m_hyperlinkCb "Link:" + the editable m_hyperlinkCombo: the sheet pages as "#<page>", then file:// http:// https://
        const href = textInput(fx.href, undefined, { id: "kd-txt-link", style: "width:100%", disabled: ro }) as HTMLInputElement; els.link = href;
        // Schematic().Hierarchy(): read when the list opens; the sheets not yet read are fetched meanwhile
        let pages = pageNumbersAndNames();
        void loadSheets().then(() => { pages = pageNumbersAndNames(); }, () => undefined);
        let lastLink = "", prev = fx.href;
        const hyper = checkbox("Link:", !!fx.href, (on) => {
          // onHyperlinkChecked: ticking an empty link puts back m_lastLink (empty until a link was unticked); unticking
          // keeps the text to restore later
          if (on && !href.value) { href.value = lastLink; href.focus(); href.setSelectionRange(href.value.length, href.value.length); }
          else if (!on && href.value) { lastLink = href.value; href.value = ""; }
          prev = href.value;
        }, { id: "kd-txt-hyper", disabled: ro });
        const cb = hyper.querySelector("input") as HTMLInputElement;
        comboBox(href, () => L.hyperlinkChoices(pages));
        href.addEventListener("input", () => {
          const v = L.hyperlinkPick(href.value, pages, prev);
          if (v !== href.value) { href.value = v; href.setSelectionRange(v.length, v.length); }
          prev = href.value; if (href.value) cb.checked = true;   // onHyperlinkText / onHyperlinkCombo
        });
        g.append(hyper, href, h("span"));
      }
      b.append(g);
      initialFocus(ta);
    },
    ok() {
      if (ro || !body) return;
      const text = (els.text as HTMLTextAreaElement).value.replace(/\r/g, "\n");
      const size = lenValue(els.size as HTMLInputElement);
      if (sizeInvalid("Text size:", els.size as HTMLInputElement, size) || size === undefined) return false;
      const link = els.link ? (els.link as HTMLInputElement).value.trim() : fx.href;
      if (!L.validHyperlink(link)) { void messageBox(L.BAD_LINK); return false; }
      const n = L.clone(staged); n[1] = (xref ? xref.toKiids(text) : text) as unknown as SNode;   // ConvertRefsToKIIDs
      const hv = (["left", "center", "right"] as const).find((v, i) => isOn(els["h" + i])) || fx.h;
      const vv = (["top", "center", "bottom"] as const).find((v, i) => isOn(els["v" + i])) || fx.v;
      L.writeFx(n, { font: (els.font as FontPickerEl).value, size: Math.abs(size - fx.size) > 1e-9 ? size : undefined, bold: isOn(els.bold), italic: isOn(els.italic),
        color: tcol ? tcol.get() : fx.color, h: hv, v: vv, href: link });
      const vert = isOn(els.vert), [x, y] = L.atOf(n);
      if (vert !== vertical) L.setAt(n, x, y, vert ? 90 : 0);
      if (els.exsim) L.setYes(n, "exclude_from_sim", (els.exsim as HTMLInputElement).checked, ["at"], true);
      if (box) {
        const on = (els.border as HTMLInputElement).checked, w = lenValue(els.bwidth as HTMLInputElement);
        L.writeStroke(n, { width: on ? Math.max(0, w ?? 0) : -1, style: (els.bstyle as HTMLSelectElement).value, color: bcol ? bcol.get() : stroke.color });
        if (!on) { const s = L.kid(n, "stroke"); const wd = s && L.kid(s, "width"); if (wd) wd[1] = -1 as unknown as SNode; }
        const filled = (els.fill as HTMLInputElement).checked;
        L.writeFill(n, filled ? "solid" : "none", filled ? (fcol ? fcol.get() : fill.color) : null);
        // the box grows to fit its text (GetMinSize against the box, the end corner pushed out)
        const H = schH() as (SchHelpers & { textBoxMinSize?(node: SNode): [number, number] }) | null;
        if (H && H.textBoxMinSize) L.growTextBox(n, H.textBoxMinSize(n));
      }
      if (opts.symbolEditor) { opts.symbolEditor.apply(n, { private: (els.private as HTMLInputElement).checked, allUnits: (els.allUnits as HTMLInputElement).checked, allBodies: (els.allBodies as HTMLInputElement).checked }); return undefined; }
      const S = CollabTools.sch ? CollabTools.sch.state as Record<string, unknown> : {};
      if (opts.onCreate) { S.lastTextBold = isOn(els.bold); S.lastTextItalic = isOn(els.italic); S.lastTextH = hv; S.lastTextV = vv; S.lastTextVertical = vert; return opts.onCreate(n) as boolean | undefined; }
      if (opts.carried) { opts.carried(n); return undefined; }   // the text on the cursor: edited in place, nothing staged
      commitItem(ctx, item, n, "Edit Text Properties");
      return undefined;
    },
  });
}

// ---------------------------------------------------------------- DIALOG_FIELD_PROPERTIES
/**
 * `apply`: the Symbol Editor's own commit (SYMBOL_EDITOR_EDIT_TOOL::editFieldProperties) of the edited field node; the
 * item is then a "lib_symbol" holding the field in schematic coordinates.
 */
export function openFieldDialog(ctx: Ctx, item: KItem, name: string, apply?: (field: SNode) => void, carried?: (parent: SNode) => void): boolean {
  ensureCss();
  const p0 = L.kids(item.node, "property").find((p) => L.fieldName(p) === name); if (!p0) return false;
  const doc = ctx.doc, ro = !!ctx.viewOnly, fx = L.readFx(p0), [x0, y0, r0] = L.atOf(p0), isFile = item.kind === "sheet" && (name === "Sheetfile" || name === "Sheet file");
  // the alignment as displayed (GetEffectiveHorizJustify / GetEffectiveVertJustify), not as stored
  const row0 = L.rowFromField(p0, [0, 0], false, item.node);
  const xref = apply ? null : schXref(doc), generated = L.isGeneratedField(name);
  const isLabelParent = L.LABEL_KINDS.has(item.kind), shownName = isLabelParent ? L.labelFieldDisplayName(name) : name;
  const libOf = (): SNode | null => { const li = L.kid(item.node, "lib_name") || L.kid(item.node, "lib_id"); return li ? (KiCadCanvas.resolveLib(doc, L.str(li[1])) as SNode | null) : null; };
  const els: Record<string, HTMLElement> = {}; let col: Swatch | null = null;
  const units0 = name === "Reference" && item.kind === "symbol" ? symbolUnits(doc, item.node) : { count: 1, unit: 1 };
  // reused-sheet suffixes: a symbol's Reference shows its base, the text is parsed back to one (BaseRefFromUser) and
  // shared with the file's other instances (SetUserRef)
  const se = name === "Reference" && item.kind === "symbol" && !apply ? suffixRefEditing(doc) : null;
  const text0 = se ? se.S.baseRefOn(se.sc, se.sheet, item.node) : null;
  KD().open({
    title: L.fieldDialogTitle(name, item.kind), width: 560, readOnly: ro,
    build(b) {
      const g = h("div", { class: "kd-fmt" });
      // the text of the sheet file name and of a generated field (IsGeneratedField) cannot be edited here
      const text = textInput(text0 !== null ? text0 : xref ? xref.toRefs(L.fieldValue(p0)) : L.fieldValue(p0), undefined, { id: "kd-fld-text", style: "width:100%", disabled: ro || isFile || generated }); els.text = text;
      // m_TextValueSelectButton (BITMAPS::small_library) on a symbol's Footprint field: the footprint chooser
      let textCell: HTMLElement = text;
      if (name === "Footprint" && item.kind === "symbol" && !ro) {
        const spec = footprintButton(() => chooserFilters(libOf()));
        const fb = bitmapButton(spec.icon(text.value), spec.title(text.value), () => { spec.run(text.value, (v) => { text.value = v; }, text); }, { id: "kd-fld-fpbrowse", flat: true });
        textCell = h("span", { style: "display:flex;gap:4px;align-items:center" }, text, fb); text.style.flex = "1";
      }
      // SCH_FIELD::OnScintillaCharAdded: the parent's variables, the sheet's and the project's
      if (!ro && !apply && !text.disabled) { textVarAutocomplete(text, (x) => contextualTextVars(doc, x, item)); if (item.kind === "symbol") loadOpLibrary(doc, item); }
      g.append(h("label", { id: "kd-fld-textlabel" }, shownName + ":"), textCell, h("span"));   // m_textLabel->SetLabel( aField->GetName() + ":" )
      if (isFile) g.append(h("span"), h("span", { class: "kd-note", id: "kd-fld-note" }, "Sheet filename can only be modified in Sheet Properties dialog."), h("span"));
      // m_unitLabel / m_unitChoice: the Reference field of a multi-unit symbol also picks the unit (dialog_field_properties.cpp)
      if (units0.count > 1 && !apply) {
        const us: [string, string][] = []; const ulib = libOf(); for (let u = 1; u <= units0.count; u++) us.push([String(u), L.unitDisplayName(ulib, u, unitLetter)]);
        els.unit = select(us, String(Math.min(units0.unit, units0.count)), undefined, { id: "kd-fld-unit", disabled: ro, style: "width:90px" });
        g.append(h("label", null, "Unit:"), els.unit, h("span"));
      }
      const vis = checkbox("Visible", !fx.hidden, undefined, { id: "kd-fld-visible" }), sn = checkbox("Show field name", L.yes(p0, "show_name"), undefined, { id: "kd-fld-showname" }), ap = checkbox("Allow automatic placement", !L.yes(p0, "do_not_autoplace"), undefined, { id: "kd-fld-autoplace" });
      els.visible = vis.querySelector("input") as HTMLInputElement; els.showName = sn.querySelector("input") as HTMLInputElement; els.autoplace = ap.querySelector("input") as HTMLInputElement;
      g.append(h("span"), h("span", { style: "display:flex;gap:14px;flex-wrap:wrap" }, vis, sn, ap), h("span"));
      const font = fontPicker(doc, fx.font, { id: "kd-fld-font", style: "width:200px", disabled: ro }); els.font = font;
      const bold = toggle("text_bold", "Bold", fx.bold, "kd-fld-bold"), ital = toggle("text_italic", "Italic", fx.italic, "kd-fld-italic"); els.bold = bold; els.italic = ital;
      const vertical = Math.round(r0) % 180 !== 0;
      const hz = toggle("text_horizontal", "Horizontal text", !vertical, "kd-fld-horiz"), vt = toggle("text_vertical", "Vertical text", vertical, "kd-fld-vert"); hz.dataset.group = "o"; vt.dataset.group = "o"; els.vert = vt;
      const hb = (["left", "center", "right"] as const).map((v, i) => { const t = toggle(["text_align_left", "text_align_center", "text_align_right"][i], ["Align left", "Align horizontal center", "Align right"][i], row0.h === v, "kd-fld-h-" + v); t.dataset.group = "h"; els["h" + i] = t; return t; });
      const vb = (["top", "center", "bottom"] as const).map((v, i) => { const t = toggle(["text_valign_top", "text_valign_center", "text_valign_bottom"][i], ["Align top", "Align vertical center", "Align bottom"][i], row0.v === v, "kd-fld-v-" + v); t.dataset.group = "v"; els["v" + i] = t; return t; });
      g.append(h("label", null, "Font:"), h("span", { style: "display:flex;gap:6px;align-items:center;flex-wrap:wrap" }, font, bold, ital, h("span", { class: "kd-sep" }), hz, vt), h("span"));
      const size = lenBox(fx.size, "kd-fld-size"); els.size = size;
      g.append(h("label", null, "Text size:"), h("span", { style: "display:flex;gap:6px;align-items:center" }, size, units()), h("span"));
      col = swatch(fx.color, "kd-fld-color", undefined, ro);
      g.append(h("label", null, "Color:"), col.el, h("span"));
      g.append(h("label", null, "Alignment:"), h("span", { style: "display:inline-flex;gap:2px;align-items:center" }, ...hb, h("span", { class: "kd-sep" }), ...vb), h("span"));
      const px = lenBox(x0, "kd-fld-x"), py = lenBox(y0, "kd-fld-y"); els.x = px; els.y = py;
      g.append(h("label", null, "Position X:"), h("span", { style: "display:flex;gap:6px;align-items:center" }, px, units()), h("span"), h("label", null, "Position Y:"), h("span", { style: "display:flex;gap:6px;align-items:center" }, py, units()), h("span"));
      b.append(g);
      // OnSetFocusText, the first time: the number of a reference designator, everything for the others
      if (name === "Reference" && !ro) initialFocus(text, selectReferenceNumber);
    },
    ok() {
      if (ro) return;
      // DIALOG_FIELD_PROPERTIES never validates the size's range: what was typed is taken (the old size when it is no length)
      const size = lenValue(els.size as HTMLInputElement) ?? fx.size;
      // FIELD_VALIDATOR on the text of a Reference, Footprint, Datasheet, Sheetname or Sheetfile field
      const fid: L.FieldId | null = item.kind === "symbol" || item.kind === "lib_symbol" ? (name === "Reference" ? "REFERENCE" : name === "Footprint" ? "FOOTPRINT" : name === "Datasheet" ? "DATASHEET" : null)
        : item.kind === "sheet" ? (/^Sheet ?name$/i.test(name) ? "SHEET_NAME" : isFile ? "SHEET_FILENAME" : null) : null;
      const verr = fid && !isFile ? L.fieldValidationError(fid, (els.text as HTMLInputElement).value) : "";
      if (verr) { void messageBox(verr, "Field Validation Error"); (els.text as HTMLInputElement).focus(); return false; }
      const userRef = se ? se.S.baseRefFromUser(se.sc, se.sheet, item.node, (els.text as HTMLInputElement).value) : null;
      if (userRef && userRef.error) { void messageBox(userRef.error); return false; }
      const staged = L.clone(item.node); const p = L.kids(staged, "property").find((q) => L.fieldName(q) === name) as SNode;
      const hv = (["left", "center", "right"] as const).find((v, i) => isOn(els["h" + i])) || row0.h, vv = (["top", "center", "bottom"] as const).find((v, i) => isOn(els["v" + i])) || row0.v;
      const row = L.rowFromField(p, [0, 0], false, item.node);
      // "Intersheet reference visibility is controlled globally…" when the box differs from Schematic Setup
      if (item.kind === "global_label" && name === "Intersheetrefs" && (els.visible as HTMLInputElement).checked !== !!drawingSettings().intersheets_ref_show) void messageBox(INTERSHEET_NOTICE, "Information");
      const typed = (els.text as HTMLInputElement).value;
      Object.assign(row, { value: isFile || generated ? row.value : xref ? xref.toKiids(typed) : typed, show: (els.visible as HTMLInputElement).checked, showName: (els.showName as HTMLInputElement).checked,
        autoplace: (els.autoplace as HTMLInputElement).checked, font: (els.font as FontPickerEl).value, size, bold: isOn(els.bold), italic: isOn(els.italic), color: col ? col.get() : fx.color,
        h: hv, v: vv, orient: isOn(els.vert) ? 90 : 0, x: lenValue(els.x as HTMLInputElement) ?? x0, y: lenValue(els.y as HTMLInputElement) ?? y0 });
      const moved = L.rowMoved(row, [0, 0]);
      const np = L.fieldFromRow(row, [0, 0]);
      if (apply) { apply(np); return undefined; }
      for (let j = 1; j < staged.length; j++) if (staged[j] === p) staged[j] = np;
      // a symbol's reference also lives in its instance data (SCH_SYMBOL::SetRef)
      if (userRef && se) se.S.setUserRef(se.sc, se.sheet, staged, userRef.base);   // SetUserRef( *aSheetPath, m_text ), m_text the base
      else if (name === "Reference" && item.kind === "symbol") { const here = sheetPathNow(doc); L.setInstanceData(staged, here.path, here.project, { reference: row.value }); }   // SetUserRef( *aSheetPath, m_text )
      if (els.unit) { const nu = Number((els.unit as HTMLSelectElement).value); if (nu && nu !== units0.unit) setSymbolUnitHere(doc, staged, nu); }
      let out = staged;
      if (moved) L.drop(out, "fields_autoplaced");
      else if (L.yes(out, "fields_autoplaced") && item.kind === "symbol") {   // the parent is autoplaced again (editFieldText)
        const H = schH(); const a = H && H.autoplaceNode(doc, Object.assign({}, item, { node: out }) as KItem); if (a) out = a;
      }
      // the parent rides the cursor (its edit flags are set: editFieldText stages nothing for it): it takes the edit, and
      // only the other units of an annotated multi-unit part are committed
      if (carried) {
        carried(out);
        if (item.kind === "symbol" && (name === "Value" || name === "Footprint" || name === "Datasheet") && JSON.stringify(out) !== JSON.stringify(item.node)) commitWithOtherUnits(ctx, item, out, [], `Edit ${name}`, "field:" + name);
        return undefined;
      }
      if (item.kind === "symbol" && (name === "Value" || name === "Footprint" || name === "Datasheet")) {
        // the value, footprint and datasheet fields are kept in sync in (annotated) multi-unit parts
        if (JSON.stringify(out) !== JSON.stringify(item.node)) commitWithOtherUnits(ctx, item, out, [KiCadCanvas.replaceChange(ctx.doc, Object.assign({}, item, { node: out, geom: [], bbox: null }) as KItem)], `Edit ${name}`, "field:" + name);
      } else commitItem(ctx, item, out, `Edit ${name}`);
      return undefined;
    },
  });
  return true;
}


// ---------------------------------------------------------------- line endings (createLineEndingControls)
/** MakeLineEndingBitmap as a small canvas glyph: a short line ending in the chosen shape (pointing left for the start). */
function endingGlyph(style: L.EndingStyle, atEnd: boolean): HTMLCanvasElement {
  const c = h("canvas", { width: 36, height: 14, class: "kd-ending-glyph", style: "width:36px;height:14px;vertical-align:middle" }) as HTMLCanvasElement;
  const g = c.getContext && c.getContext("2d"); if (!g) return c;
  const fg = getComputedStyle(document.body).getPropertyValue("--ink").trim() || "#222"; g.strokeStyle = fg; g.fillStyle = fg; g.lineWidth = 1.5;
  const y = 7, tip = atEnd ? 33 : 3, back = atEnd ? -1 : 1, L0 = 9, W = 8;
  const body0 = atEnd ? 3 : 33, body1 = style === "arrow" ? tip + back * L0 : style === "circle" || style === "square" ? tip + back * L0 / 2 : tip;
  g.beginPath(); g.moveTo(body0, y); g.lineTo(body1, y); g.stroke();
  g.beginPath();
  if (style === "arrow") { g.moveTo(tip, y); g.lineTo(tip + back * L0, y - W / 2); g.lineTo(tip + back * L0, y + W / 2); g.closePath(); g.fill(); }
  else if (style === "arrow_open") { g.moveTo(tip + back * L0, y - W / 2); g.lineTo(tip, y); g.lineTo(tip + back * L0, y + W / 2); g.stroke(); }
  else if (style === "circle") { g.ellipse(tip + back * L0 / 2, y, L0 / 2, W / 2, 0, 0, Math.PI * 2); g.fill(); }
  else if (style === "square") { g.rect(tip + back * L0 - (atEnd ? 0 : L0), y - W / 2, L0, W); g.fill(); }
  return c;
}
interface EndingsBlock { el: HTMLElement; apply(n: SNode): void; reset(): void }
/** The Start Shape / End Shape columns with Length / Width / Thickness and the help line, over one or more nodes. */
function endingsBlock(nodes: SNode[], ro: boolean, version: number): EndingsBlock {
  const off = ro;   // an older sheet is raised to LINE_ENDING_VERSION on save (chooseFileFormatVersion)
  const side = (key: "start_shape" | "end_shape", label: string) => {
    const sts = nodes.map((n) => L.readEndingState(n, key));
    const sty = L.common(sts.map((x) => x.style)), len = L.common(sts.map((x) => x.length)), wid = L.common(sts.map((x) => x.width)), thk = L.common(sts.map((x) => x.thickness));
    const opts: [string, string][] = L.ENDING_CHOICES.map(([v, t]) => [v, t]); if (sty === undefined) opts.push(["", "Leave unchanged"]);
    const glyphHost = h("span", { style: "display:inline-flex;align-items:center;min-width:38px" });
    const showGlyph = (v: string): void => { glyphHost.innerHTML = ""; if (v) glyphHost.append(endingGlyph(v as L.EndingStyle, key === "end_shape")); };
    const sel = select(opts, sty === undefined ? "" : sty, (v) => showGlyph(v), { id: "kd-ln-" + key, disabled: off }); showGlyph(sel.value);
    const box = (v: number | undefined, id: string): HTMLInputElement => { const i = lenBox(v, id); if (v === undefined) i.value = INDETERMINATE_ACTION; i.disabled = off; return i; };
    const l = box(len, `kd-ln-${key}-length`), w = box(wid, `kd-ln-${key}-width`), t = box(thk, `kd-ln-${key}-thickness`);
    const col = h("div", { class: "kd-fmt", style: "display:grid;grid-template-columns:max-content auto max-content;gap:3px 6px;align-items:center" },
      h("label", null, label), h("span", { style: "display:flex;gap:4px;align-items:center" }, glyphHost, sel), h("span"),
      h("label", { style: "padding-left:15px" }, "Length:"), l, units(), h("label", { style: "padding-left:15px" }, "Width:"), w, units(), h("label", { style: "padding-left:15px" }, "Thickness:"), t, units());
    const apply = (n: SNode): void => {
      const cur = L.readEndingState(n, key);
      if (sel.value) cur.style = sel.value as L.EndingStyle;
      const lv = lenValue(l), wv = lenValue(w), tv = lenValue(t);
      if (lv !== undefined) cur.length = Math.max(0, lv); if (wv !== undefined) cur.width = Math.max(0, wv); if (tv !== undefined) cur.thickness = Math.max(0, tv);
      if (cur.style === "none") { if (L.kid(n, key)) L.writeEndingState(n, key, cur); return; }
      const before = L.kid(n, key) ? KiCadCanvas.serialize(L.kid(n, key) as SNode) : "";
      const probe = L.clone(n); L.writeEndingState(probe, key, cur);
      if (KiCadCanvas.serialize(L.kid(probe, key) as SNode) !== before) L.writeEndingState(n, key, cur);
    };
    const reset = (): void => { if (off) return; sel.value = "none"; showGlyph("none"); for (const i of [l, w, t]) i.value = fmtLen(0); };
    return { col, apply, reset };
  };
  const a = side("start_shape", "Start Shape:"), b = side("end_shape", "End Shape:");
  const el = h("div", { id: "kd-ln-endings", style: "margin-top:10px" }, h("div", { style: "display:flex;gap:20px" }, a.col, b.col), h("p", { class: "kd-note", style: "font-style:italic;margin:8px 0 0" }, L.ENDINGS_HELP));
  return { el, apply: (n) => { if (off) return; a.apply(n); b.apply(n); }, reset: () => { a.reset(); b.reset(); } };
}

// ---------------------------------------------------------------- lines, wires & buses, junctions (several at once)
function strokeDialog(ctx: Ctx, items: KItem[], kind: "lines" | "wires"): void {
  ensureCss();
  const ro = !!ctx.viewOnly, strokes = items.filter((i) => i.kind !== "junction").map((i) => L.readStroke(i.node)), juncs = items.filter((i) => i.kind === "junction");
  const w = L.common(strokes.map((s) => s.width)), sty = L.common(strokes.map((s) => s.style)), c = L.common(strokes.map((s) => s.color));
  const jd = L.common(juncs.map((j) => L.readJunction(j.node).diameter));
  let width: HTMLInputElement, style: HTMLSelectElement, jsize: HTMLInputElement | null = null, col: Swatch | null = null, colTouched = false, ends: EndingsBlock | null = null;
  // lineTypeNames (Solid … Dash-Dot-Dot); the wire & bus list ends with DEFAULT_WIRE_STYLE_LABEL, the line list has no
  // Default entry (a default-styled line shows DEFAULT_LINE_STYLE_LABEL, "Solid"); mixed styles add INDETERMINATE_STYLE
  const named = L.LINE_STYLES.filter(([v]) => v !== "default");
  const styles: [string, string][] = kind === "wires" ? [...named, ["default", "Default"]] : named;
  if (sty === undefined) styles.push(["", "Leave unchanged"]);
  const sty0 = sty === undefined ? "" : kind === "lines" && sty === "default" ? "solid" : sty;
  KD().open({
    title: kind === "lines" ? "Line Properties" : "Wire & Bus Properties", width: kind === "lines" ? 620 : 420, readOnly: ro,
    // DIALOG_WIRE_BUS_PROPERTIES::resetDefaults
    // DIALOG_WIRE_BUS_PROPERTIES::resetDefaults / DIALOG_LINE_PROPERTIES::resetDefaults (width 0, colour unspecified,
    // DEFAULT_LINE_STYLE_LABEL; both ending shapes None and their six sizes 0)
    extra: !ro ? [{ label: "Default", fn: () => { width.value = fmtLen(0); if (col) { col.set(null); colTouched = true; } style.value = kind === "wires" ? "default" : "solid"; if (jsize && !jsize.disabled) jsize.value = fmtLen(0); if (ends) ends.reset(); } }] : [],
    build(b) {
      const g = h("div", { class: "kd-fmt" });
      width = lenBox(w, "kd-ln-width"); if (w === undefined) width.value = INDETERMINATE_ACTION;
      g.append(h("label", null, kind === "lines" ? "Width:" : "Wire/bus width:"), h("span", { style: "display:flex;gap:6px;align-items:center" }, width, units()), h("span"));
      col = swatch(c === undefined ? null : c, "kd-ln-color", () => { colTouched = true; }, ro);
      g.append(h("label", null, "Color:"), col.el, h("span"));
      style = select(styles, sty0, undefined, { id: "kd-ln-style", disabled: ro, icons: L.LINE_STYLE_ICONS });
      g.append(h("label", null, "Style:"), style, h("span"));
      if (kind === "wires") {
        jsize = lenBox(jd, "kd-ln-jsize"); jsize.disabled = ro || !juncs.length; if (!juncs.length || jd === undefined) jsize.value = INDETERMINATE_ACTION;
        g.append(h("label", null, "Junction size:"), h("span", { style: "display:flex;gap:6px;align-items:center" }, jsize, units()), h("span"));
      }
      b.append(g);
      if (kind === "lines") { ends = endingsBlock(items.map((i) => i.node), ro, Number((ctx.doc as KDoc & { version?: number }).version) || 0); b.append(ends.el); }
      // the two help labels under the controls (dialog_wire_bus_properties_base / dialog_line_properties_base)
      b.append(h("p", { class: "kd-note", style: "margin:8px 0 0" }, kind === "lines" ? "Set width to 0 to use schematic's default line width." : "Set width to 0 to use netclass's wire/bus widths."),
        h("p", { class: "kd-note", style: "margin:2px 0 0" }, "Clear color to use Schematic Editor colors."));
    },
    ok() {
      if (ro) return;
      const nw = lenValue(width), ns = style.value && style.value !== sty0 ? style.value : undefined, nj = jsize ? lenValue(jsize) : undefined;
      const changes: KChange[] = [];
      for (const it of items) {
        const n = L.clone(it.node);
        if (it.kind === "junction") { if (nj !== undefined) L.writeJunction(n, { diameter: nj }); if (colTouched && col) L.writeJunction(n, { color: col.get() }); }
        else { L.writeStroke(n, { width: nw, style: ns, color: colTouched && col ? col.get() : undefined }); if (ends) ends.apply(n); }
        if (JSON.stringify(n) !== JSON.stringify(it.node)) changes.push(KiCadCanvas.replaceChange(ctx.doc, Object.assign({}, it, { node: n, geom: [], bbox: null }) as KItem));
      }
      // DIALOG_LINE_PROPERTIES: "Edit Line" / "Edit Lines"; DIALOG_WIRE_BUS_PROPERTIES: "Edit Wire/Bus" / "Edit Wires/Buses"
      const many = items.length !== 1;
      if (changes.length) ctx.commit(changes, kind === "lines" ? (many ? "Edit Lines" : "Edit Line") : (many ? "Edit Wires/Buses" : "Edit Wire/Bus"));
      return undefined;
    },
  });
}
function junctionDialog(ctx: Ctx, items: KItem[]): void {
  ensureCss();
  const ro = !!ctx.viewOnly, vals = items.map((i) => L.readJunction(i.node));
  const d = L.common(vals.map((v) => v.diameter)), c = L.common(vals.map((v) => v.color));
  let dia: HTMLInputElement, col: Swatch | null = null, colTouched = false;
  KD().open({
    title: "Junction Properties", width: 400, readOnly: ro,
    // SetupStandardButtons( { { wxID_APPLY, _( "Default" ) } } ): resetDefaults puts 0 and no colour back
    extra: ro ? undefined : [{ label: "Default", fn: () => { dia.value = fmtLen(0); if (col) col.set(null); colTouched = true; } }],
    build(b) {
      const g = h("div", { class: "kd-fmt" });
      dia = lenBox(d, "kd-jn-diameter"); if (d === undefined) dia.value = INDETERMINATE_ACTION;
      g.append(h("label", null, "Diameter:"), h("span", { style: "display:flex;gap:6px;align-items:center" }, dia, units()), h("span"));
      col = swatch(c === undefined ? null : c, "kd-jn-color", () => { colTouched = true; }, ro);
      g.append(h("label", null, "Color:"), col.el, h("span"));
      b.append(g, h("p", { class: "kd-note", style: "margin:8px 0 0" }, "Set diameter to 0 to use schematic's junction dot size."), h("p", { class: "kd-note", style: "margin:2px 0 0" }, "Clear color to use Schematic Editor colors."));
    },
    ok() {
      if (ro) return;
      const nd = lenValue(dia); const changes: KChange[] = [];
      for (const it of items) {
        const n = L.clone(it.node); L.writeJunction(n, { diameter: nd, color: colTouched && col ? col.get() : undefined });
        if (JSON.stringify(n) !== JSON.stringify(it.node)) changes.push(KiCadCanvas.replaceChange(ctx.doc, Object.assign({}, it, { node: n, geom: [], bbox: null }) as KItem));
      }
      if (changes.length) ctx.commit(changes, items.length === 1 ? "Edit Junction" : "Edit Junctions");
      return undefined;
    },
  });
}

// ---------------------------------------------------------------- DIALOG_SHAPE_PROPERTIES / DIALOG_IMAGE_PROPERTIES
/** EDA_SHAPE::GetFriendlyName (the title is "%s Properties"). */
const SHAPE_NAMES: Record<string, string> = { rectangle: "Rectangle", circle: "Circle", arc: "Arc", bezier: "Curve", polyline: "Polygon", rule_area: "Rule Area" };
function shapeDialog(ctx: Ctx, item: KItem): void {
  ensureCss();
  const ro = !!ctx.viewOnly, st = L.readStroke(item.node), fl = L.readFill(item.node), name = SHAPE_NAMES[item.kind] || "Shape", rule = item.kind === "rule_area";
  const els: Record<string, HTMLInputElement | HTMLSelectElement> = {}; let bc: Swatch | null = null, fc: Swatch | null = null;
  const withEnds = L.supportsEndings(item.kind, item.node); let ends: EndingsBlock | null = null;
  KD().open({
    title: `${name} Properties`, width: withEnds ? 620 : 440, readOnly: ro,
    build(b) {
      itemColorsOverriddenNotice(b);
      // the rule area's boxes first (dialog_shape_properties_base.cpp): simulation, board, DNP, bill of materials
      if (rule) {
        const a = h("div", { style: "margin-bottom:8px" });
        const tips: Record<string, string> = {
          on_board: "This is useful for adding symbols that only get exported to the bill of materials but\nnot required to layout the board such as mechanical fasteners and enclosures",
          in_bom: "This is useful for adding symbols for board footprints such as fiducials\nand logos that you do not want to appear in the bill of materials export" };
        for (const [k, label] of [["exclude_from_sim", "Exclude from simulation"], ["on_board", "Exclude from board"], ["dnp", "Do not populate"], ["in_bom", "Exclude from bill of materials"]] as [string, string][]) {
          const inv = k === "in_bom" || k === "on_board"; const on = L.kid(item.node, k) ? (inv ? !L.yes(item.node, k) : L.yes(item.node, k)) : false;
          const c = checkbox(label, on, undefined, { id: "kd-sh-" + k, title: tips[k], disabled: ro }); els[k] = c.querySelector("input") as HTMLInputElement; a.append(c);
        }
        b.append(a);
      }
      const g = h("div", { class: "kd-fmt" });
      const hasBorder = st.width >= 0;
      const bw = lenBox(hasBorder ? st.width : undefined, "kd-sh-width"); els.width = bw; bw.disabled = ro || !hasBorder;
      // m_borderStyleCombo: lineTypeNames only (no "Default"); a default-styled border shows Solid
      const style = select(L.LINE_STYLES.filter(([v]) => v !== "default"), st.style === "default" ? "solid" : st.style, undefined, { id: "kd-sh-style", disabled: ro || !hasBorder, icons: L.LINE_STYLE_ICONS }); els.style = style;
      bc = swatch(st.color, "kd-sh-bcolor", undefined, ro || !hasBorder);
      // onBorderChecked: ticked with no (a negative) width, the default line thickness
      const border = checkbox("Border", hasBorder, (on) => { bw.disabled = !on; style.disabled = !on; if (bc) bc.enable(on); if (on && lenValue(bw) === undefined) bw.value = fmtLen(defaultLineThickness()); }, { id: "kd-sh-border", disabled: ro });
      els.border = border.querySelector("input") as HTMLInputElement;
      g.append(h("span"), border, h("span"), h("label", null, "Width:"), h("span", { style: "display:flex;gap:6px;align-items:center" }, bw, units()), h("span"),
        h("label", null, "Color:"), bc.el, h("span"), h("label", null, "Style:"), style, h("span"));
      const fill = select(L.FILL_MODES, fl.mode, (v) => { if (fc) fc.enable(v !== "none"); }, { id: "kd-sh-fill", disabled: ro }); els.fill = fill;
      fc = swatch(fl.color, "kd-sh-fcolor", undefined, ro || fl.mode === "none");
      const note1 = h("p", { class: "kd-note", id: "kd-sh-note-width", style: "margin:4px 0 6px;grid-column:1 / -1" }, "Set border width to 0 to use schematic's default line width.");
      g.append(note1, h("label", null, "Fill:"), fill, h("span"), h("label", null, "Fill color:"), fc.el, h("span"));
      b.append(g, h("p", { class: "kd-note", id: "kd-sh-note-color", style: "margin:8px 0 0" }, "Clear colors to use Schematic Editor colors."));
      if (withEnds) { ends = endingsBlock([item.node], ro, Number((ctx.doc as KDoc & { version?: number }).version) || 0); b.append(ends.el); }
    },
    ok() {
      if (ro) return;
      const n = L.clone(item.node), on = (els.border as HTMLInputElement).checked;
      L.writeStroke(n, { width: on ? Math.max(0, lenValue(els.width as HTMLInputElement) ?? 0) : undefined, style: els.style.value, color: bc ? bc.get() : st.color });
      if (!on) { const s = L.kid(n, "stroke"); const wd = s && L.kid(s, "width"); if (wd) wd[1] = -1 as unknown as SNode; }
      L.writeFill(n, els.fill.value, fc ? fc.get() : fl.color);
      if (ends) ends.apply(n);
      if (rule) for (const k of ["exclude_from_sim", "in_bom", "on_board", "dnp"]) { const e = els[k] as HTMLInputElement | undefined; if (!e) continue; const inv = k === "in_bom" || k === "on_board"; if (L.kid(n, k) || e.checked) L.setYes(n, k, inv ? !e.checked : e.checked, ["stroke"], true); }
      commitItem(ctx, item, n, `Edit ${name}`);
      return undefined;
    },
  });
}
/** DIALOG_IMAGE_PROPERTIES: the board's reference-image dialog in its eeschema form (refimage.ts). */
function imageDialog(ctx: Ctx, item: KItem): void { refImageDialog(ctx as unknown as ToolCtx, item, true); }

// ---------------------------------------------------------------- DIALOG_SHEET_PIN_PROPERTIES
/**
 * Sheet Pin Properties (dialog_sheet_pin_properties_base.cpp, SCH_EDIT_TOOL::Properties on a SCH_SHEET_PIN_T): Name
 * (a wxComboBox of the sub-sheet's hierarchical label names; picking one takes that label's shape) with "Syntax help",
 * the Shape radios and Formatting (font, bold / italic, text size, colour).  The pin is a child of the sheet, so the
 * commit modifies the sheet (commit.Modify( m_sheetPin->GetParent() )).
 */
export function openSheetPinDialog(ctx: Ctx, sheet: KItem, index: number): boolean {
  const pin0 = L.kids(sheet.node, "pin")[index]; if (!pin0) return false;
  ensureCss();
  const ro = !!ctx.viewOnly, st = L.readSheetPin(pin0), doc = ctx.doc;
  const labels: { name: string; shape: string }[] = [];
  let nameIn: HTMLInputElement | null = null, combo: ReturnType<typeof comboBox> | null = null, fontSel: FontPickerEl | null = null, sizeIn: HTMLInputElement | null = null;
  let boldB: HTMLButtonElement | null = null, italB: HTMLButtonElement | null = null, color: Swatch | null = null, body: HTMLElement | null = null;
  // TransferDataToWindow: every hierarchical label of the sheet's screen, once each
  const entry = sheetFileEntry(sheet);
  if (entry) void readDoc(entry.docId, "kicad_sch").then((sub: KDoc | null) => {
    if (!sub) return;
    for (const it of sub.items.values()) if (it.kind === "hierarchical_label") { const n = L.str(it.node[1]); if (!labels.some((l) => l.name === n)) { const sh = L.kid(it.node, "shape"); labels.push({ name: n, shape: sh ? L.str(sh[1]) : "input" }); } }
    if (combo) combo.setOptions(labels.map((l) => l.name));
  }).catch(() => undefined);
  KD().open({
    title: "Sheet Pin Properties", width: 560, readOnly: ro,
    build(b) {
      body = b;
      nameIn = textInput(L.unescapeString(st.text), undefined, { id: "kd-spin-name", disabled: ro, style: "width:100%" });
      const nameHost = h("div", { style: "min-width:0" }, nameIn);
      combo = comboBox(nameIn, labels.map((l) => l.name));   // wraps the input where it stands
      // onComboBox: a name matching a hierarchical label (case-insensitively) takes the label's shape
      nameIn.addEventListener("change", () => {
        const v = (nameIn as HTMLInputElement).value.toLowerCase(), lab = labels.find((l) => l.name.toLowerCase() === v); if (!lab || !body) return;
        const r = body.querySelector(`input[name="kd-spin-shape"][value="${lab.shape}"]`) as HTMLInputElement | null; if (r) r.checked = true;
      });
      const link = h("a", { href: "#", "data-k": "syntax-help", title: "Show syntax help window", onclick: (ev: Event) => { ev.preventDefault(); syntaxHelp(false); } }, "Syntax help");
      b.append(h("div", { style: "display:grid;grid-template-columns:max-content 1fr;gap:4px 8px;align-items:center" },
        h("label", null, "Name:"), nameHost, h("span"), h("span", { style: "text-align:right;padding-right:2px" }, link)));
      const row = h("div", { style: "display:flex;gap:12px;align-items:stretch;margin-top:4px" });
      const sh = h("div"); KD().staticBox(sh, "Shape").append(radioGroup("kd-spin-shape", L.labelShapes("sheet_pin"), st.shape, undefined, 1)); row.append(sh);
      const fm = h("div", { style: "flex:1" }), fbox = KD().staticBox(fm, "Formatting"), grd = h("div", { class: "kd-fmt" });
      fontSel = fontPicker(doc, st.font, { id: "kd-spin-font", style: "width:200px", disabled: ro });
      boldB = toggle("text_bold", "Bold", st.bold, "kd-spin-bold"); italB = toggle("text_italic", "Italic", st.italic, "kd-spin-italic");
      grd.append(h("label", null, "Font:"), h("span", { style: "display:flex;gap:6px;align-items:center" }, fontSel, h("span", { class: "kd-sep" }), boldB, italB, h("span", { class: "kd-sep" })), h("span"));
      sizeIn = lenBox(st.size, "kd-spin-size"); color = swatch(st.color, "kd-spin-color", undefined, ro);
      grd.append(h("label", null, "Text size:"), h("span", { style: "display:flex;gap:3px;align-items:center" }, sizeIn, units(), h("label", { style: "margin-left:15px;margin-right:2px" }, "Color:"), color.el), h("span"));
      fbox.append(grd); row.append(fm); b.append(row);
      initialFocus(nameIn);
    },
    ok() {
      if (ro || !body || !nameIn) return;
      // SCH_NETNAME_VALIDATOR( true ) on the name ("Invalid signal name"), then the empty check
      const bad = L.netNameError(nameIn.value); if (bad) { const box = nameIn; void messageBox(bad, "Invalid signal name").then(() => box.focus()); return false; }
      const err = L.sheetPinNameError(nameIn.value); if (err) { void messageBox(err); return false; }
      // DIALOG_SHEET_PIN_PROPERTIES never validates the size's range
      const size = (sizeIn ? lenValue(sizeIn) : undefined) ?? st.size;
      const cur = ctx.doc.items.get(sheet.id) || sheet, n = L.clone(cur.node), pin = L.kids(n, "pin")[index]; if (!pin) return;
      L.writeSheetPin(pin, { text: nameIn.value, shape: radioValue(body, "kd-spin-shape") || st.shape, font: fontSel ? fontSel.value : st.font, size,
        bold: boldB ? isOn(boldB) : st.bold, italic: italB ? isOn(italB) : st.italic, color: color ? color.get() : st.color });
      commitItem(ctx, cur, n, "Edit Sheet Pin Properties");
      return undefined;
    },
  });
  return true;
}
/** The sheet pin of `sheet` under `p` (or the cursor): the selection tool picks the sheet, KiCad the pin. */
function sheetPinUnderCursor(ctx: Ctx, sheet: KItem, p?: [number, number]): number {
  const S = CollabTools.sch ? CollabTools.sch.state as { cursor?: [number, number] } : null, cur = p || (S && S.cursor); if (!cur) return -1;
  return L.sheetPinAt(sheet.node, cur, 3 / ((ctx as Ctx & { pxPerMm?: number }).pxPerMm || 4));
}
/** A double-click: the Sheet Pin Properties of the pin under `p` on any sheet of the page; true when one opened. */
export function schSheetPinAt(ctx: ToolCtx, p: [number, number]): boolean {
  if (!ctx.doc || ctx.doc.type !== "sch") return false;
  for (const it of ctx.doc.items.values()) {
    if (it.kind !== "sheet") continue;
    const i = sheetPinUnderCursor(ctx as Ctx, it, p); if (i >= 0) return openSheetPinDialog(ctx as Ctx, it, i);
  }
  return false;
}

// ---------------------------------------------------------------- dispatch
const SHAPE_KINDS = new Set(["rectangle", "circle", "arc", "bezier", "rule_area"]);
/** kicad-dialogs.js openItem asks this first; true when an eeschema dialog took the item. */
export function schItemDialog(ctx: ToolCtx, item: KItem, opts: ItemOpts = {}): boolean {
  if (!ctx.doc || ctx.doc.type !== "sch" || !item) return false;
  const c = ctx as Ctx, k = item.kind;
  if (L.LABEL_KINDS.has(k)) { openLabelDialog(c, item, opts); return true; }
  if (k === "text" || k === "text_box") { openTextDialog(c, item, opts); return true; }
  if (opts.onCreate && k !== "sheet") return false;   // other new items keep the generic sheet
  if (k === "polyline" && L.isGraphicLine(k, item.node)) { strokeDialog(c, [item], "lines"); return true; }
  if (k === "polyline") { shapeDialog(c, item); return true; }   // a polygon (SCH_SHAPE): DIALOG_SHAPE_PROPERTIES
  if (k === "wire" || k === "bus" || k === "bus_entry") { strokeDialog(c, [item], "wires"); return true; }
  if (k === "junction") { junctionDialog(c, [item]); return true; }
  if (SHAPE_KINDS.has(k)) { shapeDialog(c, item); return true; }
  if (k === "image") { imageDialog(c, item); return true; }
  if (k === "no_connect") return true;              // SCH_NO_CONNECT_T: nothing happens
  if (k === "sheet" && !opts.onCreate) { const pin = sheetPinUnderCursor(c, item); if (pin >= 0 && openSheetPinDialog(c, item, pin)) return true; }
  if (k === "sheet") { openSheetProperties(c, item, opts); return true; }
  if (k === "symbol") { openSymbolProperties(c, item, { pinMapPage: !!opts.pinMapPage, carried: opts.carried }); return true; }
  if (k === "table") { schTableDialog(ctx, item, undefined, { cellEditor: (ta) => textVarAutocomplete(ta, (x) => contextualTextVars(c.doc, x)) }); return true; }   // SCH_EDIT_TOOL::Properties, SCH_TABLE_T: DIALOG_TABLE_PROPERTIES
  return false;
}
export function schFieldDialog(ctx: ToolCtx, item: KItem, name: string, opts?: { carried?(node: SNode): void }): boolean {
  if (!ctx.doc || ctx.doc.type !== "sch" || !item) return false;
  return openFieldDialog(ctx as Ctx, item, name, undefined, opts && opts.carried ? opts.carried : undefined);
}
function selectedIds(): Set<string> {
  const ids = new Set<string>(E.selection); if (E.selected) ids.add(E.selected.id);
  const S = CollabTools.sch ? CollabTools.sch.state as { sel?: string | null; multi?: Iterable<string> | null } : null;
  if (S && S.sel) ids.add(S.sel); if (S && S.multi) for (const i of S.multi) ids.add(i);
  return ids;
}
/**
 * SCH_EDIT_TOOL::Properties for the schematic (E / double-click with a selection): true when handled.  With
 * nothing selected and the cursor over the title block, Page Settings.
 */
export function schProperties(): boolean {
  if (!E.kdoc || E.kdoc.type !== "sch") return false;
  const ctx = toolCtx() as Ctx;
  const items = Array.from(selectedIds()).map((id) => (E.kdoc as KDoc).items.get(id)).filter((x): x is KItem => !!x);
  // SCH_GROUP_T: ACTIONS::groupProperties (the group is the whole selection, as a click on a member selects it)
  if (schGroupPropertiesForSelection(ctx)) return true;
  const t = L.propertiesTarget(items.map((i) => ({ id: i.id, kind: i.kind, node: i.node })));
  if (t.dialog === "lines") { strokeDialog(ctx, items, "lines"); return true; }
  if (t.dialog === "junctions") { junctionDialog(ctx, items); return true; }
  if (t.dialog === "wires") { strokeDialog(ctx, items, "wires"); return true; }
  if (t.dialog === "mixed") { toast("Use Properties panel to edit properties common to selected items."); return true; }
  if (t.dialog === "item") { (KDialogs as KDialogsApi).openItem(ctx, items[0]); return true; }
  if (t.dialog === "none" && items.length) return true;   // a no-connect
  // nothing selected, the cursor over the title block: Page Settings
  const S = CollabTools.sch ? CollabTools.sch.state as { cursor?: [number, number] } : null, cur = S && S.cursor, page = (E.kdoc as KDoc & { page?: [number, number] }).page;
  if (!items.length && cur && page && overDrawingSheet(cur)) { openPageSettings(); return true; }
  return false;
}
/** SCH_EDIT_TOOL propertiesCondition's empty-selection case: the drawing sheet shows and an item of it lies within five pixels. */
export function overDrawingSheet(p: [number, number]): boolean {
  const doc = E.kdoc as KDoc | null; if (!doc || doc.type !== "sch") return false;
  const ppm = (toolCtx() as Ctx).pxPerMm || 1;
  return KiCadCanvas.hitTestDrawingSheet(doc, p[0], p[1], 5 / ppm);
}
/** Hook the dialogs into kicad-dialogs.js (called once from dialogs/index.ts). */
export function installSchItemDialogs(): void {
  const kd = (window as unknown as { KDialogs?: Record<string, unknown> }).KDialogs; if (!kd) return;
  kd.schItemDialog = schItemDialog; kd.schFieldDialog = schFieldDialog; kd.schSheetPinAt = schSheetPinAt; kd.confirm = confirmBox; kd.messageBox = messageBox; kd.schProperties = schProperties; kd.overDrawingSheet = overDrawingSheet;
  void HL;
}
