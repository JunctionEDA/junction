// sch-tools/smart-drag.ts — the schematic editor's smart guides while a selection moves (tools/smart-guides.ts).
//
// Targets: symbols (their body box, not the fields, and their pins), sheets (box and sheet pins), labels, junctions
// and no-connects (their connection point and text box), and texts, text boxes, graphics and images (their box).
// Wires and buses are left out.  A guide may only put the moving connection points on the connection grid
// (1.27 mm, or the grid when it is finer), so alignment never knocks a pin off the grid; with the grid off (Ctrl)
// anything goes.  Shift turns the guides off with the rest of the magnetic snap.
import { SmartGuides, mergeBox, smartGuideSettings, type Box, type GuideMoving, type GuideTarget, type SmartGuideResult, type SmartGuideSettings } from "../smart-guides";
import { bodyBox } from "./autoplace";
import { LABEL_KINDS, connPoints } from "./drag";
import { rectOf } from "./hit";
import { S, atOf } from "./state";
import type { Pt, SchCtx, SchDrag } from "./types";

/** The editor's smart guide preferences (the Snapping page's Smart Guides); off until the preferences are pushed in. */
export const schSmartGuideSettings = (): SmartGuideSettings => { const v = (S as { smartGuides?: Partial<SmartGuideSettings> | null }).smartGuides; return smartGuideSettings(v ? v : { enabled: false }); };
const SKIP = new Set(["wire", "bus", "bus_entry"]);
const POINTS_ONLY = new Set(["junction", "no_connect"]);

/** One schematic item's guide features, or null. */
export function schGuideTarget(doc: KDoc, it: KItem): GuideTarget | null {
  if (SKIP.has(it.kind)) return null;
  try {
    if (it.kind === "symbol") return { id: it.id, box: bodyBox(doc, it), points: connPoints(doc, it) };
    if (it.kind === "sheet") return { id: it.id, box: it.bbox || rectOf(it), points: connPoints(doc, it) };
    if (POINTS_ONLY.has(it.kind)) { const p = atOf(it.node); return { id: it.id, box: [p[0], p[1], p[0], p[1]], points: [[p[0], p[1]]] }; }
    if (LABEL_KINDS.has(it.kind)) { const p = atOf(it.node); return { id: it.id, box: rectOf(it), points: [[p[0], p[1]]] }; }
    const b = it.bbox || rectOf(it); return b ? { id: it.id, box: b } : null;
  } catch { return null; }
}
function viewBox(ctx: SchCtx): Box | null {
  try {
    const st = ctx.stage as HTMLElement | undefined; if (!st || !ctx.worldMm || typeof st.getBoundingClientRect !== "function") return null;
    const r = st.getBoundingClientRect(); if (!r.width || !r.height) return null;
    const a = ctx.worldMm({ clientX: r.left, clientY: r.top }), b = ctx.worldMm({ clientX: r.right, clientY: r.bottom });
    const x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]), x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]), gx = (x1 - x0) / 2, gy = (y1 - y0) / 2;
    return [x0 - gx, y0 - gy, x1 + gx, y1 + gy];
  } catch { return null; }
}
export function schGuideTargets(doc: KDoc, moving: Set<string>, view: Box | null): GuideTarget[] {
  const out: GuideTarget[] = [];
  for (const it of doc.items.values()) {
    if (moving.has(it.id)) continue;
    const b = it.bbox; if (view && b && (b[2] < view[0] || b[0] > view[2] || b[3] < view[1] || b[1] > view[3])) continue;
    const t = schGuideTarget(doc, it); if (t) out.push(t);
  }
  return out;
}
/** The moving items' features at offset zero. */
export function schGuideMoving(doc: KDoc, items: KItem[], offset: Pt): GuideMoving | null {
  let box: Box | null = null; const points: Pt[] = [];
  for (const it of items) {
    if (SKIP.has(it.kind)) { for (const p of connPoints(doc, it)) points.push([p[0] - offset[0], p[1] - offset[1]]); continue; }
    const t = schGuideTarget(doc, it); if (!t) continue;
    box = mergeBox(box, t.box); for (const p of t.points || []) points.push([p[0] - offset[0], p[1] - offset[1]]);
  }
  if (!box && points.length) for (const p of points) box = mergeBox(box, [p[0] + offset[0], p[1] + offset[1], p[0] + offset[0], p[1] + offset[1]]);
  if (!box) return null;
  return { box: [box[0] - offset[0], box[1] - offset[1], box[2] - offset[0], box[3] - offset[1]], points };
}
/** Whether a moving point at offset zero lands on the connection grid with this offset. */
export function onConnectionGrid(v: number, off: number, grid: number): boolean { const q = (v + off) / grid; return Math.abs(q - Math.round(q)) < 1e-4; }

/** One frame of a move: the anchor target point the guides give (from the raw one, else the snapped one). */
export function smartDragFrame(ctx: SchCtx, d: SchDrag, raw: Pt, snapped: Pt, mods: { shiftKey?: boolean; gridOff?: boolean }): Pt {
  const s = schSmartGuideSettings();
  d.smart = null;
  if (!s.enabled || mods.shiftKey || d.brk || !ctx.doc) return snapped;
  const doc = ctx.doc, items = d.items.map((e) => e.item), ids = new Set(items.map((it) => it.id));
  for (const r of d.riders || []) ids.add(r.item.id);
  for (const e of d.ends || []) ids.add(e.item.id);
  const view = viewBox(ctx), key = view ? view.map((v) => v.toFixed(1)).join(",") : "all";
  let idx = d.smartIdx as { key: string; guides: SmartGuides } | undefined;
  if (!idx || idx.key !== key) { idx = { key, guides: new SmartGuides(schGuideTargets(doc, ids, view), s) }; d.smartIdx = idx; }
  const moving = schGuideMoving(doc, items, d.last); if (!moving) return snapped;
  const conn = (moving.points || [])[0];
  const gx = Math.min(ctx.gridPitch || 1.27, 1.27), gy = Math.min(ctx.gridPitchY || ctx.gridPitch || 1.27, 1.27);
  const accept = conn && !mods.gridOff ? (axis: 0 | 1, off: number) => onConnectionGrid(conn[axis], off, axis === 0 ? gx : gy) : undefined;
  const px = (() => { try { const a = ctx.worldMm!({ clientX: 0, clientY: 0 }), b = ctx.worldMm!({ clientX: 100, clientY: 0 }); const v = (b[0] - a[0]) / 100; if (v > 0 && isFinite(v)) return v; } catch { /* no layout */ } return ctx.pxPerMm ? 1 / ctx.pxPerMm : 0.25; })();
  const a0 = d.anchor0;
  const r: SmartGuideResult = idx.guides.solve(moving, { raw: [raw[0] - a0[0], raw[1] - a0[1]], fallback: [snapped[0] - a0[0], snapped[1] - a0[1]], threshold: s.thresholdPx * px, accept });
  if (!r.snapped[0] && !r.snapped[1]) return snapped;
  d.smart = r;
  return [a0[0] + r.delta[0], a0[1] + r.delta[1]];
}
