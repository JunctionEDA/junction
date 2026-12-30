// exports/board-move.ts — put one part of a board somewhere else, from outside the board editor.
//
// board-geometry.ts is how other domains read a board; this is the one thing they may write to it: where a
// footprint stands (its position, its angle and its side).  The mechanical domain's Move board part
// (web/domains/mechanical/boardmove) and the assistant's tool go through it.
//
// The change itself is made by the board tools, by the code that takes a part an MCAD program moved
// (pcb/tools/pcb-tools/mcad-idx.ts applyProposals): the pads and texts turn with the footprint, a flip is
// KiCad's own, and a locked part is left where it is.  The board tools are a script of the page
// (static/pcb-tools.js, `PcbTools`), which a page without a board has not loaded yet: `loadBoardTools()` brings
// them in, once.  They are used from there and never imported, because an import would put a second copy of the
// board editor into every bundle that moves a part.
//
//   await loadBoardTools();
//   const r = movePart(doc, id, { x: 120, y: 60, rot: 90, side: "front" });
//   if (r.change) send([r.change]); else tell(r.why);        // "J1 is locked."
//
// Everything is in the board document's own coordinates: millimetres, Y down, `rot` the angle the file stores
// (degrees, counter-clockwise seen from the front of the board).  "The footprint's frame" is the one its pads are
// written in: its anchor is the origin, before its rotation, Y down.
import { boardShape, localPads, pointInPolygon, type BoardChange, type BoardDoc, type BoardItem, type Pt } from "./board-geometry";

export type PartSide = "front" | "back";
/** Where a footprint stands. */
export interface PartPlace { x: number; y: number; rot: number; side: PartSide }

// ---------------------------------------------------------------- the board tools

interface Moved { key: string; kind: "component"; name: string; x: number; y: number; rot: number; side: "top" | "bottom" }
interface Proposal { id: string; kind: "changed"; itemKind: "component"; name: string; text: string; item: Moved; was: Moved; applicable: true; refs: Record<string, never> }
/** What is used of window.PcbTools (pcb/tools/pcb-tools/index.ts). */
interface BoardTools {
  mcadIdx: { applyProposals(doc: BoardDoc, ps: Proposal[]): { changes: BoardChange[]; skipped: { why: string }[] }; localOutline(fp: BoardItem): Pt[] };
  replacedChange(item: BoardItem, node: SNode): BoardChange;
  isLocked(node: SNode): boolean;
  setLocked(node: SNode, on: boolean): SNode;
  groupOf(doc: BoardDoc, id: string): BoardItem | null;
  courtyardConflicts(doc: BoardDoc, moving: Set<string>): Map<string, Pt[][]>;
}
interface PageLoader { __kcBoot?: { pcbTools?: () => Promise<void> } }

const found = (): BoardTools | null => (globalThis as unknown as { PcbTools?: BoardTools }).PcbTools || null;
function tools(): BoardTools { const t = found(); if (!t) throw new Error("the board tools (static/pcb-tools.js) are not loaded"); return t; }
function canvas(): KiCadCanvasApi { const k = (globalThis as unknown as { KiCadCanvas?: KiCadCanvasApi }).KiCadCanvas; if (!k) throw new Error("the board reader (static/kicad-canvas.js) is not loaded"); return k; }

/** Are the board tools here already?  (movePart, partOutline and moveNotes need them.) */
export const boardToolsReady = (): boolean => !!found();
/** Bring the board tools in, once for the page (the board editor's own loader, pcb/editor/boot.ts). */
export async function loadBoardTools(): Promise<void> {
  if (found()) return;
  const load = (globalThis as unknown as PageLoader).__kcBoot?.pcbTools;
  if (!load) throw new Error("this page cannot load the board tools");
  await load();
  if (!found()) throw new Error("the board tools did not start");
}

// ---------------------------------------------------------------- reading a part

export const isPart = (item: BoardItem | null | undefined): item is BoardItem => !!item && item.kind === "footprint";
/** What a part is called in a sentence: its reference, or its value, or "The part". */
export const partName = (item: BoardItem): string => item.ref || item.value || "The part";
export function placeOf(item: BoardItem): PartPlace { return { x: item.x || 0, y: item.y || 0, rot: item.rot || 0, side: item.layer === "B.Cu" ? "back" : "front" }; }

/** An angle as KiCad writes one: above −180, up to 180. */
export function turn180(a: number): number { const v = ((a % 360) + 360) % 360; const r = Math.round((v > 180 ? v - 360 : v) * 1e6) / 1e6; return r === 0 ? 0 : r === -180 ? 180 : r; }
/** The same place, to a tenth of a micrometre and a ten-thousandth of a degree. */
export function samePlace(a: PartPlace, b: PartPlace): boolean {
  return a.side === b.side && Math.abs(a.x - b.x) < 1.01e-4 && Math.abs(a.y - b.y) < 1.01e-4 && Math.abs(turn180(a.rot - b.rot)) < 1.01e-4;
}

/** A point of a part (in the footprint's frame) on the board, for the part standing at `at`. */
export function onBoard(at: PartPlace, p: Pt): Pt {
  const a = (at.rot * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  return [at.x + p[0] * c + p[1] * s, at.y - p[0] * s + p[1] * c];
}
/** A board point in the footprint's frame of a part standing at `at`. */
export function inPart(at: PartPlace, p: Pt): Pt {
  const a = (at.rot * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), dx = p[0] - at.x, dy = p[1] - at.y;
  return [dx * c - dy * s, dx * s + dy * c];
}
/** The same spot of a part after it changed sides: KiCad writes a flipped footprint with its local Y mirrored. */
export const flippedSpot = (p: Pt): Pt => [p[0], p[1] === 0 ? 0 : -p[1]];
/**
 * The angle a part has after it is turned over where it stands, about the board's vertical (KiCad's F): what is
 * on its left is then on its right.
 */
export const flippedAngle = (rot: number): number => turn180(180 - rot);

/** The outline of a part in its own frame: its courtyard, else its fabrication outline, else a box round its pads. */
export function partOutline(item: BoardItem): Pt[] { return tools().mcadIdx.localOutline(item); }
/** The middle of a part in its own frame: the middle of its outline's extent.  Read from the file alone, so it is the same for everybody. */
export function partMiddle(item: BoardItem): Pt {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of partOutline(item)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const r = (v: number): number => { const n = Math.round(v * 1e4) / 1e4; return n === 0 ? 0 : n; };
  return isFinite(x0) ? [r((x0 + x1) / 2), r((y0 + y1) / 2)] : [0, 0];
}

/** What holds a part in place: its own lock, or the lock of a group it is in (the group's name). */
export type PartLock = { by: "part" } | { by: "group"; group: string };
export function partLock(doc: BoardDoc, id: string): PartLock | null {
  const t = tools(), item = doc.items.get(id);
  if (!item) return null;
  if (t.isLocked(item.node)) return { by: "part" };
  for (let g = t.groupOf(doc, id), guard = 0; g && guard++ < 32; g = t.groupOf(doc, g.id)) if (t.isLocked(g.node)) return { by: "group", group: typeof g.node[1] === "string" ? g.node[1] : "" };
  return null;
}
export const lockText = (item: BoardItem, lock: PartLock): string => (lock.by === "part" ? `${partName(item)} is locked.` : `${partName(item)} is in a locked group${lock.group ? ` (${lock.group})` : ""}.`);

// ---------------------------------------------------------------- moving it

export interface PartMove {
  /** the change to apply and send; null when the part cannot go there (see `why`) or stands there already */
  change: BoardChange | null;
  /** the footprint as the change writes it */
  node: SNode | null;
  why: string;
}
const no = (why: string): PartMove => ({ change: null, node: null, why });

/** The footprint a change of the board tools carries. */
function footprintOf(change: BoardChange): SNode | null {
  const tree = change.sexpr ? canvas().parse(change.sexpr) : null;
  for (const n of tree || []) if (Array.isArray(n) && n[0] === "footprint") return n as SNode;
  return null;
}

/**
 * The change that puts a part at `to`.  A locked part is refused, and its lock is the reason; with `anyway` it is
 * moved and stays locked, as KiCad's Move does once its locks are overridden.
 */
export function movePart(doc: BoardDoc, id: string, to: PartPlace, o: { anyway?: boolean } = {}): PartMove {
  const t = tools(), item = doc.items.get(id);
  if (!isPart(item)) return no("The part is no longer on the board.");
  if (![to.x, to.y, to.rot].every((v) => typeof v === "number" && isFinite(v))) return no("That is not a place on the board.");
  const at = placeOf(item);
  if (samePlace(at, to)) return no("");
  const lock = partLock(doc, id);
  if (lock && !o.anyway) return no(lockText(item, lock));
  const own = t.isLocked(item.node);
  const from: BoardItem = own ? { ...item, node: t.setLocked(canvas().cloneNode(item.node), false) } : item;
  const name = partName(item);
  const as = (p: PartPlace): Moved => ({ key: id, kind: "component", name, x: p.x, y: p.y, rot: turn180(p.rot), side: p.side === "back" ? "bottom" : "top" });
  // the part alone: nothing else of the board matters to a move
  const alone: BoardDoc = { ...doc, items: new Map([[id, from]]) };
  const r = t.mcadIdx.applyProposals(alone, [{ id: `MOVE_${id}`, kind: "changed", itemKind: "component", name, text: "", item: as(to), was: as(at), applicable: true, refs: {} }]);
  const change = r.changes[0];
  if (!change) return no(r.skipped[0]?.why || "The part could not be moved.");
  const node = footprintOf(change);
  if (!node) return no("The part could not be moved.");
  if (!own) return { change, node, why: "" };
  t.setLocked(node, true);
  return { change: t.replacedChange(item, node), node, why: "" };
}

/**
 * The part as a board item at `to`, without touching the document: how it is drawn while it is being moved to
 * the other side (its pads, its silkscreen and its model all change with the side).
 */
export function movedItem(doc: BoardDoc, id: string, to: PartPlace): BoardItem | null {
  const item = doc.items.get(id);
  if (!isPart(item)) return null;
  const node = samePlace(placeOf(item), to) ? canvas().cloneNode(item.node) : movePart(doc, id, to, { anyway: true }).node;
  return node ? canvas().addItem({ ...doc, items: new Map() }, node) : null;
}

/** A copy of a footprint as it is written now, to put it back with (restorePart). */
export const copyOfPart = (item: BoardItem): SNode => canvas().cloneNode(item.node);
/** The change that puts a footprint back exactly as `node` had it (undoing a move nobody has touched since). */
export function restorePart(doc: BoardDoc, id: string, node: SNode): BoardChange | null {
  const item = doc.items.get(id);
  return isPart(item) ? tools().replacedChange(item, canvas().cloneNode(node)) : null;
}
/** What a move leaves to take it back with later (the assistant's undo, pcb/mcp/host.ts undoChanges): the change back, and the footprint as the move wrote it. */
export function undoOfMove(doc: BoardDoc, id: string, before: SNode, after: SNode): { inverse: BoardChange[]; after: { [id: string]: string } } | null {
  const back = restorePart(doc, id, before);
  return back && { inverse: [back], after: { [id]: canvas().serialize(after) } };
}
/** Is the footprint still exactly what `node` says? */
export function isPartAs(doc: BoardDoc, id: string, node: SNode): boolean {
  const item = doc.items.get(id);
  return isPart(item) && canvas().serialize(item.node) === canvas().serialize(node);
}

// ---------------------------------------------------------------- what a move means for the rest of the board

export interface MoveNotes {
  /** the parts whose courtyards it would overlap there (KiCad's courtyard rule), by reference */
  overlaps: string[];
  /** its pads that would lie outside the board's outline, of how many */
  offBoard: number; pads: number;
}

/** Only the footprints of a board: all that a part can be in the way of. */
export function footprintsOf(doc: BoardDoc): BoardDoc {
  const items = new Map<string, BoardItem>();
  for (const [id, it] of doc.items) if (it.kind === "footprint") items.set(id, it);
  return { ...doc, items };
}

/** What would be wrong with a part standing at `to`.  `only` is `footprintsOf(doc)` when the caller keeps it between calls. */
export function moveNotes(doc: BoardDoc, id: string, to: PartPlace, only: BoardDoc = footprintsOf(doc)): MoveNotes {
  const out: MoveNotes = { overlaps: [], offBoard: 0, pads: 0 };
  const there = movedItem(doc, id, to);
  if (!there) return out;
  const trial: BoardDoc = { ...only, items: new Map(only.items) };
  trial.items.set(id, there);
  for (const other of tools().courtyardConflicts(trial, new Set([id])).keys()) {
    const o = other === id ? null : trial.items.get(other);
    if (o) out.overlaps.push(o.ref || o.value || "a part");
  }
  out.overlaps.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const { outlines } = boardShape(doc);
  const at = placeOf(there);
  for (const p of localPads(there.node)) {
    const [x, y] = onBoard(at, [p.x, p.y]);
    out.pads++;
    if (outlines.length && !outlines.some((ol) => pointInPolygon(ol.contour, x, y) && !ol.cutouts.some((h) => pointInPolygon(h, x, y)))) out.offBoard++;
  }
  return out;
}

/**
 * How many tracks and vias end on a part's pads where it stands now.  A move leaves them where they are (KiCad's
 * Move, not its Drag), so they have to be routed again.
 */
export function tracksOn(doc: BoardDoc, id: string): number {
  const item = doc.items.get(id);
  if (!isPart(item)) return 0;
  const at = placeOf(item);
  const kid = (n: SNode, k: string): SNode | undefined => n.find((c) => Array.isArray(c) && c[0] === k) as SNode | undefined;
  const num = (v: unknown): number => (typeof v === "number" ? v : Number(v) || 0);
  const pads = item.node.filter((c): c is SNode => Array.isArray(c) && c[0] === "pad").map((n) => {
    const pos = kid(n, "at"), size = kid(n, "size"), layers = kid(n, "layers"), type = String(n[2] || "");
    // a pad's own angle is absolute in the file
    const r = (num(pos && pos[3]) * Math.PI) / 180;
    const [x, y] = onBoard(at, [num(pos && pos[1]), num(pos && pos[2])]);
    return { x, y, c: Math.cos(r), s: Math.sin(r), w: num(size && size[1]) / 2, h: num(size && size[2]) / 2, layers: (layers ? layers.slice(1) : []).map(String), npth: type === "np_thru_hole" };
  }).filter((p) => !p.npth && p.w > 0 && p.h > 0);
  if (!pads.length) return 0;
  const on = (x: number, y: number, layer: string | null): boolean => pads.some((p) => {
    if (layer && !p.layers.some((l) => l === layer || l === "*.Cu" || (l === "F&B.Cu" && (layer === "F.Cu" || layer === "B.Cu")))) return false;
    const dx = x - p.x, dy = y - p.y;
    return Math.abs(dx * p.c - dy * p.s) <= p.w + 1e-4 && Math.abs(dx * p.s + dy * p.c) <= p.h + 1e-4;
  });
  let n = 0;
  for (const it of doc.items.values()) {
    if (it.kind === "via") { const p = kid(it.node, "at"); if (p && on(num(p[1]), num(p[2]), null)) n++; continue; }
    if (it.kind !== "segment" && it.kind !== "arc") continue;
    const a = kid(it.node, "start"), b = kid(it.node, "end"), l = kid(it.node, "layer"), layer = l ? String(l[1]) : "";
    if ((a && on(num(a[1]), num(a[2]), layer)) || (b && on(num(b[1]), num(b[2]), layer))) n++;
  }
  return n;
}
