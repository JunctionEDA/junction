// pcb-tools/neckdown.ts — automatic neck-down into small pads (the most-voted KiCad router request): a track wider
// than the pad it ends on narrows to the pad's smaller side for the stretch inside the pad plus half the track width,
// so the full-width copper stops short of the pad and the pad never grows a wide blob.  The interactive router does
// it when a route is committed (Route > Interactive Router Settings > Neck down into small pads); apply_changes
// add_track does it unless neck_down: false.
import type { BoardDoc, NetRef, PadInfo, Pt } from "./types";
import { padCovers, padOnLayer, padsOf } from "./route-geom";
import { K } from "./state";
import { clone, pt } from "./util";
import { netOf } from "./nets";

export interface NeckPiece { a: Pt; b: Pt; width: number }
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
const rot = (deg: number) => { const r = -deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r); return (x: number, y: number): Pt => [x * c - y * s, x * s + y * c]; };

/** Pads of the net on the layer (the footprints' pads, by board position). */
export function netPads(doc: BoardDoc, net: NetRef, layer: string): PadInfo[] {
  const out: PadInfo[] = [];
  for (const it of doc.items.values()) if (it.kind === "footprint") for (const p of padsOf(it)) if ((p.net.name === net.name && net.name !== "" || net.code > 0 && p.net.code === net.code) && padOnLayer(p, layer)) out.push(p);
  return out;
}
/** How far from p (inside the pad) along the unit direction d the pad's box ends. */
function exitDistance(pad: PadInfo, p: Pt, d: Pt): number {
  const toLocal = rot(-pad.rot); const [lx, ly] = toLocal(p[0] - pad.x, p[1] - pad.y); const [dx, dy] = toLocal(d[0], d[1]);
  let t = Infinity;
  if (Math.abs(dx) > 1e-12) t = Math.min(t, ((dx > 0 ? 1 : -1) * pad.w / 2 - lx) / dx);
  if (Math.abs(dy) > 1e-12) t = Math.min(t, ((dy > 0 ? 1 : -1) * pad.h / 2 - ly) / dy);
  return Math.max(0, t);
}
/** The pad an end lands in that is narrower than the track (the smallest such, should two overlap). */
function narrowPadAt(pads: PadInfo[], p: Pt, width: number): PadInfo | null {
  let best: PadInfo | null = null;
  for (const q of pads) { const m = Math.min(q.w, q.h); if (m + 1e-6 >= width || !padCovers(q, p[0], p[1])) continue; if (!best || m < Math.min(best.w, best.h)) best = q; }
  return best;
}

/**
 * A straight track from a to b split so each end that lands in a narrower pad of its net runs at the pad's width
 * for the stretch inside the pad plus half the track's width.  One piece when nothing narrows.
 */
export function neckPieces(pads: PadInfo[], a: Pt, b: Pt, width: number): NeckPiece[] {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]); if (len < 1e-9) return [{ a, b, width }];
  const d: Pt = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
  const pa = narrowPadAt(pads, a, width), pb = narrowPadAt(pads, b, width);
  if (!pa && !pb) return [{ a, b, width }];
  const na = pa ? Math.min(len, exitDistance(pa, a, d) + width / 2) : 0, nb = pb ? Math.min(len, exitDistance(pb, b, [-d[0], -d[1]]) + width / 2) : 0;
  const wa = pa ? r6(Math.min(pa.w, pa.h)) : width, wb = pb ? r6(Math.min(pb.w, pb.h)) : width;
  if (na + nb >= len - width) {   // short (the full-width piece left would be shorter than its width): the whole track is the neck
    return [{ a, b, width: Math.min(wa, wb) }];
  }
  const at = (t: number): Pt => [r6(a[0] + d[0] * t), r6(a[1] + d[1] * t)];
  const out: NeckPiece[] = [];
  if (pa) out.push({ a, b: at(na), width: wa });
  out.push({ a: pa ? at(na) : a, b: pb ? at(len - nb) : b, width });
  if (pb) out.push({ a: at(len - nb), b, width: wb });
  return out;
}

/**
 * The route's new straight tracks necked down where they enter narrower pads of their net: a copy of the branch
 * with each such track split (the first piece keeps its uuid, the others get new ones).  Tracks already on the
 * board are left alone.
 */
export function neckDownBranch(base: BoardDoc, b: BoardDoc): BoardDoc {
  let out: BoardDoc | null = null; const padCache = new Map<string, PadInfo[]>();
  for (const it of Array.from(b.items.values())) {
    if (it.kind !== "segment" || base.items.has(it.id)) continue;
    const w = K.kid(it.node, "width"), l = K.kid(it.node, "layer"); if (!w || !l) continue;
    const width = K.num(w[1]), layer = K.str(l[1]); const a = pt(it.node, "start"), e = pt(it.node, "end"); if (!a || !e) continue;
    const net = netOf(it.node);
    if (net.code === 0 && !net.name) continue;
    const key = `${net.code}|${net.name}|${layer}`; let pads = padCache.get(key); if (!pads) { pads = netPads(base, net, layer); padCache.set(key, pads); }
    const pieces = neckPieces(pads, a, e, width); if (pieces.length === 1 && pieces[0].width === width) continue;
    if (!out) out = Object.assign({}, b, { items: new Map(b.items), __bc: {} }) as BoardDoc;
    pieces.forEach((p, i) => {
      const node = clone(it.node) as SNode; const s = K.kid(node, "start")!, en = K.kid(node, "end")!, ww = K.kid(node, "width")!;
      s[1] = p.a[0]; s[2] = p.a[1]; en[1] = p.b[0]; en[2] = p.b[1]; ww[1] = p.width;
      if (i > 0) { const u = K.kid(node, "uuid"); if (u) u[1] = K.newUuid(); }
      if (i === 0) out!.items.delete(it.id);
      K.addItem(out!, node);
    });
  }
  return out || b;
}

export const neckDownApi = { neckPieces, neckDownBranch, netPads };
