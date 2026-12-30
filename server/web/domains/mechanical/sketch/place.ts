// place.ts — where the texts of the dimensions a drawing tool makes go.  Left alone, a dimension puts its text a
// fixed way off what it measures (sketch/dims.ts `defaultLabel`).  For a slot that can be on its own outline, and
// for an angle under the signs of its constraints.  So the tool goes further out along the same way until the text
// is clear of both, and stores that place, as if the person had moved the text there.
import type { Vec2 } from "../core/geometry";
import { defaultLabel, dimensionText } from "./dims";
import { curvePoints, type SketchConstraint, type SketchData } from "./format";
import { glyphAnchor } from "./paint";
import { isDimension } from "./refs";

/** A box round a middle, in millimetres. */
interface Box { x: number; y: number; w: number; h: number }
/** What the painter leaves round a sign and a text (sketch/paint.ts), in pixels. */
const SIGN = 15, STEP_OFF = 14, NEXT = 17, TEXT_H = 16, CHAR = 7.5, CLEAR = 4;

/**
 * Give each dimension that is new since `before` a place for its text, where the usual one is taken.  `px`: millimetres
 * per pixel.  `way`: for a distance between two points, the side of them its text has to be on (a unit vector).
 */
export function placeTexts(data: SketchData, before: SketchData, px: number, way?: (c: SketchConstraint) => Vec2 | null): void {
  const mine = Object.keys(data.constraints).filter((id) => !(id in before.constraints) && isDimension(data.constraints[id]) && !data.constraints[id].label);
  if (!mine.length) return;
  const lines: Vec2[][] = [];
  for (const [id, e] of Object.entries(data.entities)) if (!(id in before.entities) && e.type !== "point" && !e.construction) lines.push(curvePoints(data, e, 48));
  const taken = signs(data, px);
  for (const id of mine) {
    const c = data.constraints[id], w = dimensionText(data, c).length * CHAR * px, side = way?.(c) || null, both = c.type === "distance" && !c.axis && !side, usual = defaultLabel(data, c, 28 * px);
    const place = (gap: number): Vec2 => { if (!side) return defaultLabel(data, c, gap * px); const o = defaultLabel(data, c, 0); return [o[0] + side[0] * gap * px, o[1] + side[1] * gap * px]; };
    const at = (gap: number): Box => { const [x, y] = place(gap); return { x, y, w: w + 2 * CLEAR * px, h: (TEXT_H + 2 * CLEAR) * px }; };
    const free = (b: Box) => !taken.some((t) => meet(b, t)) && !lines.some((l) => l.some((p, i) => i > 0 && crosses(b, l[i - 1], p)));
    let found = at(28);
    for (let gap = 28; gap < 1500; gap += 6) {
      const b = [at(gap), ...(both ? [at(-gap)] : [])].find(free);
      if (!b) continue;
      if (Math.hypot(b.x - usual[0], b.y - usual[1]) > px / 10) data.constraints[id] = { ...c, label: { x: r6(b.x), y: r6(b.y) } };
      found = b; break;
    }
    taken.push(found);
  }
}
const r6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/** The signs of the constraints, where the painter stacks them. */
function signs(data: SketchData, px: number): Box[] {
  const out: Box[] = [], stacks = new Map<string, number>();
  for (const k of Object.values(data.constraints)) {
    if (isDimension(k)) continue;
    const a = glyphAnchor(data, k); if (!a || a.room < 26 * px) continue;
    const key = `${Math.round(a.at[0] / (4 * px))},${Math.round(a.at[1] / (4 * px))}`, n = stacks.get(key) || 0; stacks.set(key, n + 1);
    out.push({ x: a.at[0] + (a.dx * STEP_OFF + n * NEXT) * px, y: a.at[1] - a.dy * STEP_OFF * px, w: SIGN * px, h: SIGN * px });
  }
  return out;
}
const meet = (a: Box, b: Box): boolean => Math.abs(a.x - b.x) < (a.w + b.w) / 2 && Math.abs(a.y - b.y) < (a.h + b.h) / 2;
/** Whether the stretch from p to q passes through a box. */
function crosses(b: Box, p: Vec2, q: Vec2): boolean {
  let lo = 0, hi = 1;
  for (const [from, by, at, size] of [[p[0], q[0] - p[0], b.x, b.w], [p[1], q[1] - p[1], b.y, b.h]]) {
    const s = at - size / 2 - from, e = at + size / 2 - from;
    if (Math.abs(by) < 1e-15) { if (s > 0 || e < 0) return false; continue; }
    lo = Math.max(lo, Math.min(s / by, e / by)); hi = Math.min(hi, Math.max(s / by, e / by));
  }
  return lo <= hi;
}
