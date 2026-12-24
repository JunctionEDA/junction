// pcb-tools/nodes.ts — node builders (KiCad board file shapes).
import type { BoardDoc, NetRef, Pt } from "./types";
import { netNode } from "./nets";
import { K } from "./state";
import { LINE_W, corners, isBack, layerClass, projectZoneDefaults, r6, textStyle, xy } from "./util";

// ---------------------------------------------------------------- node builders (KiCad board file shapes)
export function segmentNode(doc: BoardDoc, a: Pt, b: Pt, width: number, layer: string, net: NetRef | null): SNode {
  return ["segment", ["start", r6(a[0]), r6(a[1])], ["end", r6(b[0]), r6(b[1])], ["width", r6(width)], ["layer", layer], netNode(doc, net)];
}
export function viaNode(doc: BoardDoc, x: number, y: number, size: number, drill: number, net: NetRef | null, layers?: string[] | null): SNode {
  return ["via", ["at", r6(x), r6(y)], ["size", r6(size)], ["drill", r6(drill)], ["layers"].concat(layers || ["F.Cu", "B.Cu"]), netNode(doc, net)];
}
export const gfxWidth = (layer: string) => LINE_W[layerClass(layer)];
export const strokeNode = (w: number): SNode => ["stroke", ["width", r6(w)], ["type", "default"]];
export function lineNode(a: Pt, b: Pt, layer: string): SNode { return ["gr_line", ["start", r6(a[0]), r6(a[1])], ["end", r6(b[0]), r6(b[1])], strokeNode(gfxWidth(layer)), ["layer", layer]]; }
// DRAWING_TOOL::DrawRectangle: rect->Normalize() stores the start top-left and the end bottom-right
export function rectNode(a: Pt, b: Pt, layer: string): SNode { return ["gr_rect", ["start", r6(Math.min(a[0], b[0])), r6(Math.min(a[1], b[1]))], ["end", r6(Math.max(a[0], b[0])), r6(Math.max(a[1], b[1]))], strokeNode(gfxWidth(layer)), ["fill", "no"], ["layer", layer]]; }
export function circleNode(c: Pt, e: Pt, layer: string): SNode { return ["gr_circle", ["center", r6(c[0]), r6(c[1])], ["end", r6(e[0]), r6(e[1])], strokeNode(gfxWidth(layer)), ["fill", "no"], ["layer", layer]]; }
// PCB_IO_KICAD_SEXPR::format(PCB_SHAPE): start/mid/end, stroke, (fill only for closed shapes), layer, then the uuid
// EDA_SHAPE::SetArcGeometry keeps one winding: from start to end the polar angle grows (clockwise on the board), so an
// arc given the other way round is stored with its ends swapped, as pcbnew writes it.
export function arcNode(a: Pt, m: Pt, b: Pt, layer: string): SNode { if ((m[0] - a[0]) * (b[1] - m[1]) - (m[1] - a[1]) * (b[0] - m[0]) < 0) [a, b] = [b, a]; return ["gr_arc", ["start", r6(a[0]), r6(a[1])], ["mid", r6(m[0]), r6(m[1])], ["end", r6(b[0]), r6(b[1])], strokeNode(gfxWidth(layer)), ["layer", layer]]; }
// fill and solid: ZONE_CREATE_HELPER's GRAPHIC_POLYGON (SetFilled, STROKE_PARAMS( width, LINE_STYLE::SOLID )) and CONVERT_TOOL
export function polyNode(pts: Pt[], layer: string, fill = false, solid = false): SNode { const st = strokeNode(gfxWidth(layer)); if (solid) (st[2] as SNode)[1] = "solid"; return ["gr_poly", ["pts", ...pts.map((p: Pt) => ["xy", r6(p[0]), r6(p[1])])], st, ["fill", fill ? "yes" : "no"], ["layer", layer]]; }
/** The layers a new graphic polygon is left unfilled on (zone_create_helper.cpp: Edge_Cuts, F_CrtYd, B_CrtYd). */
export const polyFilledOn = (layer: string) => layer !== "Edge.Cuts" && layer !== "F.CrtYd" && layer !== "B.CrtYd";
// DRAWING_TOOL::PlaceText: the layer class's size and thickness, left / bottom justified, mirrored on the back;
// PCB_IO_KICAD_SEXPR::format(PCB_TEXT) writes the text, (at), (layer), (uuid) and then the effects.
export function textNode(text: string, x: number, y: number, layer: string): SNode {
  return ["gr_text", text, ["at", r6(x), r6(y), 0], ["layer", layer], ["uuid", K.newUuid()], effectsNode(layer, ["left", "bottom"])];
}
/** PCB_BARCODE as DRAWING_TOOL::DrawBarcode makes it: the constructor's 40 mm QR code (level L) on the active layer, the
 *  layer class's text height; PCB_IO_KICAD_SEXPR::format( PCB_BARCODE ) writes (barcode (at) (layer) (size) (text)
 *  (text_height) (type) (ecc_level) (hide) (knockout) (uuid)). */
export function barcodeNode(x: number, y: number, layer: string): SNode {
  const { size } = textStyle(layer);
  return ["barcode", ["at", r6(x), r6(y), 0], ["layer", layer], ["size", 40, 40], ["text", ""], ["text_height", size], ["type", "qr"], ["ecc_level", "L"], ["hide", "no"], ["knockout", "no"], ["uuid", K.newUuid()]];
}
/** SEXPR_BOARD_FILE_VERSION 20250914 added PCB_BARCODE; KiCad allows it in any board and the save raises the file version (mcp/compact.ts) (chooseFileFormatVersion). */
export const BARCODE_FILE_VERSION = 20250914;
export const barcodeAllowed = (_doc: BoardDoc | null | undefined): boolean => true;
export const BARCODE_NEEDS_VERSION_MSG = "Barcodes need a board in the KiCad 10 file format (version 20250914 or later); this board is saved in an older format, which cannot store them.";
/** EDA_TEXT::Format for a new item on a layer: the class's size and thickness, a justification, mirrored on the back. */
export function effectsNode(layer: string, just?: string[]): SNode {
  const { size, thick } = textStyle(layer); const eff: SNode = ["effects", ["font", ["size", size, size], ["thickness", thick]]];
  const j = (just || []).slice(); if (isBack(layer)) j.push("mirror"); if (j.length) eff.push(["justify", ...j]);
  return eff;
}
// SHAPE_T::BEZIER: (gr_curve (pts start c1 c2 end) …)
export function curveNode(pts: Pt[], layer: string): SNode { return ["gr_curve", ["pts", ...pts.map(xy)], strokeNode(gfxWidth(layer)), ["layer", layer]]; }
// PCB_TEXTBOX as DRAWING_TOOL::DrawRectangle leaves it: the constructor's margins (half the default line width plus
// three quarters of the default 1.27 text size), the layer class's text, left/top, a border in the layer's line width.
// The uuid sits between the layer and the effects in the writer, so it is minted here.
export const TEXTBOX_MARGIN = 1.0025;
export function textBoxNode(text: string, a: Pt, b: Pt, layer: string): SNode {
  const [x0, y0, x1, y1] = corners(a, b);
  return ["gr_text_box", text, ["start", r6(x0), r6(y0)], ["end", r6(x1), r6(y1)], ["margins", TEXTBOX_MARGIN, TEXTBOX_MARGIN, TEXTBOX_MARGIN, TEXTBOX_MARGIN],
    ["layer", layer], ["uuid", K.newUuid()], effectsNode(layer, ["left", "top"]), ["border", "yes"], strokeNode(gfxWidth(layer)), ["knockout", "no"]];
}
// DRAWING_TOOL::DrawTable, on every motion: the table hangs from the first click; one column per 15 text widths and one
// row per 3 text heights of the drag (integer division in nm, so a drag up or left gives one), cells at least 5 × 3 text
// sizes, each rounded to the grid.
export function tableGrid(origin: Pt, cursor: Pt, layer: string, grid: number, gridY?: number) {
  const { size } = textStyle(layer); const fs = Math.round(size * 1e6), g = Math.round((grid || 0) * 1e6), gy = g > 0 && gridY && gridY > 0 ? Math.round(gridY * 1e6) : g;   // gridSize.x / gridSize.y
  const rx = Math.round((cursor[0] - origin[0]) * 1e6), ry = Math.round((cursor[1] - origin[1]) * 1e6);
  const cols = Math.max(1, Math.trunc(rx / (fs * 15))), rows = Math.max(1, Math.trunc(ry / (fs * 3)));
  let cw = Math.max(fs * 5, Math.trunc(rx / cols)), ch = Math.max(fs * 3, Math.trunc(ry / rows));
  if (g > 0) { cw = Math.round(cw / g) * g; ch = Math.round(ch / gy) * gy; }
  return { x: origin[0], y: origin[1], cw: r6(cw / 1e6), ch: r6(ch / 1e6), rows, cols };
}
// PCB_TABLE with PCB_TABLECELLs as the drawing tool creates them, in PCB_IO_KICAD_SEXPR::format( PCB_TABLE ) order (uuid,
// layer, then formatTableData): borders and separators in the layer's line width, every cell empty with the text box
// constructor's margins and EDA_TEXT's own 1.27 size (auto thickness), left / middle, mirrored on a back layer.
export function tableNode(origin: Pt, cursor: Pt, layer: string, grid: number, gridY?: number): SNode {
  const L = tableGrid(origin, cursor, layer, grid, gridY); const w = gfxWidth(layer); const cells: SNode = ["cells"];
  const just = ["justify", "left"]; if (isBack(layer)) just.push("mirror");
  for (let r = 0; r < L.rows; r++) for (let c = 0; c < L.cols; c++) {
    const x = r6(L.x + c * L.cw), y = r6(L.y + r * L.ch);
    cells.push(["table_cell", "", ["start", x, y], ["end", r6(x + L.cw), r6(y + L.ch)], ["margins", TEXTBOX_MARGIN, TEXTBOX_MARGIN, TEXTBOX_MARGIN, TEXTBOX_MARGIN], ["span", 1, 1],
      ["layer", layer], ["uuid", K.newUuid()], ["effects", ["font", ["size", 1.27, 1.27]], just.slice()], ["knockout", "no"]]);
  }
  return ["table", ["uuid", K.newUuid()], ["layer", layer], ["column_count", L.cols],
    ["border", ["external", "yes"], ["header", "yes"], strokeNode(w)], ["separators", ["rows", "yes"], ["cols", "yes"], strokeNode(w)],
    ["column_widths", ...Array(L.cols).fill(L.cw)], ["row_heights", ...Array(L.rows).fill(L.ch)], cells];
}
// PCB_REFERENCE_IMAGE: anchored at its centre, the file's own bytes as base64 in KICAD_FORMAT::FormatStreamData's
// 76-column rows.  (scale) is only written when it differs from 1, so a fresh image carries none.
export function imageNode(x: number, y: number, base64: string, layer: string): SNode {
  const data = ["data"]; for (let i = 0; i < base64.length; i += 76) data.push(base64.slice(i, i + 76));
  return ["image", ["at", r6(x), r6(y)], ["layer", layer], data];
}
// ZONE_SETTINGS defaults (zones.h): edge hatch 0.5, clearance 0.5, min thickness 0.25, thermal gap / spoke 0.5, islands
// always removed.  A new zone travels unfilled (no "yes" on fill) — every client refills for itself.
/**
 * BOARD_DESIGN_SETTINGS::GetDefaultZoneSettings (ZONE_CREATE_HELPER::createNewZone, CONVERT_TOOL::CreatePolys): the
 * project's defaults.zones (Board Setup > Design Rules > Zones) over ZONE_SETTINGS' own defaults; a value outside the
 * parameter's range falls back to the default, as PARAM does.
 */
export function zoneDefaultSettings() {
  const z = projectZoneDefaults();
  const num = (k: string, d: number, lo: number, hi: number) => { const v = z[k]; return typeof v === "number" && v >= lo && v <= hi ? v : d; };
  const int = (k: string, d: number, lo: number, hi: number) => { const v = z[k]; return typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : d; };
  return { clearance: num("min_clearance", 0.5, 0, 25), minThickness: num("min_thickness", 0.25, 0.025, 25), padConnection: int("pad_connection", 1, 0, 3),
    thermalGap: num("thermal_relief_gap", 0.5, 0, 25), spokeWidth: num("thermal_relief_spoke_width", 0.5, 0, 25), border: int("border_display_style", 2, 0, 3), hatchPitch: num("border_hatch_pitch", 0.5, 0.1, 2),
    fillMode: int("fill_mode", 0, 0, 2), hatchThickness: num("hatch_thickness", 1, 0, 25), hatchGap: num("hatch_gap", 1.5, 0, 25), hatchOrientation: typeof z.hatch_orientation === "number" ? z.hatch_orientation : 0,
    smoothLevel: int("hatch_smoothing_level", 0, 0, 3), smoothValue: num("hatch_smoothing_value", 0.1, 0, 1), cornerSmoothing: int("corner_smoothing", 0, 0, 2), cornerRadius: typeof z.corner_radius === "number" ? z.corner_radius : 0,
    islands: int("remove_islands", 0, 0, 2), islandArea: typeof z.min_island_area === "number" ? z.min_island_area : 10 };
}
/** (hatch <style> <pitch>): ZONE_BORDER_DISPLAY_STYLE NO_HATCH 0, DIAGONAL_FULL 1, DIAGONAL_EDGE 2 (anything else writes none). */
export const zoneHatchNode = (): SNode => { const d = zoneDefaultSettings(); return ["hatch", d.border === 2 ? "edge" : d.border === 1 ? "full" : "none", r6(d.hatchPitch)]; };
/** (connect_pads [no | yes | thru_hole_only] (clearance …)): ZONE_CONNECTION NONE 0, THERMAL 1 (not written), FULL 2, THT_THERMAL 3. */
export const zoneConnectNode = (): SNode => { const d = zoneDefaultSettings(); const n: SNode = ["connect_pads"]; if (d.padConnection === 3) n.push("thru_hole_only"); else if (d.padConnection === 2) n.push("yes"); else if (d.padConnection === 0) n.push("no"); n.push(["clearance", r6(d.clearance)]); return n; };
/** The (fill …) of a new zone in the writer's order: mode, thermal gap and spoke, corner smoothing, islands, the hatch keys. */
export const zoneFillNode = (): SNode => {
  const d = zoneDefaultSettings(); const f: SNode = ["fill"];
  if (d.fillMode === 1) f.push(["mode", "hatch"]);
  f.push(["thermal_gap", r6(d.thermalGap)], ["thermal_bridge_width", r6(d.spokeWidth)]);
  if (d.cornerSmoothing) { f.push(["smoothing", d.cornerSmoothing === 1 ? "chamfer" : "fillet"]); if (d.cornerRadius) f.push(["radius", r6(d.cornerRadius)]); }
  f.push(["island_removal_mode", d.islands]); if (d.islands === 2) f.push(["island_area_min", r6(d.islandArea)]);
  if (d.fillMode === 1) {
    f.push(["hatch_thickness", r6(d.hatchThickness)], ["hatch_gap", r6(d.hatchGap)], ["hatch_orientation", r6(d.hatchOrientation)]);
    if (d.smoothLevel > 0) f.push(["hatch_smoothing_level", d.smoothLevel], ["hatch_smoothing_value", r6(d.smoothValue)]);
    f.push(["hatch_border_algorithm", "hatch_thickness"], ["hatch_min_hole_area", 0.3]);
  }
  return f;
};
export const zoneLayers = (node: SNode) => { const l = K.kid(node, "layer"); if (l) return [K.str(l[1])]; const ls = K.kid(node, "layers"); return ls ? ls.slice(1).map(K.str) : []; };
/** ZONE_CREATE_HELPER::setUniquePriority: the lowest priority no copper zone on the board uses yet. */
export function zonePriority(doc: BoardDoc) {
  const used = new Set<number>();
  for (const it of doc.items.values()) {
    if (it.kind !== "zone" || K.kid(it.node, "keepout") || K.kid(it.node, "attr") || !zoneLayers(it.node).some((l) => /\.Cu$/.test(l))) continue;
    const p = K.kid(it.node, "priority"); used.add(p ? K.num(p[1]) : 0);
  }
  let p = 0; while (used.has(p)) p++; return p;
}
// ---------------------------------------------------------------- zone fill mode (ZONE::SetFillMode) and THIEVING_SETTINGS
export type ZoneFillMode = "solid" | "hatch" | "thieving";
export interface ThievingSettings { type: "dots" | "squares" | "hatch"; size: number; gap: number; width: number; stagger: boolean; orientation: number }
/** ZONE_SETTINGS' thieving defaults (zone_settings.cpp:59-64): dots, 0.5 mm, 1.0 mm gap, max(min thickness, 0.3) lines, no stagger, 0°. */
export const thievingDefaults = (minThickness: number): ThievingSettings => ({ type: "dots", size: 0.5, gap: 1, width: Math.max(minThickness, 0.3), stagger: false, orientation: 0 });
export const zoneFillMode = (node: SNode): ZoneFillMode => { const f = K.kid(node, "fill"), m = f && K.kid(f, "mode"); const v = m ? K.str(m[1]) : ""; return v === "hatch" || v === "thieving" ? v : "solid"; };
/** The zone's thieving settings: the file's (thieving …) over the defaults. */
export function thievingOf(node: SNode): ThievingSettings {
  const mt = K.kid(node, "min_thickness"); const d = thievingDefaults(mt ? K.num(mt[1]) : 0.25);
  const f = K.kid(node, "fill"), t = f && K.kid(f, "thieving"); if (!t) return d;
  const n = (k: string, dv: number) => { const c = K.kid(t, k); return c ? K.num(c[1]) : dv; };
  const ty = K.kid(t, "type"), st = K.kid(t, "stagger"); const tv = ty ? K.str(ty[1]) : "dots";
  return { type: tv === "squares" || tv === "hatch" ? tv : "dots", size: n("size", d.size), gap: n("gap", d.gap), width: n("width", d.width), stagger: st ? K.str(st[1]) === "yes" : false, orientation: n("orientation", 0) };
}
/** PCB_IO_KICAD_SEXPR's (thieving (type ..) (size ..) (gap ..) (width ..) (stagger ..) (orientation ..)), always whole and in that order. */
export const thievingNode = (t: ThievingSettings): SNode => ["thieving", ["type", t.type], ["size", r6(t.size)], ["gap", r6(t.gap)], ["width", r6(t.width)], ["stagger", t.stagger ? "yes" : "no"], ["orientation", r6(t.orientation)]];
/** Write the zone's thieving settings (the fill's last child, as the writer puts it). */
export function setThieving(node: SNode, patch: Partial<ThievingSettings>) {
  const f = K.kid(node, "fill"); if (!f) return node;
  const t = Object.assign(thievingOf(node), patch); const old = K.kid(f, "thieving");
  if (old) f.splice(f.indexOf(old), 1, thievingNode(t)); else f.push(thievingNode(t));
  return node;
}
const HATCH_KEYS = ["hatch_thickness", "hatch_gap", "hatch_orientation", "hatch_smoothing_level", "hatch_smoothing_value", "hatch_border_algorithm", "hatch_min_hole_area"];
/**
 * ZONE::SetFillMode as the Properties panel's Fill Mode edits it, written as PCB_IO_KICAD_SEXPR writes the fill:
 * (mode …) after the fill flag, the hatch keys or the (thieving …) block at the end.  A thieving zone is net-less,
 * single-layer and connects no pads (ZONE_SETTINGS::ExportSetting forces ZONE_CONNECTION::NONE and net 0).
 */
export function setZoneFillMode(node: SNode, mode: ZoneFillMode) {
  let f = K.kid(node, "fill");
  if (!f) { f = ["fill"]; const poly = K.kid(node, "polygon"); node.splice(poly ? node.indexOf(poly) : node.length, 0, f); }
  const del = (k: string) => { const c = K.kid(f!, k); if (c) f!.splice(f!.indexOf(c), 1); };
  del("mode"); for (const k of HATCH_KEYS) del(k); del("thieving");
  if (mode !== "solid") f.splice(f[1] === "yes" ? 2 : 1, 0, ["mode", mode]);
  const mt = K.kid(node, "min_thickness"); const minT = mt ? K.num(mt[1]) : 0.25;
  if (mode === "hatch") {   // ZONE_SETTINGS: max(4 × min width, 1 mm) lines, max(6 × min width, 1.5 mm) gap
    f.push(["hatch_thickness", r6(Math.max(minT * 4, 1))], ["hatch_gap", r6(Math.max(minT * 6, 1.5))], ["hatch_orientation", 0], ["hatch_border_algorithm", "hatch_thickness"], ["hatch_min_hole_area", 0.3]);
  }
  if (mode === "thieving") {
    f.push(thievingNode(thievingDefaults(minT)));
    for (const k of ["net", "net_name"]) { const c = K.kid(node, k); if (c) node.splice(node.indexOf(c), 1); }
    const ls = K.kid(node, "layers"); if (ls && ls.length > 2) node.splice(node.indexOf(ls), 1, ["layer", K.str(ls[1])]);
  }
  return node;
}
/** ZONE_CREATE_HELPER::createNewZone with m_thieving (zone_create_helper.cpp): fill mode COPPER_THIEVING, net 0, no pad connections (ZONE_CONNECTION::NONE, only here — ZONE::SetFillMode leaves the pad connection alone). */
export function thievingZoneNode(doc: BoardDoc, pts: Pt[], layer: string): SNode {
  const node = setZoneFillMode(zoneNode(doc, pts, layer, null), "thieving");
  let cp = K.kid(node, "connect_pads"); if (!cp) { cp = ["connect_pads", ["clearance", 0.5]]; node.splice(node.indexOf(K.kid(node, "min_thickness") || K.kid(node, "fill")!), 0, cp); }
  if (typeof cp[1] === "string") cp[1] = "no"; else cp.splice(1, 0, "no");
  return node;
}
/**
 * The board file version that first knows copper thieving ((fill (mode thieving)) and (thieving …), SEXPR_BOARD_FILE_VERSION
 * 20260513, pcb_io_kicad_sexpr.h).  The parser refuses those tokens in an older file, and the writer raises the
 * board's version to it (chooseFileFormatVersion), so KiCad offers it on any board.
 */
export const THIEVING_FILE_VERSION = 20260513;
export const thievingAllowed = (_doc: BoardDoc | null | undefined): boolean => true;
export const THIEVING_NEEDS_VERSION_MSG = "Copper thieving needs a board in the KiCad 11 file format (version 20260513 or later); this board is saved in an older format, which cannot store it.";
export function zoneNode(doc: BoardDoc, pts: Pt[], layer: string, net: NetRef | null): SNode {
  const node: SNode = ["zone"]; const nn = netNode(doc, net); if (nn[1]) node.push(nn);   // (net …) only for a real net
  // formatNetRef CODE_THEN_NET_NAME: a zone in a board kept before 20251028 says (net N) (net_name "name")
  if (nn[1] && typeof nn[1] === "number") node.push(["net_name", net && net.name ? net.name : ""]);
  node.push(["layer", layer], ["uuid", K.newUuid()], zoneHatchNode());
  const prio = zonePriority(doc); if (prio > 0) node.push(["priority", prio]);
  node.push(zoneConnectNode(), ["min_thickness", r6(zoneDefaultSettings().minThickness)], zoneFillNode(), ["polygon", ["pts", ...pts.map(xy)]]);
  if (zoneDefaultSettings().fillMode === 2 && thievingAllowed(doc)) setZoneFillMode(node, "thieving");   // the default fill mode is COPPER_THIEVING
  return node;
}
/** A pour the autorouter planned (pcbnew/analysis/autoroute/ar_pours.cpp): a zone of its net on one layer, with the
 *  outline, holes, clearance, minimum width, thermal relief and priority the engine gives it. */
export interface PlannedPour { netName: string; layer: string; outline: Pt[]; holes?: Pt[][]; priority?: number; clearance?: number; minThickness?: number; thermalGap?: number; spokeWidth?: number; padConnection?: string }
export function pourZoneNode(doc: BoardDoc, z: PlannedPour, net: NetRef | null): SNode {
  const node = zoneNode(doc, z.outline, z.layer, net);
  const set = (key: string, value: SNode) => { const i = node.findIndex((c) => Array.isArray(c) && c[0] === key); if (i >= 0) node[i] = value; return i >= 0; };
  const conn: SNode = ["connect_pads"];
  if (z.padConnection === "thermal_tht") conn.push("thru_hole_only"); else if (z.padConnection === "solid") conn.push("yes"); else if (z.padConnection === "none") conn.push("no");
  conn.push(["clearance", r6(z.clearance ?? zoneDefaultSettings().clearance)]); set("connect_pads", conn);
  if (typeof z.minThickness === "number") set("min_thickness", ["min_thickness", r6(z.minThickness)]);
  const fill = node.find((c) => Array.isArray(c) && c[0] === "fill") as SNode | undefined;
  if (fill) for (const c of fill) if (Array.isArray(c)) { if (c[0] === "thermal_gap" && typeof z.thermalGap === "number") c[1] = r6(z.thermalGap); if (c[0] === "thermal_bridge_width" && typeof z.spokeWidth === "number") c[1] = r6(z.spokeWidth); }
  if (typeof z.priority === "number") { if (!set("priority", ["priority", z.priority]) && z.priority > 0) { const at = node.findIndex((c) => Array.isArray(c) && c[0] === "connect_pads"); node.splice(at, 0, ["priority", z.priority]); } }
  if (Array.isArray(z.holes)) for (const h of z.holes) if (h.length >= 3) node.push(["polygon", ["pts", ...h.map(xy)]]);
  return node;
}
// A rule area with ZONE_SETTINGS' default keepouts: tracks, vias and pads out; copper pours and footprints allowed.
export function ruleAreaNode(pts: Pt[], layers: string[]): SNode {
  return ["zone", layers.length > 1 ? ["layers", ...layers] : ["layer", layers[0]], ["uuid", K.newUuid()], zoneHatchNode(),
    zoneConnectNode(), ["min_thickness", r6(zoneDefaultSettings().minThickness)],
    ["keepout", ["tracks", "not_allowed"], ["vias", "not_allowed"], ["pads", "not_allowed"], ["copperpour", "allowed"], ["footprints", "allowed"]],
    ["placement", ["enabled", "no"], ["sheetname", ""]], zoneFillNode(), ["polygon", ["pts", ...pts.map(xy)]]];
}
