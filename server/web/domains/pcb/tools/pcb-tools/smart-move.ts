// pcb-tools/smart-move.ts — the board editor's smart guides while a selection moves (tools/smart-guides.ts).
//
// Targets: every footprint in view (its box without texts, its courtyard, its pad centres), vias (their centre),
// board graphics and texts (their box), and the board outline (Edge.Cuts as one box: edges and centre).  Tracks and
// zones are left out.  Moving: the same features of the moving items.  Shift turns the guides off with the rest of
// object snapping (grid.SetSnap( !MD_SHIFT )); on an axis a guide holds it beats the magnetic anchor.
import { SmartGuides, mergeBox, smartGuideSettings, type Box, type GuideMoving, type GuideTarget, type SmartGuideResult, type SmartGuideSettings } from "../smart-guides";
import { courtyardOutlines } from "./drc-more";
import { footprintBox } from "./multichannel";
import { padsOf } from "./route-geom";
import { K, S } from "./state";
import type { BoardDoc, PcbCtx, Pt, SelectMove } from "./types";

/** The editor's smart guide preferences (Preferences > PCB Editor > Snapping > Smart Guides). */
/** The editor's smart guide preferences (the Snapping page's Smart Guides); off until the preferences are pushed in. */
export const pcbSmartGuideSettings = (): SmartGuideSettings => { const v = (S as { smartGuides?: Partial<SmartGuideSettings> | null }).smartGuides; return smartGuideSettings(v ? v : { enabled: false }); };

const SKIP_KINDS = new Set(["segment", "arc", "zone", "group", "generated", "marker", "net", "image"]);
function courtyardBox(it: KItem): Box | null {
  let b: Box | null = null;
  try { const cy = courtyardOutlines(it); for (const k of Object.keys(cy)) for (const loop of cy[k].loops) for (const p of loop) b = mergeBox(b, [p[0], p[1], p[0], p[1]]); } catch { /* no courtyard */ }
  return b;
}
const layerOfItem = (it: KItem): string => { const l = K.kid(it.node, "layer"); return l ? K.str(l[1]) : ""; };
/** The guide features of one board item, or null when it gives none. */
export function boardGuideTarget(it: KItem): GuideTarget | null {
  if (SKIP_KINDS.has(it.kind)) return null;
  if (it.kind === "footprint") {
    const box = footprintBox(it); if (!box) return null;
    return { id: it.id, box, courtyard: courtyardBox(it), points: padsOf(it).map((p) => [p.x, p.y]) };
  }
  if (it.kind === "via") { const a = K.kid(it.node, "at"); if (!a) return null; const p = [K.num(a[1]), K.num(a[2])]; return { id: it.id, box: it.bbox || [p[0], p[1], p[0], p[1]], points: [p] }; }
  if (!it.bbox) return null;
  return { id: it.id, box: it.bbox.slice() };
}
/** The view's area in board mm, grown by half its size (items just off screen still guide). */
function viewBox(ctx: PcbCtx): Box | null {
  try {
    const st = ctx.stage as HTMLElement | undefined; if (!st || !ctx.worldMm || typeof st.getBoundingClientRect !== "function") return null;
    const r = st.getBoundingClientRect(); if (!r.width || !r.height) return null;
    const a = ctx.worldMm({ clientX: r.left, clientY: r.top }), b = ctx.worldMm({ clientX: r.right, clientY: r.bottom });
    const x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]), x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]), gx = (x1 - x0) / 2, gy = (y1 - y0) / 2;
    return [x0 - gx, y0 - gy, x1 + gx, y1 + gy];
  } catch { return null; }
}
/** The targets: what is not moving, in view (the whole board without a view). */
export function boardGuideTargets(doc: BoardDoc | KDoc, moving: Set<string>, view: Box | null): GuideTarget[] {
  const out: GuideTarget[] = []; let outline: Box | null = null;
  for (const it of doc.items.values()) {
    if (moving.has(it.id)) continue;
    if (/^gr_/.test(it.kind) && layerOfItem(it) === "Edge.Cuts") { if (it.bbox) outline = mergeBox(outline, it.bbox); continue; }
    const b = it.bbox; if (view && b && (b[2] < view[0] || b[0] > view[2] || b[3] < view[1] || b[1] > view[3])) continue;
    const t = boardGuideTarget(it); if (t) out.push(t);
  }
  if (outline) out.push({ id: "board-outline", box: outline, outline: true });
  return out;
}
/** The moving items' features at offset zero (their current geometry less the move's offset so far). */
export function boardGuideMoving(doc: BoardDoc | KDoc, ids: Iterable<string>, offset: Pt): GuideMoving | null {
  let box: Box | null = null, cy: Box | null = null; const points: Pt[] = [];
  for (const id of ids) {
    const it = doc.items.get(id); if (!it) continue;
    const t = boardGuideTarget(it) || (it.bbox ? { id, box: it.bbox } as GuideTarget : null); if (!t) continue;
    box = mergeBox(box, t.box); if (t.courtyard) cy = mergeBox(cy, t.courtyard);
    for (const p of t.points || []) points.push([p[0] - offset[0], p[1] - offset[1]]);
  }
  if (!box) return null;
  const sh = (b: Box): Box => [b[0] - offset[0], b[1] - offset[1], b[2] - offset[0], b[3] - offset[1]];
  return { box: sh(box), courtyard: cy ? sh(cy) : null, points };
}

/**
 * One frame of a move: the offset the smart guides give (from the raw cursor offset, falling back to the grid
 * helper's) and what they draw, kept on the move (m.smart).  Returns the snapped cursor point.
 */
export function smartMoveFrame(ctx: PcbCtx, m: SelectMove, mm: Pt, snapped: Pt, held: boolean, mods?: { shiftKey?: boolean } | null): Pt {
  const s = pcbSmartGuideSettings();
  m.smart = null;
  if (!s.enabled || m.gen || held || (mods && mods.shiftKey) || !ctx.doc) return snapped;
  const doc = ctx.doc, ids = [...m.orig.keys()], skip = m.skip || new Set(ids);
  const view = viewBox(ctx), key = view ? view.map((v) => v.toFixed(1)).join(",") : "all";
  let idx = m.smartIdx as { key: string; guides: SmartGuides } | undefined;
  if (!idx || idx.key !== key) { idx = { key, guides: new SmartGuides(boardGuideTargets(doc, skip, view), s) }; m.smartIdx = idx; }
  const moving = boardGuideMoving(doc, ids, m.last); if (!moving) return snapped;
  const px = 1 / Math.max(1e-6, ctx.pxPerMm || 4);
  const r: SmartGuideResult = idx.guides.solve(moving, { raw: [mm[0] - m.start[0], mm[1] - m.start[1]], fallback: [snapped[0] - m.start[0], snapped[1] - m.start[1]], threshold: s.thresholdPx * px });
  if (!r.snapped[0] && !r.snapped[1]) return snapped;
  m.smart = r;
  return [m.start[0] + r.delta[0], m.start[1] + r.delta[1]];
}

/**
 * The editor's own footprint drags (a held-button drag of one footprint or of a group of footprints, editor/index.ts
 * and pointer.ts, which move the items themselves): the point the dragged reference should go to.  `start` is the
 * reference where the drag began, `offset` how far the items have moved so far, `raw` the reference under the cursor
 * and `snapped` the editor's own (grid) answer.  The guides stay drawn while `alive()` says the drag goes on.
 */
export function smartDragFrame(ctx: PcbCtx, ids: string[], start: Pt, offset: Pt, raw: Pt, snapped: Pt, mods: { shiftKey?: boolean } | null, alive: () => boolean): Pt {
  const s = pcbSmartGuideSettings(), sd = (S.smartDrag || null) as { ids: string; idx: { key: string; guides: SmartGuides }; result: SmartGuideResult | null; alive: () => boolean } | null;
  if (sd) sd.result = null;
  if (!s.enabled || (mods && mods.shiftKey) || !ctx.doc || !ids.length) return snapped;
  const doc = ctx.doc, view = viewBox(ctx), key = (view ? view.map((v) => v.toFixed(1)).join(",") : "all") + "|" + ids.join(",");
  let st = sd;
  if (!st || st.idx.key !== key) {
    const skip = new Set(ids); for (const id of ids) { const it = doc.items.get(id); if (it && it.kind === "footprint") for (const t of doc.items.values()) if ((t as { parent?: string }).parent === id) skip.add(t.id); }
    st = { ids: ids.join(","), idx: { key, guides: new SmartGuides(boardGuideTargets(doc, skip, view), s) }, result: null, alive };
    S.smartDrag = st;
  }
  st.alive = alive;
  const moving = boardGuideMoving(doc, ids, offset); if (!moving) return snapped;
  const px = 1 / Math.max(1e-6, ctx.pxPerMm || 4);
  const r = st.idx.guides.solve(moving, { raw: [raw[0] - start[0], raw[1] - start[1]], fallback: [snapped[0] - start[0], snapped[1] - start[1]], threshold: s.thresholdPx * px });
  if (!r.snapped[0] && !r.snapped[1]) return snapped;
  st.result = r;
  return [start[0] + r.delta[0], start[1] + r.delta[1]];
}
/** The guides of the editor's drag in progress, if any. */
export function smartDragGuides(): SmartGuideResult | null {
  const sd = S.smartDrag as { result: SmartGuideResult | null; alive: () => boolean } | null | undefined;
  if (!sd) return null; if (!sd.alive()) { S.smartDrag = null; return null; }
  return sd.result;
}
