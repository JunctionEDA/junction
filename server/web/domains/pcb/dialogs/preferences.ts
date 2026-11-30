// dialogs/preferences.ts — Preferences → Preferences… (Ctrl+,) in both editors: KiCad's paged dialog with the panels
// that mean something in a browser.  Common > Mouse and Touchpad (common/dialogs/panel_mouse_settings), Hotkeys
// (panel_hotkeys_editor, read-only here); Schematic Editor > Display Options, Grids, Editing Options, Colors;
// PCB Editor > Display Options, Grids, Origins & Axes, Editing Options, Colors; Footprint Editor > Colors.  Everything is kept in localStorage (prefs.ts) and applied on OK.
import { boardFontFaces } from "../editor/pcbdialogs/text-graphics";
import { trapTab } from "../tools/kicad-dialogs/shell";
import { E, isSch, requestRender, setToggles, store, toast } from "./editor";
import { colorPicker, fromHex, toHex } from "../editor/pcbdialogs/color-picker";
import { IS_MAC, keyName, modName } from "../../../shared/keys";
import { hotkeysPanel } from "./hotkeys-panel";
import { menuMeta, type UserHotkeys } from "../menuspec";
import { formatLength } from "../tools/props/numeric";
import { KD, checkbox, h, popupMenu, promptText, select, textInput } from "./dom";
import { SCH_COLOR_ITEMS, fpColorItems, hiddenByBackground, newUserBoardTheme, newUserTheme, pcbColorItems, schExtraColors, sameColor, storableBoardColors, themeNameError, type UserSchTheme } from "./color-themes";
import { PREVIEW_BOARD } from "./color-preview-board";
import { colorSwatch, colorText, parseColor, type RGBA } from "../../../shared/components/colorswatch";
import { lenField, messageBox } from "../editor/pcbdialogs/ui";
import { gridMessageText, loadUnits, messageText, unitName } from "../../../shared/units";
import { boardColorsOf, boardThemeId, isReadOnlyTheme, saveUserSchTheme, savedBoardColors, setSnapAllLayersPref, snapAllLayersPref, storeSessionBoardColors } from "./prefs";
import { DEFAULT_PREFS, SIM_MOUSE_DEFAULTS, SIM_TRACKPAD_DEFAULTS, schThemeList, GRID_MIN_SPACING_RANGE, GRID_THICKNESS_CHOICES, clonePrefs, editorId, gridLabel, savePrefs, scaleOf, type EditorId, type GalPrefs, type Prefs, type SimWheel } from "./prefs";
import { clearDialogState, clearDontShowAgain, clearFileHistory, resetProgramSettings } from "./maintenance";
import { askConfirm } from "../../../shared/components/msgbox";
import type { Units } from "../../../shared/store";
import { getThemeMode, setThemeMode, type ThemeMode } from "../../../shared/theme";
import { getInactiveMode, layerDisplayName, setInactiveMode } from "../editor/panels/appearance";
import { wakatimePage, type WakaPage } from "./wakatime";
import { engineEnabled, setEngineEnabled } from "../engine/bridge";
import { cleanFieldTemplates, fieldTemplatesPage, symColorsPage, symDisplayPage, symEditingPage } from "./preferences-sym";
import { assignScrollMod, type ScrollMod } from "../editor/wheel-model";
import { bitmapButton, kicadIcon } from "../../../shared/components/kicon-dom";

const MIL = 0.0254;


const units = (): Units => (E.units === "in" || E.units === "mil" ? E.units : "mm") as Units;
/** A length typed in a grid field: a number in the user units, or with its own unit ("25 mil", "0.5mm", "0.1 in"). */
function parseUserLen(text: string): number | null {
  const m = /^\s*([0-9]*[.,]?[0-9]+)\s*(mm|mils?|in|"|th)?\s*$/i.exec(text); if (!m) return null;
  const v = parseFloat(m[1].replace(",", ".")), u = (m[2] || units()).toLowerCase();
  return u === "mm" ? v : u === "in" || u === '"' ? v * 25.4 : v * MIL;
}
/**
 * UNIT_BINDER::Validate( 0.001, 1000, MM ) of a grid size field: "X must be at least 0.001 mm." / "… must be less than
 * 1000 mm." with the bound in the user units (StringFromValue with the unit text); a value that is no number is 0.
 */
export function gridRangeMessage(label: string, mm: number | null, u: Units, ed: EditorId): string {
  const v = mm === null ? 0 : mm, scale = scaleOf(ed);
  if (v < 0.001) return `${label} must be at least ${formatLength(0.001, u, scale)}.`;
  if (v > 1000) return `${label} must be less than ${formatLength(1000, u, scale)}.`;
  return "";
}
/**
 * DIALOG_GRID_SETTINGS ("Grid Settings"): Name (optional), X and Y in the user units, Linked.  It opens over the
 * Preferences dialog; an existing grid shows Linked ticked when X == Y (Y then disabled), a new one unticked.
 * Unticking Linked copies X into Y (OnLinkedChecked).  OK checks the range (0.001 to 1000 mm) of X, and of Y when not
 * linked; a linked grid takes X for Y.
 */
export function gridSettingsDialog(grid: { mm: number; my?: number; name: string } | null, ed: EditorId): Promise<{ mm: number; my: number; name: string } | null> {
  return new Promise((resolve) => {
    const u = units(), show = (mm: number): string => messageText(mm, u, scaleOf(ed), false).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
    const gy = grid ? (grid.my && grid.my > 0 ? grid.my : grid.mm) : 0, isLinked = !!grid && Math.abs(gy - grid.mm) < 1e-9;
    const name = h("input", { type: "text", id: "kd-grid-name", value: grid ? grid.name : "" });
    const x = h("input", { type: "text", id: "kd-grid-x", value: grid ? show(grid.mm) : "" }) as HTMLInputElement, y = h("input", { type: "text", id: "kd-grid-y", value: grid ? show(gy) : "", disabled: isLinked }) as HTMLInputElement;
    const linked = h("input", { type: "checkbox", id: "kd-grid-linked", checked: isLinked }) as HTMLInputElement;
    linked.addEventListener("change", () => { if (!linked.checked) y.value = x.value; y.disabled = linked.checked; });
    const unit = (): HTMLElement => h("span", { class: "ro" }, u === "mil" ? "mils" : u);
    const body = h("div", { class: "kd-body" }, h("div", { class: "kv", style: "grid-template-columns:max-content 1fr max-content;align-items:center" },
      h("label", { for: "kd-grid-name" }, "Name:"), name, h("span", { class: "ro" }, "(optional)"),
      h("label", { for: "kd-grid-x" }, "X:"), x, unit(),
      h("span"), h("label", { class: "kd-chk" }, linked, "Linked"), h("span"),
      h("label", { for: "kd-grid-y" }, "Y:"), y, unit()));
    const done = (ok: boolean): void => {
      if (!ok) { ov.remove(); resolve(null); return; }
      const mm = parseUserLen(x.value);
      // TransferDataFromWindow: m_gridSizeX.Validate( 0.001, 1000, MM ) fails, so "Grid size X out of range."; the
      // binder's own message (DisplayErrorMessage from its delayed focus event) comes up over it and focuses the field.
      // Y likewise when it is not linked to X.
      const bx = gridRangeMessage("X", mm, u, ed);
      if (bx) { messageBox("Error", "Grid size X out of range."); messageBox("Error", bx); x.focus(); x.select(); return; }
      const my = linked.checked ? mm : parseUserLen(y.value);
      const by = linked.checked ? "" : gridRangeMessage("Y", my, u, ed);
      if (by) { messageBox("Error", "Grid size Y out of range."); messageBox("Error", by); y.focus(); y.select(); return; }
      ov.remove(); resolve({ mm: +(mm as number).toFixed(6), my: +(my as number).toFixed(6), name: name.value });
    };
    const okB = h("button", { class: "btn primary", type: "button", onclick: () => done(true) }, "OK"), cancel = h("button", { class: "btn", type: "button", onclick: () => done(false) }, "Cancel");
    const dlg = h("div", { class: "kd-dialog", role: "dialog", "aria-label": "Grid Settings", style: "width:360px;min-width:0" }, h("div", { class: "kd-title" }, h("span", null, "Grid Settings")), body, h("div", { class: "kd-foot" }, cancel, okB));
    const ov = h("div", { class: "kd-overlay kd-prompt", style: "z-index:70" }, dlg);
    ov.addEventListener("keydown", (ev) => { ev.stopPropagation(); if (ev.key === "Tab") trapTab(ev, ov); if (ev.key === "Enter") { ev.preventDefault(); done(true); } else if (ev.key === "Escape") { ev.preventDefault(); done(false); } });
    document.body.append(ov); name.focus();
  });
}

/** pcb-tools.js's arc editing mode (APP_SETTINGS m_ArcEditMode, also switched from the Arc toolbar group and Ctrl+Space). */
type ArcEditTools = { arcEditMode(): number; setArcEditMode(m: number): void; angleSnapMode?(): string; setAngleSnap?(ctx: null, mode: string): string };
/** The board's curved ratsnest flag (PCB_DISPLAY_OPTIONS m_DisplayRatsnestLinesCurved, also View > Curved Ratsnest Lines). */
const ratsnestState = (): { curvedRatsnest: boolean; setCurvedRatsnest(on: boolean): void } | null => { const k = (window as unknown as { KiCadCanvas?: { pcbSizes?: { state?: { curvedRatsnest: boolean; setCurvedRatsnest(on: boolean): void } } } }).KiCadCanvas; return (k && k.pcbSizes && k.pcbSizes.state) || null; };
const pcbTools = (): ArcEditTools | null => { const t = (window as unknown as { PcbTools?: Partial<ArcEditTools> }).PcbTools; return t && t.arcEditMode && t.setArcEditMode ? (t as ArcEditTools) : null; };

/** The edits of an open Preferences dialog, kept when a page is reset (the dialog is rebuilt around them). */
interface Staged { view?: SchView; p: Prefs; uiMode: ThemeMode; arcEdit: number; hv45?: boolean; curved?: boolean; contrast: ReturnType<typeof getInactiveMode>; hotkeys?: UserHotkeys;
  /** a board Colors page's colours on show (PANEL_COLOR_SETTINGS m_currentSettings) after Reset to Defaults, by page key */
  boardWork?: Record<string, { id: string; colors: Record<string, string> }> }
/** PAGED_DIALOG's g_lastPage: the page the dialog was last closed on, for the next opening in this session. */
let lastPage: string | null = null;
/** The defaults a page's Reset to Defaults puts back (RESETTABLE_PANEL::ResetPanel of that page only). */
export function resetPage(key: string, st: Staged): void {
  const d = JSON.parse(JSON.stringify(DEFAULT_PREFS)) as Prefs;
  switch (key) {
    case "Common/Common": st.uiMode = "system"; st.p.common = d.common; break;
    case "Common/Mouse and Touchpad": st.p.mouse = d.mouse; break;
    case "Symbol Editor/Grids": st.p.grids.sym = d.grids.sym; break;
    case "Symbol Editor/Display Options": st.p.symDisplay = d.symDisplay; st.p.gal.sym = d.gal.sym; break;
    case "Symbol Editor/Editing Options": st.p.symEditing = d.symEditing; break;
    case "Symbol Editor/Colors": st.p.symColors = d.symColors; break;
    case "Schematic Editor/Field Name Templates": st.p.schFieldNames = d.schFieldNames; break;
    case "Schematic Editor/Display Options": st.p.schDisplay = d.schDisplay; st.p.gal.sch = d.gal.sch; st.view = Object.assign({}, SCH_VIEW_DEFAULTS); break;
    case "Schematic Editor/Simulator": st.p.sim = d.sim; break;
    case "Schematic Editor/Grids": st.p.grids.sch = d.grids.sch; break;
    case "Schematic Editor/Editing Options": st.p.schEditing = d.schEditing; break;
    // PANEL_COLOR_SETTINGS::ResetPanel: every colour of the theme on show back to its default; a read-only theme and
    // the theme choice stay as they are
    case "Schematic Editor/Colors": { const u = st.p.schColors.user.find((x) => x.id === st.p.schColors.theme); if (u) resetUserThemeColors(u); break; }
    // PANEL_COLOR_SETTINGS::ResetPanel of a board page: the swatches (m_currentSettings) to GetDefaultColor, unsaved;
    // nothing for a read-only theme
    case "PCB Editor/Colors": case "Footprint Editor/Colors": {
      const id = boardThemeId(st.p, key.startsWith("Footprint")); if (isReadOnlyTheme(st.p, id)) break;
      const prev = st.boardWork && st.boardWork[key] && st.boardWork[key].id === id ? st.boardWork[key].colors : boardColorsOf(st.p, id);
      const D = KiCadCanvas.boardThemeColors("default"), keys = key.startsWith("Footprint") ? fpColorItems(prev).map(([k]) => k) : pcbColorItems().map(([k]) => k);
      const colors = { ...prev }; for (const k of keys) if (D[k] !== undefined) colors[k] = D[k];
      (st.boardWork || (st.boardWork = {}))[key] = { id, colors }; break;
    }
    case "Footprint Editor/Display Options": st.p.gal.fp = d.gal.fp; break;
    case "Footprint Editor/Grids": st.p.grids.fp = d.grids.fp; break;
    case "Footprint Editor/Origins & Axes": st.p.fpOrigin = d.fpOrigin; break;
    // PANEL_EDIT_OPTIONS::ResetPanel( footprint editor ): the shared anchor-point option back to the board editor's default too
    case "Footprint Editor/Editing Options": st.p.fpEditing = d.fpEditing; st.p.pcbEditing.areaAnchorPointSelection = d.pcbEditing.areaAnchorPointSelection; break;
    case "PCB Editor/Display Options": st.p.pcbDisplay = { ...d.pcbDisplay, showPageLimits: st.p.pcbDisplay.showPageLimits }; st.p.gal.pcb = d.gal.pcb; break;
    case "PCB Editor/Grids": st.p.grids.pcb = d.grids.pcb; break;
    // PANEL_SNAPPING::ResetPanel: the frame's defaults (grid.snap ALWAYS, its MAGNETIC_SETTINGS and SNAP_INFERENCE_SETTINGS)
    case "PCB Editor/Snapping": st.p.pcbSnapping = d.pcbSnapping; st.p.snapping.pcb = d.snapping.pcb; break;
    case "Footprint Editor/Snapping": st.p.fpSnapping = d.fpSnapping; st.p.snapping.fp = d.snapping.fp; break;
    case "Schematic Editor/Snapping": st.p.snapping.sch = d.snapping.sch; break;
    case "Symbol Editor/Snapping": st.p.snapping.sym = d.snapping.sym; break;
    case "PCB Editor/Origins & Axes": st.p.pcbOrigin = d.pcbOrigin; break;
    case "PCB Editor/Editing Options": st.p.pcbEditing = d.pcbEditing; st.p.pcbDisplay.showPageLimits = d.pcbDisplay.showPageLimits; st.arcEdit = 0; st.hv45 = true; st.curved = false; break;
    default: break;
  }
}

/**
 * COLOR_SETTINGS::GetDefaultColor for every swatch of a user schematic theme (KiCad's default theme).  ResetPanel sets
 * the swatches without their change event, so nothing is saved before OK.
 */
export function resetUserThemeColors(u: UserSchTheme): void {
  const D: Record<string, string> = { ...KiCadCanvas.schThemeColors("default"), ...schExtraColors("default") };
  for (const [k] of SCH_COLOR_ITEMS) if (D[k] !== undefined) u.colors[k] = D[k];
  if (D.wire !== undefined) u.colors.busEntry = D.wire;
}
/** Preferences…; `page` is a page label or "Section/Page" ("PCB Editor/Grids"); without one, the page last used. */
export function openPreferences(page?: string, staged?: Staged): void {
  const p: Prefs = staged ? staged.p : clonePrefs();
  let uiMode: ThemeMode = staged ? staged.uiMode : getThemeMode();
  // the schematic's View options (EESCHEMA_SETTINGS appearance): the same settings as View > Show …, live in the render options
  const view: SchView = staged && staged.view ? staged.view : schViewNow();
  let arcEdit = staged ? staged.arcEdit : pcbTools() ? pcbTools()!.arcEditMode() : 0;
  // m_AngleSnapMode != LEADER_MODE::DIRECT, and the curved ratsnest: the board tools' live state, written back on OK when changed
  const snap0 = pcbTools() && pcbTools()!.angleSnapMode ? pcbTools()!.angleSnapMode!() : "45";
  let hv45 = staged && staged.hv45 !== undefined ? staged.hv45 : snap0 !== "free";
  const curved0 = !!(ratsnestState() && ratsnestState()!.curvedRatsnest);
  let curved = staged && staged.curved !== undefined ? staged.curved : curved0;
  // the inactive layer mode is the open board's project setting (.kicad_prl "board.high_contrast_mode"), not a user preference
  let contrast = staged ? staged.contrast : getInactiveMode();
  let waka: WakaPage | null = null;
  const engineWas = engineEnabled(); let engineOn = engineWas;
  // MAGNETIC_SETTINGS::allLayers: the board tools' own setting (the toolbar toggles it too), staged here until OK
  if (!staged) { p.pcbSnapping.allLayers = snapAllLayersPref(false); p.fpSnapping.allLayers = snapAllLayersPref(true); }
  // PANEL_PCBNEW_ACTION_PLUGINS: the plugin actions in the person's order, saved to their account on OK
  const plug = (window as unknown as { KcPlugins?: PluginHost }).KcPlugins;
  const plugRows0: PluginRow[] = plug ? plug.actionPluginRows("pcb") : [];
  const plugRows: PluginRow[] = plugRows0.map((r) => Object.assign({}, r));
  const boardWork: NonNullable<Staged["boardWork"]> = (staged && staged.boardWork) || {};
  let hk: ReturnType<typeof hotkeysPanel> | null = null, body0: HTMLElement | null = null;
  const pageKey = (): string => { const n = body0 && body0.querySelector<HTMLElement>(".kd-tb-node.child.on"); return (n && n.dataset.page) || ""; };
  // the frame it was opened from: its grid list's selection is the grid in use (the Symbol Editor keeps its own)
  const here: EditorId | null = document.getElementById("symedit") ? null : E.kdoc ? editorId() : null;
  // PANEL_GRID_SETTINGS: the grid list (its selection is the current grid, grid.last_size), Add / Edit / Move / Remove
  // through DIALOG_GRID_SETTINGS, the fast grids, the overrides and the axes.  Every list shows the grids as
  // GRID_MENU::BuildChoiceList does, in the user units with the other system in brackets.
  const gridsPage = (ed: EditorId) => (pg: HTMLElement) => {
    const g = p.grids[ed], o = g.overrides, pre = `kd-pref-${ed}`;
    g.names = g.sizes.map((_, i) => (g.names && g.names[i]) || "");
    g.ys = g.sizes.map((x, i) => (g.ys && g.ys[i] > 0 ? g.ys[i] : x));
    if (ed === here) { const ix = E.gridIdx, at = typeof ix === "number" && ix >= 0 && Math.abs((g.sizes[ix] ?? NaN) - E.gridPitch) < 1e-9 ? ix : g.sizes.findIndex((mm) => Math.abs(mm - E.gridPitch) < 1e-9); if (at >= 0) g.last = at; }
    const cols = h("div", { style: "display:grid;grid-template-columns:260px 1fr;gap:20px" }), L = h("div"), R = h("div"); cols.append(L, R); pg.append(cols);
    const list = h("k-select", { size: 12, id: `${pre}-gridlist`, style: "width:100%;height:230px" });
    const text = (i: number): string => gridLabel({ mm: g.sizes[i], my: g.ys[i], name: g.names![i] }, ed);
    const choices = () => g.sizes.map((_, i) => [String(i), text(i)] as [string, string]);
    const fast1 = select(choices(), String(g.fast1), (v) => { g.fast1 = +v; }, { id: `${pre}-fast1` }), fast2 = select(choices(), String(g.fast2), (v) => { g.fast2 = +v; }, { id: `${pre}-fast2` });
    const ovSel: Record<string, HTMLSelectElement> = {};
    const ovMm = o as unknown as Record<string, number>;
    // the override's grid by its X and Y (a grid saved before overrides kept a Y is square)
    const ovIndex = (k: string): number => { const my = ovMm[k + "MmY"] > 0 ? ovMm[k + "MmY"] : null;
      let at = g.sizes.findIndex((x, i) => Math.abs(x - ovMm[k + "Mm"]) < 1e-6 && (my === null || Math.abs(g.ys[i] - my) < 1e-6));
      if (at < 0) at = g.sizes.findIndex((x) => Math.abs(x - ovMm[k + "Mm"]) < 1e-6); return at >= 0 ? at : 0; };
    // RebuildGridSizes: the lists are rebuilt and each selection is put back by its text; one that is gone falls back
    // to the first grid (the grid list, Grid 1 and the overrides) or the last (Grid 2)
    type Saved = { cur: string; f1: string; f2: string; ov: Record<string, string> };
    const snapshot = (): Saved => {
      const t = (i: number): string => (i >= 0 && i < g.sizes.length ? text(i) : "");
      const ov: Record<string, string> = {}; for (const k of Object.keys(ovSel)) ov[k] = t(ovIndex(k));
      return { cur: t(list.selectedIndex >= 0 ? list.selectedIndex : (g.last ?? 0)), f1: t(g.fast1), f2: t(g.fast2), ov };
    };
    const fill = (saved?: Saved, sel?: number) => {
      const texts = g.sizes.map((_, i) => text(i)), find = (t: string, dflt: number): number => { const i = t ? texts.indexOf(t) : -1; return i >= 0 ? i : dflt; };
      const sv = saved || { cur: texts[Math.max(0, Math.min(g.sizes.length - 1, g.last ?? 0))] || "", f1: texts[g.fast1] || "", f2: texts[g.fast2] || "", ov: Object.fromEntries(Object.keys(ovSel).map((k) => [k, texts[ovIndex(k)] || ""])) };
      const cur = sel ?? find(sv.cur, 0);
      list.replaceChildren(...g.sizes.map((_, i) => h("option", { value: String(i) }, texts[i]))); list.selectedIndex = cur; g.last = cur;
      g.fast1 = find(sv.f1, 0); g.fast2 = find(sv.f2, g.sizes.length - 1);
      for (const [sel2, idx] of [[fast1, g.fast1], [fast2, g.fast2]] as [HTMLSelectElement, number][]) { sel2.replaceChildren(...choices().map(([v, l]) => h("option", { value: v }, l))); sel2.value = String(idx); }
      for (const [k, s2] of Object.entries(ovSel)) { const at = find(sv.ov[k], 0); s2.replaceChildren(...g.sizes.map((x, i) => h("option", { value: String(i) }, texts[i]))); s2.value = String(at); ovMm[k + "Mm"] = g.sizes[at]; ovMm[k + "MmY"] = g.ys[at]; }
    };
    list.addEventListener("change", () => { g.last = list.selectedIndex; });
    // GRID::operator==: the same X, Y and name (two grids of one size may differ by name)
    type G = { mm: number; my: number; name: string };
    const same = (r: G, i: number): boolean => Math.abs(g.sizes[i] - r.mm) < 1e-6 && Math.abs(g.ys[i] - r.my) < 1e-6 && (g.names![i] || "") === r.name;
    const dupOf = (r: G): number => g.sizes.findIndex((_, i) => same(r, i));
    const dup = (i: number): void => { messageBox("Error", `Grid size '${gridMessageText(g.sizes[i], g.ys[i], units(), scaleOf(ed), true)}' already exists.`); };
    const add = (): void => { void gridSettingsDialog(null, ed).then((r) => { if (!r) return; const d = dupOf(r); if (d >= 0) { dup(d); return; }
      const saved = snapshot(), row = Math.max(0, list.selectedIndex); g.sizes.splice(row, 0, r.mm); g.ys.splice(row, 0, r.my); g.names!.splice(row, 0, r.name); fill(saved, row); }); };
    const edit = (): void => { const row = list.selectedIndex; if (row < 0) return;
      void gridSettingsDialog({ mm: g.sizes[row], my: g.ys[row], name: g.names![row] }, ed).then((r) => { if (!r || same(r, row)) return; const d = dupOf(r); if (d >= 0) { dup(d); return; } const saved = snapshot(); g.sizes[row] = r.mm; g.ys[row] = r.my; g.names![row] = r.name; fill(saved, row); }); };
    const swap = (i: number, j: number): void => { [g.sizes[i], g.sizes[j]] = [g.sizes[j], g.sizes[i]]; [g.ys[i], g.ys[j]] = [g.ys[j], g.ys[i]]; [g.names![i], g.names![j]] = [g.names![j], g.names![i]]; };
    list.addEventListener("dblclick", edit);
    // PANEL_GRID_SETTINGS' STD_BITMAP_BUTTONs: small_plus, edit, small_up, small_down, then small_trash apart
    L.append(h("div", { style: "font-weight:600;margin-bottom:6px" }, "Grids"), list, h("div", { class: "kd-grid-btns", style: "display:flex;gap:5px;margin-top:6px" },
      bitmapButton("small_plus", "Add", add, { id: `${pre}-gridadd` }),
      bitmapButton("edit", "Edit", edit, { id: `${pre}-gridedit` }),
      bitmapButton("small_up", "Move up", () => { const i = list.selectedIndex; if (i > 0) { const sv = snapshot(); swap(i - 1, i); fill(sv, i - 1); } }, { id: `${pre}-gridup` }),
      bitmapButton("small_down", "Move down", () => { const i = list.selectedIndex; if (i >= 0 && i < g.sizes.length - 1) { const sv = snapshot(); swap(i + 1, i); fill(sv, i + 1); } }, { id: `${pre}-griddown` }),
      h("span", { style: "flex:1" }),
      bitmapButton("small_trash", "Remove", () => { const i = list.selectedIndex; if (i < 0 || g.sizes.length <= 1) return; const sv = snapshot(); g.sizes.splice(i, 1); g.ys.splice(i, 1); g.names!.splice(i, 1);
        fill(sv, i !== 0 ? i - 1 : undefined); }, { id: `${pre}-griddel` })));
    // m_grid1HotKey / m_grid2HotKey: ACTIONS::gridFast1 / gridFast2's hotkeys as they are now (the user's included)
    const hkText = (id: string): string => { const a = menuMeta(null, id); return `(${keyName(a && a.key ? a.key : "")})`; };
    const fb = KD().staticBox(R, "Fast Grid Switching");
    fb.append(h("div", { style: "display:grid;grid-template-columns:max-content minmax(0,240px) max-content;gap:6px 10px;align-items:center" }, h("label", null, "Grid 1:"), fast1, h("span", { class: "ro" }, hkText("gridFast1")), h("label", null, "Grid 2:"), fast2, h("span", { class: "ro" }, hkText("gridFast2"))));
    const ob = KD().staticBox(R, "Grid Overrides"), og = h("div", { style: "display:grid;grid-template-columns:max-content minmax(0,240px);gap:6px 10px;align-items:center" });
    const ov = (key: "connected" | "wires" | "vias" | "text" | "graphics", label: string) => { const s2 = select([], "", (v) => { ovMm[key + "Mm"] = g.sizes[+v]; ovMm[key + "MmY"] = g.ys[+v]; }, { id: `${pre}-ov-${key}` }); ovSel[key] = s2;
      og.append(checkbox(label, o[key], (on) => { o[key] = on; }, { id: `${pre}-ovon-${key}` }), s2); };
    // PANEL_GRID_SETTINGS relabels the overrides for the board editor, and the footprint editor has no wires or vias
    if (ed === "fp") ov("connected", "Pads:");
    else { ov("connected", ed === "pcb" ? "Footprints/pads:" : "Connected items:"); ov("wires", ed === "pcb" ? "Tracks:" : "Wires:"); }
    if (ed === "pcb") ov("vias", "Vias:");
    ov("text", "Text:"); ov("graphics", "Graphics:");
    ob.append(og); fill();
  };
  // PANEL_SNAPPING (common/dialogs/panel_snapping.cpp): Grid Snapping for every editor; Object Snapping (with "Snap to
  // objects on all layers") in the board editors only, its track row in the PCB Editor only (m_routing); Snap Inference.
  const snappingPage = (pg: HTMLElement, ed: EditorId): void => { buildSnappingPage(pg, ed, p); };
  // PANEL_GAL_OPTIONS, the left column of the Schematic and Footprint Editor Display Options pages: the grid's look and
  // the cursor of that frame (the PCB and Symbol Editor pages are built on their own branches of this dialog)
  const galPanel = (host: HTMLElement, ed: EditorId): void => {
    const g = p.gal[ed], pre = `kd-pref-${ed}-gal`;
    const radios = (name: string, rows: [string, string][], value: string, set: (v: string) => void): HTMLElement => h("div", { style: "display:flex;flex-direction:column;gap:4px" },
      ...rows.map(([v, l]) => { const r = h("input", { type: "radio", name: `${pre}-${name}`, id: `${pre}-${name}-${v}` }) as HTMLInputElement; r.checked = v === value;
        r.addEventListener("change", () => { if (r.checked) set(v); }); return h("label", { class: "kd-row", style: "gap:6px" }, r, l); }));
    const R = GRID_MIN_SPACING_RANGE;
    const spacing = h("input", { type: "number", min: String(R.min), max: String(R.max), step: String(R.step), value: String(g.minSpacing), id: `${pre}-spacing`, style: "width:80px" }) as HTMLInputElement;
    spacing.addEventListener("change", () => { const v = Math.round(+spacing.value); if (spacing.value.trim() !== "" && isFinite(v)) g.minSpacing = Math.max(R.min, Math.min(R.max, v)); spacing.value = String(g.minSpacing); });
    KD().staticBox(host, "Grid Display").append(h("div", { style: "display:grid;grid-template-columns:max-content max-content max-content;gap:6px 10px;align-items:center" },
      h("label", { style: "align-self:start" }, "Style:"), radios("style", [["dots", "Dots"], ["lines", "Lines"], ["crosses", "Small crosses"]], g.style, (v) => { g.style = v as GalPrefs["style"]; }), h("span"),
      h("label", null, "Grid thickness:"), select(GRID_THICKNESS_CHOICES.map((w) => [String(w), w.toFixed(1)] as [string, string]), String(g.lineWidth), (v) => { g.lineWidth = +v; }, { id: `${pre}-thickness`, style: "width:80px" }), h("span", { class: "ro" }, "pixels"),
      h("label", null, "Minimum grid spacing:"), spacing, h("span", { class: "ro" }, "pixels")),
      h("div", { style: "margin-top:6px" }, checkbox("Show major grid", g.showMajor, (on) => { g.showMajor = on; }, { id: `${pre}-major` })),
      // GRID_SETTINGS axes_enabled: PANEL_GRID_SETTINGS has no box for it, so it sits with the grid's look
      h("div", { style: "margin-top:6px" }, checkbox("Show grid axes", !!p.grids[ed].axes, (on) => { p.grids[ed].axes = on; }, { id: `kd-pref-${ed}-gridaxes` })));
    KD().staticBox(host, "Cursor").append(radios("cursor", [["small", "Small crosshairs"], ["full", "Full window crosshairs"], ["45", "45 degree crosshairs"]], g.crosshair, (v) => { g.crosshair = v as GalPrefs["crosshair"]; }),
      h("div", { style: "margin-top:6px" }, checkbox("Always show crosshairs", g.alwaysShow, (on) => { g.alwaysShow = on; }, { id: `${pre}-always` })));
  };
  // PANEL_EESCHEMA_COLOR_SETTINGS: the Theme list (the built-in themes read-only, then the user's, then New Theme...),
  // a swatch per item over the theme's background, each with Copy / Paste / Revert to saved color on a right click
  let bgConfirmed = false;
  const colorsPage = (pg: HTMLElement): void => {
    const sc = p.schColors, saved = JSON.parse(JSON.stringify(sc.user)) as UserSchTheme[];
    const NEW = "__new__", SEP = "__sep__";
    const userOf = (id: string): UserSchTheme | undefined => sc.user.find((u) => u.id === id);
    const colorsOf = (id: string): Record<string, string> => { const u = userOf(id); return u ? { ...KiCadCanvas.schThemeColors("default"), ...schExtraColors("default"), ...u.colors } : { ...KiCadCanvas.schThemeColors(id), ...schExtraColors(id) }; };
    // PANEL_COLOR_SETTINGS::createThemeList: the themes, "---", then New Theme...
    const choices = (): [string, string][] => [...schThemeList(p).map(([id, n]) => [id, userOf(id) ? n : `${n} (read-only)`] as [string, string]), [SEP, "---"], [NEW, "New Theme..."]];
    const theme = select(choices(), sc.theme, (v) => {
      if (v === SEP) { theme.value = sc.theme; return; }   // OnThemeChanged: the separator puts the theme back
      if (v !== NEW) { sc.theme = v; paint(); return; }
      theme.value = sc.theme;
      void promptText("Add Color Theme", "New theme name:", "", (name) => { const err = themeNameError(name, schThemeList(p).map(([, n]) => n)); if (err) { messageBox("Add Color Theme", err); return false; } return true; }).then((name) => {
        if (name === null) return;
        const u = newUserTheme(name, colorsOf(sc.theme), schThemeList(p).map(([id]) => id)); sc.user.push(u); sc.theme = u.id;
        // OnThemeChanged saves the new theme's file at once, so its colours are the saved ones Revert goes back to
        saved.push(JSON.parse(JSON.stringify(u)) as UserSchTheme);
        theme.replaceChildren(...choices().map(([v2, l]) => h("option", { value: v2 }, l))); theme.value = u.id; paint();
      });
    }, { id: "kd-pref-theme", style: "width:260px" });
    let copied: RGBA | null = null;
    const grid = h("div", { id: "kd-pref-swatches", style: "display:grid;grid-template-columns:repeat(2,max-content minmax(0,1fr));gap:5px 10px;align-items:center;margin-top:12px" });
    // PANEL_EESCHEMA_COLOR_SETTINGS m_optOverrideColors: stored with the theme, so a built-in (read-only) theme has it off
    const override = h("div", { style: "margin-top:8px" });
    const paint = (): void => {
      const C = colorsOf(sc.theme), u = userOf(sc.theme), bg = C.bg || "#FFFFFF";
      override.replaceChildren(checkbox("Override individual item colors", !!(u && u.overrideItemColors), (on) => { if (u) u.overrideItemColors = on; },
        { id: "kd-pref-overridecolors", disabled: !u, title: "Show all items in their default color even if they have specific colors set in their properties." }));
      grid.replaceChildren();
      for (const [k, label] of SCH_COLOR_ITEMS) {
        const sw = colorSwatch(parseColor(C[k]), { opacity: true, readOnly: !u, key: `sch-color-${k}`, title: label.replace("&&", "&"),
          onChange: (c) => { if (!u || !c) return; u.colors[k] = colorText(c); if (k === "wire") u.colors.busEntry = u.colors[k]; saveUserSchTheme(u); saved.splice(0, saved.length, ...JSON.parse(JSON.stringify(sc.user)) as UserSchTheme[]); if (k === "bg") paint(); } });
        // COLOR_SWATCH::SetSwatchBackground: a translucent colour is shown over the theme's background
        sw.el.style.boxShadow = `0 0 0 2px ${bg}`;
        sw.el.addEventListener("contextmenu", (ev) => {
          ev.preventDefault();
          const was = (saved.find((x) => x.id === sc.theme)?.colors || {})[k], cur = u ? u.colors[k] : C[k];
          popupMenu(ev.clientX, ev.clientY, [
            { label: "Copy color", icon: "copy", run: () => { copied = parseColor(cur); } },
            ...(u && copied ? [{ label: "Paste color", icon: "paste", run: () => { u.colors[k] = colorText(copied!); paint(); } }] : []),
            ...(u && was && !sameColor(was, cur) ? [{ label: "Revert to saved color", icon: "undo", run: () => { u.colors[k] = was; paint(); } }] : []),
          ]);
        });
        grid.append(sw.el, h("span", null, label.replace("&&", "&")));
      }
    };
    pg.append(h("div", { class: "kd-row", style: "gap:8px" }, h("label", { style: "color:var(--ink-2)" }, "Theme:"), theme),
      h("div", { style: "margin-top:8px" }, checkbox("Follow the app's dark mode for the schematic sheet", sc.followDark, (on) => { sc.followDark = on; }, { id: "kd-pref-followdark", title: "While the user interface is dark, draw the schematic with the Dark theme" })),
      override, grid,
      h("p", { class: "kd-note", style: "margin-top:10px" }, "Built-in themes are read-only: choose New Theme... to make an editable copy.  Right-click a color to copy, paste or revert it.  Changes are applied when the dialog is closed with OK; plots and exports use KiCad Default unless told otherwise."));
    paint();
  };
  // PANEL_PCBNEW_COLOR_SETTINGS / PANEL_FP_EDITOR_COLOR_SETTINGS: the board namespace of the theme the frame uses
  // (PCBNEW_SETTINGS / FOOTPRINT_EDITOR_SETTINGS appearance.color_theme): the Theme list as on the schematic page, a
  // swatch per layer over the theme's background, saved at each change (updateColor -> saveCurrentTheme), and on the
  // PCB Editor page the preview board drawn in the theme
  const boardColorsPage = (pg: HTMLElement, fp: boolean): void => {
    const sc = p.schColors, cfg = fp ? p.fpColors : p.pcbColors, pageId = fp ? "Footprint Editor/Colors" : "PCB Editor/Colors";
    const NEW = "__new__", SEP = "__sep__";
    const userOf = (id: string): UserSchTheme | undefined => sc.user.find((u) => u.id === id);
    let themeId = boardThemeId(p, fp);
    // the constructor stores the theme in use as the session has it
    { const u0 = userOf(themeId); if (u0) storeSessionBoardColors(u0); }
    const work = boardWork[pageId];
    let cur: Record<string, string> = work && work.id === themeId ? { ...work.colors } : boardColorsOf(p, themeId);   // m_currentSettings
    // m_validLayers: the Footprint Editor's are those the theme on show when the page is made gives a colour
    const items: [string, string][] = fp ? fpColorItems(cur) : pcbColorItems(here === "pcb" && E.kdoc ? (l) => layerDisplayName(E.kdoc, l) : null);
    const keys = items.map(([k]) => k);
    const choices = (): [string, string][] => [...schThemeList(p).map(([id, n]) => [id, userOf(id) ? n : `${n} (read-only)`] as [string, string]), [SEP, "---"], [NEW, "New Theme..."]];
    // saveCurrentTheme: the swatches' layers of a user theme written to its file
    const saveCurrent = (): void => {
      const u = userOf(themeId); if (!u) return;
      const b = { ...(u.board || {}) }; for (const k of keys) if (cur[k] !== undefined) b[k] = cur[k];
      u.board = storableBoardColors(b); saveUserSchTheme(u);
    };
    const select2 = (id: string): void => { themeId = id; cfg.theme = id; cur = boardColorsOf(p, id); delete boardWork[pageId]; paint(); };
    const theme = select(choices(), themeId, (v) => {
      if (v === SEP) { theme.value = themeId; return; }
      if (v !== NEW) { if (v !== themeId) { saveCurrent(); select2(v); } return; }
      theme.value = themeId; saveCurrent();
      void promptText("Add Color Theme", "New theme name:", "", (name) => { const err = themeNameError(name, schThemeList(p).map(([, n]) => n)); if (err) { messageBox("Add Color Theme", err); return false; } return true; }).then((name) => {
        if (name === null) return;
        const u = newUserBoardTheme(name, keys, cur, schThemeList(p).map(([id]) => id)); sc.user.push(u); saveUserSchTheme(u);
        theme.replaceChildren(...choices().map(([v2, l]) => h("option", { value: v2 }, l))); theme.value = u.id; select2(u.id);
      });
    }, { id: `kd-pref-${fp ? "fp" : "pcb"}-theme`, style: "width:260px" });
    let copied: RGBA | null = null;
    const grid = h("div", { id: `kd-pref-${fp ? "fp" : "pcb"}-swatches`, style: "display:grid;grid-template-columns:repeat(2,max-content minmax(0,1fr));gap:5px 10px;align-items:center;align-content:start" });
    const preview = fp ? null : (h("canvas", { id: "kd-pref-pcb-preview", style: "width:100%;height:320px;display:block;border:1px solid var(--ink-3)" }) as HTMLCanvasElement);
    const pdoc = preview ? colorPreviewDoc() : null;
    const updatePreview = (): void => { if (preview && pdoc) drawColorPreview(preview, pdoc, cur, p); };
    // updateColor: the colour set, the theme saved, the swatch backgrounds following the background's swatch
    const setColor = (k: string, c: string): void => { cur[k] = c; delete boardWork[pageId]; saveCurrent(); if (k === "background") paint(); else { updatePreview(); } };
    const paint = (): void => {
      const u = userOf(themeId), saved = savedBoardColors(p, themeId), bg = parseColor(cur.background) || { r: 0, g: 0, b: 0, a: 1 };
      grid.replaceChildren();
      for (const [k, label] of items) {
        const sw = colorSwatch(parseColor(cur[k]), { opacity: true, readOnly: !u, key: `board-color-${k}`, title: label, background: bg,
          onChange: (c) => { if (!u || !c) return; setColor(k, colorText(c)); } });
        sw.el.addEventListener("contextmenu", (ev) => {
          ev.preventDefault();
          const was = saved[k], now = cur[k];
          popupMenu(ev.clientX, ev.clientY, [
            { label: "Copy color", icon: "copy", run: () => { copied = parseColor(now); } },
            ...(u && copied ? [{ label: "Paste color", icon: "paste", run: () => { setColor(k, colorText(copied!)); paint(); } }] : []),
            ...(u && was && !sameColor(was, now) ? [{ label: "Revert to saved color", icon: "undo", run: () => { setColor(k, was); paint(); } }] : []),
          ]);
        });
        grid.append(sw.el, h("span", null, label));
      }
      updatePreview();
    };
    const top = h("div", { class: "kd-row", style: "gap:8px;margin-bottom:12px" }, h("label", { style: "color:var(--ink-2)" }, "Theme:"), theme);
    if (preview) pg.append(top, h("div", { style: "display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:16px" }, h("div", { style: "max-height:420px;overflow:auto" }, grid), preview));
    else pg.append(top, grid);
    paint();
    if (preview) requestAnimationFrame(updatePreview);   // zoomFitPreview once the panel has its size
  };
  /** A Display Options page's two columns: PANEL_GAL_OPTIONS on the left, the frame's own options on the right. */
  const displayCols = (pg: HTMLElement, ed: EditorId): [HTMLElement, HTMLElement] => {
    const L = h("div"), R = h("div"); pg.append(h("div", { style: "display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:20px" }, L, R)); galPanel(L, ed); return [L, R];
  };
  // Preferences > 3D Viewer (panel_3D_display_options, panel_3D_opengl_options): EDA_3D_VIEWER_SETTINGS render options,
  // kept with the 3D viewer's own settings in "kui.v3d" (viewer3d/ui.ts) and applied to an open viewer on OK
  const V3D_KEY = "kui.v3d";
  const v3dAll = ((): { render?: Record<string, unknown>; vis?: Record<string, unknown> } => { try { const v = JSON.parse(localStorage.getItem(V3D_KEY) || "null"); return v && typeof v === "object" ? v : {}; } catch { return {}; } })();
  const R3D_DEFAULTS = { clipSilkOnViaAnnuli: false, subtractMaskFromSilk: false, showZones: true, differentiatePlatedCopper: false, copperThickness: false };
  const r3d: typeof R3D_DEFAULTS = { ...R3D_DEFAULTS, ...(v3dAll.render as Partial<typeof R3D_DEFAULTS> || {}) };
  let bbox3d = !!(v3dAll.vis && v3dAll.vis.bbox);
  const r3d0 = JSON.stringify([r3d, bbox3d]);
  const r3dBoxes = new Map<string, HTMLInputElement>();
  const r3dBox = (label: string, key: keyof typeof R3D_DEFAULTS | "bbox"): Node => {
    const n = checkbox(label, key === "bbox" ? bbox3d : r3d[key], (on) => { if (key === "bbox") bbox3d = on; else r3d[key] = on; }, { id: `kd-pref-3d-${key}` });
    const inp = (n as HTMLElement).querySelector?.("input") as HTMLInputElement | null; if (inp) r3dBoxes.set(key, inp);
    return n;
  };
  KD().open({ title: "Preferences", width: 900, cls: "kd-wide kd-flush",
    // PAGED_DIALOG::onResetButton: only the page on show goes back to its defaults, and nothing is saved before OK
    extra: [{ label: "Reset to Defaults", fn: () => {
      const key = pageKey();
      if (key === "Common/Hotkeys") { if (hk) hk.resetToDefaults(); return; }
      if (key === "Common/WakaTime") return;   // nothing local to reset: the key is removed with Remove Key
      if (key === "3D Viewer/General" || key === "3D Viewer/Realtime Renderer") {
        const keys: (keyof typeof R3D_DEFAULTS | "bbox")[] = key === "3D Viewer/General" ? ["clipSilkOnViaAnnuli", "subtractMaskFromSilk", "showZones", "differentiatePlatedCopper"] : ["copperThickness", "bbox"];
        for (const k of keys) { if (k === "bbox") bbox3d = false; else r3d[k] = R3D_DEFAULTS[k]; const b = r3dBoxes.get(k); if (b) b.checked = k === "bbox" ? bbox3d : r3d[k]; }
        return;
      }
      const st: Staged = { view, p, uiMode, arcEdit, hv45, curved, contrast, hotkeys: hk ? hk.staged() : undefined, boardWork };
      resetPage(key, st); KD().close(); openPreferences(key, st);
    } }],
    cancel() { lastPage = pageKey() || lastPage; },
    build(body) {
      body0 = body;
      KD().treebook(body, [
        { label: "Common", pages: [
          { label: "Common", build(pg) {
            // panel_common_settings' "User Interface" box: the web's light / dark chrome (web/shared/theme.ts)
            const ui = KD().staticBox(pg, "User Interface");
            ui.append(h("div", { class: "kd-row" }, h("label", { style: "color:var(--ink-2)" }, "Appearance:"),
              select([["light", "Light"], ["dark", "Dark"], ["system", "System"]], uiMode, (v) => { uiMode = v as ThemeMode; }, { id: "kd-pref-uitheme", style: "width:160px" })),
              h("p", { class: "kd-note", style: "margin:8px 0 0" }, "System follows the light or dark setting of your computer.  Also in Preferences > Appearance."));
            // the User Interface check boxes that act in a browser (focus following between the windows of the desktop
            // editors has no counterpart: a page cannot raise another browser window); m_showScrollbars
            // (appearance.show_scrollbars) and m_disableCustomCursors (the inverse of appearance.use_custom_cursors)
            const line = (el: HTMLElement): HTMLElement => h("div", { style: "margin-top:6px" }, el);
            ui.append(...[
              checkbox("Show icons in menus", p.common.menuIcons !== false, (on) => { p.common.menuIcons = on; }, { id: "kd-pref-menuicons" }),
              checkbox("Show scrollbars in editors", !!p.common.showScrollbars, (on) => { p.common.showScrollbars = on; },
                { id: "kd-pref-scrollbars", title: "This change takes effect when relaunching the editor." }),
              checkbox("Show popup indicator when toggling settings with hotkeys", p.common.hotkeyFeedback !== false, (on) => { p.common.hotkeyFeedback = on; },
                { id: "kd-pref-hotkeyfeedback", title: "When enabled, certain hotkeys that cycle between settings will show a popup indicator briefly to indicate the change in settings." }),
              checkbox("Use alternating row colors in tables", !!p.common.gridStriping, (on) => { p.common.gridStriping = on; }, { id: "kd-pref-gridstriping" }),
              checkbox("Disable custom cursors", p.common.useCustomCursors === false, (on) => { p.common.useCustomCursors = !on; },
                { id: "kd-pref-nocustomcursors", title: "When enabled, KiCad will use default system cursors instead of custom ones" })].map(line));
            // m_rbIconTheme* (ICON_THEME) and m_rbIconSize* (toolbar_icon_size 16 / 24 / 32)
            const rb = (name: string, rows: [string, string][], cur: string, set: (v: string) => void): HTMLElement => h("div", { class: "kd-row", style: "gap:14px" },
              ...rows.map(([v, l]) => { const r = h("input", { type: "radio", name: "kd-pref-" + name, id: `kd-pref-${name}-${v}` }) as HTMLInputElement; r.checked = v === cur;
                r.addEventListener("change", () => { if (r.checked) set(v); }); return h("label", { class: "kd-row", style: "gap:4px" }, r, l); }));
            const cols = "display:grid;grid-template-columns:max-content auto;gap:6px 10px;align-items:center;margin-top:10px";
            ui.append(h("div", { style: cols },
              h("label", { style: "color:var(--ink-2)" }, "Icon theme:"), rb("icontheme", [["light", "Light"], ["dark", "Dark"], ["auto", "Automatic"]], p.common.iconTheme || "auto", (v) => { p.common.iconTheme = v as "light" | "dark" | "auto"; }),
              h("label", { style: "color:var(--ink-2)" }, "Toolbar icon size:"), rb("iconsize", [["16", "Small"], ["24", "Normal"], ["32", "Large"]], String(p.common.toolbarIconSize || 24), (v) => { p.common.toolbarIconSize = +v as 16 | 24 | 32; })));
            // panel_common_settings' Appearance box: m_highContrastCtrl, the factor in percent ("%.0f") and m_highContrastUnits "%"
            const ap = KD().staticBox(pg, "Appearance");
            const dim = h("input", { type: "text", value: dimmingText(p.common.hcDimming), id: "kd-pref-hcdim", style: "width:80px" }) as HTMLInputElement;
            dim.addEventListener("change", () => { p.common.hcDimming = dimmingFactor(dim.value); });
            ap.append(h("div", { class: "kd-row" }, h("label", { style: "color:var(--ink-2)" }, "High-contrast mode dimming factor:"), dim, h("span", null, "%")));
            // panel_common_settings' Editing box: m_NonImmediateActions (input.immediate_actions is its inverse)
            const edt = KD().staticBox(pg, "Editing");
            // m_warpMouseOnMove: a browser cannot move the pointer, so the software crosshair goes to the anchor instead
            edt.append(h("div", null, checkbox("Warp mouse to anchor of moved object", p.common.warpMouseOnMove !== false, (on) => { p.common.warpMouseOnMove = on; },
              { id: "kd-pref-warpmove", title: "The crosshair moves to the moved object's anchor (a browser cannot move the mouse pointer)" })),
            h("div", { style: "margin-top:6px" }, checkbox("First hotkey selects tool", p.common.immediateActions === false, (on) => { p.common.immediateActions = !on; },
              { id: "kd-pref-nonimmediate", title: "If not checked, hotkeys will immediately perform an action even if the relevant tool was not previously selected." })));
          } },
          { label: "Mouse and Touchpad", build(pg) { mousePage(pg, p); } },
          { label: "Hotkeys", build(pg) { hk = hotkeysPanel(pg, staged && staged.hotkeys); } },
          // not a KiCad panel: Junction's WakaTime heartbeats (the desktop app has the same page)
          { label: "WakaTime", build(pg) { waka = wakatimePage(pg, (host, title) => KD().staticBox(host, title)); } },
          // PANEL_MAINTENANCE: the settings KiCad keeps in its files are this browser's storage here
          { label: "Maintenance", build(pg) {
            // panel_maintenance_base: a column of buttons, no box (the 3D cache duration has no browser counterpart)
            const row = (label: string, id: string, fn: () => void, title?: string): HTMLElement => { const b = h("button", { type: "button", class: "btn", id, title }, label) as HTMLButtonElement; b.addEventListener("click", fn); return h("div", { style: "margin:0 0 8px" }, b); };
            pg.append(
              row("Clear \"Open Recent\" History", "kd-pref-clearhistory", () => { clearFileHistory(); toast("File history cleared."); },
                "The web editor has no Open Recent menu; this clears the histories this browser keeps (board Find, the library choosers' recently used)"),
              row("Reset \"Don't Show Again\" Dialogs", "kd-pref-cleardontshow", () => { clearDontShowAgain(); toast("\"Don't show again\" dialogs reset."); }),
              row("Reset All Dialogs to Defaults", "kd-pref-resetdialogs", () => { clearDialogState(); toast("All dialogs reset to defaults."); }),
              row("Reset All Program Settings to Defaults", "kd-pref-resetall", () => {
                void askConfirm("Reset All Program Settings", "Reset every preference, dialog setting, panel layout and hotkey this browser keeps to its default?  Your designs and projects are not changed.  The page reloads afterwards.", { ok: "Reset", danger: true })
                  .then((yes) => { if (!yes) return; KD().close(); resetProgramSettings(); location.reload(); });
              }),
              h("p", { class: "kd-note", style: "margin:4px 0 0" }, "These settings are kept in this browser only; other browsers and computers keep their own."));
          } },
        ] },
        // PANEL_SYM_EDIT_GRIDS: the Symbol Editor's own window settings
        { label: "Symbol Editor", pages: [
          { label: "Display Options", build(pg) { const [, R] = displayCols(pg, "sym"); symDisplayPage(R, p); } },
          { label: "Grids", build: gridsPage("sym") },
          { label: "Snapping", build(pg) { snappingPage(pg, "sym"); } },
          { label: "Editing Options", build(pg) { symEditingPage(pg, p); } },
          { label: "Colors", build(pg) { symColorsPage(pg, p); } },
        ] },
        { label: "Schematic Editor", pages: [
          { label: "Display Options", build(pg) { const [L, R] = displayCols(pg, "sch"); schDisplayPage(L, R, p, view); } },
          { label: "Grids", build: gridsPage("sch") },
          { label: "Snapping", build(pg) { snappingPage(pg, "sch"); } },
          { label: "Editing Options", build(pg) { schEditingPage(pg, p); } },
          { label: "Colors", build(pg) { colorsPage(pg); } },
          { label: "Field Name Templates", build(pg) { fieldTemplatesPage(pg, p); } },
          { label: "Simulator", build(pg) { simulatorPage(pg, p); } },
        ] },
        // PANEL_FP_GRIDS: the Footprint Editor's own window settings
        { label: "Footprint Editor", pages: [
          { label: "Display Options", build(pg) { displayCols(pg, "fp"); } },
          { label: "Grids", build: gridsPage("fp") },
          { label: "Snapping", build(pg) { snappingPage(pg, "fp"); } },
          { label: "Origins & Axes", build(pg) {
            // PANEL_PCBNEW_DISPLAY_ORIGIN( FRAME_FOOTPRINT_EDITOR ): the Display Origin box is hidden; the axes are
            // FOOTPRINT_EDITOR_SETTINGS' own
            const o = p.fpOrigin;
            const group = (title: string, name: string, rows: [string, string][], value: string, set: (v: string) => void) => {
              const box = h("div", { style: "margin-bottom:12px" }, h("div", { style: "margin-bottom:4px" }, title));
              for (const [v, label] of rows) {
                const r = h("input", { type: "radio", name, value: v, id: `kd-pref-${name}-${v}` }) as HTMLInputElement; r.checked = v === value;
                r.addEventListener("change", () => { if (r.checked) set(v); });
                box.append(h("label", { class: "kd-row", style: "margin-left:16px;gap:6px" }, r, label));
              }
              pg.append(box);
            };
            group("X Axis", "fp-xaxis", [["right", "Increases right"], ["left", "Increases left"]], o.invertX ? "left" : "right", (v) => { o.invertX = v === "left"; });
            group("Y Axis", "fp-yaxis", [["up", "Increases up"], ["down", "Increases down"]], o.invertY ? "up" : "down", (v) => { o.invertY = v === "up"; });
          } },
          { label: "Editing Options", build(pg) {
            // PANEL_EDIT_OPTIONS( isFootprintEditor ): FOOTPRINT_EDITOR_SETTINGS' own rotation step, m_sizerBoardEdit
            // hidden, and Ctrl only toggles the selection (m_rbHighlightNet hidden); the options book shows the empty fpPage
            const e = p.fpEditing;
            const ed = KD().staticBox(pg, "Editing Options");
            const rot = textInput(String(e.rotationAngle), (v) => { const n = parseFloat(v); if (isFinite(n) && n > 0 && n <= 360) e.rotationAngle = n; }, { id: "kd-pref-fp-rotstep", style: "width:80px" });
            rot.title = "Set increment (in degrees) for context menu and hotkey rotation.";
            ed.append(h("div", { style: "display:grid;grid-template-columns:max-content minmax(0,1fr);gap:6px 8px;align-items:center" },
              h("label", { style: "color:var(--ink-2);white-space:nowrap" }, "Step for rotate commands:"), h("div", { class: "kd-row", style: "gap:6px" }, rot, h("span", null, "deg"))),
              // m_cbAreaAnchorPick: the board editor's PCBNEW_SETTINGS::m_AreaAnchorPointSelection, one setting for both editors
              checkbox("Show and edit anchor points on multi-selections", !!p.pcbEditing.areaAnchorPointSelection, (on) => { p.pcbEditing.areaAnchorPointSelection = on; }, { id: "kd-pref-fp-areaanchor", title: "If checked, selecting multiple items shows their anchor points. Anchor points can be picked by click, box, or lasso, and dragging a picked point moves all picked points as one block." }));
            KD().staticBox(pg, "Left Click Mouse Commands").append(...leftClickCommands("Toggle selection"));
          } },
          { label: "Colors", build(pg) { boardColorsPage(pg, true); } },
        ] },
        { label: "PCB Editor", pages: [
          { label: "Display Options", build(pg) {
            // panel_display_options (PCB Editor page): PANEL_GAL_OPTIONS on the left; Clearance Outlines, Annotations
            // and the rest on the right
            const d = p.pcbDisplay;
            const [, R] = displayCols(pg, "pcb");
            const row = (label: string, ...ctl: Node[]) => h("div", { class: "kd-row", style: "margin-bottom:6px;gap:6px" }, h("label", { style: "color:var(--ink-2)" }, label), ...ctl);
            // panel_display_options_base: Pads, Clearance Outlines, then the PCB Editor page's Annotations, Selection &
            // Highlighting and Cross-probing (with Refresh 3D view automatically under it)
            const xp = d.crossProbing || (d.crossProbing = { onSelection: true, centerOnItems: true, zoomToFit: true, autoHighlight: true, flashSelection: false });
            const pd = KD().staticBox(R, "Pads");
            pd.append(checkbox("Use via color for normal through hole padstacks", !!d.viaColorForTHPads, (on) => { d.viaColorForTHPads = on; }, { id: "kd-pref-viacolorthpads" }));
            const cl = KD().staticBox(R, "Clearance Outlines");
            cl.append(row("Tracks:", select([["0", "Do not show clearances"], ["1", "Show when routing"], ["2", "Show when routing w/ via clearance at end"], ["3", "Show when routing and editing"], ["4", "Show always"]], String(d.trackClearance), (v) => { d.trackClearance = +v; }, { id: "kd-pref-trackclearance", style: "width:320px" })),
              checkbox("Show pad clearance", d.padClearance !== false, (on) => { d.padClearance = on; }, { id: "kd-pref-padclearance" }));
            const ap = KD().staticBox(R, "Annotations");
            // m_ShowNetNamesOption: the choice index is pcb_display.net_names_mode
            ap.append(row("Net names:", select([["0", "Do not show"], ["1", "Show on pads"], ["2", "Show on tracks"], ["3", "Show on pads & tracks"]], String(d.netNamesMode), (v) => { d.netNamesMode = +v; d.showNetNames = +v !== 0; }, { id: "kd-pref-netnamesmode", style: "width:220px" })),
              checkbox("Show pad numbers", d.showPadNumbers, (on) => { d.showPadNumbers = on; }, { id: "kd-pref-padnumbers" }));
            const sh = KD().staticBox(R, "Selection & Highlighting");
            sh.append(checkbox("Show all fields when parent footprint is selected", d.forceShowFieldsWhenFPSelected !== false, (on) => { d.forceShowFieldsWhenFPSelected = on; }, { id: "kd-pref-forceshowfields" }));
            const cp = KD().staticBox(R, "Cross-probing");
            cp.append(checkbox("Select/highlight objects corresponding to schematic selection", xp.onSelection, (on) => { xp.onSelection = on; }, { id: "kd-pref-xp-onselection" }),
              checkbox("Center view on cross-probed items", xp.centerOnItems, (on) => { xp.centerOnItems = on; }, { id: "kd-pref-xp-center" }),
              checkbox("Zoom to fit cross-probed items", xp.zoomToFit, (on) => { xp.zoomToFit = on; }, { id: "kd-pref-xp-zoom" }),
              checkbox("Highlight cross-probed nets", xp.autoHighlight, (on) => { xp.autoHighlight = on; }, { id: "kd-pref-xp-highlight" }),
              checkbox("Flash cross-probed selection", xp.flashSelection, (on) => { xp.flashSelection = on; }, { id: "kd-pref-xp-flash" }),
              checkbox("Refresh 3D view automatically", !!d.live3DRefresh, (on) => { d.live3DRefresh = on; }, { id: "kd-pref-live3drefresh" }));
          } },
          { label: "Grids", build: gridsPage("pcb") },
          { label: "Snapping", build(pg) { snappingPage(pg, "pcb"); } },
          { label: "Origins & Axes", build(pg) {
            // panel_pcbnew_display_origin: where the status bar counts from, and which way each axis increases
            const o = p.pcbOrigin;
            const group = (title: string, name: string, rows: [string, string][], value: string, set: (v: string) => void) => {
              const box = h("div", { style: "margin-bottom:12px" }, h("div", { style: "margin-bottom:4px" }, title));
              for (const [v, label] of rows) {
                const r = h("input", { type: "radio", name, value: v, id: `kd-pref-${name}-${v}` }) as HTMLInputElement; r.checked = v === value;
                r.addEventListener("change", () => { if (r.checked) set(v); });
                box.append(h("label", { class: "kd-row", style: "margin-left:16px;gap:6px" }, r, label));
              }
              pg.append(box);
            };
            group("Display Origin", "origin", [["page", "Page origin"], ["aux", "Drill/place file origin"], ["grid", "Grid origin"]], o.origin, (v) => { o.origin = v as "page" | "aux" | "grid"; });
            group("X Axis", "xaxis", [["right", "Increases right"], ["left", "Increases left"]], o.invertX ? "left" : "right", (v) => { o.invertX = v === "left"; });
            group("Y Axis", "yaxis", [["up", "Increases up"], ["down", "Increases down"]], o.invertY ? "up" : "down", (v) => { o.invertY = v === "up"; });
          } },
          { label: "Editing Options", build(pg) {
            // panel_edit_options (PCB): Editing Options and Left Click Mouse Commands on the left, Ratsnest and
            // Miscellaneous on the right (the board page of m_optionsBook)
            const e = p.pcbEditing;
            const L = h("div", { style: "flex:1 1 360px;min-width:0" }), R = h("div", { style: "flex:1 1 260px;min-width:0" });
            pg.append(h("div", { style: "display:flex;gap:16px;flex-wrap:wrap" }, L, R));
            const row = (label: string, ...ctl: Node[]) => h("div", { class: "kd-row", style: "margin-bottom:6px;gap:6px" }, h("label", { style: "color:var(--ink-2)" }, label), ...ctl);
            const ed = KD().staticBox(L, "Editing Options");
            const rot = textInput(String(e.rotationAngle), (v) => { const n = parseFloat(v); if (isFinite(n) && n > 0 && n <= 360) e.rotationAngle = n; }, { id: "kd-pref-rotstep", style: "width:80px" });
            rot.title = "Set increment (in degrees) for context menu and hotkey rotation.";
            const grid = (...rows: [string, Node][]) => h("div", { style: "display:grid;grid-template-columns:max-content minmax(0,1fr);gap:6px 8px;align-items:center;margin-top:6px" },
              ...rows.flatMap(([l, c]) => [h("label", { style: "color:var(--ink-2);white-space:nowrap" }, l), c]));
            ed.append(checkbox("Constrain actions to H, V, 45 degrees", hv45, (on) => { hv45 = on; }, { id: "kd-pref-hv45" }),
              grid(["Step for rotate commands:", h("div", { class: "kd-row", style: "gap:6px" }, rot, h("span", null, "deg"))],
                ["Arc editing mode:", select([["0", "Keep center, adjust radius"], ["1", "Keep endpoints or direction of starting point"], ["2", "Keep center and radius, adjust endpoints"]], String(arcEdit), (v) => { arcEdit = +v; }, { id: "kd-pref-arcedit", style: "width:100%" })],
                ["Track mouse-drag mode:", select([["move", "Move"], ["drag", "Drag (45 degree mode)"], ["dragFree", "Drag (free angle)"]], e.trackDragAction, (v) => { e.trackDragAction = v as typeof e.trackDragAction; }, { id: "kd-pref-trackdrag", style: "width:100%" })],
                // m_rbFlipLeftRight / m_rbFlipTopBottom ("Flip board items:"), PCBNEW_SETTINGS m_FlipDirection (top/bottom by default)
                ["Flip board items:", h("div", { class: "kd-row", style: "gap:14px" }, ...([[true, "Left/right", "lr"], [false, "Top/bottom", "tb"]] as [boolean, string, string][]).map(([v, label, id]) => {
                  const r = h("input", { type: "radio", name: "kd-pref-flipdir", id: `kd-pref-flipdir-${id}` }) as HTMLInputElement; r.checked = !!e.flipLeftRight === v;
                  r.addEventListener("change", () => { if (r.checked) e.flipLeftRight = v; }); return h("label", { class: "kd-row", style: "gap:6px" }, r, label);
                }))]),
              // m_cbAreaAnchorPick (PCBNEW_SETTINGS::m_AreaAnchorPointSelection)
              checkbox("Show and edit anchor points on multi-selections", !!e.areaAnchorPointSelection, (on) => { e.areaAnchorPointSelection = on; }, { id: "kd-pref-areaanchor", title: "If checked, selecting multiple items shows their anchor points. Anchor points can be picked by click, box, or lasso, and dragging a picked point moves all picked points as one block." }),
              checkbox("Allow free pads", !!e.allowFreePads, (on) => { e.allowFreePads = on; }, { id: "kd-pref-freepads", title: "If checked, pads can be moved with respect to the rest of the footprint." }));
            // Left Click Mouse Commands (m_mouseCmdsWinLin / m_mouseCmdsOSX): fixed rows, and Ctrl's choice
            const lc = KD().staticBox(L, "Left Click Mouse Commands");
            const radio = (v: boolean, label: string) => { const r = h("input", { type: "radio", name: "kd-pref-ctrlclick", id: `kd-pref-ctrlclick-${v ? "hl" : "toggle"}` }) as HTMLInputElement; r.checked = e.ctrlClickHighlight === v; r.addEventListener("change", () => { if (r.checked) e.ctrlClickHighlight = v; }); return h("label", { class: "kd-row", style: "gap:6px" }, r, label); };
            lc.append(...leftClickCommands(h("div", null, radio(false, "Toggle selection"), radio(true, "Highlight net (for pads/tracks)"))));
            const rb = KD().staticBox(R, "Ratsnest");
                        // wxSpinCtrlDouble( 0.5, 10, 0.5, 0.5 ) with 1 digit: a typed value is clamped to the range and rounded
            const thick = h("input", { type: "number", min: "0.5", max: "10", step: "0.5", value: String(e.ratsnestThickness), id: "kd-pref-ratsthick", style: "width:80px" }) as HTMLInputElement;
            thick.addEventListener("change", () => { const n = parseFloat(thick.value); if (!isFinite(n)) { thick.value = String(e.ratsnestThickness); return; }
              e.ratsnestThickness = Math.round(Math.max(0.5, Math.min(10, n)) * 10) / 10; thick.value = String(e.ratsnestThickness); });
            rb.append(checkbox("Show ratsnest with curved lines", curved, (on) => { curved = on; }, { id: "kd-pref-curvedrats" }), row("Ratsnest line thickness:", thick));
            const misc = KD().staticBox(R, "Miscellaneous");
            misc.append(checkbox("<ESC> clears net highlighting", e.escClearsNetHighlight, (on) => { e.escClearsNetHighlight = on; }, { id: "kd-pref-escclears" }),
              checkbox("Show page limits", p.pcbDisplay.showPageLimits, (on) => { p.pcbDisplay.showPageLimits = on; }, { id: "kd-pref-pagelimits", title: "Draw an outline to show the sheet size." }),
              checkbox("Show courtyard collisions when moving/dragging", e.showCourtyardCollisions, (on) => { e.showCourtyardCollisions = on; }, { id: "kd-pref-courtyard" }),
              checkbox("Automatically refill zones", e.autoRefillZones, (on) => { e.autoRefillZones = on; }, { id: "kd-pref-autorefill", title: "If checked, zones will be re-filled after each edit operation" }));
          } },
          { label: "Colors", build(pg) { boardColorsPage(pg, false); } },
          { label: "Action Plugins", build(pg) { actionPluginsPage(pg, plugRows, plug); } },
          // not a KiCad panel: Junction's switch for running KiCad's own engine in the browser (engine/bridge.ts)
          { label: "KiCad Engine", build(pg) {
            const box = KD().staticBox(pg, "KiCad Engine (preview)");
            box.append(
              checkbox("Run the design rules check, zone fills and the router on KiCad's engine in this browser", engineOn, (on) => { engineOn = on; }, { id: "kd-pref-engine", title: "The desktop app's own C++ engine, compiled to WebAssembly. It checks and fills the board as it is on your screen, without the server." }),
              h("div", { style: "color:var(--ink-2);margin:8px 0 0 22px;max-width:560px;line-height:1.45" }, "The engine is downloaded once (about 6 MB) the first time a board needs it. When it is off, or cannot start, checks run as before. The setting is kept in this browser and takes effect the next time a board is opened."));
          } },
        ] },
        { label: "3D Viewer", pages: [
          { label: "General", build(pg) {
            // panel_3D_display_options_base: Render Options (render.clip_silk_on_via_annuli, render.subtract_mask_from_silk,
            // render.show_zones, render.plated_and_bare_copper)
            const ro = KD().staticBox(pg, "Render Options");
            ro.append(r3dBox("Clip silkscreen at via annuli", "clipSilkOnViaAnnuli"), r3dBox("Clip silkscreen at solder mask edges", "subtractMaskFromSilk"),
              r3dBox("Show filled areas in zones", "showZones"), r3dBox("Use bare copper color for unplated copper (slow)", "differentiatePlatedCopper"));
          } },
          { label: "Realtime Renderer", build(pg) {
            // panel_3D_opengl_options_base: Rendering Options (render.opengl_show_model_bbox, render.opengl_copper_thickness)
            const ro = KD().staticBox(pg, "Rendering Options");
            ro.append(r3dBox("Show model bounding boxes", "bbox"), r3dBox("Show copper and tech layers thickness (slow)", "copperThickness"));
          } },
        ] },
      ], { selected: page || lastPage || "Mouse and Touchpad" });
    },
    ok() {
      // PANEL_MOUSE_SETTINGS::TransferDataFromWindow: one modifier per vertical scroll action
      if (!scrollModsValid(p.mouse)) { toast("Only one action can be assigned to each vertical scroll setting", 4000); return false; }
      p.schFieldNames = cleanFieldTemplates(p.schFieldNames);
      // PANEL_EESCHEMA_COLOR_SETTINGS::validateSave: a user theme with items in the background colour asks first
      const ut = p.schColors.user.find((u) => u.id === p.schColors.theme);
      if (ut && !bgConfirmed && hiddenByBackground(ut.colors).length) {
        const okBtn = body0 && body0.closest(".kd-dialog")?.querySelector<HTMLButtonElement>(".kd-foot .btn.primary");
        void askConfirm("Warning", "Some items have the same color as the background\nand they will not be seen on the screen.  Are you\nsure you want to use these colors?", { ok: "Yes", cancel: "No" })
          .then((yes) => { if (yes && okBtn) { bgConfirmed = true; okBtn.click(); } });
        return false;
      }
      setSnapAllLayersPref(false, !!p.pcbSnapping.allLayers); setSnapAllLayersPref(true, !!p.fpSnapping.allLayers);
      lastPage = pageKey() || lastPage; if (hk) hk.apply(); if (uiMode !== getThemeMode()) setThemeMode(uiMode); savePrefs(p); applySchView(view, p); if (contrast !== getInactiveMode()) setInactiveMode(contrast); if (pcbTools() && arcEdit !== pcbTools()!.arcEditMode()) pcbTools()!.setArcEditMode(arcEdit);
      // PANEL_EDIT_OPTIONS::TransferDataFromWindow: m_AngleSnapMode = checked ? DEG45 : DIRECT (only when the box changed, so a 90 degree mode stays)
      const t = pcbTools(); if (t && t.setAngleSnap && hv45 !== (snap0 !== "free")) t.setAngleSnap(null, hv45 ? "45" : "free");
      const rs = ratsnestState(); if (rs && curved !== curved0) rs.setCurvedRatsnest(curved);
      if (plug && JSON.stringify(plugRows.map((r) => [r.id, r.visible])) !== JSON.stringify(plugRows0.map((r) => [r.id, r.visible]))) void plug.saveActionOrder(plugRows.map((r) => [r.id, r.visible] as [string, boolean]));
      if (JSON.stringify([r3d, bbox3d]) !== r3d0) {
        let all: Record<string, unknown> = {}; try { const v = JSON.parse(localStorage.getItem(V3D_KEY) || "null"); if (v && typeof v === "object") all = v; } catch { /* none */ }
        all.render = { ...((all.render as object) || {}), ...r3d }; all.vis = { ...((all.vis as object) || {}), bbox: bbox3d };
        try { localStorage.setItem(V3D_KEY, JSON.stringify(all)); } catch { /* no storage */ }
        window.dispatchEvent(new CustomEvent("kui-v3d-render"));
      }
      if (engineOn !== engineWas) { setEngineEnabled(engineOn); toast(engineOn ? "KiCad's engine will be used the next time a board is opened" : "KiCad's engine is switched off"); }
      if (waka) waka.apply().catch((e) => toast(`WakaTime settings were not saved: ${e instanceof Error ? e.message : String(e)}`)); } });
}

/** PANEL_COMMON_SETTINGS::applySettingsToPanel: the dimming factor as a whole percent ("%.0f"). */
export function dimmingText(f: number): string { return (f * 100).toFixed(0); }
/** PANEL_COMMON_SETTINGS::TransferDataFromWindow: the typed percent / 100 (80 when the text is no number, wxString::ToDouble). */
export function dimmingFactor(text: string): number { const t = text.trim(); const v = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(t) ? Number(t) : 80; return v / 100; }

/** isScrollModSetValid: zoom, pan left / right and pan up / down each on a different modifier. */
export function scrollModsValid(m: Prefs["mouse"]): boolean { return m.zoomMod !== m.panHMod && m.panHMod !== m.panVMod && m.panVMod !== m.zoomMod; }

/**
 * PANEL_MOUSE_SETTINGS (common/dialogs/panel_mouse_settings_base.cpp): Pan and Zoom, Drag Gestures and Scroll
 * Gestures, with the radio grid of modifiers per vertical-scroll action and the two reset buttons.
 */
/**
 * PANEL_EDIT_OPTIONS' Left Click Mouse Commands (m_mouseCmdsWinLin / m_mouseCmdsOSX): the note and the fixed rows, the
 * Ctrl row showing `ctrl` (the board editor's Toggle selection / Highlight net choice).  The modifier names come from
 * keys.ts, in the order each of KiCad's two panels writes them ("Ctrl+Shift", "Shift+Cmd").  With `ctrl` null, the rows of
 * PANEL_EESCHEMA_EDITING_OPTIONS' m_leftClickCmdsBook (no Click or Ctrl row, no colons).
 */
function leftClickCommands(ctrl: Node | string | null): HTMLElement[] {
  const ctrlK = modName("Ctrl"), shiftK = modName("Shift"), altK = modName("Alt");
  // PANEL_EESCHEMA_EDITING_OPTIONS (ctrl null) lists Long Click, Shift and Ctrl+Shift only, without colons
  const c = ctrl === null ? "" : ":";
  const cmds: [string, Node | string][] = [...(ctrl === null ? [] : [["Click:", "Select item(s)"] as [string, string]]), [`Long Click${c}`, "Clarify selection from menu"], [`${shiftK}${c}`, "Add item(s) to selection"],
    [(IS_MAC ? `${shiftK}+${ctrlK}` : `${ctrlK}+${shiftK}`) + c, "Remove item(s) from selection"], ...(ctrl === null ? [] : [[`${ctrlK}:`, ctrl] as [string, Node | string]])];
  if (IS_MAC) cmds.push([`${altK}${c}`, "Clarify selection from menu"]);
  const note = IS_MAC ? `Left click (and drag) actions depend on 3 modifier keys:\n${altK}, ${shiftK} and ${ctrlK}` : `Left click (and drag) actions depend on 2 modifier keys:\n${shiftK} and ${ctrlK}`;
  return [h("div", { style: "font-style:italic;color:var(--ink-3);font-size:var(--fs-sm);margin-bottom:6px;white-space:pre-line" }, note),
    h("div", { style: "display:grid;grid-template-columns:max-content 1fr;gap:4px 12px;align-items:start" }, ...cmds.flatMap(([k, v]) => [h("span", null, k), typeof v === "string" ? h("span", null, v) : v]))];
}

function mousePage(pg: HTMLElement, p: Prefs): void {
  const m = p.mouse;
  const pz = KD().staticBox(pg, "Pan and Zoom");
  const zoomSlider = h("input", { type: "range", min: "1", max: "10", step: "1", value: String(m.zoomSpeed), id: "kd-pref-zoomspeed", disabled: m.autoZoomSpeed, style: "width:160px" }) as HTMLInputElement;
  zoomSlider.addEventListener("input", () => { m.zoomSpeed = +zoomSlider.value; });
  const panSlider = h("input", { type: "range", min: "1", max: "10", step: "1", value: String(m.autoPanSpeed), id: "kd-pref-autopanspeed", style: "width:160px" }) as HTMLInputElement;
  panSlider.addEventListener("input", () => { m.autoPanSpeed = +panSlider.value; });
  // wxGridBagSizer: (0,0) center, (0,2) auto pan, (1,0..2) acceleration, (2,0) zoom speed, (2,2) auto pan speed
  pz.append(h("div", { style: "display:grid;grid-template-columns:max-content 30px max-content;gap:4px 0;align-items:center" },
    checkbox("Center and warp cursor on zoom", m.centerOnZoom, (on) => { m.centerOnZoom = on; }, { id: "kd-pref-centerzoom" }), h("span"),
    checkbox("Automatically pan while moving object", m.autoPan, (on) => { m.autoPan = on; }, { id: "kd-pref-autopan" }),
    h("div", { style: "grid-column:1 / span 3" }, checkbox("Use zoom acceleration", m.zoomAccel, (on) => { m.zoomAccel = on; }, { id: "kd-pref-zoomaccel" })),
    h("div", { class: "kd-row", style: "margin-top:6px" }, h("label", { style: "color:var(--ink-2)" }, "Zoom speed:"), zoomSlider,
      checkbox("Automatic", m.autoZoomSpeed, (on) => { m.autoZoomSpeed = on; zoomSlider.disabled = on; }, { id: "kd-pref-zoomauto" })), h("span"),
    h("div", { class: "kd-row", style: "margin-top:6px" }, h("label", { style: "color:var(--ink-2)" }, "Auto pan speed:"), panSlider)));
  const dg = KD().staticBox(pg, "Drag Gestures");
  const drag3: [string, string][] = [["pan", "Pan"], ["zoom", "Zoom"], ["none", "None"]];
  dg.append(h("div", { style: "display:grid;grid-template-columns:max-content 340px;gap:6px 10px;align-items:center" },
    h("label", null, "Left button drag:"), select([["select", "Draw selection rectangle"], ["dragSelected", "Drag selected objects; otherwise draw selection rectangle"], ["dragAny", "Drag any object (selected or not)"]],
      m.leftDrag, (v) => { m.leftDrag = v as Prefs["mouse"]["leftDrag"]; }, { id: "kd-pref-left" }),
    h("label", null, "Middle button drag:"), select(drag3, m.middleDrag, (v) => { m.middleDrag = v as Prefs["mouse"]["middleDrag"]; }, { id: "kd-pref-middle" }),
    h("label", null, "Right button drag:"), select(drag3, m.rightDrag, (v) => { m.rightDrag = v as Prefs["mouse"]["rightDrag"]; }, { id: "kd-pref-right" }),
    h("label", null, "Pan on mouse movement with key:"), select([["", "None"], ["alt", modName("Alt")], ["ctrl", modName("Ctrl")], ["shift", modName("Shift")]], m.motionPanMod, (v) => { m.motionPanMod = v as ScrollMod; }, { id: "kd-pref-motionpan" })));
  const sg = KD().staticBox(pg, "Scroll Gestures");
  const touch = select([["native", "Native gestures (recommended)"], ["scroll", "Configurable scroll gestures"]], m.touchpadMode, (v) => { m.touchpadMode = v as "native" | "scroll"; }, { id: "kd-pref-touchpad" });
  sg.append(h("div", { class: "kd-row" }, h("label", { style: "white-space:nowrap" }, "Touchpad navigation:"), touch),
    h("p", { class: "kd-note", style: "margin:4px 0 8px" }, "Native gestures use two-finger movement to pan and pinch to zoom. Mouse wheel mappings remain active in both modes."),
    h("div", { style: "margin-bottom:4px" }, "Vertical touchpad or scroll wheel movement:"));
  // m_scrollWarning: BITMAPS::small_warning with the message as its tooltip (and, here, beside it)
  const warn = h("div", { class: "kd-note", id: "kd-pref-scrollwarn", title: "Only one action can be assigned to each column", style: "color:var(--err);display:none;align-items:center;gap:5px" }, kicadIcon("small_warning", 16), "Only one action can be assigned to each column");
  const grid = h("div", { id: "kd-pref-scrollgrid", style: "display:grid;grid-template-columns:max-content repeat(4, 42px) max-content;gap:4px 0;align-items:center;justify-items:center" });
  // panel_mouse_settings.cpp: the column labels are Cmd and Option on macOS
  const MODS: [ScrollMod, string][] = [["", "--"], ["ctrl", modName("Ctrl")], ["shift", modName("Shift")], ["alt", modName("Alt")]];
  const radios: Record<string, HTMLInputElement[]> = {};
  const reverse: Record<string, HTMLInputElement> = {};
  const rowKey = { zoom: "zoomMod", panv: "panVMod", panh: "panHMod" } as const;
  const sync = () => {
    for (const [row, key] of Object.entries(rowKey)) radios[row]!.forEach((r, i) => { r.checked = m[key] === MODS[i]![0]; });
    reverse.zoom!.checked = m.reverseZoom; reverse.panh!.checked = m.reversePanH; hzPan.checked = m.horizontalPan;
    warn.style.display = scrollModsValid(m) ? "none" : "flex";
  };
  grid.append(h("span"), ...MODS.map(([, l]) => h("label", { style: "color:var(--ink-2)" }, l)), h("span"));
  for (const [row, label] of [["zoom", "Zoom:"], ["panv", "Pan up/down:"], ["panh", "Pan left/right:"]] as const) {
    radios[row] = MODS.map(([mod]) => {
      const r = h("input", { type: "radio", name: `kd-pref-scroll-${row}`, "data-mod": mod || "none", id: `kd-pref-${row}-${mod || "none"}` }) as HTMLInputElement;
      r.addEventListener("change", () => {
        const cur = { zoom: m.zoomMod, panh: m.panHMod, panv: m.panVMod }; const next = assignScrollMod(cur, row, mod);
        m.zoomMod = next.zoom; m.panHMod = next.panh; m.panVMod = next.panv; sync();
      });
      return r;
    });
    let rev: Node = h("span");
    if (row !== "panv") { const cb = h("input", { type: "checkbox", id: `kd-pref-${row}-reverse` }) as HTMLInputElement; reverse[row] = cb;
      cb.addEventListener("change", () => { if (row === "zoom") m.reverseZoom = cb.checked; else m.reversePanH = cb.checked; }); rev = h("label", { class: "kd-chk", style: "justify-self:start;margin-left:8px" }, cb, "Reverse"); }
    grid.append(h("label", { style: "justify-self:end;padding-right:8px" }, label), ...radios[row]!, rev);
  }
  const hzPan = h("input", { type: "checkbox", id: "kd-pref-hpan" }) as HTMLInputElement;
  hzPan.addEventListener("change", () => { m.horizontalPan = hzPan.checked; });
  // onMouseDefaults / onTrackpadDefaults
  const setMods = (zoom: ScrollMod, panh: ScrollMod, panv: ScrollMod, hpan: boolean) => { m.zoomMod = zoom; m.panHMod = panh; m.panVMod = panv; m.reverseZoom = false; m.reversePanH = false; m.horizontalPan = hpan; sync(); };
  sg.append(grid, warn, h("label", { class: "kd-chk", style: "margin-top:8px" }, hzPan, "Pan left/right with horizontal movement"),
    h("div", { class: "kd-row", style: "margin-top:10px;gap:8px" },
      h("button", { class: "btn", type: "button", id: "kd-pref-mousedefaults", onclick: () => setMods("", "ctrl", "shift", false) }, "Reset to Mouse Defaults"),
      h("button", { class: "btn", type: "button", id: "kd-pref-trackpaddefaults", onclick: () => { m.touchpadMode = "scroll"; touch.value = "scroll"; setMods("ctrl", "shift", "", true); } }, "Reset to Configurable Touchpad Defaults")));
  sync();
}

/** One row of the Action Plugins grid. */
interface PluginRow { id: string; name: string; plugin: string; description: string; visible: boolean; icon: string | null }
/** What the Action Plugins page asks of the plugin host (plugins/host.ts, window.KcPlugins). */
interface PluginHost { actionPluginRows(editor?: string): PluginRow[]; saveActionOrder(rows: [string, boolean][]): Promise<void>; openManager?: (tab?: "installed" | "browse" | "official" | "project" | "publish" | "review") => void; refresh?: () => Promise<void>; pluginErrors?: () => { plugin: string; text: string }[] }
/**
 * PANEL_PCBNEW_ACTION_PLUGINS (pcbnew/dialogs/panel_pcbnew_action_plugins.cpp): the grid of the board editor's
 * plugin actions (Action with its icon, or BITMAPS::puzzle_piece for one without, Show Button, Plugin, Description)
 * in the order the toolbar and Tools > External Plugins show them; Move Up / Move Down (small_up / small_down;
 * WX_GRID::OnMoveRowUp/Down keep the moved row selected); Open Plugin Directory (small_folder: the folder the
 * plugins are installed in is the Plugin and Content Manager's Installed list here); Reload Plugins (small_refresh);
 * Show Plugin Errors (small_warning), shown only when a plugin has failed, as KiCad hides it with no errors.
 */
function actionPluginsPage(pg: HTMLElement, rows: PluginRow[], plug: PluginHost | undefined): void {
  let sel = rows.length ? 0 : -1;
  const tb = h("tbody", { id: "kd-pref-plugins" });
  const fill = (): void => {
    tb.replaceChildren(...rows.map((r, i) => {
      const box = h("input", { type: "checkbox", "data-show": r.id, "aria-label": `Show ${r.name} button` }) as HTMLInputElement; box.checked = r.visible;
      box.addEventListener("change", () => { r.visible = box.checked; });
      const icon = r.icon ? h("img", { src: r.icon, alt: "", width: "20", height: "20", style: "width:20px;height:20px;object-fit:contain;flex:none" }) : kicadIcon("puzzle_piece", 20);
      if (r.icon) icon.addEventListener("error", () => icon.replaceWith(kicadIcon("puzzle_piece", 20)), { once: true });
      const tr = h("tr", { "data-action": r.id, class: i === sel ? "sel" : "" },
        h("td", null, h("span", { style: "display:inline-flex;align-items:center;gap:6px;padding:1px 4px" }, icon, r.name)),
        h("td", { style: "text-align:center" }, box), h("td", { class: "ro" }, r.plugin), h("td", { class: "ro" }, r.description));
      tr.addEventListener("click", (ev) => { if ((ev.target as HTMLElement).tagName === "INPUT") return; sel = i; fill(); });
      return tr;
    }));
    up.disabled = sel <= 0; down.disabled = sel < 0 || sel >= rows.length - 1;
    const errs = plug && plug.pluginErrors ? plug.pluginErrors() : [];
    errBtn.style.display = errs.length ? "" : "none";
  };
  const move = (d: number): void => { const j = sel + d; if (sel < 0 || j < 0 || j >= rows.length) return; const t = rows[sel]!; rows[sel] = rows[j]!; rows[j] = t; sel = j; fill(); };
  // PANEL_PCBNEW_ACTION_PLUGINS: m_moveUpButton / m_moveDownButton draw BITMAPS::small_up / small_down
  const up = bitmapButton("small_up", "Move Up", () => move(-1), { id: "kd-pref-plugin-up" }), down = bitmapButton("small_down", "Move Down", () => move(1), { id: "kd-pref-plugin-down" });
  const dir = bitmapButton("small_folder", "Open Plugin Directory", () => { if (plug && plug.openManager) plug.openManager("installed"); }, { id: "kd-pref-plugin-dir" });
  const reload = bitmapButton("small_refresh", "Reload Plugins", () => {
    if (!plug || !plug.refresh) return;
    reload.disabled = true;
    void plug.refresh().then(() => {
      // the order and the boxes on screen are kept; plugins that came or went join or leave the list
      const was = new Map(rows.map((r) => [r.id, r] as [string, PluginRow])), fresh = plug.actionPluginRows("pcb");
      const kept = rows.filter((r) => fresh.some((f) => f.id === r.id)).map((r) => Object.assign(fresh.find((f) => f.id === r.id)!, { visible: r.visible }));
      const added = fresh.filter((f) => !was.has(f.id));
      rows.splice(0, rows.length, ...kept, ...added); sel = rows.length ? Math.min(Math.max(sel, 0), rows.length - 1) : -1; fill();
    }).finally(() => { reload.disabled = false; });
  }, { id: "kd-pref-plugin-reload" });
  const errBtn = bitmapButton("small_warning", "Show Plugin Errors", () => {
    const errs = plug && plug.pluginErrors ? plug.pluginErrors() : [];
    messageBox("Plugin Errors", errs.length ? errs.map((e) => `${e.plugin}:\n${e.text}`).join("\n\n") : "No plugin reported an error.");
  }, { id: "kd-pref-plugin-errors" });
  if (!plug) for (const b of [dir, reload]) b.disabled = true;
  const th = (t: string, w?: number) => h("th", w ? { style: `width:${w}px` } : null, t);
  const table = h("table", { class: "kd-grid", style: "width:100%" }, h("thead", null, h("tr", null, th("Action"), th("Show Button", 100), th("Plugin"), th("Description"))), tb);
  pg.append(h("div", { class: "kd-grid-wrap", style: "height:380px;overflow:auto" }, table),
    rows.length ? "" : h("p", { class: "kd-note", style: "margin:8px 0 0" }, "No plugin adds an action to the PCB Editor.  Install plugins from the Plugin and Content Manager."),
    h("div", { class: "kd-grid-btns", style: "margin-top:5px" }, up, down, h("span", { style: "width:15px" }), dir, reload, errBtn));
  fill();
}

// ---------------------------------------------------------------- Schematic Editor > Display Options
/** The View-menu settings the page shows (their render option, KiCad's default). */
interface SchView { directiveLabels: boolean; ercErrors: boolean; ercWarnings: boolean; ercExclusions: boolean; simExclusions: boolean; opVoltages: boolean; opCurrents: boolean; pinAltIcons: boolean }
const SCH_VIEW_DEFAULTS: SchView = { directiveLabels: true, ercErrors: true, ercWarnings: true, ercExclusions: false, simExclusions: true, opVoltages: true, opCurrents: true, pinAltIcons: true };
const VIEW_KEYS: [keyof SchView, string, string][] = [["directiveLabels", "showDirectiveLabels", "toggleDirectiveLabels"], ["ercErrors", "showErcErrors", "toggleERCErrors"], ["ercWarnings", "showErcWarnings", "toggleERCWarnings"],
  ["ercExclusions", "showErcExclusions", "toggleERCExclusions"], ["simExclusions", "markSimExclusions", "markSimExclusions"], ["opVoltages", "showOpVoltages", "toggleOPVoltages"], ["opCurrents", "showOpCurrents", "toggleOPCurrents"], ["pinAltIcons", "showPinAltIcons", "togglePinAltIcons"]];
function schViewNow(): SchView {
  const ro = (E.renderOpts || {}) as Record<string, unknown>, v = Object.assign({}, SCH_VIEW_DEFAULTS);
  for (const [k, key] of VIEW_KEYS) if (ro[key] !== undefined) (v as unknown as Record<string, boolean>)[k] = !!ro[key];
  return v;
}
function applySchView(v: SchView, p: Prefs): void {
  const ro = E.renderOpts as Record<string, unknown>; const tog: Record<string, boolean> = {};
  for (const [k, key, id] of VIEW_KEYS) { const on = (v as unknown as Record<string, boolean>)[k]; ro[key] = on; tog[id] = on; }
  setToggles(tog);
  try { KiCadCanvas.setSchDisplay({ pinAltIcons: v.pinAltIcons }, E.kdoc && isSch() ? E.kdoc : null); } catch { /* no schematic */ }
  store.slice("viewport", { renderOpts: Object.assign({}, E.renderOpts) }); (E as unknown as { renderFull: boolean }).renderFull = true; requestRender();
}
/** PANEL_EESCHEMA_DISPLAY_OPTIONS: PANEL_GAL_OPTIONS (galPanel) and Cross-probing on the left, Appearance and Selection && Highlighting on the right. */
function schDisplayPage(L: HTMLElement, R: HTMLElement, p: Prefs, v: SchView): void {
  const d = p.schDisplay, D = DEFAULT_PREFS.schDisplay;
  const val = <K extends keyof Prefs["schDisplay"]>(k: K): NonNullable<Prefs["schDisplay"][K]> => (d[k] ?? D[k]) as NonNullable<Prefs["schDisplay"][K]>;
  const cb = (label: string, on: boolean, set: (on: boolean) => void, id: string, title?: string): HTMLElement => checkbox(label, on, set, { id: "kd-pref-" + id, title });
  const vcb = (label: string, k: keyof SchView, id: string, title?: string): HTMLElement => cb(label, !!v[k], (on) => { (v as unknown as Record<string, boolean>)[k] = on; }, id, title);
  const spin = (k: "selWidth" | "highlightWidth" | "collisionWidth" | "colorHighlightThickness" | "colorHighlightOpacity", min: number, max: number, step: number, id: string): HTMLInputElement => {
    const i = h("input", { type: "number", min: String(min), max: String(max), step: String(step), value: String(val(k)), id: "kd-pref-" + id, style: "width:80px" }) as HTMLInputElement;
    i.addEventListener("change", () => { const x = Math.max(min, Math.min(max, +i.value)); if (isFinite(x)) { (d as Record<string, unknown>)[k] = x; i.value = String(x); } });
    return i;
  };
  const head = (host: HTMLElement, title: string): HTMLElement => { const box = h("div", { style: "margin-bottom:10px" }); box.append(h("div", { style: "font-weight:600;margin:4px 0 2px" }, title), h("div", { style: "border-top:1px solid var(--line);margin:0 0 6px" })); host.append(box); return box; };
  const grid = (...rows: [string, HTMLElement, string?][]): HTMLElement => h("div", { style: "display:grid;grid-template-columns:max-content max-content max-content;gap:4px 8px;align-items:center;margin:4px 0 4px 4px" }, ...rows.flatMap(([l, c, u]) => [h("label", null, l), c, h("span", { class: "ro" }, u || "")]));
  // PANEL_GAL_OPTIONS is the left column's top (displayCols)
  const cp = head(L, "Cross-probing");
  cp.append(cb("Select/highlight objects corresponding to PCB selection", val("crossProbeSelect"), (on) => { d.crossProbeSelect = on; }, "xpselect", "Highlight symbols corresponding to selected footprints"),
    cb("Center view on cross-probed items", val("crossProbeCenter"), (on) => { d.crossProbeCenter = on; }, "xpcenter", "Ensures that cross-probed symbols are visible in the current view"),
    cb("Zoom to fit cross-probed items", val("crossProbeZoom"), (on) => { d.crossProbeZoom = on; }, "xpzoom"),
    cb("Highlight cross-probed nets", val("crossProbeHighlight"), (on) => { d.crossProbeHighlight = on; }, "xphighlight", "Highlight nets when they are highlighted in the PCB editor"),
    cb("Flash cross-probed selection", val("crossProbeFlash"), (on) => { d.crossProbeFlash = on; }, "xpflash", "Temporarily flash the newly cross-probed selection 3 times"));
  // Appearance
  const ap = head(R, "Appearance");
  ap.append(h("div", { class: "kd-row", style: "margin:0 0 4px" }, h("label", null, "Default font:"), select([["", "KiCad Font"], ...boardFontFaces((E.kdoc as KDoc | null) || null).map((f) => [f, f] as [string, string])], val("defaultFont"), (x) => { d.defaultFont = x; }, { id: "kd-pref-defaultfont", style: "width:180px" })),
    cb("Show hidden pins", d.showHiddenPins, (on) => { d.showHiddenPins = on; }, "hiddenpins"),
    cb("Show original pin numbers when remapped", val("remappedPinNumbers"), (on) => { d.remappedPinNumbers = on; }, "remappedpins"),
    cb("Show hidden fields", d.showHiddenFields, (on) => { d.showHiddenFields = on; }, "hiddenfields"),
    vcb("Show directive labels", "directiveLabels", "directivelabels"), vcb("Show ERC errors", "ercErrors", "ercerrors"), vcb("Show ERC warnings", "ercWarnings", "ercwarnings"),
    vcb("Show ERC exclusions", "ercExclusions", "ercexclusions"), vcb("Mark items which are excluded from simulation", "simExclusions", "simexclusions"),
    vcb("Show OP voltages", "opVoltages", "opvoltages"), vcb("Show OP currents", "opCurrents", "opcurrents"), vcb("Show pin alternate mode indicator icons", "pinAltIcons", "pinalticons"),
    cb("Show page limits", d.showPageLimits, (on) => { d.showPageLimits = on; }, "sch-pagelimits"));
  const se = head(R, "Selection && Highlighting".replace("&&", "&"));
  se.append(cb("Draw selected child items", val("selDrawChildren"), (on) => { d.selDrawChildren = on; }, "selchildren"), cb("Fill selected shapes", val("selFill"), (on) => { d.selFill = on; }, "selfill"),
    grid(["Selection thickness:", spin("selWidth", 0, 50, 1, "selwidth")], ["Highlight thickness:", spin("highlightWidth", 0, 50, 1, "hlwidth")], ["Net collision marker width:", spin("collisionWidth", 1, 50, 1, "collisionwidth")]),
    h("div", { class: "ro", style: "margin:0 0 6px 4px" }, "(selection color can be edited in the \"Colors\" page)"),
    cb("Highlight netclass colors", val("highlightNetclass"), (on) => { d.highlightNetclass = on; }, "hlnetclass"),
    grid(["Color highlight thickness:", spin("colorHighlightThickness", 0, 50, 1, "colhlthick")], ["Color highlight opacity:", spin("colorHighlightOpacity", 0, 100, 1, "colhlopacity"), "%"]));
}

// ---------------------------------------------------------------- Schematic Editor > Simulator
const SIM_ACTIONS: [SimWheel, string][] = [["none", "No action"], ["panLR", "Pan left/right"], ["panRL", "Pan right/left"], ["panUD", "Pan up/down"], ["zoom", "Zoom"], ["zoomH", "Zoom horizontally"], ["zoomV", "Zoom vertically"]];
const SIM_H_ACTIONS: [SimWheel, string][] = [["none", "No action"], ["panLR", "Pan left/right"], ["zoomH", "Zoom horizontally"]];
/** PANEL_SIMULATOR_PREFERENCES: Scroll Gestures (vertical by modifier, horizontal) and the two reset buttons. */
function simulatorPage(pg: HTMLElement, p: Prefs): void {
  const box = KD().staticBox(pg, "Scroll Gestures");
  const host = h("div");
  const draw = (): void => {
    host.replaceChildren();
    const s = p.sim;
    const row = (mod: string, key: keyof Prefs["sim"], acts: [SimWheel, string][]): HTMLElement[] => [h("label", null, mod), select(acts, s[key], (v) => { s[key] = v as SimWheel; }, { id: "kd-pref-sim-" + key, style: "width:200px" })];
    host.append(h("div", { style: "font-weight:600;margin:2px 0 6px" }, "Vertical Touchpad or Scroll Wheel Movement"),
      h("div", { style: "display:grid;grid-template-columns:max-content max-content;gap:4px 12px;align-items:center;margin-left:8px" },
        h("span", { class: "ro" }, "Modifier"), h("span", { class: "ro" }, "Action"),
        ...row("None:", "vNone", SIM_ACTIONS), ...row(IS_MAC ? "Cmd:" : "Ctrl:", "vCtrl", SIM_ACTIONS), ...row("Shift:", "vShift", SIM_ACTIONS), ...row(IS_MAC ? "Option:" : "Alt:", "vAlt", SIM_ACTIONS)),
      h("div", { style: "font-weight:600;margin:12px 0 6px" }, "Horizontal Touchpad Movement"),
      h("div", { style: "display:grid;grid-template-columns:max-content max-content;gap:4px 12px;align-items:center;margin-left:8px" },
        h("span", { class: "ro" }, "Modifier"), h("span", { class: "ro" }, "Action"), ...row("Any:", "h", SIM_H_ACTIONS)),
      h("div", { style: "display:flex;gap:8px;margin-top:12px" },
        h("button", { class: "btn", type: "button", id: "kd-pref-sim-mouse", onclick: () => { p.sim = Object.assign({}, SIM_MOUSE_DEFAULTS); draw(); } }, "Reset to Mouse Defaults"),
        h("button", { class: "btn", type: "button", id: "kd-pref-sim-trackpad", onclick: () => { p.sim = Object.assign({}, SIM_TRACKPAD_DEFAULTS); draw(); } }, "Reset to Trackpad Defaults")));
  };
  box.append(host); draw();
}

// ---------------------------------------------------------------- Schematic Editor > Editing Options
/** PANEL_EESCHEMA_EDITING_OPTIONS: Editing, Defaults for New Objects, Selection and the left click commands on the
 *  left; Symbol Field Automatic Placement, Repeated Items and Dialog Preferences on the right. */
function schEditingPage(pg: HTMLElement, p: Prefs): void {
  const se = p.schEditing, D = DEFAULT_PREFS.schEditing;
  const v = <K extends keyof Prefs["schEditing"]>(k: K): NonNullable<Prefs["schEditing"][K]> => (se[k] ?? D[k]) as NonNullable<Prefs["schEditing"][K]>;
  const flag = (label: string, k: "mouseDragIsDrag" | "autoStartWires" | "escClearsNetHighlight" | "autoAnnotate" | "autoPlaceSheetPins" | "unconstrainedPinSwaps" | "pinSelectsSymbol" | "autoplaceFields" | "autoplaceJustify" | "autoplaceAlign" | "footprintPreview" | "neverShowRescue", id: string, title?: string): HTMLElement =>
    checkbox(label, !!v(k), (on) => { (se as Record<string, unknown>)[k] = on; }, { id: "kd-pref-" + id, title });
  const L = h("div", { style: "flex:1;min-width:0" }), R = h("div", { style: "flex:1;min-width:0" });
  pg.append(h("div", { style: "display:flex;gap:16px" }, L, R));
  const row = (label: string, ctl: HTMLElement): HTMLElement => h("div", { class: "kd-row", style: "margin-bottom:6px" }, h("label", { style: "color:var(--ink-2);min-width:130px" }, label), ctl);
  const ed = KD().staticBox(L, "Editing");
  ed.append(row("Line drawing mode:", select([["free", "Free Angle"], ["90", "90 deg Angle"], ["45", "45 deg Angle"]], se.lineMode, (x) => { se.lineMode = x as "free" | "90" | "45"; }, { id: "kd-pref-linemode", style: "width:200px" })),
    row("Arc editing mode:", select([["center", "Keep center, adjust radius"], ["endpoints", "Keep endpoints or direction of starting point"], ["radius", "Keep center and radius, adjust endpoints"]], v("arcEditMode"), (x) => { se.arcEditMode = x as "center" | "endpoints" | "radius"; }, { id: "kd-pref-sch-arcedit", style: "width:200px" })),
    flag("Mouse drag performs Drag (G) operation", "mouseDragIsDrag", "dragmode", "If unchecked, mouse drag will perform move (M) operation"),
    flag("Automatically start wires on unconnected pins", "autoStartWires", "autowires", "When enabled, you can start wiring by clicking on unconnected pins even when the wire tool is not active"),
    flag("<ESC> clears net highlighting", "escClearsNetHighlight", "escnet", "First <ESC> in selection tool clears selection, next clears net highlighting"),
    flag("Automatically annotate symbols", "autoAnnotate", "autoannotate"),
    flag("Automatically place sheet pins", "autoPlaceSheetPins", "autosheetpins", "Place pins for hierarchical labels when placing sheets or design blocks as sheets."),
    flag("Allow unconstrained pin swaps", "unconstrainedPinSwaps", "pinswaps", "Allows swapping symbol pins' positions. May cause invalid design changes; use with caution."));
  // Defaults for New Objects: COLOR_SWATCHes (an unset colour is the theme's)
  const swatch = (k: "sheetBorder" | "sheetBackground", id: string): HTMLElement => {
    const b = h("button", { type: "button", class: "btn", id: "kd-pref-" + id, style: "width:48px;height:20px;padding:0" }) as HTMLButtonElement;
    const paint = (): void => { const c = v(k); b.style.background = c || "transparent"; b.title = c || "Default"; };
    b.addEventListener("click", () => { const cur = v(k) ? fromHex(v(k)) : null; colorPicker(cur, true, (c) => { se[k] = toHex(c); paint(); }); });
    paint(); return b;
  };
  const dn = KD().staticBox(L, "Defaults for New Objects");
  // m_Drawing.default_line_thickness (integer mils): the border width SCH_DRAWING_TOOLS gives a new sheet
  const lw = lenField(v("defaultLineThickness") * 0.0254, { units: loadUnits("eeschema").units, min: 0, onChange: (mm) => { const mils = Math.round(mm / 0.0254); if (mils > 0) se.defaultLineThickness = mils; } });
  lw.input.id = "kd-pref-sheetwidth"; lw.input.style.width = "90px";
  dn.append(row("Sheet border:", swatch("sheetBorder", "sheetborder")), row("Sheet background:", swatch("sheetBackground", "sheetbg")),
    row("Sheet border width:", h("span", { class: "kd-row" }, lw.input, h("span", { class: "ro" }, unitName(loadUnits("eeschema").units)))),
    row("Power symbols:", select([["default", "Default"], ["global", "Global"], ["local", "Local"]], v("newPowerSymbols"), (x) => { se.newPowerSymbols = x as "default" | "global" | "local"; }, { id: "kd-pref-powertype", style: "width:120px" })));
  const sl = KD().staticBox(L, "Selection");
  sl.append(flag("Clicking on a pin selects the symbol", "pinSelectsSymbol", "pinselects", "In schematic editor:\nIf enabled, clicking on a pin select the parent symbol.\nIf disabled, clicking on a pin select only the pin."));
  const lc = KD().staticBox(L, "Left Click Mouse Commands");
  lc.append(...schLeftClick());
  const ap = KD().staticBox(R, "Symbol Field Automatic Placement");
  ap.append(flag("Automatically place symbol fields", "autoplaceFields", "autoplace"), flag("Allow field autoplace to change justification", "autoplaceJustify", "autoplacejustify"),
    flag("Always align autoplaced fields to the 50 mil grid", "autoplaceAlign", "autoplacealign"));
  // Repeated Items: the pitches through UNIT_BINDER in the schematic editor's units, the label step a spin control
  const su = loadUnits("eeschema").units, uname = unitName(su);
  const pitch = (id: string, mm: number, set: (x: number) => void): HTMLInputElement => { const f = lenField(mm, { units: su, onChange: set }); f.input.id = id; f.input.style.width = "90px"; return f.input as HTMLInputElement; };
  const inc = h("input", { type: "number", id: "kd-pref-repeatinc", min: "-100000", max: "100000", step: "1", value: String(se.repeatIncrement), style: "width:90px" }) as HTMLInputElement;
  inc.addEventListener("change", () => { const x = Math.round(+inc.value); if (isFinite(x)) { se.repeatIncrement = Math.max(-100000, Math.min(100000, x)); inc.value = String(se.repeatIncrement); } });
  const ri = KD().staticBox(R, "Repeated Items");
  ri.append(h("div", { style: "display:grid;grid-template-columns:max-content max-content max-content;gap:6px 8px;align-items:center" },
    h("label", null, "Horizontal pitch:"), pitch("kd-pref-repeatx", se.repeatX, (x) => { se.repeatX = x; }), h("span", { class: "ro" }, uname),
    h("label", null, "Vertical pitch:"), pitch("kd-pref-repeaty", se.repeatY, (x) => { se.repeatY = x; }), h("span", { class: "ro" }, uname),
    h("label", null, "Label increment:"), inc, h("span", null)));
  const dp = KD().staticBox(R, "Dialog Preferences");
  dp.append(flag("Show footprint previews in Symbol Chooser", "footprintPreview", "fppreview"), flag("Never show Rescue Symbols tool", "neverShowRescue", "neverrescue"));
}
/** the schematic's "Left Click Mouse Commands" page: KiCad lists Long Click, Shift, Ctrl+Shift (and Option on a Mac). */
function schLeftClick(): HTMLElement[] {
  const ctrlK = modName("Ctrl"), shiftK = modName("Shift"), altK = modName("Alt");
  const cmds: [string, string][] = [["Long Click", "Clarify selection from menu"], [shiftK, "Add item(s) to selection"], [IS_MAC ? `${shiftK}+${ctrlK}` : `${ctrlK}+${shiftK}`, "Remove item(s) from selection"]];
  if (IS_MAC) cmds.push([altK, "Clarify selection from menu"]);
  const note = IS_MAC ? `Left click (and drag) actions depend on 3 modifier keys:\n${altK}, ${shiftK} and ${ctrlK}` : `Left click (and drag) actions depend on 2 modifier keys:\n${shiftK} and ${ctrlK}`;
  return [h("div", { style: "white-space:pre-line;margin:2px 0 6px" }, note),
    h("div", { style: "display:grid;grid-template-columns:max-content 1fr;gap:3px 16px;margin-left:8px" }, ...cmds.flatMap(([k, d]) => [h("span", null, k), h("span", null, d)]))];
}

/** panel_snapping_base: the three titled sections, each a bold title over a rule (m_gridSnappingLabel / m_gridSnappingLine …). */
function snapSection(host: HTMLElement, title: string): HTMLElement {
  const box = h("div", { style: "margin-bottom:12px" });
  box.append(h("div", { style: "font-weight:600;margin:4px 0 2px" }, title), h("div", { style: "border-top:1px solid var(--line);margin:0 0 8px" }));
  host.append(box); return box;
}
/** PANEL_SNAPPING for one editor, reading and writing the staged preferences `p`. */
export function buildSnappingPage(pg: HTMLElement, ed: EditorId, p: Prefs): void {
  const sn = p.snapping[ed], pre = `kd-pref-${ed}-snap`;
  const row = (label: string, ctl: HTMLElement): Node[] => [h("label", { style: "color:var(--ink-2);white-space:nowrap" }, label), ctl];
  const gridBox = (host: HTMLElement): HTMLElement => { const g = h("div", { style: "display:grid;grid-template-columns:max-content minmax(0,260px);gap:6px 8px;align-items:center" }); host.append(g); return g; };
  // gridSnapModeMap: Always (ALWAYS), When grid shown (WITH_GRID), Never (NEVER)
  const gs = select([["always", "Always"], ["withGrid", "When grid shown"], ["never", "Never"]], sn.grid, (v) => { sn.grid = v as typeof sn.grid; }, { id: `${pre}-grid`, style: "width:100%" });
  gs.title = "Snap the cursor to the active grid";
  gridBox(snapSection(pg, "Grid Snapping")).append(...row("Snap to grid:", gs));
  if (ed === "pcb" || ed === "fp") {
    // MagneticSnapOptions( m_routing ): Never / When routing tracks / Always for the PCB Editor's pads and tracks,
    // Never / Always otherwise; MagneticSnapIndex falls back to Never for a value the list does not have
    const routing: [string, string][] = [["never", "Never"], ["trackTool", "When routing tracks"], ["always", "Always"]], plain: [string, string][] = [["never", "Never"], ["always", "Always"]];
    const os = gridBox(snapSection(pg, "Object Snapping"));
    if (ed === "pcb") {
      const m = p.pcbSnapping;
      const pads = select(routing, m.pads, (v) => { m.pads = v as typeof m.pads; }, { id: "kd-pref-snap-pads", style: "width:100%" }); pads.title = "Capture cursor when the mouse enters a pad area";
      const tracks = select(routing, m.tracks, (v) => { m.tracks = v as typeof m.tracks; }, { id: "kd-pref-snap-tracks", style: "width:100%" }); tracks.title = "Capture cursor when the mouse approaches a track";
      const gfx = select(plain, m.graphics ? "always" : "never", (v) => { m.graphics = v === "always"; }, { id: "kd-pref-snap-graphics", style: "width:100%" }); gfx.title = "Capture cursor when the mouse approaches graphical control points";
      os.append(...row("Snap to pads:", pads), ...row("Snap to tracks and vias:", tracks), ...row("Snap to graphics:", gfx));
    } else {
      const m = p.fpSnapping;
      const pads = select(plain, m.pads === "always" ? "always" : "never", (v) => { m.pads = v as typeof m.pads; }, { id: "kd-pref-fpsnap-pads", style: "width:100%" }); pads.title = "Capture cursor when the mouse enters a pad area";
      const gfx = select(plain, m.graphics ? "always" : "never", (v) => { m.graphics = v === "always"; }, { id: "kd-pref-fpsnap-graphics", style: "width:100%" }); gfx.title = "Capture cursor when the mouse approaches graphical control points";
      os.append(...row("Snap to pads:", pads), ...row("Snap to graphics:", gfx));
    }
    const m = ed === "pcb" ? p.pcbSnapping : p.fpSnapping;
    os.append(h("div", { style: "grid-column:1 / span 2;margin-top:4px" }, checkbox("Snap to objects on all layers", !!m.allLayers, (on) => { m.allLayers = on; },
      { id: `${pre}-alllayers`, title: "When unchecked, only objects on the active layer are snapped to" })));
  }
  const si = snapSection(pg, "Snap Inference");
  si.append(
    h("div", { style: "margin-bottom:6px" }, checkbox("Object geometry", sn.objectGeometry, (on) => { sn.objectGeometry = on; }, { id: `${pre}-objgeom`, title: "Snap to endpoints, midpoints, centres and edges of existing objects" })),
    h("div", { style: "margin-bottom:6px" }, checkbox("Construction extensions", sn.constructionExtensions, (on) => { sn.constructionExtensions = on; }, { id: `${pre}-construction`, title: "Snap to virtual extensions of lines and arcs" })),
    h("div", { style: "margin-bottom:6px" }, checkbox("Tangent and normal contacts", !!sn.tangentNormal, (on) => { sn.tangentNormal = on; }, { id: `${pre}-tangent`, title: "Snap where the dragged geometry meets an arc tangentially or normally" })),
    h("div", null, checkbox("Alignment and equal spacing", !!sn.alignmentDistribution, (on) => { sn.alignmentDistribution = on; }, { id: `${pre}-alignment`, title: "Snap to alignment with, and equal spacing between, nearby objects" })));
  // Junction: Figma-style smart guides while moving (tools/smart-guides.ts)
  const sg = (sn.smartGuides = Object.assign({ enabled: true, points: true, edges: true, centers: true, courtyard: true, spacing: true, distances: true, geometry: true, showCandidates: false, thresholdPx: 8 }, sn.smartGuides || {}));
  const sgs = snapSection(pg, "Smart Guides"), board = ed === "pcb" || ed === "fp";
  const opt = (label: string, key: "points" | "edges" | "centers" | "courtyard" | "spacing" | "distances" | "geometry" | "showCandidates", title: string) =>
    h("div", { style: "margin:0 0 6px 20px" }, checkbox(label, sg[key] !== false, (on) => { sg[key] = on; }, { id: `${pre}-sg-${key}`, title }));
  const px = h("input", { type: "number", min: "1", max: "30", step: "1", value: String(sg.thresholdPx), id: `${pre}-sg-px`, style: "width:70px" }) as HTMLInputElement;
  px.addEventListener("change", () => { const v = Math.round(+px.value); if (v >= 1 && v <= 30) sg.thresholdPx = v; else px.value = String(sg.thresholdPx); });
  sgs.append(
    h("div", { style: "margin-bottom:6px" }, checkbox("Show smart guides while moving", sg.enabled, (on) => { sg.enabled = on; }, { id: `${pre}-sg-enabled`, title: "Line moving items up with the items around them, as in Figma. Hold Shift to move without them." })),
    opt(board ? "Pad centres" : "Pins", "points", board ? "Line up pads with other footprints' pads" : "Line up pins with other symbols' pins"),
    opt("Edges", "edges", board ? "Line up footprint, graphic and board outline edges" : "Line up symbol body, sheet, label and graphic edges"),
    opt("Centres", "centers", "Line up the centres of items"),
    ...(board ? [opt("Courtyards", "courtyard", "Line up courtyard edges")] : []),
    opt("Geometry", "geometry", "Line up the corners and ends of lines, rectangles, polygons and arcs"),
    opt("Equal spacing", "spacing", "Snap to the gap already used between neighbours"),
    opt("Distances", "distances", "Show the distance to aligned neighbours"),
    opt("Show all snap candidates (debug)", "showCandidates", "While moving, mark every edge, centre, pin and corner the guides can snap to"),
    h("div", { style: "margin:2px 0 0 20px;display:flex;gap:8px;align-items:center" }, h("label", { for: `${pre}-sg-px`, style: "color:var(--ink-2)" }, "Snap distance:"), px, h("span", { style: "color:var(--ink-2)" }, "px")));
}

/** PANEL_PCBNEW_COLOR_SETTINGS::createPreviewItems: g_previewBoard on a 6000 x 5000 mil User page whose title block reads "Color Preview" and today's date. */
export function colorPreviewDoc(): KDoc {
  const d = KiCadCanvas.parseDoc(PREVIEW_BOARD, "pcb") as KDoc & { paper?: string; portrait?: boolean; titleBlock?: Record<string, string> };
  d.page = [6000 * MIL, 5000 * MIL]; d.paper = "User"; d.portrait = false;
  d.titleBlock = { title: "Color Preview", date: new Date().toLocaleDateString() };   // wxDateTime::Now().FormatDate()
  return d;
}
/**
 * zoomFitPreview: the scale that fits the board's bounding box (the page when it is empty), / 1.1, centred on the box.
 * [ppm, centre x, centre y] for a w x h px view.
 */
export function colorPreviewFit(doc: KDoc, w: number, hh: number): [number, number, number] {
  let b: number[] = doc.bbox; if (!b || !(b[2] > b[0]) || !(b[3] > b[1])) b = [0, 0, doc.page[0], doc.page[1]];
  return [Math.min(w / (b[2] - b[0]), hh / (b[3] - b[1])) / 1.1, (b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
}
/**
 * updatePreview: PCB_RENDER_SETTINGS::LoadColors( m_currentSettings ) and the board redrawn in it, with the grid of the
 * PCB Editor's settings, no grid axes, no net colours and nothing highlighted.
 */
export function drawColorPreview(c: HTMLCanvasElement, doc: KDoc, colors: Record<string, string>, p: Prefs): void {
  const dpr = window.devicePixelRatio || 1, w = c.clientWidth || 360, hh = c.clientHeight || 320;
  c.width = Math.round(w * dpr); c.height = Math.round(hh * dpr);
  const ctx = c.getContext("2d"); if (!ctx) return;
  const [ppm, cx, cy] = colorPreviewFit(doc, w, hh), g = p.grids.pcb, at = Math.max(0, Math.min(g.sizes.length - 1, g.last ?? 0)), gal = p.gal.pcb;
  const view: KView = { ppm, zoom: 1, panX: w / 2, panY: hh / 2, x0: cx, y0: cy, dpr };
  const opts = { hidden: new Set<string>(), grid: g.sizes[at], gridY: g.ys && g.ys[at] > 0 ? g.ys[at] : g.sizes[at], gridStyle: gal.style, gridMinSpacing: gal.minSpacing,
    gridLineWidth: gal.lineWidth, gridShowMajor: gal.showMajor, gridAxes: false, netColors: null, highlight: null, frame: true, pageLimits: p.pcbDisplay.showPageLimits } as KRenderOpts;
  KiCadCanvas.withBoardColors(colors, () => KiCadCanvas.render(doc, ctx, view, opts));
}
