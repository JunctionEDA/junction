// Geometry-only schematic cleanup. All operations run on a scratch copy first.
import { K, ToolError, schNets } from "./design";
import { localLabelIssues } from "./labels";
import { cellContents, closedCell, decouplingCaps, fieldShifts, isDecouplingCell, isDivider, pageAreas, passiveFieldShifts, pieces, sectionBoxes } from "./layout";

type Point = [number, number];
type Box = [number, number, number, number];
const key = ([x, y]: Point) => x + "," + y;
const locked = (n: any) => K().kid(n, "locked")?.[1] === "yes" || n.includes("locked");
const box = (a: Point, b: Point): Box => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];

// Only degree-two orthogonal wire chains. Every tap, pin, bus, label and crossing is a boundary.
// New segments cannot pass through anything, even an unconnected wire.
function straighten(doc: any, replace: (id: string, node: any) => void) {
  const k = K(), { full } = pieces(doc);
  type Edge = { id: string; a: Point; b: Point; style: string };
  const ends = new Map<string, Edge[]>(), edges: Edge[] = [];
  for (const it of doc.items.values()) {
    if (it.kind !== "wire" || locked(it.node)) continue;
    const pts = k.ptsOf(it.node);
    if (pts.length !== 2) continue;
    const [a, b] = pts;
    if ((a[0] === b[0]) === (a[1] === b[1])) continue;
    const edge = { id: it.id, a, b, style: k.serialize(k.kid(it.node, "stroke") || ["stroke"]) };
    edges.push(edge);
    for (const p of pts) {
      const group = ends.get(key(p)) || [];
      group.push(edge); ends.set(key(p), group);
    }
  }
  const free = (b: Box, except: Set<string>, pad: number) => {
    for (const [id, o] of full) {
      if (!except.has(id) && o[0] <= b[2] + pad && o[2] >= b[0] - pad &&
          o[1] <= b[3] + pad && o[3] >= b[1] - pad) return false;
    }
    return true;
  };
  const seen = new Set<string>();
  for (const edge of edges) {
    if (seen.has(edge.id)) continue;
    const chain = new Set([edge.id]);
    const walk = (start: Point) => {
      let p = start;
      while (chain.size < 64) {
        const neighbours = ends.get(key(p))!;
        if (neighbours.length !== 2) break;
        const next = neighbours.find(n => !chain.has(n.id));
        if (!next || next.style !== edge.style || seen.has(next.id) ||
            !free(box(p, p), new Set(neighbours.map(n => n.id)), 0.001)) break;
        chain.add(next.id);
        p = key(next.a) === key(p) ? next.b : next.a;
      }
      return p;
    };
    const first = walk(edge.a), last = walk(edge.b);
    for (const id of chain) seen.add(id);
    if (chain.size < 2 || key(first) === key(last)) continue;
    const straight = first[0] === last[0] || first[1] === last[1];
    if (!straight && chain.size < 3) continue;
    // Do not erase an existing crossing or tap anywhere on the interior of this chain.
    const clear = (a: Point, b: Point, margin: number) => {
      const span = box(a, b);
      for (const [id, other] of full) {
        if (chain.has(id)) continue;
        const x0 = Math.max(span[0], other[0] - margin), x1 = Math.min(span[2], other[2] + margin);
        const y0 = Math.max(span[1], other[1] - margin), y1 = Math.min(span[3], other[3] + margin);
        if (x0 > x1 || y0 > y1) continue;
        // Allow a pin or wire to meet the end, but never run along it.
        if (![first, last].some(([x, y]) => Math.max(Math.abs(x0-x), Math.abs(x1-x), Math.abs(y0-y), Math.abs(y1-y)) <= margin + 0.001)) return false;
      }
      return true;
    };
    if (![...chain].every(id => { const [a, b] = k.ptsOf(doc.items.get(id).node); return clear(a, b, 0); })) continue;
    const candidates: Point[][] = straight ? [[first, last]] :
      [[first, [first[0], last[1]], last], [first, [last[0], first[1]], last]];
    const path = candidates.find(row => row.slice(1).every((end, i) => clear(row[i], end, 0.15)));
    if (!path) continue;
    let i = 0;
    for (const id of chain) {
      if (i + 1 >= path.length) { replace(id, null); full.delete(id); continue; }
      const node = k.cloneNode(doc.items.get(id).node);
      k.kid(node, "pts").splice(1, 2, ["xy", ...path[i]], ["xy", ...path[i + 1]]);
      full.set(id, box(path[i], path[i + 1])); replace(id, node); i++;
    }
  }
}

// Restyle existing section boundaries and their headings, never turn a note into a heading.
// A heading that would grow into the circuitry stays as it was for the layout review.
function formatSections(doc: any, replace: (id: string, node: any) => void) {
  const k = K(), { list, full } = pieces(doc);
  const boxes = sectionBoxes(doc, list);
  const caps = boxes.length ? decouplingCaps(doc) : new Set<string>();
  const set = (parent: any[], tag: string, ...values: any[]) => {
    const child = k.kid(parent, tag);
    if (child) child.splice(1, child.length - 1, ...values);
    else parent.push([tag, ...values]);
  };
  for (const it of [...doc.items.values()]) {
    if (locked(it.node)) continue;
    if (isDivider(it) || (it.kind === "rectangle" && k.kid(k.kid(it.node, "stroke") || [], "type")?.[1] === "dash")) {
      const node = k.cloneNode(it.node), stroke = k.kid(node, "stroke");
      set(stroke, "width", 0.13); set(stroke, "color", 159, 58, 51, 1);
      replace(it.id, node);
    } else if (it.kind === "text") {
      const node = k.cloneNode(it.node), [x, y, angle] = k.atOf(node);
      const effects = k.kid(node, "effects"), font = effects && k.kid(effects, "font");
      if (!font || angle || +(k.kid(font, "size")?.[2] || 0) < 2.5) continue;
      const frame = boxes.find(([l,t,r,b]) => x >= l && x <= r && y >= t && y < Math.min(b, t + 7.62));
      if (!frame) continue;
      const [l, t, r] = frame;
      const { parts, texts } = cellContents(doc, full, frame);
      if (texts[0]?.id === it.id && isDecouplingCell(k.str(node[1]), parts, caps)) node[1] = "Decoupling";
      set(node, "at", +((l + r) / 2).toFixed(4), +(t + 5.08).toFixed(4), 0);
      const j = k.kid(effects, "justify");
      if (j) effects.splice(effects.indexOf(j), 1);
      set(font, "size", 3.5, 3.5); set(font, "bold", "yes");
      set(font, "thickness", 0.7); set(font, "color", 0, 0, 0, 1);
      const probe = k.addItem({ ...doc, items: new Map() }, node, it.id);
      const bounds: Box = probe.bbox;
      if (!bounds || bounds[0] <= l || bounds[2] >= r || bounds[1] <= t || bounds[3] >= frame[3]) continue;
      if ([...full].some(([id, b]) => id !== it.id && doc.items.get(id).kind !== "rectangle" && !isDivider(doc.items.get(id)) &&
        bounds[0] < b[2] && bounds[2] > b[0] && bounds[1] < b[3] && bounds[3] > b[1])) continue;
      replace(it.id, node);
      full.set(it.id, bounds);
    }
  }
}

// Translate only whole circuits inside complete cells. No stretching wires, crossing
// the border, moving a locked member, or leaving a no-connect behind to hit another pin.
function centerCircuits(doc: any, replace: (id: string, node: any) => void) {
  const k = K(), sch = (window as any).CollabTools.sch._;
  const { list, full } = pieces(doc), { area, title } = pageAreas(doc.page || [297, 210]);
  const edges = list.filter(p => p.kind === "frame").map(p => p.box);
  const snap = (d: number) => +(Math.round(d / 1.27) * 1.27).toFixed(4);
  const overlaps = (a: Box, b: Box) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
  const movable = new Set(["wire", "bus", "bus_entry", "junction", "no_connect", "symbol", "label", "global_label", "hierarchical_label", "sheet"]);
  for (const cell of sectionBoxes(doc, list)) {
    if (!closedCell(cell, edges, area) || overlaps(cell, title)) continue;
    const { content: b, members, texts, available: a } = cellContents(doc, full, cell);
    if (!b || !texts.length || !texts[0].geom?.some((g: any) => g.t === "text" && g.size >= 3)) continue;
    if (members.some(id => {
      const it = doc.items.get(id);
      return !movable.has(it.kind) || locked(it.node) || it.locked;
    })) continue;
    if (b[0] <= cell[0] || b[1] <= cell[1] || b[2] >= cell[2] || b[3] >= cell[3]) continue;
    const dx = snap((a[0] + a[2] - b[0] - b[2]) / 2), dy = snap((a[1] + a[3] - b[1] - b[3]) / 2);
    if (!dx && !dy) continue;
    const target: Box = [b[0] + dx - 0.2, b[1] + dy - 0.2, b[2] + dx + 0.2, b[3] + dy + 0.2];
    if (target[0] < a[0] || target[1] < a[1] || target[2] > a[2] || target[3] > a[3]) continue;
    const moving = new Set(members);
    if ([...full].some(([id, other]) => !moving.has(id) && doc.items.get(id).kind !== "rectangle" && !isDivider(doc.items.get(id)) &&
      (overlaps(target, other) || overlaps(b, other)))) continue;
    for (const id of members) {
      const it = doc.items.get(id), node = k.cloneNode(it.node);
      sch.shiftNode(it.kind, node, dx, dy);
      replace(id, node);
    }
  }
}

// Keep the anchor on its original conductor. A short stub can grow at the
// labelled end only if no other item touches that end or the new segment.
// New labels may turn in place. Only the cleanup pass may move a wire.
export function fitLocalLabels(doc: any, replace: (id: string, node: any) => void, newLabels?: Set<string>) {
  const k = K(), sch = (window as any).CollabTools.sch._;
  const { area, title } = pageAreas(doc.page || [297, 210]);
  for (const { id, at: [x, y], run, rotation, short_mm } of localLabelIssues(doc, newLabels)) {
    const label = doc.items.get(id);
    if (!run || locked(label.node)) continue;
    const node = k.cloneNode(label.node);
    if (short_mm && !newLabels) {
      const dir = x === run.left ? -1 : x === run.right ? 1 : 0;
      if (!dir) continue;
      const wire = doc.items.get(dir < 0 ? run.first : run.last);
      if (locked(wire.node)) continue;
      const end = +(x + dir * Math.ceil(short_mm / 1.27) * 1.27).toFixed(4);
      const lo = Math.min(x, end), hi = Math.max(x, end);
      if (lo < area[0] || hi > area[2] || y < area[1] || y > area[3] || (hi >= title[0] && y >= title[1])) continue;
      const crosses = ([l, t, r, b]: Box) => l <= hi && r >= lo && t <= y && b >= y;
      let blocked = false;
      for (const it of doc.items.values()) {
        if (it.id === id || it.id === wire.id) continue;
        const [ax, ay] = k.atOf(it.node);
        if ((it.bbox && crosses(it.bbox)) ||
            (it.kind === "symbol" && sch.symbolPins(doc, it).some((p: any) => p.y === y && p.x >= lo && p.x <= hi)) ||
            (ay === y && ax >= lo && ax <= hi)) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      const extended = k.cloneNode(wire.node);
      const pts = k.kids(k.kid(extended, "pts"), "xy");
      const tip = pts.find((p: any) => k.num(p[1]) === x && k.num(p[2]) === y);
      if (pts.length !== 2 || !tip) continue;
      tip[1] = end;
      k.kid(node, "at")[1] = end;
      replace(wire.id, extended);
    }
    sch.setSpinOfNode("label", node, rotation === 180 ? 2 : 0);
    replace(id, node);
  }
}

function electricalState(doc: any) {
  const k = K();
  const symbols = [...doc.items.values()].filter(it => it.kind === "symbol").map(it => [
    it.id, it.ref, it.libId, k.kids(it.node, "property").map((p: any) => [k.str(p[1]), k.str(p[2])])
  ]).sort();
  const nets = schNets(doc).map(n => JSON.stringify([n.board, [...n.labels].sort(), n.pins.map(p => [p.ref, p.number]).sort()])).sort();
  return JSON.stringify([symbols, nets]);
}

export function formatSchematic(original: any) {
  const k = K(), sch = (window as any).CollabTools.sch._;
  const doc = { ...original, items: new Map<string, any>(original.items), lib: new Map(original.lib) };
  const nodes = new Map<string, any>();
  function replace(id: string, node: any) {
    if (node) k.addItem(doc, node, id);
    else doc.items.delete(id);
    nodes.set(id, node);
  }
  const before = electricalState(original);
  straighten(doc, replace);
  fitLocalLabels(doc, replace);
  formatSections(doc, replace);
  for (const it of original.items.values()) {
    if (it.kind !== "symbol" || locked(it.node) || !sch.expectedPowerValue(doc, it)) continue;
    const node = sch.autoplaceNode(doc, it, { manual: true, compactPower: true });
    if (node) replace(it.id, node);
  }
  for (const getShifts of [passiveFieldShifts, fieldShifts]) {
    const shifts = getShifts(doc, { power: true });
    for (const m of shifts) {
      const it = doc.items.get(m.id);
      if (!it || locked(it.node)) continue;
      const node = k.cloneNode(it.node);
      const p = k.kids(node, "property").find((q: any) => k.str(q[1]) === m.field);
      const at = p && k.kid(p, "at");
      if (!at || k.kid(p, "do_not_autoplace")?.[1] === "yes") continue;
      at[1] = +(k.num(at[1]) + m.dx).toFixed(4); at[2] = +(k.num(at[2]) + m.dy).toFixed(4);
      replace(m.id, node);
    }
  }
  centerCircuits(doc, replace);
  if (before !== electricalState(doc)) throw new ToolError("Formatting would alter a net, symbol, value or footprint. Nothing was applied.");
  for (const [id, node] of nodes) if (node && k.serialize(node) === k.serialize(original.items.get(id).node)) nodes.delete(id);
  return nodes;
}
