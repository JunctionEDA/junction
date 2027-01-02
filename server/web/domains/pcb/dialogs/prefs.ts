// dialogs/prefs.ts — the web editor's preferences (Preferences… dialog): stored in localStorage under "kui.prefs",
// applied live.  Defaults are KiCad's (common/settings/app_settings.cpp, eeschema/eeschema_settings.cpp).
import { E, GRID_CHOICES, gridListKey, isSch, requestRender, setToggle, setToggles, store, toolCtx, updateGridStatus } from "./editor";
import { syncCrosshairRadio, syncSchModes } from "../editor/panes";
import { publishUserOrigin } from "../editor/userorigin";
import { setUseCustomCursors } from "../editor/cursors";
import { initScrollbars } from "../editor/scrollbars";
import { hotkeyCyclePopup, setHotkeyFeedback } from "../editor/hotkey-popup";
import { effectiveTheme, subscribeTheme } from "../../../shared/theme";
import { PCB_DEFAULT_GRIDS, PCB_DEFAULT_GRID_IDX, PCB_GRID_OVERRIDES, SCH_GRID_OVERRIDES, gridPitchFor, gridPitchForXY, schGridClassOfKind, schGridClassOfTool, type GridOverrides } from "./logic";
import { gridChoiceText, gridMessageText, type GridDef, type IuScale } from "../../../shared/units";
import type { Units } from "../../../shared/store";
import { IS_MAC } from "../../../shared/keys";
import type { ScrollMod } from "../editor/wheel-model";

/** The KiCad frame whose window settings keep a grid list: eeschema, pcbnew, the symbol editor and the footprint editor each have their own. */
export type EditorId = "sch" | "pcb" | "sym" | "fp";
/** The internal-unit scale an editor formats with: the schematic and symbol editors use eeschema's, the board editors pcbnew's. */
export const scaleOf = (ed: EditorId): IuScale => (ed === "sch" || ed === "sym" ? "sch" : "pcb");
/** a built-in theme ("default", "classic", "dark") or a user theme's id ("user:…") */
export type SchThemeId = string;
/**
 * WINDOW_SETTINGS::grid: the grid list in KiCad's order (sizes in mm, square grids; names[i] is GRID::name, "" when
 * unnamed), last = grid.last_size (the grid the editor opens on), fast1 / fast2 = Alt+1 / Alt+2, axes = axes_enabled.
 */
/** KIGFX::GRID_SNAPPING (grid.snap) and SNAP_INFERENCE_SETTINGS objectGeometry / constructionExtensions (both on by default). */
export interface SnapPrefs { grid: "always" | "withGrid" | "never"; objectGeometry: boolean; constructionExtensions: boolean; /** editing.snap_tangent_normal */ tangentNormal: boolean; /** editing.snap_alignment_distribution */ alignmentDistribution: boolean;
  /** Junction's Figma-style smart guides while moving (tools/smart-guides.ts) */ smartGuides?: SmartGuidePrefs }
export interface SmartGuidePrefs { enabled: boolean; points: boolean; edges: boolean; centers: boolean; courtyard: boolean; spacing: boolean; distances: boolean; geometry?: boolean; midpoints?: boolean; showCandidates?: boolean; thresholdPx: number }
export interface GridPrefs { sizes: number[]; /** GRID::y of each grid (mm), beside sizes (GRID::x) */ ys: number[]; names?: string[]; last?: number; fast1: number; fast2: number; overrides: GridOverrides; axes?: boolean }
import { clampGal, galDefaults, type GalPrefs } from "./gal-options";
import { isDarkBackground, storableBoardColors, type UserSchTheme } from "./color-themes";
import { infoBar, messageBox, h } from "../editor/pcbdialogs/ui";
export { GRID_MIN_SPACING_RANGE, GRID_THICKNESS_CHOICES, clampGal, type GalPrefs } from "./gal-options";
export interface Prefs {
  /**
   * COMMON_SETTINGS m_Input (common/settings/common_settings.cpp:245-318), Preferences > Common > Mouse and Touchpad:
   * center_on_zoom, auto_pan / auto_pan_acceleration, zoom_acceleration, zoom_speed / zoom_speed_auto, mouse_left /
   * middle / right, motion_pan_modifier, touchpad_mode, scroll_modifier_zoom / pan_h / pan_v, reverse_scroll_zoom /
   * pan_h and horizontal_pan
   */
  mouse: { autoZoomSpeed: boolean; zoomSpeed: number; middleDrag: "pan" | "zoom" | "none"; rightDrag: "pan" | "zoom" | "none"; centerOnZoom: boolean;
    autoPan: boolean; autoPanSpeed: number; zoomAccel: boolean; leftDrag: "select" | "dragSelected" | "dragAny"; motionPanMod: ScrollMod;
    touchpadMode: "native" | "scroll"; zoomMod: ScrollMod; panHMod: ScrollMod; panVMod: ScrollMod; reverseZoom: boolean; reversePanH: boolean; horizontalPan: boolean };
  schDisplay: { showHiddenPins: boolean; showHiddenFields: boolean; showPageLimits: boolean;
    /** PANEL_EESCHEMA_DISPLAY_OPTIONS (EESCHEMA_SETTINGS appearance / selection / cross_probing; PANEL_GAL_OPTIONS' grid and cursor are gal.sch) */
    defaultFont?: string; remappedPinNumbers?: boolean; selDrawChildren?: boolean; selFill?: boolean; selWidth?: number; highlightWidth?: number; collisionWidth?: number;
    highlightNetclass?: boolean; colorHighlightThickness?: number; colorHighlightOpacity?: number;
    crossProbeSelect?: boolean; crossProbeCenter?: boolean; crossProbeZoom?: boolean; crossProbeHighlight?: boolean; crossProbeFlash?: boolean };
  /** PANEL_SIMULATOR_PREFERENCES (SIM_PREFERENCES mouse_wheel_actions): what the wheel does over a plot, per modifier */
  sim: { vNone: SimWheel; vCtrl: SimWheel; vShift: SimWheel; vAlt: SimWheel; h: SimWheel };
  /** EESCHEMA_SETTINGS (panel_eeschema_editing_options): drawing.line_mode, input.drag_is_move (inverted),
   *  drawing.auto_start_wires, input.esc_clears_net_highlight, annotation.automatic, drawing.default_repeat_offset_x / _y
   *  (mm here, mils in KiCad's file) and drawing.repeat_label_increment */
  schEditing: { lineMode: "free" | "90" | "45"; mouseDragIsDrag: boolean; autoAnnotate: boolean; autoStartWires: boolean; escClearsNetHighlight: boolean;
    repeatX: number; repeatY: number; repeatIncrement: number;
    /** drawing.arc_edit_mode, drawing.auto_place_sheet_pins, input.allow_unconstrained_pin_swaps, drawing.default_sheet_border_color /
     *  _background_color (empty: the theme's), drawing.new_power_symbols, selection.select_pin_selects_symbol, autoplace_fields.*,
     *  appearance.footprint_preview and the rescue tool's never_show */
    arcEditMode?: "center" | "endpoints" | "radius"; autoPlaceSheetPins?: boolean; unconstrainedPinSwaps?: boolean; sheetBorder?: string; sheetBackground?: string; /** m_Drawing.default_line_thickness (mils): a new sheet's border width */ defaultLineThickness?: number;
    newPowerSymbols?: "default" | "global" | "local"; pinSelectsSymbol?: boolean; autoplaceFields?: boolean; autoplaceJustify?: boolean; autoplaceAlign?: boolean;
    footprintPreview?: boolean; neverShowRescue?: boolean };
  /** the schematic canvas colours (Preferences > Schematic Editor > Colors): a theme, and whether a dark UI swaps in the dark sheet */
  schColors: { theme: SchThemeId; followDark: boolean; /** the themes made with New Theme... (KiCad's colors/*.json) */ user: UserSchTheme[] };
  /** PCBNEW_SETTINGS / FOOTPRINT_EDITOR_SETTINGS "appearance.color_theme": the board editor's and the Footprint Editor's colour theme
   *  (a theme of schColors' list: its "board" namespace) */
  pcbColors: { theme: SchThemeId };
  fpColors: { theme: SchThemeId };
  /** the inactive layer mode is not here: it is the project's ("board.high_contrast_mode", Appearance panel) */
  pcbDisplay: { showPadNumbers: boolean; showNetNames: boolean; showPageLimits: boolean;
    /** pcb_display.net_names_mode: 0 Do not show, 1 Show on pads, 2 Show on tracks, 3 Show on pads & tracks (default) */
    netNamesMode: number;
    /** pcb_display.track_clearance_mode: 0 do not show, 1 while routing, 2 with via while routing (default), 3 while routing and editing, 4 always */
    trackClearance: number;
    /** pcb_display.pad_clearance: Show pad clearance (on by default) */
    padClearance?: boolean;
    /** pcb_display.pad_use_via_color_for_normal_th_padstacks (off), force_show_fields_when_fp_selected (on), live_3d_refresh (off) */
    viaColorForTHPads?: boolean; forceShowFieldsWhenFPSelected?: boolean; live3DRefresh?: boolean;
    /** APP_SETTINGS_BASE cross_probing: on_selection, center_on_items, zoom_to_fit, auto_highlight (all on), flash_selection (off) */
    crossProbing?: { onSelection: boolean; centerOnItems: boolean; zoomToFit: boolean; autoHighlight: boolean; flashSelection: boolean } };
  /** SYMBOL_EDITOR_SETTINGS show_hidden_lib_pins / show_hidden_lib_fields / show_pin_electrical_type / show_pin_alt_icons
   *  (Preferences > Symbol Editor > Display Options, the same switches as the frame's View toggles) */
  symDisplay: { showHiddenPins: boolean; showHiddenFields: boolean; showETypes: boolean; showAltIcons: boolean };
  /** SYMBOL_EDITOR_SETTINGS defaults.* (mm here, mils in KiCad's file), repeat.pin_step / label_delta and
   *  drag_pins_along_with_edges (Preferences > Symbol Editor > Editing Options) */
  symEditing: { lineWidth: number; textSize: number; pinLength: number; pinNumSize: number; pinNameSize: number; pinPitch: number; labelDelta: number; dragPinsWithEdges: boolean;
    /** auto_split_units.enabled / .pins: symbols coming into a library with more pins are split into units (symbol_split_units.h) */
    autoSplitUnits: boolean; autoSplitPins: number };
  /** SYMBOL_EDITOR_SETTINGS use_eeschema_color_settings and color_theme (Preferences > Symbol Editor > Colors) */
  symColors: { useSch: boolean; theme: SchThemeId };
  /** EESCHEMA_SETTINGS drawing.field_names: the global Field Name Templates (Preferences > Schematic Editor) */
  schFieldNames: { name: string; visible: boolean; url: boolean }[];
  /** COMMON_SETTINGS appearance.hicontrast_dimming_factor (0.8) */
  /** immediateActions: COMMON_SETTINGS input.immediate_actions (on unless "First hotkey selects tool" is ticked) */
  /**
   * COMMON_SETTINGS on Preferences > Common: appearance.hicontrast_dimming_factor, input.immediate_actions, and the
   * options that mean something in a browser: input.hotkey_feedback, appearance.grid_striping,
   * appearance.use_custom_cursors (on), appearance.show_scrollbars (off) and appearance.use_icons_in_menus
   */
  common: { downloadDatasheets: boolean; hcDimming: number; immediateActions: boolean; useCustomCursors: boolean; showScrollbars: boolean; hotkeyFeedback?: boolean; gridStriping?: boolean; menuIcons?: boolean;
    /** COMMON_SETTINGS m_Input.warp_mouse_on_move ("Warp mouse to anchor of moved object", GetMoveWarpsCursor) */ warpMouseOnMove?: boolean;
    /** m_Appearance.icon_theme (ICON_THEME: light / dark / automatic, which follows the window theme) */ iconTheme?: "light" | "dark" | "auto";
    /** m_Appearance.toolbar_icon_size: 16 (Small), 24 (Normal) or 32 (Large) */ toolbarIconSize?: 16 | 24 | 32 };
  /** Pgm().GetLocalEnvVariables(): the variables the user added in Configure Paths (kicad_common.json environment.vars) */
  envVars?: { name: string; path: string }[];
  /** PCB Editor > Origins & Axes (PCBNEW_SETTINGS m_Display.m_DisplayOrigin, m_DisplayInvertXAxis / YAxis) */
  pcbOrigin: { origin: "page" | "aux" | "grid"; invertX: boolean; invertY: boolean };
  /** Footprint Editor > Origins & Axes (FOOTPRINT_EDITOR_SETTINGS m_DisplayInvertXAxis / YAxis); the origin is pcbOrigin's */
  fpOrigin: { invertX: boolean; invertY: boolean };
  /** PCB Editor > Snapping, Object Snapping (PCBNEW_SETTINGS::m_MagneticItems): pads and tracks capture the cursor never, when routing tracks, or always; graphics never or always */
  pcbSnapping: { pads: "never" | "trackTool" | "always"; tracks: "never" | "trackTool" | "always"; graphics: boolean;
    /** MAGNETIC_SETTINGS::allLayers ("Snap to objects on all layers"): the board tools keep it (kc.magneticAllLayers.pcb, the toolbar toggles it too) */ allLayers?: boolean };
  /** Footprint Editor > Snapping, Object Snapping (FOOTPRINT_EDITOR_SETTINGS::m_MagneticItems): pads and graphics never or always (no tracks) */
  fpSnapping: { pads: "never" | "always"; graphics: boolean; /** kc.magneticAllLayers.fpedit */ allLayers?: boolean };
  /**
   * Each editor's Snapping page (panel_snapping): grid.snap of its window settings (KIGFX::GRID_SNAPPING ALWAYS,
   * WITH_GRID "When grid shown", NEVER) and SNAP_INFERENCE_SETTINGS' object geometry and construction extensions
   */
  snapping: Record<EditorId, SnapPrefs>;
  /**
   * PCB Editor > Editing Options (PCBNEW_SETTINGS): m_RotationAngle (degrees), m_TrackDragAction, m_CtrlClickHighlight,
   * m_Display.m_RatsnestThickness (pixels), m_ESCClearsNetHighlight, m_ShowCourtyardCollisions, m_AutoRefillZones.  The
   * angle snap mode, the arc editing mode and curved ratsnest lines are the board tools' own (toolbar and View menu too).
   */
  pcbEditing: { rotationAngle: number; trackDragAction: "move" | "drag" | "dragFree"; ctrlClickHighlight: boolean; ratsnestThickness: number;
    escClearsNetHighlight: boolean; showCourtyardCollisions: boolean; autoRefillZones: boolean; /** m_AllowFreePads: pads move with respect to the rest of their footprint */ allowFreePads: boolean;
    /** m_FlipDirection ("editing.flip_left_right"): Flip board items left/right instead of top/bottom (the default) */ flipLeftRight?: boolean;
    /** m_AreaAnchorPointSelection ("editing.area_anchor_point_selection", off): multi-selections show and edit their anchor points; one setting for both editors */ areaAnchorPointSelection?: boolean };
  /** Footprint Editor > Editing Options (FOOTPRINT_EDITOR_SETTINGS): m_RotationAngle (degrees), apart from the board's */
  fpEditing: { rotationAngle: number };
  grids: Record<EditorId, GridPrefs>;
  /** the Display Options pages' Grid Display and Cursor boxes, per frame (the View menu's cursor modes write them too) */
  gal: Record<EditorId, GalPrefs>;
}
const MIL = 0.0254;
function snapDefaults(): SnapPrefs { return { grid: "always", objectGeometry: true, constructionExtensions: true, tangentNormal: false, alignmentDistribution: false, smartGuides: { enabled: true, points: true, edges: true, centers: true, courtyard: true, spacing: true, distances: true, geometry: true, midpoints: true, showCandidates: false, thresholdPx: 8 } }; }
const IS_WIN = typeof navigator !== "undefined" && /Win/.test(navigator.platform || navigator.userAgent || "");
function schGrids(): GridPrefs { return { sizes: [100 * MIL, 50 * MIL, 25 * MIL, 10 * MIL], ys: [100 * MIL, 50 * MIL, 25 * MIL, 10 * MIL], names: ["", "", "", ""], last: 1, fast1: 1, fast2: 2, overrides: { ...SCH_GRID_OVERRIDES }, axes: false }; }
function pcbGrids(): GridPrefs { return { sizes: PCB_GRID_SIZES.slice(), ys: PCB_GRID_SIZES.slice(), names: Array(PCB_GRID_SIZES.length).fill(""), last: PCB_DEFAULT_GRID_IDX, fast1: PCB_DEFAULT_GRID_IDX, fast2: PCB_DEFAULT_GRID_IDX + 1, overrides: { ...PCB_GRID_OVERRIDES }, axes: false }; }
/** APP_SETTINGS_BASE::DefaultGridSizeList for pcbnew and the footprint editor: 1000 mil down to 1 mil, then 5 mm down to 0.01 mm. */
const PCB_GRID_SIZES = PCB_DEFAULT_GRIDS;
/** SIM_MOUSE_WHEEL_ACTION (eeschema/sim/sim_preferences.h) */
export type SimWheel = "none" | "panLR" | "panRL" | "panUD" | "zoom" | "zoomH" | "zoomV";
/** SIM_MOUSE_WHEEL_ACTION_SET::GetMouseDefaults / GetTrackpadDefaults */
export const SIM_MOUSE_DEFAULTS = { vNone: "zoom" as SimWheel, vCtrl: "panLR" as SimWheel, vShift: "panUD" as SimWheel, vAlt: "none" as SimWheel, h: "none" as SimWheel };
export const SIM_TRACKPAD_DEFAULTS = { vNone: "panUD" as SimWheel, vCtrl: "zoom" as SimWheel, vShift: "panLR" as SimWheel, vAlt: "none" as SimWheel, h: "panLR" as SimWheel };
export const DEFAULT_PREFS: Prefs = {
  mouse: { autoZoomSpeed: true, zoomSpeed: IS_MAC ? 5 : 1, middleDrag: "pan", rightDrag: "pan", centerOnZoom: false, autoPan: false, autoPanSpeed: 5, zoomAccel: false, leftDrag: "dragSelected", motionPanMod: "",
    // TOUCHPAD_MODE: native gestures by default on Windows only
    touchpadMode: IS_WIN ? "native" : "scroll", zoomMod: "", panHMod: "ctrl", panVMod: "shift", reverseZoom: false, reversePanH: false, horizontalPan: true },
  schDisplay: { showHiddenPins: false, showHiddenFields: false, showPageLimits: true, defaultFont: "", remappedPinNumbers: true, selDrawChildren: true, selFill: false, selWidth: 3, highlightWidth: 2, collisionWidth: 4,
    highlightNetclass: false, colorHighlightThickness: 15, colorHighlightOpacity: 60, crossProbeSelect: true, crossProbeCenter: true, crossProbeZoom: true, crossProbeHighlight: true, crossProbeFlash: false },
  sim: SIM_MOUSE_DEFAULTS,
  schEditing: { lineMode: "90", mouseDragIsDrag: true, autoAnnotate: true, autoStartWires: true, escClearsNetHighlight: true, repeatX: 0, repeatY: 100 * 0.0254, repeatIncrement: 1,
    arcEditMode: "center", autoPlaceSheetPins: true, unconstrainedPinSwaps: false, sheetBorder: "", sheetBackground: "", defaultLineThickness: 6, newPowerSymbols: "default", pinSelectsSymbol: false,
    autoplaceFields: true, autoplaceJustify: true, autoplaceAlign: true, footprintPreview: true, neverShowRescue: false },
  schColors: { theme: "default", followDark: false, user: [] },
  pcbColors: { theme: "default" },
  fpColors: { theme: "default" },
  pcbDisplay: { showPadNumbers: true, showNetNames: true, showPageLimits: true, netNamesMode: 3, trackClearance: 2, padClearance: true,
    viaColorForTHPads: false, forceShowFieldsWhenFPSelected: true, live3DRefresh: false,
    crossProbing: { onSelection: true, centerOnItems: true, zoomToFit: true, autoHighlight: true, flashSelection: false } },
  common: { downloadDatasheets: true, hcDimming: 0.8, immediateActions: true, useCustomCursors: true, showScrollbars: false, hotkeyFeedback: true, gridStriping: false, menuIcons: !IS_MAC, warpMouseOnMove: true, iconTheme: "auto", toolbarIconSize: 24 },
  envVars: [],
  symDisplay: { showHiddenPins: true, showHiddenFields: true, showETypes: true, showAltIcons: true },
  symEditing: { lineWidth: 0, textSize: 50 * 0.0254, pinLength: 100 * 0.0254, pinNumSize: 50 * 0.0254, pinNameSize: 50 * 0.0254, pinPitch: 100 * 0.0254, labelDelta: 1, dragPinsWithEdges: true, autoSplitUnits: true, autoSplitPins: 64 },
  symColors: { useSch: true, theme: "default" },
  schFieldNames: [],
  pcbOrigin: { origin: "page", invertX: false, invertY: false },
  fpOrigin: { invertX: false, invertY: false },
  pcbSnapping: { pads: "trackTool", tracks: "trackTool", graphics: true, allLayers: false },
  fpSnapping: { pads: "always", graphics: true, allLayers: false },
  snapping: { sch: snapDefaults(), pcb: snapDefaults(), sym: snapDefaults(), fp: snapDefaults() },
  pcbEditing: { rotationAngle: 90, trackDragAction: "drag", ctrlClickHighlight: false, ratsnestThickness: 0.5, escClearsNetHighlight: true, showCourtyardCollisions: true, autoRefillZones: false, allowFreePads: false, areaAnchorPointSelection: false },
  fpEditing: { rotationAngle: 90 },
  grids: {
    // APP_SETTINGS_BASE::DefaultGridSizeList and addParamsForWindow's defaultGridIdx (common/settings/app_settings.cpp):
    // eeschema / symbol_editor 100, 50, 25, 10 mil on 50 mil (index 1); pcbnew / footprint editor the 22 grids from
    // 1000 mil down to 0.01 mm on index 15 (0.5 mm), fast grids on that index and the next
    sch: schGrids(),
    pcb: pcbGrids(),
    sym: schGrids(),
    fp: pcbGrids(),
  },
  gal: { sch: galDefaults(), pcb: galDefaults(), sym: galDefaults(), fp: galDefaults() },
};
const KEY = "kui.prefs";
function merge<T>(def: T, got: unknown): T {
  if (Array.isArray(def)) return (Array.isArray(got) && got.length ? got : def) as T;
  if (def && typeof def === "object") { const out: Record<string, unknown> = {}; const g = (got && typeof got === "object" ? got : {}) as Record<string, unknown>; for (const [k, v] of Object.entries(def)) out[k] = merge(v, g[k]); return out as T; }
  return (typeof got === typeof def ? got : def) as T;
}
let cache: Prefs | null = null;
const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6;
/** The board grid list and overrides the web editor kept before it took KiCad's list (no grid.last_size then). */
const LEGACY_PCB_SIZES = [0.25, 0.5, 1, 0.1, 0.05, 1.27, 0.635];
const OV_KEYS = ["connected", "wires", "vias", "text", "graphics"] as const;
/**
 * Settings saved before the grids kept grid.last_size: the editor opened the schematic on its second grid and the
 * board on its first.  An untouched old board list becomes KiCad's 22 grids with the same grid, fast grids and
 * override sizes picked again by value; a list the user changed is kept and opens on its first grid as before.
 */
function migrate(raw: unknown): unknown {
  // the old Mouse page (no left-drag setting yet) saved center_on_zoom = true although the wheel ignored it; the
  // browser cannot warp the pointer, so a centring zoom is opt-in here and those settings take the new default
  const mouse = raw && typeof raw === "object" ? (raw as { mouse?: Record<string, unknown> }).mouse : undefined;
  if (mouse && typeof mouse === "object" && !("leftDrag" in mouse)) delete mouse.centerOnZoom;
  const grids = raw && typeof raw === "object" ? (raw as { grids?: Record<string, Record<string, unknown>> }).grids : undefined;
  if (!grids || typeof grids !== "object") return raw;
  // grid lists saved before grids had a Y size are square: Y is X
  for (const g of Object.values(grids)) if (g && typeof g === "object" && Array.isArray(g.sizes) && !Array.isArray(g.ys)) g.ys = (g.sizes as unknown[]).slice();
  const sch = grids.sch; if (sch && typeof sch === "object" && typeof sch.last !== "number") sch.last = 1;
  const pcb = grids.pcb; if (!pcb || typeof pcb !== "object" || typeof pcb.last === "number") return raw;
  const sizes = Array.isArray(pcb.sizes) ? (pcb.sizes as unknown[]).map(Number) : [];
  if (sizes.length === LEGACY_PCB_SIZES.length && sizes.every((mm, i) => near(mm, LEGACY_PCB_SIZES[i]))) {
    const at = (i: unknown, fallback: number): number => { const mm = sizes[Number(i)]; const k = mm === undefined ? -1 : PCB_GRID_SIZES.findIndex((x) => near(x, mm)); return k >= 0 ? k : fallback; };
    pcb.sizes = PCB_GRID_SIZES.slice(); pcb.ys = PCB_GRID_SIZES.slice(); pcb.names = Array(PCB_GRID_SIZES.length).fill("");
    pcb.last = at(0, 15); pcb.fast1 = at(pcb.fast1, 15); pcb.fast2 = at(pcb.fast2, 16);
    const o = pcb.overrides as Record<string, unknown> | undefined;
    // the old overrides were all 0.25 mm: they take KiCad's sizes, keeping which ones are on
    if (o && typeof o === "object" && OV_KEYS.every((k) => near(Number(o[k + "Mm"]), 0.25))) for (const k of OV_KEYS) o[k + "Mm"] = (PCB_GRID_OVERRIDES as unknown as Record<string, number>)[k + "Mm"];
  } else pcb.last = 0;
  return raw;
}
/** names[] runs beside sizes[] (settings saved before grids had names have none) */
function normalize(p: Prefs): Prefs {
  for (const g of Object.values(p.grids)) {
    const n = g.names || [], y = Array.isArray(g.ys) ? g.ys : [];
    g.names = g.sizes.map((_, i) => (typeof n[i] === "string" ? n[i] : ""));
    g.ys = g.sizes.map((x, i) => (typeof y[i] === "number" && y[i] > 0 ? y[i] : x));
  }
  for (const k of Object.keys(p.gal) as EditorId[]) p.gal[k] = clampGal(p.gal[k]);
  return p;
}
/** The pin count above which a symbol coming into a library is split into units, 0 when the automatic split is off. */
export function autoSplitPins(): number { const e = prefs().symEditing; return e.autoSplitUnits ? Math.max(1, e.autoSplitPins) : 0; }
export function prefs(): Prefs {
  if (cache) return cache;
  let raw: unknown = null; try { raw = JSON.parse(localStorage.getItem(KEY) || "null"); } catch (e) { raw = null; }
  cache = normalize(merge(DEFAULT_PREFS, migrate(raw))); return cache;
}
export function savePrefs(p: Prefs): void {
  cache = normalize(merge(DEFAULT_PREFS, p)); try { localStorage.setItem(KEY, JSON.stringify(cache)); } catch (e) { /* no storage */ }
  applyPrefs(true);
  // the Grids page's list selection is the current grid (PANEL_GRID_SETTINGS::TransferDataFromWindow sets grid.last_size)
  if (E.kdoc) { const mm = defaultGrid(), i = defaultGridIndex(); if (Math.abs(mm - E.gridPitch) > 1e-9 || E.gridIdx !== i) { E.gridPitch = mm; E.gridIdx = i; updateGridStatus(); requestRender(); } }
  // the Symbol Editor frame re-reads its own grids
  try { window.dispatchEvent(new Event("kc:prefs")); } catch (e) { /* no window */ }
}
/**
 * PANEL_COLOR_SETTINGS::updateColor → saveCurrentTheme: an edited user theme is written at once (KiCad saves its
 * colors/*.json on every change), whatever becomes of the rest of the dialog.
 */
export function saveUserSchTheme(u: UserSchTheme): void {
  const cur = clonePrefs(), copy = JSON.parse(JSON.stringify(u)) as UserSchTheme;
  const at = cur.schColors.user.findIndex((x) => x.id === u.id);
  if (at >= 0) cur.schColors.user[at] = copy; else cur.schColors.user.push(copy);
  cache = normalize(merge(DEFAULT_PREFS, cur)); try { localStorage.setItem(KEY, JSON.stringify(cache)); } catch (e) { /* no storage */ }
  applyPrefs(true);
}
export function clonePrefs(): Prefs { return JSON.parse(JSON.stringify(prefs())) as Prefs; }

/** The grids of one editor as KiCad's GRID list: size and name, in the list's order. */
export function gridDefs(g: GridPrefs): GridDef[] {
  return g.sizes.map((mm, i) => { const my = g.ys && g.ys[i]; const d: GridDef = { mm, name: (g.names && g.names[i]) || "" }; if (my && Math.abs(my - mm) > 1e-9) d.my = my; return d; });
}
/** GRID_MENU::BuildChoiceList's text for one grid, in the editor's current units ("1.2700 mm (50.00 mils)"). */
export function gridLabel(g: GridDef | number, ed: EditorId = editorId()): string {
  const units = (E.units === "in" || E.units === "mil" ? E.units : "mm") as Units;
  return gridChoiceText(typeof g === "number" ? { mm: g } : g, units, (E.lastImperial === "in" ? "in" : "mil") as Units, scaleOf(ed));
}
/** COMMON_TOOLS::GridProperties: the Preferences page of each frame's grids. */
export const GRID_PAGE: Record<EditorId, string> = { sch: "Schematic Editor/Grids", pcb: "PCB Editor/Grids", sym: "Symbol Editor/Grids", fp: "Footprint Editor/Grids" };
/** The document's editor: the schematic, the board, or the Footprint Editor for a footprint (the Symbol Editor frame passes "sym" itself). */
export function editorId(): EditorId { return isSch() ? "sch" : E.DOC_TYPE === "footprint" ? "fp" : "pcb"; }
/** The grid the editor opens on (grid.last_size). */
export function defaultGrid(ed: EditorId = editorId()): number { const g = prefs().grids[ed]; return g.sizes[defaultGridIndex(ed)]; }
/** grid.last_size's place in the list. */
export function defaultGridIndex(ed: EditorId = editorId()): number { const g = prefs().grids[ed]; return Math.max(0, Math.min(g.sizes.length - 1, g.last ?? 0)); }
/** Remember the grid picked (KiCad saves grid.last_size with the window settings); nothing else is re-applied.  `idx`: its place in the list, when known. */
export function rememberGrid(mm: number, ed: EditorId = editorId(), idx?: number): void {
  const p = prefs(), g = p.grids[ed];
  const i = idx !== undefined && idx >= 0 && Math.abs((g.sizes[idx] ?? NaN) - mm) < 1e-9 ? idx : g.sizes.findIndex((x) => Math.abs(x - mm) < 1e-9); if (i < 0 || g.last === i) return;
  g.last = i; try { localStorage.setItem(KEY, JSON.stringify(p)); } catch (e) { /* no storage */ }
}

// ---- colour themes: the palettes and the switch live in web/domains/pcb/canvas/colors.ts (KiCadCanvas.setSchTheme); the painters
// rebuild geometry built under another theme.  Exports and plots keep KiCad Default unless they are told otherwise.
export const COLOR_THEMES: [SchThemeId, string][] = [["default", "KiCad Default"], ["classic", "KiCad Classic"], ["dark", "Dark"]];
/** The schematic theme the canvas should show: the chosen one, or the dark sheet while the UI is dark and the user asked to follow it. */
export function schThemeFor(p: Prefs, ui: "light" | "dark" = effectiveTheme()): SchThemeId {
  const t = schThemeList(p).some(([id]) => id === p.schColors.theme) ? p.schColors.theme : "default";
  return p.schColors.followDark && ui === "dark" ? "dark" : t;
}
/** Every theme the Theme list offers: the built-in ones (read-only), then the user's. */
export function schThemeList(p: Prefs): [SchThemeId, string][] { return [...COLOR_THEMES, ...(p.schColors.user || []).map((u) => [u.id, u.name] as [string, string])]; }
let followingUi = false;
/** the user themes' colours as last put into the canvas' table, to see an edit of the theme on show */
const registered = new Map<string, string>();
/** SETTINGS_MANAGER's colour settings: the user's themes go into the canvas' theme table (print and plot list them too). */
export function registerUserThemes(p: Prefs = prefs()): string[] {
  if (typeof KiCadCanvas === "undefined" || !KiCadCanvas.SCH_THEMES) return [];
  const changed: string[] = [], T = KiCadCanvas.SCH_THEMES;
  for (const u of p.schColors.user || []) {
    const stamp = JSON.stringify([u.name, u.colors, !!u.overrideItemColors]);
    if (registered.get(u.id) === stamp && T[u.id]) continue;
    T[u.id] = { name: u.name, dark: isDarkBackground(u.colors.bg || "#FFFFFF"), colors: { ...u.colors } }; registered.set(u.id, stamp); changed.push(u.id);
  }
  return changed;
}
// ---- board colour themes: the same theme list, each theme's "board" namespace (UserSchTheme.board; the built-ins' in
// web/domains/pcb/canvas/colors.ts).  The canvas paints the live one (KiCadCanvas.setBoardColors).
/** The board namespace of KiCad Default (no canvas: an empty map, which the canvas fills with KiCad Default's). */
function boardDefaults(): Record<string, string> { return typeof KiCadCanvas !== "undefined" && KiCadCanvas.boardThemeColors ? KiCadCanvas.boardThemeColors("default") : {}; }
/**
 * PCB_CONTROL::LayerAlphaInc / Dec: COLOR_SETTINGS::SetColor on the theme in memory, never saved (KiCad writes a theme only
 * from SaveColorSettings), so it lasts the session, built-in themes included.  Per theme id: the layers so changed.
 */
const sessionBoardColors = new Map<string, Record<string, string>>();
/** The board editor's theme (PCBNEW_SETTINGS) or the Footprint Editor's: a theme that no longer exists is KiCad Default (::GetColorSettings). */
export function boardThemeId(p: Prefs, fp: boolean): SchThemeId {
  const want = (fp ? p.fpColors : p.pcbColors).theme;
  return schThemeList(p).some(([id]) => id === want) ? want : "default";
}
/** Whether a theme is a built-in one (COLOR_SETTINGS::IsReadOnly). */
export function isReadOnlyTheme(p: Prefs, id: SchThemeId): boolean { return !(p.schColors.user || []).some((u) => u.id === id); }
/** A theme's whole board namespace as saved: KiCad Default's colour for every key it leaves out. */
export function savedBoardColors(p: Prefs, id: SchThemeId): Record<string, string> {
  const u = (p.schColors.user || []).find((x) => x.id === id);
  if (u) { const out = { ...boardDefaults(), ...(u.board || {}) }; out.select_overlay = "rgba(0,0,0,0)"; return out; }   // no "board.select_overlay" is ever stored
  return typeof KiCadCanvas !== "undefined" && KiCadCanvas.boardThemeColors ? KiCadCanvas.boardThemeColors(id) : {};
}
/** A theme's board namespace as the session has it (the saved colours and any opacity changed with { / }). */
export function boardColorsOf(p: Prefs, id: SchThemeId): Record<string, string> { return { ...savedBoardColors(p, id), ...(sessionBoardColors.get(id) || {}) }; }
/** LayerAlphaInc / Dec: a colour of the theme changed for the session only. */
export function setSessionBoardColor(id: SchThemeId, key: string, color: string): void {
  const m = sessionBoardColors.get(id) || {}; m[key] = color; sessionBoardColors.set(id, m);
  applyBoardTheme(prefs());
}
/**
 * PANEL_PCBNEW_COLOR_SETTINGS / PANEL_FP_EDITOR_COLOR_SETTINGS' constructor: current->Store(); SaveColorSettings( current,
 * "board" ): the changes the session made to the theme in use ({ / } opacity) are written out when the page is made.
 * `u` is the theme (it is changed); a built-in theme keeps them in the session.
 */
export function storeSessionBoardColors(u: UserSchTheme): void {
  const s = sessionBoardColors.get(u.id); if (!s) return;
  u.board = storableBoardColors({ ...(u.board || {}), ...s }); sessionBoardColors.delete(u.id); saveUserSchTheme(u);
}
/**
 * APPEARANCE_CONTROLS::OnColorSwatchChanged / PANEL_COLOR_SETTINGS::saveCurrentTheme: a user theme's board colours set and
 * the theme written at once (SaveColorSettings( cs, "board" ) writes the theme as the session has it).
 */
export function saveUserBoardColors(id: SchThemeId, colors: Record<string, string>): void {
  const cur = clonePrefs(), u = cur.schColors.user.find((x) => x.id === id); if (!u) return;
  const session = sessionBoardColors.get(id) || {}; sessionBoardColors.delete(id);
  const board = { ...(u.board || {}), ...session, ...colors }; delete board.select_overlay;
  u.board = board;
  cache = normalize(merge(DEFAULT_PREFS, cur)); try { localStorage.setItem(KEY, JSON.stringify(cache)); } catch (e) { /* no storage */ }
  applyPrefs(true);
}
/**
 * SETTINGS_MANAGER::GetMigratedColorSettings: the colours the Appearance panel kept per user before there were themes go
 * into the "User" theme (made when missing), which both board editors then use.  `board`: those colours by theme key.
 */
export function migrateBoardColors(board: Record<string, string>): void {
  const cur = clonePrefs();
  let u = cur.schColors.user.find((x) => x.id === "user:user") || cur.schColors.user.find((x) => x.name.toLowerCase() === "user");
  if (!u) { u = { id: "user:user", name: "User", colors: {} }; cur.schColors.user.push(u); }
  const b = { ...(u.board || {}), ...board }; delete b.select_overlay; u.board = b;
  cur.pcbColors.theme = u.id; cur.fpColors.theme = u.id;
  cache = normalize(merge(DEFAULT_PREFS, cur)); try { localStorage.setItem(KEY, JSON.stringify(cache)); } catch (e) { /* no storage */ }
  applyBoardTheme(cache);
}
/** EDA_DRAW_FRAME::GetColorSettings of the frame on show: the Footprint Editor's theme for a footprint, the board editor's otherwise. */
export function activeBoardColors(p: Prefs = prefs()): Record<string, string> { return boardColorsOf(p, boardThemeId(p, editorId() === "fp")); }
/** PCB_RENDER_SETTINGS::LoadColors( GetColorSettings() ): the live board palette follows the frame's theme. */
export function applyBoardTheme(p: Prefs = prefs()): void {
  if (typeof KiCadCanvas === "undefined" || !KiCadCanvas.setBoardColors) return;
  if (KiCadCanvas.setBoardColors(activeBoardColors(p))) requestRender();
}
function applyColorTheme(p: Prefs): void {
  if (typeof KiCadCanvas === "undefined" || !KiCadCanvas.setSchTheme) return;
  const changed = registerUserThemes(p), want = schThemeFor(p);
  // a theme on show whose colours were edited: the palette is filled again and the sheet's geometry rebuilt
  if (changed.includes(want) && KiCadCanvas.schTheme && KiCadCanvas.schTheme() === want) {
    KiCadCanvas.setSchTheme("default"); KiCadCanvas.setSchTheme(want);
    if (E.kdoc && E.kdoc.type === "sch") (E.kdoc as unknown as { schTheme?: string }).schTheme = "";
    requestRender();
  }
  if (KiCadCanvas.setSchTheme(want)) requestRender();
  // the theme's "Override individual item colors" (COLOR_SETTINGS::GetOverrideSchItemColors): the sheet is rebuilt on a change
  const ut = (p.schColors.user || []).find((u) => u.id === want);
  if (KiCadCanvas.setSchFormatting({ overrideItemColors: !!(ut && ut.overrideItemColors) }, E.kdoc && E.kdoc.type === "sch" ? E.kdoc : null)) requestRender();
  // with "follow the app's dark mode" on, a UI theme change (menu, other tab, the system) swaps the sheet too
  if (!followingUi) { followingUi = true; subscribeTheme(() => applyColorTheme(prefs())); }
}

/** COLOR_SETTINGS::GetOverrideSchItemColors: the schematic colour theme on show has "Override individual item colors" on. */
export function overrideSchItemColors(p: Prefs = prefs()): boolean {
  const want = schThemeFor(p), ut = (p.schColors.user || []).find((u) => u.id === want);
  return !!(ut && ut.overrideItemColors);
}
/**
 * The schematic item dialogs' m_infoBar->ShowMessage( "Note: individual item colors overridden in Preferences." ) when
 * the theme overrides item colours (text box, shape, sheet, table and table cell properties).
 */
export function itemColorsOverriddenNotice(body: HTMLElement): void {
  if (!overrideSchItemColors()) return;
  const bar = infoBar(); body.prepend(bar.el); bar.show("Note: individual item colors overridden in Preferences.");
}
/**
 * DIALOG_SHEET_PROPERTIES::TransferDataFromWindow: a border or background colour changed while the theme overrides item
 * colours warns (KIDIALOG KD_WARNING with its detail text and "Do not show again").
 */
const SHEET_COLOR_NOTE_KEY = "kc.dontshow.sheet-colors-overridden";
export function sheetColorsOverriddenWarning(): void {
  if (!overrideSchItemColors()) return;
  try { if (localStorage.getItem(SHEET_COLOR_NOTE_KEY)) return; } catch (e) { /* no storage: always shown */ }
  let cb: HTMLInputElement | null = null;
  const ov = messageBox("Warning", "Note: item colors are overridden in the current color theme.", [{ label: "OK", fn: () => { if (cb && cb.checked) { try { localStorage.setItem(SHEET_COLOR_NOTE_KEY, "1"); } catch (e) { /* no storage */ } } } }]);
  const body = ov && ov.querySelector(".kd-body"); if (!body) return;
  body.append(h("p", { style: "margin:4px 0 6px;white-space:pre-wrap", "data-k": "detail" }, "To see individual item colors uncheck 'Override individual item colors'\nin Preferences > Schematic Editor > Colors."));
  cb = h("input", { type: "checkbox", "data-k": "dont-show" }) as HTMLInputElement;
  body.append(h("label", { style: "display:flex;gap:6px;align-items:center;margin-top:8px" }, cb, "Do not show again"));
}

/** The pitch the cursor snaps to right now: the grid override of the active tool (or of the item being dragged), else the current grid. */
export function activeGridPitch(): number {
  const cur = E.gridPitch as number; if (!isSch()) return cur;
  const o = prefs().grids.sch.overrides; if (!o.enabled) return cur;
  return gridPitchFor(activeGridClass(), o, cur);
}
function activeGridClass(): ReturnType<typeof schGridClassOfTool> {
  let cls = schGridClassOfTool(String(E.tool));
  if (!cls && E.tool === "select") {
    const id = E.fdrag ? null : E.drag && E.drag.fp ? E.drag.fp.id : null;
    if (E.fdrag) cls = "text"; else { const it = id && E.kdoc ? E.kdoc.items.get(id) : null; if (it) cls = schGridClassOfKind(it.kind); }
  }
  return cls;
}
/** activeGridPitch as the (X, Y) of the grid the override names, or null when no override applies (the current grid's X and Y). */
export function activeGridPitchXY(): [number, number] | null {
  if (!isSch()) return null;
  const o = prefs().grids.sch.overrides; if (!o.enabled) return null;
  const cls = activeGridClass(); if (!cls || !o[cls] || !(o[(cls + "Mm") as "connectedMm"] > 0)) return null;
  return gridPitchForXY(cls, o, [E.gridPitch as number, E.gridPitch as number]);
}

/**
 * Push the preferences into the running editor.  `full` also sets the display toggles and the schematic's editing
 * modes (after OK in the dialog, and once when the page's first document opens) — otherwise a toolbar toggle made
 * since would be undone every time a sheet is entered.
 */
type PcbToolPrefState = { moveWarpsCursor?: boolean; snapInference?: { objectGeometry: boolean; constructionExtensions: boolean; tangentNormal: boolean; alignmentDistribution: boolean }; magnetic?: { pads: string; tracks: string; graphics: boolean } | null; allowFreePads?: boolean; trackClearance?: number; padClearance?: boolean; rotationAngle?: number; fpRotationAngle?: number; trackDragAction?: string; showCourtyardCollisions?: boolean; flipDirection?: "tb" | "lr"; areaAnchorPointSelection?: boolean };
/** The board tools' copies of the preferences (they load lazily: dialogs/index.ts calls this again on "kc-pcb-tools"). */
export function applyPcbToolPrefs(p: Prefs = prefs()): void {
  const pcbS = CollabTools.pcb && (CollabTools.pcb.state as PcbToolPrefState); if (!pcbS) return;
  pcbS.trackClearance = p.pcbDisplay.trackClearance; pcbS.padClearance = p.pcbDisplay.padClearance !== false;
  pcbS.rotationAngle = p.pcbEditing.rotationAngle; pcbS.fpRotationAngle = p.fpEditing.rotationAngle; pcbS.trackDragAction = p.pcbEditing.trackDragAction;
  pcbS.flipDirection = p.pcbEditing.flipLeftRight ? "lr" : "tb";   // one setting for both editors (panel_edit_options.cpp)
  pcbS.showCourtyardCollisions = p.pcbEditing.showCourtyardCollisions;   // not LAYER_CONFLICTS_SHADOW's visibility: that is the Appearance eye's
  // MAGNETIC_SETTINGS (PCB_GRID_HELPER::computeAnchors reads them) and m_AllowFreePads (FilterCollectorForFreePads)
  // (the Footprint Editor has its own: FOOTPRINT_EDITOR_SETTINGS::m_MagneticItems, no tracks)
  pcbS.magnetic = editorId() === "fp" ? { pads: p.fpSnapping.pads, tracks: "never", graphics: p.fpSnapping.graphics !== false }
    : { pads: p.pcbSnapping.pads, tracks: p.pcbSnapping.tracks, graphics: p.pcbSnapping.graphics !== false };
  // SNAP_INFERENCE_SETTINGS of the editor (PCB_GRID_HELPER::snapInferenceSettings)
  const sn = p.snapping[editorId()];
  pcbS.snapInference = { objectGeometry: sn.objectGeometry !== false, constructionExtensions: sn.constructionExtensions !== false, tangentNormal: sn.tangentNormal === true, alignmentDistribution: sn.alignmentDistribution === true };
  (pcbS as { smartGuides?: unknown }).smartGuides = Object.assign({}, sn.smartGuides || {});   // tools/smart-guides.ts
  pcbS.allowFreePads = !!p.pcbEditing.allowFreePads;
  pcbS.areaAnchorPointSelection = !!p.pcbEditing.areaAnchorPointSelection;   // BlockDragAnchorEditingEnabled (both editors read the board editor's)
  pcbS.moveWarpsCursor = p.common.warpMouseOnMove !== false;   // TOOLS_HOLDER::GetMoveWarpsCursor
}
/** MAGNETIC_SETTINGS::allLayers of the board editor or the Footprint Editor, as the board tools keep it (snap-pairs.ts). */
const ALL_LAYERS_KEY = (fp: boolean): string => "kc.magneticAllLayers." + (fp ? "fpedit" : "pcb");
export function snapAllLayersPref(fp: boolean): boolean { try { return localStorage.getItem(ALL_LAYERS_KEY(fp)) === "1"; } catch (e) { return false; } }
export function setSnapAllLayersPref(fp: boolean, on: boolean): void {
  try { localStorage.setItem(ALL_LAYERS_KEY(fp), on ? "1" : "0"); } catch (e) { /* no storage */ }
  const pcbS = CollabTools.pcb && (CollabTools.pcb.state as { snapAllLayers?: boolean; snapAllLayersFp?: boolean }); if (!pcbS) return;
  if (fp) pcbS.snapAllLayersFp = on; else pcbS.snapAllLayers = on;
}
/** PANEL_COMMON_SETTINGS' options that act on the whole page: the hotkey popup, table striping, cursors, menu icons. */
export function applyCommonAppearance(p: Prefs = prefs()): void {
  setHotkeyFeedback(p.common.hotkeyFeedback !== false);
  setUseCustomCursors(p.common.useCustomCursors !== false);
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.classList.toggle("k-grid-striping", !!p.common.gridStriping);
  root.classList.toggle("k-no-menu-icons", p.common.menuIcons === false);
  // ICON_THEME: the light or dark set of every icon whatever the window theme (Automatic follows it)
  root.classList.toggle("k-icons-light", p.common.iconTheme === "light"); root.classList.toggle("k-icons-dark", p.common.iconTheme === "dark");
  // toolbar_icon_size: the toolbars' buttons hold 16, 24 or 32 px icons
  root.classList.toggle("k-tb-16", p.common.toolbarIconSize === 16); root.classList.toggle("k-tb-32", p.common.toolbarIconSize === 32);
}
export function applyPrefs(full = true): void {
  const p = prefs();
  // WX_VIEW_CONTROLS::LoadSettings: the wheel routing and the zoom controller (editor/wheel-model.ts) read these
  const m = p.mouse;
  E.wheel = { zoomMod: m.zoomMod, panHMod: m.panHMod, panVMod: m.panVMod, reverseZoom: m.reverseZoom, reversePanH: m.reversePanH, horizontalPan: m.horizontalPan,
    zoomAcceleration: m.zoomAccel, zoomSpeed: Math.max(1, Math.min(10, m.zoomSpeed)), zoomSpeedAuto: m.autoZoomSpeed, centerOnZoom: m.centerOnZoom, touchpadMode: m.touchpadMode };
  // WX_VIEW_CONTROLS::LoadSettings builds the zoom controller now; its constructor stamps the previous-event time
  E.zoomController = null; E.zoomControllerSince = typeof performance !== "undefined" ? performance.now() : 0;
  E.middleDragPan = m.middleDrag !== "none"; E.rightDragPan = m.rightDrag !== "none";
  E.middleDrag = m.middleDrag; E.rightDrag = m.rightDrag; E.leftDrag = m.leftDrag; E.motionPanMod = m.motionPanMod;
  E.autoPan = m.autoPan; E.autoPanSpeed = m.autoPanSpeed;
  E.pinSelectsSymbol = !!p.schEditing.pinSelectsSymbol;   // selection.select_pin_selects_symbol (the click collector reads it)
  E.gridFor = activeGridPitch; E.gridForXY = activeGridPitchXY;
  E.gridSnap = p.snapping[editorId()].grid;
  applyCommonAppearance(p);
  // EE_GRID_HELPER::GetGridSize( grid class ) for the schematic tools (Pin Helpers' wire stub uses GRID_WIRES)
  (E as unknown as { gridForClass?: (cls: string) => number }).gridForClass = (cls: string) => gridPitchFor(cls as Parameters<typeof gridPitchFor>[0], prefs().grids.sch.overrides, E.gridPitch as number);
  (E as unknown as { gridForClassXY?: (cls: string) => [number, number] }).gridForClassXY = (cls: string) => gridPitchForXY(cls as Parameters<typeof gridPitchForXY>[0], prefs().grids.sch.overrides, [E.gridPitch as number, ((E as unknown as { gridPitchY?: number }).gridPitchY || 0) > 0 ? (E as unknown as { gridPitchY: number }).gridPitchY : E.gridPitch as number]);
  applyColorTheme(p);
  applyBoardTheme(p);
  E.pcbOrigin = p.pcbOrigin; E.fpOrigin = p.fpOrigin; publishUserOrigin();
  // CURSOR_STORE::GetCursor reads use_custom_cursors each time; EDA_DRAW_PANEL_GAL reads show_scrollbars once, as it is made
  initScrollbars(!!p.common.showScrollbars);   // (applyCommonAppearance set the cursors)
  const ed = editorId(), g = p.grids[ed];
  if (E.kdoc) {
    const choices = gridDefs(g);
    GRID_CHOICES[gridListKey()] = choices;
    store.slice("viewport", { gridChoices: choices.map((c) => ({ ...c })) });
    E.renderOpts.gridAxes = !!g.axes;
    // PANEL_GAL_OPTIONS: GAL_DISPLAY_OPTIONS' grid look and the cursor
    const ga = p.gal[ed];
    Object.assign(E.renderOpts, { gridStyle: ga.style, gridMinSpacing: ga.minSpacing, gridLineWidth: ga.lineWidth, gridShowMajor: ga.showMajor });
    if (full) { E.crosshairMode = ga.crosshair; E.alwaysShowCursor = ga.alwaysShow; syncCrosshairRadio(); }
    if (!full) { /* grids and colours only */ }
    else if (isSch()) {
      E.renderOpts.showHiddenPins = p.schDisplay.showHiddenPins; E.renderOpts.showHiddenFields = p.schDisplay.showHiddenFields; E.renderOpts.pageLimits = p.schDisplay.showPageLimits;
      // EESCHEMA_SETTINGS m_Selection: selection / highlight thickness, fill_shapes, draw_selected_children, and the net
      // class colour highlight (thickness in mils, opacity in percent)
      const sd = p.schDisplay, SD = DEFAULT_PREFS.schDisplay;
      Object.assign(E.renderOpts, { selThickness: sd.selWidth ?? SD.selWidth, hlThickness: sd.highlightWidth ?? SD.highlightWidth, selFill: !!(sd.selFill ?? SD.selFill), selChildren: (sd.selDrawChildren ?? SD.selDrawChildren) !== false,
        netclassHighlight: (sd.highlightNetclass ?? SD.highlightNetclass) ? { thickness: sd.colorHighlightThickness ?? 15, alpha: (sd.colorHighlightOpacity ?? 60) / 100 } : null });
      setToggles({ toggleHiddenPins: p.schDisplay.showHiddenPins, toggleHiddenFields: p.schDisplay.showHiddenFields });
      // appearance.show_remapped_pin_numbers: the symbols are laid out again when it changes
      const remap = (p.schDisplay.remappedPinNumbers ?? DEFAULT_PREFS.schDisplay.remappedPinNumbers) !== false;
      if (KiCadCanvas.schDisplay && (KiCadCanvas.schDisplay as { remappedPinNumbers?: boolean }).remappedPinNumbers !== remap) { KiCadCanvas.setSchDisplay({ remappedPinNumbers: remap }, E.kdoc && E.kdoc.type === "sch" ? E.kdoc : null); requestRender(); }
      const sch = CollabTools.sch;
      if (sch) { try { const ctx = toolCtx(); sch.setLineMode(ctx, p.schEditing.lineMode); (sch.setMouseDragMode || sch.setDragMode)(ctx, p.schEditing.mouseDragIsDrag ? "drag" : "move"); const st = sch.state as { annotateAuto: boolean; autoStartWires: boolean; escClearsNetHighlight?: boolean; repeatOffset: [number, number]; repeatIncrement: number };
          st.annotateAuto = p.schEditing.autoAnnotate; (st as { autoplace?: unknown }).autoplace = { enable: p.schEditing.autoplaceFields !== false, justify: p.schEditing.autoplaceJustify !== false, align: p.schEditing.autoplaceAlign !== false }; st.autoStartWires = p.schEditing.autoStartWires; st.escClearsNetHighlight = p.schEditing.escClearsNetHighlight;
          st.repeatOffset = [p.schEditing.repeatX, p.schEditing.repeatY]; st.repeatIncrement = p.schEditing.repeatIncrement;
          // input.immediate_actions and m_Drawing's new_power_symbols / default sheet colours / arc edit mode, read by the drawing tools
          // SNAP_INFERENCE_SETTINGS (EE_GRID_HELPER::snapInferenceSettings)
          (st as { snapInference?: unknown }).snapInference = { objectGeometry: p.snapping.sch.objectGeometry !== false, constructionExtensions: p.snapping.sch.constructionExtensions !== false };
          (st as { smartGuides?: unknown }).smartGuides = Object.assign({}, p.snapping.sch.smartGuides || {});   // tools/smart-guides.ts
          Object.assign(st, { immediateActions: p.common.immediateActions !== false, newPowerSymbols: p.schEditing.newPowerSymbols || "default", sheetBorder: p.schEditing.sheetBorder || "", sheetBackground: p.schEditing.sheetBackground || "", defaultLineThickness: p.schEditing.defaultLineThickness && p.schEditing.defaultLineThickness > 0 ? p.schEditing.defaultLineThickness : 6, moveWarpsCursor: p.common.warpMouseOnMove !== false, arcEditMode: p.schEditing.arcEditMode || "center" });
          syncSchModes(); } catch (e) { console.warn(e); } }
    } else {
      E.renderOpts.padNumbers = p.pcbDisplay.showPadNumbers; E.renderOpts.netNames = p.pcbDisplay.showNetNames; E.renderOpts.pageLimits = p.pcbDisplay.showPageLimits;
      E.renderOpts.netNamesMode = p.pcbDisplay.netNamesMode;
      // PCB_RENDER_SETTINGS m_UseViaColorForNormalTHPadstacks, m_ForceShowFieldsWhenFPSelected
      E.renderOpts.viaColorForTHPads = !!p.pcbDisplay.viaColorForTHPads; E.renderOpts.forceShowFields = p.pcbDisplay.forceShowFieldsWhenFPSelected !== false;
      (E.renderOpts as { hcDimming?: number }).hcDimming = p.common.hcDimming;
      E.renderOpts.ratsnestThickness = Math.max(0.5, Math.min(10, +p.pcbEditing.ratsnestThickness || 0.5));   // the spin control's 0.5..10
      E.escClearsHighlight = p.pcbEditing.escClearsNetHighlight; E.ctrlClickHighlight = p.pcbEditing.ctrlClickHighlight;
      (E as { immediateActions?: boolean }).immediateActions = p.common.immediateActions !== false;   // input.immediate_actions: a board tool's hotkey primes it (hotkeys.ts)
      applyPcbToolPrefs(p);
      setToggles({ showPadNumbers: p.pcbDisplay.showPadNumbers, showNetNames: p.pcbDisplay.showNetNames });
    }
    if (full) store.slice("viewport", { renderOpts: Object.assign({}, E.renderOpts) });
  }
  setToggle("toggleGridOverrides", p.grids[ed].overrides.enabled);
  updateGridStatus(); requestRender();
}
/**
 * The View menu's crosshair modes and Always Show Crosshairs write the frame's cursor settings at once
 * (COMMON_TOOLS::CursorSmallCrosshairs ... galOpts.WriteConfig), without re-applying everything else.
 */
export function rememberCursor(c: Partial<Pick<GalPrefs, "crosshair" | "alwaysShow">>, ed: EditorId = editorId()): void {
  const p = prefs(); Object.assign(p.gal[ed], c);
  try { localStorage.setItem(KEY, JSON.stringify(p)); } catch (e) { /* no storage */ }
}
export function toggleGridOverrides(): boolean {
  const p = clonePrefs(), ed = editorId(); p.grids[ed].overrides.enabled = !p.grids[ed].overrides.enabled; savePrefs(p); return p.grids[ed].overrides.enabled;
}
/**
 * COMMON_TOOLS::GridFast1 / GridFast2 (Alt+1 / Alt+2) and GridFastCycle (Alt+4: fast grid 2 when on fast grid 1, else
 * fast grid 1).  The status bar's grid cell shows the change.
 */
export function fastGrid(n: 1 | 2 | "cycle"): number | null {
  const g = prefs().grids[editorId()];
  if (n === "cycle") {
    // grid.last_size_idx == grid.fast_grid_1 ? fast grid 2 : fast grid 1
    const ix = E.gridIdx, cur = typeof ix === "number" && ix >= 0 && Math.abs((g.sizes[ix] ?? NaN) - E.gridPitch) < 1e-9 ? ix : g.sizes.findIndex((s) => Math.abs(s - E.gridPitch) < 1e-9);
    n = cur === g.fast1 ? 2 : 1;
  }
  const idx = n === 1 ? g.fast1 : g.fast2, mm = g.sizes[idx]; if (!mm) return null;
  E.gridPitch = mm; E.gridIdx = idx; rememberGrid(mm, editorId(), idx); updateGridStatus(); requestRender();
  // GridPreset( idx, aFromHotkey = true ) posts GridChangedByKeyEvent; only eeschema's SCH_EDITOR_CONTROL::GridFeedback
  // answers it, with the HOTKEY_CYCLE_POPUP "Grid" list of every grid (hotkey_feedback is on by default)
  // GRID::UserUnitsMessageText: each size in the frame's units only
  if (editorId() === "sch") { const u = (E.units === "in" || E.units === "mil" ? E.units : "mm") as Units; hotkeyCyclePopup("Grid", g.sizes.map((x, i) => gridMessageText(x, (g.ys && g.ys[i]) || x, u, "sch", true)), idx); }
  return mm;
}
