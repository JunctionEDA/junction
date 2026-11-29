// ---------------------------------------------------------------- auto-rotate on placement (global / hierarchical labels)
// SCH_SCREEN::GetLabelOrientationForPoint and SCH_EDIT_FRAME::AutoRotateItem.  The flag (the label dialog's
// "Auto" checkbox, SCH_LABEL_BASE::m_autoRotateOnPlacement) is not saved in the file: it lives with the item on
// this page, and the last value is remembered for the next label (m_lastAutoLabelRotateOnPlacement).
import type { Pt } from "./types";
import { autoplaceLabelNode, symbolPins } from "./autoplace";
import { degOf } from "../arc-geom";
import { K, S, atOf, kid, num, ptsOf } from "./state";
import { modChange } from "./util";

/** SPIN_STYLE as the web keeps it: the label's angle / 90 — 0 RIGHT, 1 UP, 2 LEFT, 3 BOTTOM. */
export type Spin = 0 | 1 | 2 | 3;
export const SPIN_RIGHT: Spin = 0, SPIN_UP: Spin = 1, SPIN_LEFT: Spin = 2, SPIN_BOTTOM: Spin = 3;
const autoIds = (): Set<string> => (S.autoRotateIds = S.autoRotateIds || new Set<string>());
export function autoRotateOf(id: string): boolean { return autoIds().has(id); }
export function setAutoRotate(id: string, on: boolean): void { if (on) autoIds().add(id); else autoIds().delete(id); }
export const supportsAutoRotate = (kind: string): boolean => kind === "global_label" || kind === "hierarchical_label";

const eq = (a: Pt, b: Pt): boolean => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
/** SCH_LINE's bounding box (Overlapping): the segment's box grown by half its width. */
function overlapsLine(a: Pt, b: Pt, w: number, p: Pt): boolean {
  const m = w / 2 + 1e-6;
  return p[0] >= Math.min(a[0], b[0]) - m && p[0] <= Math.max(a[0], b[0]) + m && p[1] >= Math.min(a[1], b[1]) - m && p[1] <= Math.max(a[1], b[1]) + m;
}
const lineW = (n: SNode, kind: string): number => { const s = kid(n, "stroke"), w = s && kid(s, "width"); const v = w ? num(w[1]) : 0; return v > 0 ? v : kind === "bus" ? 0.3048 : 0.1524; };
/** SCH_LINE::Angle(): EDA_ANGLE( m_end - m_start ) on the internal-unit vector (100 nm schematic units). */
const lineAngle = (a: Pt, b: Pt): number => degOf([Math.round((b[0] - a[0]) * 1e4), Math.round((b[1] - a[1]) * 1e4)]);
/** EDA_ANGLE::Normalize90: into [-90, 90]. */
const normalize90 = (a: number): number => { while (a < -90) a += 180; while (a > 90) a -= 180; return a; };
function onSegment(p: Pt, a: Pt, b: Pt): boolean {
  const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]); if (Math.abs(cross) > 1e-6) return false;
  return p[0] >= Math.min(a[0], b[0]) - 1e-6 && p[0] <= Math.max(a[0], b[0]) + 1e-6 && p[1] >= Math.min(a[1], b[1]) - 1e-6 && p[1] <= Math.max(a[1], b[1]) + 1e-6;
}

/**
 * The items GetLabelOrientationForPoint visits, in the order it visits them: SCH_SCREEN::Items().Overlapping( aPosition ),
 * the screen R-tree's order.  The order decides the result (every applicable item overwrites `ret`, so at a corner where
 * one wire ends and another starts the later one wins), so the R-tree's walk is to be plugged in here
 * (setOverlappingItems, fed from editor/sch-rtree.ts); until then the document's order.
 *
 * WIRING POINT (the only one): when editor/sch-rtree.ts is merged, the editor registers the R-tree walk once at start-up,
 *   CollabTools.sch._.setOverlappingItems((doc, p) => <sch-rtree's Overlapping( p ) over doc, in its visit order>)
 * and every caller (placement, move, the label dialog, AutoRotateItem) then visits items in KiCad's order.
 */
type OverlapFn = (doc: KDoc, p: Pt) => Iterable<KItem>;
let overlapping: OverlapFn | null = null;
export function setOverlappingItems(fn: OverlapFn | null): void { overlapping = fn; }

/**
 * GetLabelOrientationForPoint: the spin a label at `p` takes from what it sits on — a bus entry's bus side, the
 * direction of a wire / bus / line end (its end point faces RIGHT or BOTTOM, its start LEFT or UP), or the pin's
 * spin style.  The items are visited in `visit`'s order (Items().Overlapping; see setOverlappingItems) and the last
 * one that applies wins.
 */
export function labelOrientationForPoint(doc: KDoc, p: Pt, dflt: Spin, skipId?: string, visit?: Iterable<KItem>): Spin {
  let ret = dflt;
  for (const it of visit || (overlapping ? overlapping(doc, p) : doc.items.values())) {
    if (it.id === skipId) continue;
    const n = it.node;
    if (it.kind === "bus_entry") {
      const [x, y] = atOf(n); const sz = kid(n, "size"); const dx = sz ? num(sz[1]) : 2.54, dy = sz ? num(sz[2]) : 2.54;
      const e0: Pt = [x, y], e1: Pt = [x + dx, y + dy];
      // SCH_BUS_ENTRY_BASE::GetBoundingBox: inflated by half the pen width and one unit
      if (!overlapsLine(e0, e1, lineW(n, "wire") + 2e-4, p)) continue;
      // m_connected_bus_item: the bus one of the entry's ends lies on
      let bus: Pt[] | null = null;
      for (const o of doc.items.values()) { if (o.kind !== "bus") continue; const q = ptsOf(o.node); if (q.length >= 2 && (onSegment(e0, q[0], q[1]) || onSegment(e1, q[0], q[1]))) { bus = q; break; } }
      if (!bus) continue;
      const ba = lineAngle(bus[0], bus[1]);
      if (ba === 90) { if (p[0] < bus[0][0]) ret = SPIN_LEFT; else if (p[0] > bus[0][0]) ret = SPIN_RIGHT; }
      else if (ba === 0) { if (p[1] < bus[0][1]) ret = SPIN_UP; else if (p[1] > bus[0][1]) ret = SPIN_BOTTOM; }
    } else if (it.kind === "wire" || it.kind === "bus" || it.kind === "polyline") {
      const q = ptsOf(n); if (q.length !== 2) continue;                       // SCH_LINE (a multi-point polyline is a shape)
      const [s, e] = q; if (!overlapsLine(s, e, lineW(n, it.kind), p)) continue;
      const ang = normalize90(lineAngle(s, e));   // Angle().Normalize90()
      if (-45 < ang && ang <= 45) ret = s[0] <= e[0] ? (eq(e, p) ? SPIN_RIGHT : SPIN_LEFT) : (eq(e, p) ? SPIN_LEFT : SPIN_RIGHT);
      else ret = s[1] <= e[1] ? (eq(e, p) ? SPIN_BOTTOM : SPIN_UP) : (eq(e, p) ? SPIN_UP : SPIN_BOTTOM);
    } else if (it.kind === "symbol") {
      for (const pin of symbolPins(doc, it)) if (eq([pin.x, pin.y], p)) {
        // GetPinSpinStyle: away from the body, in the symbol's own transform
        ret = pin.side === "right" ? SPIN_RIGHT : pin.side === "left" ? SPIN_LEFT : pin.side === "top" ? SPIN_UP : SPIN_BOTTOM;
        break;
      }
    }
  }
  return ret;
}
export const spinOfNode = (n: SNode): Spin => { const r = ((Math.round(atOf(n)[2]) % 360) + 360) % 360; return (Math.round(r / 90) % 4) as Spin; };
/** SCH_LABEL_BASE::SetSpinStyle on a node: the angle and the justification it implies. */
export function setSpinOfNode(kind: string, n: SNode, spin: Spin): void {
  const a = kid(n, "at"); if (a) a[3] = spin * 90;
  const e = kid(n, "effects"); if (!e) return;
  const right = spin === SPIN_LEFT || spin === SPIN_BOTTOM;
  const j = kid(e, "justify"); const mirror = !!j && j.includes("mirror");
  const jv: SNode = ["justify", right ? "right" : "left"]; if (kind === "label") jv.push("bottom"); if (mirror) jv.push("mirror");
  if (j) e[e.indexOf(j)] = jv; else e.push(jv);
}
/**
 * AutoRotateItem's follow-up when the spin changed: every other global label of the same text gets
 * AutoplaceFields( AUTOPLACE_AUTO ), its body's longer side as labelLen.
 */
export function sameTextAutoplaceChanges(doc: KDoc, text: string, exceptId: string | null): KChange[] {
  const out: KChange[] = [];
  for (const it of doc.items.values()) {
    if (it.kind !== "global_label" || it.id === exceptId || String(it.node[1]) !== text) continue;
    const body = (it.geom as unknown as { t: string; close?: boolean; pts?: Pt[] }[] || []).find((q) => q.t === "poly" && q.close && q.pts);
    const xs = body ? body.pts!.map((q) => q[0]) : [0], ys = body ? body.pts!.map((q) => q[1]) : [0];
    const n = autoplaceLabelNode(it.kind, it.node, Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)));
    if (n && JSON.stringify(n) !== JSON.stringify(it.node)) out.push(modChange(doc, it, n));
  }
  return out;
}
/** AutoRotateItem on a node about to be committed: the new spin when the label wants it and it changes, else null. */
export function autoRotateNode(doc: KDoc, kind: string, n: SNode, id: string | null, force?: boolean): SNode | null {
  if (!supportsAutoRotate(kind) || !(force || (id && autoRotateOf(id)))) return null;
  const cur = spinOfNode(n), [x, y] = atOf(n);
  const spin = labelOrientationForPoint(doc, [x, y], cur, id || undefined);
  if (spin === cur) return null;
  const out = K.cloneNode(n); setSpinOfNode(kind, out, spin); return out;
}
/**
 * SCH_MOVE_TOOL's AutoRotateItem for every moved label that wants it, evaluated on a dry run of the move's changes
 * (so the wires that moved with the label count where they land): the changes with those labels' spins set.
 */
export function autoRotateChanges(doc: KDoc, changes: KChange[], IU: number): KChange[] {
  const want = changes.filter((c) => c.kind === "MODIFIED" && autoRotateOf(c.id) && supportsAutoRotate((doc.items.get(c.id) || { kind: "" }).kind));
  if (!want.length) return changes;
  const saved = new Map<string, KItem | null>(); for (const c of changes) if (!saved.has(c.id)) saved.set(c.id, doc.items.get(c.id) || null);
  const swap = new Map<string, KChange>(), extra: KChange[] = [];
  try {
    for (const c of changes) K.applyChange(doc, c, IU);
    for (const c of want) {
      const it = doc.items.get(c.id); if (!it) continue;
      const n = autoRotateNode(doc, it.kind, it.node, it.id);
      if (n) { swap.set(c.id, modChange(doc, it, n)); extra.push(...sameTextAutoplaceChanges(doc, String(it.node[1]), it.id).filter((x) => !swap.has(x.id) && !changes.some((y) => y.id === x.id))); }
    }
  } finally {
    for (const [id, obj] of saved) { if (obj) doc.items.set(id, obj); else doc.items.delete(id); }
  }
  return swap.size ? changes.map((c) => swap.get(c.id) || c).concat(extra) : changes;
}
