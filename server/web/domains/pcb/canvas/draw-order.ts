// draw-order.ts — draw order within a layer (Junction; KiCad draws a layer's items in file order and sorts the
// file on save, so overlapping graphics cannot be stacked on purpose).  Bring to Front, Bring Forward, Send
// Backward and Send to Back give an item a rank; the board is drawn rank by rank, and items of one rank keep the
// file's order.  Ranks are kept in the project file (board.junction_draw_order: { "<item uuid>": rank }) so every
// collaborator sees the same stacking and the board file keeps KiCad's format.  Pure.
type Box = number[];
interface Item { id: string; kind: string; layer?: string; bbox?: Box | null; geom?: { layer?: string }[] }
export type Ranks = Record<string, number>;
export type DrawOrderMove = "front" | "back" | "forward" | "backward";

const rankOf = (r: Ranks | null | undefined, id: string): number => (r && typeof r[id] === "number" && isFinite(r[id]) ? r[id] : 0);
/** The items in drawing order: by rank, then as the file has them (a stable sort; the list as it is when no rank is set). */
export function orderedItems<T extends Item>(items: Iterable<T>, ranks: Ranks | Map<string, number> | null | undefined): T[] {
  const list = Array.from(items);
  const r: Ranks | null = ranks instanceof Map ? Object.fromEntries(ranks) : ranks || null;
  if (!r || !Object.keys(r).length) return list;
  return list.map((it, i) => ({ it, i, k: rankOf(r, it.id) })).sort((a, b) => a.k - b.k || a.i - b.i).map((x) => x.it);
}
/** The layers an item draws on. */
export function layersOf(it: Item): Set<string> {
  const out = new Set<string>(); if (it.layer) out.add(it.layer);
  for (const g of it.geom || []) if (g && g.layer) out.add(g.layer);
  return out;
}
const overlaps = (a: Item, b: Item): boolean => {
  const p = a.bbox, q = b.bbox; if (!p || !q) return false;
  if (p[2] < q[0] || q[2] < p[0] || p[3] < q[1] || q[3] < p[1]) return false;
  const la = layersOf(a); for (const l of layersOf(b)) if (la.has(l)) return true; return false;
};
/**
 * The ranks after moving `ids` (in their current order): to the front or back of everything on their layers, or one
 * step past the next overlapping item on a shared layer.  Ranks of 0 are dropped; the rest stay whole numbers.
 */
export function moveDrawOrder(items: Iterable<Item>, ranks: Ranks | null | undefined, ids: readonly string[], how: DrawOrderMove): Ranks {
  const all = Array.from(items), out: Ranks = Object.assign({}, ranks || {});
  const sel = new Set(ids), byId = new Map(all.map((it) => [it.id, it]));
  let order = orderedItems(all, out);
  const moving = order.filter((it) => sel.has(it.id));
  if (!moving.length) return clean(out);
  if (how === "front" || how === "back") {
    const shared = new Set<string>(); for (const m of moving) for (const l of layersOf(m)) shared.add(l);
    const others = all.filter((it) => !sel.has(it.id) && [...layersOf(it)].some((l) => shared.has(l))).map((it) => rankOf(out, it.id));
    if (how === "front") { let r = Math.max(0, ...others, ...moving.map((m) => rankOf(out, m.id))) + 1; for (const m of moving) out[m.id] = r++; }
    else { let r = Math.min(0, ...others, ...moving.map((m) => rankOf(out, m.id))) - moving.length; for (const m of moving) out[m.id] = r++; }
    return clean(out);
  }
  // forward / backward: one item at a time, the topmost first when going forward so they keep their stacking
  const steps = how === "forward" ? moving.slice().reverse() : moving;
  for (const m of steps) {
    order = orderedItems(all, out); const i = order.indexOf(byId.get(m.id)!);
    const span = how === "forward" ? order.slice(i + 1) : order.slice(0, i).reverse();
    const next = span.find((o) => !sel.has(o.id) && overlaps(m, o)); if (!next) continue;
    const nr = rankOf(out, next.id);
    // past the neighbour: one rank above (below) it, and the items of that rank that the file puts after (before)
    // the neighbour stay where they were relative to it
    out[m.id] = how === "forward" ? nr + 1 : nr - 1;
  }
  return clean(out);
}
function clean(r: Ranks): Ranks { const out: Ranks = {}; for (const [k, v] of Object.entries(r)) if (typeof v === "number" && isFinite(v) && v !== 0) out[k] = Math.round(v); return out; }
/** Ranks of items that are gone are dropped (the project file does not keep growing). */
export function pruneRanks(r: Ranks | null | undefined, exists: (id: string) => boolean): Ranks { const out: Ranks = {}; for (const [k, v] of Object.entries(r || {})) if (exists(k)) out[k] = v; return out; }
/** The ranks from a parsed project file (board.junction_draw_order), read defensively. */
export function ranksFromProject(pro: unknown): Ranks {
  const b = pro && typeof pro === "object" ? (pro as { board?: { junction_draw_order?: unknown } }).board : null;
  const m = b && b.junction_draw_order; if (!m || typeof m !== "object") return {};
  return clean(m as Ranks);
}
