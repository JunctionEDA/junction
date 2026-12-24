// editor — GENERATED SOURCE MODULE (split from the former static/app.js; static/dist/editor.js is the esbuild output of web/domains/pcb/editor/index.ts — edit these modules, not the bundle).
import { peerActivityText } from "./presence-activity";
import { minimapFrame } from "./minimap";
import { scheduleMsgPanel } from "./msgpanel";
import { state, store } from "./appstore";
import { drawCursorLayer, placeCrosshair, refreshCrosshair } from "./crosshair";
import { drawComments } from "./comments";
import { refreshPreview } from "../ai/proposals";
import { loadBase } from "./doc";
import { $, NS } from "./dom";
import { drawHover } from "./gestures";
import { pcbTools } from "./panels/core";
import { anchorMm, breakFollow, followAction, peerName, sendPresence } from "./peers";
import { drawsSession, personColor } from "./peer-groups";
import { drawSelection, selectedFields, selectedSet } from "./selection";
import { boardChainPaint, schNetChainPaint } from "./netchains";
import { schNetStyles } from "./schnets";
import { E } from "./state";
import { docDeltaToView, docToView, screenBoxQuad, screenLeftToRight, viewDeltaToDoc, viewRotation, viewToDoc, viewTurn } from "./viewturn";
export { docDeltaToView, docToView, screenBoxQuad, screenLeftToRight, viewDeltaToDoc, viewRotation, viewToDoc, viewTurn };
import { glStats, paintConfig, paintDocument, settledFrame, stats as paintStats } from "./paint";
import { variantView } from "./variant";
import { activeModule, toolCtx } from "./tools";
import { drawAppOverlays } from "./overlays";
import { toast } from "./util";
import { ZOOM_LIST, fitMargin, nextZoomPreset } from "./zoomlist";
import { focusScreenPoint } from "../dialogs/erc-rules";
import type { PeerEntry, PeerGhost } from "./types";
import { initPeerCursors, syncPeerCursors, type PeerCursorSpec } from "./peercursors";
import { updateScrollbars } from "./scrollbars";
// ================================================================ EDITOR
export const stage = $("#stage"), world = $("#world"), base = $("#base"), overlay = $("#overlay");

export const peersG = $<SVGGElement>("#peersG"), selG = $<SVGGElement>("#selG"), dragG = $<SVGGElement>("#dragG"), cmtG = $<SVGGElement>("#cmtG");

export const cmtPanel = $("#cmtPanel");




              // SVG viewBox units per mm (board plots: 1; schematic plots differ)
export const mmW = () => E.vb[2] / E.vbPerMm, mmH = () => E.vb[3] / E.vbPerMm, mmX0 = () => E.vb[0] / E.vbPerMm, mmY0 = () => E.vb[1] / E.vbPerMm;



              // hierarchical sheets on a schematic sheet
export const isSch = () => E.DOC_TYPE === "kicad_sch";












// ---- canvas renderer (the document itself, mirrored from the collaboration stream) ----
export const canvas = $<HTMLCanvasElement>("#canvas"), cctx = canvas.getContext("2d")!;

/** Repaint everything on the next frame (the document pass included). */
export function requestRender() { E.renderFull = true; requestRepaint(); }
/** The last frame of a wheel zoom: the view changed, nothing else did, so the zoom levels (paint.ts) are kept. */
export function requestZoomEnd() { if (E.renderFull !== true && E.renderFull !== "rest") E.renderFull = "zoomEnd"; requestRepaint(); }
/**
 * A wheel or pinch zoom in progress, for the paint (paint.ts zoom levels): where the next notch is heading (one more
 * notch the same way) and its anchor in stage px.  It lapses WHEEL_HINT_MS after the last notch.
 */
const WHEEL_HINT_MS = 200;
export function noteWheelZoom(factor: number, cx: number, cy: number) { E.wheelZoomHint = { to: E.zoom * factor, cx, cy, t: performance.now() }; }
function wheelZoomHint(): { to: number; cx: number; cy: number } | null {
  const h = E.wheelZoomHint as { to: number; cx: number; cy: number; t: number } | null | undefined;
  return h && performance.now() - h.t < WHEEL_HINT_MS ? { to: h.to, cx: h.cx, cy: h.cy } : null;
}
/** The full pass once the view rests after a zoom or pan stand-in (the zoom levels are kept). */
function requestRestRender() { if (E.renderFull !== true) E.renderFull = "rest"; requestRepaint(); }
E.paintStats = paintStats;   // frame counters (full passes, strip pans, blits, scaled zoom frames) for the perf tests
E.paintConfig = paintConfig;   // paint tuning the perf tests flip (paint.ts)
E.glStats = glStats;   // the WebGL board: on, recordings, record / draw ms, why it is off (paint.ts, gl-board.ts)
/** Repaint on the next frame, re-rendering the document only when it, the options or the view changed (paint.ts). */
export function requestRepaint() { if (E.renderReq || !E.kdoc) return; E.renderReq = requestAnimationFrame(() => { E.renderReq = 0; drawCanvas(); }); }
E.requestRepaint = requestRepaint;
   // bitmaps decode asynchronously; repaint once they are ready
export function sizeCanvas() {
  // the backing store is the stage in device pixels exactly (E.canvasPx, from the device-pixel-content-box
  // observer in gestures.ts, where the browser has one): anything else is resampled and blurs every stroke
  const dpr = window.devicePixelRatio || 1, px = E.canvasPx, w0 = Math.round(stage.clientWidth * dpr), h0 = Math.round(stage.clientHeight * dpr);
  const exact = px && Math.abs(px[0] - w0) <= 2 && Math.abs(px[1] - h0) <= 2;   // a stale or unscaled report is not trusted
  const w = exact ? px[0] : w0, h = exact ? px[1] : h0;
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
}

/** The app's selection plus the board module's own picks (tracks, vias, graphics, zones): all repainted brightened. */
export function canvasSelection(): Set<string> | null {
  const base = selectedSet(); const pcb = CollabTools.pcb && (CollabTools.pcb.state as unknown as { sel?: Set<string>; padSel?: string | null });
  if (isSch()) {
    // the schematic module's own selection (wires, labels, junctions …) and what it is dragging get the same
    // selection shadow as the host's symbols
    const S = CollabTools.sch && (CollabTools.sch.state as unknown as { sel?: string | null; drag?: { items?: { item?: { id?: string } }[] } | null });
    const extra: string[] = []; if (S && S.sel) extra.push(S.sel);
    // a field or pins selected on their own: that part of the symbol alone ("id#field:Name", "id#pin:N")
    for (const f of selectedFields()) extra.push(f.id + "#field:" + f.name);
    for (const p of (E.selPins || []) as { id: string; number: string }[]) extra.push(p.id + "#pin:" + p.number);
    if (S && S.drag && S.drag.items) for (const e of S.drag.items) if (e && e.item && e.item.id) extra.push(e.item.id);
    if (!extra.length && !base) return base;
    const out = new Set<string>(base || []); for (const id of extra) out.add(id);
    // a line selected by one end ("id#end:N", STARTPOINT / ENDPOINT): the painter squares its other end
    const keys = (CollabTools.sch as unknown as { selEndKeys?: (ids: Iterable<string>) => string[] }).selEndKeys;
    if (keys) for (const k of keys([...out])) out.add(k);
    return out;
  }
  // a footprint field selected on its own (PCB_FIELD): repainted alone, with its umbilical line ("id#field:Name")
  const field = E.selField ? E.selField.id + "#field:" + E.selField.name : null;
  if (!pcb || ((!pcb.sel || !pcb.sel.size) && !pcb.padSel)) { if (!field) return base; const o = new Set<string>(base || []); o.add(field); return o; }
  const out = new Set<string>(base || []); if (field) out.add(field); if (pcb.sel) for (const id of pcb.sel) out.add(id); if (pcb.padSel) out.add(pcb.padSel);
  const more = CollabTools.pcb && CollabTools.pcb.selectedPadKeys ? CollabTools.pcb.selectedPadKeys() : []; for (const k of more) out.add(k);
  return out;
}
/** Paint a frame now with the whole picture in #canvas itself (for a reader of its pixels: a zoom frame may otherwise leave it blank over a plate). */
export function drawCanvasSettled() { if (E.kdoc) settledFrame(drawCanvas); }
E.drawCanvasSettled = drawCanvasSettled;
/**
 * What the schematic painter needs from the tools besides the selection: the dangling local labels (a selected
 * one shows no anchor) and the items moved whole (their fields show no anchor, SCH_PAINTER's parentMoving).
 */
function schPaintState(selected: Set<string> | null): { dangling?: Set<string>; moving?: Set<string>; schNetStyle?: ReturnType<typeof schNetStyles>; schEnteredGroup?: string | null; schNetChain?: ReturnType<typeof schNetChainPaint> } {
  if (!isSch() || !E.kdoc || !CollabTools.sch) return {};
  const tools = CollabTools.sch as unknown as { _?: { danglingLabelIds?: (d: KDoc) => Set<string> }; state?: { drag?: { items?: { item?: { id?: string } }[] } | null } };
  const out: { dangling?: Set<string>; moving?: Set<string>; schNetStyle?: ReturnType<typeof schNetStyles>; schEnteredGroup?: string | null; schNetChain?: ReturnType<typeof schNetChainPaint> } = {};
  // each connected item's net class style (colour, wire / bus width, line style), and the entered group's id
  try { out.schNetStyle = schNetStyles(); } catch (e) { /* no net map yet */ }
  // the highlighted net chain's wire colour and terminal pin circles (SCH_PAINTER)
  try { out.schNetChain = schNetChainPaint(); } catch (e) { /* no net map yet */ }
  const eg = (CollabTools.sch as unknown as { enteredGroupId?: () => string | null }).enteredGroupId; if (eg) { try { out.schEnteredGroup = eg(); } catch (e) { /* older module */ } }
  if (selected && selected.size && tools._ && tools._.danglingLabelIds) { try { out.dangling = tools._.danglingLabelIds(E.kdoc); } catch (e) { /* no tools yet */ } }
  const d = tools.state && tools.state.drag;
  if (d && d.items && d.items.length) out.moving = new Set(d.items.map((e) => (e && e.item && e.item.id) || "").filter((id) => id));
  // a field dragged on its own draws its umbilical line instead of its anchor
  const fd = E.fdrag as { id: string; name: string; moved: boolean } | null;
  if (fd && fd.moved) (out.moving || (out.moving = new Set())).add(fd.id + "#field:" + fd.name);
  return out;
}
/** Board items repainted brightened (EDA_ITEM::IsBrightened): the Clarify Selection row under the pointer, the delete tool's target. */
function boardBrightened(): Set<string> | null {
  if (isSch()) return null;
  const out = new Set<string>();
  if (E.hoverPinned && E.hoverId) { out.add(E.hoverId as string); for (const id of (E.hoverExtra || []) as string[]) out.add(id); }
  // a dialog's row brightens its item (DIALOG_FP_EDIT_PAD_TABLE::OnSelectCell)
  const dlg = (E as { dialogBrightened?: Set<string> | null }).dialogBrightened; if (dlg) for (const id of dlg) out.add(id);
  const pcb = CollabTools.pcb; if (pcb && pcb.brightenedIds) { try { for (const id of pcb.brightenedIds()) out.add(id); } catch (e) { /* older module */ } }
  return out.size ? out : null;
}
/** The entered board group's members (PCB_SELECTION_TOOL::m_enteredGroup): everything else fades to Outside Group. */
function boardEnteredGroup(): Set<string> | null {
  if (isSch() || !E.kdoc) return null; const pcb = CollabTools.pcb;
  try { return pcb && pcb.enteredGroupIds ? pcb.enteredGroupIds(E.kdoc) || null : null; } catch (e) { return null; }
}
type RatsPaint = { batches: unknown[] } | null;
/** The board items moving under this person's hand, with the ratsnest split into static lines and the moving ones; null when nothing moves. */
function movingNow(): { ids: Set<string>; rats: { static: RatsPaint; dynamic: RatsPaint } } | null {
  if (isSch() || !E.kdoc || E.DOC_TYPE === "footprint") return null;
  const pcb = CollabTools.pcb as (ToolModule & { movingIds?(): Set<string>; ratsnestPaintSplit?(ctx: ToolCtx): { static: RatsPaint; dynamic: RatsPaint } }) | undefined;
  if (!pcb || !pcb.movingIds || !pcb.ratsnestPaintSplit) return null;
  try {
    const ids = pcb.movingIds(); if (!ids || !ids.size) return null;
    return { ids, rats: pcb.ratsnestPaintSplit(toolCtx()) };
  } catch (e) { console.warn(e); return null; }
}
/** The board's live ratsnest for the document pass (LAYER_RATSNEST's slot): the board module's RATSNEST_VIEW_ITEM lines. */
function boardRatsnest(): unknown {
  if (isSch() || !E.kdoc) return null; const pcb = CollabTools.pcb as (ToolModule & { ratsnestPaint?(ctx: ToolCtx): unknown }) | undefined;
  try { return pcb && pcb.ratsnestPaint ? pcb.ratsnestPaint(toolCtx()) : null; } catch (e) { console.warn(e); return null; }
}
export function drawCanvas() {
  if (!E.kdoc) return; sizeCanvas();
  const ppm = stage.clientWidth / mmW();
  const view = { ppm, zoom: E.zoom, panX: E.panX, panY: E.panY, x0: mmX0(), y0: mmY0(), dpr: window.devicePixelRatio || 1 };
  const ghosts: PeerGhost[] = E.peerGhosts || [];
  const m0 = activeModule() as { hiddenIds?: () => Set<string> | null } | null;
  const own = m0 && m0.hiddenIds ? m0.hiddenIds() : null;   // the board module's items drawn elsewhere (a router drag's lines)
  // a dialog's pending edit on the canvas (DIALOG_FP_EDIT_PAD_TABLE: pads added to and removed from the view)
  const dlgE = E as { dialogGhosts?: { ids: Set<string>; dx: number; dy: number; bright?: boolean | Set<string>; doc?: KDoc }[] | null; dialogHidden?: Set<string> | null };
  const dlgGhosts = !isSch() && dlgE.dialogGhosts ? dlgE.dialogGhosts : [], dlgHidden = !isSch() && dlgE.dialogHidden ? dlgE.dialogHidden : null;
  // what is moving under this person's hand (a drag, M / G / D): left out of the document pass and drawn over it each frame,
  // as GAL draws a move's items in its overlay (the cached pass of everything else is then reused while they move)
  const mv = movingNow();
  const skip = ghosts.length || own || dlgHidden || mv ? new Set([...ghosts.flatMap((g) => [...g.ids]), ...(own || []), ...(dlgHidden || []), ...(mv ? mv.ids : [])]) : null;
  const force: boolean | "rest" | "zoomEnd" = E.renderFull === "rest" || E.renderFull === "zoomEnd" ? E.renderFull : E.renderFull !== false; E.renderFull = false;
  // pinned comment threads sit on their part or net: a full render means items may have moved (a local move
  // updates the item's box only when it lands, after the document version was bumped)
  if (force && E.comments && E.comments.length) drawComments();
  scheduleMsgPanel();
  const localSelection = canvasSelection();
  const peers = peerPaintIds(E.kdoc);
  const selected = peers.selected.size ? new Set([...(localSelection || []), ...peers.selected]) : localSelection;
  const highlight = E.highlightIds || (peers.highlight.size ? peers.highlight : null);
  const passOpts = Object.assign({ hidden: E.hiddenLayers, grid: E.gridOn ? E.gridPitch : 0, gridY: E.gridOn ? E.gridPitchY : 0, selected, highlight, brightened: boardBrightened(), enteredGroup: boardEnteredGroup(), pcbNetChain: boardChainPaint(), liveRatsnest: mv ? mv.rats.static : boardRatsnest(), skip: skip || undefined, rollover: E.hyperHover ? E.hyperHover.id : undefined, rolloverGeom: E.hyperHover && E.hyperHover.geom || null, rolloverRun: E.hyperHover && E.hyperHover.run || null }, schPaintState(selected), E.renderOpts);
  const kd = variantView(E.kdoc) as KDoc;
  paintDocument(kd, cctx, view, passOpts, force, E.zoomAnim ? { to: E.zoomAnim.to, cx: E.zoomAnim.cx, cy: E.zoomAnim.cy } : wheelZoomHint(), requestRestRender);
  if (mv) {
    // the moving items (and the ratsnest lines that move with them) in their own colours and layers, over the pass
    try { KiCadCanvas.render(kd, cctx, view, Object.assign({}, passOpts, { ids: mv.ids, skip: undefined, grid: 0, gridY: 0, frame: false, background: false, overlay: true, markers: null, ratsnest: null, liveRatsnest: mv.rats.dynamic })); } catch (e) { console.warn(e); }
  }
  // A peer's items mid-drag: drawn where the peer has them (presence `at`), translucent, over everything else.
  if (ghosts.length) {
    const off: HTMLCanvasElement = E.ghostCanvas || (E.ghostCanvas = document.createElement("canvas"));
    if (off.width !== canvas.width || off.height !== canvas.height) { off.width = canvas.width; off.height = canvas.height; }
    const octx = off.getContext("2d")!; const sc = view.ppm * view.zoom;
    for (const g of ghosts) {
      if (g.hideOnly) continue;   // a wire whose stretched shape the overlay draws instead
      octx.setTransform(1, 0, 0, 1, 0, 0); octx.clearRect(0, 0, off.width, off.height);
      const gd = docDeltaToView(g.dx, g.dy);   // the peer's offset is in document mm: as this (flipped / turned) view draws it
      KiCadCanvas.render(E.kdoc, octx, Object.assign({}, view, { panX: view.panX + gd[0] * sc, panY: view.panY + gd[1] * sc }),
        Object.assign({}, E.renderOpts, { hidden: E.hiddenLayers, grid: 0, frame: false, background: false, ids: g.ids, markers: null, ratsnest: null, highlight: null, selected: g.ids }));
      cctx.setTransform(1, 0, 0, 1, 0, 0); cctx.globalAlpha = 0.6; cctx.drawImage(off, 0, 0); cctx.globalAlpha = 1;
    }
  }
  if (dlgGhosts.length) {
    const off: HTMLCanvasElement = E.ghostCanvas || (E.ghostCanvas = document.createElement("canvas"));
    if (off.width !== canvas.width || off.height !== canvas.height) { off.width = canvas.width; off.height = canvas.height; }
    const octx = off.getContext("2d")!; const sc = view.ppm * view.zoom;
    for (const g of dlgGhosts) {
      octx.setTransform(1, 0, 0, 1, 0, 0); octx.clearRect(0, 0, off.width, off.height);
      // a ghost of items not on the board (the Repeat Layout preview's copies) brings its own scratch document
      const gd = docDeltaToView(g.dx, g.dy);
      KiCadCanvas.render(g.doc || E.kdoc, octx, Object.assign({}, view, { panX: view.panX + gd[0] * sc, panY: view.panY + gd[1] * sc }),
        Object.assign({}, E.renderOpts, { hidden: E.hiddenLayers, grid: 0, frame: false, background: false, ids: g.ids, markers: null, ratsnest: null, highlight: null, selected: null, brightened: g.bright instanceof Set ? g.bright : g.bright ? g.ids : null }));
      cctx.setTransform(1, 0, 0, 1, 0, 0); cctx.drawImage(off, 0, 0);
    }
  }
  const m = activeModule();
  if (m && m.drawOverlay) { try { cctx.save(); KiCadCanvas.setViewTransform(cctx, view, viewFlipped() ? E.kdoc : null, viewTurn()); m.drawOverlay(cctx, view, toolCtx()); } catch (e) { console.warn(e); } finally { cctx.restore(); } }
  try { cctx.save(); KiCadCanvas.setViewTransform(cctx, view, viewFlipped() ? E.kdoc : null, viewTurn()); drawAppOverlays(cctx, view, isSch()); } catch (e) { console.warn(e); } finally { cctx.restore(); }
  drawHover(cctx, view);
  if (E.selPins.length && CollabTools.sch && CollabTools.sch._) {
    // the selected pins drawn in the selection colour over their symbols
    const of = (CollabTools.sch._ as unknown as { pinOf?: (d: KDoc, r: unknown) => { pin: { x: number; y: number; root: [number, number] } } | null }).pinOf;
    // a sheet pin (SCH_SHEET_PIN) is held as { sheet id, pin name }: it stays while its sheet has a pin of that name
    const sheetPin = (p: { id: string; number: string }) => { const it = E.kdoc.items.get(p.id); return !!it && it.kind === "sheet" && (KiCadCanvas.kids(it.node, "pin") as SNode[]).some((q) => KiCadCanvas.str(q[1]) === p.number); };
    const found = E.selPins.map((p: { id: string; number: string }) => (sheetPin(p) ? true : of ? of(E.kdoc, p) : null));
    if (found.some((h: unknown) => !h)) E.selPins = E.selPins.filter((_p: unknown, i: number) => !!found[i]);
    // their selection shadow is drawn by the canvas pass (canvasSelection adds "id#pin:N")
  }
  if (E.selField) { const it = E.kdoc.items.get(E.selField.id); if (!it) E.selField = null; }   // its shadow and anchor come from the canvas pass
  drawCursorLayer();   // GAL draws the cursor last, over everything (its own layer: crosshair.ts)
  minimapFrame(force !== false);   // ours: the bird's-eye view's frame, and its picture after a change (minimap.ts)
}


// ---- view transform ----
/** GAL::GetZoomFactor: the zoom as KiCad states it (1.0 is a millimetre at KiCad's screen scale), for the zoom choices. */
export function kicadZoom(): number {
  const w = stage.clientWidth, mm = mmW();
  return w > 0 && mm > 0 ? (KiCadCanvas.zoomFactor as (v: { ppm: number; zoom: number; panX: number; panY: number; x0: number; y0: number }) => number)({ ppm: w / mm, zoom: E.zoom, panX: 0, panY: 0, x0: 0, y0: 0 }) : 1;
}
export function applyView() {
  world.style.transform = `translate(${E.panX}px, ${E.panY}px) scale(${E.zoom})`;
  store.slice("viewport", { zoom: E.zoom, kzoom: kicadZoom() });
  // Everything on the overlay is sized in screen pixels, so a zoom or fit
  // must redraw peers too (they otherwise keep the previous scale until the
  // next presence message).
  drawComments(); drawSelection(false); drawPeers(E.peerState); refreshCrosshair(); refreshPreview(); updateScrollbars();
  requestRepaint();
  if (E.presenting) sendPresence(null);
}

/**
 * FOOTPRINT_EDIT_FRAME::GetDocumentExtents: the footprint's GetBoundingBox( false ), its pads, zones and graphics
 * without texts or fields; a footprint with none of those is a 24 mm box about the origin.
 */
export function footprintExtentsMm(d: KDoc): number[] {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const it of d.items.values()) {
    const k = String((it as { kind?: string }).kind || ""), b = (it as { bbox?: number[] | null }).bbox;
    if (!b || k === "property" || k === "gr_text" || k === "fp_text" || k === "text") continue;
    x0 = Math.min(x0, b[0]); y0 = Math.min(y0, b[1]); x1 = Math.max(x1, b[2]); y1 = Math.max(y1, b[3]);
  }
  if (x0 === Infinity) return [-12, -12, 24, 24];
  return [x0, y0, Math.max(x1 - x0, 1e-3), Math.max(y1 - y0, 1e-3)];
}
export function contentBoxMm() {
  if (E.kdoc && (E.kdoc as { fpEditor?: boolean }).fpEditor) return footprintExtentsMm(E.kdoc as KDoc);
  if (E.kdoc && !isSch()) { const b = E.kdoc.bbox; return [b[0], b[1], Math.max(1, b[2] - b[0]), Math.max(1, b[3] - b[1])]; }
  if (isSch()) return [mmX0(), mmY0(), mmW(), mmH()];
  // Union of the board outline and copper: what a person means by "the board".
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, n = 0;
  for (const hex of ["D0D2CD", "C83434", "4D7FC4"]) {
    for (const el of (E.layers[hex] || { nodes: [] }).nodes) {
      if (typeof el.getBBox !== "function") continue;
      let b; try { b = el.getBBox(); } catch { continue; }
      if (!b.width && !b.height) continue;
      x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.width); y1 = Math.max(y1, b.y + b.height); n++;
    }
  }
  if (!n || x1 - x0 < 1 || y1 - y0 < 1) return [mmX0(), mmY0(), mmW(), mmH()];
  return [x0 / E.vbPerMm, y0 / E.vbPerMm, (x1 - x0) / E.vbPerMm, (y1 - y0) / E.vbPerMm];
}

/** Zoom to Fit (COMMON_TOOLS::doZoomFit ZOOM_FIT_ALL) with EDA_DRAW_PANEL_GAL::ZoomToFit's margin. */
export function fitView() { fitBox(contentBoxMm(), fitMargin(stage.clientHeight, libraryEditor())); }

/** The footprint editor leaves a wider margin around Zoom to Fit (1.48; the Symbol Editor frame has its own canvas). */
export function libraryEditor(): boolean { const d = E.kdoc as { fpEditor?: unknown } | null; return !!(d && d.fpEditor); }

/**
 * Zoom to Objects (ZOOM_FIT_OBJECTS): on the schematic GetDocumentExtents( false ), the items without the drawing
 * sheet; the board's Zoom to Fit already fits its items.
 */
export function fitObjects() {
  if (!isSch() || !E.kdoc) { fitView(); return; }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const it of (E.kdoc as KDoc).items.values()) { const b = (it as { bbox?: number[] }).bbox; if (!b || !(b[2] >= b[0])) continue; x0 = Math.min(x0, b[0]); y0 = Math.min(y0, b[1]); x1 = Math.max(x1, b[2]); y1 = Math.max(y1, b[3]); }
  if (x0 === Infinity) { fitView(); return; }
  fitBox([x0, y0, Math.max(x1 - x0, 1e-3), Math.max(y1 - y0, 1e-3)], fitMargin(stage.clientHeight, false));
}

/** COMMON_TOOLS::doZoomInOut: to the next zoom-list preset at least 1.3× away, about the stage point (cx, cy) or the centre. */
export function zoomStep(zoomIn: boolean, cx?: number, cy?: number) {
  const cur = kicadZoom(); if (!(cur > 0)) return;
  const next = nextZoomPreset(ZOOM_LIST[isSch() ? "sch" : "pcb"], cur, zoomIn);
  zoomBy(next / cur, cx, cy);
}

export function fitBox(box: number[], margin?: number) {
  // a design box: as the flipped or turned view draws it (the box round its corners)
  if (viewTurn()) {
    const c = [docToView(box[0], box[1]), docToView(box[0] + box[2], box[1]), docToView(box[0], box[1] + box[3]), docToView(box[0] + box[2], box[1] + box[3])];
    const x0 = Math.min(...c.map((p) => p[0])), y0 = Math.min(...c.map((p) => p[1]));
    box = [x0, y0, Math.max(...c.map((p) => p[0])) - x0, Math.max(...c.map((p) => p[1])) - y0];
  }
  fitViewBox(box, margin);
}
/** fitBox for a box already in view mm (as drawn). */
export function fitViewBox(box: number[], margin?: number) {
  if (E.zoomAnim) { cancelAnimationFrame(E.zoomAnim.raf); E.zoomAnim = null; }
  const sw = stage.clientWidth, sh = stage.clientHeight;
  if (!sw || !sh) { setTimeout(fitView, 100); return; }
  world.style.width = sw + "px";
  const ppm = sw / mmW();                       // px per mm at zoom 1
  const [bx, by, bw, bh] = box;
  // ZoomToFit goes through VIEW::SetScale, which clamps to the view's scale limits like every other zoom
  const [zlo, zhi] = zoomLimits();
  E.zoom = Math.min(zhi, Math.max(zlo, Math.min(sw / (bw * ppm), sh / (bh * ppm)) * (margin || 1)));
  E.panX = sw / 2 - ((bx - mmX0()) + bw / 2) * ppm * E.zoom;
  E.panY = sh / 2 - ((by - mmY0()) + bh / 2) * ppm * E.zoom;
  E.lastStageW = sw; E.lastStageH = sh;   // the resize observer must not rescale pans computed at this size
  applyView();
}

/**
 * The zoom range as E.zoom values: the view's scale limits (VIEW::SetScaleLimits from sch_draw_panel.cpp:73 /
 * pcb_draw_panel_gal.cpp:250, include/zoom_defines.h ZOOM_MIN/MAX_LIMIT_EESCHEMA 0.01–100, _PCBNEW 0.1–50000), which
 * differ from the zoom list's ends.
 */
export function zoomLimits() {
  const ppm = stage.clientWidth / mmW(); if (!(ppm > 0)) return [0.2, 400];
  const z1 = Number(KiCadCanvas.PX_PER_MM_ZOOM1) || 3.58;   // css px per mm at KiCad zoom factor 1
  const [lo, hi] = isSch() ? [0.01, 100] : [0.1, 50000];
  return [(lo * z1) / ppm, (hi * z1) / ppm];
}

export function zoomBy(factor: number, cx?: number, cy?: number) {
  E.viewTouched = true;
  if (cx === undefined) { cx = stage.clientWidth / 2; cy = stage.clientHeight / 2; }
  const [lo, hi] = zoomLimits();
  const next = Math.min(hi, Math.max(lo, E.zoom * factor));   // VIEW::SetScale clamps to m_minScale / m_maxScale
  E.panX = cx! - (cx! - E.panX) * (next / E.zoom);
  E.panY = cy! - (cy! - E.panY) * (next / E.zoom);
  E.zoom = next; breakFollow(); applyView();
  // A peer following us reads `viewport` out of presence; without a send here a wheel zoom
  // (or a pan, below) never reaches them and "follow" sits a screen behind.
  sendPresence(null);
}


/**
 * EDA_DRAW_FRAME::FocusOnLocation( aPos ) (common/eda_draw_frame.cpp:1114-1158): the view is centred on the point
 * only when it lies off the viewport or within 10 % (of the viewport's width) of its edge, or behind one of the open
 * dialogs or within 10 % of it; then VIEW::SetCenter( aPos, dialog rectangles ) puts it in the middle of the largest
 * part of the canvas the dialogs leave free.  The zoom never changes.  The crosshair always goes to the point
 * (SetCrossHairCursorPosition).
 */
export function focusOnLocation(x: number, y: number): void {
  const s = stage.getBoundingClientRect();
  if (s.width > 0) {
    const v = docToView(x, y), w = world.getBoundingClientRect(), p: [number, number] = [w.left - s.left + ((v[0] - mmX0()) / mmW()) * w.width, w.top - s.top + ((v[1] - mmY0()) / mmH()) * w.height];
    const to = focusScreenPoint(p, { w: s.width, h: s.height }, openDialogRects().map((r) => ({ x: r.left - s.left, y: r.top - s.top, w: r.width, h: r.height })));
    if (to) { E.viewTouched = true; E.panX += to[0] - p[0]; E.panY += to[1] - p[1]; applyView(); }
  }
  setCrossHairCursorPosition(x, y);
}
/** findDialogs(): the dialogs open over the frame (their screen rectangles). */
export function openDialogRects(): DOMRect[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".kd-dialog")).filter((d) => d.offsetParent !== null).map((d) => d.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
}
/** VIEW_CONTROLS::SetCrossHairCursorPosition: the crosshair (and the status bar's X / Y) at a design point. */
export function setCrossHairCursorPosition(x: number, y: number): void {
  E.lastCursorMm = [x, y]; placeCrosshair([x, y], [x, y]); store.slice("viewport", { cursor: [x, y] });
}

/** Flip Board View is on: the canvas draws the board mirrored in X about its centre (KiCadCanvas.flipCentre). */
export function viewFlipped(): boolean { return !isSch() && !!E.kdoc && !!(E.renderOpts && E.renderOpts.flip); }
/** Document x <-> x as drawn in a flipped (not turned) view; kept for the callers that only move along X. */
export function flipMmX(x: number): number { return viewFlipped() ? (KiCadCanvas.unflipX as (d: unknown, x: number) => number)(E.kdoc, x) : x; }
/** A client point as a document point (the pointer, a screen corner): the view's flip and turn undone. */
export function worldMm(ev: { clientX: number; clientY: number }): [number, number] {
  const r = world.getBoundingClientRect();
  // the pointer in document coordinates: the flipped view's mirror (and our turn) is undone, as KiCad's view transform does
  return viewToDoc(mmX0() + ((ev.clientX - r.left) / r.width) * mmW(), mmY0() + ((ev.clientY - r.top) / r.height) * mmH());
}
/** A document point as a client point (docToView, then the world's placement on screen). */
export function clientOfMm(x: number, y: number): [number, number] {
  const v = docToView(x, y), r = world.getBoundingClientRect();
  return [r.left + ((v[0] - mmX0()) / mmW()) * r.width, r.top + ((v[1] - mmY0()) / mmH()) * r.height];
}
/** The four corners of a client rectangle as document points (a turned view makes it a turned quad). */
export function clientRectDocQuad(r: { left: number; top: number; right: number; bottom: number }): [number, number][] {
  return [worldMm({ clientX: r.left, clientY: r.top }), worldMm({ clientX: r.right, clientY: r.top }), worldMm({ clientX: r.right, clientY: r.bottom }), worldMm({ clientX: r.left, clientY: r.bottom })];
}

export function pxPerMm() { const r = world.getBoundingClientRect(); return r.width > 0 ? r.width / mmW() : 4; }

/**
 * The visible rectangle in document coordinates (nm): VIEW::GetViewport, whose world box is unmirrored in a flipped
 * board view (the mirror is part of the view matrix).  What peers are told and follow.
 */
export function visibleRectDocNm() {
  const r = visibleRectNm(); if (!r || !viewTurn()) return r;
  // the same width and height about the view centre's document point: a follower sees the same area, turned or not
  const c = viewToDoc((r[0] + r[2] / 2) / E.IU, (r[1] + r[3] / 2) / E.IU);
  const w = viewRotation() % 180 !== 0 && Math.abs(Math.abs(viewRotation()) - 90) < 1e-6 ? [r[3], r[2]] : [r[2], r[3]];
  return [Math.round(c[0] * E.IU - w[0] / 2), Math.round(c[1] * E.IU - w[1] / 2), w[0], w[1]];
}
export function visibleRectNm() {
  const wr = world.getBoundingClientRect(), sr = stage.getBoundingClientRect();
  if (wr.width <= 0) return null;
  const x = mmX0() + ((sr.left - wr.left) / wr.width) * mmW(), y = mmY0() + ((sr.top - wr.top) / wr.height) * mmH();
  const w = (sr.width / wr.width) * mmW(), h = (sr.height / wr.height) * mmH();
  return [x, y, w, h].map((v) => Math.round(v * E.IU));
}


// ---- overlay drawing ----
export function svgText(x: number, y: number, size: number, color: string, text: string) {
  const t = document.createElementNS(NS, "text");
  t.setAttribute("x", x); t.setAttribute("y", y); t.setAttribute("fill", color); t.setAttribute("font-size", size);
  t.setAttribute("font-family", "system-ui, sans-serif"); t.setAttribute("paint-order", "stroke");
  t.setAttribute("stroke", "#001023"); t.setAttribute("stroke-width", size / 4); t.textContent = text;
  return t;
}

/** Resolve peers' picks against this copy so the normal painter can draw their geometry. */
let peerNetCache: { doc: KDoc; version: number; names: string; ids: Set<string> } | null = null;
function peerPaintIds(doc: KDoc) {
  const selected = new Set<string>(), highlight = new Set<string>(), nets = new Set<string>();
  const add = (keys: unknown, into: Set<string>, omit?: Set<string>) => {
    if (!Array.isArray(keys)) return;
    for (const key of keys) {
      if (typeof key !== "string") continue;
      const owner = key.split("#", 1)[0];
      if (!omit?.has(owner) && doc.items.has(owner)) into.add(key);
    }
  };
  for (const [cid, peer] of Object.entries(E.peerState) as [string, PeerEntry][]) {
    const st = peer.state;
    if (!st || !drawsSession(cid, E.peerState)) continue;   // a stale background tab of somebody looking from another (peer-groups.ts)
    const dragAdded = new Set(Array.isArray(st.dragAdded) ? st.dragAdded : []);
    add(st.selection, st.ai ? highlight : selected, dragAdded);
    add(st.selectionParts, selected, dragAdded);
    add(st.highlight, highlight);
    if (doc.type === "pcb" && Array.isArray(st.highlightNets)) {
      for (const name of st.highlightNets) if (typeof name === "string") nets.add(name);
    }
  }
  const P = nets.size ? pcbTools() : null;
  if (P) {
    const names = JSON.stringify([...nets].sort()), version = (doc as KDoc & { version: number }).version;
    if (peerNetCache?.doc !== doc || peerNetCache.version !== version || peerNetCache.names !== names) {
      const ids = new Set<string>(), list = P.netlist(doc);
      for (const net of nets) for (const key of P.netHighlightIds(doc, net, list)) ids.add(key);
      peerNetCache = { doc, version, names, ids };
    }
    for (const key of peerNetCache.ids) highlight.add(key);
  } else {
    peerNetCache = null;
  }
  return { selected, highlight };
}

/** A peer's pointer as the pointer layer draws it, or null when the peer has not said where it is. */
function peerCursorSpec(cid: string, p: PeerEntry): PeerCursorSpec | null {
  const st = p.state || {};
  if (!Array.isArray(st.cursor) || !drawsSession(cid, E.peerState)) return null;
  const ai = st.ai && typeof st.ai === "object" ? st.ai : null;
  const note = ai && typeof ai.note === "string" ? ai.note.trim().slice(0, 140) : "";
  const say = typeof st.say === "string" ? st.say.trim().slice(0, 200) : "";
  return { cid, name: peerName(p), color: personColor(cid, E.peerState), note, say, activity: peerActivityText(st), away: st.away === true, following: E.followPeer === cid, at: docToView(st.cursor[0] / E.IU, st.cursor[1] / E.IU), ts: typeof st.ts === "number" ? st.ts : 0 };
}

/** Only pointers moved: move them, and leave the rest of the peer overlay (and the canvas) alone. */
export function movePeerCursors(peers: Record<string, PeerEntry>) {
  const specs: PeerCursorSpec[] = [];
  for (const [cid, p] of Object.entries(peers)) { const spec = peerCursorSpec(cid, p); if (spec) specs.push(spec); }
  syncPeerCursors(specs);
}

export function drawPeers(peers: Record<string, PeerEntry>) {
  peersG.replaceChildren();
  const s = pxPerMm(), mm = (nm: number) => nm / E.IU;
  const ghosts: PeerGhost[] = [], cursorSpecs: PeerCursorSpec[] = [];
  initPeerCursors(peersG, pxPerMm, (cid) => { followAction(E.followPeer === cid && E.followCursor ? null : cid, true); drawPeers(E.peerState); });
  for (const [cid, p] of Object.entries(peers)) {
    if (!drawsSession(cid, peers)) continue;
    const st = p.state || {}, color = personColor(cid, peers);
    // Items the peer is dragging: `at[i]` is where they hold selection[i]; a displacement from our copy's own
    // anchor is a live drag, drawn by drawCanvas as a ghost (one render per distinct offset).
    if (E.kdoc && Array.isArray(st.at) && Array.isArray(st.selection)) {
      const byOff = new Map<string, PeerGhost>();
      for (let i = 0; i < st.selection.length && i < st.at.length; i++) {
        const a = st.at[i], it = E.kdoc.items.get(st.selection[i]); if (!a || !it) continue;
        const mine = anchorMm(it); if (!mine) continue;
        const dx = a[0] / E.IU - mine[0], dy = a[1] / E.IU - mine[1];
        if (Math.abs(dx) < 1e-4 && Math.abs(dy) < 1e-4) continue;
        const key = dx.toFixed(4) + "," + dy.toFixed(4); let g = byOff.get(key); if (!g) byOff.set(key, g = { ids: new Set<string>(), dx, dy });
        g.ids.add(it.id);
      }
      for (const g of byOff.values()) ghosts.push(g);
    }
    // Stretched wires of a schematic drag (uuid, x1, y1, x2, y2, width, layer): the exact geometry, in place of ours.
    for (const dl of st.dragLines || []) {
      if (!Array.isArray(dl) || dl.length < 5) continue;
      const line = document.createElementNS(NS, "line");
      line.setAttribute("x1", mm(dl[1])); line.setAttribute("y1", mm(dl[2])); line.setAttribute("x2", mm(dl[3])); line.setAttribute("y2", mm(dl[4]));
      line.setAttribute("stroke", color); line.setAttribute("stroke-opacity", "0.7"); line.setAttribute("stroke-width", Math.max(mm(dl[5] || 0), 2 / s)); line.setAttribute("stroke-linecap", "round");
      peersG.appendChild(line);
      if (E.kdoc && E.kdoc.items.has(dl[0])) ghosts.push({ ids: new Set([dl[0]]), dx: 0, dy: 0, hideOnly: true });
    }
    for (const g of st.ghost || []) {
      const line = document.createElementNS(NS, "line");
      const ga = docToView(mm(g[0]), mm(g[1])), gb = docToView(mm(g[2]), mm(g[3]));   // drawn where the flipped or turned view shows that place
      line.setAttribute("x1", ga[0]); line.setAttribute("y1", ga[1]); line.setAttribute("x2", gb[0]); line.setAttribute("y2", gb[1]);
      line.setAttribute("stroke", color); line.setAttribute("stroke-opacity", "0.55");
      line.setAttribute("stroke-width", Math.max(mm(g[4] || 0), 2 / s)); line.setAttribute("stroke-linecap", "round");
      peersG.appendChild(line);
    }
    const spec = peerCursorSpec(cid, p); if (spec) cursorSpecs.push(spec);
  }
  syncPeerCursors(cursorSpecs);
  const had = (E.peerGhosts || []).length; E.peerGhosts = ghosts;
  if (had || ghosts.length) requestRender();
  else requestRepaint();
}

export function scheduleRenderRefresh() {
  E.renderDirtySince = Date.now();
  if (E.renderTimer) return;
  E.renderTimer = setInterval(async () => {
    if (Date.now() - E.renderDirtySince > 120000 || state.view !== "editor") { clearInterval(E.renderTimer); E.renderTimer = 0; return; }
    await loadBase(false);
  }, 8000);
}
