// pcb-tools/live-drc.ts — Live DRC (Altium's online DRC, the KiCad request for continuous DRC): after each edit the
// design rules are checked around what changed, and the violations it caused are marked on the canvas at once,
// without opening Inspect > Design Rules Checker.
//
// Only the neighbourhood of the change is checked, so it stays fast on a big board: the items whose box comes within
// `margin` of a changed item, the board outline (for edge clearance) and the zones there, as a board of their own.
// The checks that need the whole board (unconnected items, the outline's closure, net lengths) are left to the full
// DRC.  A violation is kept when it involves a changed item or lies inside the changed area.
import type { BoardDoc, Pt } from "./types";
import { drc } from "./drc";
import { K } from "./state";

export interface LiveDrcResult { markers: { x: number; y: number; severity: string; text: string; ids: string[]; code: string; live: true }[]; checked: number; ms: number }
type Box = [number, number, number, number];
const SKIP = new Set(["unconnected_items", "track_dangling", "via_dangling", "invalid_outline", "length_out_of_range", "skew_out_of_range", "diff_pair_uncoupled_length_too_long", "missing_footprint", "extra_footprint", "net_conflict", "lib_footprint_mismatch", "lib_footprint_issues", "footprint_symbol_mismatch", "duplicate_footprints"]);

const grow = (b: number[], m: number): Box => [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
const meets = (a: number[], b: number[]) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

/** The neighbourhood of the changed items as a board of its own (the outline always comes along). */
export function liveDrcRegion(doc: BoardDoc, changed: Iterable<string>, margin = 2): { sub: BoardDoc; area: Box | null; ids: Set<string> } {
  const ids = new Set<string>(); let area: Box | null = null;
  for (const id of changed) { const it = doc.items.get(id); if (!it || !it.bbox) continue; ids.add(id); area = area ? [Math.min(area[0], it.bbox[0]), Math.min(area[1], it.bbox[1]), Math.max(area[2], it.bbox[2]), Math.max(area[3], it.bbox[3])] : [it.bbox[0], it.bbox[1], it.bbox[2], it.bbox[3]]; }
  const items = new Map<string, KItem>();
  if (area) {
    const near = ids.size ? Array.from(ids, (id) => grow(doc.items.get(id)!.bbox!, margin)) : [];
    for (const it of doc.items.values()) {
      const l = K.kid(it.node, "layer"); const edge = !!l && K.str(l[1]) === "Edge.Cuts";
      if (edge || ids.has(it.id) || (it.bbox && near.some((b) => meets(b, it.bbox!)))) items.set(it.id, it);
    }
  }
  const sub = Object.assign({}, doc, { items, __bc: {} }) as BoardDoc;
  return { sub, area, ids };
}

/** The violations the change caused, checked around it (see the header). */
export function liveDrc(doc: BoardDoc, settings: unknown, changed: Iterable<string>, opts?: { rules?: string | null; margin?: number }): LiveDrcResult {
  const t0 = Date.now();
  const { sub, area, ids } = liveDrcRegion(doc, changed, opts && opts.margin !== undefined ? opts.margin : 2);
  if (!area || !ids.size) return { markers: [], checked: 0, ms: 0 };
  let ms: { x: number; y: number; severity: string; text: string; ids?: string[]; code: string }[];
  try { ms = drc(sub, settings as never, { rules: opts && opts.rules ? opts.rules : null, unconnected: false, footprintOwn: true }) as never; }
  catch { ms = drc(sub, settings as never, { unconnected: false, footprintOwn: true }) as never; }
  const inside = grow(area, 0.01);
  const out = ms.filter((m) => !SKIP.has(m.code) && ((m.ids || []).some((id) => ids.has(id) || ids.has(String(id).split("#")[0])) || (m.x >= inside[0] && m.x <= inside[2] && m.y >= inside[1] && m.y <= inside[3])))
    .map((m) => ({ x: m.x, y: m.y, severity: m.severity, text: m.text, ids: m.ids || [], code: m.code, live: true as const }));
  return { markers: out, checked: sub.items.size, ms: Date.now() - t0 };
}

/** Merge new live markers with those still standing elsewhere: markers of the re-checked area are replaced. */
export function mergeLive(prev: LiveDrcResult["markers"], next: LiveDrcResult["markers"], area: Box | null, changed: Set<string>): LiveDrcResult["markers"] {
  const keep = prev.filter((m) => !(area && m.x >= area[0] && m.x <= area[2] && m.y >= area[1] && m.y <= area[3]) && !m.ids.some((id) => changed.has(String(id).split("#")[0])));
  const seen = new Set(keep.map((m) => `${m.code}|${m.x.toFixed(4)}|${m.y.toFixed(4)}`));
  for (const m of next) { const k = `${m.code}|${m.x.toFixed(4)}|${m.y.toFixed(4)}`; if (!seen.has(k)) { seen.add(k); keep.push(m); } }
  return keep.slice(0, 500);
}

export const liveDrcApi = { liveDrc, liveDrcRegion, mergeLive };
export type { Pt };
