// fab/harness-drawing.ts — a harness document's drawings: the wiring diagram, the layout and manufacturing drawing
// with the wire cut list, and the harness bill of materials, as pages for the PDF, SVG and PNG writers.
//
// The pages are drawn from the harness as it is (system/format.ts), with the diagram laid out by system/diagram.ts
// exactly as the Harness Editor shows it, on KiCad's drawing sheet (frame and title block) like every other plot.
//
//   sheet 1  Wiring diagram     each connector as a table of its pins, the wires between them in their colours
//                               with name, gauge and colour, cables ringed and named, what each connector plugs into
//   sheet 2  Layout             the bundle from its main connector out to the others, each branch with its length,
//                               and the cut list: every wire with both ends, signal, colour, gauge, length and cut
//                               length (length + the strip allowance), cable and terminals
//   sheet 3+ Bill of materials  connectors, terminals, splices, cables, wire by length, other parts
import type { PlotItem, PlotPage, Viewport } from "./plotter";
import { strokeTextPrims } from "./plot";
import { primItems } from "./pageplot";
import type { ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { connectorsOf, harnessSettings, num, str, wireColors, wiresOf } from "../system/format";
import { harnessBom, harnessLayout, wireTable } from "../system/harness";
import { BOX_W, HEAD_H, PIN_COL, ROW_H, SPLICE_R, wiringDiagram } from "../system/diagram";

type Pt = [number, number];
type Box = [number, number, number, number];
const SEL = "#3B82F6", INK = "#000000", GREY = "#C9CDD3", LIGHT = "#EEF0F3", FAINT = "#6B7280", BUNDLE = "#9CA3AF";
const W = globalThis as unknown as { KiCadCanvas?: any };   // eslint-disable-line @typescript-eslint/no-explicit-any
const ID_VP: Viewport = { offset: [0, 0], scale: 1, mirror: false, pageW: 0 };
const A3: [number, number] = [420, 297];

function textWidth(s: string, size: number): number {
  const K = W.KiCadCanvas; try { if (K && K.strokeLineWidth) return K.strokeLineWidth(s) * size; } catch { /* fall back */ }
  return s.length * size * 0.82;
}
function text(out: PlotItem[], s: string, x: number, y: number, size: number, h: "left" | "center" | "right" = "left", v: "top" | "middle" | "bottom" = "top", color = INK, bold = false): void {
  if (!s) return;
  try { primItems(strokeTextPrims(s, x, y, size, size * (bold ? 0.17 : 0.12), h, v), ID_VP, color, "#FFFFFF", out); } catch { /* a text the stroke font cannot draw */ }
}
const line = (out: PlotItem[], pts: Pt[], w: number, color = INK, closed = false): void => { out.push({ k: "line", pts, w, color, closed }); };
const rect = (out: PlotItem[], b: Box, w: number, color = INK): void => line(out, [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]], w, color, true);
const fillRect = (out: PlotItem[], b: Box, color: string): void => { out.push({ k: "fill", polys: [[[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]]], color }); };
const fit = (s: string, width: number, size: number): string => { if (textWidth(s, size) <= width) return s; let t = s; while (t.length > 1 && textWidth(t + "…", size) > width) t = t.slice(0, -1); return t + "…"; };
function ellipse(out: PlotItem[], c: Pt, rx: number, ry: number, w: number, color = INK): void {
  const pts: Pt[] = []; for (let i = 0; i < 48; i++) { const a = (2 * Math.PI * i) / 48; pts.push([c[0] + rx * Math.cos(a), c[1] + ry * Math.sin(a)]); }
  line(out, pts, w, color, true);
}

/** The KiCad drawing sheet for a page. */
function frame(size: [number, number], n: number, count: number, tb: Record<string, string>, name: string, projectName: string): PlotItem[] {
  const K = W.KiCadCanvas;
  if (K && K.plot && K.plot.sheetPlotItems) {
    try { return K.plot.sheetPlotItems({ type: "sch", page: size, paper: "A3", titleBlock: tb, sheetName: name, sheetPath: "/" + name, pageNumber: String(n), sheetCount: count, isFirstPage: n === 1, projectName, fileName: projectName }, INK); } catch { /* drawn plainly below */ }
  }
  const out: PlotItem[] = []; rect(out, [10, 10, size[0] - 10, size[1] - 10], 0.25);
  const tbx: Box = [size[0] - 120, size[1] - 40, size[0] - 10, size[1] - 10]; rect(out, tbx, 0.25);
  text(out, tb.title || "", tbx[0] + 3, tbx[1] + 4, 3, "left", "top", INK, true);
  text(out, `Rev ${tb.rev || ""}   ${tb.date || ""}   Sheet ${n}/${count}`, tbx[0] + 3, tbx[1] + 14, 2);
  text(out, name, tbx[0] + 3, tbx[1] + 21, 2);
  return out;
}

interface Column { key: string; title: string; w: number; align?: "left" | "right" | "center" }
/** A table from (x, y) down; returns the rows that did not fit under `bottom`. */
function table(out: PlotItem[], x: number, y: number, cols: Column[], rows: Record<string, string>[], bottom: number, title = ""): { y: number; rest: Record<string, string>[] } {
  const FS = 1.8, RH = 4.4;
  if (title) { text(out, title, x, y, 2.5, "left", "top", INK, true); y += 5; }
  const wsum = cols.reduce((s, c) => s + c.w, 0);
  fillRect(out, [x, y, x + wsum, y + RH], LIGHT);
  let cx = x; for (const c of cols) { text(out, c.title, c.align === "right" ? cx + c.w - 1.2 : cx + 1.2, y + RH / 2, FS, c.align === "right" ? "right" : "left", "middle", INK, true); cx += c.w; }
  let ry = y + RH; let i = 0;
  for (; i < rows.length; i++) {
    if (ry + RH > bottom) break;
    cx = x; for (const c of cols) { const s = fit(rows[i][c.key] || "", c.w - 2.4, FS); text(out, s, c.align === "right" ? cx + c.w - 1.2 : cx + 1.2, ry + RH / 2, FS, c.align === "right" ? "right" : "left", "middle"); cx += c.w; }
    line(out, [[x, ry + RH], [x + wsum, ry + RH]], 0.1, GREY);
    ry += RH;
  }
  rect(out, [x, y, x + wsum, ry], 0.2);
  cx = x; for (const c of cols.slice(0, -1)) { cx += c.w; line(out, [[cx, y], [cx, ry]], 0.1, GREY); }
  return { y: ry, rest: rows.slice(i) };
}

export interface HarnessRenderOptions {
  projectName?: string; date?: string; sheet?: string; noFrame?: boolean;
  /** the diagram's mm → page mm (the Harness Editor draws the diagram at its own place, without the sheet) */
  placing?: { scale: number; offset: Pt };
  /** item ids drawn in the selection colour */
  selected?: string[];
}
export interface RenderedHarness { pages: PlotPage[]; sheets: { id: string; name: string; w: number; h: number }[]; problems: string[]; scale: number; offset: Pt }

/** The diagram's mm → page mm on the wiring diagram sheet (the Harness Editor shows the diagram at this placing). */
export function diagramPlacing(d: ItemDoc, size: [number, number] = A3): { scale: number; offset: Pt } {
  const g = wiringDiagram(d); const e = g.extent;
  const area: Box = [22, 22, size[0] - 22, size[1] - 52];
  const ew = Math.max(1, e[2] - e[0]), eh = Math.max(1, e[3] - e[1]);
  const scale = Math.min(1, (area[2] - area[0]) / ew, (area[3] - area[1]) / eh);
  return { scale, offset: [area[0] - e[0] * scale + Math.max(0, ((area[2] - area[0]) - ew * scale) / 2), area[1] - e[1] * scale] };
}

function drawDiagram(d: ItemDoc, out: PlotItem[], size: [number, number], placing?: { scale: number; offset: Pt }, sel?: Set<string>): { scale: number; offset: Pt } {
  const g = wiringDiagram(d); const pl = placing || diagramPlacing(d, size); const s = pl.scale;
  const P = (p: Pt): Pt => [pl.offset[0] + p[0] * s, pl.offset[1] + p[1] * s];
  const conns = new Map(connectorsOf(d).map((c) => [c.id, c])); const wires = new Map(wiresOf(d).map((w) => [w.id, w]));
  // the wires first, under the boxes: an ink edge, the base colour, a stripe for a second colour
  for (const ws of g.wires) {
    const pts = ws.pts.map(P); const cols = wireColors(ws.color);
    if (sel && sel.has(ws.id)) line(out, pts, 1.3 * s, SEL);
    line(out, pts, 0.62 * s, INK); line(out, pts, 0.42 * s, cols[0]);
    if (cols[1]) line(out, pts, 0.14 * s, cols[1]);
    const w = wires.get(ws.id)!; const lab = [ws.name, w.gauge ? `${w.gauge} AWG` : "", str(w.color).toUpperCase(), w.signal ? str(w.signal) : ""].filter(Boolean).join("  ");
    const lp = P(ws.label); text(out, lab, lp[0], lp[1] - 0.8 * s, 1.4 * s, "center", "bottom", FAINT);
  }
  for (const cs of g.cables) {
    const c = P(cs.at); ellipse(out, c, cs.rx * s, cs.ry * s, sel && sel.has(cs.id) ? 0.6 * s : 0.3 * s, sel && sel.has(cs.id) ? SEL : INK);
    text(out, cs.label, c[0], c[1] - cs.ry * s - 1, 1.8 * s, "center", "bottom", INK, true);
  }
  for (const cs of g.connectors) {
    const c = conns.get(cs.id)!; const b: Box = [P([cs.box[0], cs.box[1]])[0], P([cs.box[0], cs.box[1]])[1], P([cs.box[2], cs.box[3]])[0], P([cs.box[2], cs.box[3]])[1]];
    if (c.kind === "splice") {
      const m = P([num(c.x), num(c.y)]); out.push({ k: "circle", x: m[0], y: m[1], r: SPLICE_R * s, w: 0, fill: true, color: sel && sel.has(c.id) ? SEL : INK });
      text(out, c.name, m[0], m[1] - SPLICE_R * s - 1, 1.8 * s, "center", "bottom", INK, true); continue;
    }
    fillRect(out, b, "#FFFFFF");
    fillRect(out, [b[0], b[1], b[2], b[1] + HEAD_H * s], LIGHT);
    rect(out, b, 0.3 * s);
    if (sel && sel.has(c.id)) rect(out, [b[0] - 0.6 * s, b[1] - 0.6 * s, b[2] + 0.6 * s, b[3] + 0.6 * s], 0.5 * s, SEL);
    line(out, [[b[0], b[1] + HEAD_H * s], [b[2], b[1] + HEAD_H * s]], 0.2 * s);
    text(out, c.name, b[0] + 1.5 * s, b[1] + 1.2 * s, 2.4 * s, "left", "top", INK, true);
    text(out, fit(c.kind === "flying" ? "Flying leads" : str(c.mpn) || str(c.description) || `${c.pins} pins`, (BOX_W - 3) * s, 1.5 * s), b[0] + 1.5 * s, b[1] + 4.6 * s, 1.5 * s, "left", "top", FAINT);
    line(out, [[b[0] + PIN_COL * s, b[1] + HEAD_H * s], [b[0] + PIN_COL * s, b[3]]], 0.15 * s, GREY);
    line(out, [[b[2] - PIN_COL * s, b[1] + HEAD_H * s], [b[2] - PIN_COL * s, b[3]]], 0.15 * s, GREY);
    const signal = new Map<string, string>();
    for (const w of wiresOf(d)) for (const e of [w.from, w.to]) if (e && e.conn === c.id && w.signal && !signal.has(str(e.pin))) signal.set(str(e.pin), str(w.signal));
    cs.rows.forEach((r, i) => {
      const y = pl.offset[1] + r.y * s;
      if (i) line(out, [[b[0], y - (ROW_H / 2) * s], [b[2], y - (ROW_H / 2) * s]], 0.08 * s, GREY);
      text(out, r.pin, b[0] + (PIN_COL / 2) * s, y, 1.6 * s, "center", "middle");
      text(out, r.pin, b[2] - (PIN_COL / 2) * s, y, 1.6 * s, "center", "middle");
      const nm = (c.pinNames && c.pinNames[i]) || signal.get(r.pin) || "";
      text(out, fit(nm, (BOX_W - 2 * PIN_COL - 2) * s, 1.5 * s), (b[0] + b[2]) / 2, y, 1.5 * s, "center", "middle", FAINT);
    });
    if (c.mates && c.mates.ref) text(out, `plugs into ${c.mates.ref}${c.mates.boardName ? " on " + c.mates.boardName : ""}`, b[0], b[1] - 1, 1.5 * s, "left", "bottom", FAINT);
  }
  return pl;
}

function drawLayout(d: ItemDoc, out: PlotItem[], size: [number, number]): number {
  const lay = harnessLayout(d); const conns = new Map(connectorsOf(d).map((c) => [c.id, c]));
  const top = 24, bottomY = size[1] * 0.46;
  if (!lay.root || !lay.branches.length) { text(out, "No wires between connectors yet.", 30, top + 10, 2.5, "left", "top", FAINT); return top + 20; }
  // a tree out from the root, breadth first
  const children = new Map<string, { to: string; len: number; wires: number; cables: string[] }[]>(); const seen = new Set([lay.root]); const queue = [lay.root];
  while (queue.length) {
    const at = queue.shift()!;
    for (const br of lay.branches) {
      const other = br.a === at ? br.b : br.b === at ? br.a : null; if (!other || seen.has(other)) continue;
      seen.add(other); queue.push(other);
      const l = children.get(at) || []; l.push({ to: other, len: br.length, wires: br.wires.length, cables: br.cables }); children.set(at, l);
    }
  }
  const longest = Math.max(1, ...lay.branches.map((b) => b.length));
  const span = size[0] - 140; const k = Math.min(1, span / longest);
  const draw = (id: string, at: Pt, a0: number, a1: number, depth: number) => {
    const kids = children.get(id) || [];
    kids.forEach((ch, i) => {
      const a = kids.length === 1 ? (a0 + a1) / 2 : a0 + ((a1 - a0) * (i + 0.5)) / kids.length;
      const L = Math.max(30, (ch.len || 100) * k) / (depth + 1);
      const end: Pt = [at[0] + L * Math.cos(a), at[1] + L * Math.sin(a)];
      line(out, [at, end], 1.6, BUNDLE);
      const mid: Pt = [(at[0] + end[0]) / 2, (at[1] + end[1]) / 2];
      text(out, `${ch.len ? Math.round(ch.len) + " mm" : "length?"}`, mid[0], mid[1] - 1.6, 2.2, "center", "bottom", INK, true);
      text(out, `${ch.wires} wire${ch.wires === 1 ? "" : "s"}${ch.cables.length ? " · " + ch.cables.join(", ") : ""}`, mid[0], mid[1] + 1.6, 1.6, "center", "top", FAINT);
      node(ch.to, end);
      draw(ch.to, end, a - 0.5, a + 0.5, depth + 1);
    });
  };
  const node = (id: string, p: Pt) => {
    const c = conns.get(id); if (!c) return;
    const b: Box = [p[0] - 9, p[1] - 4, p[0] + 9, p[1] + 4];
    if (c.kind === "splice") { out.push({ k: "circle", x: p[0], y: p[1], r: 1.6, w: 0, fill: true, color: INK }); text(out, c.name, p[0], p[1] - 2.4, 2, "center", "bottom", INK, true); return; }
    fillRect(out, b, "#FFFFFF"); rect(out, b, 0.3);
    text(out, c.name, p[0], p[1] - 0.8, 2.2, "center", "bottom", INK, true);
    text(out, fit(str(c.mpn) || `${c.pins} pins`, 16, 1.4), p[0], p[1] + 0.8, 1.4, "center", "top", FAINT);
  };
  const rootAt: Pt = [40, (top + bottomY) / 2];
  draw(lay.root, rootAt, -0.9, 0.9, 0);
  node(lay.root, rootAt);
  text(out, "Lengths are from connector to connector along the bundle (the longest wire of the branch). Not to scale.", 24, bottomY + 2, 1.6, "left", "top", FAINT);
  return bottomY + 8;
}

const WIRE_COLS: Column[] = [
  { key: "name", title: "Wire", w: 14 }, { key: "from", title: "From", w: 18 }, { key: "to", title: "To", w: 18 }, { key: "signal", title: "Signal", w: 30 },
  { key: "color", title: "Colour", w: 20 }, { key: "gauge", title: "Gauge", w: 16 }, { key: "area", title: "Section", w: 18, align: "right" },
  { key: "length", title: "Length mm", w: 18, align: "right" }, { key: "cut", title: "Cut mm", w: 15, align: "right" }, { key: "cable", title: "Cable", w: 14 },
  { key: "terminalFrom", title: "Terminal from", w: 32 }, { key: "terminalTo", title: "Terminal to", w: 32 },
];
const BOM_COLS: Column[] = [
  { key: "item", title: "Item", w: 12, align: "right" }, { key: "qty", title: "Qty", w: 16, align: "right" }, { key: "unit", title: "Unit", w: 12 },
  { key: "mpn", title: "Part number", w: 50 }, { key: "manufacturer", title: "Manufacturer", w: 36 }, { key: "description", title: "Description", w: 90 }, { key: "refs", title: "References", w: 60 },
];

export function renderHarness(d: ItemDoc, o: HarnessRenderOptions = {}): RenderedHarness {
  const set = harnessSettings(d); const size = A3; const problems: string[] = [];
  const date = set.date || o.date || new Date().toISOString().slice(0, 10);
  const title = set.title || o.projectName || "Harness";
  const tbBase = { title, rev: set.revision, date, company: set.company, comment1: set.drawnBy ? `Drawn: ${set.drawnBy}` : "" };
  const bodies: { id: string; name: string; items: PlotItem[] }[] = [];
  // sheet 1: the wiring diagram
  const s1: PlotItem[] = []; const pl = drawDiagram(d, s1, size, o.placing, new Set(o.selected || []));
  if (!connectorsOf(d).length) text(s1, "Add connectors and wires to see the wiring diagram.", 30, 40, 3, "left", "top", FAINT);
  bodies.push({ id: "diagram", name: "Wiring diagram", items: s1 });
  // sheet 2: the layout and the cut list (more sheets when the list is long)
  let s2: PlotItem[] = []; const yList = drawLayout(d, s2, size);
  const rows = wireTable(d).map((w) => ({ ...w, length: w.length ? String(w.length) : "", cut: w.cut ? String(w.cut) : "", color: w.color ? `${w.color} ${w.colorName}` : "" })) as unknown as Record<string, string>[];
  let r = table(s2, 22, yList, WIRE_COLS, rows, size[1] - 48, "Wire cut list");
  bodies.push({ id: "layout", name: "Layout and cut list", items: s2 });
  while (r.rest.length) { s2 = []; r = table(s2, 22, 24, WIRE_COLS, r.rest, size[1] - 48, "Wire cut list (continued)"); bodies.push({ id: `layout-${bodies.length}`, name: "Cut list (continued)", items: s2 }); }
  // the BOM
  const bom = harnessBom(d).map((l) => ({ item: String(l.item), qty: String(l.qty), unit: l.unit, mpn: l.mpn, manufacturer: l.manufacturer, description: l.description, refs: l.refs.join(", ") }));
  let s3: PlotItem[] = []; r = table(s3, 22, 24, BOM_COLS, bom, size[1] - 48, "Harness bill of materials");
  text(s3, `Wire lengths include ${set.allowance} mm for stripping. Cable lengths are as cut.`, 22, r.y + 3, 1.6, "left", "top", FAINT);
  bodies.push({ id: "bom", name: "Bill of materials", items: s3 });
  while (r.rest.length) { s3 = []; r = table(s3, 22, 24, BOM_COLS, r.rest, size[1] - 48, "Harness bill of materials (continued)"); bodies.push({ id: `bom-${bodies.length}`, name: "BOM (continued)", items: s3 }); }
  const pages: PlotPage[] = bodies.map((b, i) => {
    const items = o.noFrame ? [] : frame(size, i + 1, bodies.length, { ...tbBase, comment2: b.name }, b.name, o.projectName || title);
    if (o.sheet && o.sheet !== b.id) return { w: size[0], h: size[1], name: b.name, items };
    return { w: size[0], h: size[1], name: b.name, items: items.concat(b.items) };
  });
  for (const w of wiresOf(d)) if (!w.from || !w.to) problems.push(`Wire ${w.name || w.id} has an end missing.`);
  return { pages, sheets: bodies.map((b) => ({ id: b.id, name: b.name, w: size[0], h: size[1] })), problems, scale: pl.scale, offset: pl.offset };
}
