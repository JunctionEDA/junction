// drawing/mech/ops.ts — what a person does to a drawing of a part studio or an assembly with the pointer, as the
// changes to its document: pick what a dimension hangs on (the named edges, vertices and holes a view's geometry
// carries), turn one or two picks and the place of the number into a dimension, move a view with what belongs to
// it, add a view beside or out of another, give every hole of a view its centre mark, every part its balloon.
//
// The editor (./editor) calls these with the pointer's place; a node test calls them with numbers.  Pure.
import { newId, type Item, type ItemChange, type ItemDoc, type Json, type JsonObject } from "../../../../shared/itemdoc/itemdoc";
import { defaultsFor, lastOrder, nextLetter, nextName, type ObjectType } from "../format";
import { isViewType, type Attach } from "./format";
import type { BomLine, MechData } from "./generate";
import { along, lineOf, resolveAttach, type P2, type VEdge, type ViewGeom } from "./geometry";
import { toPage, toView, viewTf, type ViewTf } from "./render";

type Pt = [number, number];
const num = (v: Json | undefined, d: number): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const r2 = (v: number): number => Math.round(v * 100) / 100;

// ---------------------------------------------------------------- picking

/** Something of a view a dimension or an annotation can hang on. */
export interface Picked {
  view: string;
  attach: Attach;
  /** where it is in the view (u, v) and on the page */
  p: P2; page: Pt;
  /** a point (a vertex, an end, a middle, a centre, a corner of the view's box), a whole straight edge, or a circle, an arc or a hole */
  what: "point" | "line" | "round";
  /** for a line: its two ends in the view; for a round: its centre and radius */
  line?: [P2, P2]; c?: P2; r?: number; arc?: boolean;
  /** how far the pointer was from it, page mm */
  d: number;
}

const segDist = (p: P2, a: P2, b: P2): number => {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t);
};
const polyDist = (p: P2, pts: number[]): number => { let d = Infinity; for (let i = 2; i < pts.length; i += 2) d = Math.min(d, segDist(p, [pts[i - 2], pts[i - 1]], [pts[i], pts[i + 1]])); return d; };
const several = (g: ViewGeom): boolean => Object.keys(g.parts).length > 1;
const named = (g: ViewGeom, e: VEdge): Attach | null => (e.name ? { edge: e.name, ...(several(g) ? { part: e.part } : {}) } : e.face ? { face: e.face, ...(several(g) ? { part: e.part } : {}) } : null);

/**
 * What of a view lies under a point of it (u, v), within `tol` millimetres of the view: a point first (a vertex,
 * the centre of a circle or a hole, the end or the middle of an edge, a corner of the view's box), then a hole
 * or a circle by its rim, then a straight edge as a whole.  Only what has a name is offered, so that what is
 * attached follows the model.  `points` false leaves the points out (a centre mark wants the circle).
 */
export function pickIn(viewId: string, g: ViewGeom, t: ViewTf, u: number, v: number, tol: number, o: { points?: boolean; hidden?: boolean } = {}): Picked | null {
  const at: P2 = [u, v];
  const page = (p: P2): Pt => toPage(t, p[0], p[1]);
  let best: Picked | null = null;
  const offer = (attach: Attach, p: P2, what: Picked["what"], d: number, more: Partial<Picked> = {}): void => {
    if (d > tol) return;
    // a point wins over a line it lies on: lines are offered a little further away than they are
    const rank = what === "point" ? d * 0.6 : what === "round" ? d * 0.9 : d + tol * 0.25;
    if (!best || rank < (best as Picked & { rank: number }).rank) best = Object.assign({ view: viewId, attach, p, page: page(p), what, d, ...more }, { rank }) as Picked;
  };
  const part = (id: string): JsonObject => (several(g) ? { part: id } : {});
  if (o.points !== false) {
    for (const x of g.vertices) offer({ vertex: x.name, ...part(x.part) }, x.p, "point", Math.hypot(x.p[0] - u, x.p[1] - v));
    if (g.box) for (const [name, x, y] of [["top_left", g.box[0], g.box[3]], ["top_right", g.box[2], g.box[3]], ["bottom_left", g.box[0], g.box[1]], ["bottom_right", g.box[2], g.box[1]]] as [NonNullable<Attach["box"]>, number, number][]) offer({ box: name }, [x, y], "point", Math.hypot(x - u, y - v) * 1.3);
  }
  for (const h of g.holes) {
    const dc = Math.hypot(h.c[0] - u, h.c[1] - v), a: Attach = { face: h.face, ...part(h.part) };
    if (o.points !== false) offer({ ...a, at: "center" }, h.c, "point", dc);
    offer(a, h.c, "round", Math.abs(dc - h.d / 2), { c: h.c, r: h.d / 2 });
  }
  for (const e of g.edges) {
    if (!e.visible && !o.hidden) continue;
    const a = named(g, e); if (!a) continue;
    if (e.c && e.r && (e.geom === "circle" || e.geom === "arc")) {
      // a hole's rim is the hole: it is offered above, by its wall, so that a callout reads its depth
      if (g.holes.some((h) => Math.hypot(h.c[0] - e.c![0], h.c[1] - e.c![1]) < 1e-3 && Math.abs(h.d / 2 - e.r!) < 1e-3)) continue;
      if (o.points !== false) offer({ ...a, at: "center" }, e.c, "point", Math.hypot(e.c[0] - u, e.c[1] - v));
      offer(a, e.c, "round", polyDist(at, e.pts), { c: e.c, r: e.r, arc: e.geom === "arc" });
      continue;
    }
    if (e.geom !== "line" || e.kind === "outline" || !e.name) continue;
    const all = g.edges.filter((x) => x.name === e.name && x.part === e.part);
    const l = lineOf(all); if (!l) continue;
    if (o.points !== false) {
      // the ends of the whole edge, in the order the kernel gives the visible piece (resolveAttach's "start" and "end")
      const res = resolveAttach(g, a);
      if (res && res.edge) {
        const s: P2 = [res.edge.pts[0], res.edge.pts[1]], en: P2 = [res.edge.pts[res.edge.pts.length - 2], res.edge.pts[res.edge.pts.length - 1]];
        offer({ ...a, at: "start" }, s, "point", Math.hypot(s[0] - u, s[1] - v));
        offer({ ...a, at: "end" }, en, "point", Math.hypot(en[0] - u, en[1] - v));
        const m = along(res.edge.pts, 0.5); offer({ ...a, at: "mid" }, m, "point", Math.hypot(m[0] - u, m[1] - v) * 1.2);
      }
    }
    offer(a, [(l[0][0] + l[1][0]) / 2, (l[0][1] + l[1][1]) / 2], "line", segDist(at, l[0], l[1]), { line: l });
  }
  if (best) delete (best as Picked & { rank?: number }).rank;
  return best;
}

/** The nearest thing to hang on under a page point, over every view of a sheet that is drawn. */
export function pickAt(doc: ItemDoc, data: MechData, views: readonly Item[], x: number, y: number, tolPage: number, o: { points?: boolean } = {}): Picked | null {
  let best: Picked | null = null;
  for (const it of views) {
    const g = data.views[it.id], t = g && viewTf(doc, it, data);
    if (!g || !t) continue;
    const [u, v] = toView(t, x, y);
    const p = pickIn(it.id, g, t, u, v, tolPage / t.k, { ...o, hidden: it.hidden === true });
    if (p) { p.d *= t.k; if (!best || p.d < best.d) best = p; }
  }
  return best;
}

// ---------------------------------------------------------------- dimensions

const horizontalOffset = (pa: Pt, pb: Pt, y: number): number => { const lo = Math.min(pa[1], pb[1]), hi = Math.max(pa[1], pb[1]); return y < (lo + hi) / 2 ? Math.max(2, lo - y) : -Math.max(2, y - hi); };
const verticalOffset = (pa: Pt, pb: Pt, x: number): number => { const lo = Math.min(pa[0], pb[0]), hi = Math.max(pa[0], pb[0]); return x > (lo + hi) / 2 ? Math.max(2, x - hi) : -Math.max(2, lo - x); };
const alignedOffset = (pa: Pt, pb: Pt, at: Pt): number => { const L = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) || 1, nx = (pb[1] - pa[1]) / L, ny = -(pb[0] - pa[0]) / L; return (at[0] - pa[0]) * nx + (at[1] - pa[1]) * ny; };

/**
 * The dimension one or two picks make, with its number at the page point `at`:
 *   a circle, an arc or a hole            its diameter (an arc: its radius), the leader towards `at`
 *   a straight edge                       its length
 *   two points                            the distance between them, across or up and down by where the number is put
 *   two straight edges                    the angle between them; the distance when they are parallel
 *   a straight edge and a point           the distance from the edge to the point
 * Null when the picks measure nothing (two picks of different views, the same thing twice).
 */
export function dimensionProps(doc: ItemDoc, data: MechData, a: Picked, b: Picked | null, at: Pt): JsonObject | null {
  const view = doc.items.get(a.view), t = view && viewTf(doc, view, data);
  if (!view || !t) return null;
  if (b && (b.view !== a.view || JSON.stringify(b.attach) === JSON.stringify(a.attach))) return null;
  const P = (p: P2): Pt => toPage(t, p[0], p[1]);
  if (!b) {
    if (a.what === "round" && a.c && a.r) {
      const c = P(a.c), dx = at[0] - c[0], dy = at[1] - c[1], l = Math.hypot(dx, dy);
      const angle = l < 0.01 ? 45 : Math.round(Math.atan2(-dy, dx) * 180 / Math.PI);
      return { view: a.view, kind: a.arc ? "radius" : "diameter", a: a.attach, angle, offset: r2(Math.max(4, l - a.r * t.k)) };
    }
    if (a.what !== "line" || !a.line) return null;
    const pa = P(a.line[0]), pb = P(a.line[1]), dx = Math.abs(pb[0] - pa[0]), dy = Math.abs(pb[1] - pa[1]);
    if (dy < 0.02 * Math.max(1, dx)) return { view: a.view, kind: "linear", direction: "horizontal", a: a.attach, offset: r2(horizontalOffset(pa, pb, at[1])) };
    if (dx < 0.02 * Math.max(1, dy)) return { view: a.view, kind: "linear", direction: "vertical", a: a.attach, offset: r2(verticalOffset(pa, pb, at[0])) };
    return { view: a.view, kind: "aligned", a: a.attach, offset: r2(alignedOffset(pa, pb, at)) };
  }
  const dir = (l: [P2, P2]): P2 => { const n = Math.hypot(l[1][0] - l[0][0], l[1][1] - l[0][1]) || 1; return [(l[1][0] - l[0][0]) / n, (l[1][1] - l[0][1]) / n]; };
  if (a.what === "line" && b.what === "line" && a.line && b.line) {
    const da = dir(a.line), db = dir(b.line), cross = da[0] * db[1] - da[1] * db[0];
    if (Math.abs(cross) > 0.02) {
      // the corner the two edges meet in, and how far from it the number is
      const t0 = ((b.line[0][0] - a.line[0][0]) * db[1] - (b.line[0][1] - a.line[0][1]) * db[0]) / cross;
      const c = P([a.line[0][0] + da[0] * t0, a.line[0][1] + da[1] * t0]);
      return { view: a.view, kind: "angular", a: a.attach, b: b.attach, offset: r2(Math.max(2, Math.hypot(at[0] - c[0], at[1] - c[1]) - 6)) };
    }
  }
  // a whole edge is measured from its middle: the distance square to it is the same from any point of it
  const end = (p: Picked): Attach => (p.what === "line" ? { ...p.attach, at: "mid" } : p.what === "round" ? { ...p.attach, at: "center" } : p.attach);
  const pa = P(a.what === "round" && a.c ? a.c : a.p), pb = P(b.what === "round" && b.c ? b.c : b.p);
  const line = a.what === "line" && a.line ? a.line : b.what === "line" && b.line ? b.line : null;
  let direction: "horizontal" | "vertical";
  if (line) { const d = dir(line); direction = Math.abs(d[0]) >= Math.abs(d[1]) ? "vertical" : "horizontal"; }
  else {
    const x0 = Math.min(pa[0], pb[0]), x1 = Math.max(pa[0], pb[0]), y0 = Math.min(pa[1], pb[1]), y1 = Math.max(pa[1], pb[1]);
    const inX = at[0] >= x0 && at[0] <= x1, inY = at[1] >= y0 && at[1] <= y1;
    // above or below the two points: the distance across; beside them: the distance up and down
    direction = inX && !inY ? "horizontal" : inY && !inX ? "vertical" : (x1 - x0) >= (y1 - y0) ? "horizontal" : "vertical";
    if (direction === "horizontal" && x1 - x0 < 1e-6) direction = "vertical"; else if (direction === "vertical" && y1 - y0 < 1e-6) direction = "horizontal";
  }
  return { view: a.view, kind: "linear", direction, a: end(a), b: end(b), offset: r2(direction === "horizontal" ? horizontalOffset(pa, pb, at[1]) : verticalOffset(pa, pb, at[0])) };
}

/** Where a dimension's number goes when it is dragged to the page point `at`: its offset (and a diameter's angle). */
export function dimensionMoved(doc: ItemDoc, data: MechData, dim: Item, at: Pt, measured: { a: P2; b: P2; c?: P2; r?: number } | null): JsonObject | null {
  const view = doc.items.get(String(dim.view)), t = view && viewTf(doc, view, data);
  if (!view || !t || !measured) return null;
  const kind = typeof dim.kind === "string" ? dim.kind : "linear";
  const pa = toPage(t, measured.a[0], measured.a[1]), pb = toPage(t, measured.b[0], measured.b[1]);
  if (kind === "angular" && measured.c) { const c = toPage(t, measured.c[0], measured.c[1]); return { offset: r2(Math.max(0, Math.hypot(at[0] - c[0], at[1] - c[1]) - 6)) }; }
  if ((kind === "radius" || kind === "diameter") && measured.c && measured.r) {
    const c = toPage(t, measured.c[0], measured.c[1]), dx = at[0] - c[0], dy = at[1] - c[1], l = Math.hypot(dx, dy);
    return l < 0.01 ? null : { angle: Math.round(Math.atan2(-dy, dx) * 180 / Math.PI), offset: r2(Math.max(3, l - measured.r * t.k)) };
  }
  if (kind === "aligned" || kind === "radius" || kind === "diameter") return { offset: r2(alignedOffset(pa, pb, at)) };
  return { offset: r2(dim.direction === "vertical" ? verticalOffset(pa, pb, at[0]) : horizontalOffset(pa, pb, at[1])) };
}

// ---------------------------------------------------------------- adding and moving

/** A new object of the drawing as a change, named and ordered after what is there. */
export function addChange(doc: ItemDoc, type: ObjectType, props: JsonObject, order?: string): { item: Item; change: ItemChange } {
  const item = { ...defaultsFor(type), name: nextName(doc, type), ...props, id: newId(), type, order: order || lastOrder(doc) } as Item;
  return { item, change: { id: item.id, kind: "ADDED", typeName: type, item } };
}
/** Several objects at once, each ordered after the one before. */
export function addChanges(doc: ItemDoc, list: { type: ObjectType; props: JsonObject }[]): { items: Item[]; changes: ItemChange[] } {
  const items: Item[] = [], changes: ItemChange[] = []; let order = lastOrder(doc);
  // each takes the next free name of its kind ("Centre Mark 1", "Centre Mark 2"), though the document has none of them yet
  const used = new Set<string>(); for (const it of doc.items.values()) if (typeof it.name === "string") used.add(it.name);
  for (const o of list) {
    const r = addChange(doc, o.type, o.props, order); order += "V";
    if (typeof o.props.name !== "string" && typeof r.item.name === "string" && used.has(r.item.name)) {
      const stem = r.item.name.replace(/\s+\d+$/, ""); let n = 1; while (used.has(`${stem} ${n}`)) n++;
      r.item.name = `${stem} ${n}`;
    }
    if (typeof r.item.name === "string") used.add(r.item.name);
    items.push(r.item); changes.push(r.change);
  }
  return { items, changes };
}

/** The views made from a view, and theirs. */
export function viewsFrom(doc: ItemDoc, id: string): Item[] {
  const out: Item[] = [];
  const visit = (of: string, depth: number): void => { if (depth > 12) return; for (const it of doc.items.values()) if (it.of === of && isViewType(it.type) && !out.includes(it)) { out.push(it); visit(it.id, depth + 1); } };
  visit(id, 0);
  return out;
}

/**
 * The changes that move an object by (dx, dy) on its page.  A view takes along what belongs to it: the notes,
 * balloons, callouts and datums on it (their text is placed on the page, their arrow on the model), and the views
 * projected from it, which stay in line with it and keep their distance.  A projected view moves only along
 * its line of projection.
 */
export function moveChanges(doc: ItemDoc, id: string, dx: number, dy: number): ItemChange[] {
  const it = doc.items.get(id); if (!it || (!dx && !dy)) return [];
  const out: ItemChange[] = [], seen = new Set<string>();
  const shift = (x: Item, mx: number, my: number): void => {
    if (seen.has(x.id) || typeof x.x !== "number" || typeof x.y !== "number" || (!mx && !my)) return; seen.add(x.id);
    const props: { path: string[]; value: Json }[] = [];
    if (mx) props.push({ path: ["x"], value: r2(x.x + mx) }); if (my) props.push({ path: ["y"], value: r2(x.y + my) });
    out.push({ id: x.id, kind: "MODIFIED", typeName: x.type, props });
  };
  const withView = (v: Item, mx: number, my: number, depth: number): void => {
    if (depth > 12) return;
    shift(v, mx, my);
    for (const a of doc.items.values()) {
      if (a.view === v.id && !isViewType(a.type) && !["hole_table", "bend_table", "model_dim"].includes(a.type)) shift(a, mx, my);
      // a view projected from this one keeps its distance; details and sections are placed on their own
      if (a.of === v.id && a.type === "projected_view") withView(a, mx, my, depth + 1);
    }
  };
  if (it.type === "projected_view") { const up = it.direction === "up" || it.direction === "down"; withView(it, up ? 0 : dx, up ? dy : 0, 0); }
  else if (isViewType(it.type)) withView(it, dx, dy, 0);
  else shift(it, dx, dy);
  return out;
}

/** The changes that delete an object with what cannot be without it: a view's dimensions, annotations, tables and the views made from it. */
export function deleteChanges(doc: ItemDoc, id: string): ItemChange[] {
  const it = doc.items.get(id); if (!it) return [];
  const gone = new Map<string, Item>([[it.id, it]]);
  if (isViewType(it.type)) {
    for (const v of viewsFrom(doc, it.id)) gone.set(v.id, v);
    for (const a of doc.items.values()) if (typeof a.view === "string" && gone.has(a.view)) gone.set(a.id, a);
  }
  return [...gone.values()].map((x) => ({ id: x.id, kind: "REMOVED" as const, typeName: x.type }));
}

/** Which side of a view a page point is on: where a view projected from it would go. */
export function sideOf(box: [number, number, number, number], x: number, y: number): "left" | "right" | "up" | "down" {
  const cx = (box[0] + box[2]) / 2, cy = (box[1] + box[3]) / 2, hw = Math.max(1, (box[2] - box[0]) / 2), hh = Math.max(1, (box[3] - box[1]) / 2);
  const nx = (x - cx) / hw, ny = (y - cy) / hh;
  return Math.abs(nx) >= Math.abs(ny) ? (nx >= 0 ? "right" : "left") : ny >= 0 ? "down" : "up";
}

/** A view projected from `parent` towards the page point (x, y). */
export function projectedProps(parent: Item, box: [number, number, number, number], x: number, y: number): JsonObject {
  const direction = sideOf(box, x, y), names: Record<string, string> = { left: "Left", right: "Right", up: "Top", down: "Bottom" };
  return { of: parent.id, direction, x: r2(x), y: r2(y), hidden: parent.hidden === true, name: `${typeof parent.name === "string" ? parent.name : "View"} ${names[direction].toLowerCase()}` };
}

type Box4 = [number, number, number, number];
/**
 * Where a new view w × h goes: the first of `tries` (centres, nearest first) whose box touches none of `taken`
 * (the boxes of what is on the sheet already); the first of them when every one is taken.
 */
function freePlace(tries: Pt[], w: number, h: number, taken: readonly Box4[]): Pt {
  const m = 4;
  for (const [x, y] of tries) if (!taken.some((b) => x - w / 2 - m < b[2] && x + w / 2 + m > b[0] && y - h / 2 - m < b[3] && y + h / 2 + m > b[1])) return [x, y];
  return tries[0];
}

/**
 * A section through a view along the line a → b of it (u, v), snapped level or upright when it nearly is; placed
 * beside the view (below or above a level cut, right or left of an upright one), clear of what `taken` holds.
 */
export function sectionProps(doc: ItemDoc, parent: Item, box: Box4, a: P2, b: P2, taken: readonly Box4[] = []): JsonObject {
  let [au, av] = a, [bu, bv] = b;
  const du = Math.abs(bu - au), dv = Math.abs(bv - av);
  if (dv < du * 0.14) { av = bv = (av + bv) / 2; } else if (du < dv * 0.14) { au = bu = (au + bu) / 2; }
  const level = Math.abs(bv - av) <= Math.abs(bu - au);
  const w = box[2] - box[0], h = box[3] - box[1], cx = (box[0] + box[2]) / 2, cy = (box[1] + box[3]) / 2;
  const tries: Pt[] = [];
  for (const k of [0, 1, 2, 3]) {
    if (level) tries.push([cx, box[3] + 30 + h / 2 + k * (h + 20)], [cx, box[1] - 30 - h / 2 - k * (h + 20)]);
    else tries.push([box[2] + 30 + w / 2 + k * (w + 20), cy], [box[0] - 30 - w / 2 - k * (w + 20), cy]);
  }
  const at = freePlace(tries.filter((p) => p[0] > w / 2 && p[1] > h / 2), w, h, taken) || tries[0];
  return { of: parent.id, a: [r2(au), r2(av)], b: [r2(bu), r2(bv)], letter: nextLetter(doc), x: r2(at[0]), y: r2(at[1]) };
}

/** A detail of a view: a circle about `center` (u, v) of it, twice the size, beside the view and clear of what `taken` holds. */
export function detailProps(doc: ItemDoc, parent: Item, t: ViewTf, box: Box4, center: P2, radius: number, taken: readonly Box4[] = []): JsonObject {
  const scale = [1.5, 2, 2.5, 3, 4, 5, 8, 10, 20].find((s) => s >= t.k * 2) || t.k * 2, r = Math.max(0.5, radius), R = r * scale;
  const cx = (box[0] + box[2]) / 2, cy = (box[1] + box[3]) / 2;
  const tries: Pt[] = [];
  for (const k of [0, 1, 2]) tries.push([box[2] + 24 + R + k * (2 * R + 16), cy], [cx, box[1] - 24 - R - k * (2 * R + 16)], [cx, box[3] + 24 + R + k * (2 * R + 16)], [box[0] - 24 - R - k * (2 * R + 16), cy]);
  const at = freePlace(tries.filter((p) => p[0] > R && p[1] > R), 2 * R, 2 * R, taken) || tries[0];
  return { of: parent.id, center: [r2(center[0]), r2(center[1])], radius: r2(r), scale, letter: nextLetter(doc), x: r2(at[0]), y: r2(at[1]) };
}

/** A centre mark for every hole and whole circle of a view that has none yet. */
export function centerMarkProps(doc: ItemDoc, viewId: string, g: ViewGeom): JsonObject[] {
  const have = new Set<string>();
  for (const it of doc.items.values()) if (it.type === "center_mark" && it.view === viewId && it.at && typeof it.at === "object") have.add(JSON.stringify([(it.at as Attach).face || (it.at as Attach).edge, (it.at as Attach).part || ""]));
  const out: JsonObject[] = [], many = several(g);
  const add = (at: Attach, key: string, part: string): void => { const k = JSON.stringify([key, many ? part : ""]); if (have.has(k)) return; have.add(k); out.push({ view: viewId, at: at as unknown as JsonObject }); };
  for (const h of g.holes) add({ face: h.face, ...(many ? { part: h.part } : {}) }, h.face, h.part);
  for (const e of g.edges) if (e.visible && e.geom === "circle" && e.c && e.name && !g.holes.some((h) => Math.hypot(h.c[0] - e.c![0], h.c[1] - e.c![1]) < 1e-3)) add({ edge: e.name, ...(many ? { part: e.part } : {}) }, e.name, e.part);
  return out;
}

/** A balloon for every top line of the bill of materials whose part is in the view and has none yet, in a row above the view. */
export function balloonProps(doc: ItemDoc, viewId: string, g: ViewGeom, box: [number, number, number, number], rows: readonly BomLine[]): JsonObject[] {
  const have = new Set<string>();
  for (const it of doc.items.values()) if (it.type === "balloon" && it.view === viewId && typeof it.part === "string") have.add(it.part);
  const want: string[] = [];
  for (const r of rows) {
    if (r.item.includes(".")) continue;
    if (r.instances.some((i) => have.has(i))) continue;
    const inst = r.instances.find((i) => g.parts[i] || Object.keys(g.parts).some((id) => id.startsWith(i + ":") || id.startsWith(i + "/")));
    if (inst) want.push(inst);
  }
  const step = Math.min(13, Math.max(9, (box[2] - box[0]) / Math.max(1, want.length)));
  const x0 = (box[0] + box[2]) / 2 - (want.length - 1) * step / 2;
  return want.map((part, i) => ({ view: viewId, part, x: r2(x0 + i * step), y: r2(box[1] - 10) }));
}

/** The item ids a drawing needs to be generated again for: anything but where things sit on the page. */
export const PLACEMENT_KEYS = new Set(["x", "y", "offset", "angle", "name", "label", "w", "size", "text", "prefix", "suffix", "precision", "tol", "title"]);
