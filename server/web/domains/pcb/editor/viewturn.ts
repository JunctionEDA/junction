// editor — the board view's flip and turn (ours: View > Rotate View) as one document <-> view map.  Kept apart from
// view.ts so the overlay painters can use it without importing the view.
import { E } from "./state";

const isSchDoc = (): boolean => E.DOC_TYPE === "kicad_sch";
/** Ours, View > Rotate View: the board view's turn in degrees counter-clockwise (0 for none and for the schematic). */
export function viewRotation(): number { return isSchDoc() || !E.kdoc || !E.renderOpts ? 0 : KiCadCanvas.viewRotDeg(E.renderOpts); }
/** The board view's flip and turn as the painter and setViewTransform take them, or null when the view has neither. */
export function viewTurn(): { flip: boolean; viewRot: number; viewRotAt: number[] | null; doc: unknown } | null {
  if (isSchDoc() || !E.kdoc || !E.renderOpts) return null;
  const o = E.renderOpts as { flip?: boolean; viewRot?: number; viewRotAt?: number[] | null }, rot = KiCadCanvas.viewRotDeg(o);
  return o.flip || rot ? { flip: !!o.flip, viewRot: rot, viewRotAt: o.viewRotAt || null, doc: E.kdoc } : null;
}
let turnCache: { key: string; m: number[]; inv: number[] } | null = null;
function turnMats(): { m: number[]; inv: number[] } | null {
  const t = viewTurn(); if (!t) return null;
  const b = (E.kdoc as { bbox?: number[] }).bbox || [0, 0, 0, 0];
  const key = [t.flip, t.viewRot, t.viewRotAt ? t.viewRotAt.join(",") : "", b.join(",")].join("|");
  if (!turnCache || turnCache.key !== key) { const m = KiCadCanvas.viewMatrix(E.kdoc, t); turnCache = { key, m, inv: KiCadCanvas.matInv(m) }; }
  return turnCache;
}
/** Document mm → view mm (where the flipped or turned view draws that place); the identity without either. */
export function docToView(x: number, y: number): [number, number] { const t = turnMats(); return t ? KiCadCanvas.matApply(t.m, x, y) : [x, y]; }
/** View mm → document mm (docToView undone). */
export function viewToDoc(x: number, y: number): [number, number] { const t = turnMats(); return t ? KiCadCanvas.matApply(t.inv, x, y) : [x, y]; }
/** A document displacement as drawn in the view (no translation): a peer's drag offset, a cursor-key step undone. */
export function docDeltaToView(dx: number, dy: number): [number, number] { const t = turnMats(); return t ? [t.m[0] * dx + t.m[2] * dy, t.m[1] * dx + t.m[3] * dy] : [dx, dy]; }
export function viewDeltaToDoc(dx: number, dy: number): [number, number] { const t = turnMats(); return t ? [t.inv[0] * dx + t.inv[2] * dy, t.inv[1] * dx + t.inv[3] * dy] : [dx, dy]; }
/**
 * A box dragged on screen from design point a to b, as design points: its two corners as given when the view is not
 * turned (then it is the design box itself), else the screen rectangle's four corners (a turned quad in the design).
 */
export function screenBoxQuad(a: readonly number[], b: readonly number[]): [number, number][] | null {
  if (!viewRotation()) return null;
  const p = docToView(a[0], a[1]), q = docToView(b[0], b[1]);
  return [viewToDoc(p[0], p[1]), viewToDoc(q[0], p[1]), viewToDoc(q[0], q[1]), viewToDoc(p[0], q[1])];
}
/** A box dragged from a to b runs left to right on screen (a window, not a crossing, selection): the flip and turn counted. */
export function screenLeftToRight(a: readonly number[], b: readonly number[]): boolean { return docToView(b[0], b[1])[0] >= docToView(a[0], a[1])[0]; }
