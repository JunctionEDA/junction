// pcb-tools/fillet-tracks.ts — EDIT_TOOL::FilletTracks (pcbnew/tools/edit_tool.cpp): every two selected straight track
// segments that meet end to end on one layer, with nothing else connected at that end, get a PCB_ARC of the given
// radius tangent to both (SHAPE_ARC( seg1, seg2, radius )), and both segments are cut back to the arc's ends.
// The arc takes the first track's layer, width, net, lock, solder mask and its margin.  Plain node editing, in nm.
import type { BoardDoc, PcbChange, Pt } from "./types";
import { addedChange, replacedChange } from "./changes";
import { MIN_PRECISION_IU, approxCollinear, nearestPoint, norm, same, sub, tangentArc } from "./corner-geom";
import { viaLayers } from "./distances";
import { netTable } from "./netlist";
import { netOf } from "./nets";
import { padsOf } from "./route-geom";
import { K } from "./state";
import { clone, layerOf } from "./util";

const NM = 1e6;
const toNm = (p: Pt): Pt => [Math.round(p[0] * NM), Math.round(p[1] * NM)];
const toMm = (v: number): number => +(v / NM).toFixed(6);

export interface FilletTracksResult { changes: PcbChange[]; label: string; message: string | null; select: string[] }
/** FilletTracks' check before the dialog: "At least two straight track segments must be selected." */
export function filletTracksCheck(ids: string[]): string | null { return ids.length < 2 ? "At least two straight track segments must be selected." : null; }

interface Trk { id: string; item: KItem; a: Pt; b: Pt; layer: string; net: string; dirty: boolean }

/**
 * The fillet itself on `ids` (the selected PCB_TRACKs: segments, arcs and vias, locked items already filtered) with
 * `radius` in mm.  Returns the commit ("Fillet Tracks"), the selection with the new arcs added, and the info-bar message.
 */
export function filletTracks(doc: BoardDoc, ids: string[], radius: number): FilletTracksResult {
  const R = Math.round(radius * NM), NT = netTable(doc), key = (n: SNode): string => NT.key(netOf(n));
  const sel = new Set(ids), copper = doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"];
  const trk = new Map<string, Trk>();
  const getTrk = (it: KItem): Trk => {
    let t = trk.get(it.id);
    if (!t) { const s = K.kid(it.node, "start"), e = K.kid(it.node, "end"); t = { id: it.id, item: it, a: toNm([K.num(s![1]), K.num(s![2])]), b: toNm([K.num(e![1]), K.num(e![2])]), layer: layerOf(it.node), net: key(it.node), dirty: false }; trk.set(it.id, t); }
    return t;
  };
  /** CONNECTIVITY_DATA::GetConnectedItemsAtAnchor( track, anchor, baseConnectedTypes ): pads, vias, segments and arcs
   *  connected to the track (shared layer, its net) with an anchor exactly at the point. */
  const atAnchor = (t: Trk, p: Pt): { id: string; kind: string }[] => {
    const out: { id: string; kind: string }[] = [];
    for (const it of doc.items.values()) {
      if (it.id === t.id) continue;
      if (it.kind === "segment" || it.kind === "arc") {
        if (layerOf(it.node) !== t.layer || key(it.node) !== t.net) continue;
        const o = getTrk(it); if (same(o.a, p) || same(o.b, p)) out.push({ id: it.id, kind: it.kind });
      } else if (it.kind === "via") {
        if (key(it.node) !== t.net || !viaLayers(it.node, copper).has(t.layer)) continue;
        const at = K.kid(it.node, "at"); if (at && same(toNm([K.num(at[1]), K.num(at[2])]), p)) out.push({ id: it.id, kind: "via" });
      } else if (it.kind === "footprint") {
        for (const pad of padsOf(it)) {
          if (NT.key(pad.net) !== t.net || !pad.layers.some((l) => l === t.layer || l === "*.Cu" || l === "F&B.Cu")) continue;
          if (same(toNm([pad.x, pad.y]), p)) out.push({ id: it.id + "#" + pad.index, kind: "pad" });
        }
      }
    }
    return out;
  };
  const onEnds = (t: Trk, p: Pt): boolean => same(t.a, p) || same(t.b, p);   // PCB_TRACK::IsPointOnEnds( p, 0 )
  const ops: { t1: Trk; t2: Trk; t1Start: boolean; t2Start: boolean }[] = [];
  const processed = new Set<string>();
  let performed = false, failed = false;
  const process = (t: Trk, start: boolean): void => {
    const anchor = start ? t.a : t.b;
    const on = atAnchor(t, anchor);
    if (on.length > 0 && sel.has(on[0].id) && on[0].kind === "segment") {
      const other = getTrk(doc.items.get(on[0].id)!);
      if (processed.has(other.id)) return;   // never the same pair twice
      if (on.length === 1) ops.push({ t1: t, t2: other, t1Start: start, t2Start: onEnds(t, other.a) });
      else failed = true;   // something else is connected there
    }
  };
  for (const id of ids) {
    const it = doc.items.get(id); if (!it || it.kind !== "segment") continue;
    const t = getTrk(it);
    if (norm(sub(t.b, t.a)) > 0) { process(t, true); process(t, false); processed.add(t.id); }
  }
  const changes: PcbChange[] = [], select: string[] = ids.slice();   // the selection stays; the new arcs join it (AddItemToSel)
  for (const op of ops) {
    const { t1, t2 } = op;
    const onStart = onEnds(t1, t2.a), onEnd = onEnds(t1, t2.b);
    if (onStart && onEnd) continue;   // duplicate tracks
    if (!(onStart || onEnd) || t1.layer !== t2.layer) continue;
    if (approxCollinear(t1.a, t1.b, t2.a, t2.b)) continue;
    const arc = tangentArc(t1.a, t1.b, t2.a, t2.b, R);
    let p1: Pt = [0, 0], p2: Pt = [0, 0];
    const onSeg = (a: Pt, b: Pt, v: Pt): boolean => norm(sub(nearestPoint(a, b, v), v)) < MIN_PRECISION_IU;
    // the arc's ends must lie on the track segments
    if (onSeg(t1.a, t1.b, arc.start)) p1 = arc.start.slice(); else if (onSeg(t2.a, t2.b, arc.start)) p2 = arc.start.slice(); else { failed = true; continue; }
    if (onSeg(t1.a, t1.b, arc.end)) p1 = arc.end.slice(); else if (onSeg(t2.a, t2.b, arc.end)) p2 = arc.end.slice(); else { failed = true; continue; }
    // the PCB_ARC: track1's layer, width, net, lock, solder mask (and its margin), uuid of its own
    const n = clone(t1.item.node); n[0] = "arc";
    const s = K.kid(n, "start")!, e = K.kid(n, "end")!;
    s.splice(1, s.length - 1, toMm(arc.start[0]), toMm(arc.start[1])); e.splice(1, e.length - 1, toMm(arc.end[0]), toMm(arc.end[1]));
    n.splice(n.indexOf(s) + 1, 0, ["mid", toMm(arc.mid[0]), toMm(arc.mid[1])]);
    const u = K.kid(n, "uuid"); if (u) u[1] = K.newUuid(); else n.push(["uuid", K.newUuid()]);
    const c = addedChange(doc, n); changes.push(c); select.push(c.id);
    if (op.t1Start) t1.a = p1; else t1.b = p1;
    if (op.t2Start) t2.a = p2; else t2.b = p2;
    t1.dirty = t2.dirty = true;
    performed = true;
  }
  for (const t of trk.values()) {
    if (!t.dirty) continue;
    const n = clone(t.item.node), s = K.kid(n, "start")!, e = K.kid(n, "end")!;
    s.splice(1, s.length - 1, toMm(t.a[0]), toMm(t.a[1])); e.splice(1, e.length - 1, toMm(t.b[0]), toMm(t.b[1]));
    changes.push(replacedChange(t.item, n));
  }
  const message = !performed ? "Unable to fillet the selected track segments." : failed ? "Some of the track segments could not be filleted." : null;
  return { changes, label: "Fillet Tracks", message, select };
}
