// editor — GENERATED SOURCE MODULE (split from the former static/app.js; static/dist/editor.js is the esbuild output of web/domains/pcb/editor/index.ts — edit these modules, not the bundle).
import { fpName, snapMm, syncItemsFromDoc } from "./doc";
import { NS } from "./dom";
import { sendOp } from "./net";
import { drawSelection, groupExpand, renderProps } from "./selection";
import { E } from "./state";
import { store } from "./appstore";
import { appClipboard, moveOp, publishUndo, redoStack, toolCtx, undoStack, unlockedForEdit } from "./tools";
import { constraintTools } from "./panels/constraints";
import { rulerStrings, snapped45, type RulerUnits } from "./ruler";
import type { ItemSummary } from "./types";
import { toast } from "./util";
import { showPane } from "./panes";

/** Asked first by openSelectionProperties (Table Cell Properties on a cell selection, editor/tablecells.ts). */
export const propertiesHooks: (() => boolean)[] = [];
import { applyView, dragG, fitBox, fitViewBox, docToView, isSch, mmW, mmX0, mmY0, pxPerMm, requestRender, requestRepaint, stage, svgText, worldMm, zoomBy, zoomLimits } from "./view";
import { isPastDragThreshold } from "../tools/drag-threshold";
import { zoomRegion } from "./kicad-input";
/** E: KiCad's "Edit properties" for whatever is selected — a field, the app selection, or a tool module's own selection. */
export function openSelectionProperties() {
  if (!E.kdoc || !window.KDialogs) return false;
  for (const f of propertiesHooks) if (f()) return true;   // a table cell selection: Table Cell Properties
  const ctx = toolCtx();
  // EDIT_TOOL::Properties: a badge-selected constraint edits its value (CONSTRAINT_EDIT_TOOL::TryEditSelectedConstraint)
  if (!isSch() && !E.viewOnly) { const C = constraintTools(); try { if (C && C.tryEditSelectedConstraint(ctx)) return true; } catch (e) { console.warn(e); } }
  // DRAWING_TOOL's loops take PCB_ACTIONS::properties for the item being drawn
  if (!isSch() && CollabTools.pcb && CollabTools.pcb.draftProperties && CollabTools.pcb.draftProperties(ctx)) return true;
  if (!isSch() && CollabTools.pcb && CollabTools.pcb.tunerProperties && CollabTools.pcb.tunerProperties(ctx)) return true;
  // PlaceSymbol / TwoClickPlace pass SCH_ACTIONS::properties on for the item on the cursor
  if (isSch() && CollabTools.sch && CollabTools.sch.carriedProperties && CollabTools.sch.carriedProperties(ctx)) return true;
  if (E.selField) { const it = E.kdoc.items.get(E.selField.id); if (it) { KDialogs!.openField(ctx, it, E.selField.name); return true; } }
  // SCH_EDIT_TOOL::Properties: one pin is promoted to its parent symbol; several pins (Front() an SCH_PIN) open nothing
  if (isSch() && E.selPins.length > 1) return true;
  if (isSch() && E.selPins.length === 1) { const it = E.kdoc.items.get(E.selPins[0].id); if (it) { KDialogs!.openItem(ctx, it); return true; } }
  if (isSch() && KDialogs!.schProperties && KDialogs!.schProperties()) return true;   // SCH_EDIT_TOOL::Properties (web/domains/pcb/dialogs/sch-items.ts)
  if (!isSch() && CollabTools.pcb && CollabTools.pcb.selectedPad && CollabTools.pcb.padProperties) {   // a pad picked on its own: Pad Properties
    const p = CollabTools.pcb.selectedPad(E.kdoc); if (p) { CollabTools.pcb.padProperties(ctx, p.item, p.index); return true; }
  }
  if (!isSch() && CollabTools.pcb && CollabTools.pcb.groupProperties && CollabTools.pcb.groupProperties(ctx)) return true;   // one group: DIALOG_GROUP_PROPERTIES
  const modSel = isSch() ? (CollabTools.sch && CollabTools.sch.state && CollabTools.sch.state.sel) : (CollabTools.pcb && CollabTools.pcb.state && CollabTools.pcb.state.sel);
  // the board module keeps a Set of ids (tracks, vias, graphics, zones), the schematic module one id
  const first = (s: unknown): string | null => (s && typeof s === "object" && typeof (s as Iterable<string>)[Symbol.iterator] === "function" ? (s as Set<string>).values().next().value : s as string | null) || null;
  const id = E.selected ? E.selected.id : (first(modSel) || first(E.selection));
  if (!isSch() && KDialogs!.pcbSelectionDialog) {   // EDIT_TOOL::Properties: only tracks and vias selected opens Track & Via Properties over all of them
    const ids = new Set<string>([...(E.selected ? [E.selected.id] : []), ...((modSel && typeof modSel === "object" ? Array.from(modSel as Set<string>) : [])), ...(E.selection ? Array.from(E.selection as Set<string>) : [])]);
    const items = Array.from(ids).map((i) => E.kdoc!.items.get(i)).filter((x): x is KItem => !!x);
    if (items.length > 1 && KDialogs!.pcbSelectionDialog(ctx, items)) return true;
    // EDIT_TOOL::Properties, selection.Size() > 1 and not only tracks / vias: no dialog, the infobar points at the Properties panel
    if (items.length > 1) {
      toast("Use Properties panel to edit properties common to selected items.", 8000, E.panes.props ? undefined : { text: "Show Properties panel", run: () => showPane("props", true) });
      return true;
    }
  }
  const it = id && E.kdoc.items.get(id);
  if (!it && !isSch() && CollabTools.pcb && CollabTools.pcb.requestSelection) {
    // EDIT_TOOL::Properties with nothing selected: the item under the cursor (a hover selection, not kept)
    const sel = CollabTools.pcb.requestSelection(ctx, { locks: false, rerun: () => { openSelectionProperties(); } });
    if (sel && sel.items.length) KDialogs!.openItem(ctx, sel.items[0]);
    return true;
  }
  if (!it) return false;
  KDialogs!.openItem(ctx, it); return true;
}

export function drawDrag() {
  dragG.replaceChildren();
  if (!E.drag) return;
  if (E.kdoc && !isSch()) return;   // a board shows the footprint itself moving, as pcbnew does: no leader line or library name on top
  const s = pxPerMm(), [x, y] = E.drag.curMm;
  const line = document.createElementNS(NS, "line");
  line.setAttribute("x1", E.drag.fp.x / E.IU); line.setAttribute("y1", E.drag.fp.y / E.IU);
  line.setAttribute("x2", x); line.setAttribute("y2", y);
  line.setAttribute("stroke", "#ffb43a"); line.setAttribute("stroke-dasharray", `${4 / s} ${3 / s}`); line.setAttribute("stroke-width", 1.5 / s);
  dragG.appendChild(line);
  const dot = document.createElementNS(NS, "circle");
  dot.setAttribute("cx", x); dot.setAttribute("cy", y); dot.setAttribute("r", 4 / s);
  dot.setAttribute("fill", "none"); dot.setAttribute("stroke", "#ffb43a"); dot.setAttribute("stroke-width", 1.5 / s);
  dragG.appendChild(dot);
  dragG.appendChild(svgText(x + 6 / s, y - 6 / s, 12 / s, "#ffb43a", isSch() ? fpName(E.drag.fp) : E.drag.fp.lib.split(":").pop()));
}

/** One footprint / symbol of a group drag (E.drag.group): where it started, in internal units. */
type GroupMember = { fp: ItemSummary; ox: number; oy: number };

// ---- measure tool: PCB_VIEWER_TOOLS::MeasureTool with a RULER_ITEM (drawn by overlays.ts, in nm) ----
const toNm = (mm: number[]): [number, number] => [Math.round(mm[0] * 1e6), Math.round(mm[1] * 1e6)];

/** A click (or the press of a drag) sets the origin; the next click, or the release of that drag, freezes the ruler where it is. */
export function measureDown(mm: number[], ev: { clientX: number; clientY: number }): void {
  if (!E.measure || !E.measure.set) { const p = toNm(mm); E.measure = { a: p, b: p, set: true, down: [ev.clientX, ev.clientY] }; requestRepaint(); return; }
  measureStop();
}
export function measureUp(ev: { clientX: number; clientY: number }): void {
  const m = E.measure; if (!m || !m.set || !m.down) return;
  if (Math.hypot(ev.clientX - m.down[0], ev.clientY - m.down[1]) > 3) { measureStop(); return; }   // the mouse-up that ends a drag
  m.down = null;                                                                                  // a click: the ruler now follows the cursor
}
function measureStop(): void { const m = E.measure; if (!m) return; m.set = false; m.down = null; requestRepaint(); }

/** The cursor moved: the end follows it, held to 45° steps with Shift (LEADER_MODE::DEG45). */
export function measureMove(mm: number[], shift: boolean): void {
  const m = E.measure; if (!m || !m.set) return;
  const p = toNm(mm); m.b = shift ? snapped45(m.a, p) : p; requestRepaint();
}

/** Ctrl+C while measuring: the ruler's readout, one value a line (RULER_ITEM::GetDimensionStrings). */
export function measureCopy(): boolean {
  const m = E.measure; if (!m || !m.set) return false;
  const vp = store.get().viewport as { invertX?: boolean; invertY?: boolean }, sch = isSch();   // RULER_ITEM's m_flipX / m_flipY
  appClipboard.set(rulerStrings(m.a, m.b, (E.units === "in" || E.units === "mil" ? E.units : "mm") as RulerUnits, !sch && !!vp.invertX, !sch && !!vp.invertY).join("\n"));
  return true;
}

/** Esc while the ruler follows the cursor drops it (the tool stays). */
export function measureCancel(): boolean { if (!E.measure || !E.measure.set) return false; E.measure = null; requestRepaint(); return true; }

// ZOOM_TOOL::selectRegion: a left (zoom in) or right (zoom out, E.zoomRect.out) drag draws the SELECTION_AREA from the
// drag origin once the press is past the drag threshold (IsDrag); the release zooms
export function drawZoomRect(ev: { clientX: number; clientY: number }) {
  const zr = E.zoomRect;
  if (!zr.a && !isPastDragThreshold(ev.clientX - zr.start[0], ev.clientY - zr.start[1])) return;
  zr.a = worldMm({ clientX: zr.start[0], clientY: zr.start[1] }); zr.b = worldMm(ev); requestRepaint();
}

/**
 * The release (IsMouseUp): a click or a box without width or height does nothing; a left drag makes the box fill the
 * view exactly (scale / ratio), a right drag zooms out by the same ratio (scale * ratio), centred on the box.
 */
export function finishZoomRect(ev: { clientX: number; clientY: number }) {
  const zr = E.zoomRect; E.zoomRect = null; requestRepaint();
  if (!zr || !zr.a) return;   // never became a drag: no area, nothing happens
  // the box as drawn on screen (view mm): a flipped or turned view keeps it the screen's own rectangle
  const a = docToView((zr.a as number[])[0], (zr.a as number[])[1]), bd = worldMm(ev), b = docToView(bd[0], bd[1]), ppm = pxPerMm();
  const r = zoomRegion({ x: a[0], y: a[1], w: b[0] - a[0], h: b[1] - a[1] }, { w: stage.clientWidth / ppm, h: stage.clientHeight / ppm }, !!zr.out);
  if (!r) return;
  const w = Math.abs(b[0] - a[0]), h = Math.abs(b[1] - a[1]);
  if (!zr.out) { fitViewBox([Math.min(a[0], b[0]), Math.min(a[1], b[1]), w, h], 1); return; }
  // VIEW::SetScale( scale * ratio ) then SetCenter( box centre )
  const lim = zoomLimits(), sw = stage.clientWidth, sh = stage.clientHeight, ppm1 = sw / mmW();
  E.zoom = Math.min(lim[1], Math.max(lim[0], E.zoom * r.factor)); E.viewTouched = true;
  E.panX = sw / 2 - (r.center[0] - mmX0()) * ppm1 * E.zoom; E.panY = sh / 2 - (r.center[1] - mmY0()) * ppm1 * E.zoom;
  applyView();
}

export function startGroupDrag(hit: { id: string; fp?: ItemSummary | { id: string; x: number; y: number }; item?: KItem }, mm: [number, number], ev: { pointerId: number }) {
  E.selection = groupExpand(E.selection);
  const its: KItem[] = [...E.selection].map((id) => E.kdoc.items.get(id)).filter(Boolean);
  const fp = hit.fp || { id: hit.id, x: Math.round(KiCadCanvas.atOf(hit.item!.node)[0] * E.IU), y: Math.round(KiCadCanvas.atOf(hit.item!.node)[1] * E.IU) };
  if (isSch() && CollabTools.sch && CollabTools.sch.beginDrag) {
    let d: unknown = null; try { d = CollabTools.sch.beginDrag(toolCtx(), its, mm, true); } catch (e) { d = null; }
    if (d) { E.drag = { fp, engine: true, clickId: hit.id, startMm: mm, curMm: [fp.x / E.IU, fp.y / E.IU], moved: false, wires: [] }; stage.setPointerCapture(ev.pointerId); return; }
  }
  // board: tracks, vias, graphics, text or zones in the selection — the module moves everything together
  if (!isSch() && its.some((it) => it.kind !== "footprint") && CollabTools.pcb && CollabTools.pcb.beginMove) {
    try { if (CollabTools.pcb.beginMove(toolCtx(), mm, false)) stage.setPointerCapture(ev.pointerId); } catch (e) { console.warn(e); }
    return;
  }
  // board (or a schematic module without group support): move the footprints together
  const free = new Set(unlockedForEdit(its.map((it) => it.id)));
  const members = its.filter((it) => !free || free.has(it.id)).filter((it) => it.kind === "footprint" || it.kind === "symbol").map((it) => { const f = E.items.find((q: ItemSummary) => q.id === it.id); return f ? { fp: f, ox: f.x, oy: f.y } : null; }).filter(Boolean);
  if (!members.length) return;
  E.drag = { fp, group: members, clickId: hit.id, startMm: mm, grab: snapMm(mm), curMm: [fp.x / E.IU, fp.y / E.IU], moved: false, last: [0, 0] };
  stage.setPointerCapture(ev.pointerId);
}

/** A plain click (no drag) on one item of a multi-selection selects that item alone, as in KiCad. */
export function collapseSelectionTo(id: string) {
  if (!id || !E.kdoc || !E.kdoc.items.has(id) || E.selection.size < 2) return;
  const keep = groupExpand([id]); if (keep.size === E.selection.size) return;
  toolCtx().setSelection(keep);
}

export function moveGroupDrag(mm: [number, number], mods?: { shiftKey?: boolean } | null) {
  let t = snapMm(mm);
  // smart guides (tools/smart-guides.ts): the group lines up with its neighbours as one box
  if (!isSch() && CollabTools.pcb && CollabTools.pcb.smartDragFrame) {
    try { const g = CollabTools.pcb.smartDragFrame(toolCtx(), (E.drag.group as GroupMember[]).map((m) => m.fp.id), E.drag.grab, [E.drag.last[0] / E.IU, E.drag.last[1] / E.IU], mm, t, mods || null, () => !!E.drag); t = [g[0], g[1]]; } catch (e) { console.warn(e); }
  } const dx = Math.round((t[0] - E.drag.grab[0]) * E.IU), dy = Math.round((t[1] - E.drag.grab[1]) * E.IU);
  if (dx === E.drag.last[0] && dy === E.drag.last[1]) return; E.drag.last = [dx, dy]; E.drag.moved = true;
  for (const m of E.drag.group as GroupMember[]) { const nx = m.ox + dx, ny = m.oy + dy; KiCadCanvas.applyChange(E.kdoc, moveOp(m.fp, nx, ny), E.IU); m.fp.x = nx; m.fp.y = ny; }
  requestRender();
  const now = Date.now(); if (now - E.lastLiveMove > 150) { E.lastLiveMove = now; sendOp(E.drag.group.map((m: GroupMember) => moveOp({ id: m.fp.id, x: m.ox, y: m.oy }, m.fp.x, m.fp.y)), true); }
}

export function finishGroupDrag() {
  const g = E.drag; E.drag = null; dragG.replaceChildren(); if (!g.moved) collapseSelectionTo(g.clickId); if (!g.moved || (!g.last[0] && !g.last[1])) return;
  const changes: KChange[] = g.group.map((m: GroupMember) => moveOp({ id: m.fp.id, x: m.ox, y: m.oy }, m.fp.x, m.fp.y));
  const inverse: KChange[] = g.group.map((m: GroupMember) => moveOp({ id: m.fp.id, x: m.fp.x, y: m.fp.y }, m.ox, m.oy));
  // our copy must end where we say it ends: a peer's move of the same footprint that arrived mid-drag would otherwise stay on screen here
  if (E.kdoc) for (const c of changes) KiCadCanvas.applyChange(E.kdoc, c, E.IU);
  sendOp(changes);
  undoStack.push({ label: "move", changes, inverse }); redoStack.length = 0; publishUndo();
  if (E.kdoc) syncItemsFromDoc(); drawSelection(); renderProps(); requestRender();
}
