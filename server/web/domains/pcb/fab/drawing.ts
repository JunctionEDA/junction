// fab/drawing.ts — the pages of a drawing document (web/domains/pcb/drawing/format.ts), drawn from the board as it is.
//
// Altium's Draftsman places live board views, tables and dimensions on sheets; this does the same with the
// fabrication writers' own plotting (plot.ts: the layers exactly as the Gerbers and PDFs have them) and KiCad's
// drill model (canvas/drill-model.ts: the drill groups and symbols KiCad's drill map and drill chart use):
//
//   board_view     the board seen from the top or bottom (mirrored, as seen) at a round scale, as a preset of
//                  layers (assembly, fabrication, drill map, silkscreen, copper, outline) or a list of layers
//   detail_view    an area of a board view, enlarged, with a frame and its letter drawn on the view
//   section_view   a cut along a line of a board view: the stack across the board's width, holes and vias cut
//   drill_table    DRILL_CHART_MODEL's groups: symbol, size, plating, span, count
//   layer_stack    BOARD_STACKUP (the board's, or KiCad's default for its layers): a drawing of the stack and a table
//   bom_table      the parts of the board (or of one side), one line per value and footprint
//   notes / text   with the board's facts filled in for ${BOARD_THICKNESS} and the like
//   dimension      between two anchors of the board in a view, the number the board's own distance
//
// The page frame and title block are KiCad's drawing sheet (the board's .kicad_wks, else the built-in one), its
// fields from the drawing's title block over the board's.  Everything is page millimetres.  Pure but for the
// stroke font and drill model of the canvas bundle (KiCadCanvas), as the other writers.
import type { PlotItem, PlotPage, PlotDocument, Viewport } from "./plotter";
import type { BoardModel, Footprint } from "./model";
import { type PlotOptions, PlotLog, padPrims, plotFile, strokeTextPrims } from "./plot";
import { primItems, boardBox } from "./pageplot";
import type { Prim } from "./prims";
import type { Pt } from "../canvas/types";
import { refCompare } from "./parts";
import { type EmbeddedOut, embeddedOut } from "./cavities";
import { kid, kids, str } from "../canvas/sexpr";
import type { Item, ItemDoc, Json } from "../../../shared/itemdoc/itemdoc";
import {
  BOM_COLUMN_TITLES, CAVITY_COLUMN_TITLES, DRILL_COLUMN_TITLES, TABLE_ROW, STACK_COLUMN_TITLES, anchorText, isAnchor, num, objectProblem, objectsOn, pageSize, scaleText, settingsOf, sheetsOf, strOf,
  type Anchor, type SheetItem,
} from "../drawing/format";
import { isMechType } from "../drawing/mech/format";
import type { MechData } from "../drawing/mech/generate";
import { drawMechObject, drawProjectionSymbol, sheetScale, titleFields, type PageHelpers } from "../drawing/mech/render";

const INK = "#000000", FAB = "#1F2937", GREY = "#C9CDD3", LIGHT = "#E3E6EA", FAINT = "#6B7280", ACCENT = "#1D4ED8";
const LAYER_COLORS: Record<string, string> = { "F.Cu": "#C83434", "B.Cu": "#4D7FC4", "F.SilkS": "#3F3F46", "B.SilkS": "#3F3F46", "F.Mask": "#2F8F46", "B.Mask": "#2F8F46", "F.Paste": "#8A8F98", "B.Paste": "#8A8F98",
  "F.Fab": FAB, "B.Fab": FAB, "F.CrtYd": "#9CA3AF", "B.CrtYd": "#9CA3AF", "Edge.Cuts": INK, "Dwgs.User": "#52525B", "Cmts.User": "#1E40AF", "User.Drawings": "#52525B", "User.Comments": "#1E40AF" };
const IN_COLORS = ["#C2A14A", "#7A9A3A", "#9B5DB0", "#3A9A8E", "#B0623A", "#5D6EB0"];
const layerColor = (l: string): string => LAYER_COLORS[l] || (/^In(\d+)\.Cu$/.test(l) ? IN_COLORS[(+(/^In(\d+)/.exec(l) as RegExpExecArray)[1] - 1) % IN_COLORS.length] : "#52525B");

type Box = [number, number, number, number];
const W = globalThis as unknown as { KiCadCanvas?: any };   // eslint-disable-line @typescript-eslint/no-explicit-any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const DMod = (): any => (W.KiCadCanvas && W.KiCadCanvas.drillModel) || null;

// ---------------------------------------------------------------- what the board says

export interface DrawingInfo {
  projectName?: string;
  /** finished thickness and copper finish (fab/index.ts boardSpecs) */
  thickness?: number | null; finish?: string | null;
  /** (setup …) of the board when the document does not carry it */
  setup?: SNode | null;
  date?: string;
  /** the board's file name, for the title block */
  boardName?: string;
}

/** The board facts the notes' variables and the templates use. */
export interface BoardFacts {
  box: Box | null; width: number; height: number; thickness: number; copperLayers: number; finish: string;
  minHole: number | null; holes: number; parts: number; top: number; bottom: number;
  mask: string; silk: string;
}

/** The board as the drill and stackup models read it: the document with its (setup …). */
function boardDoc(m: BoardModel, info: DrawingInfo): KDoc {
  const d = m.doc as KDoc & { setupNode?: SNode | null };
  if (d.setupNode || !info.setup) return d;
  return Object.assign(Object.create(d), { setupNode: info.setup }) as KDoc;
}

/** The board's outline box: Edge.Cuts, else everything. */
export function outlineBox(m: BoardModel): Box | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of plotFile(m, "Edge.Cuts", { plotReference: false, plotValue: false, subtractMaskFromSilk: false }, new PlotLog())) {
    const pts: number[][] = p.k === "seg" ? [[p.x1, p.y1], [p.x2, p.y2]] : p.k === "arc" ? [[p.cx - p.r, p.cy - p.r], [p.cx + p.r, p.cy + p.r]] : p.k === "region" ? p.pts : p.k === "circle" ? [[p.x - p.d / 2, p.y - p.d / 2], [p.x + p.d / 2, p.y + p.d / 2]] : [];
    for (const q of pts) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
  }
  return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : (boardBox(m.doc) as Box | null);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stackupOf(doc: KDoc): any[] { const D = DMod(); try { return D ? D.boardStackup(doc) : []; } catch { return []; } }

export function boardFacts(m: BoardModel, info: DrawingInfo): BoardFacts {
  const box = outlineBox(m);
  const doc = boardDoc(m, info);
  const st = stackupOf(doc);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const stackT = st.reduce((s: number, it: any) => s + (it.kind === "silkscreen" || it.kind === "solderpaste" ? 0 : it.subs.reduce((a: number, b: any) => a + (b.thickness || 0), 0)), 0);
  const genT = (() => { const g = (doc as { generalNode?: SNode | null }).generalNode; const t = g ? kid(g, "thickness") : null; return t && typeof t[1] === "number" ? t[1] : 0; })();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const color = (kind: string): string => { const it = st.find((x: any) => x.kind === kind && x.subs[0] && x.subs[0].color && x.subs[0].color !== "Not specified"); return it ? it.subs[0].color : ""; };
  let minHole: number | null = null, holes = 0;
  for (const v of m.vias) { if (v.drill > 0) { holes++; minHole = minHole === null ? v.drill : Math.min(minHole, v.drill); } }
  for (const fp of m.footprints) for (const p of fp.pads) if (p.drill && p.drill.w > 0) { holes++; const d = Math.min(p.drill.w, p.drill.oval ? p.drill.h : p.drill.w); minHole = minHole === null ? d : Math.min(minHole, d); }
  const parts = m.footprints.filter((f) => !f.boardOnly && f.ref && !f.ref.startsWith("#") && f.pads.length);
  return {
    box, width: box ? box[2] - box[0] : 0, height: box ? box[3] - box[1] : 0,
    thickness: info.thickness || stackT || genT || 1.6, copperLayers: m.copper.length, finish: info.finish || "HASL (lead-free) or ENIG",
    minHole, holes, parts: parts.length, top: parts.filter((f) => f.side !== "B.Cu").length, bottom: parts.filter((f) => f.side === "B.Cu").length,
    mask: color("soldermask") || "Green", silk: color("silkscreen") || "White",
  };
}

const fmt = (v: number, p = 2): string => (+v.toFixed(p)).toFixed(p);
/** A note with its ${VARIABLES} filled in from the board. */
export function expandNote(s: string, f: BoardFacts, title: { title: string; revision: string; date: string }): string {
  const vars: Record<string, string> = {
    BOARD_THICKNESS: fmt(f.thickness), COPPER_LAYERS: String(f.copperLayers), BOARD_WIDTH: fmt(f.width), BOARD_HEIGHT: fmt(f.height), FINISH: f.finish,
    MIN_HOLE: f.minHole === null ? "—" : fmt(f.minHole), HOLE_COUNT: String(f.holes), PART_COUNT: String(f.parts), SOLDER_MASK: f.mask, SILKSCREEN: f.silk,
    TITLE: title.title, REVISION: title.revision || "—", DATE: title.date,
  };
  return s.replace(/\$\{([A-Z_]+)\}/g, (all, k: string) => (k in vars ? vars[k] : all));
}

// ---------------------------------------------------------------- page drawing helpers

function textWidth(s: string, size: number): number {
  const K = W.KiCadCanvas; try { if (K && K.strokeLineWidth) return K.strokeLineWidth(s) * size; } catch { /* fall back */ }
  return s.length * size * 0.82;
}
const ID_VP: Viewport = { offset: [0, 0], scale: 1, mirror: false, pageW: 0 };
function text(out: PlotItem[], s: string, x: number, y: number, size: number, h: "left" | "center" | "right" = "left", v: "top" | "middle" | "bottom" = "top", color = INK, bold = false): void {
  if (!s) return;
  primItems(strokeTextPrims(s, x, y, size, size * (bold ? 0.17 : 0.12), h, v), ID_VP, color, "#FFFFFF", out);
}
const line = (out: PlotItem[], pts: Pt[], w: number, color = INK, closed = false): void => { out.push({ k: "line", pts, w, color, closed }); };
const rect = (out: PlotItem[], b: Box, w: number, color = INK): void => line(out, [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], [b[0], b[1]]], w, color);
const fillRect = (out: PlotItem[], b: Box, color: string): void => { out.push({ k: "fill", polys: [[[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]]], color }); };
const fit = (s: string, width: number, size: number): string => { if (textWidth(s, size) <= width) return s; let t = s; while (t.length > 1 && textWidth(t + "…", size) > width) t = t.slice(0, -1); return t + "…"; };
function arrow(out: PlotItem[], tip: Pt, dir: Pt, len: number, w: number, color = INK): void {
  const n = Math.hypot(dir[0], dir[1]) || 1, ux = dir[0] / n, uy = dir[1] / n, px = -uy, py = ux, hw = len * 0.3;
  out.push({ k: "fill", polys: [[tip, [tip[0] - ux * len + px * hw, tip[1] - uy * len + py * hw], [tip[0] - ux * len - px * hw, tip[1] - uy * len - py * hw]]], color });
  void w;
}
function itemsBox(items: PlotItem[], from = 0): Box | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (x: number, y: number, r: number) => { x0 = Math.min(x0, x - r); y0 = Math.min(y0, y - r); x1 = Math.max(x1, x + r); y1 = Math.max(y1, y + r); };
  for (let i = from; i < items.length; i++) {
    const it = items[i];
    if (it.k === "circle") add(it.x, it.y, it.r + it.w / 2);
    else if (it.k === "line") for (const p of it.pts) add(p[0], p[1], it.w / 2);
    else for (const pl of it.polys) for (const p of pl) add(p[0], p[1], 0);
  }
  return x1 >= x0 ? [x0, y0, x1, y1] : null;
}

interface Column { key: string; title: string; w: number; natural: number; align?: "left" | "right" | "center"; wrap: boolean }
const ROW = TABLE_ROW, FS = 2.2, LINE = 3.1;
/** Split a cell's text into lines of at most `width`: at ", " or spaces, a word longer than the width cut with an ellipsis. */
function wrapText(s: string, width: number, size: number): string[] {
  if (textWidth(s, size) <= width) return [s];
  const parts = s.includes(", ") ? s.split(", ").map((p, i, all) => (i < all.length - 1 ? p + "," : p)) : s.split(/\s+/);
  const out: string[] = []; let cur = "";
  for (const p of parts) { const t = cur ? cur + " " + p : p; if (cur && textWidth(t, size) > width) { out.push(cur); cur = p; } else cur = t; }
  if (cur) out.push(cur);
  return out.map((l) => fit(l, width, size));
}
/**
 * A table: a title row, a heading row and the rows.  Columns are as wide as their text; given `width`, the wide
 * text columns give up or take the difference, and the columns marked `wrap` (references, descriptions) wrap
 * onto more lines instead of being cut.  Returns its box.
 */
function table(out: PlotItem[], x: number, y: number, title: string, keys: string[], titles: Record<string, string>, rows: Record<string, string>[],
  o: { width?: number; graphic?: (key: string, r: number, cell: Box) => void; align?: Record<string, "left" | "right" | "center">; foot?: Record<string, string>; wrap?: string[] } = {}): Box {
  const cols: Column[] = keys.map((k) => {
    const natural = Math.max(textWidth(titles[k] || k, FS) + 3, ...rows.map((r) => textWidth(r[k] || "", FS) + 3), o.foot ? textWidth(o.foot[k] || "", FS) + 3 : 0, 7);
    return { key: k, title: titles[k] || k, w: natural, natural, align: (o.align && o.align[k]) || "left", wrap: !!o.wrap && o.wrap.includes(k) };
  });
  let total = cols.reduce((s, c) => s + c.w, 0);
  if (o.width && total > 0 && Math.abs(o.width - total) > 0.01) {
    const d = o.width - total;
    // narrower: taken from what each column has beyond its heading and 18 mm of its text, the widest giving most,
    // so short columns (a quantity, a value) stay whole and a long footprint name is cut; wider: to the wide columns
    const floor = (c: Column) => Math.max(textWidth(c.title, FS) + 3, Math.min(c.natural, 18), 7);
    const slack = cols.reduce((s, c) => s + Math.max(0, c.w - floor(c)), 0);
    if (d < 0 && slack >= -d) { for (const c of cols) c.w -= (-d) * Math.max(0, c.w - floor(c)) / slack; }
    else {
      let flex = cols.filter((c) => c.natural > 16); if (!flex.length) flex = cols;
      const fw = flex.reduce((s, c) => s + c.w, 0);
      for (const c of flex) c.w = Math.max(7, c.w + d * c.w / fw);
    }
    total = cols.reduce((s, c) => s + c.w, 0);
  } else total = Math.max(total, textWidth(title, 2.6) + 4);
  const all = [...rows, ...(o.foot ? [o.foot] : [])];
  // each row as tall as its most wrapped cell
  const cells = all.map((r) => cols.map((c) => { const s = r[c.key] || ""; return c.wrap ? wrapText(s, c.w - 2.5, FS) : s ? [fit(s, c.w - 2.5, FS)] : []; }));
  const heights = cells.map((cs) => Math.max(ROW, ...cs.map((ls) => (ls.length > 1 ? ROW + (ls.length - 1) * LINE : ROW))));
  const tops: number[] = []; let yy = y + 2 * ROW; for (const hgt of heights) { tops.push(yy); yy += hgt; }
  const b: Box = [x, y, x + total, yy];
  fillRect(out, [x, y, x + total, y + ROW], LIGHT);
  text(out, title, x + 1.5, y + ROW / 2, 2.6, "left", "middle", INK, true);
  let cx = x; const hy = y + ROW;
  cols.forEach((c, ci) => {
    const tx = c.align === "right" ? cx + c.w - 1.5 : c.align === "center" ? cx + c.w / 2 : cx + 1.5;
    text(out, c.title, tx, hy + ROW / 2, FS, c.align || "left", "middle", INK, true);
    all.forEach((r, i) => {
      const ry = tops[i];
      if (o.graphic && i < rows.length) o.graphic(c.key, i, [cx, ry, cx + c.w, ry + heights[i]]);
      const ls = cells[i][ci], foot = !!o.foot && i === rows.length;
      if (ls.length === 1) text(out, ls[0], tx, ry + ROW / 2, FS, c.align || "left", "middle", INK, foot);
      else ls.forEach((l, j) => text(out, l, tx, ry + ROW / 2 + j * LINE, FS, c.align || "left", "middle", INK, foot));
    });
    cx += c.w;
    if (ci < cols.length - 1) line(out, [[cx, hy], [cx, b[3]]], 0.12);
  });
  line(out, [[x, y + ROW], [x + total, y + ROW]], 0.1); line(out, [[x, y + 2 * ROW], [x + total, y + 2 * ROW]], 0.2);
  tops.slice(1).forEach((t, i) => line(out, [[x, t], [x + total, t]], o.foot && i === rows.length - 1 ? 0.2 : 0.1));
  rect(out, b, 0.3);
  return b;
}

// ---------------------------------------------------------------- views: board mm → page mm

interface ViewTf { cx: number; cy: number; k: number; bx: number; by: number; back: boolean; rot: number; area: Box | null }
function toPage(t: ViewTf, x: number, y: number): Pt {
  let dx = x - t.bx, dy = y - t.by;
  if (t.back) dx = -dx;
  const r = ((t.rot % 360) + 360) % 360;
  if (r === 90) [dx, dy] = [dy, -dx]; else if (r === 180) [dx, dy] = [-dx, -dy]; else if (r === 270) [dx, dy] = [-dy, dx];
  return [t.cx + dx * t.k, t.cy + dy * t.k];
}
function viewTf(it: Item, box: Box | null): ViewTf {
  const area = it.type === "detail_view" && Array.isArray(it.area) && it.area.length === 4 ? (it.area as number[]).slice() as Box : null;
  const b = area ? [Math.min(area[0], area[2]), Math.min(area[1], area[3]), Math.max(area[0], area[2]), Math.max(area[1], area[3])] as Box : box;
  return { cx: num(it.x, 100), cy: num(it.y, 100), k: Math.max(0.01, num(it.scale, 1)), bx: b ? (b[0] + b[2]) / 2 : 0, by: b ? (b[1] + b[3]) / 2 : 0, back: it.side === "bottom", rot: num(it.rotation, 0), area: b && area ? b : null };
}
/** Board-frame items (drawn with the identity viewport) moved onto the page through the view. */
function placeItems(src: PlotItem[], t: ViewTf, out: PlotItem[]): void {
  const P = (p: Pt): Pt => toPage(t, p[0], p[1]);
  for (const it of src) {
    if (it.k === "line") out.push({ k: "line", pts: it.pts.map(P), w: it.w * t.k, color: it.color, closed: it.closed });
    else if (it.k === "fill") out.push({ k: "fill", polys: it.polys.map((pl) => pl.map(P)), color: it.color, evenOdd: it.evenOdd });
    else { const q = P([it.x, it.y]); out.push({ k: "circle", x: q[0], y: q[1], r: it.r * t.k, w: it.w * t.k, fill: it.fill, color: it.color }); }
  }
}

// clipping to a detail view's area (board frame)
function clipSeg(a: Pt, b: Pt, c: Box): [Pt, Pt] | null {
  let t0 = 0, t1 = 1; const dx = b[0] - a[0], dy = b[1] - a[1];
  const p = [-dx, dx, -dy, dy], q = [a[0] - c[0], c[2] - a[0], a[1] - c[1], c[3] - a[1]];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) { if (q[i] < 0) return null; continue; }
    const r = q[i] / p[i];
    if (p[i] < 0) { if (r > t1) return null; if (r > t0) t0 = r; } else { if (r < t0) return null; if (r < t1) t1 = r; }
  }
  return [[a[0] + t0 * dx, a[1] + t0 * dy], [a[0] + t1 * dx, a[1] + t1 * dy]];
}
function clipPoly(pts: Pt[], c: Box): Pt[] {
  let out = pts;
  const edges: [(p: Pt) => boolean, (a: Pt, b: Pt) => Pt][] = [
    [(p) => p[0] >= c[0], (a, b) => [c[0], a[1] + (b[1] - a[1]) * (c[0] - a[0]) / (b[0] - a[0])]],
    [(p) => p[0] <= c[2], (a, b) => [c[2], a[1] + (b[1] - a[1]) * (c[2] - a[0]) / (b[0] - a[0])]],
    [(p) => p[1] >= c[1], (a, b) => [a[0] + (b[0] - a[0]) * (c[1] - a[1]) / (b[1] - a[1]), c[1]]],
    [(p) => p[1] <= c[3], (a, b) => [a[0] + (b[0] - a[0]) * (c[3] - a[1]) / (b[1] - a[1]), c[3]]],
  ];
  for (const [inside, cut] of edges) {
    const res: Pt[] = [];
    for (let i = 0; i < out.length; i++) {
      const a = out[i], b = out[(i + 1) % out.length];
      const ia = inside(a), ib = inside(b);
      if (ia) res.push(a);
      if (ia !== ib) res.push(cut(a, b));
    }
    out = res; if (!out.length) break;
  }
  return out;
}
function clipItems(src: PlotItem[], c: Box): PlotItem[] {
  const out: PlotItem[] = [];
  for (const it of src) {
    if (it.k === "circle") { if (it.x + it.r >= c[0] && it.x - it.r <= c[2] && it.y + it.r >= c[1] && it.y - it.r <= c[3]) out.push(it); continue; }
    if (it.k === "fill") { const polys = it.polys.map((p) => clipPoly(p, c)).filter((p) => p.length >= 3); if (polys.length) out.push({ ...it, polys }); continue; }
    let run: Pt[] = [];
    const flush = () => { if (run.length >= 2) out.push({ k: "line", pts: run, w: it.w, color: it.color }); run = []; };
    const pts = it.closed ? [...it.pts, it.pts[0]] : it.pts;
    if (pts.length === 1) { const p = pts[0]; if (p[0] >= c[0] && p[0] <= c[2] && p[1] >= c[1] && p[1] <= c[3]) out.push(it); continue; }
    for (let i = 0; i + 1 < pts.length; i++) {
      const s = clipSeg(pts[i], pts[i + 1], c);
      if (!s) { flush(); continue; }
      if (!run.length) run.push(s[0]); else { const l = run[run.length - 1]; if (Math.hypot(l[0] - s[0][0], l[1] - s[0][1]) > 1e-9) { flush(); run.push(s[0]); } }
      run.push(s[1]);
      if (s[1] !== pts[i + 1] && (s[1][0] !== pts[i + 1][0] || s[1][1] !== pts[i + 1][1])) flush();
    }
    flush();
  }
  return out;
}

/** Whether a footprint draws its reference on its own Fab layer (assembly.ts does the same). */
function fabReference(fp: Footprint): boolean {
  const fab = fp.side === "B.Cu" ? "B.Fab" : "F.Fab";
  for (const t of [...kids(fp.node, "property"), ...kids(fp.node, "fp_text")]) {
    const l = kid(t, "layer"); if (!l || str(l[1]) !== fab) continue;
    const hide = kid(t, "hide"); if (hide && str(hide[1]) !== "no") continue;
    if (t.includes("hide")) continue;
    const name = str(t[1]); const val = str(t[2]);
    if (name === "Reference" || name === "reference" || /\$\{REFERENCE\}/.test(val)) return true;
  }
  return false;
}

/** The drill symbol at each hole of the board, board frame (KiCad's drill map, pcb_drill_map.cpp). */
function drillSymbolItems(m: BoardModel, doc: KDoc, k: number, out: PlotItem[], log: string[]): number {
  const D = DMod();
  if (!D) { log.push("The drill model is not loaded: holes are drawn as circles."); for (const v of m.vias) out.push({ k: "circle", x: v.x, y: v.y, r: v.drill / 2, w: 0.1 / k, fill: false, color: INK }); return m.vias.length; }
  let cache;
  try { cache = D.drillSymbolCache(doc); } catch (e) { log.push(`The drill symbols could not be worked out (${e instanceof Error ? e.message : String(e)}).`); return 0; }
  const size = Math.max(0.8, cache.profile.size || 1.5), pen = Math.max(0.1, cache.profile.width || 0.15);
  const r = size / 2 / k, w = pen / k; let n = 0;
  for (const list of cache.byItem.values()) for (const e of list) {
    const x = e.pos[0] / 1e6, y = e.pos[1] / 1e6; n++;
    const a = e.symbol;
    if (a.mode === "shape") {
      for (const p of D.markerParts(x, y, r, a.shape)) {
        if (p.k === "circle") out.push({ k: "circle", x, y, r: p.r, w, fill: false, color: INK });
        else out.push({ k: "line", pts: p.pts, w, color: INK });
      }
    } else {
      const s = a.mode === "letter" ? a.letter : (e.diameter / 1e6).toFixed(2);
      const sz = a.mode === "letter" ? size / k : size * 0.6 / k;
      const items: PlotItem[] = []; primItems(strokeTextPrims(s, x, y, sz, sz * 0.15, "center", "middle"), ID_VP, INK, "#FFFFFF", items); out.push(...items);
    }
  }
  return n;
}

interface Drawn { box: Box | null; facts?: Record<string, Json> }
const OPT: PlotOptions = { plotReference: false, plotValue: false, subtractMaskFromSilk: false };

/** A board view or detail view. */
function drawView(it: Item, m: BoardModel, doc: KDoc, facts: BoardFacts, out: PlotItem[], log: string[], plog: PlotLog): Drawn {
  const t = viewTf(it, facts.box);
  const side = it.side === "bottom" ? "B" : "F", cu = side + ".Cu";
  const preset = strOf(it.preset, "assembly");
  const src: PlotItem[] = [];
  const layer = (l: string, color: string, o: PlotOptions = OPT) => { if (m.doc.layers && m.doc.layers.size && !m.doc.layers.has(l)) return; primItems(plotFile(m, l, o, plog), ID_VP, color, "#FFFFFF", src); };
  const pads = (color: string) => {
    const prims: Prim[] = [];
    for (const fp of m.footprints) for (const pad of fp.pads) if (pad.layers.has(cu) || pad.type === "thru_hole") padPrims(pad, cu, m, prims);
    primItems(prims, ID_VP, color, "#FFFFFF", src);
  };
  if (preset === "assembly") {
    pads(GREY);
    const f0 = src.length;
    layer(side + ".Fab", FAB, { plotReference: true, plotValue: it.values === true, subtractMaskFromSilk: false, crossoutDnpOnFab: true });
    // a Fab outline drawn with a stroke wider than a part (some vendor footprints carry 3 mm lines) would blot the
    // parts around it out: such lines are drawn at a normal outline width
    for (let i = f0; i < src.length; i++) { const p = src[i]; if (p.k === "line" && p.w > 0.5) p.w = 0.1; }
    for (const fp of m.footprints) {
      if (fp.side !== cu || !fp.ref || fp.boardOnly || !fp.pads.length || fabReference(fp)) continue;
      const b = fp.item && (fp.item.bbox as number[] | null); if (!b) continue;
      const w = (b[2] - b[0]) * 0.8, hgt = (b[3] - b[1]) * 0.6;
      const sz = Math.max(0.35, Math.min(1.5, hgt, w / Math.max(1, fp.ref.length * 0.85)));
      const prims = strokeTextPrims(fp.ref, fp.x, fp.y, sz, sz * 0.15, "center", "middle");
      if (side === "B") for (const p of prims) if (p.k === "seg") { p.x1 = 2 * fp.x - p.x1; p.x2 = 2 * fp.x - p.x2; }
      primItems(prims, ID_VP, FAB, "#FFFFFF", src);
    }
  } else if (preset === "fabrication") { layer(cu, LIGHT); drillSymbolItems(m, doc, t.k, src, log); }
  else if (preset === "drill_map") drillSymbolItems(m, doc, t.k, src, log);
  else if (preset === "silkscreen") { pads(GREY); layer(side + ".SilkS", INK, { plotReference: true, plotValue: true, subtractMaskFromSilk: false }); }
  else if (preset === "copper") layer(cu, layerColor(cu));
  else if (preset === "custom") {
    const ls = Array.isArray(it.layers) ? (it.layers as Json[]).map((x) => strOf(x)).filter(Boolean) : [cu];
    const mono = it.mono === true;
    for (const l of ls) { if (l === "drill_symbols") drillSymbolItems(m, doc, t.k, src, log); else layer(l, mono ? INK : layerColor(l), { plotReference: true, plotValue: true, subtractMaskFromSilk: false }); }
  }
  layer("Edge.Cuts", INK);
  const from = out.length;
  placeItems(t.area ? clipItems(src, t.area) : src, t, out);
  if (t.area) {
    const a = toPage(t, t.area[0], t.area[1]), b = toPage(t, t.area[2], t.area[3]);
    rect(out, [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])], 0.35);
  }
  let box = itemsBox(out, from) || [t.cx - 10, t.cy - 10, t.cx + 10, t.cy + 10];
  // the label under the view
  const label = strOf(it.label) || (it.type === "detail_view" ? `DETAIL ${strOf(it.letter, "?")}` : "");
  const scaleNote = it.showScale !== false ? `SCALE ${scaleText(t.k)}` : "";
  if (label || scaleNote) {
    const y = box[3] + 4;
    if (label) text(out, label, (box[0] + box[2]) / 2, y, 3, "center", "top", INK, true);
    if (scaleNote) text(out, scaleNote, (box[0] + box[2]) / 2, y + (label ? 4.4 : 0), 2.2, "center", "top", FAINT);
    box = [box[0], box[1], box[2], y + (label ? 4.4 : 0) + (scaleNote ? 2.6 : 0)];
  }
  return { box, facts: { scale: t.k, side: it.side === "bottom" ? "bottom" : "top", preset, ...(t.area ? { area: t.area } : {}) } };
}

/** A detail view's callout on its board view: the area's frame and the letter. */
function drawCallout(view: Item, det: Item, facts: BoardFacts, out: PlotItem[]): void {
  const t = viewTf(view, facts.box), a = det.area as number[];
  if (!Array.isArray(a) || a.length !== 4) return;
  const p = toPage(t, a[0], a[1]), q = toPage(t, a[2], a[3]);
  const b: Box = [Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.max(p[0], q[0]), Math.max(p[1], q[1])];
  // a dashed frame (as dashes), and the letter in a circle at its top right
  const dash = (x0: number, y0: number, x1: number, y1: number) => { const L = Math.hypot(x1 - x0, y1 - y0), n = Math.max(1, Math.floor(L / 2)); for (let i = 0; i < n; i += 2) { const s = i / n, e = Math.min(1, (i + 1) / n); line(out, [[x0 + (x1 - x0) * s, y0 + (y1 - y0) * s], [x0 + (x1 - x0) * e, y0 + (y1 - y0) * e]], 0.3, ACCENT); } };
  dash(b[0], b[1], b[2], b[1]); dash(b[2], b[1], b[2], b[3]); dash(b[2], b[3], b[0], b[3]); dash(b[0], b[3], b[0], b[1]);
  out.push({ k: "circle", x: b[2] + 2.6, y: b[1] - 2.6, r: 2.4, w: 0.3, fill: false, color: ACCENT });
  text(out, strOf(det.letter, "?"), b[2] + 2.6, b[1] - 2.6, 2.6, "center", "middle", ACCENT, true);
}

/** A section view's cut line on its board view. */
function drawCutLine(view: Item, sec: Item, facts: BoardFacts, out: PlotItem[]): void {
  if (!facts.box) return;
  const t = viewTf(view, facts.box), at = num(sec.at, 0), bx = facts.box, ext = 4 / t.k;
  const horiz = sec.axis !== "y";
  const a = horiz ? toPage(t, bx[0] - ext, at) : toPage(t, at, bx[1] - ext), b = horiz ? toPage(t, bx[2] + ext, at) : toPage(t, at, bx[3] + ext);
  const L = Math.hypot(b[0] - a[0], b[1] - a[1]), ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L;
  // chain line: long dash, short dash
  for (let s = 0; s < L; s += 9) { const e = Math.min(L, s + 6); line(out, [[a[0] + ux * s, a[1] + uy * s], [a[0] + ux * e, a[1] + uy * e]], 0.3, ACCENT); const d0 = s + 7, d1 = Math.min(L, s + 8); if (d0 < L) line(out, [[a[0] + ux * d0, a[1] + uy * d0], [a[0] + ux * d1, a[1] + uy * d1]], 0.3, ACCENT); }
  // viewing arrows at both ends, pointing the way the section is seen (towards +y of the board for a cut along x)
  const n: Pt = [-uy, ux];
  for (const e of [a, b]) {
    const tail: Pt = [e[0] + n[0] * 5, e[1] + n[1] * 5];
    line(out, [e, tail], 0.35, ACCENT);
    arrow(out, tail, n, 1.8, 0.3, ACCENT);
    text(out, strOf(sec.letter, "?"), e[0] - n[0] * 2.5, e[1] - n[1] * 2.5, 3, "center", "middle", ACCENT, true);
  }
}

/** The stack along a cut: where the board is on the line, and what holes and vias it cuts. */
function drawSection(it: Item, m: BoardModel, doc: KDoc, facts: BoardFacts, out: PlotItem[]): Drawn {
  const k = Math.max(0.05, num(it.scale, 4)), ex = Math.max(1, num(it.exaggerate, 1));
  const x0 = num(it.x, 20), y0 = num(it.y, 20);
  const horiz = it.axis !== "y", at = num(it.at, 0);
  if (!facts.box) { text(out, "The board has no outline to cut.", x0, y0, 2.5, "left", "top", FAINT); return { box: [x0, y0, x0 + 60, y0 + 4] }; }
  const bx = facts.box, from = horiz ? bx[0] : bx[1], to = horiz ? bx[2] : bx[3];
  // where the outline crosses the cut: Edge.Cuts segments, arcs flattened
  const xs: number[] = [];
  const edgeItems: PlotItem[] = []; primItems(plotFile(m, "Edge.Cuts", OPT, new PlotLog()), ID_VP, INK, "#FFFFFF", edgeItems);
  for (const e of edgeItems) {
    if (e.k === "line") for (let i = 0; i + 1 < e.pts.length; i++) {
      const [p, q] = [e.pts[i], e.pts[i + 1]]; const pa = horiz ? p[1] : p[0], qa = horiz ? q[1] : q[0];
      if ((pa - at) * (qa - at) < 0 || (pa === at && qa !== at)) { const s = (at - pa) / (qa - pa); xs.push(horiz ? p[0] + s * (q[0] - p[0]) : p[1] + s * (q[1] - p[1])); }
    } else if (e.k === "circle") { const c = horiz ? e.y : e.x, d = Math.abs(c - at); if (d < e.r) { const h = Math.sqrt(e.r * e.r - d * d), cc = horiz ? e.x : e.y; xs.push(cc - h, cc + h); } }
  }
  xs.sort((a, b) => a - b);
  let spans: [number, number][] = [];
  for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > 1e-6) spans.push([xs[i], xs[i + 1]]);
  if (!spans.length) spans = [[from, to]];
  // the stack, top down; silk and paste are drawn thin
  const st = stackupOf(doc).filter((s: { kind: string }) => s.kind !== "solderpaste" && s.kind !== "silkscreen");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const bands = st.map((s: any) => ({ kind: s.kind as string, t: s.subs.reduce((a: number, b: { thickness: number }) => a + (b.thickness || 0), 0) || (s.kind === "silkscreen" ? 0.01 : 0) }));
  const total = bands.reduce((a: number, b: { t: number }) => a + b.t, 0) || facts.thickness;
  const hPage = total * k * ex;
  const colorOf = (kind: string) => (kind === "copper" ? "#C8892E" : kind === "dielectric" ? "#D8DFC4" : kind === "soldermask" ? "#3E8E4E" : kind === "silkscreen" ? "#F4F4F5" : "#C9CDD3");
  const px = (v: number) => x0 + (v - from) * k;
  const top = y0 + 8;
  text(out, strOf(it.label) || `SECTION ${strOf(it.letter, "?")}-${strOf(it.letter, "?")}`, x0, y0, 3, "left", "top", INK, true);
  text(out, `SCALE ${scaleText(k)}${ex > 1 ? `, THICKNESS ×${+ex.toFixed(1)}` : ""}`, x0, y0 + 4, 2.2, "left", "top", FAINT);
  // holes and vias on the line
  const cuts: { c: number; d: number; plated: boolean }[] = [];
  for (const v of m.vias) { const o = horiz ? v.y : v.x; if (v.drill > 0 && Math.abs(o - at) < v.drill / 2) cuts.push({ c: horiz ? v.x : v.y, d: 2 * Math.sqrt((v.drill / 2) ** 2 - (o - at) ** 2), plated: true }); }
  for (const fp of m.footprints) for (const p of fp.pads) {
    if (!p.drill || !(p.drill.w > 0)) continue;
    const r = Math.min(p.drill.w, p.drill.oval ? p.drill.h : p.drill.w) / 2, o = horiz ? p.y : p.x;
    if (Math.abs(o - at) < r) cuts.push({ c: horiz ? p.x : p.y, d: 2 * Math.sqrt(r * r - (o - at) ** 2), plated: p.type !== "np_thru_hole" });
  }
  for (const [s0, s1] of spans) {
    // solid runs between the holes
    const holes = cuts.filter((c) => c.c > s0 && c.c < s1).sort((a, b) => a.c - b.c);
    const runs: [number, number][] = []; let cur = s0;
    for (const h of holes) { if (h.c - h.d / 2 > cur) runs.push([cur, h.c - h.d / 2]); cur = Math.max(cur, h.c + h.d / 2); }
    if (cur < s1) runs.push([cur, s1]);
    for (const [r0, r1] of runs) {
      let y = top;
      for (const b of bands) { const h = Math.max(b.kind === "copper" ? 0.25 : 0.12, b.t * k * ex * (hPage > 0 ? 1 : 0)); fillRect(out, [px(r0), y, px(r1), y + h], colorOf(b.kind)); y += h; }
      rect(out, [px(r0), top, px(r1), y], 0.2);
    }
    for (const h of holes) if (h.plated) { const yb = top + bands.reduce((a: number, b: { kind: string; t: number }) => a + Math.max(b.kind === "copper" ? 0.25 : 0.12, b.t * k * ex), 0); for (const e of [h.c - h.d / 2, h.c + h.d / 2]) line(out, [[px(e), top], [px(e), yb]], 0.45, "#C8892E"); }
  }
  const yb = top + bands.reduce((a: number, b: { kind: string; t: number }) => a + Math.max(b.kind === "copper" ? 0.25 : 0.12, b.t * k * ex), 0);
  // the overall thickness, dimensioned at the right
  const xr = px(spans[spans.length - 1][1]) + 4;
  line(out, [[xr - 2, top], [xr + 2, top]], 0.15); line(out, [[xr - 2, yb], [xr + 2, yb]], 0.15); line(out, [[xr, top], [xr, yb]], 0.18);
  if (yb - top > 3) { arrow(out, [xr, top], [0, -1], 1.2, 0.15); arrow(out, [xr, yb], [0, 1], 1.2, 0.15); }
  text(out, `${fmt(total)} mm`, xr + 2.5, (top + yb) / 2, 2.2, "left", "middle");
  const box: Box = [x0, y0, Math.max(xr + 2.5 + textWidth(`${fmt(total)} mm`, 2.2), x0 + textWidth("SECTION A-A", 3)), yb];
  return { box, facts: { cut_mm: spans.reduce((a, s) => a + s[1] - s[0], 0), holes_cut: cuts.length, thickness_mm: +total.toFixed(4) } };
}

/** The cavity table: each cavity of the board (fab/cavities.ts) with its layers, depth and parts. */
function drawCavityTable(it: Item, doc: KDoc, out: PlotItem[]): Drawn {
  const x = num(it.x, 20), y = num(it.y, 20);
  let m: EmbeddedOut | null = null; try { m = embeddedOut(doc as never); } catch { m = null; }
  const f3 = (v: number): string => String(Math.round(v * 1000) / 1000);
  const rows = (m ? m.cavities : []).map((c, i) => ({
    cavity: `CAV${i + 1}`, layers: `${c.spec.floor} to ${c.spec.ceiling}`, opens: c.spec.open ? (c.side === "bottom" ? "Bottom" : "Top") : "Closed",
    depth: c.depth && c.depth.mill !== null ? `${f3(c.depth.mill)} mm` : "-", room: c.depth ? `${f3(c.depth.height)} mm` : "?",
    dielectric: c.depth ? c.depth.dielectrics.join(", ") : "", area: `${f3(c.area)} mm²`, parts: c.parts.join(", ") || "-",
  }));
  const cols = Array.isArray(it.columns) ? (it.columns as unknown[]).map(String).filter((k) => k in CAVITY_COLUMN_TITLES) : ["cavity", "layers", "opens", "depth", "room", "parts"];
  if (!rows.length) rows.push({ cavity: "", layers: "No cavities", opens: "", depth: "", room: "", dielectric: "", area: "", parts: "" });
  const b = table(out, x, y, strOf(it.title, "CAVITY TABLE"), cols, CAVITY_COLUMN_TITLES, rows, { width: typeof it.w === "number" ? it.w : undefined, wrap: ["parts"], align: { depth: "right", room: "right", area: "right" } });
  return { box: b };
}

function drawDrillTable(it: Item, m: BoardModel, doc: KDoc, out: PlotItem[], log: string[]): Drawn {
  const D = DMod(); const x = num(it.x, 20), y = num(it.y, 20);
  if (!D) { log.push("The drill model is not loaded: no drill table."); return { box: [x, y, x + 40, y + 5] }; }
  const inch = it.units === "inch";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let groups: any[] = [];
  try {
    const p = D.boardProfile(doc); groups = D.buildChartModel(doc, p, D.enumerateDrillSpans(doc)).groups;
    const cache = D.drillSymbolCache(doc); for (const g of groups) { const s = cache.byGroup.get(g.key); if (s) g.symbol = s; }
  } catch (e) { log.push(`The drill table could not be built (${e instanceof Error ? e.message : String(e)}).`); }
  const u = (nm: number) => (inch ? (nm / 25.4e6).toFixed(4) : (nm / 1e6).toFixed(3));
  const rows = groups.map((g) => ({
    symbol: g.symbol && g.symbol.mode === "letter" ? g.symbol.letter : g.symbol && g.symbol.mode === "size_text" ? (g.diameter / 1e6).toFixed(2) : "",
    size: g.isSlot ? `${u(g.sizeXY[0])} × ${u(g.sizeXY[1])}` : u(g.diameter), plated: g.notPlated ? "NPTH" : "PTH", span: `${g.top}–${g.bottom}`,
    count: String(g.sites.length), slots: g.slots ? String(g.slots) : "",
  }));
  const keys = ["symbol", "size", "plated", "span", "count", ...(groups.some((g) => g.slots) ? ["slots"] : [])];
  const titles = { ...DRILL_COLUMN_TITLES, size: inch ? "Diameter (in)" : "Diameter (mm)" };
  const sites = groups.reduce((a, g) => a + g.sites.length, 0);
  const symbols = it.symbols !== false;
  const b = table(out, x, y, strOf(it.title, "DRILL TABLE"), keys, titles, rows, {
    align: { count: "right", slots: "right", size: "right", symbol: "center" }, foot: { symbol: "", size: "Total", count: String(sites) },
    width: typeof it.w === "number" ? it.w : undefined,
    graphic: (key, r, cell) => {
      if (!symbols || key !== "symbol") return; const g = groups[r]; if (!g || !g.symbol || g.symbol.mode !== "shape") return;
      const cx = (cell[0] + cell[2]) / 2, cy = (cell[1] + cell[3]) / 2, rr = ROW * 0.32;
      for (const p of D.markerParts(cx, cy, rr, g.symbol.shape)) { if (p.k === "circle") out.push({ k: "circle", x: cx, y: cy, r: p.r, w: 0.15, fill: false, color: INK }); else line(out, p.pts, 0.15); }
    },
  });
  return { box: b, facts: { groups: groups.length, holes: sites } };
}

function drawStack(it: Item, doc: KDoc, facts: BoardFacts, out: PlotItem[]): Drawn {
  const x = num(it.x, 20), y = num(it.y, 20);
  const st = stackupOf(doc);
  const cols = Array.isArray(it.columns) && it.columns.length ? (it.columns as Json[]).map((c) => strOf(c)).filter((c) => c in STACK_COLUMN_TITLES) : ["layer", "type", "material", "thickness", "epsilon_r"];
  const name = (s: { layer: string | null; kind: string; dielIndex: number }) => (s.layer ? ((doc.layers.get(s.layer) as { userName?: string } | undefined)?.userName || s.layer) : `Dielectric ${s.dielIndex}`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = st.map((s: any) => {
    const t = s.subs.reduce((a: number, b: { thickness: number }) => a + (b.thickness || 0), 0), sub = s.subs[0] || {};
    const kindName: Record<string, string> = { copper: "Copper", soldermask: "Solder mask", silkscreen: "Silkscreen", solderpaste: "Paste" };
    return { layer: name(s), type: s.kind === "dielectric" ? (s.typeName === "core" ? "Core" : s.typeName === "prepreg" ? "Prepreg" : s.typeName) : kindName[s.kind] || s.typeName,
      material: s.kind === "copper" ? "" : sub.material && sub.material !== "Not specified" ? sub.material : "", thickness: t ? fmt(t, 4) : "",
      epsilon_r: s.kind === "dielectric" || s.kind === "soldermask" ? String(+(+sub.epsilonR || 0).toFixed(2)) : "", loss_tangent: s.kind === "dielectric" ? String(+(+sub.lossTangent || 0).toFixed(4)) : "",
      color: sub.color && sub.color !== "Not specified" ? sub.color : "", _kind: s.kind };
  });
  const graphic = it.graphic !== false;
  const gw = graphic ? 14 : 0;
  const colorOf = (kind: string) => (kind === "copper" ? "#C8892E" : kind === "dielectric" ? "#D8DFC4" : kind === "soldermask" ? "#3E8E4E" : kind === "silkscreen" ? "#FFFFFF" : "#C9CDD3");
  const b = table(out, x + gw, y, strOf(it.title, "LAYER STACK"), cols, { ...STACK_COLUMN_TITLES, thickness: "Thickness (mm)" }, rows, {
    foot: { [cols[0]]: "Finished thickness", thickness: fmt(facts.thickness, 3) }, align: { thickness: "right", epsilon_r: "right", loss_tangent: "right" },
    width: typeof it.w === "number" ? it.w - gw : undefined,
  });
  if (graphic) {
    // the stack beside its rows: one band per row, the copper thicker so it shows
    rows.forEach((r: { _kind: string }, i: number) => {
      const ry = y + ROW * (2 + i), inset = r._kind === "copper" ? 1.2 : r._kind === "dielectric" ? 0.4 : 1.6;
      fillRect(out, [x + 1, ry + inset, x + gw - 2, ry + ROW - inset], colorOf(r._kind));
      rect(out, [x + 1, ry + inset, x + gw - 2, ry + ROW - inset], 0.1, FAINT);
    });
  }
  return { box: [x, b[1], b[2], b[3]], facts: { layers: rows.length, thickness_mm: +facts.thickness.toFixed(4) } };
}

/** One line of the BOM per value, footprint and part number. */
export interface BomLine { qty: number; refs: string[]; value: string; footprint: string; mpn: string; manufacturer: string; description: string; side: string; dnp: boolean }
export function bomLines(m: BoardModel, side: "all" | "top" | "bottom"): BomLine[] {
  const by = new Map<string, BomLine>();
  const prop = (fp: Footprint, ...names: string[]) => { for (const n of names) for (const [k, v] of fp.props) if (k.toLowerCase() === n.toLowerCase() && v && v !== "~") return v; return ""; };
  for (const fp of m.footprints) {
    if (fp.boardOnly || fp.excludeFromBom || !fp.ref || fp.ref.startsWith("#")) continue;
    const s = fp.side === "B.Cu" ? "bottom" : "top"; if (side !== "all" && s !== side) continue;
    const mpn = prop(fp, "MPN", "Manufacturer Part Number", "Part Number", "LCSC Part #", "LCSC"), mfr = prop(fp, "Manufacturer", "MFR"), desc = prop(fp, "Description", "ki_description");
    const key = [fp.value, fp.name, mpn, fp.dnp ? 1 : 0, side === "all" ? "" : s].join("\u0000");
    let l = by.get(key); if (!l) { l = { qty: 0, refs: [], value: fp.value, footprint: fp.name, mpn, manufacturer: mfr, description: desc, side: s, dnp: fp.dnp }; by.set(key, l); }
    l.qty++; l.refs.push(fp.ref); if (l.side !== s) l.side = "both";
  }
  const out = [...by.values()]; for (const l of out) l.refs.sort(refCompare);
  return out.sort((a, b) => refCompare(a.refs[0], b.refs[0]));
}
/** References as ranges: R1-R4, R7. */
export function refRanges(refs: string[]): string {
  const out: string[] = []; let i = 0;
  while (i < refs.length) {
    const m0 = /^(.*?)(\d+)$/.exec(refs[i]); let j = i;
    if (m0) while (j + 1 < refs.length) { const m1 = /^(.*?)(\d+)$/.exec(refs[j + 1]); if (!m1 || m1[1] !== m0[1] || +m1[2] !== +m0[2] + (j + 1 - i)) break; j++; }
    out.push(j - i >= 2 ? `${refs[i]}-${refs[j]}` : refs.slice(i, j + 1).join(", ")); i = j + 1;
  }
  return out.join(", ");
}
function drawBom(it: Item, m: BoardModel, out: PlotItem[]): Drawn {
  const x = num(it.x, 20), y = num(it.y, 20);
  const side = it.side === "top" || it.side === "bottom" ? it.side : "all";
  const lines = bomLines(m, side);
  const cols = Array.isArray(it.columns) && it.columns.length ? (it.columns as Json[]).map((c) => strOf(c)).filter((c) => c in BOM_COLUMN_TITLES) : ["item", "qty", "refs", "value", "footprint"];
  const max = num(it.maxRows, 0), start = Math.max(0, Math.floor(num(it.startRow, 0)));
  const shown = lines.slice(start, max > 0 ? start + max : undefined);
  const rows = shown.map((l, i) => ({ item: String(start + i + 1), qty: String(l.qty), refs: refRanges(l.refs), value: (l.dnp ? "DNP " : "") + l.value, footprint: l.footprint, mpn: l.mpn, manufacturer: l.manufacturer, description: l.description, side: l.side }));
  const title = strOf(it.title, side === "all" ? "BILL OF MATERIALS" : `${side.toUpperCase()} SIDE PARTS`);
  const parts = lines.reduce((a, l) => a + l.qty, 0);
  const b = table(out, x, y, title, cols, BOM_COLUMN_TITLES, rows, { width: typeof it.w === "number" ? it.w : undefined, align: { qty: "right", item: "right" }, wrap: ["refs", "description", "value"],
    foot: { [cols.includes("qty") ? "qty" : cols[0]]: String(parts), [cols.find((c) => c !== "qty" && c !== "item") || cols[0]]: start + shown.length < lines.length ? `Total; continued (lines ${start + shown.length + 1}-${lines.length})` : start > 0 ? `Total (lines ${start + 1}-${lines.length} here)` : "Total" } });
  return { box: b, facts: { lines: lines.length, parts } };
}

function drawNotes(it: Item, facts: BoardFacts, tb: { title: string; revision: string; date: string }, out: PlotItem[]): Drawn {
  const x = num(it.x, 20), y = num(it.y, 20), w = Math.max(30, num(it.w, 120)), size = num(it.size, 2.3);
  const lines = Array.isArray(it.lines) ? (it.lines as Json[]).map((l) => strOf(l)) : [];
  let yy = y;
  const title = strOf(it.title, "NOTES");
  if (title) { text(out, title, x, yy, 3, "left", "top", INK, true); yy += 5.2; }
  const numbered = it.numbered !== false;
  lines.forEach((raw, i) => {
    const s = expandNote(raw, facts, tb);
    const lead = numbered ? `${i + 1}.` : "•", ind = numbered ? 5 : 3.5;
    text(out, lead, x, yy, size);
    // wrap on spaces to the width
    const words = s.split(/\s+/).filter(Boolean); let cur = "";
    const flush = () => { if (!cur) return; text(out, cur, x + ind, yy, size); yy += size * 1.55; cur = ""; };
    for (const wd of words) { const t = cur ? cur + " " + wd : wd; if (textWidth(t, size) > w - ind && cur) { flush(); cur = wd; } else cur = t; }
    flush(); if (!words.length) yy += size * 1.55;
    yy += size * 0.35;
  });
  return { box: [x, y, x + w, Math.max(yy, y + 4)], facts: { lines: lines.length } };
}

/** An anchor's point on the board. */
export function anchorPoint(a: Anchor, m: BoardModel, box: Box | null): { p: Pt | null; why?: string } {
  if ("corner" in a || "edge" in a) {
    if (!box) return { p: null, why: "the board has no outline" };
    const [x0, y0, x1, y1] = box, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    if ("corner" in a) return { p: a.corner === "top_left" ? [x0, y0] : a.corner === "top_right" ? [x1, y0] : a.corner === "bottom_left" ? [x0, y1] : [x1, y1] };
    return { p: a.edge === "left" ? [x0, cy] : a.edge === "right" ? [x1, cy] : a.edge === "top" ? [cx, y0] : [cx, y1] };
  }
  if ("ref" in a) {
    const fp = m.footprints.find((f) => f.ref === a.ref);
    if (!fp) return { p: null, why: `there is no part ${a.ref} on the board` };
    if (a.pad === undefined || a.pad === "") return { p: [fp.x, fp.y] };
    const pad = fp.pads.find((p) => p.number === String(a.pad));
    return pad ? { p: [pad.x, pad.y] } : { p: null, why: `${a.ref} has no pad ${a.pad}` };
  }
  return { p: [a.at[0], a.at[1]] };
}

function drawDimension(it: Item, view: Item, m: BoardModel, facts: BoardFacts, out: PlotItem[], log: string[]): Drawn {
  const t = viewTf(view, facts.box);
  if (!isAnchor(it.a) || !isAnchor(it.b)) return { box: null };
  const A = anchorPoint(it.a as Anchor, m, facts.box), B = anchorPoint(it.b as Anchor, m, facts.box);
  if (!A.p || !B.p) { log.push(`${strOf(it.name, "A dimension")} is not drawn: ${A.why || B.why}.`); return { box: null, facts: { error: (A.why || B.why) as string } }; }
  const dir = it.direction === "vertical" ? "vertical" : it.direction === "aligned" ? "aligned" : "horizontal";
  const pa = toPage(t, A.p[0], A.p[1]), pb = toPage(t, B.p[0], B.p[1]);
  // the measured distance is the board's, along the direction as the board has it (a rotated view turns it)
  const rot = ((t.rot % 180) + 180) % 180 === 90;
  const bdx = Math.abs(B.p[0] - A.p[0]), bdy = Math.abs(B.p[1] - A.p[1]);
  const value = dir === "aligned" ? Math.hypot(bdx, bdy) : (dir === "horizontal") !== rot ? bdx : bdy;
  const off = num(it.offset, 8), prec = Math.max(0, Math.min(4, num(it.precision, 2)));
  const inch = it.units === "inch";
  const label = strOf(it.prefix) + (inch ? `${(value / 25.4).toFixed(prec + 1)}"` : fmt(value, prec)) + strOf(it.suffix);
  let d1: Pt, d2: Pt, e1: Pt, e2: Pt;
  if (dir === "horizontal") { const yl = (off < 0 ? Math.max(pa[1], pb[1]) : Math.min(pa[1], pb[1])) - off; d1 = [pa[0], yl]; d2 = [pb[0], yl]; e1 = pa; e2 = pb; }
  else if (dir === "vertical") { const xl = (off >= 0 ? Math.max(pa[0], pb[0]) : Math.min(pa[0], pb[0])) + off; d1 = [xl, pa[1]]; d2 = [xl, pb[1]]; e1 = pa; e2 = pb; }
  else { const L = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) || 1, nx = -(pb[1] - pa[1]) / L, ny = (pb[0] - pa[0]) / L; d1 = [pa[0] + nx * off, pa[1] + ny * off]; d2 = [pb[0] + nx * off, pb[1] + ny * off]; e1 = pa; e2 = pb; }
  const from = out.length;
  // extension lines with a 1 mm gap at the board and 1.5 mm past the dimension line
  const ext = (e: Pt, d: Pt) => { const L = Math.hypot(d[0] - e[0], d[1] - e[1]); if (L < 0.01) return; const ux = (d[0] - e[0]) / L, uy = (d[1] - e[1]) / L; line(out, [[e[0] + ux * Math.min(1, L / 3), e[1] + uy * Math.min(1, L / 3)], [d[0] + ux * 1.5, d[1] + uy * 1.5]], 0.15); };
  ext(e1, d1); ext(e2, d2);
  const L = Math.hypot(d2[0] - d1[0], d2[1] - d1[1]);
  const ux = L ? (d2[0] - d1[0]) / L : 1, uy = L ? (d2[1] - d1[1]) / L : 0;
  line(out, [d1, d2], 0.18);
  const al = Math.min(2.2, L / 3);
  if (L > 0.5) { arrow(out, d1, [-ux, -uy], al, 0.15); arrow(out, d2, [ux, uy], al, 0.15); }
  // the number above the line's middle (on its left for a vertical line, read from the right as drawings do)
  const mx = (d1[0] + d2[0]) / 2, my = (d1[1] + d2[1]) / 2, sz = num(it.size, 2.5);
  if (Math.abs(ux) >= Math.abs(uy)) text(out, label, mx, my - 1, sz, "center", "bottom");
  else {
    // vertical text: the stroke font's prims turned 90° about the middle
    const items: PlotItem[] = []; text(items, label, 0, 0, sz, "center", "bottom");
    for (const i2 of items) if (i2.k === "line") out.push({ ...i2, pts: i2.pts.map((p) => [mx - 1 + p[1], my - p[0]] as Pt) }); else if (i2.k === "fill") out.push({ ...i2, polys: i2.polys.map((pl) => pl.map((p) => [mx - 1 + p[1], my - p[0]] as Pt)) }); else out.push({ ...i2, x: mx - 1 + i2.y, y: my - i2.x });
  }
  return { box: itemsBox(out, from), facts: { value_mm: +value.toFixed(4), a: anchorText(it.a as Anchor), b: anchorText(it.b as Anchor) } };
}

/** A point of a board view's page back on the board (an editor placing a detail, a section or a dimension). */
export function pageToBoard(view: Item, box: Box | null, px: number, py: number): Pt {
  const t = viewTf(view, box);
  let dx = (px - t.cx) / t.k, dy = (py - t.cy) / t.k;
  const r = ((t.rot % 360) + 360) % 360;
  if (r === 90) [dx, dy] = [-dy, dx]; else if (r === 180) [dx, dy] = [-dx, -dy]; else if (r === 270) [dx, dy] = [dy, -dx];
  if (t.back) dx = -dx;
  return [t.bx + dx, t.by + dy];
}
export function boardToPage(view: Item, box: Box | null, x: number, y: number): Pt { return toPage(viewTf(view, box), x, y); }
/** What a dimension can be anchored to: the outline's corners and edge middles, each part's centre and each pad. */
export function anchorsOf(m: BoardModel): { anchor: Anchor; x: number; y: number }[] {
  const out: { anchor: Anchor; x: number; y: number }[] = [];
  const box = outlineBox(m);
  if (box) {
    for (const c of ["top_left", "top_right", "bottom_left", "bottom_right"] as const) { const p = anchorPoint({ corner: c }, m, box).p!; out.push({ anchor: { corner: c }, x: p[0], y: p[1] }); }
    for (const e of ["left", "right", "top", "bottom"] as const) { const p = anchorPoint({ edge: e }, m, box).p!; out.push({ anchor: { edge: e }, x: p[0], y: p[1] }); }
  }
  for (const fp of m.footprints) {
    if (!fp.ref || fp.ref.startsWith("#")) continue;
    out.push({ anchor: { ref: fp.ref }, x: fp.x, y: fp.y });
    for (const p of fp.pads) if (p.number) out.push({ anchor: { ref: fp.ref, pad: p.number }, x: p.x, y: p.y });
  }
  return out;
}

// ---------------------------------------------------------------- the whole drawing

export interface RenderedObject { id: string; type: string; name: string; sheet: string; box: Box | null; facts?: Record<string, Json>; problem?: string; /** its items on the page: [from, to) */ range?: [number, number] }
export interface RenderedSheet { id: string; name: string; w: number; h: number; paper: string }
export interface RenderedDrawing { pages: PlotPage[]; sheets: RenderedSheet[]; objects: RenderedObject[]; problems: string[]; facts: BoardFacts }

export interface RenderOptions {
  /** draw only this sheet (the others come back as empty pages) */
  sheet?: string;
  /** leave the page frame and title block out */
  noFrame?: boolean;
  /** what the drawing's views, dimensions and tables of a part studio or an assembly read from the model (drawing/mech/generate.ts) */
  mech?: MechData | null;
}

/** The KiCad drawing sheet (frame and title block) for a page of the drawing. */
function frameItems(m: BoardModel, s: SheetItem, size: [number, number], n: number, count: number, tb: Record<string, string>): PlotItem[] {
  const K = W.KiCadCanvas; if (!K || !K.plot || !K.plot.sheetPlotItems) return [];
  const doc = m.doc as unknown as Record<string, unknown>;
  const titleBlock = { ...((doc.titleBlock as Record<string, string>) || {}), ...tb };
  const sheetDoc = Object.assign({}, doc, { page: size, paper: s.paper, titleBlock, sheetName: s.name, sheetPath: "/" + s.name, pageNumber: String(n), sheetCount: count, isFirstPage: n === 1 });
  try { return K.plot.sheetPlotItems(sheetDoc, INK); } catch { return []; }
}

export function renderDrawing(dd: ItemDoc, m: BoardModel, info: DrawingInfo = {}, o: RenderOptions = {}): RenderedDrawing {
  const facts = boardFacts(m, info);
  const doc = boardDoc(m, info);
  const set = settingsOf(dd);
  const date = strOf(set.date) || info.date || new Date().toISOString().slice(0, 10);
  const btb = ((m.doc as { titleBlock?: Record<string, string> }).titleBlock) || {};
  // a drawing of a part or an assembly: the title block reads the model where the drawing does not say
  const mech = o.mech || null, mtf = mech ? titleFields(dd, mech) : { lines: [] as string[] } as ReturnType<typeof titleFields>;
  const title = strOf(set.title) || mtf.title || btb.title || info.projectName || "Board";
  const tbv = { title, revision: strOf(set.revision) || mtf.revision || btb.rev || "", date };
  const sheets = sheetsOf(dd);
  const pages: PlotPage[] = [], rsheets: RenderedSheet[] = [], objects: RenderedObject[] = [], problems: string[] = [];
  const plog = new PlotLog();
  sheets.forEach((s, si) => {
    const size = pageSize(s);
    rsheets.push({ id: s.id, name: s.name, w: size[0], h: size[1], paper: s.paper });
    const items: PlotItem[] = [];
    pages.push({ w: size[0], h: size[1], name: s.name, items });
    if (o.sheet && o.sheet !== s.id) return;
    if (!o.noFrame) {
      const comments: Record<string, string> = {};
      const c = [strOf(set.drawnBy) ? `Drawn: ${strOf(set.drawnBy)}` : "", strOf(set.checkedBy) ? `Checked: ${strOf(set.checkedBy)}` : "", s.name];
      c.forEach((v, i) => { if (v) comments[`comment${i + 1}`] = v; });
      if (mech) {
        // KiCad's title block has four comment lines, the fourth on top: the model's facts take the free ones
        const k = sheetScale(dd, s.id), facts = [...mtf.lines, k ? `Scale ${scaleText(k)}` : ""].filter(Boolean);
        const free = [4, 2, 1].filter((n) => !comments[`comment${n}`]);
        const per = Math.max(1, Math.ceil(facts.length / Math.max(1, free.length)));
        free.forEach((n, i) => { const v = facts.slice(i * per, (i + 1) * per).join("   "); if (v) comments[`comment${n}`] = v; });
      }
      items.push(...frameItems(m, s, size, si + 1, sheets.length, { title, rev: tbv.revision, date, company: strOf(set.company) || btb.company || "", ...comments }));
      if (mech && [...dd.items.values()].some((x) => isMechType(x.type))) drawProjectionSymbol(HELPERS, dd, items, size[0] - 10 - 110 - 22, size[1] - 10 - 9);
    }
    for (const it of objectsOn(dd, s.id)) {
      const problem = objectProblem(dd, it);
      const ro: RenderedObject = { id: it.id, type: it.type, name: strOf(it.name, it.type), sheet: s.id, box: null };
      objects.push(ro);
      if (problem) { ro.problem = problem; problems.push(problem); continue; }
      const log: string[] = [];
      let d: Drawn = { box: null };
      const i0 = items.length;
      try {
        if (isMechType(it.type)) { if (mech) d = drawMechObject(HELPERS, dd, it, mech, items, log); else log.push(`${ro.name} is drawn from a part studio or an assembly, which was not read here.`); }
        else if (it.type === "board_view" || it.type === "detail_view") d = drawView(it, m, doc, facts, items, log, plog);
        else if (it.type === "section_view") d = drawSection(it, m, doc, facts, items);
        else if (it.type === "drill_table") d = drawDrillTable(it, m, doc, items, log);
        else if (it.type === "layer_stack") d = drawStack(it, doc, facts, items);
        else if (it.type === "cavity_table") d = drawCavityTable(it, doc, items);
        else if (it.type === "bom_table") d = drawBom(it, m, items);
        else if (it.type === "notes") d = drawNotes(it, facts, tbv, items);
        else if (it.type === "text") { const x = num(it.x, 20), y = num(it.y, 20), sz = num(it.size, 3.5), s2 = expandNote(strOf(it.text), facts, tbv); const f = items.length; text(items, s2, x, y, sz, "left", "top", INK, it.bold === true); d = { box: itemsBox(items, f) || [x, y, x + 5, y + sz] }; }
        else if (it.type === "dimension") d = drawDimension(it, dd.items.get(strOf(it.view))!, m, facts, items, log);
      } catch (e) { log.push(`${ro.name} could not be drawn: ${e instanceof Error ? e.message : String(e)}`); }
      // detail and section views mark their board view
      if (it.type === "detail_view" || it.type === "section_view") {
        const v = dd.items.get(strOf(it.of));
        if (v && objectProblem(dd, v) === null && sheetOf2(dd, v) === s.id) { if (it.type === "detail_view") drawCallout(v, it, facts, items); else drawCutLine(v, it, facts, items); }
        else if (v && objectProblem(dd, v) === null) { pendingMarks.push({ view: v, mark: it }); }
      }
      ro.box = d.box; if (d.facts) ro.facts = d.facts; ro.range = [i0, items.length];
      if (log.length) { ro.problem = log.join(" "); problems.push(...log); }
    }
  });
  // a detail or section view on another sheet than its view still marks the view
  for (const pm of pendingMarks.splice(0)) {
    const si = sheets.findIndex((s) => s.id === sheetOf2(dd, pm.view)); if (si < 0 || (o.sheet && o.sheet !== sheets[si].id)) continue;
    if (pm.mark.type === "detail_view") drawCallout(pm.view, pm.mark, facts, pages[si].items); else drawCutLine(pm.view, pm.mark, facts, pages[si].items);
  }
  for (const w of plog.messages) problems.push(w);
  return { pages, sheets: rsheets, objects, problems: [...new Set(problems)], facts };
}
const pendingMarks: { view: Item; mark: Item }[] = [];
/** The page helpers the mechanical items draw with (drawing/mech/render.ts). */
const HELPERS: PageHelpers = { text, textWidth, line, arrow, itemsBox, table, scaleText, INK, FAINT };
function sheetOf2(dd: ItemDoc, it: Item): string { return typeof it.sheet === "string" ? it.sheet : ""; }

export function drawingDocument(dd: ItemDoc, m: BoardModel, info: DrawingInfo = {}): PlotDocument {
  const r = renderDrawing(dd, m, info);
  const set = settingsOf(dd);
  return { pages: r.pages, creator: "PCBNEW", title: strOf(set.title) || info.projectName || "Drawing", subject: "Fabrication and assembly drawing", date: new Date() };
}
