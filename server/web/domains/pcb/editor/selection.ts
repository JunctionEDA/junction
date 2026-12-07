// editor — GENERATED SOURCE MODULE (split from the former static/app.js; static/dist/editor.js is the esbuild output of web/domains/pcb/editor/index.ts — edit these modules, not the bundle).
import { setStatusBar, store } from "./appstore";
import { fpName, renderObjects } from "./doc";
import { $, NS } from "./dom";
import { sendOp } from "./net";
import { editorId } from "./panes";
import { E } from "./state";
import { screenBoxQuad, screenLeftToRight } from "./viewturn";
import { isPastDragThreshold } from "../tools/drag-threshold";
import { activeModule, deleteSelected, moveOp, rotateSelected, toolCtx } from "./tools";
import { esc } from "./util";

/** Called by clearSelection: selections kept outside E (the table cell selection, editor/tablecells.ts). */
export const clearHooks: (() => void)[] = [];
/** GENERAL_COLLECTOR's accuracy (collectors.h: 5 px): one hit tolerance for a board click, the hover selection
 *  R / F / M / Del use and the Clarify Selection candidates, so a point is a hit for all of them or for none. */
export const HIT_PX = 5;
import type { BoxSel, ItemSummary, SheetEntry } from "./types";
import { dragG, isSch, pxPerMm, requestRender, requestRepaint, selG, svgText } from "./view";
/** Board groups: a member drags/deletes with its whole group (KiCad's default). */
export function groupExpand(ids: Iterable<string>) { const m = isSch() ? CollabTools.sch : CollabTools.pcb; if (!E.kdoc || !m || !m.expandGroups) return new Set(ids); try { return new Set(m.expandGroups(E.kdoc, [...ids])); } catch (e) { return new Set(ids); } }




export function selectedSet() { const s = new Set<string>(E.selection); if (E.selected) s.add(E.selected.id); return s.size ? s : null; }

   // a selected symbol / footprint field {id, name} and its drag {id, name, startMm, orig, moved}
export function clearSelection() {
  E.selection.clear(); E.selected = null; E.selField = null; E.selFields = []; E.selPins = []; for (const f of clearHooks) f();   // a table cell selection too
  if (CollabTools.sch && CollabTools.sch.select) CollabTools.sch.select(null);
  const pcb = CollabTools.pcb && CollabTools.pcb.state; if (pcb && pcb.sel) pcb.sel.clear(); if (pcb) pcb.padSel = null;   // the board module's own picks (tracks, vias, graphics) clear with everything else
}

/** World-space delta → the field's own coordinate frame (schematic fields are absolute; footprint fields ride the footprint's rotation/scale). */
export function fieldLocalDelta(item: KItem, dx: number, dy: number) {
  if (isSch() || item.kind !== "footprint") return [dx, dy];
  const [, , frot] = KiCadCanvas.atOf(item.node); const tr = KiCadCanvas.kid(item.node, "transform"), sc = tr && KiCadCanvas.kid(tr, "scale");
  const sx = sc ? KiCadCanvas.num(sc[1], 1) || 1 : 1, sy = sc ? KiCadCanvas.num(sc[2], 1) || 1 : 1;
  const r = frot * Math.PI / 180, c = Math.cos(r), sn = Math.sin(r);
  return [(dx * c - dy * sn) / sx, (dx * sn + dy * c) / sy];
}

/** Every schematic field selected on its own: E.selField and the ones Shift / Ctrl+click added (SCH_FIELD items in a SELECTION). */
export function selectedFields(): { id: string; name: string }[] {
  const f = E.selField as { id: string; name: string } | null; if (!f) return [];
  const out = [f];
  for (const g of (E.selFields || []) as { id: string; name: string }[]) if (!out.some((h) => h.id === g.id && h.name === g.name) && (!E.kdoc || E.kdoc.items.has(g.id))) out.push(g);
  return out;
}
/** selectPoint for a field with Shift (add), Ctrl (toggle) or Ctrl+Shift (remove) while only fields are selected. */
export function pickField(f: { id: string; name: string }, mode: "add" | "toggle" | "remove"): void {
  const all = selectedFields(), i = all.findIndex((g) => g.id === f.id && g.name === f.name);
  let next = all;
  if (mode === "add") { if (i < 0) next = [...all, f]; }
  else if (mode === "remove") { if (i >= 0) next = all.filter((_g, j) => j !== i); }
  else next = i >= 0 ? all.filter((_g, j) => j !== i) : [...all, f];
  E.selField = next.length ? next[next.length - 1] : null; E.selFields = next.slice(0, -1);
}
/** The other selected fields a field drag carries along: their positions before the drag. */
export function fieldDragMore(main: { id: string; name: string }): { id: string; name: string; orig: number[]; origAt: SNode }[] {
  const out: { id: string; name: string; orig: number[]; origAt: SNode }[] = []; if (!E.kdoc) return out;
  for (const f of selectedFields()) {
    if (f.id === main.id && f.name === main.name) continue;
    const it = E.kdoc.items.get(f.id), pn = it && fieldOf(it, f.name), at = pn && KiCadCanvas.kid(pn, "at");
    if (at) out.push({ id: f.id, name: f.name, orig: [KiCadCanvas.num(at[1]), KiCadCanvas.num(at[2])], origAt: at.slice() as SNode });
  }
  return out;
}
export function fieldOf(item: Pick<KItem, "node">, name: string) { return window.KDialogs && KDialogs!._ ? (KDialogs!._.fieldNode as (node: SNode, name: string) => SNode | null)(item.node, name) : null; }

// KiCad's selection filter categories for an item kind.
export function filterKey(kind: string, it?: KItem | null) {
  // SCH_SELECTION_TOOL::itemPassesFilter: sheets go with symbols, junctions with wires, tables with text; only the
  // local, global and hierarchical labels are "labels" (a directive label, a bus entry, a no-connect are "other")
  if (isSch()) return (kind === "symbol" || kind === "sheet") ? "symbols" : (kind === "wire" || kind === "bus" || kind === "junction") ? "wires" : (kind === "label" || kind === "global_label" || kind === "hierarchical_label") ? "labels" : kind === "image" ? "images" : (kind === "text" || kind === "text_box" || kind === "table") ? "text" : kind === "rule_area" ? "ruleAreas" : /^(rectangle|circle|arc|polyline|bezier|ellipse|ellipse_arc)$/.test(kind) ? "graphics" : "other";
  return kind === "footprint" ? "footprints" : (kind === "segment" || kind === "arc") ? "tracks" : kind === "via" ? "vias" : kind === "zone" ? (it && it.node && KiCadCanvas.kid(it.node, "keepout") ? "keepouts" : "zones") : kind === "dimension" ? "dimensions" : (kind === "gr_text" || kind === "gr_text_box") ? "text" : /^gr_|image|table/.test(kind) ? "graphics" : "other";
}

/** (locked yes) — or the bare `locked` token of older files — on an item's node. */
export function itemLocked(it: KItem | null | undefined) { const n = it && it.node; if (!n) return false; const l = KiCadCanvas.kid(n, "locked"); return l ? KiCadCanvas.str(l[1]) !== "no" : n.indexOf("locked") > 0; }

/** The selection filter's verdict on an item kind; with the item itself also "Locked items" and Rule Areas (a keepout zone). */
export function filterAllows(kind: string, it?: KItem | null) { const f = selFilter(); if (it && f.lockedItems === false && itemLocked(it)) return false; if (it && !schSelectable(it)) return false; const k = filterKey(kind, it); return f[k] !== false; }
/** SCH_SELECTION_TOOL::Selectable: a directive label (and a rule area that only carries them) while directive labels are hidden is not. */
export function schSelectable(it: KItem): boolean {
  if (!isSch() || !E.kdoc || !E.renderOpts || E.renderOpts.showDirectiveLabels !== false) return true;
  const m = CollabTools.sch as unknown as { _?: { selectableItem?: (d: KDoc, it: KItem) => boolean } } | undefined;
  try { return !(m && m._ && m._.selectableItem) || m._.selectableItem(E.kdoc, it); } catch (e) { return true; }
}
/** One collected candidate of a schematic click (sch-tools guess.ts): an item, a symbol's pin or a symbol's field. */
export interface SchCand { key: string; kind: "item" | "pin" | "field"; item: KItem; pin?: { number: string }; field?: string }
/**
 * SCH_SELECTION_TOOL::CollectHits + narrowSelection at a point: the candidates GuessSelectionCandidates leaves (the
 * closest first), how many the collector held before the filter, and the filter categories that rejected them all.
 * `itemsOnly` scans document items alone (RequestSelection( MovableItems ): no pins), `skip` leaves the heuristics out.
 */
export function schCands(mm: readonly number[], opts?: { skip?: boolean; itemsOnly?: boolean }): { cands: SchCand[]; pre: number; rejected: string[] } {
  const none = { cands: [] as SchCand[], pre: 0, rejected: [] as string[] };
  const m = CollabTools.sch as unknown as { _?: { clickCandidates?: (c: unknown, mm: number[], skip?: boolean, itemsOnly?: boolean) => { cands: SchCand[]; pre: number; rejected: string[] } } } | undefined;
  if (!isSch() || !E.kdoc || !m || !m._ || !m._.clickCandidates) return none;
  try { return m._.clickCandidates(toolCtx(), [mm[0], mm[1]], !!(opts && opts.skip), !!(opts && opts.itemsOnly)); } catch (e) { console.warn(e); return none; }
}
/** The one candidate a click at mm picks first (the closest after the heuristics), or null. */
export function schWinner(mm: readonly number[], itemsOnly?: boolean): SchCand | null { return schCands(mm, { itemsOnly }).cands[0] || null; }
// the collector asks the Selection Filter here: the rejecting category's key, "-" for an item the Objects pane hides
E.schCandRejects = (kind: "item" | "pin" | "field", it: KItem): string | null => {
  const f = selFilter() as Record<string, boolean>;
  if (it && f.lockedItems === false && itemLocked(it)) return "lockedItems";
  if (kind === "pin") return f.pins === false ? "pins" : null;
  if (kind === "field") return f.text === false ? "text" : null;
  const k = filterKey(it.kind, it); if (f[k] === false) return k;
  return E.pickAllowed && !E.pickAllowed(it) ? "-" : null;
};

/** Hit-test options: hidden layers never count and the active layer's side is preferred (KiCad's candidate rules). */
export function hitOpts() { return { hidden: E.hiddenLayers, side: !isSch() && E.activeLayer && /^B\./.test(E.activeLayer) ? "B" : "F" }; }

   // {id, onGeom} of the latest nearestFootprint() call
/** hitAny's scan: document items only (a hover selection for Move / Rotate / Delete never takes a pin or a field). */
let nearestItemsOnly = false;
export function nearestFootprint(x: number, y: number, radiusMm: number): ItemSummary | SheetEntry | null {
  if (E.kdoc && isSch()) {
    // the symbol or sheet the click's collector leaves first (SCH_SYMBOL::HitTest: the body box grown by threshold / 2)
    const c = schWinner([x, y], nearestItemsOnly), it = c && c.kind === "item" && (c.item.kind === "symbol" || c.item.kind === "sheet") ? c.item : null;
    E.lastFpHit = it ? { id: it.id, onGeom: true } : null;
    return it ? E.items.find((f2: ItemSummary) => f2.id === it.id) || E.sheets.find((sh: SheetEntry) => sh.id === it.id) || null : null;
  }
  if (E.kdoc) { const f = selFilter(); if ((isSch() && f.symbols === false) || (!isSch() && f.footprints === false)) return null; E.lastFpHit = KiCadCanvas.hitTestDetail(E.kdoc, x, y, Math.min(radiusMm, (isSch() ? 3 : HIT_PX) / Math.max(1, pxPerMm())) /* KiCad's hit accuracy: GENERAL_COLLECTOR's 5 px on a board */, hitOpts()); const id = E.lastFpHit ? E.lastFpHit.id : null; const hitIt = id ? E.kdoc.items.get(id) : null; if (hitIt && !filterAllows(hitIt.kind, hitIt)) return null; return id ? E.items.find((f2: ItemSummary) => f2.id === id) || E.sheets.find((sh: SheetEntry) => sh.id === id) /* a hierarchical sheet is picked like a symbol */ || null : null; }
  let best: ItemSummary | null = null, bestD = radiusMm;
  for (const fp of E.items) { const d = Math.hypot(fp.x / E.IU - x, fp.y / E.IU - y); if (d < bestD) { best = fp; bestD = d; } }
  return best;
}

/**
 * `full`: the selection may have changed, so the document pass is redone.  A view change (pan, zoom) only repaints: the
 * cached pass is reused, shifted or scaled, while the selection it was drawn with is the same (paint.ts checks).
 */
export function drawSelection(full = true) {
  selG.replaceChildren();
  if (!E.selected) return;
  if (E.kdoc) { if (full) requestRender(); else requestRepaint(); return; }   // the renderer draws KiCad's selection halo around the item itself
  const s = pxPerMm(), x = E.selected.x / E.IU, y = E.selected.y / E.IU;
  const ring = document.createElementNS(NS, "circle");
  ring.setAttribute("cx", x); ring.setAttribute("cy", y); ring.setAttribute("r", 10 / s);
  ring.setAttribute("fill", "none"); ring.setAttribute("stroke", "#ffb43a");
  ring.setAttribute("stroke-width", 2.5 / s); ring.setAttribute("stroke-dasharray", `${5 / s} ${3 / s}`);
  selG.appendChild(ring);
  selG.appendChild(svgText(x + 12 / s, y - 12 / s, 12 / s, "#ffb43a", isSch() ? fpName(E.selected) : `${E.selected.lib.split(":").pop()} (${Math.round(E.selected.rot || 0)}°)`));
}


// ---- panels ----
// The docked panes are React (server/web/shared/components/panes); app.js publishes what they show.
/** Publish the selection; bumping its version makes the Properties island redraw (props.js). */
export function renderProps() {
  const v = store.get().selection.version + 1;
  store.set({ selection: { ids: Array.from(selectedSet() || []), primary: E.selected ? Object.assign({}, E.selected) : null, field: E.selField ? { id: E.selField.id, name: E.selField.name } : null, version: v } });
}

/** The Properties pane's imperative island: props.js draws into the pane's div (window.CollabApp.renderProps). */
export function renderPropsInto(el: HTMLElement | null) {
  if (!el) return;
  const $ = (sel: string) => el.querySelector(sel) as HTMLInputElement;
  if (E.kdoc && CollabTools.props && CollabTools.props.render) { try { CollabTools.props.render(el, E.selected || (E.selField ? { id: E.selField.id } : null), toolCtx()); return; } catch (e) { console.warn(e); } }
  if (!E.selected) { el.innerHTML = `<p class="note">Select a footprint on the board to see its properties.</p>`; return; }
  const ro = E.viewOnly ? "disabled" : "";
  if (isSch()) {
    el.innerHTML = `<div class="kv">
      <label>Reference</label><div class="ro">${esc(E.selected.ref || "")}</div>
      <label>Value</label><div class="ro">${esc(E.selected.value || "")}</div>
      <label>Symbol</label><div class="ro" title="${esc(E.selected.lib)}">${esc(E.selected.lib)}</div>
      <label>X (mm)</label><input id="pX" type="number" step="0.01" value="${(E.selected.x / E.IU).toFixed(2)}" ${ro}>
      <label>Y (mm)</label><input id="pY" type="number" step="0.01" value="${(E.selected.y / E.IU).toFixed(2)}" ${ro}>
      <label>Rotation</label><div class="ro">${Math.round(E.selected.rot || 0)}°</div>
      <label>UUID</label><div class="ro muted">${esc(E.selected.id)}</div></div>
      <div class="actions"><button class="btn sm danger" id="pDelBtn" ${ro}>Delete</button></div>`;
    if (E.viewOnly) return;
    const commitPos = () => {
      const nx = Math.round(parseFloat($("#pX").value) * E.IU), ny = Math.round(parseFloat($("#pY").value) * E.IU);
      if (isNaN(nx) || isNaN(ny) || (nx === E.selected.x && ny === E.selected.y)) return;
      sendOp([moveOp(E.selected, nx, ny)]); E.selected.x = nx; E.selected.y = ny; drawSelection();
    };
    $("#pX").onchange = commitPos; $("#pY").onchange = commitPos; $("#pDelBtn").onclick = deleteSelected;
    return;
  }
  el.innerHTML = `<div class="kv">
    <label>Footprint</label><div class="ro" title="${esc(E.selected.lib)}">${esc(E.selected.lib)}</div>
    <label>X (mm)</label><input id="pX" type="number" step="0.01" value="${(E.selected.x / E.IU).toFixed(3)}" ${ro}>
    <label>Y (mm)</label><input id="pY" type="number" step="0.01" value="${(E.selected.y / E.IU).toFixed(3)}" ${ro}>
    <label>Rotation</label><input id="pRot" type="number" step="1" value="${Math.round(E.selected.rot || 0)}" ${ro}>
    <label>UUID</label><div class="ro muted">${esc(E.selected.id)}</div></div>
    <div class="actions"><button class="btn sm" id="pRotBtn" ${ro}>Rotate 90°</button><button class="btn sm danger" id="pDelBtn" ${ro}>Delete</button></div>`;
  if (E.viewOnly) return;
  const commitPos = () => {
    const nx = Math.round(parseFloat($("#pX").value) * E.IU), ny = Math.round(parseFloat($("#pY").value) * E.IU);
    if (isNaN(nx) || isNaN(ny) || (nx === E.selected.x && ny === E.selected.y)) return;
    sendOp([moveOp(E.selected, nx, ny)]); E.selected.x = nx; E.selected.y = ny; drawSelection();
  };
  $("#pX").onchange = commitPos; $("#pY").onchange = commitPos;
  $("#pRot").onchange = () => {
    const after = ((parseFloat($("#pRot").value) % 360) + 360) % 360, before = E.selected.rot || 0;
    if (isNaN(after) || after === before) return;
    sendOp([{ id: E.selected.id, typeName: E.ITEM_TYPE, kind: "MODIFIED", properties: [{ name: "Orientation", before: { type: "double", v: before }, after: { type: "double", v: after } }] }]);
    E.selected.rot = after; drawSelection();
  };
  $("#pRotBtn").onclick = rotateSelected; $("#pDelBtn").onclick = deleteSelected;
}

// Selection filter (panel_*selection_filter_base): per editor, a category is enabled unless set false.
export const FILTER_KEYS: Record<"sch" | "pcb", string[]> = { sch: ["symbols", "pins", "wires", "labels", "graphics", "images", "text", "other", "ruleAreas"], pcb: ["footprints", "text", "tracks", "vias", "pads", "graphics", "zones", "keepouts", "dimensions", "gridItems", "points", "other"] };

// Remembered per editor (kui.filter.<editor>), as KiCad keeps it in the project's local settings.
export const filters = (() => { const out: Record<string, Record<string, boolean>> = {}; for (const ed of ["sch", "pcb"]) { try { const v = JSON.parse(localStorage.getItem("kui.filter." + ed) || "null"); if (v && typeof v === "object") out[ed] = v; } catch (e) { /* no storage */ } } return out; })();

/** The schematic's "Locked items" box is off until ticked (SCH_SELECTION_FILTER_OPTIONS: lockedItems = false). */
export function selFilter(): Record<string, boolean> { const ed = editorId(), f = filters[ed] || {}; return ed === "sch" && f.lockedItems === undefined ? Object.assign({ lockedItems: false }, f) : f; }

export function setFilter(key: string, on?: unknown) {
  const ed = editorId(); const f = filters[ed] = filters[ed] || {};
  if (key === "all") { for (const k of FILTER_KEYS[ed]) f[k] = !!on; }
  else if (key.startsWith("only:")) { for (const k of FILTER_KEYS[ed]) f[k] = k === key.slice(5); }   // the right-click "Only …" entry
  else f[key] = !!on;
  try { localStorage.setItem("kui.filter." + ed, JSON.stringify(f)); } catch (e) { /* no storage */ }
  store.set({ filter: Object.assign({}, selFilter()) });
  // the filter decides what the next pick takes; what is selected stays (PANEL_SELECTION_FILTER and
  // PANEL_SCH_SELECTION_FILTER::OnFilterChanged only store the options)
}

// ---- multi-selection: box / lasso, group move, group delete ----
export function hitAny(mm: [number, number], preferNoConnect = false): { id: string; kind: string; fp?: ItemSummary | SheetEntry; item?: KItem } | null {
  nearestItemsOnly = true; let fp: ItemSummary | SheetEntry | null; try { fp = nearestFootprint(mm[0], mm[1], 5 / Math.max(1, E.zoom * 0.6)); } finally { nearestItemsOnly = false; }
  if (fp && !preferNoConnect) return { id: fp.id, kind: isSch() ? "symbol" : "footprint", fp };
  const m = activeModule(); const pick = m && m._ && (m._.pickNonSymbol as ((ctx: ToolCtx, mm: [number, number], itemsOnly?: boolean) => KItem | null) | undefined);
  if (pick) { try { const it = pick(toolCtx(), mm, true); if (it && (!fp || it.kind === "no_connect") && filterAllows(it.kind, it)) return { id: it.id, kind: it.kind, item: it }; } catch (e) { /* module without pick */ } }
  return fp ? { id: fp.id, kind: isSch() ? "symbol" : "footprint", fp } : null;
}

export function itemBoxCentre(it: KItem) { const b = it.bbox; return b ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : null; }

export function pointInPoly(p: readonly number[], poly: readonly (readonly number[])[]) { let inside = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const a = poly[i], b = poly[j]; if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside; } return inside; }

/** The box / lasso is a SELECTION_AREA painted on the canvas (overlays.ts). */
export function drawBoxSel() { requestRepaint(); }

// KiCad: dragging left-to-right selects what the box encloses, right-to-left what it touches; the lasso takes what it contains.
/** PCB_SELECTION_TOOL::FilterCollectorForHierarchy: with a board group entered, items outside it are dropped (in place). */
export function scopeToEnteredGroup(items: KItem[]): void {
  if (isSch() && E.kdoc) {   // SCH_SELECTION_TOOL::FilterCollectorForHierarchy: SCH_GROUP::WithinScope( item, m_enteredGroup )
    const sm = CollabTools.sch as unknown as { enteredGroupId?: () => string | null } | undefined, g = sm && sm.enteredGroupId ? sm.enteredGroupId() : null;
    const top = g ? E.kdoc.items.get(g) : null; if (!top) return;
    const inside = new Set<string>(), walk = (it: KItem) => { for (const id of (KiCadCanvas.groupMemberIds as (n: SNode) => string[])(it.node)) { if (inside.has(id)) continue; inside.add(id); const m = E.kdoc.items.get(id); if (m && m.kind === "group") walk(m); } };
    walk(top);
    for (let i = items.length - 1; i >= 0; i--) if (!inside.has(items[i].id)) items.splice(i, 1);
    return;
  }
  const pcb = !isSch() && CollabTools.pcb; if (!pcb || !pcb.withinEnteredGroup || !E.kdoc) return;
  let keep: Set<string>; try { keep = new Set(pcb.withinEnteredGroup(E.kdoc, items.map((it) => it.id))); } catch (e) { console.warn(e); return; }
  for (let i = items.length - 1; i >= 0; i--) if (!keep.has(items[i].id)) items.splice(i, 1);
}
/** A selection area on the board: a box [x0, y0, x1, y1] or a polygon, taking what it contains or what it touches. */
export interface BoardArea { box?: [number, number, number, number]; poly?: number[][]; contained: boolean }
type AreaApi = { collectMultiple?: (d: KDoc, area: BoardArea, o: { hidden: Set<string>; filter: Record<string, boolean>; selectable: (it: KItem) => boolean }) => string[]; boxContains?: (sx: number, ex: number, mirrored?: boolean) => boolean; lassoContains?: (poly: number[][], mirrored?: boolean) => boolean };
const areaApi = (): AreaApi | null => (window as unknown as { PcbTools?: AreaApi }).PcbTools || null;
const boardFlipped = (): boolean => !!(E.renderOpts && E.renderOpts.flip);
/**
 * PCB_SELECTION_TOOL::CollectMultiple (pcb-tools box-select.ts): the candidates of an area as ids — items, a
 * footprint's field on its own as "fp@field:Name", and pads as "fp#index" when nothing else was taken.  Only what is
 * Selectable (visible) and passes the Selection Filter; groups whole; nothing outside an entered group.
 */
export function boardAreaIds(area: BoardArea): string[] {
  const P = areaApi(); if (!P || !P.collectMultiple || !E.kdoc || isSch()) return [];
  try { return P.collectMultiple(E.kdoc, area, { hidden: E.hiddenLayers, filter: selFilter(), selectable: (it: KItem) => !(E.objectHidden && E.objectHidden(it)) }); } catch (e) { console.warn(e); return []; }
}
/** DragSelectionArea: a box drawn left to right takes what it encloses, right to left what it touches — turned round in the flipped view. */
export function boxArea(start: number[], cur: number[]): BoardArea {
  const quad = screenBoxQuad(start, cur);
  if (quad) return { poly: quad, contained: screenLeftToRight(start, cur) };   // a turned view: the screen's rectangle, turned in the design
  const P = areaApi(), contained = P && P.boxContains ? P.boxContains(start[0], cur[0], boardFlipped()) : cur[0] >= start[0];
  return { box: [Math.min(start[0], cur[0]), Math.min(start[1], cur[1]), Math.max(start[0], cur[0]), Math.max(start[1], cur[1])], contained };
}
/** PCB_SELECTION_TOOL::CollectMultiple over a box (start → cur): the items it takes (pads and fields on their own left out). */
export function boxedBoardItems(start: number[], cur: number[]): KItem[] {
  const out: KItem[] = []; if (!E.kdoc || isSch()) return out;
  for (const id of boardAreaIds(boxArea(start, cur))) { const it = id.includes("#") || id.includes("@field:") ? null : E.kdoc.items.get(id); if (it) out.push(it); }
  return out;
}
/** SHAPE_LINE_CHAIN::Area( false ) of the closed lasso: positive when it is drawn clockwise on screen (INSIDE_LASSO). */
export function lassoSigned(pts: readonly (readonly number[])[]): number { let a = 0; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j][0] + pts[i][0]) * (pts[j][1] - pts[i][1]); return -a * 0.5; }
/**
 * PCB_SELECTION_TOOL::SelectMultiple on the board: the area's candidates replace the selection, join it (Shift, or a
 * kept selection), toggle in it (Ctrl) or leave it (Ctrl+Shift).  Items go to the editor's set, pads to the board
 * module's pad selection, fields to the field selection.
 */
export function applyBoardArea(ids: string[], b: { add?: boolean; mode?: string | null }): void {
  if (!E.kdoc) return;
  const ps = CollabTools.pcb && (CollabTools.pcb.state as unknown as { sel: Set<string>; padSel?: string | null; padAlso?: { anchor: string; keys: string[] } | null });
  const fkey = (f: { id: string; name: string }) => `${f.id}@field:${f.name}`;
  const cur = new Set<string>(E.selection); if (E.selected) cur.add(E.selected.id);
  if (ps) { for (const id of ps.sel) cur.add(id); if (ps.padSel) { cur.add(ps.padSel); if (ps.padAlso && ps.padAlso.anchor === ps.padSel) for (const k of ps.padAlso.keys) cur.add(k); } }
  for (const f of selectedFields()) cur.add(fkey(f));
  let next: Set<string>;
  if (b.mode === "remove") { next = cur; for (const id of ids) next.delete(id); }
  else if (b.mode === "toggle") { next = cur; for (const id of ids) { if (next.has(id)) next.delete(id); else next.add(id); } }
  else { next = b.add ? cur : new Set<string>(); for (const id of ids) next.add(id); }
  const items: string[] = [], pads: string[] = [], fields: { id: string; name: string }[] = [];
  for (const id of next) {
    const fi = id.indexOf("@field:");
    if (fi > 0) { if (E.kdoc.items.has(id.slice(0, fi))) fields.push({ id: id.slice(0, fi), name: id.slice(fi + 7) }); }
    else if (id.includes("#")) { if (E.kdoc.items.has(id.slice(0, id.lastIndexOf("#")))) pads.push(id); }
    else if (E.kdoc.items.has(id)) items.push(id);
  }
  const keep = E.selected && items.includes(E.selected.id) ? E.selected : null;
  E.selPins = []; E.selection = b.mode === "remove" || b.mode === "toggle" ? new Set(items) : groupExpand(items);
  if (ps) { ps.sel.clear(); ps.padSel = pads.length ? pads[pads.length - 1] : null; ps.padAlso = pads.length > 1 ? { anchor: pads[pads.length - 1], keys: pads.slice(0, -1) } : null; }
  E.selField = fields.length ? fields[fields.length - 1] : null; E.selFields = fields.slice(0, -1);
  const prim = ids.map((id) => E.items.find((f: ItemSummary) => f.id === id)).find((f) => f && E.selection.has(f.id));
  E.selected = prim || keep || E.items.find((f: ItemSummary) => E.selection.has(f.id)) || null;
  drawSelection(); renderProps(); renderObjects(); requestRender();
  setStatusBar({ message: "" });
}
/** SelectPolyArea's double-click: the open board lasso closes; clockwise (as seen) takes what it contains, the other way what it touches. */
export function finishBoardLasso(): void {
  const b: BoxSel | null = E.boxSel; E.boxSel = null; requestRepaint(); if (!b || !E.kdoc || isSch()) return;
  const pts: number[][] = []; for (const p of b.pts) { const q = pts[pts.length - 1]; if (!q || q[0] !== p[0] || q[1] !== p[1]) pts.push(p); }
  if (pts.length < 3) return;
  const P = areaApi(); const contained = P && P.lassoContains ? P.lassoContains(pts, boardFlipped()) : true;
  applyBoardArea(boardAreaIds({ poly: pts, contained }), b);
}
export function finishBoxSel(ev: { clientX: number; clientY: number }) {
  const b: BoxSel | null = E.boxSel; E.boxSel = null; requestRepaint(); if (!b || !E.kdoc) return;
  const moved = isPastDragThreshold(ev.clientX - b.startClient[0], ev.clientY - b.startClient[1]);
  // a board lasso stays open after its first stroke: clicks add corners, a double-click closes it (finishBoardLasso)
  if (b.lasso && !isSch() && (moved || b.pts.length > 3)) { b.open = true; E.boxSel = b; requestRepaint(); return; }
  if (!moved && !(b as BoxSel & { live?: boolean }).live) {
    if (b.clickHighlight) { const pm = CollabTools.pcb as unknown as { highlightNetAt?: (c: unknown, at: number[]) => unknown } | undefined; if (pm && pm.highlightNetAt) { pm.highlightNetAt(toolCtx(), b.start); requestRender(); } }
    return;
  }
  if (!isSch()) { applyBoardArea(boardAreaIds(boxArea(b.start, b.cur)), b); return; }   // the board: CollectMultiple by each item's own HitTest
  const picked: KItem[] = [];
  // SelectMultiple: a line is taken by the box as a whole, or (contained mode) by one dangling end inside it
  const schM = isSch() ? (CollabTools.sch as unknown as { boxLineFlags?: (d: KDoc, it: KItem, box: [number, number, number, number], contained: boolean) => "whole" | 0 | 1 | null | undefined; putSelEnd?: (id: string, end: 0 | 1 | null) => void; state?: { selEnds?: Map<string, number> | null } }) : null;
  const partEnds = new Map<string, 0 | 1>();
  // schematic: SCH_SELECTION_TOOL::SelectMultiple (sch-tools guess.ts areaCandidates): every item by its own HitTest
  // against the rectangle or the lasso (a symbol by its body box, a shape by its outline), the fields and pins of
  // symbols that are not taken themselves; a lasso drawn clockwise takes what it contains, anticlockwise what it touches
  let schFields: { id: string; name: string }[] = [], schPins: { id: string; number: string }[] = [];
  const schArea = isSch() ? (CollabTools.sch as unknown as { _?: { areaCandidates?: (c: unknown, a: { box?: number[]; poly?: number[][]; contained: boolean }) => { items: { item: KItem; end: "whole" | 0 | 1 }[]; fields: { id: string; name: string }[]; pins: { id: string; number: string }[] } } })._?.areaCandidates : undefined;
  if (schArea) {
    let r: ReturnType<NonNullable<typeof schArea>> | null = null;
    try {
      if (b.lasso) { const poly = (b as BoxSel & { live?: boolean }).live ? [...b.pts, b.cur] : b.pts; r = poly.length > 2 ? schArea(toolCtx(), { poly, contained: lassoSigned(poly) > 0 }) : null; }
      else r = schArea(toolCtx(), { box: [Math.min(b.start[0], b.cur[0]), Math.min(b.start[1], b.cur[1]), Math.max(b.start[0], b.cur[0]), Math.max(b.start[1], b.cur[1])], contained: b.cur[0] >= b.start[0] });
    } catch (e) { console.warn(e); }
    if (r) { for (const q of r.items) { picked.push(q.item); if (q.end !== "whole") partEnds.set(q.item.id, q.end); } schFields = r.fields; schPins = r.pins; }
  }
  else if (b.lasso) { for (const it of E.kdoc.items.values()) { if (!it.bbox || !filterAllows(it.kind, it)) continue; const c = itemBoxCentre(it); if (c && pointInPoly(c, b.pts)) picked.push(it); } }
  else {
    const x0 = Math.min(b.start[0], b.cur[0]), x1 = Math.max(b.start[0], b.cur[0]), y0 = Math.min(b.start[1], b.cur[1]), y1 = Math.max(b.start[1], b.cur[1]), enclose = b.cur[0] >= b.start[0];
    const board = !isSch();
    for (const it of E.kdoc.items.values()) { if (!it.bbox || !filterAllows(it.kind, it)) continue; const bb = it.bbox;
      if (board && !KiCadCanvas.itemVisible(it, E.hiddenLayers)) continue;                 // nothing of it is shown: not selectable
      const lf = schM && schM.boxLineFlags && (it.kind === "wire" || it.kind === "bus" || it.kind === "polyline") ? schM.boxLineFlags(E.kdoc, it, [x0, y0, x1, y1], enclose) : undefined;
      if (lf !== undefined) { if (lf !== null) { if (lf !== "whole") partEnds.set(it.id, lf); picked.push(it); } continue; }   // a SCH_LINE by its own segment
      const inside = bb[0] >= x0 && bb[2] <= x1 && bb[1] >= y0 && bb[3] <= y1; let touches = bb[2] >= x0 && bb[0] <= x1 && bb[3] >= y0 && bb[1] <= y1;
      // a board item counts by its own shape (a diagonal track by its copper, a zone by its outline), a footprint by its box
      if (touches && !inside && board && it.kind !== "footprint" && it.geom && it.geom.length) touches = KiCadCanvas.itemTouchesRect(it, x0, y0, x1, y1, E.hiddenLayers);
      if (enclose ? inside : touches) picked.push(it); }
  }
  scopeToEnteredGroup(picked);
  const pcbSel = CollabTools.pcb && CollabTools.pcb.state && CollabTools.pcb.state.sel;
  if (schM && schM.state && !b.add) schM.state.selEnds = null;
  // a kept selection (m_drag_additive) joins the box as one set: the single primary item, and the schematic module's
  // own pick (a wire or label clicked before; its partial-end entry stays)
  if (b.add) {
    if (E.selected) E.selection.add(E.selected.id);
    const ss = schM && (schM.state as { sel?: string | null } | undefined); if (ss && ss.sel) { if (E.kdoc.items.has(ss.sel)) E.selection.add(ss.sel); ss.sel = null; }
  }
  if (!b.add) { E.selPins = []; E.selected = null; E.selection.clear(); if (pcbSel) pcbSel.clear(); if (CollabTools.pcb && CollabTools.pcb.state) CollabTools.pcb.state.padSel = null; }   // a box replaces the board module's own pick too
  // SelectMultiple(area, subtractive, exclusive_or): Ctrl+Shift takes the boxed items out, Ctrl toggles them, Shift adds;
  // on the board Alt only drops the kept selection (m_drag_additive), so Alt+Ctrl+Shift takes out of nothing
  if (b.mode === "remove" || b.mode === "toggle") {
    if (E.selected) E.selection.add(E.selected.id);
    for (const it of picked) { const was = E.selection.has(it.id) || (pcbSel && pcbSel.has(it.id)); E.selection.delete(it.id); if (pcbSel) pcbSel.delete(it.id); if (b.mode === "toggle" && !was) E.selection.add(it.id); }
    if (E.selected && !E.selection.has(E.selected.id)) E.selected = null;
    if (!E.selected) { for (const id of E.selection) { const f = E.items.find((x: ItemSummary) => x.id === id); if (f) { E.selected = f; break; } } }
    drawSelection(); renderProps(); renderObjects(); requestRender();
    setStatusBar({ message: "" });
    return;
  }
  for (const it of picked) { const had = E.selection.has(it.id); E.selection.add(it.id); if (schM && schM.putSelEnd && (!had || !partEnds.has(it.id))) schM.putSelEnd(it.id, partEnds.has(it.id) ? partEnds.get(it.id)! : null); }
  // FilterCollectorForHierarchy: a boxed member of a group or generator (a tuning pattern's meanders) brings its
  // top-level parent, which this selection holds as the parent's id with all its members
  // PCB_SELECTION_TOOL's one m_selection: the board module's own picks a kept selection held join the boxed items
  if (!isSch() && pcbSel && pcbSel.size && E.selection.size) { for (const id of pcbSel) if (E.kdoc.items.has(id)) E.selection.add(id); pcbSel.clear(); }
  // FilterCollectorForHierarchy: a boxed group member brings its top-level group (on the schematic too)
  E.selection = groupExpand(E.selection);
  // the fields and pins (sheet pins too) the box covered on their own join the selection: SCH_FIELD_T / SCH_PIN_T /
  // SCH_SHEET_PIN_T items alongside the boxed items (their parents were left out by FilterCollectorForHierarchy)
  if (isSch() && (schFields.length || schPins.length)) {
    const fields = (b.add ? selectedFields() : []).concat(schFields.filter((f) => !E.selection.has(f.id)));
    const keep = (b.add ? E.selPins as { id: string; number: string }[] : []);
    const pins = keep.concat(schPins.filter((p) => !E.selection.has(p.id) && !keep.some((q) => q.id === p.id && q.number === p.number)));
    if (fields.length) { E.selField = fields[fields.length - 1]; E.selFields = fields.slice(0, -1); }
    E.selPins = pins;
  }
  const prim = picked.find((it) => it.kind === "symbol" || it.kind === "footprint");
  E.selected = prim ? (E.items.find((f: ItemSummary) => f.id === prim.id) || E.selected) : (b.add ? E.selected : null);
  if (CollabTools.sch && CollabTools.sch.select) CollabTools.sch.select(null);
  drawSelection(); renderProps(); renderObjects();
  { const n = E.selection.size || (E.selField ? 1 + (E.selFields || []).length : 0) || E.selPins.length; setStatusBar({ message: n ? `${n} item${n === 1 ? "" : "s"} selected` : "" }); }
}
