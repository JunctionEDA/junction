// web/domains/pcb/fab/assembly — a one-click assembly drawing (Altium's Draftsman assembly view; KiCad leaves you to
// plot the Fab layers and add the rest by hand): a PDF with one page per side that has parts, each with
//
//   - the board outline, the Fab layer (part outlines and their references) and the pads in light grey, drawn at a
//     round scale (5:1, 2:1, 1:1, 1:2 …) that fits the drawing area; the bottom side is mirrored, as it is seen;
//   - do-not-populate parts crossed out;
//   - a parts table for that side (Qty, References, Value, Footprint), continued on more pages when it is long;
//   - the board's notes (copper layers, thickness, finish) and a title block (title, revision, date, company, side,
//     scale, page n of m).
//
// A part whose footprint draws no reference on its Fab layer gets one at its centre, sized to the part.
import type { PlotItem, PlotPage, PlotDocument } from "./plotter";
import { type Viewport, toPage } from "./plotter";
import type { BoardModel, Footprint } from "./model";
import { type PlotOptions, PlotLog, padPrims, plotFile, strokeTextPrims } from "./plot";
import { primItems, boardBox } from "./pageplot";
import type { Prim, Pt } from "./prims";
import { refCompare } from "./parts";
import { kid, kids, str } from "../canvas/sexpr";

export interface AssemblyOptions {
  /** board title, revision, company, date (the title block's; defaults from the board) */
  title?: string; revision?: string; company?: string; date?: string;
  /** board facts for the notes */
  copperLayers?: number; thickness?: number | null; finish?: string | null;
  /** extra lines for the notes */
  notes?: string[];
  /** leave the pads out */
  noPads?: boolean;
}

const A4: Pt = [297, 210], A3: Pt = [420, 297];
const INK = "#000000", FAB = "#1F2937", PAD = "#C9CDD3", EDGE = "#000000", FAINT = "#6B7280";
const SCALES = [10, 8, 5, 4, 3, 2.5, 2, 1.5, 1, 0.75, 0.5, 0.4, 0.25, 0.2, 0.1];
const scaleText = (k: number): string => (k >= 1 ? `${+k.toFixed(2)}:1` : `1:${+(1 / k).toFixed(2)}`);

/** Text as page items: a line of the stroke font at (x, y) on the page, mm. */
function text(out: PlotItem[], s: string, x: number, y: number, size: number, h: "left" | "center" | "right" = "left", v: "top" | "middle" | "bottom" = "top", color = INK, bold = false): void {
  if (!s) return;
  const id: Viewport = { offset: [0, 0], scale: 1, mirror: false, pageW: 0 };
  primItems(strokeTextPrims(s, x, y, size, size * (bold ? 0.16 : 0.12), h, v), id, color, "#FFFFFF", out);
}
const line = (out: PlotItem[], pts: Pt[], w: number, color = INK, closed = false): void => { out.push({ k: "line", pts, w, color, closed }); };
const rect = (out: PlotItem[], x0: number, y0: number, x1: number, y1: number, w: number, color = INK): void => line(out, [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]], w, color);
/** The longest prefix of `s` that fits `width` mm at `size` (about 0.8 em a character), with an ellipsis. */
const fit = (s: string, width: number, size: number): string => { const n = Math.max(3, Math.floor(width / (size * 0.78))); return s.length <= n ? s : s.slice(0, n - 1) + "…"; };

/** Whether a footprint draws its reference on its own Fab layer. */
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

/** One BOM line of a side. */
export interface SideLine { qty: number; refs: string[]; value: string; footprint: string; dnp: boolean }
export function sideLines(fps: Footprint[]): SideLine[] {
  const by = new Map<string, SideLine>();
  for (const fp of fps) {
    if (fp.boardOnly || fp.excludeFromBom || !fp.ref || fp.ref.startsWith("#")) continue;
    const key = `${fp.value}\u0000${fp.name}\u0000${fp.dnp ? 1 : 0}`;
    let l = by.get(key); if (!l) { l = { qty: 0, refs: [], value: fp.value, footprint: fp.name, dnp: fp.dnp }; by.set(key, l); }
    l.qty++; l.refs.push(fp.ref);
  }
  const out = [...by.values()]; for (const l of out) l.refs.sort(refCompare);
  return out.sort((a, b) => refCompare(a.refs[0], b.refs[0]));
}

/** The board's drawing area box: the Edge.Cuts outline, else the board's own box. */
function outlineBox(m: BoardModel, log: PlotLog): [number, number, number, number] | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of plotFile(m, "Edge.Cuts", { plotReference: false, plotValue: false, subtractMaskFromSilk: false }, log)) {
    const pts: number[][] = p.k === "seg" ? [[p.x1, p.y1], [p.x2, p.y2]] : p.k === "arc" ? [[p.cx - p.r, p.cy - p.r], [p.cx + p.r, p.cy + p.r]] : p.k === "region" ? p.pts : p.k === "circle" ? [[p.x - p.d / 2, p.y - p.d / 2], [p.x + p.d / 2, p.y + p.d / 2]] : [];
    for (const q of pts) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
  }
  return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : boardBox(m.doc);
}

/** The pages of the drawing. */
export function assemblyPages(m: BoardModel, o: AssemblyOptions = {}): PlotPage[] {
  const log = new PlotLog();
  const bb = outlineBox(m, log);
  const tb = (m.doc as { titleBlock?: Record<string, string> }).titleBlock || {};
  const title = o.title || tb.title || (m.doc as { projectName?: string }).projectName || "Board";
  const rev = o.revision || tb.rev || "", company = o.company || tb.company || "", date = o.date || tb.date || new Date().toISOString().slice(0, 10);
  const sides = (["F.Cu", "B.Cu"] as const).map((side) => ({ side, fps: m.footprints.filter((f) => f.side === side && !f.boardOnly && f.pads.length) })).filter((s) => s.fps.length);
  if (!sides.length) sides.push({ side: "F.Cu", fps: [] });
  const size = bb ? [bb[2] - bb[0], bb[3] - bb[1]] : [100, 80];
  const paper = size[0] > 150 || size[1] > 110 ? A3 : A4;
  const M = 10, colW = paper === A3 ? 120 : 95, tbH = 34;
  const area = { x0: M + 4, y0: M + 4, x1: paper[0] - M - colW - 8, y1: paper[1] - M - 4 };
  const fitK = Math.min((area.x1 - area.x0) / Math.max(size[0], 1), (area.y1 - area.y0 - 8) / Math.max(size[1], 1));
  const k = SCALES.find((s) => s <= fitK * 0.98) || fitK;

  interface Pending { page: PlotPage; side: string; lines: SideLine[]; from: number }
  const built: Pending[] = [];
  const optFab: PlotOptions = { plotReference: true, plotValue: false, subtractMaskFromSilk: false, crossoutDnpOnFab: true, sketchPadsOnFab: false };
  for (const s of sides) {
    const back = s.side === "B.Cu";
    const items: PlotItem[] = [];
    const cx = bb ? (bb[0] + bb[2]) / 2 : 0, cy = bb ? (bb[1] + bb[3]) / 2 : 0;
    const acx = (area.x0 + area.x1) / 2, acy = (area.y0 + area.y1) / 2 + 3;
    // the viewport: board centre on the area centre; mirrored about the area's centre line for the bottom
    const vp: Viewport = { offset: [cx - acx / k, cy - acy / k], scale: k, mirror: false, pageW: 0 };
    const mirror = (its: PlotItem[], from: number): void => { if (!back) return; for (let i = from; i < its.length; i++) { const it = its[i] as PlotItem & { pts?: Pt[]; polys?: Pt[][]; x?: number }; const fx = (x: number): number => 2 * acx - x;
      if (it.k === "line") it.pts = it.pts.map((p) => [fx(p[0]), p[1]] as Pt); else if (it.k === "fill") it.polys = it.polys.map((pl) => pl.map((p) => [fx(p[0]), p[1]] as Pt)); else if (it.k === "circle") it.x = fx(it.x); } };
    const n0 = items.length;
    if (!o.noPads) {
      const pads: Prim[] = [];
      for (const fp of s.fps) for (const pad of fp.pads) if (pad.layers.has(s.side) || pad.type === "thru_hole") padPrims(pad, s.side, m, pads);
      primItems(pads, vp, PAD, "#FFFFFF", items);
    }
    primItems(plotFile(m, back ? "B.Fab" : "F.Fab", optFab, log), vp, FAB, "#FFFFFF", items);
    primItems(plotFile(m, "Edge.Cuts", { plotReference: false, plotValue: false, subtractMaskFromSilk: false }, log), vp, EDGE, "#FFFFFF", items);
    // references the footprints do not draw themselves
    for (const fp of s.fps) {
      if (!fp.ref || fp.boardOnly || fabReference(fp)) continue;
      const b = fp.item.bbox as number[] | null; if (!b) continue;
      const w = (b[2] - b[0]) * 0.8, hgt = (b[3] - b[1]) * 0.6;
      const sz = Math.max(0.35, Math.min(1.5, hgt, w / Math.max(1, fp.ref.length * 0.85)));
      const prims: Prim[] = strokeTextPrims(fp.ref, fp.x, fp.y, sz, sz * 0.15, "center", "middle");
      if (back) { // the text must read the right way round once the page is mirrored: mirror it here first
        for (const p of prims) if (p.k === "seg") { p.x1 = 2 * fp.x - p.x1; p.x2 = 2 * fp.x - p.x2; }
      }
      primItems(prims, vp, FAB, "#FFFFFF", items);
    }
    mirror(items, n0);
    // a ruler-free scale note under the drawing
    text(items, `${back ? "BOTTOM SIDE (seen from below, mirrored)" : "TOP SIDE"}   Scale ${scaleText(k)}`, area.x0, area.y0, 3.2, "left", "top", INK, true);
    if (bb) { const a = toPage(vp, bb[0], bb[3]), b2 = toPage(vp, bb[2], bb[3]); text(items, `${(bb[2] - bb[0]).toFixed(2)} × ${(bb[3] - bb[1]).toFixed(2)} mm`, (a[0] + b2[0]) / 2, Math.min(area.y1, a[1] + 3), 2.2, "center", "top", FAINT); }
    built.push({ page: { w: paper[0], h: paper[1], name: back ? "Assembly Bottom" : "Assembly Top", items }, side: s.side, lines: sideLines(s.fps), from: 0 });
  }

  // parts tables: as many rows as fit the column above the notes; the rest on continuation pages
  const pages: PlotPage[] = [];
  const colX0 = paper[0] - M - colW, colX1 = paper[0] - M;
  const fs = 2.2, rowH = 3.6, tableTop = M + 12;
  const notesLines = [`${o.copperLayers || m.copper.length} copper layers`, o.thickness ? `Board thickness ${o.thickness.toFixed(2)} mm` : "", o.finish ? `Finish: ${o.finish}` : "",
    "Parts crossed out are not fitted (DNP).", ...(o.notes || [])].filter(Boolean);
  const notesH = 6 + notesLines.length * 3.6;
  const tableBottom = paper[1] - M - tbH - notesH - 4;
  const rowsPerPage = Math.max(1, Math.floor((tableBottom - tableTop - rowH) / rowH));
  const queue: { page: PlotPage; side: string; lines: SideLine[]; from: number; cont: boolean }[] = [];
  for (const b of built) {
    queue.push({ ...b, cont: false });
    for (let from = rowsPerPage; from < b.lines.length; from += rowsPerPage) queue.push({ page: { w: paper[0], h: paper[1], name: `${b.page.name} (parts, continued)`, items: [] }, side: b.side, lines: b.lines, from, cont: true });
  }
  queue.forEach((q, i) => {
    const it = q.page.items;
    rect(it, M, M, paper[0] - M, paper[1] - M, 0.35);
    line(it, [[colX0 - 4, M], [colX0 - 4, paper[1] - M]], 0.25);
    const side = q.side === "B.Cu" ? "Bottom" : "Top";
    text(it, `${side} side parts${q.cont ? " (continued)" : ""}`, colX0, M + 4, 3, "left", "top", INK, true);
    // the table
    const cols = [{ t: "Qty", w: 9, a: "right" as const }, { t: "References", w: colW * 0.36 }, { t: "Value", w: colW * 0.26 }, { t: "Footprint", w: colW - 9 - colW * 0.62 }];
    let x = colX0, y = tableTop;
    line(it, [[colX0, y], [colX1, y]], 0.25);
    for (const c of cols) { text(it, c.t, c.a === "right" ? x + c.w - 1 : x + 1, y + 0.8, fs, c.a || "left", "top", FAINT, true); x += c.w; }
    y += rowH; line(it, [[colX0, y], [colX1, y]], 0.2);
    const rows = q.lines.slice(q.from, q.from + rowsPerPage);
    for (const r of rows) {
      x = colX0;
      const cells = [String(r.qty), r.refs.join(","), (r.dnp ? "DNP " : "") + r.value, r.footprint];
      cols.forEach((c, j) => { text(it, fit(cells[j], c.w - 2, fs), c.a === "right" ? x + c.w - 1 : x + 1, y + 0.8, fs, c.a || "left", "top", r.dnp ? FAINT : INK); x += c.w; });
      y += rowH; line(it, [[colX0, y], [colX1, y]], 0.1, PAD);
    }
    if (!q.lines.length) text(it, "No parts on this side.", colX0 + 1, y + 1, fs, "left", "top", FAINT);
    const more = q.lines.length - q.from - rows.length;
    if (more > 0) text(it, `${more} more line${more === 1 ? "" : "s"} on the next page`, colX0 + 1, y + 1.5, fs, "left", "top", FAINT);
    // notes
    let ny = paper[1] - M - tbH - notesH;
    text(it, "Notes", colX0, ny, 2.6, "left", "top", INK, true); ny += 4.5;
    notesLines.forEach((n, j) => { text(it, fit(`${j + 1}. ${n}`, colW, 2.1), colX0, ny, 2.1); ny += 3.6; });
    // the title block
    const t0 = paper[1] - M - tbH;
    rect(it, colX0 - 4, t0, colX1, paper[1] - M, 0.35);
    line(it, [[colX0 - 4, t0 + 12], [colX1, t0 + 12]], 0.2); line(it, [[colX0 - 4, t0 + 23], [colX1, t0 + 23]], 0.2);
    const mid = colX0 - 4 + (colW + 4) / 2; line(it, [[mid, t0 + 12], [mid, paper[1] - M]], 0.2);
    text(it, fit(title, colW, 4.2), colX0 - 1, t0 + 3, 4.2, "left", "top", INK, true);
    text(it, "Assembly drawing", colX0 - 1, t0 + 8.2, 2.2, "left", "top", FAINT);
    text(it, `Side: ${side}`, colX0 - 1, t0 + 14, 2.4); text(it, `Scale: ${scaleText(k)}`, colX0 - 1, t0 + 18, 2.4);
    text(it, rev ? `Rev: ${rev}` : "Rev: —", mid + 3, t0 + 14, 2.4); text(it, `Date: ${date}`, mid + 3, t0 + 18, 2.4);
    text(it, fit(company || " ", colW / 2, 2.4), colX0 - 1, t0 + 25.5, 2.4); text(it, `Page ${i + 1} of ${queue.length}`, mid + 3, t0 + 25.5, 2.4);
    text(it, "Made with Junction", colX1 - 1, t0 + 30, 1.8, "right", "top", FAINT);
    pages.push(q.page);
  });
  return pages;
}

/** The drawing as a PlotDocument (for writePdf / writeSvg). */
export function assemblyDocument(m: BoardModel, o: AssemblyOptions = {}): PlotDocument {
  const tb = (m.doc as { titleBlock?: Record<string, string> }).titleBlock || {};
  return { pages: assemblyPages(m, o), creator: "PCBNEW", title: `${o.title || tb.title || "Board"} assembly drawing`, subject: "Assembly drawing", date: new Date() };
}
