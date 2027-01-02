// Trim unused margins of a rectangular IC on a private copy in this sheet's symbol cache.
// An electrical anchor, pin root, field, graphic or related drawing must never move with an edge.
import { K, schNets, ToolError } from "./design";

const grid = 1.27;
type Point = [number, number];
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

function connections(doc: KDoc): string {
  return JSON.stringify(schNets(doc).map(n => [n.board, [...n.labels].sort(), n.pins]));
}

function withoutAlias(node: SNode): string {
  const k = K(), copy = k.cloneNode(node);
  const at = copy.findIndex((child: unknown) => Array.isArray(child) && child[0] === "lib_name");
  if (at >= 0) copy.splice(at, 1);
  return k.serialize(copy);
}

// Include pin alternates, aliases, visibility, names and text effects in the comparison.
function pinDefinitions(lib: SNode): string {
  const k = K();
  return JSON.stringify(k.kids(lib, "symbol").map((sub: SNode) =>
    [k.str(sub[1]).slice(-4), k.kids(sub, "pin").map((pin: SNode) => k.serialize(pin))]));
}

/** The proposal carries the private cache entry and the instance together, as Save Symbol to
 *  Schematic does. A null result means there is no safe trim of at least one grid step. */
export function optimizeSymbol(doc: KDoc, it: KItem) {
  const k = K(), s = (window as any).CollabTools.sch._;
  if (doc.type !== "sch" || it.kind !== "symbol" || !/^U[0-9?]/i.test(it.ref || "") || s.isLockedNode(it.node)) return null;
  const original = it.node, [x, y, angle] = k.atOf(original);
  if (!it.geom?.length || angle || k.kid(original, "mirror") || k.num(k.kid(original, "unit")?.[1], 1) !== 1) return null;
  const id = k.str(k.kid(original, "lib_id")?.[1]);
  const lib = doc.lib.get(k.str(k.kid(original, "lib_name")?.[1]) || id);
  if (!lib || !id || k.kid(lib, "extends") || k.kid(lib, "power")) return null;

  // Work directly on the embedded definition. Recreating pins from summaries can lose
  // alternates, UUIDs, electrical types, visibility and pin-specific font settings.
  const entry = k.cloneNode(lib), subs: SNode[] = k.kids(entry, "symbol");
  if (!subs.length || subs.some(sub => !/_[01]_[01]$/.test(k.str(sub[1])))) return null;
  const shapes = subs.flatMap(sub => sub.slice(2).filter(Array.isArray)) as SNode[];
  if (shapes.some(g => !["pin", "rectangle", "unit_name"].includes(k.str(g[0])))) return null;
  const rects = shapes.filter(g => g[0] === "rectangle");
  if (rects.length !== 1 || k.kid(rects[0], "private")) return null;
  const [a, b] = ["start", "end"].map(tag => k.kid(rects[0], tag));
  if (!a || !b) return null;
  const start: Point = [k.num(a[1]), k.num(a[2])], end: Point = [k.num(b[1]), k.num(b[2])];
  const lo: Point = [Math.min(start[0], end[0]), Math.min(start[1], end[1])];
  const hi: Point = [Math.max(start[0], end[0]), Math.max(start[1], end[1])];
  const pins: { number: string; root: Point; side: string; hidden: boolean; shape: string; len: number }[] = s.symbolPins(doc, it);
  if (pins.length < 2 || pins.length !== shapes.filter(g => g[0] === "pin").length ||
      new Set(pins.map(p => p.number)).size !== pins.length || new Set(pins.map(p => String(p.root))).size !== pins.length) return null;

  // A dimension can shrink only when neither of its bounding edges carries a pin. Work in
  // library coordinates (Y up), retaining two grid steps at each end of an outer row.
  const free = [true, true], keepLo: Point = [Infinity, Infinity], keepHi: Point = [-Infinity, -Infinity];
  for (const p of pins) {
    if (!p.number || p.hidden || p.shape !== "line" || !(p.len > 0)) return null;
    const root = [r4(p.root[0] - x), r4(y - p.root[1])];
    const axis = p.side === "left" || p.side === "right" ? 0 : 1, perp = 1 - axis;
    const edge = p.side === "left" || p.side === "bottom" ? lo[axis] : hi[axis];
    if (root[axis] !== edge || root[perp] < lo[perp] || root[perp] > hi[perp]) return null;
    free[axis] = false;
    keepLo[perp] = Math.min(keepLo[perp], root[perp] - 2 * grid);
    keepHi[perp] = Math.max(keepHi[perp], root[perp] + 2 * grid);
  }
  const axis = free.indexOf(true);
  if (axis < 0) return null;
  // Keep all internal lettering clear of the new stroke, including visible values and
  // pin names. An unrelated wire, graphic or symbol inside the body needs human layout.
  const intersects = (box: number[]) => box[0] < x + hi[0] && box[2] > x + lo[0] && box[1] < y - lo[1] && box[3] > y - hi[1];
  for (const other of doc.items.values()) if (other.id !== it.id && other.bbox && intersects(other.bbox)) return null;
  const pad = grid + Math.max(0, k.num(k.kid(k.kid(rects[0], "stroke") || [], "width")?.[1])) / 2;
  for (const g of it.geom) {
    if (g.t !== "text") continue;
    const box = k.geomBox(g);
    if (!box) return null;
    const near = axis ? y - box[3] : box[0] - x, far = axis ? y - box[1] : box[2] - x;
    // Preserve the spacing of a reference or value just outside the body. Receding
    // that edge would leave the field floating a long way from its component.
    if (far <= lo[axis]) keepLo[axis] = lo[axis];
    else if (near >= hi[axis]) keepHi[axis] = hi[axis];
    else if (intersects(box)) {
      keepLo[axis] = Math.min(keepLo[axis], near - pad);
      keepHi[axis] = Math.max(keepHi[axis], far + pad);
    }
  }
  const low = Math.max(lo[axis], r4(Math.floor(r4(keepLo[axis]) / grid) * grid));
  const high = Math.min(hi[axis], r4(Math.ceil(r4(keepHi[axis]) / grid) * grid));
  const reduction = r4(hi[axis] - lo[axis] - (high - low));
  if (!(reduction >= grid && high - low >= 4 * grid)) return null;
  a[axis + 1] = start[axis] < end[axis] ? low : high;
  b[axis + 1] = start[axis] < end[axis] ? high : low;

  // Keep lib_id and all instance fields intact. Allocate a distinct KiCad cache name, so
  // any other symbol using this drawing (including another instance of the same IC) stays put.
  const stem = id.split(":").pop();
  let suffix = 1;
  while (doc.lib.has(stem + "_" + suffix)) suffix++;
  const name = stem + "_" + suffix;
  entry[1] = name;
  // KiCad's schematic reader requires every nested unit's name to start with this
  // private entry's name. Keep the exact unit and body-style suffix.
  for (const sub of subs) sub[1] = name + k.str(sub[1]).slice(-4);
  const node = k.cloneNode(original), alias = k.kid(node, "lib_name");
  if (alias) alias[1] = name;
  else node.splice(node.indexOf(k.kid(node, "lib_id")), 0, ["lib_name", name]);
  const view = { ...doc, items: new Map(doc.items), lib: new Map(doc.lib) };
  view.lib.set(name, entry);
  const sexpr = k.serializeItem(view, { kind: "symbol", node });
  view.lib.delete(name);
  // Verify the actual round-tripped change. Comparing the full instance also checks pin IDs,
  // selected alternate functions, unit, reference, MPN, footprint and every field's position.
  const applied = k.applyChange(view, { kind: "MODIFIED", id: it.id, typeName: "SCH_SYMBOL", sexpr }, 1e4);
  const updated = view.items.get(it.id), saved = view.lib.get(name);
  if (!applied || !updated || !saved || k.serialize(saved) !== k.serialize(entry) ||
      pinDefinitions(saved) !== pinDefinitions(lib) || withoutAlias(updated.node) !== withoutAlias(original) ||
      JSON.stringify(s.symbolPins(view, updated)) !== JSON.stringify(pins) ||
      connections(view) !== connections(doc)) throw new ToolError("Symbol data or connectivity changed during verification. Nothing was applied.");
  return { sexpr, summary: `Reduce ${it.ref} body ${axis ? "height" : "width"} by ${reduction} mm on a schematic-only copy, ${pins.length} pins unchanged` };
}
