// drawing/mech/render.ts — the mechanical items of a drawing (format.ts) drawn on their sheet, from what
// generate.ts gathered of the model: views as thick visible lines, dashed hidden lines, thin tangent edges and
// hatched cuts; dimensions measured from the view's named geometry; centre marks, notes, GD&T frames, datums and
// hole callouts; tables (bill of materials with balloons, holes, revisions, cut list, bends).
//
// Everything is page millimetres, drawn with the page helpers of fab/drawing.ts (handed in, so this file draws
// with the same stroke font, tables and arrows as the board's items).  Pure.
import type { PlotItem } from "../../fab/plotter";
import type { Item, ItemDoc, Json } from "../../../../shared/itemdoc/itemdoc";
import { BOM_TITLES, isViewType, modelOf, projectionOf, type Attach, type Tolerance } from "./format";
import { lineFrame, type MechData } from "./generate";
import { along, clipPolyline, clipper, dashes, hatch, measure, resolveAttach, type P2, type VHole, type ViewGeom } from "./geometry";

type Box = [number, number, number, number];
type Pt = [number, number];
export interface Drawn { box: Box | null; facts?: Record<string, Json> }

/** The page helpers of fab/drawing.ts. */
export interface PageHelpers {
  text(out: PlotItem[], s: string, x: number, y: number, size: number, h?: "left" | "center" | "right", v?: "top" | "middle" | "bottom", color?: string, bold?: boolean): void;
  textWidth(s: string, size: number): number;
  line(out: PlotItem[], pts: Pt[], w: number, color?: string, closed?: boolean): void;
  arrow(out: PlotItem[], tip: Pt, dir: Pt, len: number, w: number, color?: string): void;
  itemsBox(items: PlotItem[], from?: number): Box | null;
  table(out: PlotItem[], x: number, y: number, title: string, keys: string[], titles: Record<string, string>, rows: Record<string, string>[], o?: { width?: number; align?: Record<string, "left" | "right" | "center">; wrap?: string[] }): Box;
  scaleText(k: number): string;
  INK: string; FAINT: string;
}

const num = (v: Json | undefined, d: number): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const str = (v: Json | undefined, d = ""): string => (typeof v === "string" ? v : d);
const W_VIS = 0.35, W_HID = 0.18, W_THIN = 0.13, W_DIM = 0.15;

// ---------------------------------------------------------------- views on the page

export interface ViewTf { cx: number; cy: number; k: number; u0: number; v0: number }
export const toPage = (t: ViewTf, u: number, v: number): Pt => [t.cx + (u - t.u0) * t.k, t.cy - (v - t.v0) * t.k];
export const toView = (t: ViewTf, x: number, y: number): P2 => [t.u0 + (x - t.cx) / t.k, t.v0 - (y - t.cy) / t.k];

/** Where a view sits on its page: its own place and scale, kept in line with the view it is projected from. */
export function viewTf(dd: ItemDoc, it: Item, data: MechData, depth = 0): ViewTf | null {
  const g = data.views[it.id]; if (!g) return null;
  const clip = g.clip, b = g.box;
  const mid: P2 = clip ? ("r" in clip ? clip.c : [(clip.box[0] + clip.box[2]) / 2, (clip.box[1] + clip.box[3]) / 2]) : b ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : [0, 0];
  const parentItem = typeof it.of === "string" ? dd.items.get(it.of) : undefined;
  const parent = parentItem && depth < 12 ? viewTf(dd, parentItem, data, depth + 1) : null;
  const k = Math.max(0.001, num(it.scale, parent ? parent.k : 1));
  const t: ViewTf = { cx: num(it.x, 100), cy: num(it.y, 100), k, u0: mid[0], v0: mid[1] };
  if (!parent || !parentItem) return t;
  let shares: "u" | "v" | null = null;
  if (it.type === "projected_view") shares = it.direction === "up" || it.direction === "down" ? "u" : "v";
  else if (it.type === "model_section" && it.aligned !== false && data.views[parentItem.id]) shares = lineFrame(data.views[parentItem.id].frame, it.a as unknown as P2, it.b as unknown as P2, it.flip === true).shares;
  if (it.type === "projected_view") t.k = parent.k;
  if (shares === "u" && Math.abs(t.k - parent.k) < 1e-9) { t.cx = parent.cx; t.u0 = parent.u0; }
  if (shares === "v" && Math.abs(t.k - parent.k) < 1e-9) { t.cy = parent.cy; t.v0 = parent.v0; }
  return t;
}

function chain(H: PageHelpers, out: PlotItem[], a: Pt, b: Pt, w = W_THIN): void {
  // a chain line: long dash, short dash
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]); if (l < 0.01) return;
  const ux = (b[0] - a[0]) / l, uy = (b[1] - a[1]) / l;
  const long = 7, short = 1.2, gap = 1, period = long + short + 2 * gap;
  const n = Math.max(1, Math.round((l + short + 2 * gap) / period)), s = l / (n * period - short - 2 * gap);
  for (let i = 0, pos = 0; i < n; i++, pos += period * s) {
    H.line(out, [[a[0] + ux * pos, a[1] + uy * pos], [a[0] + ux * Math.min(l, pos + long * s), a[1] + uy * Math.min(l, pos + long * s)]], w);
    if (i < n - 1) { const p = pos + (long + gap) * s; H.line(out, [[a[0] + ux * p, a[1] + uy * p], [a[0] + ux * (p + short * s), a[1] + uy * (p + short * s)]], w); }
  }
}

function drawView(H: PageHelpers, dd: ItemDoc, it: Item, data: MechData, out: PlotItem[], log: string[]): Drawn {
  const g = data.views[it.id], t = viewTf(dd, it, data);
  if (!g || !t) {
    const ref = modelOf(dd, it);
    log.push(`${str(it.name, "A view")} is not drawn: ${(ref && data.missing[ref.docId]) || "its model was not read"}.`);
    return { box: null, facts: { dangling: true } };
  }
  const from = out.length;
  const clip = g.clip ? clipper(g.clip) : null;
  const P = (pts: number[]): Pt[] => { const r: Pt[] = []; for (let i = 0; i < pts.length; i += 2) r.push(toPage(t, pts[i], pts[i + 1])); return r; };
  const showHidden = it.hidden === true || (it.type === "model_detail" && g.edges.some((e) => !e.visible));
  const showTangent = it.tangent !== false;
  let nVis = 0, nHid = 0;
  for (const e of g.edges) {
    if (!e.visible && !showHidden) continue;
    if (e.kind === "smooth" && (!showTangent || !e.visible)) continue;
    const w = !e.visible ? W_HID : e.kind === "smooth" ? W_THIN : W_VIS;
    if (e.visible) nVis++; else nHid++;
    if (!clip && e.visible && e.geom === "circle" && e.c && e.r) { const c = toPage(t, e.c[0], e.c[1]); out.push({ k: "circle", x: c[0], y: c[1], r: e.r * t.k, w, fill: false, color: H.INK } as PlotItem); continue; }
    const runs = clip ? clipPolyline(e.pts, clip.inside, clip.cross) : [e.pts];
    for (const r of runs) {
      if (e.visible) H.line(out, P(r), w);
      else for (const d of dashes(r, 2 / t.k, 1 / t.k)) H.line(out, P(d), w);
    }
  }
  // the cut faces of a section, hatched; neighbouring parts the other way
  const h = (it.hatch && typeof it.hatch === "object" && !Array.isArray(it.hatch) ? it.hatch : {}) as { spacing?: number; angle?: number };
  g.cuts.forEach((c, i) => {
    if (it.hatch === false) return;
    const spacing = Math.max(0.5, num(h.spacing as Json, 3)) / t.k, angle = num(h.angle as Json, 45) + (i % 2 ? 90 : 0);
    for (const [a, b] of hatch(c.loops, i % 3 === 2 ? spacing * 0.6 : spacing, angle)) {
      const runs = clip ? clipPolyline([a[0], a[1], b[0], b[1]], clip.inside, clip.cross) : [[a[0], a[1], b[0], b[1]]];
      for (const r of runs) H.line(out, P(r), 0.1);
    }
  });
  // a flat pattern's bend lines
  for (const b of g.bends || []) { const a = toPage(t, b.a[0], b.a[1]), c = toPage(t, b.b[0], b.b[1]); chain(H, out, a, c); }
  if (g.clip && "r" in g.clip) { const c = toPage(t, g.clip.c[0], g.clip.c[1]); out.push({ k: "circle", x: c[0], y: c[1], r: g.clip.r * t.k, w: W_THIN, fill: false, color: H.INK } as PlotItem); }
  const body = H.itemsBox(out, from);

  // what is made from this view marks it: a section's cut line with arrows and letters, a detail's circle
  for (const ch of dd.items.values()) {
    if (ch.of !== it.id) continue;
    if (ch.type === "model_section" && Array.isArray(ch.a) && Array.isArray(ch.b)) {
      const a = toPage(t, +(ch.a as number[])[0], +(ch.a as number[])[1]), b = toPage(t, +(ch.b as number[])[0], +(ch.b as number[])[1]);
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, ux = (b[0] - a[0]) / l, uy = (b[1] - a[1]) / l;
      // on the page y runs down, so "left of a → b" in the view is (uy, −ux) here
      const s = ch.flip === true ? -1 : 1, nx = uy * s, ny = -ux * s;
      const A: Pt = [a[0] - ux * 4, a[1] - uy * 4], B: Pt = [b[0] + ux * 4, b[1] + uy * 4];
      chain(H, out, A, B);
      for (const e of [A, B] as Pt[]) {
        const inward = e === A ? 1 : -1;
        H.line(out, [e, [e[0] + ux * 3 * inward, e[1] + uy * 3 * inward]], 0.5);
        H.line(out, [e, [e[0] + nx * 6, e[1] + ny * 6]], W_DIM);
        H.arrow(out, [e[0] + nx * 6, e[1] + ny * 6], [nx, ny], 2.4, W_DIM);
        H.text(out, str(ch.letter, "A"), e[0] + nx * 8.5 - ux * 2.5 * inward, e[1] + ny * 8.5 - uy * 2.5 * inward, 3.5, "center", "middle", H.INK, true);
      }
    } else if (ch.type === "model_detail" && Array.isArray(ch.center)) {
      const c = toPage(t, +(ch.center as number[])[0], +(ch.center as number[])[1]), r = num(ch.radius, 10) * t.k;
      out.push({ k: "circle", x: c[0], y: c[1], r, w: W_THIN, fill: false, color: H.INK } as PlotItem);
      H.text(out, str(ch.letter, "A"), c[0] + r * 0.72 + 2.5, c[1] - r * 0.72 - 2.5, 3.5, "center", "middle", H.INK, true);
    }
  }
  // the label under the view
  const letter = str(it.letter);
  const label = str(it.label) || (it.type === "model_section" ? `SECTION ${letter}-${letter}` : it.type === "model_detail" ? `DETAIL ${letter}` : "");
  const parent = typeof it.of === "string" ? dd.items.get(it.of) : undefined, pt = parent ? viewTf(dd, parent, data) : null;
  const showScale = it.showScale === true || (it.showScale !== false && (it.type === "model_view" || !pt || Math.abs(pt.k - t.k) > 1e-9));
  const b0 = body || [t.cx - 5, t.cy - 5, t.cx + 5, t.cy + 5];
  let ly = b0[3] + 4;
  if (label) { H.text(out, label, (b0[0] + b0[2]) / 2, ly, 3, "center", "top", H.INK, true); ly += 4.4; }
  if (showScale) H.text(out, `SCALE ${H.scaleText(t.k)}`, (b0[0] + b0[2]) / 2, ly, 2.2, "center", "top");
  const facts: Record<string, Json> = { scale: t.k, visible_edges: nVis, hidden_edges: nHid };
  if (g.box) facts.size_mm = [+(g.box[2] - g.box[0]).toFixed(3), +(g.box[3] - g.box[1]).toFixed(3)];
  if (g.holes.length) facts.holes = g.holes.length;
  if (g.cuts.length) facts.cut_parts = g.cuts.length;
  return { box: H.itemsBox(out, from), facts };
}

// ---------------------------------------------------------------- dimensions

/** A dimension's number as it is written: the value with its tolerance, prefix and suffix, or the text typed over it. */
export function dimText(value: number, it: Item, kind: string, inch: boolean): string {
  if (str(it.text)) return str(it.text);
  const prec = Math.max(0, Math.min(5, num(it.precision, kind === "angular" ? 1 : 2)));
  const f = (v: number): string => (inch && kind !== "angular" ? (v / 25.4).toFixed(prec + 1) : (+v.toFixed(prec)).toFixed(prec));
  const sym = kind === "diameter" ? "\u00D8" : kind === "radius" ? "R" : "";
  const tol = (it.tol && typeof it.tol === "object" && !Array.isArray(it.tol) ? it.tol : null) as Tolerance | null;
  let body = f(value) + (kind === "angular" ? "\u00B0" : inch ? "\"" : "");
  if (tol) {
    const p = Math.abs(num(tol.plus as Json, 0)), m = Math.abs(num(tol.minus as Json, p));
    if (tol.type === "sym") body += ` \u00B1${f(p)}`;
    else if (tol.type === "dev") body += ` +${f(p)}/-${f(m)}`;
    else if (tol.type === "limits") body = `${f(value + p)} / ${f(value - m)}`;
    else if (tol.type === "fit" && tol.fit) body += ` ${tol.fit}`;
  }
  return str(it.prefix) + sym + body + str(it.suffix);
}

function turned(H: PageHelpers, out: PlotItem[], s: string, x: number, y: number, size: number): void {
  // text read from the right of the sheet: the stroke font's lines turned a quarter about (x, y)
  const items: PlotItem[] = []; H.text(items, s, 0, 0, size, "center", "bottom");
  const R = (p: number[]): Pt => [x + p[1], y - p[0]];
  for (const i of items) if (i.k === "line") out.push({ ...i, pts: i.pts.map(R) }); else if (i.k === "fill") out.push({ ...i, polys: i.polys.map((pl) => pl.map(R)) }); else { const q = R([i.x, i.y]); out.push({ ...i, x: q[0], y: q[1] }); }
}

function linearDim(H: PageHelpers, out: PlotItem[], pa: Pt, pb: Pt, dir: "horizontal" | "vertical" | "aligned", off: number, label: string, size: number): void {
  let d1: Pt, d2: Pt;
  if (dir === "horizontal") { const yl = (off < 0 ? Math.max(pa[1], pb[1]) : Math.min(pa[1], pb[1])) - off; d1 = [pa[0], yl]; d2 = [pb[0], yl]; }
  else if (dir === "vertical") { const xl = (off >= 0 ? Math.max(pa[0], pb[0]) : Math.min(pa[0], pb[0])) + off; d1 = [xl, pa[1]]; d2 = [xl, pb[1]]; }
  else { const L = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) || 1, nx = (pb[1] - pa[1]) / L, ny = -(pb[0] - pa[0]) / L; d1 = [pa[0] + nx * off, pa[1] + ny * off]; d2 = [pb[0] + nx * off, pb[1] + ny * off]; }
  const ext = (e: Pt, d: Pt) => { const L = Math.hypot(d[0] - e[0], d[1] - e[1]); if (L < 0.01) return; const ux = (d[0] - e[0]) / L, uy = (d[1] - e[1]) / L; H.line(out, [[e[0] + ux * Math.min(1, L / 3), e[1] + uy * Math.min(1, L / 3)], [d[0] + ux * 1.5, d[1] + uy * 1.5]], W_THIN); };
  ext(pa, d1); ext(pb, d2);
  const L = Math.hypot(d2[0] - d1[0], d2[1] - d1[1]), ux = L ? (d2[0] - d1[0]) / L : 1, uy = L ? (d2[1] - d1[1]) / L : 0;
  const tw = H.textWidth(label, size), al = 2.2;
  // arrows inside when the number fits between them, else outside pointing in
  if (L > tw + 2 * al + 1 || L > 14) { H.line(out, [d1, d2], W_DIM); H.arrow(out, d1, [-ux, -uy], al, W_DIM); H.arrow(out, d2, [ux, uy], al, W_DIM); }
  else { H.line(out, [[d1[0] - ux * 5, d1[1] - uy * 5], [d2[0] + ux * 5, d2[1] + uy * 5]], W_DIM); H.arrow(out, d1, [ux, uy], al, W_DIM); H.arrow(out, d2, [-ux, -uy], al, W_DIM); }
  const mx = (d1[0] + d2[0]) / 2, my = (d1[1] + d2[1]) / 2;
  const outside = L <= tw + 2 * al + 1;
  if (Math.abs(ux) >= Math.abs(uy) * 3) H.text(out, label, outside ? Math.max(d1[0], d2[0]) + 6 + tw / 2 : mx, my - 0.8, size, "center", "bottom");
  else if (Math.abs(uy) >= Math.abs(ux) * 3) turned(H, out, label, mx - 0.8, outside ? Math.min(d1[1], d2[1]) - 6 - tw / 2 : my, size);
  else H.text(out, label, mx + Math.abs(uy) * (tw / 2 + 1.5), my - Math.abs(ux) * 2 - 0.8, size, "center", "bottom");
}

function drawDim(H: PageHelpers, dd: ItemDoc, it: Item, data: MechData, out: PlotItem[], log: string[]): Drawn {
  const view = dd.items.get(str(it.view))!, g = data.views[view.id], t = viewTf(dd, view, data);
  const name = str(it.name, "A dimension");
  if (!g || !t) { log.push(`${name} is not drawn: its view is not.`); return { box: null, facts: { dangling: true } }; }
  const kind = str(it.kind, "linear"), direction = str(it.direction, "horizontal");
  const m = measure(g, kind, it.a as Attach, it.b as Attach | undefined, direction);
  if (typeof m === "string") {
    // dangling: a mark where the view is, so it is seen and can be picked and reattached
    const from = out.length;
    H.text(out, "?", t.cx, t.cy - 2, 3, "center", "middle", H.FAINT, true);
    log.push(`${name} is dangling: ${m}.`);
    return { box: H.itemsBox(out, from), facts: { dangling: true, why: m } };
  }
  const from = out.length;
  const inch = dd.items.get("drawing")?.units === "inch";
  const size = num(it.size, 2.5), off = num(it.offset, 8);
  const label = dimText(m.value, it, kind, inch);
  const pa = toPage(t, m.a[0], m.a[1]), pb = toPage(t, m.b[0], m.b[1]);
  if (kind === "linear" || kind === "aligned") linearDim(H, out, pa, pb, kind === "aligned" ? "aligned" : direction === "vertical" ? "vertical" : "horizontal", off, label, size);
  else if (kind === "angular" && m.c && m.da && m.db) {
    const c = toPage(t, m.c[0], m.c[1]), R = Math.max(6, Math.abs(off) + 6);
    // the view's directions on the page (y down)
    const a0 = Math.atan2(-m.da[1], m.da[0]); let a1 = Math.atan2(-m.db[1], m.db[0]);
    let d = a1 - a0; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; a1 = a0 + d;
    const n = Math.max(6, Math.ceil(Math.abs(d) / 0.08)), pts: Pt[] = [];
    for (let i = 0; i <= n; i++) { const a = a0 + d * i / n; pts.push([c[0] + R * Math.cos(a), c[1] + R * Math.sin(a)]); }
    H.line(out, pts, W_DIM);
    const sgn = d >= 0 ? 1 : -1;
    H.arrow(out, pts[0], [Math.sin(a0) * sgn, -Math.cos(a0) * sgn], 2.2, W_DIM); H.arrow(out, pts[n], [-Math.sin(a1) * sgn, Math.cos(a1) * sgn], 2.2, W_DIM);
    for (const [dir, far] of [[a0, m.a], [a1, m.b]] as [number, P2][]) { const f = toPage(t, far[0], far[1]), l = Math.hypot(f[0] - c[0], f[1] - c[1]); if (l < R + 1.5) H.line(out, [[c[0] + (l + 1) * Math.cos(dir), c[1] + (l + 1) * Math.sin(dir)], [c[0] + (R + 1.5) * Math.cos(dir), c[1] + (R + 1.5) * Math.sin(dir)]], W_THIN); }
    const am = a0 + d / 2; H.text(out, label, c[0] + (R + 3) * Math.cos(am), c[1] + (R + 3) * Math.sin(am), size, "center", "middle");
  } else if (m.c && m.r) {
    // a circle or an arc: a leader through the centre at the dimension's angle
    const c = toPage(t, m.c[0], m.c[1]), r = m.r * t.k, ang = num(it.angle, 45) * Math.PI / 180, ux = Math.cos(ang), uy = -Math.sin(ang);
    const tip: Pt = [c[0] + ux * r, c[1] + uy * r], end: Pt = [c[0] + ux * (r + Math.abs(off)), c[1] + uy * (r + Math.abs(off))];
    const startAt: Pt = kind === "diameter" ? [c[0] - ux * r, c[1] - uy * r] : c;
    H.line(out, [startAt, end], W_DIM);
    H.arrow(out, tip, r > 4 ? [ux, uy] : [-ux, -uy], 2.2, W_DIM);
    if (kind === "diameter") H.arrow(out, startAt, r > 4 ? [-ux, -uy] : [ux, uy], 2.2, W_DIM);
    const right = ux >= 0; H.line(out, [end, [end[0] + (right ? 2 : -2), end[1]]], W_DIM);
    H.text(out, label, end[0] + (right ? 3 : -3), end[1], size, right ? "left" : "right", "middle");
  } else linearDim(H, out, pa, pb, "aligned", off, label, size);   // a cylinder's diameter between its silhouettes
  return { box: H.itemsBox(out, from), facts: { value: +m.value.toFixed(4), text: label, kind } };
}

// ---------------------------------------------------------------- annotations

interface Anchor { t: ViewTf; g: ViewGeom; p: Pt; hole?: VHole }
/** The page point an annotation's `at` names, or why not. */
function anchorOf(dd: ItemDoc, it: Item, data: MechData, key = "at"): Anchor | string | null {
  if (it[key] === undefined || typeof it.view !== "string") return null;
  const view = dd.items.get(it.view), g = view && data.views[view.id], t = view && viewTf(dd, view, data);
  if (!g || !t) return "its view is not drawn";
  const a = resolveAttach(g, it[key] as Attach);
  if (!a) return "what it is attached to is no longer in the model";
  return { t, g, p: toPage(t, a.p[0], a.p[1]), hole: a.hole };
}
function dangling(H: PageHelpers, it: Item, why: string, out: PlotItem[], log: string[], what: string): Drawn {
  const from = out.length;
  if (typeof it.x === "number" && typeof it.y === "number") H.text(out, "?", it.x, it.y, 3, "center", "middle", H.FAINT, true);
  log.push(`${str(it.name, what)} is dangling: ${why}.`);
  return { box: H.itemsBox(out, from), facts: { dangling: true, why } };
}
function leader(H: PageHelpers, out: PlotItem[], tip: Pt, to: Pt, head: "arrow" | "dot" | "none" = "arrow"): void {
  const l = Math.hypot(to[0] - tip[0], to[1] - tip[1]); if (l < 0.5) return;
  H.line(out, [tip, to], W_DIM);
  if (head === "arrow") H.arrow(out, tip, [tip[0] - to[0], tip[1] - to[1]], 2.2, W_DIM);
  else if (head === "dot") out.push({ k: "circle", x: tip[0], y: tip[1], r: 0.5, w: 0, fill: true, color: H.INK } as PlotItem);
}

/** A hole's callout as drawings write it: "4X Ø6.00 THRU", "Ø5.00 x 12.00 DEEP", or the thread the model gives. */
export function holeText(h: VHole, all: readonly VHole[], prec = 2): string {
  const same = all.filter((o) => Math.abs(o.d - h.d) < 1e-6 && o.through === h.through && Math.abs(o.depth - h.depth) < 1e-6 && (o.callout || "") === (h.callout || "")).length;
  const f = (v: number) => (+v.toFixed(prec)).toFixed(prec);
  const body = h.callout || `\u00D8${f(h.d)}`;
  return `${same > 1 ? same + "X " : ""}${body}${h.through ? " THRU" : ` x ${f(h.depth)} DEEP`}`;
}
/** The holes of a view tagged for a hole table: a letter per size, a number per hole, X and Y from the origin. */
export function holeRows(g: ViewGeom, origin: P2): { tag: string; x: number; y: number; size: string; hole: VHole }[] {
  const key = (h: VHole) => `${h.callout || ""}|${h.d.toFixed(4)}|${h.through ? "T" : h.depth.toFixed(4)}`;
  const groups = new Map<string, VHole[]>();
  for (const h of [...g.holes].sort((a, b) => a.d - b.d || a.c[0] - b.c[0] || a.c[1] - b.c[1])) (groups.get(key(h)) || groups.set(key(h), []).get(key(h))!).push(h);
  const out: { tag: string; x: number; y: number; size: string; hole: VHole }[] = []; let gi = 0;
  for (const hs of groups.values()) {
    const letter = String.fromCharCode(65 + (gi % 26)) + (gi >= 26 ? String(Math.floor(gi / 26)) : ""); gi++;
    hs.forEach((h, i) => out.push({ tag: `${letter}${i + 1}`, x: h.c[0] - origin[0], y: h.c[1] - origin[1], size: holeText(h, [h]), hole: h }));
  }
  return out;
}

const GDT_ABBR: Record<string, string> = { straightness: "STR", flatness: "FLT", circularity: "CIR", cylindricity: "CYL", profile_line: "PFL", profile_surface: "PFS", perpendicularity: "PRP", angularity: "ANG", parallelism: "PAR", position: "POS", concentricity: "CON", symmetry: "SYM", runout: "RUN", total_runout: "TRN" };
/** A geometric characteristic's symbol, drawn in a 4 mm cell about (cx, cy). */
function gdtSymbol(H: PageHelpers, out: PlotItem[], sym: string, cx: number, cy: number): void {
  const w = 0.25, r = 1.5;
  const circle = (rr: number, x = cx, y = cy) => out.push({ k: "circle", x, y, r: rr, w, fill: false, color: H.INK } as PlotItem);
  switch (sym) {
    case "straightness": H.line(out, [[cx - 2, cy], [cx + 2, cy]], w); break;
    case "flatness": H.line(out, [[cx - 2.2, cy + 1.1], [cx - 0.8, cy - 1.1], [cx + 2.2, cy - 1.1], [cx + 0.8, cy + 1.1], [cx - 2.2, cy + 1.1]], w); break;
    case "circularity": circle(r); break;
    case "cylindricity": circle(1.1); H.line(out, [[cx - 2, cy + 1.6], [cx - 0.6, cy - 1.6]], w); H.line(out, [[cx + 0.6, cy + 1.6], [cx + 2, cy - 1.6]], w); break;
    case "perpendicularity": H.line(out, [[cx - 1.8, cy + 1.5], [cx + 1.8, cy + 1.5]], w); H.line(out, [[cx, cy + 1.5], [cx, cy - 1.7]], w); break;
    case "angularity": H.line(out, [[cx + 1.9, cy + 1.4], [cx - 1.9, cy + 1.4], [cx + 1.2, cy - 1.5]], w); break;
    case "parallelism": H.line(out, [[cx - 1.9, cy + 1.6], [cx - 0.3, cy - 1.6]], w); H.line(out, [[cx + 0.3, cy + 1.6], [cx + 1.9, cy - 1.6]], w); break;
    case "position": circle(1.2); H.line(out, [[cx - 2, cy], [cx + 2, cy]], w); H.line(out, [[cx, cy - 2], [cx, cy + 2]], w); break;
    case "concentricity": circle(1.7); circle(0.9); break;
    case "symmetry": H.line(out, [[cx - 1.9, cy], [cx + 1.9, cy]], w); H.line(out, [[cx - 1.2, cy - 1.1], [cx + 1.2, cy - 1.1]], w); H.line(out, [[cx - 1.2, cy + 1.1], [cx + 1.2, cy + 1.1]], w); break;
    case "profile_line": case "profile_surface": {
      const pts: Pt[] = []; for (let i = 0; i <= 12; i++) { const a = Math.PI * i / 12; pts.push([cx - 1.8 * Math.cos(a), cy + 0.9 - 1.9 * Math.sin(a)]); }
      H.line(out, sym === "profile_surface" ? [...pts, pts[0]] : pts, w); break;
    }
    case "runout": H.line(out, [[cx - 1.5, cy + 1.6], [cx + 1.3, cy - 1.4]], w); H.arrow(out, [cx + 1.5, cy - 1.6], [1, -1], 1.5, w); break;
    case "total_runout": H.line(out, [[cx - 2, cy + 1.6], [cx - 0.3, cy - 1.4]], w); H.line(out, [[cx + 0.2, cy + 1.6], [cx + 1.9, cy - 1.4]], w); H.line(out, [[cx - 2, cy + 1.6], [cx + 0.2, cy + 1.6]], w); H.arrow(out, [cx - 0.2, cy - 1.6], [1, -1.6], 1.3, w); H.arrow(out, [cx + 2, cy - 1.6], [1, -1.6], 1.3, w); break;
    default: H.text(out, GDT_ABBR[sym] || sym.slice(0, 3).toUpperCase(), cx, cy, 1.8, "center", "middle");
  }
}

function drawAnnotation(H: PageHelpers, dd: ItemDoc, it: Item, data: MechData, out: PlotItem[], log: string[]): Drawn {
  const at = anchorOf(dd, it, data);
  const what = it.type.replace(/_/g, " ");
  if (typeof at === "string") return dangling(H, it, at, out, log, `A ${what}`);
  const from = out.length;
  const x = num(it.x, at ? at.p[0] + 15 : 40), y = num(it.y, at ? at.p[1] - 12 : 40), size = num(it.size, 2.5);
  const facts: Record<string, Json> = {};
  if (it.type === "center_mark" && at) {
    const g = resolveAttach(at.g, it.at as Attach)!;
    const r = ((g.hole ? g.hole.d / 2 : g.edge && g.edge.r) || 0) * at.t.k, s = num(it.size, 2), ext = r + 2.5, [cx, cy] = at.p;
    for (const [dx, dy] of [[1, 0], [0, 1]] as Pt[]) {
      H.line(out, [[cx - dx * s, cy - dy * s], [cx + dx * s, cy + dy * s]], W_THIN);
      if (ext > s + 1.5) for (const sg of [-1, 1]) H.line(out, [[cx + dx * (s + 1) * sg, cy + dy * (s + 1) * sg], [cx + dx * ext * sg, cy + dy * ext * sg]], W_THIN);
    }
  } else if (it.type === "centerline") {
    const b = anchorOf(dd, it, data, "b"), a = anchorOf(dd, it, data, "a");
    if (typeof a === "string" || typeof b === "string" || !a || !b) return dangling(H, it, typeof a === "string" ? a : typeof b === "string" ? b : "it needs two edges", out, log, "A centreline");
    const ea = resolveAttach(a.g, it.a as Attach)!, eb = resolveAttach(a.g, it.b as Attach)!;
    const la = ea.edge && ea.edge.geom === "line" ? ea.edge.pts : null, lb = eb.edge && eb.edge.geom === "line" ? eb.edge.pts : null;
    let p: Pt, q: Pt;
    if (la && lb) {
      // midway between two straight edges, their ends paired the nearer way
      const flip = Math.hypot(la[0] - lb[0], la[1] - lb[1]) + Math.hypot(la[2] - lb[2], la[3] - lb[3]) > Math.hypot(la[0] - lb[2], la[1] - lb[3]) + Math.hypot(la[2] - lb[0], la[3] - lb[1]);
      const b0 = flip ? [lb[2], lb[3]] : [lb[0], lb[1]], b1 = flip ? [lb[0], lb[1]] : [lb[2], lb[3]];
      p = toPage(a.t, (la[0] + b0[0]) / 2, (la[1] + b0[1]) / 2); q = toPage(a.t, (la[2] + b1[0]) / 2, (la[3] + b1[1]) / 2);
    } else { p = a.p; q = b.p; }
    const l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1, ux = (q[0] - p[0]) / l, uy = (q[1] - p[1]) / l;
    chain(H, out, [p[0] - ux * 3, p[1] - uy * 3], [q[0] + ux * 3, q[1] + uy * 3]);
  } else if (it.type === "leader_note") {
    const lines = str(it.text).split("\n"), sym = str(it.symbol);
    const w = Math.max(...lines.map((l) => H.textWidth(l, size)), 1), right = !at || x >= at.p[0];
    if (at) { const elbow: Pt = [right ? x - 3 : x + w + 3, y]; leader(H, out, at.p, elbow); H.line(out, [elbow, [right ? x - 0.8 : x + w + 0.8, y]], W_DIM); }
    if (sym === "surface") {
      // the surface texture symbol: a tick with the roughness over it
      const bx = at ? at.p[0] : x, by = at ? at.p[1] : y;
      const o = out.length; H.line(out, [[bx - 1.7, by - 3], [bx, by], [bx + 3.4, by - 6]], 0.25); H.line(out, [[bx + 3.4, by - 6], [bx + 9, by - 6]], 0.25);
      H.text(out, str(it.value, lines[0]), bx + 4, by - 6.6, size * 0.9, "left", "bottom"); void o;
      return { box: H.itemsBox(out, from), facts: { symbol: "surface" } };
    }
    if (sym === "weld") {
      // a weld symbol: reference line, a fillet triangle under it, the size beside
      H.line(out, [[x, y], [x + 22, y]], 0.25); H.line(out, [[x + 6, y], [x + 6, y + 3.4], [x + 9.4, y]], 0.25);
      H.text(out, str(it.value), x + 4.8, y + 0.6, size * 0.9, "right", "top"); H.text(out, lines.join(" "), x + 23, y, size, "left", "middle");
      return { box: H.itemsBox(out, from), facts: { symbol: "weld" } };
    }
    lines.forEach((l, i) => H.text(out, l, x, y + (i - (lines.length - 1) / 2) * size * 1.45, size, "left", "middle"));
  } else if (it.type === "gdt_frame") {
    const hgt = 6, sym = str(it.symbol, "position");
    const tolText = (it.diameter === true ? "\u00D8" : "") + str(it.tolerance, String(it.tolerance ?? "")) + (str(it.modifier) ? ` (${str(it.modifier)})` : "");
    const cells: { w: number; draw(cx: number): void }[] = [{ w: 6.5, draw: (cx) => gdtSymbol(H, out, sym, cx, y) }, { w: H.textWidth(tolText, size) + 3.5, draw: (cx) => H.text(out, tolText, cx, y, size, "center", "middle") }];
    for (const d of Array.isArray(it.datums) ? it.datums : []) { const s = String(d); cells.push({ w: Math.max(5.5, H.textWidth(s, size) + 3), draw: (cx) => H.text(out, s, cx, y, size, "center", "middle") }); }
    let cx = x; const total = cells.reduce((s, c) => s + c.w, 0);
    H.line(out, [[x, y - hgt / 2], [x + total, y - hgt / 2], [x + total, y + hgt / 2], [x, y + hgt / 2], [x, y - hgt / 2]], 0.25);
    cells.forEach((c, i) => { c.draw(cx + c.w / 2); cx += c.w; if (i < cells.length - 1) H.line(out, [[cx, y - hgt / 2], [cx, y + hgt / 2]], 0.25); });
    if (at) leader(H, out, at.p, [at.p[0] <= x ? x : x + total, y]);
    facts.reads = `${sym} ${tolText}${Array.isArray(it.datums) && it.datums.length ? " | " + it.datums.join(" | ") : ""}`;
  } else if (it.type === "datum_tag" && at) {
    const s = 6;
    H.line(out, [[x - s / 2, y - s / 2], [x + s / 2, y - s / 2], [x + s / 2, y + s / 2], [x - s / 2, y + s / 2], [x - s / 2, y - s / 2]], 0.25);
    H.text(out, str(it.letter, "A"), x, y, 3, "center", "middle", H.INK, true);
    const l = Math.hypot(x - at.p[0], y - at.p[1]) || 1, ux = (x - at.p[0]) / l, uy = (y - at.p[1]) / l;
    H.line(out, [[at.p[0] + ux * 2, at.p[1] + uy * 2], [x - ux * s / 2, y - uy * s / 2]], W_DIM);
    // the datum triangle sits on the edge
    out.push({ k: "fill", polys: [[[at.p[0] + ux * 2, at.p[1] + uy * 2], [at.p[0] - uy * 1.5, at.p[1] + ux * 1.5], [at.p[0] + uy * 1.5, at.p[1] - ux * 1.5]]], color: H.INK } as PlotItem);
  } else if (it.type === "hole_callout" && at) {
    const hole = at.hole || nearestHole(at);
    if (!hole && !str(it.text)) return dangling(H, it, "there is no hole where it points", out, log, "A hole callout");
    const label = str(it.text) || holeText(hole!, at.g.holes, Math.max(0, Math.min(4, num(it.precision, 2))));
    const right = x >= at.p[0], tw = H.textWidth(label, size);
    // the arrow stops at the hole's edge, on the line to its middle
    const r = hole ? hole.d / 2 * at.t.k : 0, ex = right ? x - 2.5 : x + tw + 2.5, l = Math.hypot(ex - at.p[0], y - at.p[1]) || 1;
    leader(H, out, [at.p[0] + (ex - at.p[0]) / l * r, at.p[1] + (y - at.p[1]) / l * r], [ex, y]);
    H.line(out, [[ex, y], [right ? x - 0.8 : x + tw + 0.8, y]], W_DIM);
    H.text(out, label, x, y, size, "left", "middle");
    facts.text = label; if (hole) { facts.diameter = +hole.d.toFixed(4); facts.through = hole.through; }
  } else if (it.type === "balloon") {
    const view = dd.items.get(str(it.view))!, g = data.views[view.id], t = viewTf(dd, view, data);
    if (!g || !t) return dangling(H, it, "its view is not drawn", out, log, "A balloon");
    const ref = modelOf(dd, it), rows = (ref && data.boms[ref.docId]) || [], part = str(it.part);
    const row = rows.find((r) => r.instances.includes(part)) || rows.find((r) => r.name === part);
    const box = g.parts[part] || Object.entries(g.parts).find(([id]) => row && row.instances.some((i) => id === i || id.startsWith(i + ":") || id.startsWith(i + "/")))?.[1];
    if (!box) return dangling(H, it, `the instance ${part} is not in the view`, out, log, "A balloon");
    const target: Pt = Array.isArray(it.target) ? toPage(t, +(it.target as number[])[0], +(it.target as number[])[1]) : toPage(t, (box[0] + box[2]) / 2, (box[1] + box[3]) / 2);
    const R = 4, l = Math.hypot(x - target[0], y - target[1]) || 1;
    leader(H, out, target, [x - (x - target[0]) / l * R, y - (y - target[1]) / l * R], "dot");
    out.push({ k: "circle", x, y, r: R, w: 0.25, fill: false, color: H.INK } as PlotItem);
    H.text(out, row ? row.item : "?", x, y, 3, "center", "middle", H.INK, true);
    facts.item = row ? row.item : null; if (row) facts.part_name = row.name;
    if (!row) log.push(`${str(it.name, "A balloon")}: ${part} is not in the bill of materials.`);
  }
  return { box: H.itemsBox(out, from), facts: Object.keys(facts).length ? facts : undefined };
}
function nearestHole(a: Anchor): VHole | undefined {
  const p = toView(a.t, a.p[0], a.p[1]);
  let best: VHole | undefined, d = Infinity;
  for (const h of a.g.holes) { const dd = Math.hypot(h.c[0] - p[0], h.c[1] - p[1]); if (dd <= h.d / 2 + 0.5 && dd < d) { d = dd; best = h; } }
  return best;
}

// ---------------------------------------------------------------- tables

function drawTable(H: PageHelpers, dd: ItemDoc, it: Item, data: MechData, out: PlotItem[], log: string[]): Drawn {
  const x = num(it.x, 20), y = num(it.y, 20), width = typeof it.w === "number" ? it.w : undefined;
  const ref = modelOf(dd, it);
  const f2 = (v: number) => (+v.toFixed(2)).toFixed(2);
  if (it.type === "model_bom") {
    const rows = (ref && data.boms[ref.docId]) || [];
    if (!ref || !data.boms[ref.docId]) log.push(`${str(it.name, "The bill of materials")}: ${ref ? data.missing[ref.docId] || "the model has no bill of materials (it is not an assembly)" : "the drawing names no assembly"}.`);
    const cols = (Array.isArray(it.columns) && it.columns.length ? it.columns.map(String) : ["item", "qty", "name", "partNumber", "material"]).filter((c) => c in BOM_TITLES);
    const shown = it.topLevel === false ? rows : rows.filter((r) => !r.item.includes("."));
    const body = shown.map((r) => ({ item: r.item, qty: String(r.quantity), name: r.name, partNumber: r.partNumber || "", description: r.description || "", material: r.material || "", supplier: r.supplier || "" }));
    const b = H.table(out, x, y, str(it.title, "BILL OF MATERIALS"), cols, BOM_TITLES, body, { width, align: { item: "center", qty: "right" }, wrap: ["name", "description"] });
    return { box: b, facts: { rows: shown.length, parts: shown.reduce((s, r) => s + r.quantity, 0) } };
  }
  if (it.type === "hole_table" || it.type === "bend_table") {
    const view = dd.items.get(str(it.view))!, g = data.views[view.id], t = viewTf(dd, view, data);
    if (!g || !t) { log.push(`${str(it.name, "A table")} is not drawn: its view is not.`); return { box: null, facts: { dangling: true } }; }
    const from = out.length;
    if (it.type === "bend_table") {
      const bends = g.bends || [];
      if (!bends.length) log.push(`${str(it.name, "The bend table")}: the view is not a flat pattern with bends.`);
      bends.forEach((b, i) => { const p = toPage(t, (b.a[0] + b.b[0]) / 2, (b.a[1] + b.b[1]) / 2); H.text(out, `B${i + 1}`, p[0] + 1, p[1] - 1, 2.2, "left", "bottom"); });
      H.table(out, x, y, str(it.title, "BEND TABLE"), ["tag", "direction", "angle", "radius"], { tag: "Bend", direction: "Direction", angle: "Angle", radius: "Inner radius" }, bends.map((b, i) => ({ tag: `B${i + 1}`, direction: b.up ? "UP" : "DOWN", angle: `${f2(Math.abs(b.angle))}\u00B0`, radius: f2(b.radius) })), { width, align: { angle: "right", radius: "right" } });
      return { box: H.itemsBox(out, from), facts: { rows: bends.length } };
    }
    let origin: P2 = g.box ? [g.box[0], g.box[1]] : [0, 0];
    if (it.origin !== undefined) { const o = resolveAttach(g, it.origin as Attach); if (o) origin = o.p; else log.push(`${str(it.name, "The hole table")} is dangling: its origin is no longer in the model; the view's lower left corner is used.`); }
    const rows = holeRows(g, origin);
    for (const r of rows) { const p = toPage(t, r.hole.c[0], r.hole.c[1]), rr = r.hole.d / 2 * t.k; H.text(out, r.tag, p[0] + rr * 0.72 + 0.8, p[1] - rr * 0.72 - 0.6, 2, "left", "bottom"); }
    // the origin: a small mark with X and Y
    const o = toPage(t, origin[0], origin[1]);
    H.line(out, [[o[0], o[1]], [o[0] + 6, o[1]]], W_DIM); H.arrow(out, [o[0] + 6, o[1]], [1, 0], 1.6, W_DIM); H.line(out, [[o[0], o[1]], [o[0], o[1] - 6]], W_DIM); H.arrow(out, [o[0], o[1] - 6], [0, -1], 1.6, W_DIM);
    H.text(out, "X", o[0] + 7, o[1], 1.8, "left", "middle"); H.text(out, "Y", o[0], o[1] - 7, 1.8, "center", "bottom");
    H.table(out, x, y, str(it.title, "HOLE TABLE"), ["tag", "x", "y", "size"], { tag: "Tag", x: "X", y: "Y", size: "Size" }, rows.map((r) => ({ tag: r.tag, x: f2(r.x), y: f2(r.y), size: r.size })), { width, align: { x: "right", y: "right" } });
    return { box: H.itemsBox(out, from), facts: { rows: rows.length, holes: rows.map((r) => ({ tag: r.tag, x: +r.x.toFixed(3), y: +r.y.toFixed(3), size: r.size })) as unknown as Json } };
  }
  if (it.type === "revision_table") {
    const raw = (it.rows && typeof it.rows === "object" && !Array.isArray(it.rows) ? it.rows : {}) as Record<string, Record<string, Json>>;
    const rows = Object.entries(raw).filter(([, r]) => r && typeof r === "object").sort(([ia, a], [ib, b]) => (str(a.order) || ia).localeCompare(str(b.order) || ib)).map(([, r]) => ({ rev: str(r.rev), description: str(r.description), date: str(r.date), by: str(r.by) }));
    const b = H.table(out, x, y, str(it.title, "REVISIONS"), ["rev", "description", "date", "by"], { rev: "Rev", description: "Description", date: "Date", by: "By" }, rows, { width, wrap: ["description"] });
    return { box: b, facts: { rows: rows.length } };
  }
  // cut_list
  const tables = (ref && data.cutLists[ref.docId]) || [];
  if (!tables.length) log.push(`${str(it.name, "The cut list")}: ${ref ? data.missing[ref.docId] || "the part studio has no frame members" : "the drawing names no part studio"}.`);
  const from = out.length; let yy = y, n = 0;
  for (const tb of tables) {
    const b = H.table(out, x, yy, (str(it.title) || "CUT LIST") + (tables.length > 1 ? `: ${tb.name}` : ""), ["item", "qty", "description", "length", "angle1", "angle2"], { item: "Item", qty: "Qty", description: "Profile", length: "Length", angle1: "Angle 1", angle2: "Angle 2" },
      tb.rows.map((r) => ({ item: String(r.item), qty: String(r.qty), description: r.description, length: f2(r.length), angle1: `${r.angle1}\u00B0`, angle2: `${r.angle2}\u00B0` })), { width, align: { item: "center", qty: "right", length: "right", angle1: "right", angle2: "right" } });
    yy = b[3] + 4; n += tb.rows.length;
  }
  return { box: H.itemsBox(out, from), facts: { rows: n } };
}

/** Draw one mechanical item of a drawing on its page. */
export function drawMechObject(H: PageHelpers, dd: ItemDoc, it: Item, data: MechData, out: PlotItem[], log: string[]): Drawn {
  if (isViewType(it.type)) return drawView(H, dd, it, data, out, log);
  if (it.type === "model_dim") return drawDim(H, dd, it, data, out, log);
  if (["model_bom", "hole_table", "revision_table", "cut_list", "bend_table"].includes(it.type)) return drawTable(H, dd, it, data, out, log);
  return drawAnnotation(H, dd, it, data, out, log);
}

/** The projection symbol (a cone and its end view) beside the title block: third angle, or first. */
export function drawProjectionSymbol(H: PageHelpers, dd: ItemDoc, out: PlotItem[], x: number, y: number): void {
  const third = projectionOf(dd) === "third", w = 0.2;
  // the cone seen from the side, its small end to the left; the end view is on its left in third angle
  const cone = third ? x + 9 : x, circ = third ? x + 3 : x + 12;
  H.line(out, [[cone, y - 1.5], [cone + 6, y - 3], [cone + 6, y + 3], [cone, y + 1.5], [cone, y - 1.5]], w);
  chain(H, out, [cone - 1.5, y], [cone + 7.5, y], 0.1);
  out.push({ k: "circle", x: circ, y, r: 3, w, fill: false, color: H.INK } as PlotItem, { k: "circle", x: circ, y, r: 1.5, w, fill: false, color: H.INK } as PlotItem);
  H.text(out, third ? "THIRD ANGLE" : "FIRST ANGLE", x + 7.5, y + 4.2, 1.5, "center", "top");
}

/** What the title block reads from the model when the drawing does not say it: the name, material, mass, part number. */
export function titleFields(dd: ItemDoc, data: MechData): { title?: string; revision?: string; lines: string[] } {
  const set = dd.items.get("drawing"), ref = set ? modelOf(dd, set) : null, p = ref ? data.props[ref.docId] : undefined;
  if (!p) return { lines: [] };
  const lines: string[] = [];
  if (p.partNumber) lines.push(`Part no: ${p.partNumber}`);
  if (p.material) lines.push(`Material: ${p.material}`);
  if (typeof p.mass === "number" && p.mass > 0) lines.push(`Mass: ${p.mass >= 1 ? p.mass.toFixed(3) + " kg" : (p.mass * 1000).toFixed(p.mass * 1000 >= 100 ? 0 : 1) + " g"}`);
  return { title: p.name, revision: p.revision, lines };
}

/** The scale the title block states: the first base view's of the sheet. */
export function sheetScale(dd: ItemDoc, sheetId: string): number | null {
  for (const it of dd.items.values()) if (it.type === "model_view" && it.sheet === sheetId && typeof it.scale === "number") return it.scale;
  return null;
}
export { along };
