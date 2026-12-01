// tools/smart-guides.ts — Figma-style smart guides for moves in the schematic and board editors.
//
// While a selection is dragged, its features (pins / pad centres, bounding edges, courtyard edges, centre) are
// matched on each axis against the same features of the items around it.  The nearest match within a few screen
// pixels pulls that axis onto it; every feature pair that then lines up draws a guide through both, with a cross
// on each point that lines up.  Along each axis the selection also snaps to equal spacing: centred between its two
// neighbours, or the gap to a neighbour made equal to a gap already in the row, with every equal gap measured.
// Aligned neighbours get a distance readout.  The caller decides which positions are allowed (the schematic keeps
// connection points on the grid) and falls back to its own grid / anchor snap on an axis no guide holds.
// Pure geometry in millimetres, no editor state: unit-tested in static/tests/smart-guides.test.js.

export type Pt = [number, number] | number[];
/** [left, top, right, bottom] in mm, Y down */
export type Box = [number, number, number, number] | number[];

export interface SmartGuideSettings {
  /** smart guides on (the editor's Snapping page) */
  enabled: boolean;
  /** pins (schematic) and pad centres (board) line up with other parts' pins / pads */
  points: boolean;
  /** bounding box edges (symbol body, footprint without its texts, any item's box) */
  edges: boolean;
  /** box centres */
  centers: boolean;
  /** footprint courtyard edges (board only) */
  courtyard: boolean;
  /** equal spacing between neighbours */
  spacing: boolean;
  /** distance readouts to aligned neighbours and of equal gaps */
  distances: boolean;
  /** geometry: the corners and ends of lines, rectangles, polygons and arcs line up with each other */
  geometry: boolean;
  /** midpoints: centre the selection between two pins, pads, vias or parts in a row (Figma's centred-between) */
  midpoints: boolean;
  /** debug: mark every snap candidate in view while moving */
  showCandidates: boolean;
  /** snap distance in screen pixels (Figma: 8 at any zoom) */
  thresholdPx: number;
}
export const SMART_GUIDE_DEFAULTS: SmartGuideSettings = { enabled: true, points: true, edges: true, centers: true, courtyard: true, spacing: true, distances: true, geometry: true, midpoints: true, showCandidates: false, thresholdPx: 8 };
export function smartGuideSettings(v?: Partial<SmartGuideSettings> | null): SmartGuideSettings {
  const s = Object.assign({}, SMART_GUIDE_DEFAULTS, v || {});
  s.thresholdPx = Math.max(1, Math.min(30, +s.thresholdPx || SMART_GUIDE_DEFAULTS.thresholdPx));
  return s;
}

/** What is moving, at its position before the drag's offset (offset zero). */
export interface GuideMoving { box: Box; courtyard?: Box | null; points?: Pt[]; vertices?: Pt[]; /** one dragged handle (an edit point): it lines up with every kind of feature */ handle?: Pt | null }
/** One item that stays put. */
export interface GuideTarget { id: string; box: Box; courtyard?: Box | null; points?: Pt[]; /** shape corners / ends (geometry) */ vertices?: Pt[]; /** a board outline: edges and centre only, never in a spacing row */ outline?: boolean }

export type GuideKind = "point" | "vertex" | "edge" | "center" | "courtyard" | "handle";
/** A guide line: along `axis` "x" a vertical line at x = at from y = from to y = to (and "y" the horizontal one). */
export interface GuideLine { axis: "x" | "y"; at: number; from: number; to: number; kind: GuideKind; /** the points that line up on it */ marks: Pt[] }
/** A measured gap from a to b (axis-parallel), with its length. */
export interface GuideGap { a: Pt; b: Pt; value: number; kind: "distance" | "spacing" }
export interface SmartGuideResult {
  /** the offset to apply */
  delta: [number, number];
  /** which axes a guide holds (the rest took the fallback) */
  snapped: [boolean, boolean];
  /** what held each snapped axis */
  how: [GuideKind | "spacing" | "midpoint" | null, GuideKind | "spacing" | "midpoint" | null];
  lines: GuideLine[];
  gaps: GuideGap[];
  /** debug (showCandidates): every snap candidate in view */
  candidates?: { points: Pt[]; boxes: Box[] };
}
export interface SolveOptions {
  /** the raw offset under the cursor */
  raw: Pt;
  /** the offset the editor's own snap gives (grid / anchors), used on an axis no guide holds */
  fallback: Pt;
  /** snap distance in mm (thresholdPx x mm per pixel) */
  threshold: number;
  settings?: Partial<SmartGuideSettings> | null;
  /** whether an offset on an axis is allowed (the schematic: the pins stay on the grid) */
  accept?: (axis: 0 | 1, offset: number) => boolean;
  /** an axis-locked move: guides only on this axis (the other keeps the fallback) */
  only?: 0 | 1 | null;
}

const EPS = 1e-6;
interface Feature { v: number; kind: GuideKind; /** perpendicular extent the guide must reach */ lo: number; hi: number; /** a point feature's point */ p?: Pt; target: number }
const rank: Record<GuideKind, number> = { point: 0, vertex: 0, handle: 1, edge: 1, courtyard: 1, center: 2 };
/** Which features line up with which: pins / pads with pins / pads, shape corners with shape corners, edges and centres with each other; a dragged handle with anything. */
const cls = (k: GuideKind) => (k === "point" ? "p" : k === "vertex" ? "v" : "b");
const matches = (m: GuideKind, t: GuideKind) => m === "handle" || cls(m) === cls(t);
/** A point-like match (pin, pad, corner) pulls twice as hard as an edge. */
const weight = (k: GuideKind) => (k === "point" || k === "vertex" ? 0.5 : 1);

function features(axis: 0 | 1, box: Box | null | undefined, courtyard: Box | null | undefined, points: Pt[] | undefined, s: SmartGuideSettings, target: number, outline?: boolean, vertices?: Pt[]): Feature[] {
  const out: Feature[] = [], o = axis === 0 ? 1 : 0;
  if (box) {
    const lo = box[o], hi = box[o + 2];
    if (s.edges) out.push({ v: box[axis], kind: "edge", lo, hi, target }, { v: box[axis + 2], kind: "edge", lo, hi, target });
    if (s.centers) out.push({ v: (box[axis] + box[axis + 2]) / 2, kind: "center", lo, hi, target });
  }
  if (!outline && courtyard && s.courtyard) {
    const lo = courtyard[o], hi = courtyard[o + 2];
    out.push({ v: courtyard[axis], kind: "courtyard", lo, hi, target }, { v: courtyard[axis + 2], kind: "courtyard", lo, hi, target });
  }
  if (!outline && points && s.points) for (const p of points) out.push({ v: p[axis], kind: "point", lo: p[o], hi: p[o], p, target });
  if (!outline && vertices && s.geometry) for (const p of vertices) out.push({ v: p[axis], kind: "vertex", lo: p[o], hi: p[o], p, target });
  return out;
}
/** The first index whose value is >= v. */
function lowerBound(a: Feature[], v: number): number { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m].v < v) lo = m + 1; else hi = m; } return lo; }
const shift = (b: Box, d: Pt): Box => [b[0] + d[0], b[1] + d[1], b[2] + d[0], b[3] + d[1]];
const overlap = (a0: number, a1: number, b0: number, b1: number) => a0 < b1 - EPS && b0 < a1 - EPS;

/** Indexes the targets' features once per move; `solve` then runs each frame. */
export class SmartGuides {
  readonly targets: GuideTarget[];
  private s: SmartGuideSettings;
  private idx: [Feature[], Feature[]];
  /** the points a selection can be centred between: pins / pads / vias and the centres of the parts */
  private anchors: Pt[];
  /** the pair each axis was centred between in the last solve */
  private mids: [[Pt, Pt] | null, [Pt, Pt] | null] = [null, null];
  constructor(targets: GuideTarget[], settings?: Partial<SmartGuideSettings> | null) {
    this.targets = targets; this.s = smartGuideSettings(settings);
    const ax = (axis: 0 | 1) => { const f: Feature[] = []; targets.forEach((t, i) => f.push(...features(axis, t.box, t.courtyard, t.points, this.s, i, t.outline, t.vertices))); return f.sort((a, b) => a.v - b.v); };
    this.idx = [ax(0), ax(1)];
    this.anchors = [];
    for (const t of targets) { if (t.outline) continue; if (this.s.points) this.anchors.push(...(t.points || [])); if (this.s.centers || !(t.points && t.points.length)) this.anchors.push([(t.box[0] + t.box[2]) / 2, (t.box[1] + t.box[3]) / 2]); }
  }

  /** The nearest feature match on one axis (a pin / pad match counts half its distance): the offset to add to `base`, best rank on a tie. */
  private bestAlign(axis: 0 | 1, mov: Feature[], base: number, threshold: number, accept?: SolveOptions["accept"]): { off: number; kind: GuideKind } | null {
    const idx = this.idx[axis]; let best: { off: number; kind: GuideKind; d: number } | null = null;
    for (const m of mov) {
      for (let i = lowerBound(idx, m.v - threshold); i < idx.length && idx[i].v <= m.v + threshold; i++) {
        const t = idx[i];
        if (!matches(m.kind, t.kind)) continue;   // pins line up with pins, corners with corners, edges and centres with each other
        const off = t.v - m.v, d = Math.abs(off) * weight(t.kind);   // pins / pads / corners pull twice as hard as edges
        if (best && (d > best.d + EPS || (Math.abs(d - best.d) <= EPS && rank[t.kind] >= rank[best.kind]))) continue;
        if (accept && !accept(axis, base + off)) continue;
        best = { off, kind: t.kind, d };
      }
    }
    return best ? { off: best.off, kind: best.kind } : null;
  }

  /** The row of non-overlapping neighbours across `axis` (their perpendicular extent overlaps the moving box's). */
  private row(axis: 0 | 1, mb: Box): GuideTarget[] {
    const o = axis === 0 ? 1 : 0;
    return this.targets.filter((t) => !t.outline && overlap(t.box[o], t.box[o + 2], mb[o], mb[o + 2]) && !overlap(t.box[axis], t.box[axis + 2], mb[axis], mb[axis + 2]))
      .sort((a, b) => a.box[axis] - b.box[axis]);
  }
  /** The gaps of a row, between neighbours that do not overlap along the axis. */
  private rowGaps(axis: 0 | 1, row: GuideTarget[]): { a: GuideTarget; b: GuideTarget; g: number }[] {
    const out: { a: GuideTarget; b: GuideTarget; g: number }[] = [];
    for (let i = 1; i < row.length; i++) { const g = row[i].box[axis] - row[i - 1].box[axis + 2]; if (g > EPS) out.push({ a: row[i - 1], b: row[i], g }); }
    return out;
  }
  /** Equal spacing on one axis: the offset to add to `base` and the gaps it makes equal. */
  private bestSpacing(axis: 0 | 1, mb: Box, base: number, threshold: number, accept?: SolveOptions["accept"]): { off: number } | null {
    const row = this.row(axis, mb); if (!row.length) return null;
    const lo = mb[axis], hi = mb[axis + 2], before = row.filter((t) => t.box[axis + 2] <= lo + threshold), after = row.filter((t) => t.box[axis] >= hi - threshold);
    const L = before.length ? before.reduce((a, b) => (b.box[axis + 2] > a.box[axis + 2] ? b : a)) : null;
    const R = after.length ? after.reduce((a, b) => (b.box[axis] < a.box[axis] ? b : a)) : null;
    const cands: number[] = [];
    if (L && R) cands.push((L.box[axis + 2] + R.box[axis] - lo - hi) / 2);   // centred between the two neighbours
    for (const { g } of this.rowGaps(axis, row)) {
      if (L) cands.push(L.box[axis + 2] + g - lo);   // the gap after the left neighbour copies a gap of the row
      if (R) cands.push(R.box[axis] - g - hi);
    }
    let best: number | null = null;
    for (const off of cands) {
      if (Math.abs(off) > threshold || (best !== null && Math.abs(off) >= Math.abs(best) - EPS)) continue;
      if (L && lo + off < L.box[axis + 2] - EPS) continue; if (R && hi + off > R.box[axis] + EPS) continue;
      if (accept && !accept(axis, base + off)) continue;
      best = off;
    }
    return best === null ? null : { off: best };
  }

  /**
   * Centred between two: the moving centre (or handle) half way between two anchors that stand in a row across the
   * axis (the same coordinate on the other axis, as two vias side by side), on either side of it.  Only anchors within
   * 60 snap distances (about 480 px on screen) take part, the nearest 40.
   */
  private bestMidpoint(axis: 0 | 1, c: Pt, base: number, threshold: number, accept?: SolveOptions["accept"]): { off: number; pair: [Pt, Pt] } | null {
    if (!this.anchors.length || threshold <= 0) return null;
    const o = axis === 0 ? 1 : 0, R = 60 * threshold, near = this.anchors.map((p) => ({ p, d: Math.hypot(p[0] - c[0], p[1] - c[1]) })).filter((x) => x.d <= R).sort((a, b) => a.d - b.d).slice(0, 40).map((x) => x.p);
    const rowTol = Math.max(threshold * 0.5, 1e-3);
    let best: { off: number; pair: [Pt, Pt] } | null = null;
    for (let i = 0; i < near.length; i++) for (let j = 0; j < near.length; j++) {
      const p = near[i], q = near[j]; if (p[axis] >= q[axis] - 2 * threshold || Math.abs(p[o] - q[o]) > rowTol) continue;
      const mid = (p[axis] + q[axis]) / 2, off = mid - c[axis];
      if (Math.abs(off) > threshold || (best && Math.abs(off) >= Math.abs(best.off) - EPS)) continue;
      if (accept && !accept(axis, base + off)) continue;
      best = { off, pair: [p, q] };
    }
    return best;
  }
  solve(m: GuideMoving, o: SolveOptions): SmartGuideResult {
    const s = this.s, raw: [number, number] = [+o.raw[0], +o.raw[1]];
    const res: SmartGuideResult = { delta: [+o.fallback[0], +o.fallback[1]], snapped: [false, false], how: [null, null], lines: [], gaps: [] };
    if (!s.enabled) return res;
    const th = Math.max(0, o.threshold), mbRaw = shift(m.box, raw), cyRaw = m.courtyard ? shift(m.courtyard, raw) : null;
    const ptsRaw = (m.points || []).map((p) => [p[0] + raw[0], p[1] + raw[1]]), vxRaw = (m.vertices || []).map((p) => [p[0] + raw[0], p[1] + raw[1]]);
    for (const axis of [0, 1] as const) {
      if (o.only != null && axis !== o.only) continue;   // an axis-locked move snaps along its free axis only
      const mov = this.movingFeatures(axis, m, mbRaw, cyRaw, ptsRaw, vxRaw, raw);
      const al = this.bestAlign(axis, mov, raw[axis], th, o.accept);
      const sp = s.spacing && !m.handle ? this.bestSpacing(axis, mbRaw, raw[axis], th, o.accept) : null;
      const cen: Pt = m.handle ? [m.handle[0] + raw[0], m.handle[1] + raw[1]] : [(mbRaw[0] + mbRaw[2]) / 2, (mbRaw[1] + mbRaw[3]) / 2];
      const md = s.midpoints ? this.bestMidpoint(axis, cen, raw[axis], th, o.accept) : null; this.mids[axis] = null;
      // alignment wins a tie, then equal spacing (between neighbours in the part's own row), then the midpoint of two
      const dA = al ? Math.abs(al.off) * weight(al.kind) : Infinity, dM = md ? Math.abs(md.off) : Infinity, dS = sp ? Math.abs(sp.off) : Infinity;
      if (al && dA <= dM + EPS && dA <= dS + EPS) { res.delta[axis] = raw[axis] + al.off; res.snapped[axis] = true; res.how[axis] = al.kind; }
      else if (sp && dS <= dM + EPS) { res.delta[axis] = raw[axis] + sp.off; res.snapped[axis] = true; res.how[axis] = "spacing"; }
      else if (md) { res.delta[axis] = raw[axis] + md.off; res.snapped[axis] = true; res.how[axis] = "midpoint"; this.mids[axis] = md.pair; }
    }
    this.describe(m, res);
    if (s.showCandidates) res.candidates = this.candidates();
    return res;
  }
  /** The moving selection's features at an offset: a handle is one point that lines up with anything. */
  private movingFeatures(axis: 0 | 1, m: GuideMoving, mb: Box, cy: Box | null, pts: Pt[], vx: Pt[], d: Pt): Feature[] {
    if (m.handle) { const p = [m.handle[0] + d[0], m.handle[1] + d[1]], o = axis === 0 ? 1 : 0; return [{ v: p[axis], kind: "handle", lo: p[o], hi: p[o], p, target: -1 }]; }
    return features(axis, mb, cy, pts, this.s, -1, false, vx);
  }
  /** Every snap candidate (debug): the point features and the boxes. */
  candidates(): { points: Pt[]; boxes: Box[] } {
    const points: Pt[] = [], boxes: Box[] = [], s = this.s;
    for (const t of this.targets) {
      if (s.edges || s.centers) boxes.push(t.box); if (t.courtyard && s.courtyard && !t.outline) boxes.push(t.courtyard);
      if (s.points) points.push(...(t.points || [])); if (s.geometry) points.push(...(t.vertices || []));
    }
    return { points, boxes };
  }

  /** The guides and gaps at the result's offset, for the axes a guide holds. */
  private describe(m: GuideMoving, res: SmartGuideResult): void {
    const s = this.s, d = res.delta, mb = shift(m.box, d), cy = m.courtyard ? shift(m.courtyard, d) : null, pts = (m.points || []).map((p) => [p[0] + d[0], p[1] + d[1]]), vx = (m.vertices || []).map((p) => [p[0] + d[0], p[1] + d[1]]);
    for (const axis of [0, 1] as const) {
      if (!res.snapped[axis]) continue;
      if (res.how[axis] === "spacing") { this.spacingGaps(axis, mb, res.gaps); continue; }
      if (res.how[axis] === "midpoint") {   // a guide from the pair's middle to the selection, the two equal halves measured along the pair
        const pr = this.mids[axis]; if (!pr) continue; const [p, q] = pr, o = axis === 0 ? 1 : 0, mid = (p[axis] + q[axis]) / 2, row = (p[o] + q[o]) / 2;
        const cy = m.handle ? m.handle[o] + d[o] : (mb[o] + mb[o + 2]) / 2, pt = (along: number, across: number): Pt => (axis === 0 ? [along, across] : [across, along]);
        res.lines.push({ axis: axis === 0 ? "x" : "y", at: mid, from: Math.min(row, cy), to: Math.max(row, cy), kind: "center", marks: [pt(mid, row), p, q] });
        if (s.distances) res.gaps.push({ a: pt(p[axis], row), b: pt(mid, row), value: mid - p[axis], kind: "spacing" }, { a: pt(mid, row), b: pt(q[axis], row), value: q[axis] - mid, kind: "spacing" });
        continue;
      }
      const mov = this.movingFeatures(axis, m, mb, cy, pts, vx, d), idx = this.idx[axis], byAt = new Map<string, GuideLine>(), aligned = new Set<number>();
      for (const f of mov) {
        for (let i = lowerBound(idx, f.v - 1e-4); i < idx.length && idx[i].v <= f.v + 1e-4; i++) {
          const t = idx[i]; if (!matches(f.kind, t.kind)) continue;
          const key = `${cls(t.kind)}${t.v.toFixed(4)}`, ex = byAt.get(key);
          const lo = Math.min(f.lo, t.lo), hi = Math.max(f.hi, t.hi);
          const kind: GuideKind = f.kind === "handle" || rank[t.kind] < rank[f.kind] ? t.kind : f.kind;
          const line = ex || { axis: axis === 0 ? "x" as const : "y" as const, at: t.v, from: lo, to: hi, kind, marks: [] };
          line.from = Math.min(line.from, lo); line.to = Math.max(line.to, hi); if (rank[kind] < rank[line.kind]) line.kind = kind;
          for (const p of [f.p, t.p]) if (p && !line.marks.some((q) => Math.abs(q[0] - p[0]) < EPS && Math.abs(q[1] - p[1]) < EPS)) line.marks.push([p[0], p[1]]);
          byAt.set(key, line); aligned.add(t.target);
        }
      }
      res.lines.push(...byAt.values());
      // the distance to the nearest aligned neighbour on each side, measured across the guide
      if (s.distances && !m.handle) {
        const o = axis === 0 ? 1 : 0; let up: { t: GuideTarget; g: number } | null = null, dn: { t: GuideTarget; g: number } | null = null;
        for (const i of aligned) {
          const t = this.targets[i]; if (t.outline) continue;
          const gUp = mb[o] - t.box[o + 2], gDn = t.box[o] - mb[o + 2];
          if (gUp > EPS && (!up || gUp < up.g)) up = { t, g: gUp };
          if (gDn > EPS && (!dn || gDn < dn.g)) dn = { t, g: gDn };
        }
        const c = (mb[axis] + mb[axis + 2]) / 2;
        const pt = (along: number, across: number): Pt => (axis === 0 ? [along, across] : [across, along]);
        if (up) res.gaps.push({ a: pt(c, up.t.box[o + 2]), b: pt(c, mb[o]), value: up.g, kind: "distance" });
        if (dn) res.gaps.push({ a: pt(c, mb[o + 2]), b: pt(c, dn.t.box[o]), value: dn.g, kind: "distance" });
      }
    }
  }
  /** The gaps of the moving box to its neighbours and every gap of the row equal to them. */
  private spacingGaps(axis: 0 | 1, mb: Box, out: GuideGap[]): void {
    const row = this.row(axis, mb), o = axis === 0 ? 1 : 0;
    const L = row.filter((t) => t.box[axis + 2] <= mb[axis] + 1e-4).reduce<GuideTarget | null>((a, b) => (!a || b.box[axis + 2] > a.box[axis + 2] ? b : a), null);
    const R = row.filter((t) => t.box[axis] >= mb[axis + 2] - 1e-4).reduce<GuideTarget | null>((a, b) => (!a || b.box[axis] < a.box[axis] ? b : a), null);
    const mine: { lo: number; hi: number; acrossLo: number; acrossHi: number }[] = [];
    if (L) mine.push({ lo: L.box[axis + 2], hi: mb[axis], acrossLo: Math.max(L.box[o], mb[o]), acrossHi: Math.min(L.box[o + 2], mb[o + 2]) });
    if (R) mine.push({ lo: mb[axis + 2], hi: R.box[axis], acrossLo: Math.max(R.box[o], mb[o]), acrossHi: Math.min(R.box[o + 2], mb[o + 2]) });
    const gaps = mine.map((g) => g.hi - g.lo).filter((g) => g > EPS); if (!gaps.length) return;
    const pt = (along: number, across: number): Pt => (axis === 0 ? [along, across] : [across, along]);
    const want = (g: number) => gaps.some((x) => Math.abs(x - g) < 1e-3);
    for (const g of mine) if (want(g.hi - g.lo)) { const y = (g.acrossLo + g.acrossHi) / 2; out.push({ a: pt(g.lo, y), b: pt(g.hi, y), value: g.hi - g.lo, kind: "spacing" }); }
    for (const { a, b, g } of this.rowGaps(axis, row)) if (want(g)) {
      const y = (Math.max(a.box[o], b.box[o]) + Math.min(a.box[o + 2], b.box[o + 2])) / 2;
      out.push({ a: pt(a.box[axis + 2], y), b: pt(b.box[axis], y), value: g, kind: "spacing" });
    }
  }
}

/** A box that grows to hold another. */
export function mergeBox(a: Box | null | undefined, b: Box | null | undefined): Box | null {
  if (!a) return b ? [b[0], b[1], b[2], b[3]] : null; if (!b) return [a[0], a[1], a[2], a[3]];
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}
export const boxesTouch = (a: Box, b: Box, grow = 0) => !(a[2] + grow < b[0] || b[2] + grow < a[0] || a[3] + grow < b[1] || b[3] + grow < a[1]);

// ---------------------------------------------------------------- drawing
/** Figma's guide red. */
export const SMART_GUIDE_COLOR = "#F2384A";
function fmtGap(mm: number, units: string): string {
  const v = units === "mil" ? mm / 0.0254 : units === "in" ? mm / 25.4 : mm, d = units === "mil" ? 1 : units === "in" ? 4 : 3;
  return v.toFixed(d).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "") + (units === "mil" ? " mil" : units === "in" ? " in" : "");
}
/**
 * Draw a result on a canvas in world (mm) coordinates; `px` is mm per screen pixel.  Guides are 1 px, points get a
 * 4 px cross, gaps a line with end ticks and a pill label.
 */
export function drawSmartGuides(c: CanvasRenderingContext2D, r: SmartGuideResult | null | undefined, px: number, units = "mm", color = SMART_GUIDE_COLOR): void {
  if (r && r.candidates) drawCandidates(c, r.candidates, px, color);
  if (!r || (!r.lines.length && !r.gaps.length)) return;
  c.save(); c.globalAlpha = 1; c.setLineDash([]); c.strokeStyle = color; c.fillStyle = color; c.lineWidth = px; c.lineCap = "butt";
  c.beginPath();
  for (const l of r.lines) {
    if (l.axis === "x") { c.moveTo(l.at, l.from); c.lineTo(l.at, l.to); } else { c.moveTo(l.from, l.at); c.lineTo(l.to, l.at); }
    const h = 3 * px; for (const p of l.marks) { c.moveTo(p[0] - h, p[1] - h); c.lineTo(p[0] + h, p[1] + h); c.moveTo(p[0] - h, p[1] + h); c.lineTo(p[0] + h, p[1] - h); }
  }
  for (const g of r.gaps) {
    c.moveTo(g.a[0], g.a[1]); c.lineTo(g.b[0], g.b[1]);
    const vert = Math.abs(g.a[0] - g.b[0]) < 1e-9, t = 4 * px;
    for (const p of [g.a, g.b]) if (vert) { c.moveTo(p[0] - t, p[1]); c.lineTo(p[0] + t, p[1]); } else { c.moveTo(p[0], p[1] - t); c.lineTo(p[0], p[1] + t); }
  }
  c.stroke();
  const fs = 11 * px; c.font = `600 ${fs}px "IBM Plex Sans", "Helvetica Neue", Arial, sans-serif`; c.textAlign = "center"; c.textBaseline = "middle";
  const seen = new Set<string>();
  for (const g of r.gaps) {
    const mx = (g.a[0] + g.b[0]) / 2, my = (g.a[1] + g.b[1]) / 2, key = `${mx.toFixed(3)},${my.toFixed(3)}`; if (seen.has(key)) continue; seen.add(key);
    const text = fmtGap(g.value, units), w = c.measureText ? c.measureText(text).width + 8 * px : text.length * fs * 0.6, hgt = fs + 4 * px;
    c.fillStyle = color; roundRect(c, mx - w / 2, my - hgt / 2, w, hgt, 3 * px); c.fill();
    c.fillStyle = "#fff"; c.fillText(text, mx, my + 0.5 * px);
  }
  c.restore();
}
/** The debug view of every snap candidate: faint dashed boxes with their centres, a small dot on each point. */
function drawCandidates(c: CanvasRenderingContext2D, k: { points: Pt[]; boxes: Box[] }, px: number, color: string) {
  c.save(); c.globalAlpha = 0.35; c.strokeStyle = color; c.fillStyle = color; c.lineWidth = px; c.setLineDash([3 * px, 3 * px]);
  c.beginPath(); for (const b of k.boxes) { c.rect(b[0], b[1], b[2] - b[0], b[3] - b[1]); } c.stroke(); c.setLineDash([]);
  c.beginPath(); const h = 2 * px;
  for (const b of k.boxes) { const x = (b[0] + b[2]) / 2, y = (b[1] + b[3]) / 2; c.moveTo(x - h, y); c.lineTo(x + h, y); c.moveTo(x, y - h); c.lineTo(x, y + h); }
  c.stroke();
  for (const p of k.points) { c.beginPath(); c.arc(p[0], p[1], 1.5 * px, 0, Math.PI * 2); c.fill(); }
  c.restore();
}
function roundRect(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  c.beginPath(); c.moveTo(x + r, y); c.lineTo(x + w - r, y); c.arcTo(x + w, y, x + w, y + r, r); c.lineTo(x + w, y + h - r); c.arcTo(x + w, y + h, x + w - r, y + h, r);
  c.lineTo(x + r, y + h); c.arcTo(x, y + h, x, y + h - r, r); c.lineTo(x, y + r); c.arcTo(x, y, x + r, y, r); c.closePath();
}

// ---------------------------------------------------------------- one-shot alignment (Align / Distribute, MCP)
export type AlignMode = "left" | "right" | "top" | "bottom" | "center_x" | "center_y" | "pins_x" | "pins_y" | "distribute_x" | "distribute_y"
  | "distribute_left" | "distribute_right" | "distribute_top" | "distribute_bottom" | "distribute_center_x" | "distribute_center_y"
  | "group_left" | "group_right" | "group_top" | "group_bottom" | "group_center_x" | "group_center_y";
export const ALIGN_MODES: AlignMode[] = ["left", "right", "top", "bottom", "center_x", "center_y", "pins_x", "pins_y", "distribute_x", "distribute_y",
  "distribute_left", "distribute_right", "distribute_top", "distribute_bottom", "distribute_center_x", "distribute_center_y",
  "group_left", "group_right", "group_top", "group_bottom", "group_center_x", "group_center_y"];
/** The coordinate of a box an edge / centre mode reads: [axis, which] with which 0 = low edge, 1 = high edge, 0.5 = centre. */
function edgeOf(mode: string): [0 | 1, number] {
  const m = mode.replace(/^(distribute|group)_/, "");
  if (m === "left") return [0, 0]; if (m === "right") return [0, 1]; if (m === "center_x") return [0, 0.5];
  if (m === "top") return [1, 0]; if (m === "bottom") return [1, 1]; return [1, 0.5];
}
const at = (b: Box, axis: 0 | 1, w: number) => b[axis] + (b[axis + 2] - b[axis]) * w;
export interface AlignItem { id: string; box: Box; points?: Pt[] }
/**
 * The offsets that align items to a reference (the first item, or `to` when given): edges, centres, the nearest
 * pin / pad coordinate (pins_x lines up the pins in a column), or equal gaps between them in order along the axis.
 */
export function alignOffsets(items: AlignItem[], mode: AlignMode, to?: AlignItem | null, frame?: Box | null): Map<string, [number, number]> {
  const out = new Map<string, [number, number]>(); if (!items.length) return out;
  if (mode.startsWith("group_")) {   // the selection as one block, to its frame (the board outline / the page): Figma's align of a lone selection to its parent
    const [ax, w] = edgeOf(mode), f = to ? to.box : frame; if (!f) return out;
    let u: Box | null = null; for (const it of items) if (!to || it.id !== to.id) u = mergeBox(u, it.box); if (!u) return out;
    const d = at(f, ax, w) - at(u, ax, w); if (Math.abs(d) < 1e-9) return out;
    for (const it of items) if (!to || it.id !== to.id) out.set(it.id, ax === 0 ? [d, 0] : [0, d]);
    return out;
  }
  if (/^distribute_(left|right|top|bottom|center_[xy])$/.test(mode)) {   // the edges / centres evenly spaced between the outermost two
    const [ax, w] = edgeOf(mode), s = items.slice().sort((a, b) => at(a.box, ax, w) - at(b.box, ax, w)); if (s.length < 3) return out;
    const a0 = at(s[0].box, ax, w), step = (at(s[s.length - 1].box, ax, w) - a0) / (s.length - 1);
    for (let i = 1; i < s.length - 1; i++) { const d = a0 + step * i - at(s[i].box, ax, w); if (Math.abs(d) > 1e-9) out.set(s[i].id, ax === 0 ? [d, 0] : [0, d]); }
    return out;
  }
  const ref = to || items[0], rest = to ? items : items.slice(1);
  const ax = /(_x|left|right)$/.test(mode) ? 0 : 1;
  const off = (v: number): [number, number] => (ax === 0 ? [v, 0] : [0, v]);
  if (mode === "distribute_x" || mode === "distribute_y") {
    const s = items.slice().sort((a, b) => a.box[ax] - b.box[ax]); if (s.length < 3) return out;
    const total = s[s.length - 1].box[ax + 2] - s[0].box[ax], used = s.reduce((n, it) => n + it.box[ax + 2] - it.box[ax], 0), gap = (total - used) / (s.length - 1);
    let at = s[0].box[ax + 2] + gap;
    for (let i = 1; i < s.length - 1; i++) { out.set(s[i].id, off(at - s[i].box[ax])); at += s[i].box[ax + 2] - s[i].box[ax] + gap; }
    return out;
  }
  for (const it of rest) {
    let d = 0;
    if (mode === "left" || mode === "top") d = ref.box[ax] - it.box[ax];
    else if (mode === "right" || mode === "bottom") d = ref.box[ax + 2] - it.box[ax + 2];
    else if (mode === "center_x" || mode === "center_y") d = (ref.box[ax] + ref.box[ax + 2]) / 2 - (it.box[ax] + it.box[ax + 2]) / 2;
    else {   // pins: the smallest move that puts one of its pins on one of the reference's pin coordinates
      let best: number | null = null;
      for (const p of it.points || []) for (const q of ref.points || []) { const v = q[ax] - p[ax]; if (best === null || Math.abs(v) < Math.abs(best)) best = v; }
      d = best || 0;
    }
    if (Math.abs(d) > 1e-9) out.set(it.id, off(d));
  }
  return out;
}
