// gestures.ts — KiCad's mouse model on the stage, and the one place that knows every piece of
// selection / drag state the editor keeps.
//
//  · right button: a click opens the context menu (contextmenu.ts), a drag past the drag threshold pans;
//    middle button drag pans at once (KiCad's default, MOUSE_DRAG_ACTION::PAN on the middle button)
//  · wheel: zoom about the cursor; Shift+wheel pans up/down, Ctrl+wheel pans left/right
//    (common/settings/common_settings.cpp: scroll_modifier_zoom 0, _pan_v WXK_SHIFT, _pan_h WXK_CONTROL;
//    WX_VIEW_CONTROLS::onWheel moves the view by rotation × 0.001 of the screen); a horizontal wheel
//    pans sideways; a trackpad pinch (a ctrl-wheel the browser synthesises) zooms
//  · a drag whose button release never reached the stage is cancelled on the next move, on
//    pointercancel and when the window loses focus, with the dragged item put back
//  · hover: the item a click would select is brightened
//
// The selection lives in three places for historical reasons: E.selected (the primary symbol /
// footprint), E.selection (box / multi selection) and the tool module's own pick (a wire, a track).
// selectionItems() / clearAllSelection() / selectAt() treat them as the one selection KiCad has.
import { heldModifiers, refreshCursor } from "./cursors";
import { setRollover } from "./hypertext";
import { state, store } from "./appstore";
import { placeCrosshair } from "./crosshair";
import { renderObjects, snapMm, syncItemsFromDoc } from "./doc";
import { sendOp } from "./net";
import { breakFollow, sendPresence } from "./peers";
import { HIT_PX, clearSelection, drawSelection, fieldDragMore, filterAllows, itemLocked, nearestFootprint, renderProps, schWinner, selFilter } from "./selection";
import { E } from "./state";
import { activeModule, moveOp as moveOpRaw, runModuleAction, setTool, toolCtx as toolCtxRaw, unlockedForEdit } from "./tools";
import { applyView, canvas as canvasRaw, dragG as dragGRaw, isSch, noteWheelZoom, pxPerMm, requestRender, requestRepaint, requestZoomEnd, stage as stageRaw, worldMm as worldMmRaw, zoomBy as zoomByRaw, zoomLimits } from "./view";
import { toast } from "./util";
import { markerWinsAt } from "./contextmenu";
import { DEFAULT_WHEEL, makeZoomController, wheelAction, type WheelSettings } from "./wheel-model";
import { IS_MAC } from "../../../shared/keys";
import { isPastDragThreshold } from "../tools/drag-threshold";
import { installTouch } from "./touch";

// typed faces of the untyped editor modules this file leans on
type Mm = [number, number];
type Fp = { id: string; x: number; y: number };
export const toolCtx = toolCtxRaw as unknown as () => ToolCtx;
export const worldMm = worldMmRaw as unknown as (ev: { clientX: number; clientY: number }) => Mm;
export const zoomBy = zoomByRaw as unknown as (factor: number, cx?: number, cy?: number) => void;
export const stage = stageRaw as HTMLElement;
const moveOp = moveOpRaw as unknown as (fp: Fp, nx: number, ny: number) => KChange;
const canvas = canvasRaw as HTMLCanvasElement, dragG = dragGRaw as SVGGElement;

// a press becomes a drag (a right-button pan instead of a context-menu click) past TOOL_DISPATCHER::IsPastDragThreshold
// (tools/drag-threshold.ts), the one test every button and tool shares

interface PcbState { sel: Set<string>; move?: { sticky?: boolean } | null; drag?: { bySelect?: boolean } | null; pending?: unknown; route?: unknown; draw?: { shape: string; pts?: unknown[] } | null }
interface SchState { sel: string | null; hover?: string | null; drag?: { byPointer?: boolean; moved?: boolean } | null; pending?: unknown; wire?: unknown; draw?: { shape: string; pts: unknown[]; await?: boolean } | null; carry?: unknown; highlight?: unknown; selEnds?: Map<string, number> | null }
interface PcbToolsApi { hitTestItem(doc: KDoc, x: number, y: number, slop: number): KItem | null; HIT_MM?: number }

export const schState = (): SchState | null => (CollabTools.sch ? (CollabTools.sch.state as unknown as SchState) : null);
export const pcbState = (): PcbState | null => (CollabTools.pcb ? (CollabTools.pcb.state as unknown as PcbState) : null);
const pcbTools = (): PcbToolsApi | null => ((window as unknown as { PcbTools?: PcbToolsApi }).PcbTools || null);
const doc = (): KDoc | null => E.kdoc as KDoc | null;

// ---------------------------------------------------------------- the selection, as one thing
/** Ids of everything selected: the app's primary item and multi-selection plus the active module's own pick. */
export function selectionIds(): string[] {
  const d = doc(); if (!d) return [];
  const ids = new Set<string>(E.selection as Set<string>);
  if (E.selected) ids.add(E.selected.id);
  if (isSch()) { const s = schState(); if (s && s.sel) ids.add(s.sel); }
  else { const p = pcbState(); if (p && p.sel) for (const id of p.sel) ids.add(id); }
  return [...ids].filter((id) => d.items.has(id));
}
export function selectionItems(): KItem[] { const d = doc(); return d ? selectionIds().map((id) => d.items.get(id)!) : []; }

/** Publish a changed selection: halo, Properties pane, Objects tab. */
export function selectionChanged(): void { drawSelection(); renderProps(); renderObjects(); requestRender(); for (const f of selectionHooks) f(); }
/** Called after every published selection change (editor/crossprobe.ts sends the selection to the project's other editor). */
export const selectionHooks: (() => void)[] = [];

/** The ERC marker drawn under a point (the markers the View options show), or null. */
export function markerUnder(mm: Mm): Marker | null {
  // the board's DRC markers as the canvas draws them (PcbTools.state.markers: the DRC dialog's shown severities)
  if (!isSch()) {
    const t = pcbTools() as unknown as { state?: { markers?: Marker[] } } | null; const list = t && t.state && t.state.markers ? t.state.markers.filter(Boolean) : [];
    if (!list.length) return null;
    return (KiCadCanvas.markerAt as (l: Marker[], x: number, y: number, tol: number, s: number) => Marker | null)(list, mm[0], mm[1], 0, (KiCadCanvas.MARKER_SCALE as { pcb: number }).pcb);
  }
  const ro = (E.renderOpts || {}) as { showErcExclusions?: boolean; showErcWarnings?: boolean; showErcErrors?: boolean };
  const list = ((E.markers || []) as Marker[]).filter((m) => m && (m.severity === "exclusion" ? ro.showErcExclusions === true : m.severity === "warning" ? ro.showErcWarnings !== false : ro.showErcErrors !== false));
  const scale = (KiCadCanvas.MARKER_SCALE as { sch: number }).sch;
  return (KiCadCanvas.markerAt as (l: Marker[], x: number, y: number, tol: number, s: number) => Marker | null)(list, mm[0], mm[1], 0, scale);
}
type Marker = { x: number; y: number; severity?: string; selected?: boolean };
/** KiCad's ClearSelection(): nothing stays selected anywhere. */
export function clearAllSelection(publish = true): void {
  clearSelection();
  if (isSch() && ((E.markers || []) as Marker[]).some((m) => m && m.selected)) { for (const m of E.markers as Marker[]) if (m) delete m.selected; requestRender(); }
  if (!isSch()) { const hk = E.hooks as { drcSelectMarker?: (m: unknown) => void }; const t = pcbTools() as unknown as { state?: { markers?: Marker[] } } | null; if (hk.drcSelectMarker && t && t.state && (t.state.markers || []).some((m) => m && m.selected)) hk.drcSelectMarker(null); }
  const p = pcbState(); if (p && p.sel && p.sel.size) p.sel.clear();
  const s = schState(); if (s) { s.sel = null; s.hover = null; s.selEnds = null; }
  E.hoverId = null;
  if (publish) selectionChanged();
}

/** Hit slop of a click, in mm (the left-click path's own value). */
const clickSlop = (): number => 5 / Math.max(1, E.zoom * 0.6);
function pcbPick(mm: Mm): KItem | null {
  const d = doc(), t = pcbTools(); if (!d || !t) return null;
  const it = t.hitTestItem(d, mm[0], mm[1], HIT_PX / Math.max(1, pxPerMm()));   // the same 5 px accuracy as hitsAt and the footprint test
  return it && filterAllows(it.kind, it) ? it : null;
}
/**
 * GetCoverageArea of a track, arc or via, mm²: a via counts as r² of its drill (GuessSelectionCandidates: vias rarely
 * hide anything and should not defer to short tracks under them), a track or arc as its length times its width plus
 * the round ends, anything else by its bounding box.
 */
function coverageArea(it: KItem): number {
  const n = it.node, num = (k: string, i = 1): number => { const c = KiCadCanvas.kid(n, k); return c ? Number(c[i]) : NaN; };
  if (it.kind === "via") { const dr = num("drill"); return isFinite(dr) ? (dr / 2) * (dr / 2) : 0.01; }
  const w = num("width");
  if ((it.kind === "segment" || it.kind === "arc") && isFinite(w)) {
    const s = KiCadCanvas.kid(n, "start"), e = KiCadCanvas.kid(n, "end"), m = KiCadCanvas.kid(n, "mid");
    if (s && e) {
      const P = (c: SNode): [number, number] => [Number(c[1]), Number(c[2])];
      const len = m ? Math.hypot(P(s)[0] - P(m)[0], P(s)[1] - P(m)[1]) + Math.hypot(P(m)[0] - P(e)[0], P(m)[1] - P(e)[1]) : Math.hypot(P(s)[0] - P(e)[0], P(s)[1] - P(e)[1]);
      return len * w + Math.PI * (w / 2) * (w / 2);
    }
  }
  const b = it.bbox; return b ? Math.max(1e-4, (b[2] - b[0]) * (b[3] - b[1])) : Infinity;
}
/** The track, via or graphic exactly under the cursor (no slop), as the selection filter allows it. */
function itemUnder(mm: Mm): KItem | null {
  const d = doc(), t = pcbTools(); if (!d || !t || isSch()) return null;
  const it = t.hitTestItem(d, mm[0], mm[1], 0);
  return it && filterAllows(it.kind, it) ? it : null;
}
/**
 * GuessSelectionCandidates' size rule: of the items under the cursor, one more than 1.5 times the area of a smaller one
 * is dropped ("if the user clicked on a small item within a much larger one then it's pretty clear they're trying to
 * select the smaller one").  The footprint the click reached (its silkscreen, courtyard, text, body or pad) against
 * the track, via or graphic under the cursor: true when that item is the smaller one and so wins.
 */
export function copperUnderBeatsFootprint(mm: Mm): boolean {
  const d = doc(), h = E.lastFpHit as { id?: string; onGeom?: boolean; cls?: number } | null;
  if (!d || isSch() || !h) return false;
  const it = itemUnder(mm); if (!it) return false;
  if (h.onGeom && Number(h.cls) > 0) return true;   // silkscreen, courtyard or text: always the larger
  const fp = h.id ? d.items.get(h.id) : null, b = fp && fp.bbox;
  let theirs = b ? (b[2] - b[0]) * (b[3] - b[1]) : Infinity;
  try { const pad = KiCadCanvas.padAt ? KiCadCanvas.padAt(d, mm[0], mm[1]) as { area?: number } | null : null; if (pad && pad.area) theirs = Math.min(theirs, pad.area); } catch { /* no pad */ }
  return coverageArea(it) * 1.5 < theirs;
}
/** A pad under the cursor and a track (or via) much smaller than it: the track is what the click picks, not the pad. */
export function copperUnderBeatsPad(mm: Mm): boolean {
  const d = doc(); if (!d || isSch()) return false;
  let pad: { area?: number } | null = null;
  try { pad = KiCadCanvas.padAt ? KiCadCanvas.padAt(d, mm[0], mm[1]) as { area?: number } | null : null; } catch { pad = null; }
  if (!pad || !pad.area) return false;
  const it = itemUnder(mm); return !!it && coverageArea(it) * 1.5 < pad.area;
}
function schPick(mm: Mm): KItem | null {
  const m = CollabTools.sch; if (!m || E.viewOnly) return null;
  const pick = m._ && (m._.pickNonSymbol as ((ctx: ToolCtx, mm: Mm) => KItem | null) | undefined);
  if (!pick) return null;
  try { const it = pick(toolCtx(), mm); return it && filterAllows(it.kind, it) ? it : null; } catch { return null; }
}

/**
 * SCH_PIN::HitTest under the cursor (KiCad's 5 px selection threshold): the pin a click selects on its own, ahead of
 * its symbol's body, while the selection filter takes pins.  Hidden pins only while they are shown.
 */
export function pinUnder(mm: Mm, exact?: boolean): { id: string; number: string } | null {
  const m = CollabTools.sch, d = doc(); if (!isSch() || !m || !d || !m._) return null;
  const f = selFilter() as Record<string, boolean>; if (f.pins === false) return null;
  const pinAt = (m._ as unknown as { pinAt?: (d: KDoc, p: Mm, tol: number, hidden?: boolean) => { item: KItem; pin: { number: string } } | null }).pinAt;
  if (!pinAt) return null;
  try {
    const h = pinAt(d, mm, exact ? 0 : 5 / Math.max(1e-6, pxPerMm()), !!(E.renderOpts && E.renderOpts.showHiddenPins));
    if (!h || (f.lockedItems === false && itemLocked(h.item))) return null;
    return { id: h.item.id, number: h.pin.number };
  } catch { return null; }
}
// sch-tools' pick asks this first: an exact pin hit beats a wire or label ending on it (GuessSelectionCandidates)
E.pinExactAt = (mm: Mm): boolean => !!pinUnder(mm, true);
/** SCH_SYMBOL::HitTest( aPos, 0 ): the point lies in the symbol's body bounding box (pins and fields left out). */
function symbolBodyHit(d: KDoc, id: string, mm: Mm): boolean {
  const it = d.items.get(id), m = CollabTools.sch; if (!it || it.kind !== "symbol" || !m || !m._) return false;
  const bodyBox = (m._ as unknown as { bodyBox?: (d: KDoc, it: KItem) => number[] | null }).bodyBox; if (!bodyBox) return false;
  try { const b = bodyBox(d, it); return !!b && mm[0] >= b[0] && mm[0] <= b[2] && mm[1] >= b[1] && mm[1] <= b[3]; } catch { return false; }
}
/**
 * The pin a plain click at `mm` selects on its own (GuessSelectionCandidates): an exact pin hit always; a pin only
 * within the pixel threshold loses to an exact hit on a symbol's body.
 */
export function pinForClick(mm: Mm): { id: string; number: string } | null {
  // schematic: the pin is what the click's collector leaves first (SCH_SELECTION_TOOL::narrowSelection)
  if (isSch() && CollabTools.sch && CollabTools.sch._ && (CollabTools.sch._ as { clickCandidates?: unknown }).clickCandidates) { const c = schWinner(mm); return c && c.kind === "pin" ? { id: c.item.id, number: c.pin!.number } : null; }
  const exact = pinUnder(mm, true); if (exact) return exact;
  const pin = pinUnder(mm); if (!pin) return null;
  const d = doc(); if (!d) return pin;
  const best = nearestFootprint(mm[0], mm[1], clickSlop()) as { id: string } | null;
  return best && symbolBodyHit(d, best.id, mm) ? null : pin;
}
/** The field a plain click at `mm` picks: on a schematic the collector's first candidate when it is a field (the Selection Filter's Text off: none). */
export function fieldForClick(mm: Mm): { item: KItem; name: string } | null {
  const d = doc(); if (!d) return null;
  if (isSch() && CollabTools.sch && CollabTools.sch._ && (CollabTools.sch._ as { clickCandidates?: unknown }).clickCandidates) { const c = schWinner(mm); return c && c.kind === "field" ? { item: c.item, name: c.field! } : null; }
  return (KiCadCanvas.fieldAt as (d: KDoc, x: number, y: number, hidden: Set<string>) => { item: KItem; name: string } | null)(d, mm[0], mm[1], E.hiddenLayers);
}
/** What a plain left click at `mm` selects, without touching the selection: the field, movable item or module item. */
export function pickAt(mm: Mm): { field?: { id: string; name: string }; pin?: { id: string; number: string }; movable?: { id: string }; item?: KItem } | null {
  const d = doc(); if (!d) return null;
  const [x, y] = mm;
  // schematic: CollectHits + narrowSelection, one candidate list for items, pins and fields; the closest is the pick
  if (isSch() && CollabTools.sch && CollabTools.sch._ && (CollabTools.sch._ as { clickCandidates?: unknown }).clickCandidates) {
    const c = schWinner(mm); if (!c) return null;
    if (c.kind === "field") return { field: { id: c.item.id, name: c.field! } };
    if (c.kind === "pin") return { pin: { id: c.item.id, number: c.pin!.number } };
    const mv = (E.items as { id: string }[]).find((f) => f.id === c.item.id) || (E.sheets as { id: string }[]).find((f) => f.id === c.item.id);
    return mv ? { movable: mv } : { item: c.item };
  }
  if (isSch()) { const it = schPick(mm); if (it) return { item: it }; }
  if (window.KDialogs) {
    const f = (KiCadCanvas.fieldAt as (d: KDoc, x: number, y: number, hidden: Set<string>) => { item: KItem; name: string } | null)(d, x, y, E.hiddenLayers);
    if (f) return { field: { id: f.item.id, name: f.name } };
  }
  const best = nearestFootprint(x, y, clickSlop()) as { id: string } | null;
  if (isSch()) {
    // GuessSelectionCandidates: exact hits beat sloppy ones.  An exact pin hit wins outright; a click inside a
    // symbol's body box (SCH_SYMBOL::HitTest at accuracy 0) beats a pin that is only within the pixel threshold.
    const pin = pinForClick(mm); if (pin) return { pin };
    return best ? { movable: best } : null;
  }
  // board: a track / via / graphic under the cursor beats a footprint whose only claim is its bounding box
  if (best && E.lastFpHit && E.lastFpHit.onGeom && !copperUnderBeatsFootprint(mm)) return { movable: best };
  const it = pcbPick(mm);
  if (it) return { item: it };
  return best ? { movable: best } : null;
}

/** SelectPoint(): replace the selection with what is under `mm`; false when nothing is there. */
export function selectAt(mm: Mm): boolean {
  clearAllSelection(false);
  const hit = pickAt(mm);
  if (hit) selectPick(hit);
  selectionChanged();
  return !!hit;
}
export function selectPick(hit: NonNullable<ReturnType<typeof pickAt>>): void {
  if (hit.field) E.selField = hit.field;
  else if (hit.pin) E.selPins = [hit.pin];
  else if (hit.movable) E.selected = hit.movable;
  else if (hit.item) selectItemId(hit.item.id);
}
/** Select one document item by id, in whichever store its kind lives. */
export function selectItemId(id: string): void {
  const d = doc(); const it = d && d.items.get(id); if (!it) return;
  const fp = (E.items as { id: string }[]).find((f) => f.id === id);
  if (fp) { E.selected = fp; return; }
  if (isSch()) { if (CollabTools.sch) CollabTools.sch.select(id); }
  else { const p = pcbState(); if (p) p.sel = new Set([id]); }
}

/**
 * selectPoint( ..., aAdd, aSubtract, aExclusiveOr ) for one item: Shift adds it, Ctrl toggles it, Ctrl+Shift takes it
 * out, and everything else selected stays.  The schematic module's single pick (a wire, a label …) joins the editor's
 * set first, so the selection can mix symbols with anything else; on the board the footprints stay in the editor's
 * set and the rest in the module's, as a plain click leaves them.  `end` is selectPoint's STARTPOINT / ENDPOINT for
 * a line clicked near one end (null: the whole line).
 */
export function applyPickMode(id: string, mode: "add" | "toggle" | "remove", end: 0 | 1 | null = null): void {
  const d = doc(); if (!d || !d.items.has(id)) return;
  E.selField = null; E.selPins = [];
  const sch = isSch(), s = sch ? schState() : null, p = sch ? null : pcbState();
  if (s && s.sel) { if (d.items.has(s.sel)) E.selection.add(s.sel); s.sel = null; }   // its selEnds entry stays with it
  if (p && (p as { padSel?: string | null }).padSel && mode !== "add") (p as { padSel?: string | null }).padSel = null;
  if (E.selected) E.selection.add(E.selected.id);
  const fp = (E.items as { id: string }[]).find((f) => f.id === id);
  const set: Set<string> = !sch && !fp && p && !E.selection.has(id) ? p.sel : E.selection;
  const on = mode === "add" ? true : mode === "remove" ? false : !set.has(id);
  if (on) set.add(id); else set.delete(id);
  if (!sch) mergeBoardSelection();
  const m = sch ? (CollabTools.sch as unknown as { putSelEnd?: (id: string, end: 0 | 1 | null) => void } | undefined) : null;
  if (m && m.putSelEnd) m.putSelEnd(id, on ? end : null);
  if (on && fp) E.selected = fp as typeof E.selected;
  else if (E.selected && !E.selection.has(E.selected.id)) E.selected = null;
  if (!E.selected) for (const sid of E.selection) { const f = (E.items as { id: string }[]).find((q) => q.id === sid); if (f) { E.selected = f as typeof E.selected; break; } }
  selectionChanged();
}
/**
 * PCB_SELECTION_TOOL keeps one m_selection: once the board module's own picks (tracks, vias, graphics ...) and the
 * editor's set (footprints) both hold items, they join in the editor's set, as a box selection puts them, so a drag
 * from any of them moves them all (DRAG_SELECTED: SelectionContains( DragOrigin )), Delete removes them all and a
 * plain click on one of them selects it alone (selectPoint -> ClearSelection).
 */
export function mergeBoardSelection(): void {
  if (isSch()) return; const p = pcbState(); if (!p || !p.sel || !p.sel.size) return;
  if (E.selected) E.selection.add(E.selected.id);
  if (!E.selection.size) return;
  const d = doc(); for (const id of p.sel) if (!d || d.items.has(id)) E.selection.add(id);
  p.sel.clear();
}
/** mergeBoardSelection's inverse, for the module's own pick (onSelectDown) to see the items it owns as its own. */
export function splitBoardSelection(): void {
  if (isSch()) return; const p = pcbState(), d = doc(); if (!p || !p.sel || !d) return;
  for (const id of [...E.selection]) { const it = d.items.get(id); if (it && it.kind !== "footprint") { p.sel.add(id); E.selection.delete(id); } }
}
/** Everything selected, the editor's set and the tool module's own picks together (ids, pads as "fp#n"). */
export function selectedAnywhere(): Set<string> {
  const out = new Set<string>(E.selection); if (E.selected) out.add(E.selected.id);
  if (isSch()) { const s = schState(); if (s && s.sel) out.add(s.sel); }
  else { const p = pcbState(); if (p) { for (const id of p.sel) out.add(id); const ps = (p as { padSel?: string | null }).padSel; if (ps) out.add(ps); } }
  return out;
}

/**
 * SCH_SELECTION_TOOL::selectionContains: the point lies in the bounding box of a selected item grown by the 20 px
 * grip margin.  A drag that starts there moves the selection (DRAG_SELECTED) and the cursor shows MOVING.
 */
export function schSelectionContains(mm: Mm): boolean {
  const d = doc(); if (!isSch() || !d) return false;
  const m = 20 / Math.max(1e-9, pxPerMm());
  const sm = CollabTools.sch as unknown as { _?: { candBox?: (d: KDoc, c: unknown) => number[] } } | undefined;
  for (const it of selectionItems()) {
    let b: number[] | null | undefined = it.bbox;
    try { if (sm && sm._ && sm._.candBox) b = sm._.candBox(d, { key: it.id, kind: "item", item: it }); } catch { b = it.bbox; }   // GetBoundingBox: a symbol without its fields
    if (b && mm[0] >= b[0] - m && mm[0] <= b[2] + m && mm[1] >= b[1] - m && mm[1] <= b[3] + m) return true;
  }
  return false;
}
/** Union bbox (mm) of the selection, or null. */
export function selectionBox(): [number, number, number, number] | null {
  let b: [number, number, number, number] | null = null;
  for (const it of selectionItems()) { const q = it.bbox; if (!q) continue; b = b ? [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[2]), Math.max(b[3], q[3])] : [q[0], q[1], q[2], q[3]]; }
  return b;
}

/**
 * Every item whose own geometry is under `mm` — the candidates KiCad's Clarify Selection menu lists.
 * A symbol counts by its body box (SCH_SYMBOL::HitTest); a footprint only by geometry that is drawn there.
 */
export function hitsAt(mm: Mm, raw = false): KItem[] {
  const d = doc(); if (!d) return [];
  const [x, y] = mm, tol = isSch() ? Math.max(0.1, 3 / Math.max(1, pxPerMm())) : HIT_PX / Math.max(1, pxPerMm()), hidden = E.hiddenLayers as Set<string>;
  const geomHit = KiCadCanvas.geomHit as (g: KGeom, x: number, y: number, tol: number) => boolean;
  const out: KItem[] = [];
  for (const it of d.items.values()) {
    const b = it.bbox; if (!b || x < b[0] - tol || x > b[2] + tol || y < b[1] - tol || y > b[3] + tol) continue;
    // raw: everything PCB_SELECTION_TOOL::Selectable takes, whatever the Selection Filter says (the caller filters)
    if (raw ? !!(E.objectHidden && E.objectHidden(it)) : !filterAllows(it.kind, it)) continue;
    let hit = false;
    if (it.kind === "symbol" || it.kind === "sheet") hit = true;
    else for (const g of it.geom) {
      if (g.layer && hidden.has(g.layer)) continue;
      if (g.padText || g.padNum || g.noBox) continue;
      // GENERAL_COLLECTOR: a zone is hit on its filled area while zones are displayed filled, else by its outline only
      if (it.kind === "zone" && g.fill && !(g.zoneFill && !isSch() && !(E.renderOpts && E.renderOpts.zoneOutline))) continue;
      // a footprint's texts are its fields (PCB_FIELD, collected on their own): only a point on the text itself counts
      // for the footprint, never the click tolerance around it (that ring is the footprint hull's business: FOOTPRINT::HitTestAccurate)
      const t = it.kind === "footprint" && g.t === "text" ? 0 : tol;
      try { if (geomHit(g, x, y, t)) { hit = true; break; } } catch { /* a geometry record the hit test does not know */ }
    }
    if (hit) out.push(it);
  }
  const area = (it: KItem) => (it.bbox ? (it.bbox[2] - it.bbox[0]) * (it.bbox[3] - it.bbox[1]) : 0);
  return out.sort((a, b) => area(a) - area(b));
}

// ---------------------------------------------------------------- drags in flight
/** Is the user in the middle of something a click or Esc would end? */
export function interactionBusy(): boolean {
  if (E.drag || E.fdrag || E.boxSel || E.zoomRect || (E.measure && E.measure.set)) return true;
  if (isSch()) { const s = schState(); return !!(s && (s.drag || s.pending)); }
  const p = pcbState(); return !!(p && (p.move || p.pending || (p.drag && p.drag.bySelect)));
}

function revertAppDrag(): void {
  const g = E.drag; E.drag = null; dragG.replaceChildren(); if (!g) return;
  const d = doc();
  if (g.engine) {
    if (CollabTools.sch && CollabTools.sch.cancelDrag) { try { CollabTools.sch.cancelDrag(toolCtx()); } catch (e) { console.warn(e); } }
    // a symbol's live position went out as real ops while it moved: tell the others it is back
    if (g.moved && g.fp && g.curMm) sendOp([moveOp({ id: g.fp.id, x: Math.round(g.curMm[0] * E.IU), y: Math.round(g.curMm[1] * E.IU) }, g.fp.x, g.fp.y)], true);
  } else if (g.group) {
    if (g.moved && d) {
      const back = [];
      for (const m of g.group) { back.push(moveOp({ id: m.fp.id, x: m.fp.x, y: m.fp.y }, m.ox, m.oy)); KiCadCanvas.applyChange(d, moveOp(m.fp, m.ox, m.oy), E.IU); m.fp.x = m.ox; m.fp.y = m.oy; }
      sendOp(back, true);
    }
  } else if (g.moved && d && g.fp) {
    const cx = Math.round(g.curMm[0] * E.IU), cy = Math.round(g.curMm[1] * E.IU);
    KiCadCanvas.applyChange(d, moveOp({ id: g.fp.id, x: cx, y: cy }, g.fp.x, g.fp.y), E.IU);
    for (const w of g.wires || []) { const p = KiCadCanvas.ptsOf(w.item.node); p[w.index] = w.orig; KiCadCanvas.setPts(w.item.node, p); w.item.geom = []; w.item.bbox = null; KiCadCanvas.replaceChange(d, w.item); }
    sendOp([moveOp({ id: g.fp.id, x: cx, y: cy }, g.fp.x, g.fp.y)], true);
  }
  sendPresence(E.lastCursorMm, []);
  if (d) syncItemsFromDoc();
}

/**
 * Move (M) of the selected footprint field, or Move / Drag (M / G) of a schematic field selected on its own
 * (SCH_MOVE_TOOL): it follows the cursor until a click drops it, Esc puts it back.  KiCad warps the cursor onto the
 * text's position (GetMoveWarpsCursor); a browser cannot, so the text comes to the cursor instead.
 */
export function startFieldMove(mm: Mm): boolean {
  const d = doc(), sf = E.selField as { id: string; name: string } | null; if (!d || !sf) return false;
  if (E.viewOnly) { toast("View-only access"); return true; }
  const it = d.items.get(sf.id); if (!it || (!isSch() && it.kind !== "footprint")) return false;
  const K = window.KDialogs as (KDialogsApi & { _: { fieldNode?(node: SNode, name: string): SNode | null } }) | undefined;
  const pn = K && K._.fieldNode ? K._.fieldNode(it.node, sf.name) : null, at = pn && KiCadCanvas.kid(pn, "at"); if (!at) return false;
  // a schematic field's (at) is in sheet coordinates: the text's own position
  const g = isSch() ? null : (it.geom as { t: string; field?: string; textPos?: number[] }[]).find((q) => q.t === "text" && q.field === sf.name && q.textPos);
  const pos = isSch() ? [KiCadCanvas.num(at[1]), KiCadCanvas.num(at[2])] : g && g.textPos ? [g.textPos[0], g.textPos[1]] : [mm[0], mm[1]];
  E.fdrag = { id: it.id, name: sf.name, startMm: [mm[0], mm[1]], orig: [KiCadCanvas.num(at[1]), KiCadCanvas.num(at[2])], origAt: at.slice(), moved: false, sticky: true, origin: pos, more: isSch() ? fieldDragMore(sf) : [] };
  return true;
}

/**
 * R / Shift+R while a field follows the cursor (EDIT_TOOL::Rotate inside the move loop): the text turns about its own
 * position in the document copy only, and the drop commits position and angle as the move's one undo step.
 * Returns true when a field move was in flight.
 */
export function rotateFieldMove(ccw: boolean): boolean {
  const fd = E.fdrag; if (!fd) return false;
  const d = doc(), it = d && d.items.get(fd.id);
  const K = window.KDialogs as (KDialogsApi & { _: { fieldNode?(node: SNode, name: string): SNode | null } }) | undefined;
  const pn = it && K && K._.fieldNode ? K._.fieldNode(it.node, fd.name) : null, at = pn && KiCadCanvas.kid(pn, "at");
  if (!d || !it || !at) return true;
  const a = ((KiCadCanvas.num(at[3] === undefined ? 0 : at[3]) + (ccw ? 90 : -90)) % 360 + 360) % 360;
  if (at.length > 3 || a !== 0) at[3] = a;
  if (!fd.origAt) fd.origAt = [at[0], fd.orig[0], fd.orig[1]];
  fd.moved = true; fd.rotated = true;
  KiCadCanvas.replaceChange(d, it);
  return true;
}

function revertFieldDrag(): void {
  const fd = E.fdrag; E.fdrag = null; if (!fd) return;
  const d = doc(), it = d && d.items.get(fd.id);
  const K = window.KDialogs as (KDialogsApi & { _: { fieldNode?(node: SNode, name: string): SNode | null } }) | undefined;
  const pn = it && K && K._.fieldNode ? K._.fieldNode(it.node, fd.name) : null, at = pn && KiCadCanvas.kid(pn, "at");
  if (d && it && at && fd.moved) { if (fd.origAt) at.splice(0, at.length, ...fd.origAt); else { at[1] = fd.orig[0]; at[2] = fd.orig[1]; } KiCadCanvas.replaceChange(d, it); }
  if (d && fd.moved) for (const m of (fd.more || []) as { id: string; name: string; origAt: SNode }[]) {
    const it2 = d.items.get(m.id), p2 = it2 && K && K._.fieldNode ? K._.fieldNode(it2.node, m.name) : null, a2 = p2 && KiCadCanvas.kid(p2, "at");
    if (it2 && a2) { a2.splice(0, a2.length, ...m.origAt); KiCadCanvas.replaceChange(d, it2); }
  }
}

/**
 * Cancel whatever drag is in flight and put the document back as it was (KiCad's cancelInteractive
 * for a move).  Returns true when there was something to cancel.
 */
export function cancelInteraction(): boolean {
  let took = false;
  if (E.rdown) { E.rdown = null; }
  if (E.pan) { E.pan = null; stage.classList.remove("panning"); took = true; }
  if (E.zoomRect) { E.zoomRect = null; took = true; }
  if (E.boxSel) { E.boxSel = null; took = true; }
  if (E.measure && E.measure.set) { E.measure = null; took = true; }   // MeasureTool: Esc drops a ruler that follows the cursor; the tool stays
  if (E.fdrag) { revertFieldDrag(); took = true; }
  if (E.hooks.cancelPadDrag && E.hooks.cancelPadDrag()) took = true;   // a free pad drag (index.ts): the pads go back
  if (E.drag) { revertAppDrag(); took = true; }
  const s = schState();
  if (s && isSch() && (s.drag || s.pending)) { s.pending = null; if (s.drag && CollabTools.sch && CollabTools.sch.cancelDrag) { try { CollabTools.sch.cancelDrag(toolCtx()); } catch (e) { console.warn(e); } } took = true; }
  const p = pcbState(), pm = CollabTools.pcb as (PcbToolModule & { cancel?(): void }) | undefined;
  if (p && !isSch() && (p.move || p.pending || (p.drag && p.drag.bySelect))) { p.pending = null; if (pm && pm.cancel) { try { pm.cancel(); } catch (e) { console.warn(e); } } took = true; }
  if (took) { drawSelection(); renderProps(); requestRender(); }
  return took;
}

/** A pointer-driven drag is running although no button is down any more: the release was lost. */
function buttonLost(ev: PointerEvent): boolean {
  if (ev.pointerType !== "mouse" || ev.buttons !== 0) return false;
  if (E.pan || E.rdown || E.boxSel || E.zoomRect || (E.fdrag && !E.fdrag.sticky)) return true;   // a field carried by M / G needs no button
  if (E.drag && !E.drag.sticky) return true;
  if (isSch()) { const s = schState(); return !!(s && (s.pending || (s.drag && s.drag.byPointer))); }
  const p = pcbState(); return !!(p && (p.pending || (p.move && !p.move.sticky) || (p.drag && p.drag.bySelect)));   // a Move that follows the cursor needs no button
}

// ---------------------------------------------------------------- "Move" from the menu / M: the item follows the cursor until a click
let finishDrag: ((ev: PointerEvent) => void) | null = null;
/** index.ts hands over its pointer-up routine so a click can drop an item that is following the cursor. */
export function registerPointerUp(fn: (ev: PointerEvent) => void): void { finishDrag = fn; }

/**
 * KiCad's Move (M) / Drag (G): the selection follows the cursor, a click drops it, Esc puts it back.
 * On a schematic the tool module's engine does it (Drag keeps the wires attached); on a board the
 * selected footprints move.  Returns false when the selection has nothing this can move.
 */
export function startMove(mode: "move" | "drag"): boolean {
  const d = doc(); if (!d || E.viewOnly) return false;
  cancelInteraction();
  const mm: Mm = [E.lastCursorMm[0], E.lastCursorMm[1]];
  if (isSch()) {
    const m = CollabTools.sch; if (!m) return false;
    const items = selectionItems(); if (!items.length) return false;
    // the mode is this drag's only (SCH_ACTIONS::move / ::drag): the mouse-drag preference comes back when it ends
    const back = String((m.state as { mouseDragMode?: string }).mouseDragMode || "drag");
    try {
      m.setDragMode(toolCtx(), mode, true);
      const dr = m.beginDrag(toolCtx(), items.length === 1 ? items[0] : items, mm, false) as { restoreMode?: string } | null;
      if (dr) dr.restoreMode = back; else m.setDragMode(toolCtx(), back);
      return !!dr;
    } catch (e) { console.warn(e); m.setDragMode(toolCtx(), back); return false; }
  }
  // board: a footprint field selected on its own moves alone (EDIT_TOOL::Move on a PCB_FIELD), its umbilical line showing
  if (E.selField && !selectionIds().length && mode === "move") return startFieldMove(mm);
  // board: pads picked on their own move by themselves when "Allow free pads" is on (m_AllowFreePads)
  const ps = CollabTools.pcb && (CollabTools.pcb.state as unknown as { padSel?: string | null; padAlso?: { anchor: string; keys: string[] } | null; allowFreePads?: boolean });
  const startPadMove = (E.hooks as { startPadMove?: (keys: string[], mm: number[]) => boolean }).startPadMove;
  if (mode === "move" && ps && ps.padSel && ps.allowFreePads && !selectionIds().length && startPadMove) {
    const keys = [ps.padSel, ...(ps.padAlso && ps.padAlso.anchor === ps.padSel ? ps.padAlso.keys.filter((k) => k !== ps.padSel) : [])];
    if (startPadMove(keys, mm)) return true;
  }
  // board: EDIT_TOOL::Move in the module for everything (footprints too), so Rotate / Flip / Mirror act on the move in
  // flight, the reference point and snapping are KiCad's, and with nothing selected the item under the cursor moves
  if (CollabTools.pcb) return runModuleAction("move");
  const all = selectionIds(); if (!all.length) return false;
  const fps = (unlockedForEdit(all) as string[]).map((id) => (E.items as { id: string; x: number; y: number }[]).find((f) => f.id === id)).filter(Boolean) as { id: string; x: number; y: number }[];
  if (!fps.length) return true;   // everything selected is locked: said so, nothing to carry
  const fp = fps[0];
  if (fps.length === 1) E.drag = { fp, startMm: mm, curMm: [fp.x / E.IU, fp.y / E.IU], moved: false, grabOff: [mm[0] - fp.x / E.IU, mm[1] - fp.y / E.IU], wires: [], engine: false, sticky: true };
  else E.drag = { fp, group: fps.map((f) => ({ fp: f, ox: f.x, oy: f.y })), startMm: mm, grab: snapMm(mm), curMm: [fp.x / E.IU, fp.y / E.IU], moved: false, last: [0, 0], sticky: true };
  return true;
}

/**
 * The app's own pointer drag of footprints (E.drag) handed to the board module's move, which can turn, flip and mirror
 * what it carries (doMoveSelection passes Rotate / Flip / Mirror to EDIT_TOOL with the move's commit).  The footprints
 * go back to where the drag found them and the module picks them up under the same cursor.  True when a module move
 * now runs.
 */
E.hooks.handoffDrag = (): boolean => handoffAppDrag();
// True while something follows the cursor (a move, a drag, a placement).
E.hooks.busy = (): boolean => interactionBusy();
E.hooks.selectedIds = (): string[] => selectionIds();
export function handoffAppDrag(): boolean {
  const g = E.drag as { fp?: { id: string }; group?: { fp: { id: string } }[]; engine?: boolean; startMm?: Mm; sticky?: boolean } | null;
  const pm = CollabTools.pcb as (PcbToolModule & { beginMove?(ctx: ToolCtx, at: Mm, sticky: boolean): boolean }) | undefined;
  const PT = (window as unknown as { PcbTools?: { selectMoveTo?(ctx: ToolCtx, mm: Mm): void } }).PcbTools;
  if (!g || isSch() || g.engine || !g.startMm || !pm || !pm.beginMove || !PT || !PT.selectMoveTo || !E.kdoc) return false;
  const ids = g.group ? g.group.map((m) => m.fp.id) : g.fp ? [g.fp.id] : [];
  if (!ids.length) return false;
  const start: Mm = [g.startMm[0], g.startMm[1]], cur: Mm = [E.lastCursorMm[0], E.lastCursorMm[1]], sticky = !!g.sticky;
  revertAppDrag();
  (toolCtx() as unknown as { setSelection(ids: string[]): void }).setSelection(ids);
  const c2 = toolCtx(); if (!pm.beginMove(c2, start, sticky)) return false;
  PT.selectMoveTo(c2, cur); return true;
}

// ---------------------------------------------------------------- hover
let hoverRaf = 0, hoverEv: { clientX: number; clientY: number } | null = null;
function computeHover(): void {
  hoverRaf = 0; const ev = hoverEv; hoverEv = null;
  const d = doc(); if (!d || !ev) return;
  let id: string | null = null, over = false, roll: KItem | null = null, rollField: string | null = null; const at = worldMm(ev);
  if (E.tool === "select" && !interactionBusy() && !E.pan && !E.contextMenuOpen) {
    const hit = pickAt(at);
    if (isSch() && hit && hit.item) roll = hit.item;
    else if (isSch() && hit && hit.field) { roll = d.items.get(hit.field.id) || null; rollField = roll ? hit.field.name : null; }
    // the schematic module outlines its own items (wires, labels …) on hover; fields have their own selection box
    if (hit && hit.movable) id = hit.movable.id; else if (hit && hit.item && !isSch()) id = hit.item.id;
    const under = hit && (hit.movable ? hit.movable.id : hit.item ? hit.item.id : null);
    over = !!under && !E.viewOnly && selectionIds().includes(under);
    // SCH_SELECTION_TOOL: the move / drag prediction is selectionContains( pos ) under DRAG_SELECTED, grip margin included
    if (isSch()) over = !E.viewOnly && (E.leftDrag || "dragSelected") === "dragSelected" && schSelectionContains(at);
  }
  if (id !== E.hoverId) { E.hoverId = id; requestRepaint(); }
  if (setRollover(roll, heldModifiers(), at, rollField)) requestRender();
  // over something already selected a drag moves it: say so with the cursor (KiCad's "moving" arrow)
  stage.classList.toggle("over-sel", over);
  refreshCursor();
}
function queueHover(ev: PointerEvent): void { hoverEv = { clientX: ev.clientX, clientY: ev.clientY }; if (!hoverRaf) hoverRaf = requestAnimationFrame(computeHover); }

/** Brighten the hovered item (called from the canvas pass, in document space). */
export function drawHover(ctx: CanvasRenderingContext2D, view: KView): void {
  const d = doc(), id = E.hoverId as string | null; if (!d || !id || !d.items.has(id)) return;
  // neither eeschema nor pcbnew has a rollover look: an item lights up only when it is selected, or while its
  // Clarify Selection row is hovered (the menu brightens the candidate it names)
  // a board item is repainted brightened by the document pass instead (view.ts boardBrightened)
  if (!E.hoverPinned || !isSch()) return;
  const dpr = view.dpr || 1, s = view.ppm * view.zoom * dpr;
  const drawHalo = KiCadCanvas.drawHalo as (ctx: CanvasRenderingContext2D, doc: KDoc, ids: Set<string>, s: number, dpr: number, hidden: Set<string>, style: { color: string | ((c: string) => string); alpha: number; extraPx: number; extraMm?: number; strokesOnly?: boolean }) => void;
  ctx.save();
  try {
    KiCadCanvas.setViewTransform(ctx, view);
    drawHalo(ctx, d, new Set([id, ...((E.hoverExtra || []) as string[]).filter((x) => d.items.has(x))]), s, dpr, E.hiddenLayers, { color: (KiCadCanvas.SCH as Record<string, string>).selection, alpha: 1, extraPx: 2, extraMm: 2 * 0.0254, strokesOnly: true });
  } catch (e) { console.warn(e); } finally { ctx.restore(); }
}

// ---------------------------------------------------------------- refreshMouse
/** The pointer is over the stage (or captured by it), and the mouse buttons the last real pointer event held. */
let pointerOver = false, lastButtons = 0;
/**
 * WX_VIEW_CONTROLS::refreshMouse( true ) (wx_view_controls.cpp:1249-1267): after the view moved under a pointer that
 * did not (a wheel or key pan, a wheel zoom, an auto-pan tick, a touchpad gesture), the cursor position is taken again
 * from the mouse and a motion event goes to the tools: the crosshair, the X / Y status fields, a moved item, a wire or
 * a track being drawn follow the pointer's new design position.  The browser has no such event, so a pointer move at
 * the pointer's last position is dispatched with the keys and buttons now held.
 */
export function refreshMouse(evenOutside = false): void {
  const c = E.lastClient as number[] | null; if (!c || !(pointerOver || evenOutside) || !E.kdoc) return;
  const m = heldModifiers();
  stage.dispatchEvent(new PointerEvent("pointermove", { clientX: c[0], clientY: c[1], button: -1, buttons: lastButtons, bubbles: true, cancelable: true,
    pointerType: "mouse", isPrimary: true, pointerId: 1, shiftKey: m.shift, altKey: m.alt, ctrlKey: !IS_MAC && m.ctrl, metaKey: IS_MAC && m.ctrl }));
}

// ---------------------------------------------------------------- auto-pan
/**
 * Whether the running tool asked for auto-panning (VIEW_CONTROLS::SetAutoPan( true )): the move, drag and every
 * selection box or area, the measure and zoom-window tools while they draw, the drawing tools once a shape or a
 * placement is under way, the router while it routes, a point being edited (interactionBusy()).  A tool module may
 * answer for itself through autoPan().
 */
function autoPanWanted(): boolean {
  if (interactionBusy()) return true;
  const m = activeModule() as { autoPan?: () => boolean } | null;
  if (m && typeof m.autoPan === "function") { try { return !!m.autoPan(); } catch (e) { return false; } }
  if (isSch()) { const s = schState() as (SchState & { carry?: unknown }) | null; return !!(s && (s.wire || s.draw || s.carry)); }
  const p = pcbState(); return !!(p && (p.route || p.draw));
}
/** AUTO_PANNING: the timer runs; `apClient` is the pointer the last motion reported. */
let apRaf = 0, apT = 0, apClient: [number, number] | null = null, apWanted: () => boolean = autoPanWanted;
function stopAutoPanning(): void { if (apRaf) cancelAnimationFrame(apRaf); apRaf = 0; apT = 0; }
/**
 * WX_VIEW_CONTROLS::handleAutoPanning (wx_view_controls.cpp:1125-1193), run on every motion while auto-pan is on
 * (Preferences > Mouse and Touchpad "Automatically pan while moving object") and the tool asked for it: a pointer in
 * the border (2 % of the shorter side, at least 2 px) or past it starts the timer, one outside stops it.  A motion
 * that came from a keyboard cursor step leaves the state alone.  `wanted` is the tool's SetAutoPan; tablecells.ts
 * passes its own (its drag sees the motion before the stage does).  True while auto-panning.
 */
export function handleAutoPanning(ev: { clientX: number; clientY: number }, wanted: () => boolean = autoPanWanted): boolean {
  if ((window as unknown as { KiCadKeyboardCursor?: string | null }).KiCadKeyboardCursor) return !!apRaf;
  if (!E.autoPan || E.pan || !wanted()) { stopAutoPanning(); return false; }   // DRAG_PANNING / DRAG_ZOOMING: false
  const r = stage.getBoundingClientRect();
  const [dx, dy] = KiCadCanvas.autoPanDirection(ev.clientX - r.left, ev.clientY - r.top, r.width, r.height);
  apClient = [ev.clientX, ev.clientY]; apWanted = wanted;
  if (!dx && !dy) { stopAutoPanning(); return false; }
  if (!apRaf) apRaf = requestAnimationFrame(autoPanTick);
  return true;
}
/**
 * WX_VIEW_CONTROLS::onTimer in AUTO_PANNING (725-787): auto-pan switched off, the tool done with it, a drag pan
 * started or the window without focus ends it; otherwise the view moves by autoPanStep for each elapsed tick
 * (250 / 60 ms) and the mouse is refreshed, so the item under the cursor follows.
 */
function autoPanTick(t: number): void {
  apRaf = 0;
  const c = apClient;
  if (!c || !E.autoPan || E.pan || !E.kdoc || !apWanted() || (typeof document.hasFocus === "function" && !document.hasFocus())) { apT = 0; return; }
  const r = stage.getBoundingClientRect();
  const [dx, dy] = KiCadCanvas.autoPanStep(c[0] - r.left, c[1] - r.top, r.width, r.height, E.autoPanSpeed || 5);
  if (!dx && !dy) { apT = 0; return; }
  const ticks = apT ? Math.min(12, Math.max(0, t - apT) / (KiCadCanvas.AUTOPAN_TICK_MS as number)) : 1; apT = t;
  apRaf = requestAnimationFrame(autoPanTick);   // m_panTimer.Start(): the next tick (a motion below may stop it)
  E.viewTouched = true; E.panX -= dx * ticks; E.panY -= dy * ticks; breakFollow(); applyView();
  // the pointer may have left the canvas past the border: KiCad's onLeave hands that position to onMotion, and the
  // pan goes on toward it
  E.lastClient = [c[0], c[1]];
  refreshMouse(true);
}

// ---------------------------------------------------------------- wheel
let ctrlHeld = false;
function panBy(dx: number, dy: number, mm: Mm): void {
  E.viewTouched = true; E.panX += dx; E.panY += dy; breakFollow(); applyView(); sendPresence(mm, undefined);
  refreshMouse();
}
function onWheel(ev: WheelEvent): void {
  ev.preventDefault();
  const r = stage.getBoundingClientRect(), unit = ev.deltaMode === 1 ? 33 : ev.deltaMode === 2 ? r.height : 1;
  const dx = ev.deltaX * unit, dy = ev.deltaY * unit, mm = worldMm(ev);
  const s: WheelSettings = Object.assign({}, DEFAULT_WHEEL, E.wheel || {});
  // a pinch arrives as ctrl+wheel with no Ctrl key held: a native zoom gesture (WX_VIEW_CONTROLS::onMagnify)
  // onMagnify zooms about the pointer and never centres, whatever "Center and warp cursor on zoom" says
  if (ev.ctrlKey && !ctrlHeld) { const f = Math.pow(1.01, -dy); zoomBy(f, ev.clientX - r.left, ev.clientY - r.top); noteWheelZoom(f, ev.clientX - r.left, ev.clientY - r.top); requestZoomEnd(); refreshMouse(); return; }
  // wx ControlDown() is Cmd on macOS (the physical Control key is RawControlDown, not a scroll modifier)
  const ctrl = IS_MAC ? ev.metaKey : ev.ctrlKey;
  // "Native gestures": two-finger movement on a touchpad pans (a pixel-precise delta on both axes, or a fraction)
  if (s.touchpadMode === "native" && ev.deltaMode === 0 && !ev.shiftKey && !ctrl && !ev.altKey && (dx !== 0 && dy !== 0 || dy % 1 !== 0 || dx % 1 !== 0)) { panBy(-dx, -dy, mm); return; }
  // wx delivers the vertical and the horizontal wheel axes as separate events (onWheel pans X for one, Y for the
  // other), so a diagonal two-finger scroll pans on both axes
  let vdx = dx;
  if (dx !== 0 && dy !== 0 && !ev.shiftKey) {
    const ah = wheelAction({ deltaX: dx, deltaY: 0, shiftKey: false, ctrlKey: ctrl, altKey: ev.altKey }, s, r.width, r.height);
    if (ah && ah.kind === "pan") panBy(ah.dx, ah.dy, mm);
    vdx = 0;
  }
  const act = wheelAction({ deltaX: vdx, deltaY: dy, shiftKey: ev.shiftKey, ctrlKey: ctrl, altKey: ev.altKey }, s, r.width, r.height);
  if (!act) {                                                                // KiCad forwards multi-modifier scrolls to the tools
    // SCH_SELECTION_TOOL: Shift+Alt+wheel runs ACTIONS::increment on the primary part (field 0), Ctrl+Alt+wheel on the secondary
    const field = ev.shiftKey && ev.altKey && !ctrl ? 0 : ctrl && ev.altKey && !ev.shiftKey ? 1 : -1;
    const inc = CollabTools.sch && CollabTools.sch._ && (CollabTools.sch._ as unknown as { incrementSelection?: (c: unknown, delta: number, field?: number) => unknown }).incrementSelection;
    if (field >= 0 && isSch() && E.tool === "select" && !E.viewOnly && inc && dy !== 0) { try { inc(toolCtx(), dy < 0 ? 1 : -1, field); requestRender(); } catch (e) { console.warn(e); } }
    // PCB_SELECTION_TOOL does the same (EDIT_TOOL::Increment)
    else if (field >= 0 && !isSch() && CollabTools.pcb && E.tool === "select" && !E.viewOnly && dy !== 0) { runModuleAction(dy < 0 ? (field ? "incrementSecondary" : "incrementPrimary") : (field ? "decrementSecondary" : "decrementPrimary")); requestRender(); }
    return;
  }
  if (act.kind === "pan") { panBy(act.dx, act.dy, mm); return; }
  if (!E.zoomController || E.zoomControllerFor !== E.wheel) { E.zoomController = makeZoomController(s, IS_MAC ? "mac" : /Win/.test(navigator.platform || navigator.userAgent || "") ? "win" : "linux", typeof E.zoomControllerSince === "number" ? E.zoomControllerSince : performance.now()); E.zoomControllerFor = E.wheel; }
  // macOS reports a scroll distance rather than notches (wheelDelta 0); elsewhere a notch is 120
  const factor = (E.zoomController as (r: number, d: number, t: number) => number)(act.rotation, IS_MAC ? 0 : 120, performance.now());
  zoomAtPointer(factor, ev, r, s);
}

/**
 * WX_VIEW_CONTROLS::onWheel's zoom: with "Center and warp cursor on zoom" (IsCursorWarpingEnabled) the view first
 * centres on the cursor (CenterOnCursor) and zooms about the centre, and the cursor is warped there.  The browser
 * cannot move the pointer, so the design point under it would jump away from it: the web default is off (the zoom is
 * about the pointer, keeping the cursor on the same design point as KiCad's warp does).  Ticked, the crosshair is
 * drawn at the centre instead, and further notches with the pointer still where it was zoom about the centre again
 * until the pointer moves.
 */
function zoomAtPointer(factor: number, ev: { clientX: number; clientY: number }, r: DOMRect, s: WheelSettings): void {
  if (!s.centerOnZoom) { zoomBy(factor, ev.clientX - r.left, ev.clientY - r.top); noteWheelZoom(factor, ev.clientX - r.left, ev.clientY - r.top); requestZoomEnd(); refreshMouse(); return; }
  const cx = r.width / 2, cy = r.height / 2;
  const warped = E.wheelWarp && E.wheelWarp[0] === ev.clientX && E.wheelWarp[1] === ev.clientY;
  if (!warped) { E.viewTouched = true; E.panX += cx - (ev.clientX - r.left); E.panY += cy - (ev.clientY - r.top); breakFollow(); applyView(); }
  zoomBy(factor, cx, cy); noteWheelZoom(factor, cx, cy); requestZoomEnd();
  E.wheelWarp = [ev.clientX, ev.clientY];
  const at = worldMm({ clientX: r.left + cx, clientY: r.top + cy } as PointerEvent);
  E.lastCursorMm = at; const c = placeCrosshair(at); if (c) store.slice("viewport", { cursor: [c[0]!, c[1]!] });
}

// ---------------------------------------------------------------- right / middle button
type OpenMenu = (ev: PointerEvent) => void;
let openMenu: OpenMenu = () => {};
function startPan(ev: PointerEvent, fromX: number, fromY: number, zoom = false): void {
  E.pan = { x: fromX - E.panX, y: fromY - E.panY };
  // MOUSE_DRAG_ACTION::ZOOM (WX_VIEW_CONTROLS::onMotion): a vertical drag zooms about where it started
  if (zoom) { const r = stage.getBoundingClientRect(); E.pan.zoom = { cx: fromX - r.left, cy: fromY - r.top, lastY: fromY }; }
  stage.classList.add("panning"); E.hoverId = null;
  try { stage.setPointerCapture(ev.pointerId); } catch { /* synthetic pointer */ }
}
/** The last middle-button press, for the double click (wxWidgets' double-click interval, about 500 ms). */
let midDown: { t: number; x: number; y: number } | null = null;
const DBL_CLICK_MS = 500;
function onDownCapture(ev: PointerEvent): void {
  const t = ev.target as Element;
  if (t.closest && (t.closest("#cmtPanel") || t.closest("#signinOverlay") || t.closest("#pcbChip") || t.closest("[data-schtools]"))) return;
  if (ev.button === 1) {
    ev.preventDefault(); ev.stopImmediatePropagation();
    // PCB_SELECTION_TOOL / SCH_SELECTION_TOOL: a middle double click is Zoom to Fit, with Ctrl Zoom to Objects.  Only
    // the selection tools' loops take IsDblClick( BUT_MIDDLE ): in the router, a drawing tool or a move it only pans
    const now = performance.now(), m = midDown; midDown = { t: now, x: ev.clientX, y: ev.clientY };
    if (m && E.tool === "select" && !interactionBusy() && now - m.t < DBL_CLICK_MS && !isPastDragThreshold(ev.clientX - m.x, ev.clientY - m.y)) {
      midDown = null; const hk = E.hotkeys as { runKicadAction?: (id: string) => boolean } | undefined;
      if (hk && hk.runKicadAction) hk.runKicadAction(ev.ctrlKey || ev.metaKey ? "zoomFitObjects" : "zoomFitScreen");
      return;
    }
    if (E.middleDragPan !== false) startPan(ev, ev.clientX, ev.clientY, E.middleDrag === "zoom");   // Preferences > Mouse and Touchpad
    return;
  }
  if (ev.button === 2) {
    ev.preventDefault(); ev.stopImmediatePropagation();
    E.rdown = { x: ev.clientX, y: ev.clientY, t: ev.timeStamp, id: ev.pointerId };
    try { stage.setPointerCapture(ev.pointerId); } catch { /* synthetic pointer */ }
    return;
  }
  // SCH_SELECTION_TOOL: an ERC marker under the cursor is selected (SCH_MARKER_T is always selectable) and the ERC
  // dialog, when open, picks its row (SCH_INSPECTION_TOOL::CrossProbe)
  if (ev.button === 0 && isSch() && E.tool === "select" && !interactionBusy() && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
    const m = markerUnder(worldMm(ev));
    if (m) {
      ev.preventDefault(); ev.stopImmediatePropagation();
      clearAllSelection(false); const hk = E.hooks as { ercSelectMarker?: (m: unknown) => void }; if (hk.ercSelectMarker) hk.ercSelectMarker(m);
      selectionChanged(); return;
    }
  }
  // PCB_SELECTION_TOOL: a DRC marker (PCB_MARKER_T) is selected alone and the DRC dialog, when open, picks its row
  // (DIALOG_DRC::SelectMarker)
  if (ev.button === 0 && !isSch() && E.tool === "select" && !interactionBusy() && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
    const m = markerUnder(worldMm(ev)); const hk = E.hooks as { drcSelectMarker?: (m: unknown) => void };
    if (m && hk.drcSelectMarker && markerWinsAt(worldMm(ev), m as Marker & { layer?: string })) {
      ev.preventDefault(); ev.stopImmediatePropagation();
      clearAllSelection(false); hk.drcSelectMarker(m);
      selectionChanged(); return;
    }
  }
  // a click drops an item that is following the cursor after Move / M
  if (ev.button === 0 && E.drag && E.drag.sticky && finishDrag) {
    ev.preventDefault(); ev.stopImmediatePropagation();
    const g = E.drag; g.sticky = false; finishDrag(ev);
    if (E.drag === g) revertAppDrag();
  }
}
/**
 * A second button pressed or released while another is held is no pointerdown / pointerup in the browser (Pointer
 * Events "chorded buttons"): it arrives as a pointermove whose `button` names the button that changed.  KiCad's
 * WX_VIEW_CONTROLS sees every button on its own, so a middle (or right) drag pans while the left button drags an item,
 * and letting go of the left button there drops the item.
 */
function chordedButton(ev: PointerEvent): boolean {
  if (ev.pointerType !== "mouse" || ev.button < 0) return false;
  const down = (bit: number) => (ev.buttons & bit) !== 0;
  if (ev.button === 1) {
    if (down(4) && !E.pan && E.middleDragPan !== false) startPan(ev, ev.clientX, ev.clientY, E.middleDrag === "zoom");
    else if (!down(4) && E.pan) { E.pan = null; stage.classList.remove("panning"); }
    return true;
  }
  if (ev.button === 2) {
    if (down(2) && !E.pan && !E.rdown) E.rdown = { x: ev.clientX, y: ev.clientY, id: ev.pointerId };
    else if (!down(2)) { if (E.rdown) E.rdown = null; else if (E.pan) { E.pan = null; stage.classList.remove("panning"); } }
    return true;
  }
  if (ev.button === 0 && !down(1) && (E.pan || E.rdown)) {
    // the left button let go while the view pans or drag-zooms: every tool gets its release (the item drops where it
    // is, a box selects), and the pan ends (WX_VIEW_CONTROLS::onButton in DRAG_PANNING / DRAG_ZOOMING: any button up
    // goes back to IDLE; a new middle press is needed to pan again)
    E.pan = null; E.rdown = null; stage.classList.remove("panning");
    if (interactionBusy()) {
      stage.dispatchEvent(new PointerEvent("pointerup", { clientX: ev.clientX, clientY: ev.clientY, button: 0, buttons: ev.buttons, pointerId: ev.pointerId,
        pointerType: "mouse", isPrimary: true, bubbles: true, cancelable: true, shiftKey: ev.shiftKey, ctrlKey: ev.ctrlKey, metaKey: ev.metaKey, altKey: ev.altKey }));
    }
    return true;
  }
  return false;
}
/**
 * The pan is applied here, in the capture phase ahead of every tool's own pointermove, so a move, a drag, a route
 * or a box that is under way sees the view where it now is and keeps its item under the cursor while the view
 * slides (KiCad moves the view under a moving item the same way).
 */
function panMove(ev: PointerEvent): void {
  if (!E.pan || E.pan.zoom) return;
  E.viewTouched = true; E.panX = ev.clientX - E.pan.x; E.panY = ev.clientY - E.pan.y; breakFollow(); applyView();
}
function onMoveCapture(ev: PointerEvent): void {
  if (ev.isTrusted) { pointerOver = true; lastButtons = ev.buttons; }
  if (buttonLost(ev)) { cancelInteraction(); }
  chordedButton(ev);
  // ZOOM_TOOL::Main: in the zoom tool a right drag draws the area too, and zooms out on the release
  if (E.rdown && !E.pan && E.tool === "zoomtool" && !E.zoomRect && isPastDragThreshold(ev.clientX - E.rdown.x, ev.clientY - E.rdown.y, E.rdown.t === undefined ? undefined : ev.timeStamp - E.rdown.t)) {
    const r = E.rdown; E.rdown = null; E.zoomRect = { start: [r.x, r.y], out: true };
  }
  if (E.rdown && !E.pan && E.rightDragPan !== false && isPastDragThreshold(ev.clientX - E.rdown.x, ev.clientY - E.rdown.y, E.rdown.t === undefined ? undefined : ev.timeStamp - E.rdown.t)) { const r = E.rdown; E.rdown = null; startPan(ev, r.x, r.y, E.rightDrag === "zoom"); }
  panMove(ev);
  // m_autoPanEnabled && m_autoPanSettingEnabled: every motion goes through handleAutoPanning
  if (E.autoPan || apRaf) handleAutoPanning(ev);
  queueHover(ev);
}
function onUpCapture(ev: PointerEvent): void {
  if (ev.button === 2 && E.rdown) {
    E.rdown = null; ev.stopImmediatePropagation();
    try { stage.releasePointerCapture(ev.pointerId); } catch { /* not captured */ }
    openMenu(ev); return;
  }
  if (E.pan && (ev.button === 1 || ev.button === 2 || (ev.button === 0 && E.tool === "pan"))) stage.classList.remove("panning");
}

/** Wire the stage.  Capture phase and registered first, so these see every event before the tool modules do. */
export function installGestures(open: OpenMenu): void {
  openMenu = open;
  installTouch();   // fingers first: a drag pans, a pinch zooms, a tap is a click (touch.ts)
  stage.addEventListener("wheel", onWheel, { passive: false });
  // A press on the canvas takes the keyboard back from whatever chrome control had it — a toolbar selector or
  // checkbox, or a panel's text box such as the search panel Ctrl+G focuses — as clicking pcbnew's canvas does
  // (the press is default-prevented further down, so the focus would otherwise stay there and swallow the hotkeys).
  stage.addEventListener("pointerdown", () => {
    const ae = document.activeElement as HTMLElement | null;
    if (!ae || ae === document.body || stage.contains(ae) || ae.closest(".kd-overlay, [role='dialog']")) return;
    if (/^(SELECT|K-SELECT|BUTTON|INPUT|TEXTAREA)$/.test(ae.tagName) || ae.isContentEditable) ae.blur();
  }, true);
  stage.addEventListener("pointerdown", onDownCapture, true);
  // the buttons held, for the pointer moves refreshMouse dispatches
  stage.addEventListener("pointerdown", (ev) => { if (ev.isTrusted) { pointerOver = true; lastButtons = ev.buttons; } }, true);
  window.addEventListener("pointerup", (ev) => { if (ev.isTrusted) lastButtons = ev.buttons; }, true);
  stage.addEventListener("pointermove", onMoveCapture, true);
  stage.addEventListener("pointerup", onUpCapture, true);
  stage.addEventListener("pointercancel", () => { cancelInteraction(); }, true);
  stage.addEventListener("pointerleave", (ev) => { pointerOver = false; if (apRaf) handleAutoPanning(ev); placeCrosshair(null); if (setRollover(null, heldModifiers())) requestRender(); if (E.hoverId) { E.hoverId = null; requestRepaint(); } stage.classList.remove("over-sel"); });
  stage.addEventListener("auxclick", (ev) => ev.preventDefault());           // no autoscroll / paste on a middle click
  stage.addEventListener("mousedown", (ev) => { if (ev.button === 1) ev.preventDefault(); });
  window.addEventListener("blur", () => { ctrlHeld = false; stopAutoPanning(); cancelInteraction(); });
  window.addEventListener("keydown", (ev) => { if (ev.key === "Control") ctrlHeld = true; }, true);
  window.addEventListener("keyup", (ev) => { if (ev.key === "Control") ctrlHeld = false; }, true);
  // Esc while something is being dragged puts it back and nothing else: registered ahead of the tool
  // modules' own capture handlers so every kind of drag is cancelled, and reverted for the peers, the same way.
  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || state.view !== "editor" || E.contextMenuOpen || !interactionBusy()) return;
    const t = ev.target as Element | null; if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
    if (window.KDialogs && window.KDialogs.isOpen()) return;
    // ZOOM_TOOL::selectRegion: cancelInteractive during the drag cancels it and leaves the tool
    const zooming = !!E.zoomRect && E.tool === "zoomtool";
    ev.preventDefault(); ev.stopImmediatePropagation(); cancelInteraction();
    if (zooming) setTool("select");
  }, true);
  watchPixels();
}

/** Keep the canvas backing store on the device pixel grid: exact size where the browser reports it, and a repaint when the DPR changes. */
function watchPixels(): void {
  try {
    new ResizeObserver((entries) => {
      const e = entries[entries.length - 1], box = e && e.devicePixelContentBoxSize && e.devicePixelContentBoxSize[0];
      const next = box && box.inlineSize > 0 && box.blockSize > 0 ? [box.inlineSize, box.blockSize] : null;
      const cur = E.canvasPx as number[] | null;
      if ((next && (!cur || cur[0] !== next[0] || cur[1] !== next[1])) || (!next && cur)) { E.canvasPx = next; requestRender(); }
    }).observe(canvas, { box: "device-pixel-content-box" });
  } catch { E.canvasPx = null; /* no device-pixel-content-box here: sizeCanvas rounds clientSize × DPR */ }
  const onDpr = () => {
    requestRender();
    window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`).addEventListener("change", onDpr, { once: true });
  };
  window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`).addEventListener("change", onDpr, { once: true });
}

/** Tools that work on the selection instead of starting from an empty one. */
const KEEPS_SELECTION = new Set(["select", "pan", "zoomtool", "measure", "comment", "highlight", "follow", "drag", "place", "power", "image"]);
/** The tool is about to change: a drag in flight goes back, and a drawing tool starts with nothing selected (KiCad clears the selection when a tool is activated). */
export function toolChanging(next: string): void {
  if (interactionBusy() || E.pan || E.rdown) cancelInteraction();
  if (E.hoverId) { E.hoverId = null; stage.classList.remove("over-sel"); }
  if (!KEEPS_SELECTION.has(next) && (selectionIds().length || E.selField || E.selPins.length)) clearAllSelection();
}

/** The document is going away: nothing in flight, selected, hovered or armed survives into the next one. */
export function resetInteraction(): void {
  E.selField = null; E.selPins = []; E.fdrag = null; E.pan = null; E.rdown = null; E.zoomRect = null; E.boxSel = null; E.hoverId = null; E.hoverPinned = false;
  stage.classList.remove("panning", "over-sel");
  const p = pcbState(); if (p && p.sel) p.sel.clear();
  const s = schState(); if (s) { s.sel = null; s.hover = null; s.pending = null; }
  if (E.contextMenuOpen || store.get().contextMenu) { E.contextMenuOpen = false; store.set({ contextMenu: null }); }
  if (E.tool !== "select") { try { setTool("select"); } catch (e) { console.warn(e); } }
}

/** After a document change: drop what no longer exists from every selection store and from a drag in flight. */
export function pruneSelection(): void {
  const d = doc(); if (!d) return;
  const sel = E.selection as Set<string>;
  for (const id of [...sel]) if (!d.items.has(id)) sel.delete(id);
  if (E.selected && !d.items.has(E.selected.id)) E.selected = null;
  if (E.selField && !d.items.has(E.selField.id)) E.selField = null;
  if (E.selPins.length) E.selPins = E.selPins.filter((p: { id: string }) => d.items.has(p.id));
  if (E.fdrag && !d.items.has(E.fdrag.id)) E.fdrag = null;
  if (E.hoverId && !d.items.has(E.hoverId)) E.hoverId = null;
  const g = E.drag;
  if (g) {
    const gone = g.group ? g.group.some((m: { fp: { id: string } }) => !d.items.has(m.fp.id)) : !d.items.has(g.fp.id);
    if (gone) {                                                  // someone deleted what is being dragged: stop, keep the rest where it was
      if (g.group) g.group = g.group.filter((m: { fp: { id: string } }) => d.items.has(m.fp.id));
      if (g.group && g.group.length) revertAppDrag();
      else { E.drag = null; dragG.replaceChildren(); if (g.engine && CollabTools.sch && CollabTools.sch.cancelDrag) { try { CollabTools.sch.cancelDrag(toolCtx()); } catch (e) { console.warn(e); } } }
    }
  }
}

/** The active module's tool definition for the current tool, if it is one of the module's. */
export function activeModuleTool(): boolean { const m = activeModule(); return !!(m && m.tools && m.tools.some((t: { id: string }) => t.id === E.tool)); }
