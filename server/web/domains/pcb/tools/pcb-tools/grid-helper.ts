// pcb-tools/grid-helper.ts — select-tool drags and PCB_GRID_HELPER's drag origin and magnetic snapping.
import type { BoardDoc, Mods, PcbCtx, Pt, PadInfo, SelectMove, SnapAnchor, SnapType } from "./types";
import { LOCKED_WARNING, overrideLocks } from "./actions";
import { isLocked } from "./groups";
import { padCovers, padsOf } from "./route-geom";
import { itemOnLayer, snapAllLayers } from "./snap-pairs";
import { K, S } from "./state";
import { anchorOf } from "./transforms";
import { MOVE_SNAP_MSG, angleSnapMode, displayConstraintsMsg } from "./draw-modes";
import { clone, corners, isList, pt, r6, rotator, samePt } from "./util";
import {
  TIER, axisXCandidate, axisYCandidate, lineCandidate, makeCompositeSnapId, makeDerivedSnapId, makePointSnapId, pointCandidate, resolveSnap, snapId,
  type SnapBox, type SnapCandidate, type SnapFeasibilityCallback, type SnapReferencePreference, type SnapResult, type SnapSourceContext, type SnapSubtype,
} from "./snap-resolver";
import { SnapInferenceProvider } from "./snap-inference";
import { intersectGeom, nearestPointOn, snapArc, snapEllipse, type SnapGeom } from "./snap-geom";
import { ELLIPSE_KINDS, ellipseOf } from "./ellipse";
import { footprintBox } from "./multichannel";
import { dimKnee, dimRead, dimUpdate, kiRotate, type DimModel } from "./dimensions";
import { appGlobal, editorState } from "./app-state";
import { root } from "../root";
import { cancelConstructionProposal, clearConstruction, dimensionBrackets, setDimensionBrackets, constructionBatchFor, constructionBatches, imageConstruction, isReferenceOnly, itemShapes, proposeConstructionItems, setConstructionChangeCallback, setReferenceOnlyPoints, shapeConstruction, shapeHit, snapLineClear, snapLineConfigure, snapLineConstruction, snapLineSetEnd, snapLineSetOrigin, snapLineSetSnappedAnchor, snapLineState, type CDrawable } from "./construction";

// ---------------------------------------------------------------- select-tool drags (PCB_SELECTION_TOOL → EDIT_TOOL::doMoveSelection / drag45)
// KiCad: a left-drag on a track slides the segment (attached ends follow), a via or graphic moves
// freely with the tracks ending on it stretching along.  app.js calls onSelectDown when its own
// footprint hit-test found nothing on the footprint's geometry; the capture-phase stage listeners
// below then drive the drag while app.js's select tool stays passive.
export function beginSelectDrag(ctx: PcbCtx, it: KItem, mm: Pt) {
  if (isLocked(it.node) && !overrideLocks()) { ctx.toast(LOCKED_WARNING, 3500); return false; }
  const m: SelectMove = { ids: [it.id], start: snapCursor(ctx, mm, new Set([it.id]), {}).p, orig: new Map(), ends: [], last: [0, 0], moved: false };   // a held-button drag: no warp, the cursor is the reference
  m.aux = m.start.slice(); snapLineClear(); clearConstruction();   // SetAuxAxes( true, dragOrigin ); a new grid helper
  m.orig.set(it.id, clone(it.node));
  if (it.kind === "via") {                                        // tracks ending on the via stretch with it
    const at = pt(it.node, "at");
    for (const sg of ctx.doc.items.values()) { if (sg.kind !== "segment" && sg.kind !== "arc") continue; for (const key of ["start", "end"]) { const q = pt(sg.node, key); if (q && at && samePt(q, at)) { m.ends.push({ id: sg.id, key }); if (!m.orig.has(sg.id)) m.orig.set(sg.id, clone(sg.node)); } } }
  }
  S.move = m; S.sel = new Set([it.id]); displayConstraintsMsg(MOVE_SNAP_MSG[angleSnapMode()]!); return true;
}
// ---------------------------------------------------------------- PCB_GRID_HELPER: drag origin and magnetic snapping
export const SNAP_SCREEN_RADIUS = 25;   // libs/snap snap_resolver.h: the magnetic range in screen pixels
export const SNAP_HYSTERESIS_PX = 5;    // ADVANCED_CFG::m_SnapHysteresis: snap in at range - 5 px, out at range + 5 px
/** PCB_GRID_HELPER::ANCHOR_FLAGS. */
export const ANCHOR_CORNER = 1, ANCHOR_OUTLINE = 2, ANCHOR_SNAPPABLE = 4, ANCHOR_ORIGIN = 8, ANCHOR_CONSTRUCTED = 64;
/** MAGNETIC_SETTINGS (pcbnew_settings.cpp): pads and tracks capture the cursor in the track tool only, graphics always. */
export type MagneticOption = "never" | "trackTool" | "always";
export interface MagneticSettings { pads: MagneticOption; tracks: MagneticOption; graphics: boolean }
export const MAGNETIC_DEFAULTS: MagneticSettings = { pads: "trackTool", tracks: "trackTool", graphics: true };
export const magneticSettings = (): MagneticSettings => Object.assign({}, MAGNETIC_DEFAULTS, S.magnetic || {});
/** computeAnchors' options: the Selection Filter (drag origins only), the reference position, hidden layers. */
export interface AnchorOpts { filter?: Record<string, boolean | undefined> | null; hidden?: Set<string> | null; magnetic?: MagneticSettings | null; /** GetGrid().y when the grid is not square (gridPitch is its x) */ gridY?: number; /** PAD_EDGE_SNAP_PIXELS in mm at this zoom: how near a pad's edge the cursor snaps onto it */ padEdge?: number }
/** PCB_GRID_HELPER PAD_EDGE_SNAP_PIXELS: how near (screen pixels) the cursor must be to a pad's edge to snap onto it. */
export const PAD_EDGE_SNAP_PIXELS = 6;
/**
 * The point of a pad's outline nearest `ref` (SHAPE_LINE_CHAIN::NearestPoint on GetEffectivePolygon): circles, ovals,
 * rectangles and rounded rectangles exactly, other shapes by their box.
 */
export function padEdgeNearest(p: PadInfo, ref: Pt): Pt {
  const cx = p.x + rotator(p.rot)(p.off[0], p.off[1])[0], cy = p.y + rotator(p.rot)(p.off[0], p.off[1])[1];
  const [lx, ly] = rotator(-p.rot)(ref[0] - cx, ref[1] - cy); const hw = p.w / 2, hh = p.h / 2;
  let rr = 0;
  if (p.shape === "circle") rr = hw; else if (p.shape === "oval") rr = Math.min(hw, hh);
  else if (p.shape === "roundrect") { const r = K.kid(p.node, "roundrect_rratio"); rr = Math.min(hw, hh, (r ? K.num(r[1]) : 0.25) * Math.min(p.w, p.h)); }
  const iw = Math.max(0, hw - rr), ih = Math.max(0, hh - rr);
  let qx: number, qy: number;
  if (Math.abs(lx) <= iw && Math.abs(ly) <= ih) {   // inside the inner box: straight out to the nearer side
    if (hw - Math.abs(lx) <= hh - Math.abs(ly)) { qx = Math.sign(lx || 1) * hw; qy = ly; } else { qx = lx; qy = Math.sign(ly || 1) * hh; }
  } else {
    const cx2 = Math.max(-iw, Math.min(iw, lx)), cy2 = Math.max(-ih, Math.min(ih, ly)), dx = lx - cx2, dy = ly - cy2, d = Math.hypot(dx, dy);
    if (rr > 0) { qx = cx2 + (dx / d) * rr; qy = cy2 + (dy / d) * rr; }
    else { qx = Math.max(-hw, Math.min(hw, lx)); qy = Math.max(-hh, Math.min(hh, ly)); }
  }
  const [x, y] = rotator(p.rot)(qx, qy); return [cx + x, cy + y];
}
const C = ANCHOR_CORNER, O = ANCHOR_OUTLINE, SN = ANCHOR_SNAPPABLE, OR = ANCHOR_ORIGIN, CO = ANCHOR_CONSTRUCTED;
/** SHAPE_LINE_CHAIN::NearestPoint on a closed chain. */
function nearestOnChain(pts: Pt[], ref: Pt): Pt | null {
  let best: Pt | null = null, bd = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length]; const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    let t = l2 ? ((ref[0] - a[0]) * dx + (ref[1] - a[1]) * dy) / l2 : 0; t = Math.max(0, Math.min(1, t));
    const q: Pt = [a[0] + t * dx, a[1] + t * dy], d = Math.hypot(q[0] - ref[0], q[1] - ref[1]); if (d < bd) { bd = d; best = q; }
  }
  return best;
}
const xyPts = (P: SNode | null | undefined): Pt[] => { const out: Pt[] = []; if (P) for (const xy of P.slice(1)) if (isList(xy) && xy[0] === "xy") out.push([K.num(xy[1]), K.num(xy[2])]); return out; };
/**
 * The snap points an item offers (PCB_GRID_HELPER::computeAnchors), each with its ANCHOR_FLAGS (`f`) and POINT_TYPE
 * (`t`).  aFrom (the items being moved; the Selection Filter decides which kinds give a drag origin): a footprint's
 * position and the middle of its box, the centre of a pad the mouse is inside; a track's ends and its middle (origin
 * only); an arc's ends and mid point; shapes by their ends, corners, centres, middles and quadrants.  Otherwise (the
 * items snapped to): pads and tracks only as the magnetic settings say (always / in the track tool / never), graphics
 * when "snap to graphics" is on, with a pad's outline points and hole.  Text gives its position as an origin only.
 * `mouse` is aRefPos: the pad test and the nearest point on a polygon or zone outline use it.
 */
export function itemAnchors(it: KItem, from: boolean, mouse: Pt | null, gridPitch: number, opts?: AnchorOpts | null): SnapAnchor[] {
  const out: SnapAnchor[] = []; const n = it.node, k = it.kind;
  const f = (opts && opts.filter) || null, mag = (opts && opts.magnetic) || magneticSettings();
  const off = (key: string) => from && !!f && f[key] === false;
  // the anchor is on a graphic shape (GetSnapped() is a PCB_SHAPE: lines, rectangles, circles, arcs, polygons, beziers, text boxes)
  const isShape = /^gr_(line|rect|circle|arc|poly|curve|text_box)$/.test(it.kind);
  const add = (p: Pt | null | undefined, flags: number, t?: SnapType) => { if (p) { const a = [p[0], p[1]] as SnapAnchor; a.t = t || "none"; a.f = flags; a.id = it.id; if (isShape) a.shape = true; out.push(a); } };
  const rectPoints = (x0: number, y0: number, x1: number, y1: number) => {   // addRectPoints: the centre, the corners, the middle of each side
    const fl = C | SN; add([(x0 + x1) / 2, (y0 + y1) / 2], fl, "center");
    for (const p of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) add(p, fl, "corner"); for (const p of [[(x0 + x1) / 2, y0], [x1, (y0 + y1) / 2], [(x0 + x1) / 2, y1], [x0, (y0 + y1) / 2]]) add(p, fl, "mid");
  };
  const shape = (kind: string) => {   // handleShape
    const a = pt(n, "start"), b = pt(n, "end");
    if (kind === "gr_circle") {
      const c = pt(n, "center"); if (!c || !b) return; const r = Math.hypot(b[0] - c[0], b[1] - c[1]);
      add(c, OR | SN, "center"); for (const [dx, dy] of [[-r, 0], [r, 0], [0, -r], [0, r]]) add([c[0] + dx, c[1] + dy], O | SN, "quadrant");
    } else if (kind === "gr_arc") {
      const m = pt(n, "mid"); add(a, C | SN, "end"); add(b, C | SN, "end"); add(m, C | SN, "mid");
      const arc = a && m && b ? K.arcFrom3(a, m, b) : null; if (arc) add([arc.x, arc.y], OR | SN, "center");
    } else if (kind === "gr_rect" || kind === "gr_text_box") {
      if (a && b) { const [x0, y0, x1, y1] = corners(a, b); rectPoints(x0, y0, x1, y1); }
      else { const P = xyPts(K.kid(n, "pts")); for (const p of P) add(p, C | SN, "corner"); if (P.length && mouse) add(nearestOnChain(P, mouse), O); }   // a turned text box is a polygon
    } else if (kind === "gr_line") {
      add(a, C | SN, "end"); add(b, C | SN, "end"); if (a && b) add([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], C | SN, "mid");
    } else if (kind === "gr_poly") {
      const P = xyPts(K.kid(n, "pts")); for (const p of P) add(p, C | SN, "corner");
      if (P.length) add(nearestOnChain(P, mouse || P[0]), O);
    } else if (kind === "gr_curve") {
      const P = xyPts(K.kid(n, "pts")); if (P.length) { add(P[0], C | SN, "end"); add(P[P.length - 1], C | SN, "end"); add(P[0], OR | SN); }
    }
  };
  if (k === "footprint") {
    // the pads: only one the reference position is inside; a drag origin gets its centre, a snap target its outline too
    if (mouse && (from ? !off("pads") : mag.pads === "always")) for (const p of padsOf(it)) {
      const edge = !from && opts && opts.padEdge ? opts.padEdge : 0;
      if (!padCovers(edge ? { ...p, w: p.w + 2 * edge, h: p.h + 2 * edge, off: p.off } as PadInfo : p, mouse[0], mouse[1])) continue;
      add([p.x, p.y], OR | SN, "center"); if (from) continue;
      const firstPadAnchor = out.length;
      const R = rotator(p.rot), at = (lx: number, ly: number): Pt => { const [x, y] = R(lx + p.off[0], ly + p.off[1]); return [p.x + x, p.y + y]; };
      const hw = p.w / 2, hh = p.h / 2;
      if (p.shape === "circle") { for (const [dx, dy] of [[0, -hw], [hw, 0], [0, hw], [-hw, 0]]) add([p.x + p.off[0] + dx, p.y + p.off[1] + dy], O | SN, "quadrant"); }
      else if (p.shape === "oval") { add(at(0, 0), O | SN, "center"); for (const q of [[-hw, 0], [hw, 0], [0, -hh], [0, hh]]) add(at(q[0], q[1]), O | SN, "quadrant"); }
      else { const cs: Pt[] = [at(-hw, hh), at(hw, hh), at(hw, -hh), at(-hw, -hh)]; for (let i = 0; i < 4; i++) { const a = cs[i], b = cs[(i + 1) % 4]; add(a, O | SN, "corner"); add([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], O | SN, "mid"); } }
      const dr = K.kid(p.node, "drill"); const dv = dr ? dr.slice(1).filter((v) => typeof v === "number" || (typeof v === "string" && isFinite(Number(v)))) : [];
      // snap to pad edges: the outline's point nearest the cursor, within a few pixels and no corner or midpoint nearer
      if (edge) { const q = padEdgeNearest(p, mouse); if (Math.hypot(q[0] - mouse[0], q[1] - mouse[1]) <= edge && !out.slice(firstPadAnchor).some((a) => Math.hypot(a[0] - q[0], a[1] - q[1]) <= edge)) add(q, O | SN, "onElement"); }
      if (dv.length) { const r = K.num(dv[0]) / 2; add([p.x, p.y], O | SN, "center"); for (const [dx, dy] of [[0, -r], [r, 0], [0, r], [-r, 0]]) add([p.x + dx, p.y + dy], O | SN, "quadrant"); }
    }
    if (off("footprints")) return out;
    const pos = anchorOf(it); add(pos, OR | SN, "center");
    if (it.bbox) { const c = [(it.bbox[0] + it.bbox[2]) / 2, (it.bbox[1] + it.bbox[3]) / 2]; const g = gridPitch || 0, gy = opts && opts.gridY && opts.gridY > 0 ? opts.gridY : g; if (Math.hypot(c[0] - pos[0], c[1] - pos[1]) > Math.hypot(g, gy)) add(c, OR | SN, "center"); }   // |grid|: GetGrid() as a vector
    return out;
  }
  if (k === "segment" || k === "arc") {
    if (from ? off("tracks") : mag.tracks !== "always") return out;
    const a = pt(n, "start"), b = pt(n, "end"); add(a, C | SN, "end"); add(b, C | SN, "end");
    if (k === "arc") {   // GetArcAnchors: the stored mid point; the derived centre only for other items
      const m = pt(n, "mid"); add(m, C | SN, "mid");
      if (!from) { const arc = a && m && b ? K.arcFrom3(a, m, b) : null; if (arc) add([arc.x, arc.y], OR, "center"); }
    } else if (a && b) add([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], OR, "mid");
    return out;
  }
  if (k === "via") { if (from ? off("vias") : mag.tracks !== "always") return out; add(K.atOf(n).slice(0, 2), OR | C | SN, "center"); return out; }
  if (k === "target") { add(K.atOf(n).slice(0, 2), OR | C | SN, "center"); return out; }
  if (k === "point") { if (!off("points")) add(K.atOf(n).slice(0, 2), OR | SN, "center"); return out; }
  if (k === "gr_line" || k === "gr_arc" || k === "gr_circle" || k === "gr_rect" || k === "gr_poly" || k === "gr_curve") { if (from ? off("graphics") : !mag.graphics) return out; shape(k); return out; }
  if (k === "gr_text_box") { if (from ? off("text") : !mag.graphics) return out; shape(k); return out; }
  if (k === "table") {
    if (from ? off("text") : !mag.graphics) return out; const b = it.bbox; if (!b) return out;
    add([b[0], b[1]], C | SN, "end"); add([b[0], b[3]], C | SN, "end"); add([b[2], b[1]], C | SN, "end"); add([b[2], b[3]], C | SN, "end"); add([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], OR, "mid");
    return out;
  }
  if (k === "zone") {
    if (off("zones")) return out;
    const P: Pt[] = []; for (const poly of K.kids(n, "polygon")) for (const p of xyPts(K.kid(poly, "pts"))) P.push(p);   // CIterateWithHoles: the outline and its holes
    for (const p of P) add(p, C | SN, "corner");
    if (P.length) add(nearestOnChain(P, mouse || P[0]), O);
    return out;
  }
  if (k === "dimension") {
    if (off("dimensions")) return out;
    const m = dimRead(n) as DimModel; try { dimUpdate(m); } catch (e) { /* a dimension the model cannot update: its feature points still count */ }
    const mm = (p: Pt | null | undefined): Pt | null => (p ? [p[0] / 1e6, p[1] / 1e6] : null), ty = m.type;
    if (ty === "aligned" || ty === "orthogonal") { add(mm(m.crossbarStart), C | SN); add(mm(m.crossbarEnd), C | SN); add(mm(m.start), C | SN); add(mm(m.end), C | SN); }
    else if (ty === "center") { add(mm(m.start), C | SN); add(mm(m.end), C | SN); let r: Pt = [m.end[0] - m.start[0], m.end[1] - m.start[1]]; for (let i = 0; i < 2; i++) { r = kiRotate(r, -90); add(mm([m.start[0] + r[0], m.start[1] + r[1]]), C | SN); } }
    else if (ty === "radial") { add(mm(m.start), C | SN); add(mm(m.end), C | SN); add(mm(dimKnee(m)), C | SN); add(mm(m.textPos), C | SN); }
    else if (ty === "leader") { add(mm(m.start), C | SN); add(mm(m.end), C | SN); add(mm(m.textPos), C | SN); }
    return out;
  }
  if (k === "gr_text" || k === "property" || k === "fp_text") { if (!off("text")) add(K.atOf(n).slice(0, 2), OR); return out; }
  if (k === "image") { if (off("graphics")) return out; const b = it.bbox; if (b) rectPoints(b[0], b[1], b[2], b[3]); return out; }
  if (k === "barcode") { if (off("other")) return out; add(K.atOf(n).slice(0, 2), OR, "center"); const b = it.bbox; if (b) rectPoints(b[0], b[1], b[2], b[3]); return out; }
  return out;
}
/** nearestAnchor( aPos, aFlags ): the nearest anchor that carries every flag asked for. */
export function nearestAnchor(anchors: SnapAnchor[], pos: Pt, flags: number): SnapAnchor | null {
  let best: SnapAnchor | null = null, bd = Infinity;
  for (const a of anchors) { if (((a.f || 0) & flags) !== flags) continue; const d = (a[0] - pos[0]) ** 2 + (a[1] - pos[1]) ** 2; if (d < bd) { bd = d; best = a; } }
  return best;
}
/**
 * PCB_GRID_HELPER::BestDragOrigin: of the moved items' anchors (aFrom, under the Selection Filter; a group gives its
 * members'), the nearest origin or corner; an outline anchor (a circle's quadrant, the nearest point on a polygon or
 * zone outline) wins only when that origin / corner is more than 50 px away and the outline point is nearer.  The
 * mouse itself when they offer none.  `mmPerPx` turns the 50 px into board units (0: the outline never wins).
 */
export function bestDragOrigin(doc: BoardDoc, ids: Iterable<string>, mouse: Pt, gridPitch: number, opts?: (AnchorOpts & { mmPerPx?: number }) | null) {
  const all: SnapAnchor[] = [], seen = new Set<string>();
  const take = (id: string, f: AnchorOpts | null | undefined, depth: number) => {
    const it = doc.items.get(id); if (!it || seen.has(id) || depth > 32) return; seen.add(id);
    if (it.kind === "group" || it.kind === "generated") { const m = K.kid(it.node, "members"); for (const mid of m ? m.slice(1).map(K.str) : []) take(mid, { hidden: f ? f.hidden : null, magnetic: f ? f.magnetic : null, gridY: f ? f.gridY : undefined }, depth + 1); return; }   // PCB_GROUP_T: its items, without the filter
    for (const p of itemAnchors(it, true, mouse, gridPitch, f)) all.push(p);
  };
  const idArr = Array.from(ids); for (const id of idArr) take(id, opts, 0);
  const dist = (a: SnapAnchor) => Math.hypot(a[0] - mouse[0], a[1] - mouse[1]);
  const outline = nearestAnchor(all, mouse, O), corner = nearestAnchor(all, mouse, C), origin = nearestAnchor(all, mouse, OR);
  let best: SnapAnchor | null = null, min = Infinity;
  if (origin) { min = dist(origin); best = origin; }
  if (corner) { const d = dist(corner); if (d < min) { min = d; best = corner; } }
  if (outline) { const d = dist(outline), far = 50 * ((opts && opts.mmPerPx) || 0); if (far > 0 && min > far && d < min) best = outline; }
  const ret = best ? [r6(best[0]), r6(best[1])] : mouse.slice();
  // setLayoutReference: where on the moving bounds the drag origin is (a pad centre is an anchor point)
  if (best) {
    let bounds: SnapBox | null = null, padCenter = false;
    for (const id of idArr) { const it = doc.items.get(id); if (!it) continue; const b = layoutBounds(it); if (b) bounds = mergeBox(bounds, b); }
    if (best.t === "center") for (const id of idArr) { const it = doc.items.get(id); if (it && it.kind === "footprint" && padsOf(it).some((p) => Math.abs(p.x - best![0]) < 1e-6 && Math.abs(p.y - best![1]) < 1e-6)) padCenter = true; }
    setLayoutReference(toIU(ret), bounds, padCenter);
  } else setLayoutReference(toIU(ret), null, false);
  return ret;
}
const FP_SHAPES: Record<string, string> = { fp_line: "gr_line", fp_rect: "gr_rect", fp_circle: "gr_circle", fp_arc: "gr_arc", fp_poly: "gr_poly", fp_curve: "gr_curve" };
/**
 * The anchors an item offers to snap TO (aFrom false) under the layer filter (computeAnchors' itemIsSnappable:
 * aMatchLayers & aItem.GetLayerSet() per view item).  queryVisible returns a footprint's children as their own view
 * items, so the footprint's origin / middle follow the footprint's layer and each footprint graphic its own layer
 * (PCB_SHAPE_T: magnetic graphics).  `only` empty = every layer (MAGNETIC_SETTINGS::allLayers).  `ref` is the cursor
 * (aRefPos): a pad gives its anchors only while the cursor is inside it.
 */
export function snapAnchors(it: KItem, only: string, gridPitch: number, ref?: Pt | null, opts?: AnchorOpts | null): SnapAnchor[] {
  if (it.kind !== "footprint") return !only || itemOnLayer(it, only) ? itemAnchors(it, false, ref || null, gridPitch, opts) : [];
  const out: SnapAnchor[] = !only || it.layer === only ? itemAnchors(it, false, ref || null, gridPitch, opts) : [];
  const mag = (opts && opts.magnetic) || magneticSettings(); if (!mag.graphics) return out;
  const hidden = opts && opts.hidden;
  const [fx, fy, fa] = K.atOf(it.node); const R = rotator(fa);
  for (const c of it.node) {
    if (!isList(c)) continue; const kind = FP_SHAPES[String(c[0])]; if (!kind) continue;
    const l = K.kid(c as SNode, "layer"); const layer = l ? K.str(l[1]) : "";
    if ((only && layer !== only) || (hidden && hidden.has(layer))) continue;
    const local: Pt | null = ref ? (() => { const [x, y] = rotator(-fa)(ref[0] - fx, ref[1] - fy); return [x, y] as Pt; })() : null;
    for (const p of itemAnchors({ id: it.id, kind, node: c as SNode, layer, geom: [] } as unknown as KItem, false, local, gridPitch, opts)) { const [x, y] = R(p[0], p[1]); const q = [fx + x, fy + y] as SnapAnchor; q.t = p.t; q.f = p.f; q.id = it.id; if (p.shape) q.shape = true; out.push(q); }
  }
  return out;
}
/** GRID_HELPER::computeSnapRanges (mm): the capture range, where a new anchor snaps in and where the held one lets go. */
export function snapRanges(pxPerMm: number, gridOn: boolean, gridPitch: number) {
  const scale = SNAP_SCREEN_RADIUS / Math.max(1e-6, pxPerMm || 4), hyst = SNAP_HYSTERESIS_PX / Math.max(1e-6, pxPerMm || 4);
  const range = gridOn && gridPitch ? Math.min(scale, gridPitch) : scale;
  return { scale, range, in: Math.max(0, range - hyst), out: range + hyst, rankingHysteresis: SNAP_HYSTERESIS_PX / SNAP_SCREEN_RADIUS };
}
/** Hidden layers and object classes of the editor (PCB_GRID_HELPER::queryVisible: only what is shown can be snapped to). */
function snapVisibility(ctx: PcbCtx): { hidden: Set<string> | null; hiddenItem: (it: KItem) => boolean } {
  const hidden = appGlobal(() => editorState()!.hiddenLayers as Set<string> | null, null) || null;
  const allowed = root.CollabEditor && (root.CollabEditor as { objectHidden?: (it: KItem) => boolean }).objectHidden;
  return { hidden, hiddenItem: (it) => (!!hidden && hidden.size > 0 && !K.itemVisible(it, hidden)) || (!!allowed && allowed(it)) };
}
// ---------------------------------------------------------------- GRID_HELPER's state the tools set
/** The grid helper's settings a tool sets for its frames (one grid helper drives the cursor at a time). */
const GH = {
  /** SetAngleRestriction: the branches every step degrees out of the origin */
  angleOrigin: null as Pt | null, angleStep: 0, retainedAngleBranch: null as string | null,
  /** SetPointEditProfile */ pointEdit: false,
  /** SetStationarySelfGeometry: the edited item's points and segments that stay put (mm) */
  selfPoints: [] as Pt[], selfSegments: [] as [Pt, Pt][],
  /** m_layoutReferencePreference (setLayoutReference: what the drag origin was on the moving bounds) */
  layoutReference: { kind: "NONE", horizontalFeature: -1, verticalFeature: -1 } as SnapReferencePreference,
  /** SetSuppressedSnapSubtypes */ suppressed: new Set<SnapSubtype>(),
  /** SetConstructionGeometryEnabled: a picker that has no use for extensions turns them off */ constructionGeometry: true,
};
/** PCB_GRID_HELPER::SetConstructionGeometryEnabled */
export function setConstructionGeometryEnabled(on: boolean): void { GH.constructionGeometry = on; }
/** GRID_HELPER::SetAngleRestriction: the snap held to the branches every `stepDeg` degrees out of `origin` (null: none). */
export function setAngleRestriction(origin: Pt | null, stepDeg: number): void {
  GH.angleOrigin = origin ? [origin[0], origin[1]] : null; GH.angleStep = stepDeg;
  if (!GH.angleOrigin) GH.retainedAngleBranch = null;
}
/** GRID_HELPER::SetPointEditProfile */
export function setPointEditProfile(on: boolean): void { GH.pointEdit = on; }
/** GRID_HELPER::SetStationarySelfGeometry */
export function setStationarySelfGeometry(points: Pt[], segments: [Pt, Pt][]): void { GH.selfPoints = points.map((p) => [p[0], p[1]]); GH.selfSegments = segments.map(([a, b]) => [[a[0], a[1]], [b[0], b[1]]]); }
/** PCB_GRID_HELPER::SetSuppressedSnapSubtypes */
export function setSuppressedSnapSubtypes(s: Iterable<SnapSubtype>): void { GH.suppressed = new Set(s); }
/** GRID_HELPER::classifyReference: an anchor point (a pad centre), or the bounds feature (low / centre / high) nearest the point on each axis. */
export function classifyReference(p: Pt, b: SnapBox, anchorPoint: boolean): SnapReferencePreference {
  if (anchorPoint) return { kind: "ANCHOR_POINT", horizontalFeature: -1, verticalFeature: -1 };
  const c = [b[0] + Math.trunc((b[2] - b[0]) / 2), b[1] + Math.trunc((b[3] - b[1]) / 2)];
  const nearest = (v: number, f: number[]) => { let best = 0; for (let i = 1; i < 3; ++i) if (Math.abs(v - f[i]) < Math.abs(v - f[best])) best = i; return best; };
  return { kind: "BOUNDS_FEATURE", horizontalFeature: nearest(p[0], [b[0], c[0], b[2]]), verticalFeature: nearest(p[1], [b[1], c[1], b[3]]) };
}
/** GRID_HELPER::setLayoutReference (IU) */
export function setLayoutReference(p: Pt, b: SnapBox | null, anchorPoint: boolean): void {
  GH.layoutReference = b ? classifyReference(p, b, anchorPoint) : { kind: "NONE", horizontalFeature: -1, verticalFeature: -1 };
}
/** The grid helper's state, for the tests and the overlay. */
export function gridHelperState() { return { ...GH, stickySnapIds: lastAccepted.slice(), dimensionBrackets: dimensionBrackets() }; }
/** PCB_GRID_HELPER::ClearSnapFeedback: no held anchor, no brackets, no snap line. */
export function clearSnapFeedback(): void { S.snapItem = null; setDimensionBrackets([]); snapLineClear(); }

const IU_PER_MM_ = 1e6;
const toIU = (p: Pt): [number, number] => [Math.round(p[0] * IU_PER_MM_), Math.round(p[1] * IU_PER_MM_)];
const toMm = (p: Pt): Pt => [r6(p[0] / IU_PER_MM_), r6(p[1] / IU_PER_MM_)];
const boxIU = (b: number[]): SnapBox => [Math.round(b[0] * IU_PER_MM_), Math.round(b[1] * IU_PER_MM_), Math.round(b[2] * IU_PER_MM_), Math.round(b[3] * IU_PER_MM_)];
const mergeBox = (a: SnapBox | null, b: SnapBox): SnapBox => (a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : b);
/** KICAD_T of the item kinds the snap ids name (SNAP_STABLE_ID::featureIndex of an ITEM_GEOMETRY path) */
const KICAD_T: Record<string, number> = { footprint: 4, pad: 5, gr_line: 6, gr_rect: 6, gr_circle: 6, gr_arc: 6, gr_poly: 6, gr_curve: 6, gr_ellipse: 6, gr_ellipse_arc: 6, image: 7, segment: 11, arc: 12, via: 13 };
const uuidOf = (n: SNode | null | undefined): string | null => { const u = n ? K.kid(n, "uuid") || K.kid(n, "tstamp") : null; return u ? String(K.str(u[1])) : null; };
/** A drawn arc (canvas centre, radius, angles) as a SHAPE_ARC through its start, middle and end (IU). */
function arcFromAngles(c: Pt, r: number, a0: number, a1: number, anticlockwise: boolean): SnapGeom {
  const TWO = 2 * Math.PI; let sweep = anticlockwise ? a0 - a1 : a1 - a0; sweep = ((sweep % TWO) + TWO) % TWO || TWO;
  const am = anticlockwise ? a0 - sweep / 2 : a0 + sweep / 2, at = (a: number): [number, number] => toIU([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]);
  return snapArc(at(a0), at(am), at(anticlockwise ? a0 - sweep : a0 + sweep));
}
/** A construction drawable as an INTERSECTABLE_GEOM (IU), or null for a point. */
function consGeom(d: CDrawable): SnapGeom | null {
  if (d.t === "line" || d.t === "half" || d.t === "seg") return { t: d.t, a: toIU(d.a), b: toIU(d.b) };
  if (d.t === "circle") return { t: "circle", c: toIU(d.c), r: Math.round(d.r * IU_PER_MM_) };
  if (d.t === "arc") return arcFromAngles(d.c, d.r, d.a0, d.a1, d.anticlockwise);
  return null;
}
/** One board item the snap sees: its key (a footprint graphic is "fp#n"), uuid, KICAD_T, layer and INTERSECTABLE_GEOM. */
interface SnapIntersectable { key: string; owner: string; uuid: string; type: number; layer: string; geom: SnapGeom }
/**
 * BoardItemIntersectable (pcbnew/tools/board_item_geometry.cpp) over an item and, for a footprint, its graphics
 * (queryVisible returns them as their own view items): a segment's SEG, a circle, an arc's SHAPE_ARC, a rectangle's
 * BOX2I::ByCorners, an ellipse or elliptical arc, a track's SEG or arc, a reference image's bounding box.
 */
function boardIntersectables(it: KItem, only: string, hidden: Set<string> | null): SnapIntersectable[] {
  const out: SnapIntersectable[] = [], own = uuidOf(it.node) || it.id;
  const onLayer = (l: string) => !(only && l !== only) && !(hidden && hidden.has(l));
  const node = (k: string): Pt | null => { const c = K.kid(it.node, k); return c ? [K.num(c[1]), K.num(c[2])] : null; };
  if (it.kind === "segment" || it.kind === "arc") {
    const l = it.layer || ""; if (!onLayer(l)) return out;
    const s = node("start"), e = node("end"), m = node("mid"); if (!s || !e) return out;
    out.push({ key: it.id, owner: it.id, uuid: own, type: KICAD_T[it.kind], layer: l, geom: it.kind === "arc" && m ? snapArc(toIU(s), toIU(m), toIU(e)) : { t: "seg", a: toIU(s), b: toIU(e) } });
    return out;
  }
  if (it.kind === "image") { if (it.bbox) { const b = boxIU(it.bbox); out.push({ key: it.id, owner: it.id, uuid: own, type: KICAD_T.image, layer: it.layer || "", geom: { t: "box", a: [b[0], b[1]], b: [b[2], b[3]] } }); } return out; }
  if (ELLIPSE_KINDS.has(it.kind)) {
    const l = it.layer || "", e = ellipseOf(it.node); if (!e || !onLayer(l)) return out;
    const full = it.kind === "gr_ellipse";
    out.push({ key: it.id, owner: it.id, uuid: own, type: 6, layer: l, geom: snapEllipse(toIU([e.cx, e.cy]), e.major * IU_PER_MM_, e.minor * IU_PER_MM_, e.rotation, full ? null : e.start, full ? null : e.end) });
    return out;
  }
  for (const s of itemShapes(it)) {
    if (!onLayer(s.layer)) continue;
    const sh = s.shape, i = s.key.indexOf("#"), child = i >= 0 ? it.node[+s.key.slice(i + 1)] as SNode : null, uuid = (child && uuidOf(child)) || (i >= 0 ? s.key : own);
    let geom: SnapGeom | null = null;
    if (sh.kind === "line") geom = { t: "seg", a: toIU(sh.start), b: toIU(sh.end) };
    else if (sh.kind === "circle" && sh.center) geom = { t: "circle", c: toIU(sh.center), r: Math.round(Math.hypot(sh.end[0] - sh.center[0], sh.end[1] - sh.center[1]) * IU_PER_MM_) };
    else if (sh.kind === "arc" && sh.mid) geom = snapArc(toIU(sh.start), toIU(sh.mid), toIU(sh.end));
    else if (sh.kind === "rect") { const a = toIU(sh.start), b = toIU(sh.end); geom = { t: "box", a: [Math.min(a[0], b[0]), Math.min(a[1], b[1])], b: [Math.max(a[0], b[0]), Math.max(a[1], b[1])] }; }
    if (geom) out.push({ key: s.key, owner: it.id, uuid, type: 6, layer: s.layer, geom });
  }
  return out;
}
/** PCB_GRID_HELPER::layoutBounds: a footprint without its texts, any other item its bounding box (IU). */
function layoutBounds(it: KItem): SnapBox | null { const b = it.kind === "footprint" ? footprintBox(it) : it.bbox; return b ? boxIU(b) : null; }
/** The view's visible area in board mm (KIGFX::VIEW::GetViewport), or null when the editor has no stage. */
function viewportOf(ctx: PcbCtx): number[] | null {
  try {
    const st = ctx.stage as HTMLElement | undefined; if (!st || !ctx.worldMm || typeof st.getBoundingClientRect !== "function") return null;
    const r = st.getBoundingClientRect(); if (!r.width || !r.height) return null;
    // all four corners: a turned view's screen is a turned quad in the design
    const q = [ctx.worldMm({ clientX: r.left, clientY: r.top }), ctx.worldMm({ clientX: r.right, clientY: r.top }), ctx.worldMm({ clientX: r.right, clientY: r.bottom }), ctx.worldMm({ clientX: r.left, clientY: r.bottom })];
    return [Math.min(...q.map((p) => p[0])), Math.min(...q.map((p) => p[1])), Math.max(...q.map((p) => p[0])), Math.max(...q.map((p) => p[1]))];
  } catch { return null; }
}
/** SNAP_INFERENCE_SETTINGS (Preferences > Snapping > Snap Inference). */
export interface SnapInferenceSettings { objectGeometry: boolean; constructionExtensions: boolean; tangentNormal: boolean; alignmentDistribution: boolean }
/** snap_settings.h defaults: object geometry and construction extensions on, tangent / normal and alignment / distribution off */
export const SNAP_INFERENCE_DEFAULTS: SnapInferenceSettings = { objectGeometry: true, constructionExtensions: true, tangentNormal: false, alignmentDistribution: false };
/** PCB_GRID_HELPER::snapInferenceSettings: the editor's preference, construction extensions off when the caller turned them off */
export const snapInferenceSettings = (): SnapInferenceSettings => { const s = Object.assign({}, SNAP_INFERENCE_DEFAULTS, S.snapInference || {}); if (!GH.constructionGeometry) s.constructionExtensions = false; return s; };

/**
 * PCB_GRID_HELPER::ResolveSnap: one snap frame.  The visible items within half the snap range of the cursor give
 * their anchors (computeAnchors: the items' snap points, the construction geometry's free points and every crossing
 * of two items' or construction geometry's paths as a constructed PT_INTERSECTION anchor); the snap inference
 * (SNAP_INFERENCE_PROVIDER over the eligible items' paths, their layout bounds and the pad centres) adds the points on
 * and crossings of the paths (Object geometry), the tangent and normal contacts from a point edit's fixed leg
 * (Tangent / normal) and the alignments and equal gaps of the moving bounds (Alignment / distribution); the angle
 * restriction adds its two branches, a point edit its own stationary points, the grid its two axes; the snap line
 * point, the held anchor (while within the snap-out range), the nearest new anchor (within the snap-in range) and,
 * with the grid off, the nearest point on an element follow.  SNAP_RESOLVER ranks and accepts them; the first
 * accepted one with a presentation shows (the anchor marker and held anchor, the snap line, or the point on element)
 * and the accepted candidates' guides are drawn (applySnapResultGuides: the dimension brackets, the first snap line).
 * Shift turns object snapping off (grid.SetSnap( !MD_SHIFT )), Ctrl the grid.  `reference` is
 * aMovingReferencePoint: the point of the moving items the cursor stands for (the layout bounds follow it).
 */
export function snapCursor(ctx: PcbCtx, mm: Pt, skip: Set<string> | null, mods?: Mods | null, line?: SnapLines | null, feasible?: SnapFeasibilityCallback | null, reference?: Pt | null): { p: Pt; anchor: SnapAnchor | null; guide?: [Pt, Pt] | null; result?: SnapResult } {
  mods = mods || {};
  const gridOn = !!(ctx.snapOn && ctx.snap) && !(mods.ctrlKey || mods.metaKey);
  const enableSnap = !mods.shiftKey && !!ctx.doc;
  let g = gridOn ? ctx.snap(mm.slice()) : mm.slice();
  // GRID_HELPER::Align: an auxiliary axis (SetAuxAxes: the drag origin of a move) wins on each axis it is nearer than the grid
  if (gridOn && line && line.aux) g = alignAux(g, mm, line.aux);
  // configureAngleSnap: the move's snap line directions and origin (ClearSnapLine when the mode has none)
  if (line) { if (line.dirs.length) snapLineConfigure(line.origin, line.dirs); else snapLineClear(); }
  const useLines = !!line && line.dirs.length > 0;
  // a grid helper's construction geometry lives as long as the tool that owns it
  const owner = line ? "move" : "cursor"; if (owner !== consOwner) { clearConstruction(); consOwner = owner; }
  // computeSnapRanges( m_enableGrid ): scale = 25 px, range = min( scale, visible grid ), in / out = range -+ 5 px
  const R = snapRanges(ctx.pxPerMm || 4, gridOn, ctx.gridPitch || 0), range = R.range;
  const snapScale = R.scale * IU_PER_MM_, snapRange = Math.round(range * IU_PER_MM_);
  const inf = snapInferenceSettings();
  const constructionEnabled = enableSnap && inf.constructionExtensions;
  if (!constructionEnabled) clearConstruction();
  setConstructionChangeCallback(() => { if (ctx.requestRender) ctx.requestRender(); });
  const src = toIU(mm), nearestGrid = toIU(g);
  // MAGNETIC_SETTINGS::allLayers off: only what is on the active layer (ResolveSnap's LSET{ GetActiveLayer() })
  const only = snapAllLayers(ctx) ? "" : (K.pcbSizes.state.activeLayer || S.gfxLayer || S.layer || "");
  const vis = snapVisibility(ctx), opts: AnchorOpts = { hidden: vis.hidden, gridY: ctx.gridPitchY, padEdge: PAD_EDGE_SNAP_PIXELS / (ctx.pxPerMm || 4) };
  const doc = ctx.doc;
  // queryVisible( { the box of the snap range around the cursor }, aSkip )
  const half = range / 2, visibleItems: KItem[] = [];
  if (doc) for (const it of doc.items.values()) {
    if (skip && skip.has(it.id)) continue; const b = it.bbox;
    if (b && (mm[0] + half < b[0] || mm[0] - half > b[2] || mm[1] + half < b[1] || mm[1] - half > b[3])) continue;
    if (vis.hiddenItem(it)) continue;
    visibleItems.push(it);
  }
  // computeAnchors( visibleItems, origin, false, nullptr, &aLayers ): the items' anchors, the construction points,
  // and the crossings of every two intersectables of different items
  const anchors: SnapAnchor[] = [];
  if (enableSnap) for (const it of visibleItems) for (const p of snapAnchors(it, only, ctx.gridPitch, mm, opts)) anchors.push(p);
  const intersectables: { item: string | null; geom: SnapGeom }[] = [];
  const boardInter = new Map<string, SnapIntersectable[]>();
  for (const it of visibleItems) { const l = boardIntersectables(it, only, vis.hidden); boardInter.set(it.id, l); for (const x of l) intersectables.push({ item: x.key, geom: x.geom }); }
  const batches = (constructionEnabled ? constructionBatches() : []).concat(useLines ? [snapLineConstruction()] : []);
  for (const bt of batches) for (const ci of bt) for (const e of ci.drawables) {
    if (e.d.t === "pt") { const q = [e.d.p[0], e.d.p[1]] as SnapAnchor; q.t = "none"; q.f = SN | CO; if (ci.item) q.id = ci.item.split("#")[0]; anchors.push(q); continue; }
    if (e.d.t === "seg") continue;   // LINE, CIRCLE, HALF_LINE and SHAPE_ARC only
    const geom = consGeom(e.d); if (geom) intersectables.push({ item: ci.item, geom });
  }
  if (enableSnap) for (let i = 0; i < intersectables.length; ++i) for (let j = i + 1; j < intersectables.length; ++j) {
    const A = intersectables[i], B = intersectables[j];
    if (A.item === B.item) continue;   // an item and its own extension lie on top of each other
    for (const q of intersectGeom(B.geom, A.geom)) {
      const a = toMm(q) as SnapAnchor; a.t = "intersection"; a.f = SN | CO;
      const ids = [A.item, B.item].filter((x): x is string => !!x).map((x) => x.split("#")[0]); if (ids.length) a.id = ids[0];
      (a as SnapAnchor & { items?: string[] }).items = [A.item, B.item].filter((x): x is string => !!x);
      anchors.push(a);
    }
  }
  const nearest = nearestAnchor(anchors, mm, SN), nd = nearest ? Math.hypot(nearest[0] - mm[0], nearest[1] - mm[1]) : Infinity;

  // SNAP_SOURCE_CONTEXT
  const skipItems = skip && doc ? [...skip].map((id) => doc.items.get(id)).filter((x): x is KItem => !!x) : [];
  const ctxS: SnapSourceContext = { profile: skipItems.length ? "RIGID_PLACEMENT" : "PICKER", sourcePoint: src, movingReferencePoint: reference ? toIU(reference) : null, referencePreference: GH.layoutReference, stationarySelfFeatures: [], movingFeatures: [] };
  for (const it of skipItems) { const b = layoutBounds(it); if (b) ctxS.movingBounds = mergeBox(ctxS.movingBounds || null, b); }
  if (skipItems.length === 1) {
    const it = skipItems[0], node = (k: string): Pt | null => { const c = K.kid(it.node, k); return c ? [K.num(c[1]), K.num(c[2])] : null; };
    ctxS.movingItem = snapId("ITEM_GEOMETRY", uuidOf(it.node) || it.id);
    if (GH.pointEdit) ctxS.profile = "POINT_EDIT";
    const s = node("start"), e = node("end");
    const endpoints = (it.kind === "segment" || it.kind === "gr_line") && s && e ? [toIU(s), toIU(e)] : null;
    if (endpoints && GH.pointEdit) ctxS.stationarySourceLeg = (endpoints[0][0] - src[0]) ** 2 + (endpoints[0][1] - src[1]) ** 2 > (endpoints[1][0] - src[0]) ** 2 + (endpoints[1][1] - src[1]) ** 2 ? endpoints[0] : endpoints[1];
  }
  // the inference provider: the moving item's own stationary segments, the eligible items' paths, bounds and pad centres
  const provider = new SnapInferenceProvider();
  const inferenceEnabled = enableSnap && (inf.objectGeometry || inf.tangentNormal || inf.alignmentDistribution);
  const geometryEnabled = enableSnap && (inf.objectGeometry || inf.tangentNormal);
  if (geometryEnabled && ctxS.movingItem) GH.selfSegments.forEach(([a, b], i) => {
    const id = makeDerivedSnapId("SELF_SEGMENT", ctxS.movingItem!, i); ctxS.stationarySelfFeatures!.push(id);
    provider.addPath({ id, geometry: { t: "seg", a: toIU(a), b: toIU(b) } });
  });
  const mag = magneticSettings();
  const eligibleTarget = (kind: string, layerOk: boolean) => {
    if (!layerOk) return false;
    if (kind === "segment" || kind === "arc") return mag.tracks === "always";
    if (kind === "pad") return mag.pads === "always";
    return mag.graphics;
  };
  if (inferenceEnabled && doc) {
    if (geometryEnabled) for (const it of visibleItems) for (const x of boardInter.get(it.id) || []) {
      if (!eligibleTarget(it.kind, true)) continue;
      provider.addPath({ id: snapId("ITEM_GEOMETRY", x.uuid, x.type, 0), geometry: x.geom });
    }
    if (inf.alignmentDistribution && ctxS.movingBounds) {
      const vp = viewportOf(ctx);
      let mb = ctxS.movingBounds; if (ctxS.movingReferencePoint) mb = [mb[0] + src[0] - ctxS.movingReferencePoint[0], mb[1] + src[1] - ctxS.movingReferencePoint[1], mb[2] + src[0] - ctxS.movingReferencePoint[0], mb[3] + src[1] - ctxS.movingReferencePoint[1]];
      // alignment ignores separation along its guide, equal spacing only needs overlap across its axis: a cross of two strips
      const V = vp ? boxIU(vp) : null;
      const strips: SnapBox[] = [
        [mb[0] - snapRange, V ? V[1] : -Infinity, mb[2] + snapRange, V ? V[3] : Infinity],
        [V ? V[0] : -Infinity, mb[1] - snapRange, V ? V[2] : Infinity, mb[3] + snapRange],
      ].map((b) => (V ? [Math.max(b[0], V[0]), Math.max(b[1], V[1]), Math.min(b[2], V[2]), Math.min(b[3], V[3])] : b) as SnapBox);
      const inStrip = (b: SnapBox) => strips.some((s) => s[2] > s[0] && s[3] > s[1] && !(b[0] > s[2] || b[2] < s[0] || b[1] > s[3] || b[3] < s[1]));
      const layerOk = (it: KItem) => !only || itemOnLayer(it, only) || (it.kind === "footprint" && padsOf(it).some((p) => p.layers.includes(only) || p.layers.includes("*.Cu")));
      const boardTarget = "board";   // a board item's GetParent(): the BOARD
      const layoutItems: KItem[] = [];
      for (const it of doc.items.values()) {
        if (skip && skip.has(it.id)) continue;
        if (vis.hiddenItem(it) || it.kind === "group" || it.kind === "generated" || it.kind === "marker") continue;
        const b = layoutBounds(it); if (!b || !inStrip(b)) continue;
        layoutItems.push(it);
      }
      for (const it of layoutItems) {
        if (!eligibleTarget(it.kind, snapAllLayers(ctx) || layerOk(it))) continue;
        const b = layoutBounds(it); if (!b) continue;
        provider.addBounds({ id: snapId("ITEM_GEOMETRY", uuidOf(it.node) || it.id, KICAD_T[it.kind] || 0, 0), bounds: b, parent: boardTarget });
      }
      for (const it of layoutItems) {
        if (it.kind !== "footprint") continue;
        const fpUuid = uuidOf(it.node) || it.id;
        for (const p of padsOf(it)) {
          if (mag.pads !== "always" || (only && !snapAllLayers(ctx) && !p.layers.some((l) => l === only || l === "*.Cu" || (l === "F&B.Cu" && /\.Cu$/.test(only))))) continue;
          provider.addAlignmentPoint({ id: snapId("INTRINSIC_ANCHOR", uuidOf(p.node) || `${it.id}:${p.index}`), position: toIU([p.x, p.y]), parent: fpUuid });
        }
      }
    }
  }
  // the frame's candidates (SNAP_FRAME_INPUT), each with what shows when it wins (PRESENTATION)
  type Shown = { kind: "anchor"; anchor: SnapAnchor; propose: boolean } | { kind: "guide" } | { kind: "element" };
  const cands: SnapCandidate[] = [], shown = new Map<string, Shown>(); let retained: string | null = null;
  // emitAngleBranchCandidates: the two branches bracketing the cursor's angle out of the angle origin
  if (GH.angleOrigin && GH.angleStep > 0) {
    const ao = toIU(GH.angleOrigin);
    if (ao[0] !== src[0] || ao[1] !== src[1]) {
      const dx = src[0] - ao[0], dy = src[1] - ao[1], step = GH.angleStep * Math.PI / 180, lower = Math.floor(Math.atan2(dy, dx) / step);
      for (const branch of [lower, lower + 1]) {
        const a = branch * step, dir: Pt = [Math.cos(a), Math.sin(a)];
        cands.push(lineCandidate(snapId("ANGLE_BRANCH", "", 0, branch), TIER.ANGLE, "ANGLE_BRANCH", ao, dir, Math.abs(dx * dir[1] - dy * dir[0]) / snapScale));
      }
    }
  }
  if (enableSnap && inf.objectGeometry) cands.push(...provider.collectObjectGeometry(ctxS, snapRange));
  if (enableSnap && inf.tangentNormal && ctxS.stationarySourceLeg) cands.push(...provider.collectTangentNormal(ctxS, snapRange, true, true));
  if (enableSnap && inf.alignmentDistribution && ctxS.movingBounds) cands.push(...provider.collectAlignment(ctxS, snapRange), ...provider.collectEqualSpacing(ctxS, snapRange));
  // emitSelfAndGridCandidates: a point edit's fixed leg and stationary points, then the nearest grid point's axes
  const pointEdit = ctxS.profile === "POINT_EDIT" && !!ctxS.movingItem;
  const leg = ctxS.stationarySourceLeg;
  if (pointEdit && leg && Math.hypot(leg[0] - src[0], leg[1] - src[1]) <= snapRange)
    cands.push(pointCandidate(makeDerivedSnapId("SELF_ENDPOINT", ctxS.movingItem!), TIER.OBJECT, "INTRINSIC_ANCHOR", leg, Math.hypot(leg[0] - src[0], leg[1] - src[1]) / snapScale));
  if (pointEdit) GH.selfPoints.forEach((q, i) => {
    const p = toIU(q), d = Math.hypot(p[0] - src[0], p[1] - src[1]); if (d > snapRange) return;
    cands.push(pointCandidate(makeDerivedSnapId("SELF_POINT", ctxS.movingItem!, i), TIER.OBJECT, "INTRINSIC_ANCHOR", p, d / snapScale));
  });
  if (gridOn) cands.push(axisXCandidate(snapId("GRID_X"), TIER.GRID, "GRID_AXIS", nearestGrid[0], Math.abs(nearestGrid[0] - src[0]) / snapScale), axisYCandidate(snapId("GRID_Y"), TIER.GRID, "GRID_AXIS", nearestGrid[1], Math.abs(nearestGrid[1] - src[1]) / snapScale));

  // ANCHOR::Distance( aOrigin ) / snapScale, both points in IU
  const residual = (q: Pt) => { const a = toIU(q); return Math.hypot(a[0] - src[0], a[1] - src[1]) / snapScale; };
  const held = enableSnap && S.snapItem && (!S.snapItem.id || (doc!.items.has(S.snapItem.id) && !(skip && skip.has(S.snapItem.id)))) ? S.snapItem : null;
  const hd = held ? Math.hypot(held[0] - mm[0], held[1] - mm[1]) : Infinity;
  const nearestCaptured = !!nearest && nd <= R.in;
  let keepConstructionProposal = false;
  // anchorId: the anchor's items and point (MakeCompositeSnapId / MakePointSnapId)
  const anchorId = (a: SnapAnchor) => {
    const kind = (a.f || 0) & CO ? "CONSTRUCTED_ANCHOR" : "INTRINSIC_ANCHOR", pid = makePointSnapId(kind, toIU([a[0], a[1]]), POINT_TYPE_BITS[a.t || "none"] || 0);
    const items = (a as SnapAnchor & { items?: string[] }).items || (a.id ? [a.id] : []);
    return items.length ? makeCompositeSnapId(kind, items.concat([pid]), POINT_TYPE_BITS[a.t || "none"] || 0) : pid;
  };
  const addAnchor = (a: SnapAnchor, isRetained: boolean) => {
    const id = anchorId(a);
    if (shown.has(id)) { if (isRetained) retained = id; return; }
    const constructed = !!((a.f || 0) & CO);
    cands.push(pointCandidate(id, TIER.OBJECT, constructed ? "CONSTRUCTED_POINT" : "INTRINSIC_ANCHOR", toIU([a[0], a[1]]), residual([a[0], a[1]])));
    shown.set(id, { kind: "anchor", anchor: a, propose: !isRetained && !constructed });
    if (isRetained) retained = id;
  };
  let allowHoverActivation = false;
  if (enableSnap) {
    allowHoverActivation = !nearestCaptured;
    // the snap lines: GetNearestSnapLinePoint (only while no anchor is within range: snapDist is the nearer of the
    // nearest and the held anchor), else SnapToConstructionLines, where the active direction reaches 1.5 x as far
    const sl = useLines ? snapLineState() : null;
    if (sl && sl.origin) {
      const pitch = ctx.gridPitch || 0, gridAt = (q: Pt) => (ctx.snap ? ctx.snap(q.slice()) : q);
      let lineSnap = nearestSnapLinePoint(sl.origin, sl.dirs, mm, g, range, pitch > 0 ? pitch : 0, gridAt, Math.min(nd, hd));
      if (!lineSnap && constructionEnabled) lineSnap = snapToConstructionLines(sl.origin, sl.dirs, sl.active, mm, g, range, gridOn && pitch > 0 ? pitch : 0, gridAt);
      if (lineSnap && !nearestCaptured) {
        if (!isReferenceOnly(lineSnap)) {
          const q: Pt = [r6(lineSnap[0]), r6(lineSnap[1])], id = makePointSnapId("CONSTRUCTION", toIU(q));
          cands.push(pointCandidate(id, TIER.OBJECT, "CONSTRUCTED_POINT", toIU(q), residual(q))); shown.set(id, { kind: "guide" });
        } else keepConstructionProposal = true;
      }
    }
    // the held anchor (retained) while within the snap-out range, the nearest one within snap-in
    if (held && hd <= R.out && !isReferenceOnly([held[0], held[1]])) {
      if (nearest && isReferenceOnly([nearest[0], nearest[1]]) && nd <= range) snapLineSetOrigin([nearest[0], nearest[1]]);
      addAnchor(held, true);
    }
    if (nearestCaptured) {
      if (isReferenceOnly([nearest![0], nearest![1]])) { snapLineSetOrigin([nearest![0], nearest![1]]); keepConstructionProposal = true; }
      else addAnchor(nearest!, false);
    }
    // !m_enableGrid: GetNearestPoint( m_pointOnLineCandidates ) within the snap range
    if (!gridOn && intersectables.length) {
      let best: Pt | null = null, bd = Infinity;
      for (const x of intersectables) { const q = nearestPointOn(x.geom, src), d = Math.hypot(q[0] - src[0], q[1] - src[1]); if (d < bd) { bd = d; best = q; } }
      if (best && bd <= snapRange) {
        const id = makePointSnapId("ITEM_GEOMETRY", best);
        cands.push(pointCandidate(id, TIER.OBJECT, "FINITE_MANIFOLD", best, bd / snapScale)); shown.set(id, { kind: "element" });
      }
    }
  }
  // object retention wins because its tier already outranks the angle restriction
  if (!retained && GH.retainedAngleBranch) retained = GH.retainedAngleBranch;
  const frame = GH.suppressed.size ? cands.filter((c) => !GH.suppressed.has(c.subtype)) : cands;
  const result = resolveSnap(frame, ctxS, { retained, sticky: lastAccepted, rankingHysteresis: R.rankingHysteresis, feasibility: feasible || null });
  // retainAcceptedSnaps
  lastAccepted = result.accepted.slice(); GH.retainedAngleBranch = result.accepted.find((id) => id.startsWith("ANGLE_BRANCH|")) || null;
  let won: Shown | null = null; for (const id of result.accepted) { const w = shown.get(id); if (w) { won = w; break; } }
  const p = toMm(result.position);
  S.snapItem = null; snapLineSetEnd(null);
  let res: { p: Pt; anchor: SnapAnchor | null; guide?: [Pt, Pt] | null; result?: SnapResult } = { p, anchor: null }, suppressHover = false;
  if (won) {
    keepConstructionProposal = true;
    if (won.kind === "anchor") {
      suppressHover = true; S.snapItem = won.anchor; snapLineSetSnappedAnchor([won.anchor[0], won.anchor[1]]);
      if (constructionEnabled && won.propose && won.anchor.id) proposeFor(ctx, anchorItemKeys(ctx, won.anchor));
      res = { p, anchor: won.anchor };
    } else if (won.kind === "guide") { suppressHover = true; snapLineSetEnd(p); }
    else { const a = [p[0], p[1]] as SnapAnchor; a.t = "onElement"; a.f = SN; res = { p, anchor: a }; }   // updateSnapPoint( PT_ON_ELEMENT )
  }
  // applySnapResultGuides: the equal-gap brackets, and the first snap line guide as the snap line
  const guides = result.guides || [];
  setDimensionBrackets(guides.filter((gd) => gd.style === "DIMENSION_BRACKET").map((gd) => [toMm(gd.start), toMm(gd.end)] as [Pt, Pt]));
  const snapGuide = guides.find((gd) => gd.style !== "DIMENSION_BRACKET");
  if (snapGuide) { snapLineSetOrigin(toMm(snapGuide.start)); snapLineSetEnd(toMm(snapGuide.end)); }
  // ExtensionSnapActivateOnHover: with no anchor captured, the item under the cursor proposes its construction geometry
  if (constructionEnabled && allowHoverActivation && !suppressHover) {
    const hit = hoveredShape(visibleItems, mm, only, vis.hidden);
    if (hit) { proposeFor(ctx, [hit]); keepConstructionProposal = true; }
  }
  if (!keepConstructionProposal) cancelConstructionProposal();
  const st = snapLineState();
  const guide: [Pt, Pt] | null = st.origin && st.end ? [st.origin.slice(), st.end.slice()] : null;
  return Object.assign(res, { guide, result });
}
/** POINT_TYPE bits (the anchor's pointTypes, SNAP_STABLE_ID::featureIndex of an anchor id) */
const POINT_TYPE_BITS: Record<string, number> = { none: 0, center: 1, end: 2, mid: 4, quadrant: 8, corner: 16, intersection: 32, onElement: 64 };
/** m_stickySnapIds: what the last resolve accepted (their residuals are eased by the ranking hysteresis). */
let lastAccepted: string[] = [];
let consOwner = "";
/**
 * PCB_POINT_EDITOR's drag start: a clone of the item (unfilled) as persistent construction geometry,
 * AddConstructionItems( { clone }, aExtensionOnly = false, aIsPersistent = true ): a segment's whole line and its ends
 * (reference only), an arc's circle, centre and ends (reference only), a circle's or rectangle's centre.  The point
 * editor's grid helper owns it.
 */
export function proposePersistentConstruction(it: KItem) {
  if (consOwner !== "cursor") { clearConstruction(); consOwner = "cursor"; }
  if (!snapInferenceSettings().constructionExtensions) return;
  const refOnly: Pt[] = [];
  const keys = it.kind === "image" ? [{ key: it.id, drawables: imageConstruction(it) }]
    : itemShapes(it).map((s) => { if (s.shape.kind === "line" || s.shape.kind === "arc") refOnly.push(s.shape.start, s.shape.end); return { key: s.key, drawables: shapeConstruction(Object.assign({}, s.shape, { filled: false }), false, true) }; });
  if (refOnly.length) setReferenceOnlyPoints(refOnly);
  proposeConstructionItems(constructionBatchFor(keys), true);
}
/** GRID_HELPER::Align's auxiliary axis: x or y taken from the axis origin where that is nearer the cursor than the grid point. */
export function alignAux(nearest: Pt, at: Pt, aux: Pt): Pt {
  const out: Pt = [nearest[0], nearest[1]];
  if (Math.abs(aux[0] - at[0]) < Math.abs(nearest[0] - at[0])) out[0] = aux[0];
  if (Math.abs(aux[1] - at[1]) < Math.abs(nearest[1] - at[1])) out[1] = aux[1];
  return out;
}
type ConsKey = { key: string; drawables: CDrawable[] };
/** proposeConstructionForItems: AddConstructionItems( items, aExtensionOnly = true, aIsPersistent = false ). */
function proposeFor(ctx: PcbCtx, keys: ConsKey[]) { void ctx; if (keys.length) proposeConstructionItems(constructionBatchFor(keys), false); }
/** The graphics an anchor belongs to (its board graphic, or the footprint graphic it is a point of; else the item with nothing to draw). */
function anchorItemKeys(ctx: PcbCtx, a: SnapAnchor): ConsKey[] {
  const it = a.id ? ctx.doc.items.get(a.id) : null; if (!it) return [];
  if (it.kind === "image") return [{ key: it.id, drawables: imageConstruction(it) }];
  const shapes = itemShapes(it);
  if (it.kind === "footprint") {
    if (!a.shape) return [{ key: it.id, drawables: [] }];
    const on = (p: Pt | undefined) => !!p && Math.abs(p[0] - a[0]) < 1e-6 && Math.abs(p[1] - a[1]) < 1e-6;
    const s = shapes.find((x) => on(x.shape.start) || on(x.shape.end) || on(x.shape.center) || on(x.shape.mid) || on(x.shape.start && x.shape.end ? [(x.shape.start[0] + x.shape.end[0]) / 2, (x.shape.start[1] + x.shape.end[1]) / 2] : undefined));
    return s ? [{ key: s.key, drawables: shapeConstruction(s.shape, true, false) }] : [];
  }
  return shapes.length ? shapes.map((s) => ({ key: s.key, drawables: shapeConstruction(s.shape, true, false) })) : [{ key: it.id, drawables: [] }];
}
/** The first visible graphic whose HitTest( aOrigin, 0 ) holds (a board graphic, a footprint graphic or a reference image). */
function hoveredShape(near: KItem[], mm: Pt, only: string, hidden: Set<string> | null): ConsKey | null {
  for (const it of near) {
    if (it.kind === "image") { const b = it.bbox; if (b && mm[0] >= b[0] && mm[0] <= b[2] && mm[1] >= b[1] && mm[1] <= b[3]) return { key: it.id, drawables: imageConstruction(it) }; continue; }
    for (const s of itemShapes(it)) {
      if ((only && s.layer !== only) || (hidden && hidden.has(s.layer))) continue;
      if (shapeHit(s.shape, mm)) return { key: s.key, drawables: shapeConstruction(s.shape, true, false) };
    }
  }
  return null;
}
/** The snap lines a move offers (EDIT_TOOL::doMoveSelection configureAngleSnap): their origin and directions. */
export interface SnapLines { origin: Pt; dirs: Pt[]; /** GRID_HELPER::SetAuxAxes( true, origin ): the move's drag origin */ aux?: Pt | null }
/** configureAngleSnap: DEG45 offers H, V and both diagonals, DEG90 H and V, DIRECT none. */
export function angleSnapDirections(mode: string): Pt[] {
  return mode === "45" ? [[1, 0], [0, 1], [1, 1], [1, -1]] : mode === "90" ? [[1, 0], [0, 1]] : [];
}
/**
 * SNAP_LINE_MANAGER::GetNearestSnapLinePoint (common/tool/construction_manager.cpp): of the lines through `origin`
 * along `dirs` that pass within `range` of the cursor, the nearest one; the point on it is the grid point that keeps
 * it on the line — the origin's X or Y with the nearest grid's other coordinate for a vertical or horizontal line,
 * and for a diagonal the one of the 3x3 grid points around the projection that scores best on (distance from the
 * line + 0.1 x distance from the cursor).  `nearestGrid` is the cursor on the grid; `gridAt` puts a point on it.
 * `distToNearest` is the distance to the nearest anchor (aDistToNearest): within the range, no snap line point.
 */
export function nearestSnapLinePoint(origin: Pt, dirs: Pt[], cursor: Pt, nearestGrid: Pt, range: number, pitch: number, gridAt: (p: Pt) => Pt, distToNearest = Infinity): Pt | null {
  if (!(distToNearest > range)) return null;   // gridBetterThanNearest
  const delta = [cursor[0] - origin[0], cursor[1] - origin[1]];
  let bestPerp = Infinity, best: Pt | null = null;
  for (const dir of dirs) {
    const len = Math.hypot(dir[0], dir[1]); if (!len) continue;
    const u = [dir[0] / len, dir[1] / len];
    const along = delta[0] * u[0] + delta[1] * u[1];
    const proj: Pt = [origin[0] + u[0] * along, origin[1] + u[1] * along];
    const perp = Math.hypot(delta[0] - u[0] * along, delta[1] - u[1] * along);
    if (perp > range) continue;   // (the long-range escape needs perp >= 2 x range, so it never applies here)
    let sp: Pt = proj;
    if (pitch > 0) {
      if (dir[0] === 0 && dir[1] !== 0) sp = [origin[0], nearestGrid[1]];
      else if (dir[1] === 0 && dir[0] !== 0) sp = [nearestGrid[0], origin[1]];
      else {
        const g0 = gridAt(proj.slice()); let bs = Infinity, bp: Pt = proj;
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
          const gp: Pt = [g0[0] + dx * pitch, g0[1] + dy * pitch];
          const gd = [gp[0] - origin[0], gp[1] - origin[1]]; const ga = gd[0] * u[0] + gd[1] * u[1];
          const score = Math.hypot(gd[0] - u[0] * ga, gd[1] - u[1] * ga) + Math.hypot(gp[0] - cursor[0], gp[1] - cursor[1]) * 0.1;
          if (score < bs) { bs = score; bp = gp; }
        }
        sp = bp;
      }
    }
    if (perp < bestPerp) { bestPerp = perp; best = sp; }
  }
  return best;
}
/**
 * GRID_HELPER::SnapToConstructionLines: the same lines through the snap line origin, tried when GetNearestSnapLinePoint
 * found none, with the active direction's range 1.5 x as wide (so a held line lets go later than it caught) and the
 * grid only when grid snapping is on (`pitch` 0 otherwise); the nearest line wins, then the point nearer the cursor.
 */
export function snapToConstructionLines(origin: Pt, dirs: Pt[], active: number | null, cursor: Pt, nearestGrid: Pt, range: number, pitch: number, gridAt: (p: Pt) => Pt): Pt | null {
  const delta = [cursor[0] - origin[0], cursor[1] - origin[1]];
  let bestPerp = Infinity, bestDist = Infinity, best: Pt | null = null;
  dirs.forEach((dir, ii) => {
    const len = Math.hypot(dir[0], dir[1]); if (!len) return;
    const u = [dir[0] / len, dir[1] / len];
    const along = delta[0] * u[0] + delta[1] * u[1];
    const proj: Pt = [origin[0] + u[0] * along, origin[1] + u[1] * along];
    const perp = Math.hypot(delta[0] - u[0] * along, delta[1] - u[1] * along);
    const threshold = active === ii ? range * 1.5 : range;
    if (perp > threshold) return;
    let sp: Pt = proj;
    if (pitch > 0) {
      if (dir[0] === 0 && dir[1] !== 0) sp = [origin[0], nearestGrid[1]];
      else if (dir[1] === 0 && dir[0] !== 0) sp = [nearestGrid[0], origin[1]];
      else {
        const g0 = gridAt(proj.slice()); let bs = Infinity, bp: Pt = proj;
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
          const gp: Pt = [g0[0] + dx * pitch, g0[1] + dy * pitch];
          const gd = [gp[0] - origin[0], gp[1] - origin[1]]; const ga = gd[0] * u[0] + gd[1] * u[1];
          const score = Math.hypot(gd[0] - u[0] * ga, gd[1] - u[1] * ga) + Math.hypot(gp[0] - cursor[0], gp[1] - cursor[1]) * 0.1;
          if (score < bs) { bs = score; bp = gp; }
        }
        sp = bp;
      }
    }
    const cd = Math.hypot(sp[0] - cursor[0], sp[1] - cursor[1]);
    if (perp < bestPerp || (Math.abs(perp - bestPerp) < 1e-9 && cd < bestDist)) { bestPerp = perp; bestDist = cd; best = sp; }
  });
  return best;
}
