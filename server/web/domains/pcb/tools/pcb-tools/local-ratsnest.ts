// pcb-tools/local-ratsnest.ts — BOARD_INSPECTION_TOOL::LocalRatsnestTool (pcbnew/tools/board_inspection_tool.cpp) and
// the show rule of RATSNEST_VIEW_ITEM::ViewDraw.  Every pad carries KiCad's LocalRatsnestVisible flag: S.ratsLocal
// holds the ones that differ from the global ratsnest setting (BOARD::SetElementVisibility( LAYER_RATSNEST ) sets every
// item's flag to it, so an item with no entry follows it).  The picker (BULLSEYE, no snapping) toggles the clicked pad,
// or all of a footprint's pads from its first pad's state, and a click on nothing resets every pad; leaving the tool
// by anything but another tool's activation resets them too.
import type { BoardDoc, PcbCtx, Pt } from "./types";
import { padAt } from "./convert";
import { applySelection } from "./groups";
import { padsOf } from "./route-geom";
import { S } from "./state";

/** The flags follow the global setting they were set under: a change of it resets every item (SetElementVisibility). */
function sync(): void { if (S.ratsLocalFor !== S.showRatsnest) { S.ratsLocal.clear(); S.ratsLocalFor = S.showRatsnest; } }
/** BOARD_CONNECTED_ITEM::GetLocalRatsnestVisible for a pad key ("fpId#index") or an item id. */
export function localRatsnestVisible(key: string): boolean { sync(); const v = S.ratsLocal.get(key); return v === undefined ? S.showRatsnest : v; }
function setVisible(key: string, on: boolean): void { sync(); if (on === S.showRatsnest) S.ratsLocal.delete(key); else S.ratsLocal.set(key, on); }
/** Every pad back to m_ShowGlobalRatsnest (the empty click and the finalize handler). */
export function resetLocalRatsnest(): void { S.ratsLocal.clear(); S.ratsLocalFor = S.showRatsnest; }
/**
 * Whether a ratsnest edge between the items `keys` shows: with the global ratsnest on either end can hide it, with it
 * off either end can show it.
 */
export function ratsnestEdgeShown(keys: string[]): boolean {
  const a = localRatsnestVisible(keys[0]), b = localRatsnestVisible(keys[1]);
  return S.showRatsnest ? a && b : a || b;
}
/** Whether any edge can show at all (the global ratsnest, or a pad switched on by the tool). */
export function anyRatsnestShown(): boolean { sync(); return S.showRatsnest || S.ratsLocal.size > 0; }

/** The footprint under `p` (EDIT_TOOL::FootprintFilter on the collector): the smallest whose box covers it. */
function footprintAt(doc: BoardDoc, p: Pt): KItem | null {
  let best: KItem | null = null, area = Infinity;
  for (const it of doc.items.values()) {
    if (it.kind !== "footprint" || !it.bbox) continue;
    const b = it.bbox; if (p[0] < b[0] || p[0] > b[2] || p[1] < b[1] || p[1] > b[3]) continue;
    const a = (b[2] - b[0]) * (b[3] - b[1]); if (a < area) { area = a; best = it; }
  }
  return best;
}
/**
 * The picker's click at `p`: the selection is cleared, then the pad under the cursor is selected (PadFilter), else the
 * footprint (FootprintFilter).  A pad toggles its flag, a footprint sets all its pads to the opposite of its first
 * pad's, and nothing resets every pad to the global setting.
 */
export function localRatsnestClick(ctx: PcbCtx, p: Pt): void {
  const doc = ctx.doc; if (!doc) return;
  applySelection(ctx, []); S.padSel = null; S.padAlso = null;
  const pad = padAt(doc, p[0], p[1], null);
  if (pad) {
    const key = pad.item.id + "#" + pad.index;
    S.padSel = key; setVisible(key, !localRatsnestVisible(key));
  } else {
    const fp = footprintAt(doc, p);
    if (!fp) resetLocalRatsnest();
    else {
      applySelection(ctx, [fp.id]);
      const pads = padsOf(fp);
      if (pads.length) { const on = !localRatsnestVisible(fp.id + "#" + pads[0].index); for (const q of pads) setVisible(fp.id + "#" + q.index, on); }
    }
  }
  ctx.requestRender();
}
